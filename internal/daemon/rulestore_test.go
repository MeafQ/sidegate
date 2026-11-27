package daemon

import (
	"context"
	"database/sql"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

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

// kept are the tables of a schema 16 file the upgrade keeps every row of.
var kept = []string{"slots", "owners", "pending", "landings", "switch_events", "lineages", "groups", "sources", "fetch_state", "request_receipts", "records"}

// storedMemory is each owner row's memory as state.db holds it, by owner, with the storage class it has.
func storedMemory(t *testing.T, db *sql.DB) (map[string]map[string]json.RawMessage, map[string]string) {
	t.Helper()
	rows, classes := map[string]map[string]json.RawMessage{}, map[string]string{}
	if err := scanAll(context.Background(), db, `SELECT id, memory, typeof(memory) FROM owners`, func(r *sql.Rows) error {
		var id, class string
		var body []byte
		if err := r.Scan(&id, &body, &class); err != nil {
			return err
		}
		var fields map[string]json.RawMessage
		if err := json.Unmarshal(body, &fields); err != nil {
			return err
		}
		rows[id], classes[id] = fields, class
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	return rows, classes
}

// A state.db of the release whose groups, sources and All servers took a server picked by hand upgrades
// to this schema with every row it had. Its move to a picked server is history told as a change of Exit,
// which its landing still reads, every owner's memory is stored again without the pick and its hold, and
// an owner's unshown move to a picked server is a change of Exit too.
func TestAStoreOfPicksByHandUpgradesWithEveryRow(t *testing.T) {
	ctx := context.Background()
	const picked = "group/all-good-1793793780000-2"
	dir := v16State(t)
	old, err := openState(StatePath(dir), "")
	if err != nil {
		t.Fatal(err)
	}
	if v := schemaVersion(t, old); v != upgradableVersion {
		t.Fatalf("the stored file is at version %d", v)
	}
	var reason int
	if err := old.QueryRow(`SELECT reason FROM switch_events WHERE id=?`, picked).Scan(&reason); err != nil || reason != 11 {
		t.Fatalf("the stored move to a picked server has reason %d, %v", reason, err)
	}
	if _, err := landingsSince(ctx, old, t0.Add(-time.Hour)); err != nil {
		t.Fatalf("the stored landings don't read: %v", err)
	}
	memories, _ := storedMemory(t, old)
	if _, held := memories["builtin/all"]["preferred"]; !held {
		t.Fatalf("the stored All servers holds no pick: %v", memories["builtin/all"])
	}
	if _, queued := memories["source/good"]["pick"]; !queued {
		t.Fatalf("the stored source holds no queued pick: %v", memories["source/good"])
	}
	before := tableCounts(t, old, kept...)
	old.Close()

	r := newRigAt(t, dir, t0.Add(10*time.Minute))
	db := r.c.store.writer
	if v := schemaVersion(t, db); v != stateSchemaVersion {
		t.Errorf("the upgraded file is at version %d", v)
	}
	if got := tableCounts(t, db, kept...); !reflect.DeepEqual(got, before) {
		t.Errorf("rows %v, had %v", got, before)
	}
	if got := countRows(t, r, `SELECT count(*) FROM switch_events WHERE reason=11`); got != 0 {
		t.Errorf("%d switches keep the retired reason", got)
	}
	if err := db.QueryRow(`SELECT reason FROM switch_events WHERE id=?`, picked).Scan(&reason); err != nil || domain.Reason(reason) != domain.ExitChanged {
		t.Errorf("the move to a picked server has reason %d, %v, want a change of Exit", reason, err)
	}
	landings, err := landingsSince(ctx, db, t0.Add(-time.Hour))
	if err != nil {
		t.Fatalf("the upgraded landings don't read: %v", err)
	}
	if !slices.ContainsFunc(landings, func(l landing) bool {
		return l.Move != nil && l.Move.ID == picked && l.Move.Reason == domain.ExitChanged
	}) {
		t.Errorf("no landing reads the move to a picked server as a change of Exit: %+v", landings)
	}
	memories, classes := storedMemory(t, db)
	for id, fields := range memories {
		for _, retired := range []string{"preferred", "pick"} {
			if _, held := fields[retired]; held {
				t.Errorf("owner %s still stores %q", id, retired)
			}
		}
		if classes[id] != "blob" {
			t.Errorf("owner %s's memory is a %s", id, classes[id])
		}
	}
	if m := r.c.state.owners[domain.SourceOwner("good")]; m.Unshown == nil || m.Unshown.Reason != domain.ExitChanged {
		t.Errorf("the source's unshown move is %+v, want a change of Exit", m.Unshown)
	}
	if m := r.c.state.owners[domain.GroupOwner("all-good")]; m.Unshown == nil || m.Unshown.Reason != domain.FailureMove {
		t.Errorf("the group's unshown move is %+v, want the failure move it was", m.Unshown)
	}
	var on string
	if err := db.QueryRow(`SELECT tbl_name FROM sqlite_schema WHERE type='index' AND name='switch_events_applied'`).Scan(&on); err != nil || on != "switch_events" {
		t.Errorf("switch_events_applied is on %q, %v", on, err)
	}
	if p, pending := r.c.state.pending[defaultOf("eu")]; !pending || p.Reason != domain.FailureMove || r.server("eu") != "b" {
		t.Fatalf("pending %+v on %s", p, r.server("eu"))
	}
	if usage, err := usageSince(ctx, db, t0.Add(-time.Hour), r.clock); err != nil || len(usage.servers["a"]) == 0 {
		t.Errorf("served %v, %v", usage.servers, err)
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
	upgraded := v16State(t)
	got := open(upgraded)
	if tables(got) != tables(want) {
		t.Errorf("an upgraded file holds\n%s\nwant\n%s", tables(got), tables(want))
	}
	for _, line := range strings.Split(want, "\n") {
		if (strings.HasPrefix(line, "rule_") || strings.HasPrefix(line, "switch_events")) && !strings.Contains(got, line) {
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
	if _, err := r.c.accept(ctx, r.c.now(), PutRuleSource{ID: "remote", Expected: 1, Name: "Renamed", RefreshEvery: time.Hour}); err != nil {
		t.Fatal(err)
	}
	if got := r.c.state.ruleSources["remote"].Fetch.ETag; got == "" {
		t.Error("a save that kept the URL dropped its validators")
	}
	read := r.singleRead("remote.example\nmore.example")
	src := r.c.state.ruleSources["remote"]
	read.Basis = rulelist.SourceBasis{Source: "remote", Revision: src.Revision, Members: membersOf(childrenOf(r.c.state.lists, "remote")), FetchGen: r.c.fetchGens["remote"]}
	next := mustURL(t, "https://lists.example/a?token=second-token")
	if _, err := r.c.accept(ctx, r.c.now(), PutRuleSource{ID: "remote", Expected: 2, Name: "Renamed", URL: &next, RefreshEvery: time.Hour, Read: &read}); err != nil {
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
	if _, err := r.c.accept(ctx, r.c.now(), DeleteRuleSource{ID: "remote", Expected: 3}); err != nil {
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
	sr, err := domain.NewSplitRoute("sr-eu", 1, "EU split", domain.SourceExit("aurora"), []domain.SlotRule{on("streaming", domain.DirectExit())})
	if err != nil {
		t.Fatal(err)
	}
	if row.Slot.Intent, err = domain.NewIntent("EU", domain.SplitExit(sr.ID), nil); err != nil {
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
	if needed, err := CoreNeeded(ctx, dir); err != nil || !needed {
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
	r.applyRead("profile", r.failedRead("profile", rulelist.FailMissingTag, "geosite:gone"))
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
