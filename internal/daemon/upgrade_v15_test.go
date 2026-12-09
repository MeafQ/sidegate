package daemon

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"sidegate/internal/domain"
)

// v010Schema is state.db as v0.1.0 made it: schema 15, no rule tables, and landings without a rule.
const v010Schema = `
CREATE TABLE meta(key TEXT PRIMARY KEY, value INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE settings(id INTEGER PRIMARY KEY CHECK(id=1), body BLOB NOT NULL);
CREATE TABLE secrets(ref TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE sources(id TEXT PRIMARY KEY, body BLOB NOT NULL) WITHOUT ROWID;
CREATE TABLE fetch_state(source TEXT PRIMARY KEY, body BLOB NOT NULL) WITHOUT ROWID;
CREATE TABLE lineages(id TEXT PRIMARY KEY, source TEXT NOT NULL, presence INTEGER NOT NULL, country TEXT NOT NULL,
	body BLOB NOT NULL) WITHOUT ROWID;
CREATE INDEX lineages_source ON lineages(source, presence, country);
CREATE TABLE groups(id TEXT PRIMARY KEY, revision INTEGER NOT NULL, body BLOB NOT NULL) WITHOUT ROWID;
CREATE TABLE slots(id TEXT PRIMARY KEY, version INTEGER NOT NULL, deleting INTEGER NOT NULL, intent BLOB NOT NULL,
	allocation BLOB NOT NULL, carries BLOB NOT NULL, created INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE owners(id TEXT PRIMARY KEY, memory BLOB NOT NULL) WITHOUT ROWID;
CREATE TABLE pending(slot TEXT PRIMARY KEY, event TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE landings(seq INTEGER PRIMARY KEY, slot TEXT NOT NULL, event TEXT, at INTEGER NOT NULL);
CREATE INDEX landings_slot ON landings(slot, seq);
CREATE TABLE switch_events(id TEXT PRIMARY KEY, owner TEXT NOT NULL, intent INTEGER NOT NULL, reason INTEGER NOT NULL,
	requested_at INTEGER NOT NULL, applied_at INTEGER, body BLOB NOT NULL) WITHOUT ROWID;
CREATE INDEX switch_events_time ON switch_events(requested_at);
CREATE TABLE refresh_events(id INTEGER PRIMARY KEY, source TEXT NOT NULL, at INTEGER NOT NULL, outcome INTEGER NOT NULL,
	failure TEXT NOT NULL, wan_excluded INTEGER NOT NULL, added INTEGER NOT NULL, changed INTEGER NOT NULL, missing INTEGER NOT NULL,
	diagnostics BLOB, replaced BLOB);
CREATE INDEX refresh_events_time ON refresh_events(at);
CREATE TABLE request_receipts(request TEXT PRIMARY KEY, digest BLOB NOT NULL, revision INTEGER NOT NULL,
	at INTEGER NOT NULL, status INTEGER NOT NULL, etag TEXT NOT NULL, body BLOB) WITHOUT ROWID;
CREATE INDEX request_receipts_time ON request_receipts(at);
CREATE TABLE retired(id TEXT PRIMARY KEY, revision INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE records(lineage TEXT PRIMARY KEY, body BLOB NOT NULL) WITHOUT ROWID;
CREATE TABLE ranking(id INTEGER PRIMARY KEY CHECK(id=1), body BLOB NOT NULL);
CREATE INDEX IF NOT EXISTS switch_events_applied ON switch_events(applied_at);
PRAGMA user_version=15;
`

// v16State is a data dir holding testdata/schema16.state.db.gz, unpacked: the schema 16 file of slot eu
// on group all-good, which landed on b, then on a picked by hand, and owes a failure move back to b.
// All servers holds a pick, and source good an unshown move to its pick and a pick it queued.
func v16State(t *testing.T) string { return unpackedState(t, "schema16.state.db.gz") }

// v15State is a data dir holding a v0.1.0 file of the rows v16State holds: no rule tables, landings
// without a rule, and each held pick as v0.1.0 stored it.
func v15State(t *testing.T) string {
	t.Helper()
	from := v16State(t)
	dir := t.TempDir()
	db, err := openState(StatePath(dir), "")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	mustExec(t, db, v010Schema)
	mustExec(t, db, `ATTACH DATABASE ? AS v16`, StatePath(from))
	for _, table := range []string{"meta", "settings", "secrets", "sources", "fetch_state", "lineages", "groups", "slots", "owners", "pending",
		"switch_events", "refresh_events", "request_receipts", "retired", "records", "ranking"} {
		mustExec(t, db, `INSERT INTO main.`+table+` SELECT * FROM v16.`+table)
	}
	mustExec(t, db, `INSERT INTO main.landings SELECT seq, slot, event, at FROM v16.landings`)
	mustExec(t, db, `DETACH DATABASE v16`)
	mustExec(t, db, `UPDATE owners SET memory=CAST(json_set(json_remove(memory, '$.preferred.for'), '$.preferred.size', 1.5) AS BLOB)
		WHERE json_extract(memory, '$.preferred') IS NOT NULL`)
	return dir
}

