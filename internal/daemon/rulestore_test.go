package daemon

import (
	"context"
	"database/sql"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"sidegate/internal/domain"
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

// A state.db of the release before rules opens with every row it had, keeps rule lists and split routes
// from then on, and stays at the schema version that release reads, with each of that release's own
// statements still running on it.
func TestAStoreFromBeforeRulesOpensAndStaysReadableByIt(t *testing.T) {
	ctx := context.Background()
	dir := releaseState(t)
	old, err := openState(statePath(dir), "")
	if err != nil {
		t.Fatal(err)
	}
	if v := schemaVersion(t, old); v != 15 || hasRuleColumn(t, old) {
		t.Fatalf("the stored file is at version %d, with the column %t", v, hasRuleColumn(t, old))
	}
	count := func(db *sql.DB, table string) (n int) {
		t.Helper()
		if err := db.QueryRow(`SELECT count(*) FROM ` + table).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	kept := map[string]int{}
	for _, table := range []string{"slots", "owners", "pending", "landings", "switch_events", "lineages", "groups", "sources"} {
		kept[table] = count(old, table)
	}
	var intent []byte
	if err := old.QueryRow(`SELECT intent FROM slots WHERE id='eu'`).Scan(&intent); err != nil {
		t.Fatal(err)
	}
	old.Close()

	r := newRigAt(t, dir, t0.Add(10*time.Minute))
	for table, n := range kept {
		if got := count(r.c.store.writer, table); got != n {
			t.Errorf("%s holds %d rows, had %d", table, got, n)
		}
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
	with, err := domain.NewIntentWithRules(row.Slot.Intent.Name(), row.Slot.Intent.Exit(), []domain.SlotRule{on("streaming", domain.SourceExit(source))})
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
	if carried != "a" && carried != "b" {
		t.Fatalf("the rule is on %s", carried)
	}
	r = r.reopened()
	if v := schemaVersion(t, r.c.store.writer); v != 15 {
		t.Errorf("the file is at version %d", v)
	}
	if got := r.on("eu", "streaming"); got != carried {
		t.Errorf("the rule came back on %s, was on %s", got, carried)
	}
	if got := r.targetOf("eu").Rules; len(got) != 1 || !slices.Equal(got[0].Domains, []string{"domain:video.example"}) || !slices.Equal(got[0].IPs, []string{"203.0.113.0/24"}) {
		t.Errorf("the plan's rules came back %+v", got)
	}
	var now []byte
	if err := r.c.store.writer.QueryRow(`SELECT intent FROM slots WHERE id='eu'`).Scan(&now); err != nil || string(now) != string(intent) {
		t.Errorf("the slot's intent went from %s to %s, %v", intent, now, err)
	}
	for _, statement := range []string{
		`INSERT INTO slots SELECT 'copy', version, deleting, intent, allocation, carries, created FROM slots WHERE id='eu'`,
		`INSERT INTO landings(slot, event, at) VALUES('copy', NULL, 1)`,
		`INSERT INTO pending VALUES('copy', 'e')`,
		`DELETE FROM landings WHERE seq IN (SELECT seq FROM landings l WHERE at<1 AND (event IS NULL AND NOT EXISTS (SELECT 1 FROM landings o WHERE o.slot=l.slot AND o.seq<l.seq)))`,
	} {
		mustExec(t, r.c.store.writer, statement)
	}
	var rule string
	if err := r.c.store.writer.QueryRow(`SELECT rule FROM landings WHERE slot='copy'`).Scan(&rule); err != nil || rule != "" {
		t.Errorf("a landing that release makes is of rule %q, %v", rule, err)
	}
}

// A new file, one opened again, and one an interrupted open left without the column, all come out alike.
func TestAStoreGainsItsRuleTablesOnce(t *testing.T) {
	dir := t.TempDir()
	db, err := openState(statePath(dir), "")
	if err != nil {
		t.Fatal(err)
	}
	mustExec(t, db, stateSchema)
	mustExec(t, db, "PRAGMA user_version=15")
	mustExec(t, db, `CREATE TABLE rule_lists(id TEXT PRIMARY KEY, revision INTEGER NOT NULL, body BLOB NOT NULL) WITHOUT ROWID`)
	db.Close()
	schema := func(dir string) string {
		t.Helper()
		st, q, err := openStore(context.Background(), dir)
		if err != nil {
			t.Fatal(err)
		}
		defer st.close()
		defer q.close()
		if v := schemaVersion(t, st.writer); v != 15 || !hasRuleColumn(t, st.writer) {
			t.Errorf("version %d, column %t", v, hasRuleColumn(t, st.writer))
		}
		var names []string
		if err := scanAll(context.Background(), st.writer, `SELECT name FROM sqlite_schema ORDER BY name`, func(r *sql.Rows) error {
			var name string
			err := r.Scan(&name)
			names = append(names, name)
			return err
		}); err != nil {
			t.Fatal(err)
		}
		return strings.Join(names, " ")
	}
	want := schema(t.TempDir())
	for range 2 {
		if got := schema(dir); got != want {
			t.Errorf("schema\n%s\nwant\n%s", got, want)
		}
	}
}

// Rows of rules whose slot another release deleted are nobody's, and a rule naming a list with no
// entries is a file this build didn't write.
func TestStoredRulesNeedTheirSlotAndTheirList(t *testing.T) {
	r := newTV(t)
	mustExec(t, r.c.store.writer, `INSERT INTO slot_rules VALUES('gone', 0, 'r', 'streaming', '{"direct":true}')`)
	mustExec(t, r.c.store.writer, `INSERT INTO rule_pending VALUES('gone', 'r', 'e')`)
	r = r.reopened()
	if _, known := r.c.state.slots["gone"]; known || len(r.c.state.pending) != 0 {
		t.Errorf("slots %v, pending %v", r.c.state.slots, r.c.state.pending)
	}
	mustExec(t, r.c.store.writer, `DELETE FROM rule_list_entries WHERE list='streaming'`)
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

// A remote list's URL is a secret: no row but the secrets table holds it, and a replaced one and a
// deleted list's leave nothing of it in the file.
func TestARuleListsURLIsASecretThatIsErased(t *testing.T) {
	r := newRig(t, t.TempDir())
	url := func(token string) domain.Secret { return domain.NewSecret("https://lists.example/a?token=" + token) }
	remote := func(u domain.Secret) RuleListInput {
		return RuleListInput{Name: "Remote", Remote: &RuleListRemoteInput{URL: u, RefreshEvery: time.Hour}}
	}
	r.putList("remote", remote(url("first-token")))
	var body string
	if err := r.c.store.writer.QueryRow(`SELECT body FROM rule_lists`).Scan(&body); err != nil || strings.Contains(body, "token") || strings.Contains(body, "lists.example") {
		t.Errorf("the list's body holds %s, %v", body, err)
	}
	if n := countRows(t, r, `SELECT count(*) FROM secrets WHERE value LIKE '%first-token%'`); n != 1 {
		t.Errorf("%d secrets hold the URL", n)
	}
	r.refreshList("remote", "remote.example")
	r.putList("remote", remote(domain.Secret{}))
	if got := r.c.state.lists["remote"].Fetch.ETag; got == "" {
		t.Error("a save that kept the URL dropped its validators")
	}
	r.putList("remote", remote(url("second-token")))
	list := r.c.state.lists["remote"]
	if list.Fetch.ETag != "" || !list.Fetch.CheckedAt.IsZero() || list.Fetch.UpdatedAt.IsZero() || list.Snapshot.Empty() {
		t.Errorf("a new URL left %+v with %d domains", list.Fetch, len(list.Snapshot.Domains))
	}
	if disk := secretsOnDisk(t, r.dir); strings.Contains(disk, "first-token") || !strings.Contains(disk, "second-token") {
		t.Error("the file holds the replaced URL, or not the new one")
	}
	if _, err := r.c.accept(context.Background(), DeleteRuleList{ID: "remote"}); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(secretsOnDisk(t, r.dir), "second-token") {
		t.Error("the file holds a deleted list's URL")
	}
	for _, table := range []string{"secrets", "rule_lists", "rule_list_fetch", "rule_list_entries"} {
		if n := countRows(t, r, `SELECT count(*) FROM `+table); n != 0 {
			t.Errorf("%d rows left in %s", n, table)
		}
	}
	r.putList("remote", remote(url("third-token")))
	if got := r.c.state.lists["remote"].Revision; got != 4 {
		t.Errorf("a list made again is at revision %d, want one past the last", got)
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
	if row.Slot.Intent, err = domain.NewIntentWithRules("EU", domain.SourceExit("aurora"), []domain.SlotRule{on("streaming", domain.DirectExit())}); err != nil {
		t.Fatal(err)
	}
	input := pastedList(t, "streaming", "video.example")
	err = st.commit(ctx, transaction{Slots: []slotRow{row.withRoute(streaming.Rule, routeState{Selection: domain.Direct()})},
		RuleLists:   []domain.RuleList{{ID: "streaming", Revision: 1, Name: "streaming", Origin: domain.ManualRuleList(domain.RuleListManual{Text: input.Manual.Text})}},
		ListEntries: map[domain.RuleListID]domain.RuleListSnapshot{"streaming": *input.Manual.Parsed}})
	if err != nil {
		t.Fatal(err)
	}
	st.close()
	q.close()
	if needed, err := coreNeeded(ctx, r.data); err != nil || !needed {
		t.Errorf("with a rule on the WAN the core isn't needed: %t, %v", needed, err)
	}
}

func TestRuleListsCodecRoundTrips(t *testing.T) {
	for _, l := range []domain.RuleList{
		{ID: "r", Revision: 2, Name: "R", Origin: domain.RemoteRuleList(domain.RuleListRemote{Location: "list/r/url", RefreshEvery: time.Hour, Paused: true})},
		{ID: "m", Revision: 3, Name: "M", Origin: domain.ManualRuleList(domain.RuleListManual{Text: "a.example\n"})},
	} {
		body, err := encodeRuleList(l)
		if err != nil {
			t.Fatal(err)
		}
		got, err := decodeRuleList(l.ID, l.Revision, body)
		if err != nil {
			t.Fatal(err)
		}
		if again, _ := encodeRuleList(got); string(again) != string(body) || got.Name != l.Name {
			t.Errorf("%+v came back %+v", l, got)
		}
	}
	if _, err := decodeRuleList("x", 1, []byte(`{"name":"X"}`)); err == nil {
		t.Error("a list of no origin decoded")
	}
	fetch := ruleListFetch{RuleListFetchState: domain.RuleListFetchState{ETag: "e", LastModified: "m", CheckedAt: t0, UpdatedAt: t0, Failures: 2, Failure: "timeout", RetryAfter: t0}, Skipped: 3}
	body, err := encodeListFetch(fetch)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := decodeListFetch(body); err != nil || got != fetch {
		t.Errorf("%+v came back %+v, %v", fetch, got, err)
	}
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
	if body, err = encodeRoute(route); err != nil {
		t.Fatal(err)
	}
	if got, err := decodeRoute(body); err != nil || got != route {
		t.Errorf("%+v came back %+v, %v", route, got, err)
	}
}
