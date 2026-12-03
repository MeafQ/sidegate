package daemon

import (
	"context"
	"database/sql"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"sidegate/internal/domain"
	"sidegate/internal/fetch"
	"sidegate/internal/rulelist"
	gateway "sidegate/internal/runtime"
)

func schemaVersion(t *testing.T, db *sql.DB) int {
	t.Helper()
	var version int
	if err := db.QueryRow("PRAGMA user_version").Scan(&version); err != nil {
		t.Fatal(err)
	}
	return version
}

func tableCounts(t *testing.T, db *sql.DB, tables ...string) map[string]int {
	t.Helper()
	out := map[string]int{}
	for _, table := range tables {
		var n int
		if err := db.QueryRow(`SELECT count(*) FROM ` + table).Scan(&n); err != nil {
			t.Fatal(err)
		}
		out[table] = n
	}
	return out
}

// kept are the tables of a schema 17 file the upgrade keeps every row of.
var kept = []string{"slots", "owners", "pending", "landings", "switch_events", "lineages", "groups", "sources", "fetch_state", "records", "rule_routes", "rule_pending", "secrets"}

// v17Lists is a data dir holding testdata/schema17.lists.state.db.gz, unpacked: a schema 17 file the
// release of it wrote, of these, the names of two rule sources then set as that release never set them:
//
//   - Pasted lists streaming and community. Rule source ads, renamed "Ads", whose list ads-list holds
//     it whole.
//   - Rule source geo, a geosite bundle renamed "streaming", whose lists are video of tags netflix and
//     youtube, games of steam, gaming of epic and steam, social of facebook and twitter, and retro of
//     oldtag, which the bundle's last read lacked.
//   - Rule source roscom, a routing profile renamed "Ads", whose lists are its Proxy sites, Block sites
//     and Direct IPs, which the profile has since dropped.
//   - Slot tv on split route sr-tv, whose rules match streaming, community, video, games, gaming,
//     ads-list, Proxy sites, Direct IPs and retro, in that order. Slot kids on Direct for an hour, then
//     back to split route sr-kids, whose rule matches streaming.
//   - Retired: a pasted list gone, a split route sr-old, and rule-source/ads at 7 and list/ads at 9; and
//     one stored request's answer.
func v17Lists(t *testing.T) string { return unpackedState(t, "schema17.lists.state.db.gz") }

// v17Digests is each schema 17 list's digest, by its id.
func v17Digests(t *testing.T, db *sql.DB) map[string]string {
	t.Helper()
	out := map[string]string{}
	if err := scanAll(context.Background(), db, `SELECT list_id, digest FROM rule_list_snapshots`, func(r *sql.Rows) error {
		var id, digest string
		err := r.Scan(&id, &digest)
		out[id] = digest
		return err
	}); err != nil {
		t.Fatal(err)
	}
	return out
}