// pickedMove is the switch of the fixtures' slot eu to a server picked by hand, of the retired reason 11.
const pickedMove = "group/all-good-1793793780000-2"

// keptFromV15 are the tables of a schema 15 or 16 file the upgrade keeps every row of.
var keptFromV15 = []string{"slots", "owners", "pending", "landings", "switch_events", "lineages", "groups", "sources", "fetch_state", "records"}

// wantRetiredPicks checks the file a stored state of picks by hand opens as before r opened it: at this
// schema, with every row, and the retired reason 11 nowhere, in switch_events or an owner's unshown move.
func wantRetiredPicks(t *testing.T, r *rig, before map[string]int) {
	t.Helper()
	ctx := context.Background()
	db := r.c.store.writer
	if v := schemaVersion(t, db); v != stateSchemaVersion {
		t.Errorf("the upgraded file is at version %d", v)
	}
	if got := tableCounts(t, db, keptFromV15...); !reflect.DeepEqual(got, before) {
		t.Errorf("rows %v, had %v", got, before)
	}
	if got := countRows(t, r, `SELECT count(*) FROM switch_events WHERE reason=11`); got != 0 {
		t.Errorf("%d switches keep the retired reason", got)
	}
	var reason int
	if err := db.QueryRow(`SELECT reason FROM switch_events WHERE id=?`, pickedMove).Scan(&reason); err != nil || domain.Reason(reason) != domain.ExitChanged {
		t.Errorf("the move to a picked server has reason %d, %v, want a change of Exit", reason, err)
	}
	landings, err := landingsSince(ctx, db, t0.Add(-time.Hour))
	if err != nil {
		t.Fatalf("the upgraded landings don't read: %v", err)
	}
	if !slices.ContainsFunc(landings, func(l landing) bool {
		return l.Move != nil && l.Move.ID == pickedMove && l.Move.Reason == domain.ExitChanged
	}) {
		t.Errorf("no landing reads the move to a picked server as a change of Exit: %+v", landings)
	}
	if err := scanAll(ctx, db, `SELECT id, memory, typeof(memory) FROM owners`, func(rows *sql.Rows) error {
		var id, class string
		var body []byte
		if err := rows.Scan(&id, &body, &class); err != nil {
			return err
		}
		var fields map[string]json.RawMessage
		if err := json.Unmarshal(body, &fields); err != nil {
			return err
		}
		for _, retired := range []string{"preferred", "pick"} {
			if _, held := fields[retired]; held {
				t.Errorf("owner %s still stores %q", id, retired)
			}
		}
		var unshown struct{ Reason int }
		if raw, held := fields["unshown"]; held && (json.Unmarshal(raw, &unshown) != nil || unshown.Reason == 11) {
			t.Errorf("owner %s stores the unshown move %s", id, raw)
		}
		if class != "blob" {
			t.Errorf("owner %s's memory is a %s", id, class)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if m := r.c.state.owners[domain.SourceOwner("good")]; m.Unshown == nil || m.Unshown.Reason != domain.ExitChanged {
		t.Errorf("the source's unshown move is %+v, want a change of Exit", m.Unshown)
	}
	if m := r.c.state.owners[domain.GroupOwner("all-good")]; m.Unshown == nil || m.Unshown.Reason != domain.FailureMove {
		t.Errorf("the group's unshown move is %+v, want the failure move it was", m.Unshown)
	}
	if p, pending := r.c.state.pending[defaultOf("eu")]; !pending || p.Reason != domain.FailureMove {
		t.Errorf("pending %+v", p)
	}
	if usage, err := usageSince(ctx, db, t0.Add(-time.Hour), r.clock); err != nil || len(usage.servers["a"]) == 0 {
		t.Errorf("served %v, %v", usage.servers, err)
	}
}

// picksStored is what a stored file holds of the rows wantRetiredPicks checks, failing unless it
// holds a move of reason 11 and an owner's unshown move of reason 11 for the upgrade to rewrite.
func picksStored(t *testing.T, dir string, version int) map[string]int {
	t.Helper()
	old, err := openState(StatePath(dir), "")
	if err != nil {
		t.Fatal(err)
	}
	defer old.Close()
	if v := schemaVersion(t, old); v != version {
		t.Fatalf("the stored file is at version %d, want %d", v, version)
	}
	var reason, unshown int
	if err := old.QueryRow(`SELECT reason FROM switch_events WHERE id=?`, pickedMove).Scan(&reason); err != nil || reason != 11 {
		t.Fatalf("the stored move to a picked server has reason %d, %v", reason, err)
	}
	if err := old.QueryRow(`SELECT json_extract(memory, '$.unshown.reason') FROM owners WHERE id='source/good'`).Scan(&unshown); err != nil || unshown != 11 {
		t.Fatalf("the stored source's unshown move has reason %d, %v", unshown, err)
	}
	return tableCounts(t, old, keptFromV15...)
}

// A v0.1.0 state.db, schema 15, upgrades to this schema in one transaction with every row it had, and
// no move of the retired reason 11 survives it.
func TestAStoreOfV010UpgradesWithEveryRow(t *testing.T) {
	dir := v15State(t)
	before := picksStored(t, dir, 15)
	wantRetiredPicks(t, newRigAt(t, dir, t0.Add(10*time.Minute)), before)
}

// A schema 16 state.db upgrades to this schema in one transaction with every row it had, and no move of
// the retired reason 11 survives it.
func TestAStoreOfSchema16UpgradesWithEveryRow(t *testing.T) {
	dir := v16State(t)
	before := picksStored(t, dir, 16)
	wantRetiredPicks(t, newRigAt(t, dir, t0.Add(10*time.Minute)), before)
}

// A schema 15 or 16 file upgrades to the very tables and indexes a new file has.
func TestAnUpgradedOlderStoreIsANewOne(t *testing.T) {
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
	want := open(t.TempDir())
	for name, dir := range map[string]string{"schema 15": v15State(t), "schema 16": v16State(t)} {
		if got := open(dir); got != want {
			t.Errorf("an upgraded %s file holds\n%s\nwant\n%s", name, got, want)
		}
	}
}

// stateDump is every table and index of the file at dir, with every row, and its version.
func stateDump(t *testing.T, dir string) string {
	t.Helper()
	db, err := openState(StatePath(dir), "mode=ro")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	out := []string{fmt.Sprintf("user_version %d", schemaVersion(t, db)), schemaOf(t, db)}
	var tables []string
	if err := scanAll(context.Background(), db, `SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`, func(r *sql.Rows) error {
		var name string
		err := r.Scan(&name)
		tables = append(tables, name)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	for _, table := range tables {
		rows, err := db.Query(`SELECT * FROM ` + table + ` ORDER BY 1`)
		if err != nil {
			t.Fatal(err)
		}
		columns, err := rows.Columns()
		if err != nil {
			t.Fatal(err)
		}
		for rows.Next() {
			values := make([]any, len(columns))
			ptrs := make([]any, len(columns))
			for i := range values {
				ptrs[i] = &values[i]
			}
			if err := rows.Scan(ptrs...); err != nil {
				t.Fatal(err)
			}
			out = append(out, fmt.Sprintf("%s %q", table, values))
		}
		if err := rows.Err(); err != nil {
			t.Fatal(err)
		}
		rows.Close()
	}
	return strings.Join(out, "\n")
}

// A v0.1.0 file whose upgrade fails after the steps to schemas 16 and 17 ran, in the step to lists, is
// left as it was, at schema 15 and every row, and opens once what failed is mended.
func TestAFailedUpgradeLeavesSchema15AsItWas(t *testing.T) {
	ctx := context.Background()
	dir := v15State(t)
	db, err := openState(StatePath(dir), "")
	if err != nil {
		t.Fatal(err)
	}
	var intent []byte
	if err := db.QueryRow(`SELECT intent FROM slots WHERE id='eu'`).Scan(&intent); err != nil {
		t.Fatal(err)
	}
	mustExec(t, db, `UPDATE slots SET intent=? WHERE id='eu'`, []byte(`{"name":`))
	db.Close()
	before := stateDump(t, dir)

	_, _, err = openStore(ctx, dir)
	if err == nil || strings.Contains(err.Error(), "delete the file") || !strings.Contains(err.Error(), "slot eu intent") {
		t.Fatalf("opened with %v, want the upgrade to fail on slot eu's intent", err)
	}
	if after := stateDump(t, dir); after != before {
		t.Errorf("the failed upgrade left\n%s\nwant\n%s", after, before)
	}

	db, err = openState(StatePath(dir), "")
	if err != nil {
		t.Fatal(err)
	}
	mustExec(t, db, `UPDATE slots SET intent=? WHERE id='eu'`, intent)
	db.Close()
	st, q, err := openStore(ctx, dir)
	if err != nil {
		t.Fatalf("the mended file doesn't open: %v", err)
	}
	defer st.close()
	defer q.close()
	if v := schemaVersion(t, st.writer); v != stateSchemaVersion {
		t.Errorf("the mended file upgraded to version %d", v)
	}
}
