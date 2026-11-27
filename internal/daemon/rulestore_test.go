package daemon

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"sidegate/internal/catalogue"
	"sidegate/internal/domain"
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

func hasRuleColumn(t *testing.T, db *sql.DB) bool {
	t.Helper()
	var n int
	if err := db.QueryRow(`SELECT count(*) FROM pragma_table_info('landings') WHERE name='rule'`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n > 0
}

// v15State is a data dir holding the release fixture, a schema 15 file of the release before rules,
// with the rule tables schema 15 had and whatever rows add writes into them.
func v15State(t *testing.T, add ...string) string {
	t.Helper()
	dir := releaseState(t)
	db, err := openState(statePath(dir), "")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	mustExec(t, db, v15RuleTables)
	for _, statement := range add {
		mustExec(t, db, statement)
	}
	return dir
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

// kept are the tables of a schema 15 file the upgrade leaves as they were.
var kept = []string{"slots", "owners", "pending", "landings", "switch_events", "lineages", "groups", "sources", "fetch_state", "request_receipts", "records"}

// A state.db of the release before rules upgrades to this schema with every row it had, and its rules
// work from then on.
func TestAStoreFromBeforeRulesUpgradesWithEveryRow(t *testing.T) {
	ctx := context.Background()
	dir := releaseState(t)
	old, err := openState(statePath(dir), "")
	if err != nil {
		t.Fatal(err)
	}
	if v := schemaVersion(t, old); v != upgradableVersion || hasRuleColumn(t, old) {
		t.Fatalf("the stored file is at version %d, with the column %t", v, hasRuleColumn(t, old))
	}
	before := tableCounts(t, old, kept...)
	old.Close()

	r := newRigAt(t, dir, t0.Add(10*time.Minute))
	if v := schemaVersion(t, r.c.store.writer); v != stateSchemaVersion || !hasRuleColumn(t, r.c.store.writer) {
		t.Errorf("the upgraded file is at version %d, with the column %t", v, hasRuleColumn(t, r.c.store.writer))
	}
	if got := tableCounts(t, r.c.store.writer, kept...); !reflect.DeepEqual(got, before) {
		t.Errorf("rows %v, had %v", got, before)
	}
	if p, pending := r.c.state.pending[defaultOf("eu")]; !pending || p.Reason != domain.FailureMove || r.server("eu") != "b" {
		t.Fatalf("pending %+v on %s", p, r.server("eu"))
	}
	if usage, err := usageSince(ctx, r.c.store.writer, t0.Add(-time.Hour), r.clock); err != nil || len(usage.servers["a"]) == 0 {
		t.Errorf("served %v, %v", usage.servers, err)
	}
	r.runtimeReport("eu")
	r.paste("streaming", "video.example\n203.0.113.0/24")
	source := r.c.world.catalogue.All()[0].Source
	row := r.c.state.slots["eu"]
	if _, err := r.c.accept(ctx, PutSplitRoute{ID: "sr-eu", Name: "EU split", Default: row.Slot.Intent.Exit(), Rules: []domain.SlotRule{on("streaming", domain.SourceExit(source))}}); err != nil {
		t.Fatal(err)
	}
	with, err := domain.NewIntent(row.Slot.Intent.Name(), domain.SplitExit("sr-eu"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := r.c.accept(ctx, PutSlot{ID: "eu", Expected: row.Slot.Version, Intent: with}); err != nil {
		t.Fatal(err)
	}
	r.c.evidence.epoch = "e1"
	r.frame(domain.WANUp, r.probe("a", domain.Succeeded, 10), r.probe("b", domain.Succeeded, 20))
	r.runtimeReport("eu")
	r.wantPending()
	carried := r.on("eu", "streaming")
	r = r.reopened()
	if got := r.on("eu", "streaming"); got != carried {
		t.Errorf("the rule came back on %s, was on %s", got, carried)
	}
	if got := r.targetOf("eu").Rules; len(got) != 1 || !slices.Equal(got[0].Domains, []string{"domain:video.example"}) || !slices.Equal(got[0].IPs, []string{"203.0.113.0/24"}) {
		t.Errorf("the plan's rules came back %+v", got)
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
	upgraded := v15State(t)
	got := open(upgraded)
	if tables(got) != tables(want) {
		t.Errorf("an upgraded file holds\n%s\nwant\n%s", tables(got), tables(want))
	}
	for _, line := range strings.Split(want, "\n") {
		if strings.HasPrefix(line, "rule_") && !strings.Contains(got, line) {
			t.Errorf("the upgrade made %s otherwise", line)
		}
	}
	if again := open(upgraded); again != got {
		t.Error("an upgraded file changed when opened again")
	}
}

// oldList is a schema 15 rule list of a URL, and the URL's secret.
func oldList(id, ref string, revision int) []string {
	return []string{
		fmt.Sprintf(`INSERT INTO rule_lists VALUES('%s', %d, '{"name":"%s","remote":{"Location":"%s","RefreshEvery":3600000000000}}')`, id, revision, id, ref),
		fmt.Sprintf(`INSERT INTO secrets VALUES('%s', 'https://lists.example/%s?token=old-%s-token')`, ref, id, id),
		fmt.Sprintf(`INSERT INTO rule_list_fetch VALUES('%s', '{"etag":"e"}')`, id),
		fmt.Sprintf(`INSERT INTO rule_list_entries VALUES('%s', 'd', 'domain:a.example', '')`, id),
	}
}

// Rule lists no rule matches are retired by the upgrade, and the URLs they alone held forgotten and
// erased, while every other row stays: a split route of no rules, every other secret, and the rest.
func TestAnUpgradeRetiresTheOldRuleLists(t *testing.T) {
	statements := append(oldList("old", "list/old/url/abcd", 3), oldList("other", "list/other/url/ef01", 1)...)
	statements = append(statements, `INSERT INTO secrets VALUES('list/stray/url/0000', 'https://lists.example/stray?token=stray-token')`,
		`INSERT INTO split_routes VALUES('sr-empty', 2, '{"name":"Empty","default":{"direct":true}}')`)
	dir := v15State(t, statements...)
	old, err := openState(statePath(dir), "")
	if err != nil {
		t.Fatal(err)
	}
	before := tableCounts(t, old, kept...)
	var secrets int
	if err := old.QueryRow(`SELECT count(*) FROM secrets WHERE ref NOT LIKE 'list/old/%' AND ref NOT LIKE 'list/other/%'`).Scan(&secrets); err != nil {
		t.Fatal(err)
	}
	old.Close()

	r := newRigAt(t, dir, t0.Add(10*time.Minute))
	if got := tableCounts(t, r.c.store.writer, kept...); !reflect.DeepEqual(got, before) {
		t.Errorf("rows %v, had %v", got, before)
	}
	if got := countRows(t, r, `SELECT count(*) FROM secrets`); got != secrets {
		t.Errorf("%d secrets, want the %d no old list held", got, secrets)
	}
	if r.c.state.retired[retiredList("old")] != 3 || r.c.state.retired[retiredList("other")] != 1 || len(r.c.state.lists) != 0 {
		t.Errorf("retired %v, lists %v", r.c.state.retired, r.c.state.lists)
	}
	if _, kept := r.c.world.splits["sr-empty"]; !kept {
		t.Error("the split route of no rules is gone")
	}
	if r.c.state.secrets["list/stray/url/0000"].IsZero() {
		t.Error("a secret no old list held is gone")
	}
	r.settle()
	if disk := secretsOnDisk(t, r.dir); strings.Contains(disk, "old-old-token") || strings.Contains(disk, "old-other-token") || !strings.Contains(disk, "stray-token") {
		t.Error("the file holds an old list's URL, or lost one no list held")
	}
	r.paste("old", "a.example")
	if got := r.c.state.lists["old"].Revision; got != 4 {
		t.Errorf("a list made again under a retired id is at revision %d", got)
	}
}

// An upgrade whose split routes, or legacy slot rules, still match an old rule list, or whose split
// route doesn't decode, changes nothing and names each.
func TestAnUpgradeRefusesRulesOfTheOldLists(t *testing.T) {
	ctx := context.Background()
	for name, c := range map[string]struct {
		rows  []string
		names []string
	}{
		"a split route's rule": {[]string{`INSERT INTO split_routes VALUES('sr-tv', 1, '{"name":"TV","default":{"direct":true},"rules":[{"id":"r-old","list":"old","exit":{"block":true}}]}')`},
			[]string{"split route sr-tv rule r-old matches rule list old"}},
		"a legacy slot rule":                {[]string{`INSERT INTO slot_rules VALUES('eu', 0, 'r-old', 'old', '{"block":true}')`}, []string{"slot eu rule r-old matches rule list old"}},
		"a split route that doesn't decode": {[]string{`INSERT INTO split_routes VALUES('sr-bad', 1, 'not json')`}, []string{"split route sr-bad doesn't decode"}},
		"a split route with no default exit": {[]string{`INSERT INTO split_routes VALUES('sr-nodefault', 3, '{"name":"TV","rules":[]}')`},
			[]string{"split route sr-nodefault doesn't decode"}},
	} {
		t.Run(name, func(t *testing.T) {
			dir := v15State(t, append(oldList("old", "list/old/url/abcd", 2), c.rows...)...)
			before, err := os.ReadFile(statePath(dir))
			if err != nil {
				t.Fatal(err)
			}
			_, _, err = openStore(ctx, dir)
			if err == nil {
				t.Fatal("upgraded")
			}
			for _, want := range c.names {
				if !strings.Contains(err.Error(), want) {
					t.Errorf("%v doesn't name %q", err, want)
				}
			}
			db, err := openState(statePath(dir), "")
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			if v := schemaVersion(t, db); v != upgradableVersion {
				t.Errorf("the file is at version %d", v)
			}
			if got := tableCounts(t, db, "rule_lists", "rule_list_entries", "rule_list_fetch"); got["rule_lists"] != 1 || got["rule_list_entries"] != 1 || got["rule_list_fetch"] != 1 {
				t.Errorf("the old rule tables hold %v", got)
			}
			var sources int
			if err := db.QueryRow(`SELECT count(*) FROM sqlite_schema WHERE name='rule_sources'`).Scan(&sources); err != nil || sources != 0 {
				t.Errorf("the refused upgrade made rule_sources: %d, %v", sources, err)
			}
			_ = before
		})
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
	mustExec(t, r.c.store.writer, `DELETE FROM rule_list_snapshots WHERE list_id='streaming'`)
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
	files, err := filepath.Glob(statePath(dir) + "*")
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

// A rule source's URL is a secret: no row but the secrets table holds it, and a replaced one and a
// deleted source's leave nothing of it in the file.
func TestARuleSourcesURLIsASecretThatIsErased(t *testing.T) {
	r := newRig(t, t.TempDir())
	ctx := context.Background()
	r.single("remote", "remote-list", "Remote", "https://lists.example/a?token=first-token", "remote.example")
	for _, table := range []string{"rule_sources", "rule_source_fetches", "rule_lists"} {
		if n := countRows(t, r, `SELECT count(*) FROM `+table+` WHERE CAST(`+map[string]string{"rule_sources": "name || location", "rule_source_fetches": "etag", "rule_lists": "name"}[table]+` AS TEXT) LIKE '%token%'`); n != 0 {
			t.Errorf("%s holds the URL", table)
		}
	}
	if n := countRows(t, r, `SELECT count(*) FROM secrets WHERE value LIKE '%first-token%'`); n != 1 {
		t.Errorf("%d secrets hold the URL", n)
	}
	if _, err := r.c.accept(ctx, PutRuleSource{ID: "remote", Expected: 1, Name: "Renamed", RefreshEvery: time.Hour}); err != nil {
		t.Fatal(err)
	}
	if got := r.c.state.ruleSources["remote"].Fetch.ETag; got == "" {
		t.Error("a save that kept the URL dropped its validators")
	}
	read := r.singleRead("remote.example\nmore.example")
	src := r.c.state.ruleSources["remote"]
	read.Basis = rulelist.SourceBasis{Source: "remote", Revision: src.Revision, Members: membersOf(childrenOf(r.c.state.lists, "remote")), FetchGen: r.c.fetchGens["remote"]}
	next := mustURL(t, "https://lists.example/a?token=second-token")
	if _, err := r.c.accept(ctx, PutRuleSource{ID: "remote", Expected: 2, Name: "Renamed", URL: &next, RefreshEvery: time.Hour, Read: &read}); err != nil {
		t.Fatal(err)
	}
	src = r.c.state.ruleSources["remote"]
	if src.Fetch.ETag != "" || src.URLDigest != domain.URLDigest(next.Digest()) || len(r.c.state.lists["remote-list"].Snapshot.Domains) != 2 {
		t.Errorf("a new URL left %+v, %+v", src.Fetch, r.c.state.lists["remote-list"].Snapshot)
	}
	r.settle()
	if disk := secretsOnDisk(t, r.dir); strings.Contains(disk, "first-token") || !strings.Contains(disk, "second-token") {
		t.Error("the file holds the replaced URL, or not the new one")
	}
	if _, err := r.c.accept(ctx, DeleteRuleSource{ID: "remote", Expected: 3}); err != nil {
		t.Fatal(err)
	}
	r.settle()
	if strings.Contains(secretsOnDisk(t, r.dir), "second-token") {
		t.Error("the file holds a deleted source's URL")
	}
	for _, table := range []string{"secrets", "rule_sources", "rule_source_fetches", "rule_lists", "rule_list_snapshots", "rule_list_states"} {
		if n := countRows(t, r, `SELECT count(*) FROM `+table); n != 0 {
			t.Errorf("%d rows left in %s", n, table)
		}
	}
	r.single("remote", "remote-list", "Remote", "https://lists.example/a?token=third-token", "remote.example")
	if got, list := r.c.state.ruleSources["remote"].Revision, r.c.state.lists["remote-list"].Revision; got != 4 || list != 3 {
		t.Errorf("a source made again is at revision %d and its list at %d, want one past the last", got, list)
	}
}

// A stored rule on the WAN needs the core, though its slot's default is closed and no server is left.
func TestACoreIsNeededForARuleAlone(t *testing.T) {
	ctx := context.Background()
	r := newInstallRig(t)
	r.mustRun(r.request(Install, r.release("one")))
	r.storeSlot(domain.SourceExit("aurora"), domain.Closed(domain.NoUsableServer))
	if needed, err := coreNeeded(ctx, r.data); err != nil || needed {
		t.Fatalf("with nothing to run the core is needed: %t, %v", needed, err)
	}
	st, q, err := openStore(ctx, r.data)
	if err != nil {
		t.Fatal(err)
	}
	state, _, err := st.recover(ctx, t0, defaultTimings())
	if err != nil {
		t.Fatal(err)
	}
	row := state.slots["eu"]
	sr, err := domain.NewSplitRoute("sr-eu", 1, "EU split", domain.SourceExit("aurora"), []domain.SlotRule{on("streaming", domain.DirectExit())})
	if err != nil {
		t.Fatal(err)
	}
	if row.Slot.Intent, err = domain.NewIntent("EU", domain.SplitExit(sr.ID)); err != nil {
		t.Fatal(err)
	}
	input := pastedList(t, "streaming", "video.example")
	err = st.commit(ctx, transaction{
		SplitRoutes:   []domain.SplitRoute{sr},
		Slots:         []slotRow{row.withRoute(streaming.Rule, routeState{Selection: domain.Direct()})},
		RuleLists:     []domain.RuleList{{ID: "streaming", Revision: 1, Name: "streaming", Origin: domain.ManualRuleList(domain.RuleListManual{Text: input.Manual.Text})}},
		ListSnapshots: map[domain.RuleListID]domain.RuleListSnapshot{"streaming": *input.Manual.Parsed}})
	if err != nil {
		t.Fatal(err)
	}
	st.close()
	q.close()
	if needed, err := coreNeeded(ctx, r.data); err != nil || !needed {
		t.Errorf("with a rule on the WAN the core isn't needed: %t, %v", needed, err)
	}
}

func TestRuleSourcesRoundTripThroughTheStore(t *testing.T) {
	r := newRig(t, t.TempDir())
	r.single("one", "one-list", "One", "https://lists.example/one", "a.example\n198.51.100.0/24")
	tags, _ := domain.TagsPick([]string{"netflix", "youtube"})
	if err := r.makeSource("bundle", "Bundle", "https://lists.example/geo.dat", SourceInitial{Shape: domain.ShapeBundle, ListID: "streaming", ListName: "Streaming", Tags: tags.Tags()},
		r.bundleRead(map[domain.RuleListID]rulelist.ListRead{"streaming": r.took("netflix.example")})); err != nil {
		t.Fatal(err)
	}
	if err := r.makeSource("profile", "Roscom", "https://lists.example/p.json", SourceInitial{Shape: domain.ShapeProfile},
		r.profileRead(map[domain.ProfileBucket]string{domain.BlockSites: "ads.example", domain.DirectIP: "5.5.5.0/24"})); err != nil {
		t.Fatal(err)
	}
	r.paste("pasted", "pasted.example")
	r.clock = r.clock.Add(time.Hour)
	r.applyRead("bundle", r.bundleRead(map[domain.RuleListID]rulelist.ListRead{"streaming": lacked("youtube")}))
	r.applyRead("profile", r.failedRead("profile", catalogue.FailMissingTag, "geosite:gone"))
	sources, lists := r.c.state.ruleSources, r.c.state.lists
	again := r.reopened()
	if !reflect.DeepEqual(again.c.state.ruleSources, sources) {
		t.Errorf("sources came back\n%+v\nwant\n%+v", again.c.state.ruleSources, sources)
	}
	if !reflect.DeepEqual(again.c.state.lists, lists) {
		t.Errorf("lists came back\n%+v\nwant\n%+v", again.c.state.lists, lists)
	}
}

func TestTheStoreCodecsRoundTrip(t *testing.T) {
	for _, exit := range []domain.Exit{domain.ServerExit("a"), domain.GroupExit("g"), domain.SourceExit("s"), domain.AllExit(), domain.DirectExit(), domain.BlockExit()} {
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
}