// v17BucketList is the id of roscom's list of a bucket.
func v17BucketList(t *testing.T, db *sql.DB, bucket domain.ProfileBucket) string {
	t.Helper()
	var id string
	if err := db.QueryRow(`SELECT id FROM rule_lists WHERE source_id='roscom' AND bucket=?`, string(bucket)).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

// A schema 17 file of split routes, rule sources and their lists upgrades in one transaction to routes
// and lists, with every route, rule, slot and what they carry and owe kept, and every rule matching what
// it did: a rule of one list on the very union it had, digest and all, and a rule of a list of several
// tags on seeds of that list's union until the bundle is read again, which then gives each tag its own.
func TestAStoreOfSplitRoutesUpgradesToLists(t *testing.T) {
	dir := v17Lists(t)
	old, err := openState(StatePath(dir), "")
	if err != nil {
		t.Fatal(err)
	}
	if v := schemaVersion(t, old); v != upgradableVersion {
		t.Fatalf("the stored file is at version %d", v)
	}
	digests := v17Digests(t, old)
	proxy, direct := v17BucketList(t, old, domain.ProxySites), v17BucketList(t, old, domain.DirectIP)
	before := tableCounts(t, old, kept...)
	if before["rule_routes"] == 0 || before["owners"] == 0 {
		t.Fatalf("the stored file carries %v", before)
	}
	var gamingOwner int
	if err := old.QueryRow(`SELECT count(*) FROM owners WHERE id='rule/tv/r-gaming'`).Scan(&gamingOwner); err != nil || gamingOwner != 1 {
		t.Fatalf("the stored file has %d owners of rule r-gaming, %v", gamingOwner, err)
	}
	old.Close()

	r := newRigAt(t, dir, t0.Add(2*time.Hour))
	db := r.c.store.writer
	if v := schemaVersion(t, db); v != stateSchemaVersion {
		t.Errorf("the upgraded file is at version %d", v)
	}
	if got := tableCounts(t, db, kept...); !reflect.DeepEqual(got, before) {
		t.Errorf("rows %v, had %v", got, before)
	}
	for _, table := range []string{"rule_sources", "rule_source_fetches", "rule_lists", "rule_list_snapshots", "rule_list_states", "split_routes"} {
		var n int
		if err := db.QueryRow(`SELECT count(*) FROM sqlite_schema WHERE name=?`, table).Scan(&n); err != nil || n != 0 {
			t.Errorf("%s is still there", table)
		}
	}
	if n := countRows(t, r, `SELECT count(*) FROM request_receipts`); n != 0 {
		t.Errorf("%d stored answers kept", n)
	}

	names := map[domain.MatchSourceID]string{}
	for id, l := range r.c.state.lists {
		names[id] = l.Name
	}
	if want := map[domain.MatchSourceID]string{"ads": "Ads", "community": "community", "geo": "streaming", "roscom": "Ads (2)", "streaming": "streaming (2)"}; !reflect.DeepEqual(names, want) {
		t.Errorf("lists %v, want %v", names, want)
	}
	ads, _ := r.c.state.lists["ads"].Feed()
	if ads.Location != feedRef("ads") || r.c.state.secrets[ads.Location].Reveal() != "https://lists.example/ads.txt" || ads.Holds.Kind() != domain.HoldsSingle {
		t.Errorf("ads is %+v", ads)
	}
	geo := r.c.state.lists["geo"]
	if kind, _, ok := geo.feedHolds().GeoDat(); !ok || kind != domain.BundleGeoSite || geo.Fetch.ETag != "" || !geo.Fetch.CheckedAt.IsZero() || !geo.due().IsZero() {
		t.Errorf("geo is %+v, due %v", geo, geo.due())
	}
	if p, ok := r.c.state.lists["roscom"].feedHolds().Profile(); !ok || p.Name != "Roscom" {
		t.Errorf("roscom holds %+v", p)
	}
	slice := func(source domain.MatchSourceID, name string) domain.Slice {
		t.Helper()
		s, ok := r.slice(source, name)
		if !ok {
			t.Fatalf("no slice %s %q", source, name)
		}
		return s
	}
	for _, c := range []struct {
		source  domain.MatchSourceID
		slice   string
		loaded  bool
		failure fetch.FailureCode
	}{
		{"streaming", "", true, ""}, {"community", "", true, ""}, {"ads", "", true, ""},
		{"geo", "netflix", false, ""}, {"geo", "youtube", false, ""}, {"geo", "steam", true, ""}, {"geo", "epic", false, ""}, {"geo", "oldtag", true, rulelist.FailMissingTag},
		{"roscom", "proxy:domains", true, ""}, {"roscom", "block:domains", true, ""}, {"roscom", "direct:ips", true, rulelist.FailMissingUpstream},
	} {
		if s := slice(c.source, c.slice); s.Loaded() != c.loaded || s.Failure != string(c.failure) || s.Entries.Empty() {
			t.Errorf("%s %q is %+v", c.source, c.slice, s)
		}
	}
	for _, tag := range []string{"facebook", "twitter"} {
		if _, kept := r.slice("geo", tag); kept {
			t.Errorf("the tag %s of a list no rule matched was kept", tag)
		}
	}
	if len(r.c.state.slices) != 11 {
		t.Errorf("%d slices", len(r.c.state.slices))
	}

	tv := r.c.world.routes["sr-tv"]
	ref := func(source domain.MatchSourceID, slice string) domain.SliceRef {
		return domain.SliceRef{Source: source, Slice: slice}
	}
	want := map[domain.RuleID][]domain.SliceRef{"r-streaming": {ref("streaming", "")}, "r-community": {ref("community", "")}, "r-video": {ref("geo", "netflix"), ref("geo", "youtube")},
		"r-games": {ref("geo", "steam")}, "r-gaming": {ref("geo", "epic")}, "r-ads-list": {ref("ads", "")}, domain.RuleID("r-" + proxy): {ref("roscom", "proxy:domains")},
		domain.RuleID("r-" + direct): {ref("roscom", "direct:ips")}, "r-retro": {ref("geo", "oldtag")}}
	if tv.Name != "tv" || len(tv.Rules) != len(want) {
		t.Fatalf("sr-tv is %+v", tv)
	}
	for _, rule := range tv.Rules {
		if !slices.Equal(rule.Refs, want[rule.ID]) || len(rule.Inline) != 0 {
			t.Errorf("rule %s refers to %v, want %v", rule.ID, rule.Refs, want[rule.ID])
		}
	}
	for rule, list := range map[domain.RuleID]string{"r-streaming": "streaming", "r-community": "community", "r-video": "video", "r-games": "games",
		"r-ads-list": "ads-list", domain.RuleID("r-" + proxy): proxy, domain.RuleID("r-" + direct): direct, "r-retro": "retro"} {
		if got := r.ruleTarget("tv", rule).ListDigest; got != digests[list] {
			t.Errorf("rule %s matches %s, which had %s", rule, got, digests[list])
		}
	}
	if kids := r.c.world.routes["sr-kids"]; len(kids.Rules) != 1 || !slices.Equal(kids.Rules[0].Refs, []domain.SliceRef{ref("streaming", "")}) {
		t.Errorf("sr-kids is %+v", kids)
	}
	if exit := r.c.state.slots["tv"].Slot.Intent.Exit(); exit != domain.RouteExit("sr-tv") {
		t.Errorf("tv is on %+v", exit)
	}
	if back, armed := r.c.state.slots["kids"].Slot.Intent.Revert(); !armed || back.Exit != domain.RouteExit("sr-kids") {
		t.Errorf("kids returns to %+v", back)
	}
	if n := countRows(t, r, `SELECT count(*) FROM owners WHERE id='rule/tv/r-gaming'`); n != 1 {
		t.Errorf("the rule that kept a tag of its own lost its owner: %d", n)
	}
	for key, want := range map[string]uint64{"match-source/ads": 9, "match-source/gone": 1, "route/sr-old": 1, "match-source/video": 1, "match-source/social": 1} {
		if got := r.c.state.retired[key]; got != want {
			t.Errorf("retired %s at %d, want %d", key, got, want)
		}
	}
	for _, key := range []string{"rule-source/ads", "list/ads", "list/gone", "split/sr-old"} {
		if _, kept := r.c.state.retired[key]; kept {
			t.Errorf("retired %s is still kept", key)
		}
	}

	r.applyRead("geo", r.bundleRead([]string{"epic", "netflix", "oldtag", "steam", "youtube"}, map[string]rulelist.ListRead{"netflix": r.took("netflix.example"),
		"youtube": r.took("youtube.example"), "steam": r.took("steam.example"), "epic": r.took("epic.example"), "oldtag": r.took("oldtag.example")}))
	for _, tag := range []string{"netflix", "youtube", "epic"} {
		if s := slice("geo", tag); !s.Loaded() || !slices.Equal(s.Entries.Domains, []string{"domain:" + tag + ".example"}) {
			t.Errorf("after a read %s is %+v", tag, s)
		}
	}
	if _, catalog, _ := r.c.state.lists["geo"].feedHolds().GeoDat(); len(catalog) != 5 {
		t.Errorf("the catalog after a read is %v", catalog)
	}
	if got := r.ruleTarget("tv", "r-video").Domains; !slices.Equal(got, []string{"domain:netflix.example", "domain:youtube.example"}) {
		t.Errorf("the video rule matches %v", got)
	}
}

// A schema 17 file whose split route matches one tag in two of its rules keeps it in the first, which
// took its traffic, and drops a rule left with none, with what its slot carried and owed of it.
func TestAnUpgradeDropsARuleOfNothingButRepeats(t *testing.T) {
	dir := v17Lists(t)
	old, err := openState(StatePath(dir), "")
	if err != nil {
		t.Fatal(err)
	}
	mustExec(t, old, `UPDATE rule_lists SET tags='["steam"]' WHERE id='gaming'`)
	mustExec(t, old, `INSERT INTO rule_pending VALUES('tv', 'r-gaming', 'e')`)
	old.Close()
	r := newRigAt(t, dir, t0.Add(2*time.Hour))
	if slices.ContainsFunc(r.c.world.routes["sr-tv"].Rules, func(rule domain.RouteRule) bool { return rule.ID == "r-gaming" }) {
		t.Error("the rule of a repeated tag alone was kept")
	}
	for _, q := range []string{`SELECT count(*) FROM owners WHERE id='rule/tv/r-gaming'`, `SELECT count(*) FROM rule_routes WHERE rule='r-gaming'`, `SELECT count(*) FROM rule_pending WHERE rule='r-gaming'`} {
		if n := countRows(t, r, q); n != 0 {
			t.Errorf("%s: %d", q, n)
		}
	}
}

// schemaOf is every table and index a file holds, by name, with what made it.
func schemaOf(t *testing.T, db *sql.DB) string {
	t.Helper()
	var out []string
	if err := scanAll(context.Background(), db, `SELECT name, COALESCE(sql, '') FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name`, func(r *sql.Rows) error {
		var name, text string
		err := r.Scan(&name, &text)
		out = append(out, name+": "+strings.Join(strings.Fields(text), " "))
		return err
	}); err != nil {
		t.Fatal(err)
	}
	return strings.Join(out, "\n")
}

// A new file and an upgraded one hold the same tables and indexes, and opening either again changes
// neither.
func TestAnUpgradedStoreIsANewOne(t *testing.T) {
	ctx := context.Background()
	open := func(dir string) string {
		t.Helper()
		st, q, err := openStore(ctx, dir)
		if err != nil {
			t.Fatal(err)
		}
		defer st.close()
		defer q.close()
		if v := schemaVersion(t, st.writer); v != stateSchemaVersion {
			t.Errorf("version %d", v)
		}
		return schemaOf(t, st.writer)
	}
	tables := func(schema string) string {
		var names []string
		for _, line := range strings.Split(schema, "\n") {
			name, _, _ := strings.Cut(line, ":")
			names = append(names, name)
		}
		return strings.Join(names, " ")
	}
	fresh := t.TempDir()
	want := open(fresh)
	if again := open(fresh); again != want {
		t.Errorf("a new file opened again:\n%s\nwant\n%s", again, want)
	}
	upgraded := v17Lists(t)
	got := open(upgraded)
	if tables(got) != tables(want) {
		t.Errorf("an upgraded file holds\n%s\nwant\n%s", tables(got), tables(want))
	}
	for _, line := range strings.Split(want, "\n") {
		if (strings.HasPrefix(line, "rule_") || strings.HasPrefix(line, "match_") || strings.HasPrefix(line, "routes") || strings.HasPrefix(line, "switch_events")) && !strings.Contains(got, line) {
			t.Errorf("the upgrade made %s otherwise", line)
		}
	}
	if again := open(upgraded); again != got {
		t.Error("an upgraded file changed when opened again")
	}
}

// Rows of rules whose slot another release deleted are nobody's, and a rule naming a list with no
// entries is a file this build didn't write.
func TestStoredRulesNeedTheirSlotAndTheirList(t *testing.T) {
	r := newTV(t)
	mustExec(t, r.c.store.writer, `INSERT INTO rule_pending VALUES('gone', 'r', 'e')`)
	r = r.reopened()
	if _, known := r.c.state.slots["gone"]; known || len(r.c.state.pending) != 0 {
		t.Errorf("slots %v, pending %v", r.c.state.slots, r.c.state.pending)
	}
	mustExec(t, r.c.store.writer, `DELETE FROM match_slices WHERE source_id='streaming'`)
	if _, _, err := r.c.store.recover(context.Background(), r.clock, r.c.timings); err == nil || !strings.Contains(err.Error(), "streaming") {
		t.Errorf("recovered a rule with no entries: %v", err)
	}
}

// A commit that fails leaves a rule owing its move, in memory and in state.db.
func TestARulesLandingThatFailsToCommitIsOwedStill(t *testing.T) {
	r := newTV(t)
	r.failAlone("u1")
	mustExec(t, r.c.store.writer, `CREATE TRIGGER fail_commit BEFORE INSERT ON landings BEGIN SELECT RAISE(ABORT,'commit fails'); END`)
	if err := r.c.applyReport(context.Background(), gateway.Report{Slots: []gateway.SlotReport{appliedReport(r.targetOf("tv"))}}); err == nil {
		t.Fatal("commit was not aborted")
	}
	mustExec(t, r.c.store.writer, `DROP TRIGGER fail_commit`)
	r = r.reopened()
	r.wantPending(streaming)
	r.runtimeReport("tv")
	r.wantPending()
}

// secretsOnDisk is every byte state.db and its WAL hold.
func secretsOnDisk(t *testing.T, dir string) string {
	t.Helper()
	var all strings.Builder
	files, err := filepath.Glob(StatePath(dir) + "*")
	if err != nil {
		t.Fatal(err)
	}
	for _, file := range files {
		data, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		all.Write(data)
	}
	return all.String()
}

// A feed's URL is a secret: no row but the secrets table holds it, and a replaced one and a deleted
// feed's leave nothing of it in the file.
func TestAFeedsURLIsASecretThatIsErased(t *testing.T) {
	r := newRig(t, t.TempDir())
	ctx := context.Background()
	r.single("remote", "Remote", "https://lists.example/a?token=first-token", "remote.example")
	for table, column := range map[string]string{"match_sources": "name || location", "match_source_fetches": "etag", "match_slices": "slice"} {
		if n := countRows(t, r, `SELECT count(*) FROM `+table+` WHERE CAST(`+column+` AS TEXT) LIKE '%token%'`); n != 0 {
			t.Errorf("%s holds the URL", table)
		}
	}
	if n := countRows(t, r, `SELECT count(*) FROM secrets WHERE value LIKE '%first-token%'`); n != 1 {
		t.Errorf("%d secrets hold the URL", n)
	}
	r.putList("remote", PutList{Name: "Renamed", Feed: &ListFeedInput{RefreshEvery: time.Hour}})
	if got := r.c.state.lists["remote"].Fetch.ETag; got == "" {
		t.Error("a save that kept the URL dropped its validators")
	}
	read := r.singleRead("remote.example\nmore.example")
	read.Basis = rulelist.SourceBasis{Source: "remote", Revision: r.c.state.lists["remote"].Revision}
	next := mustURL(t, "https://lists.example/a?token=second-token")
	r.putList("remote", PutList{Name: "Renamed", Feed: &ListFeedInput{URL: &next, RefreshEvery: time.Hour, Read: &read}})
	f, _ := r.c.state.lists["remote"].Feed()
	if s, _ := r.slice("remote", ""); r.c.state.lists["remote"].Fetch.ETag != "" || f.URLDigest != domain.URLDigest(next.Digest()) || len(s.Entries.Domains) != 2 {
		t.Errorf("a new URL left %+v, %+v", r.c.state.lists["remote"].Fetch, s)
	}
	r.settle()
	if disk := secretsOnDisk(t, r.dir); strings.Contains(disk, "first-token") || !strings.Contains(disk, "second-token") {
		t.Error("the file holds the replaced URL, or not the new one")
	}
	if _, err := r.c.accept(ctx, r.c.now(), DeleteList{ID: "remote", Expected: 3}); err != nil {
		t.Fatal(err)
	}
	r.settle()
	if strings.Contains(secretsOnDisk(t, r.dir), "second-token") {
		t.Error("the file holds a deleted feed's URL")
	}
	for _, table := range []string{"secrets", "match_sources", "match_source_fetches", "match_slices"} {
		if n := countRows(t, r, `SELECT count(*) FROM `+table); n != 0 {
			t.Errorf("%d rows left in %s", n, table)
		}
	}
	r.single("remote", "Remote", "https://lists.example/a?token=third-token", "remote.example")
	if got := r.c.state.lists["remote"].Revision; got != 4 {
		t.Errorf("a feed made again is at revision %d, want one past the last", got)
	}
}

// A stored rule on the WAN needs the core, though its slot's default is closed and no server is left.
func TestACoreIsNeededForARuleAlone(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	storeSlot(t, dir, domain.SourceExit("aurora"), domain.Closed(domain.NoUsableServer))
	if needed, err := CoreNeeded(ctx, dir); err != nil || needed {
		t.Fatalf("with nothing to run the core is needed: %t, %v", needed, err)
	}
	st, q, err := openStore(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	state, _, err := st.recover(ctx, t0, defaultTimings())
	if err != nil {
		t.Fatal(err)
	}
	row := state.slots["eu"]
	route, err := domain.NewRoute("sr-eu", 1, "EU split", domain.SourceExit("aurora"), []domain.RouteRule{on("streaming", domain.DirectExit())})
	if err != nil {
		t.Fatal(err)
	}
	if row.Slot.Intent, err = domain.NewIntent("EU", domain.RouteExit(route.ID), nil); err != nil {
		t.Fatal(err)
	}
	input := pastedList(t, "streaming", "video.example")
	err = st.commit(ctx, transaction{
		Routes: []domain.Route{route},
		Slots:  []slotRow{row.withRoute(streaming.Rule, routeState{Selection: domain.Direct()})},
		Lists:  []listState{{MatchSource: domain.ManualSource("streaming", 1, "streaming", input.Manual.Text)}},
		Slices: map[domain.SliceRef]domain.Slice{{Source: "streaming"}: {Entries: *input.Manual.Parsed, UpdatedAt: t0}}})
	if err != nil {
		t.Fatal(err)
	}
	st.close()
	q.close()
	if needed, err := CoreNeeded(ctx, dir); err != nil || !needed {
		t.Errorf("with a rule on the WAN the core isn't needed: %t, %v", needed, err)
	}
}

func TestListsRoundTripThroughTheStore(t *testing.T) {
	r := newRig(t, t.TempDir())
	r.single("one", "One", "https://lists.example/one", "a.example\n198.51.100.0/24")
	if err := r.makeFeed("bundle", "Bundle", "https://lists.example/geo.dat", r.bundleRead([]string{"netflix", "youtube"}, nil)); err != nil {
		t.Fatal(err)
	}
	if err := r.makeFeed("profile", "Roscom", "https://lists.example/p.json", r.profileRead(map[domain.ProfileBucket]string{domain.BlockSites: "ads.example", domain.DirectIP: "5.5.5.0/24"})); err != nil {
		t.Fatal(err)
	}
	r.paste("pasted", "pasted.example")
	tags := map[domain.MatchSourceID]rulelist.SourceRead{"bundle": r.bundleRead(nil, map[string]rulelist.ListRead{"netflix": r.took("netflix.example"), "youtube": r.took("youtube.example")})}
	tags["bundle"] = withBasis(tags["bundle"], "bundle", r.c.state.lists["bundle"].Revision)
	if err := r.saveRoute("home", "Home", domain.DirectExit(), tags, domain.RouteRule{ID: "r1", Inline: []string{"full:own.example"},
		Refs: []domain.SliceRef{{Source: "bundle", Slice: "netflix"}, {Source: "bundle", Slice: "youtube"}, {Source: "profile", Slice: "block:domains"}}, Exit: domain.BlockExit()}); err != nil {
		t.Fatal(err)
	}
	r.clock = r.clock.Add(time.Hour)
	r.applyRead("bundle", r.bundleRead([]string{"netflix"}, map[string]rulelist.ListRead{"netflix": r.took("netflix.example"), "youtube": lacked("youtube")}))
	r.applyRead("profile", r.failedRead("profile", rulelist.FailMissingTag, "geosite:gone"))
	lists, all, routes := r.c.state.lists, r.c.state.slices, r.c.world.routes
	again := r.reopened()
	if !reflect.DeepEqual(again.c.state.lists, lists) {
		t.Errorf("lists came back\n%+v\nwant\n%+v", again.c.state.lists, lists)
	}
	if !reflect.DeepEqual(again.c.state.slices, all) {
		t.Errorf("slices came back\n%+v\nwant\n%+v", again.c.state.slices, all)
	}
	if !reflect.DeepEqual(again.c.world.routes, routes) {
		t.Errorf("routes came back\n%+v\nwant\n%+v", again.c.world.routes, routes)
	}
}

// withBasis is read as the handler makes it of list id at revision.
func withBasis(read rulelist.SourceRead, id domain.MatchSourceID, revision domain.MatchSourceRevision) rulelist.SourceRead {
	read.Basis = rulelist.SourceBasis{Source: id, Revision: revision}
	return read
}

func TestTheStoreCodecsRoundTrip(t *testing.T) {
	for _, exit := range []domain.Exit{domain.ServerExit("a"), domain.GroupExit("g"), domain.SourceExit("s"), domain.RouteExit("r"), domain.AllExit(), domain.DirectExit(), domain.BlockExit()} {
		body, err := encodeExit(exit)
		if err != nil {
			t.Fatal(err)
		}
		if got, err := decodeExit(body); err != nil || got != exit {
			t.Errorf("%v came back %v, %v", exit, got, err)
		}
		if got, err := exitDTO(exit).admit(); err != nil || got != exit {
			t.Errorf("%v came off the wire %v, %v", exit, got, err)
		}
	}
	route := routeState{Selection: domain.Closed(domain.ConfirmedDead), LastServed: ref("a"), Owes: "o", Closed: "c"}
	body, err := encodeRoute(route)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := decodeRoute(body); err != nil || got != route {
		t.Errorf("%+v came back %+v, %v", route, got, err)
	}
	named, err := domain.NewRoute("home", 3, "Home", domain.DirectExit(), []domain.RouteRule{{ID: "r1", Inline: []string{"domain:a.example", "198.51.100.0/24"},
		Refs: []domain.SliceRef{{Source: "geo", Slice: "netflix"}, {Source: "pasted"}}, Exit: domain.GroupExit("g")}})
	if err != nil {
		t.Fatal(err)
	}
	body, err = encodeRouteRow(named)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := decodeRouteRow("home", 3, body); err != nil || !reflect.DeepEqual(got, named) {
		t.Errorf("%+v came back %+v, %v", named, got, err)
	}
	if _, err := decodeRouteRow("home", 3, []byte(`{"name":"Home","default":{"direct":true},"rules":[{"id":"r1","inline":["a.example"],"exit":{"block":true}}]}`)); err == nil {
		t.Error("an entry not in the core's syntax was read")
	}
}
