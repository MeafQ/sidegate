package daemon

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"os"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"sidegate/internal/domain"
	"sidegate/internal/rulelist"
)

// The state.db dumps in testdata, each with the schema it is at.
var fixtures = []struct {
	file   string
	schema int
}{
	{"state-v0.3.0.sql", 21},
	{"state-schema22.sql", 22},
	{"state-schema23.sql", 23},
	{"state-v0.4.0.sql", 24},
}

// fixtureState writes a testdata dump of a state.db into a data dir, checks it is at schema, and returns
// the dir.
func fixtureState(t *testing.T, file string, schema int) string {
	t.Helper()
	dump, err := os.ReadFile("testdata/" + file)
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	db, err := openState(StatePath(dir), "")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	mustExec(t, db, string(dump))
	if v := schemaVersion(t, db); v != schema {
		t.Fatalf("%s is at schema %d", file, v)
	}
	return dir
}

// splitSkipped is match_slices rows, none of which skipped anything, as schema 29 has them.
func splitSkipped(rows []string) []string {
	var out []string
	for _, row := range rows {
		out = append(out, row+"|0|0")
	}
	return out
}

// rows is every row of each named table of a state.db, as text, by table.
func rows(t *testing.T, dir string, tables ...string) map[string][]string {
	t.Helper()
	db, err := openState(StatePath(dir), "")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	out := map[string][]string{}
	for _, table := range tables {
		r, err := db.Query(`SELECT * FROM ` + table)
		if err != nil {
			t.Fatal(err)
		}
		columns, _ := r.Columns()
		for r.Next() {
			values := make([]any, len(columns))
			ptrs := make([]any, len(columns))
			for i := range values {
				ptrs[i] = &values[i]
			}
			if err := r.Scan(ptrs...); err != nil {
				t.Fatal(err)
			}
			var line []string
			for i, v := range values {
				if b, ok := v.([]byte); ok {
					v = string(b)
				}
				if table == "slots" && columns[i] == "allocation" {
					v = "…" // What the migration rewrites, which each test checks on its own.
				}
				line = append(line, fmt.Sprint(v))
			}
			out[table] = append(out[table], strings.Join(line, "|"))
		}
		r.Close()
	}
	return out
}

// tablesOf is every table a state.db holds.
func tablesOf(t *testing.T, dir string) []string {
	t.Helper()
	db, err := openState(StatePath(dir), "")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var out []string
	if err := scanAll(context.Background(), db, `SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name`, func(r *sql.Rows) error {
		var name string
		err := r.Scan(&name)
		out = append(out, name)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	return out
}

// allocations is each slot's allocation as the file holds it.
func allocations(t *testing.T, dir string) map[string]string {
	t.Helper()
	db, err := openState(StatePath(dir), "")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	out := map[string]string{}
	if err := scanAll(context.Background(), db, `SELECT id, allocation FROM slots`, func(r *sql.Rows) error {
		var id string
		var allocation []byte
		err := r.Scan(&id, &allocation)
		out[id] = string(allocation)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	return out
}

// settingsOf is the settings row's body of a state.db, decoded.
func settingsOf(t *testing.T, dir string) map[string]any {
	t.Helper()
	db, err := openState(StatePath(dir), "")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var body []byte
	if err := db.QueryRow(`SELECT body FROM settings WHERE id=1`).Scan(&body); err != nil {
		t.Fatal(err)
	}
	var out map[string]any
	if err := json.Unmarshal(body, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

// migrated opens the file in dir, at schema, the way the daemon does, and checks the migration left it at
// stateSchemaVersion with a new file's schema, having dropped remote_devices, the settings row's remote
// key, the remote secrets, the plan generations and the receipts named gone, owing the erase when it forgot a secret, and
// rewritten a schema 21 or 22 file's allocations, each as retagged. Every other row stays as it was. It
// returns the dir, closed.
func migrated(t *testing.T, dir string, schema int, gone ...string) string {
	t.Helper()
	tables := tablesOf(t, dir)
	before, legacy, settings := rows(t, dir, tables...), allocations(t, dir), settingsOf(t, dir)
	st, q, err := openStore(context.Background(), dir)
	if err != nil {
		t.Fatal(err)
	}
	defer q.close()
	defer st.close()
	if v := schemaVersion(t, st.writer); v != stateSchemaVersion {
		t.Fatalf("schema %d after the migration", v)
	}
	fresh := t.TempDir()
	nst, nq, err := openStore(context.Background(), fresh)
	if err != nil {
		t.Fatal(err)
	}
	defer nq.close()
	defer nst.close()
	if got, want := schemaOf(t, st.writer), schemaOf(t, nst.writer); got != want {
		t.Errorf("the migrated schema:\n%s\na new file's:\n%s", got, want)
	}

	kept := slices.DeleteFunc(slices.Clone(tables), func(table string) bool { return table == "remote_devices" })
	if got := tablesOf(t, dir); !slices.Equal(got, kept) {
		t.Errorf("tables after the migration: %v, want %v", got, kept)
	}
	want := maps.Clone(before)
	delete(want, "remote_devices")
	delete(want, "settings")
	want["secrets"] = slices.DeleteFunc(slices.Clone(before["secrets"]), func(row string) bool { return strings.HasPrefix(row, "remote/") })
	want["request_receipts"] = slices.DeleteFunc(slices.Clone(before["request_receipts"]), func(row string) bool {
		return slices.ContainsFunc(gone, func(request string) bool { return strings.HasPrefix(row, request+"|") })
	})
	want["match_slices"] = splitSkipped(before["match_slices"])
	want["meta"] = slices.DeleteFunc(slices.Clone(before["meta"]), func(row string) bool { return strings.HasPrefix(row, "runtime_generation|") })
	_, remote := settings["remote"]
	if remote || len(before["remote_devices"]) > 0 || len(want["secrets"]) < len(before["secrets"]) || len(gone) > 0 {
		want["meta"] = append(want["meta"], eraseOwedKey+"|1")
	}
	after := rows(t, dir, slices.Collect(maps.Keys(want))...)
	for table := range want {
		slices.Sort(want[table])
		slices.Sort(after[table])
		if !slices.Equal(want[table], after[table]) {
			t.Errorf("%s after the migration:\n%v\nwant:\n%v", table, after[table], want[table])
		}
	}
	delete(settings, "remote")
	if got := settingsOf(t, dir); !reflect.DeepEqual(got, settings) {
		t.Errorf("settings after the migration: %v, want %v", got, settings)
	}

	stored := allocations(t, dir)
	if len(stored) != len(legacy) {
		t.Fatalf("%d slots before the migration, %d after", len(legacy), len(stored))
	}
	for id, old := range legacy {
		want := []byte(old)
		if schema < 23 {
			if want, err = retagAllocation([]byte(old)); err != nil {
				t.Fatalf("slot %s's allocation %s: %v", id, old, err)
			}
		}
		if schema == 23 {
			want = bytes.Replace(want, []byte(`"interface":"br0","address":"192.168.1.1"`), []byte(`"interfaces":["br0"]`), 1)
			want = bytes.Replace(want, []byte(`"interface":"br20","address":"192.168.20.1"`), []byte(`"interfaces":["br20"]`), 1)
		}
		if stored[id] != string(want) {
			t.Errorf("slot %s's allocation %s became %s, want %s", id, old, stored[id], want)
		}
		if _, _, err := decodeAllocation([]byte(stored[id])); err != nil {
			t.Errorf("slot %s's migrated allocation %s: %v", id, stored[id], err)
		}
	}
	return dir
}

// erased runs the erase the migration owes and checks no file of state.db holds any of texts after it,
// nor owes anything.
func erased(t *testing.T, r *rig, texts ...string) {
	t.Helper()
	if r.c.store.owes != vacuumOwed {
		t.Fatalf("the migrated file owes %s, want the vacuum", r.c.store.owes)
	}
	r.settle()
	if r.c.store.owes != nothingOwed || countRows(t, r, `SELECT count(*) FROM meta WHERE key=?`, eraseOwedKey) != 0 {
		t.Errorf("after the erase, state.db still owes %s", r.c.store.owes)
	}
	for _, text := range texts {
		if got := filesHolding(r.dir, text); len(got) > 0 {
			t.Errorf("after the erase, %q is still in %v", text, got)
		}
	}
}

// reopened opens a migrated file again and checks it opens at the current schema with nothing rewritten.
func reopened(t *testing.T, dir string) {
	t.Helper()
	tables := tablesOf(t, dir)
	before := rows(t, dir, tables...)
	st, q, err := openStore(context.Background(), dir)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.recover(context.Background(), t0.Add(2*time.Hour), defaultTimings()); err != nil {
		t.Fatal(err)
	}
	if v := schemaVersion(t, st.writer); v != stateSchemaVersion || st.owes != nothingOwed {
		t.Errorf("schema %d, owing %s, on a reopen", v, st.owes)
	}
	q.close()
	st.close()
	if after := rows(t, dir, tables...); !reflect.DeepEqual(before, after) {
		t.Error("a reopen rewrote rows")
	}
}

// A gateway on v0.3.0 updates in place: its state.db, at schema 21, opens at the current schema with every
// row it held as it was but its slots' allocations, tagged, the owner's settings among them. It had no
// remote access, so it owes no erase, and a restart opens it as it is.
func TestStoreMigratesV030(t *testing.T) {
	dir := migrated(t, fixtureState(t, "state-v0.3.0.sql", 21), 21)
	r := newRigAt(t, dir, t0.Add(10*time.Minute))
	if got := r.app.Settings().Settings; got.AnalyticsRetentionDays != 45 || got.CheckForUpdates {
		t.Errorf("settings after the migration: %+v", got)
	}
	if r.c.store.owes != nothingOwed {
		t.Errorf("a file with no remote access owes %s after the migration", r.c.store.owes)
	}
	if len(r.c.world.catalogue.All()) == 0 || len(r.c.state.slots) != 2 {
		t.Fatalf("%d servers and %d slots after the migration", len(r.c.world.catalogue.All()), len(r.c.state.slots))
	}
	for _, id := range []domain.SlotID{"tv", "mx"} {
		if a := r.c.state.slots[id].Slot.Allocation; !a.IsVPNClient() || a.Ordinal == 0 || !a.Tunnel.IsValid() || a.Keys.ClientPublic == "" {
			t.Errorf("slot %s's allocation after the migration: %+v", id, a)
		}
	}
	r.close()
	reopened(t, dir)
}

// The remote access a v0.4 dev build kept: its relay, gateway id and noise key, and a paired browser's
// name, each of which the migration's erase must leave in no file.
var remoteTexts = []string{"relay.example", "55371b9781d2657e2cfc7aedd5c65cc8", "VofrhDy96ntf8fP5XOtA5iQ3el5M8CuUImKsP0iu4Go=",
	"baadb825a523ead123054910d742cbb4eb992976f9c4126376e204906357fb04", "6d0be146f488fdc149884fab18db5e9370c1b5602ce1c6c542a4e2cfeef1a164", "browser a"}

// A gateway on a v0.4 dev build updates in place: its state.db, at schema 22, loses remote access, its
// paired devices and their secrets, and keeps the Gateway services exit and its scope, a write's receipt
// and a client it owes turning back on. Each VPN Client keeps its binding, and an older build's phase goes.
func TestStoreMigratesSchema22(t *testing.T) {
	dir := migrated(t, fixtureState(t, "state-schema22.sql", 22), 22)
	stored := allocations(t, dir)
	for id, want := range map[string]string{
		"gateway": `{"kind":"gateway","scope":{"protect":true,"drive":true,"access":false,"talk":false,"connect":false}}`,
	} {
		if stored[id] != want {
			t.Errorf("slot %s's allocation %s, want %s", id, stored[id], want)
		}
	}
	if strings.Contains(stored["mx"], "phase") || !strings.HasPrefix(stored["mx"], `{"kind":"vpnClient","ordinal":2,`) {
		t.Errorf("mx's allocation %s", stored["mx"])
	}

	r := newRigAt(t, dir, t0.Add(30*time.Minute))
	for ref := range r.c.state.secrets {
		if strings.HasPrefix(string(ref), "remote/") {
			t.Errorf("the secret %s is kept", ref)
		}
	}
	if len(r.c.state.secrets) != 14 {
		t.Errorf("%d secrets after the migration, want the 14 its sources and clients hold", len(r.c.state.secrets))
	}
	if got := r.app.Settings().Settings; got.AnalyticsRetentionDays != 30 {
		t.Errorf("settings after the migration: %+v", got)
	}
	if !r.c.state.enabling["mx"] {
		t.Error("the client the owner asked to turn back on was forgotten")
	}
	if receipt, body, ok, err := r.c.store.receipt(context.Background(), "settings-1"); err != nil || !ok || receipt.Answer == nil || receipt.Answer.Status != 200 || len(body) == 0 {
		t.Errorf("the settings write's receipt: %+v, %t, %v", receipt, ok, err)
	}
	row, on := r.c.gateway()
	if !on || row.Slot.Allocation != domain.HostAllocation() || row.Scope != (domain.HostScope{Protect: true, Drive: true}) {
		t.Errorf("the Gateway services exit after the migration: on %t, %+v, %+v", on, row.Slot.Allocation, row.Scope)
	}
	tv, mx := r.c.state.slots["tv"].Slot.Allocation, r.c.state.slots["mx"].Slot.Allocation
	if !tv.IsVPNClient() || tv.Ordinal != 1 || tv.NetworkID != "n-tv" || !tv.Unrouted || tv.Keys.ClientPublic == "" {
		t.Errorf("tv's allocation after the migration: %+v", tv)
	}
	if !mx.IsVPNClient() || mx.Ordinal != 2 || mx.NetworkID != "n-mx" || mx.Unrouted || mx.Tunnel.String() != "10.70.2.0/30" {
		t.Errorf("mx's allocation after the migration: %+v", mx)
	}
	erased(t, r, remoteTexts...)
	slots := len(r.c.state.slots)
	r.close()
	reopened(t, dir)
	again := newRigAt(t, dir, t0.Add(40*time.Minute))
	if v := schemaVersion(t, again.c.store.writer); v != stateSchemaVersion || len(again.c.state.slots) != slots {
		t.Errorf("schema %d and %d slots after a restart", v, len(again.c.state.slots))
	}
}

// receiptRow is a request_receipts row a test plants, answered with status and body.
func receiptRow(t *testing.T, db *sql.DB, request string, status int, body string) {
	t.Helper()
	mustExec(t, db, `INSERT INTO request_receipts VALUES(?,?,11,?,?,'',CAST(? AS BLOB))`, request, []byte(request), t0.UnixMilli(), status, body)
}

// A gateway on the last v0.4 dev build updates in place: its state.db, at schema 23, loses remote access,
// its devices, its secrets, receipts of remote writes and obsolete LAN answers. It keeps the settings with the
// update channel's revision, every kind of slot with its keys and its proxy's password, and every other
// receipt, refusals among them. The erase it owes leaves nothing of remote access in the files, and a
// restart opens it as it is.
func TestStoreMigratesSchema23(t *testing.T) {
	dir := fixtureState(t, "state-schema23.sql", 23)
	db, err := openState(StatePath(dir), "")
	if err != nil {
		t.Fatal(err)
	}
	mustExec(t, db, `UPDATE settings SET body=CAST(json_set(CAST(body AS TEXT), '$.channelRevision', 7, '$.releaseCandidates', json('true')) AS BLOB)`)
	remote := map[string]string{
		"remote-on": `{"enabled":true,"gatewayId":"55371b9781d2657e2cfc7aedd5c65cc8","relayUrl":"https://relay.example","noisePubkey":"pub","hasRelayAuth":true,"connected":false,"via":"","relayError":"","thisDeviceId":"","devices":[]}`,
		"rename-a":  `{"id":"a","name":"browser a","pairedBy":null,"pairedAt":"2026-11-04T12:30:00Z","seenAt":"2026-11-04T12:31:00Z","allowSecrets":true,"online":false}`,
		"unpair-c":  `{"deleted":["c"]}`,
	}
	for request, body := range remote {
		receiptRow(t, db, request, 200, body)
	}
	receiptRow(t, db, "short-secret", 400, `{"kind":"validation","reason":"badRelaySecret","message":"A relay secret is at least 32 characters."}`)
	receiptRow(t, db, "unnamed-a", 400, `{"kind":"validation","reason":"nameMissing","message":"A device needs a name."}`)
	receiptRow(t, db, "unnamed-route", 400, `{"kind":"validation","reason":"nameMissing","message":"A route needs a name."}`)
	receiptRow(t, db, "deleted-list", 200, `{"deleted":true,"id":"l"}`)
	mustExec(t, db, `INSERT INTO request_receipts VALUES('pending',X'00',11,?,0,'',NULL)`, t0.UnixMilli())
	db.Close()

	migrated(t, dir, 23, "remote-on", "rename-a", "unpair-c", "short-secret", "unnamed-a", "create-proxy", "create-forward")
	r := newRigAt(t, dir, t0.Add(50*time.Minute))
	if got := r.app.Settings(); got.Settings != (Settings{AnalyticsRetentionDays: 30, ReleaseCandidates: true}) || got.Revision != 1 || got.channelRevision != 7 {
		t.Errorf("settings after the migration: %+v, channel at %d", got, got.channelRevision)
	}
	for _, request := range []domain.RequestID{"settings-1", "unnamed-route", "deleted-list", "pending"} {
		if _, _, ok, err := r.c.store.receipt(context.Background(), request); err != nil || !ok {
			t.Errorf("the receipt %s is gone (%v)", request, err)
		}
	}
	kinds := map[domain.IngressKind]int{}
	for _, row := range r.c.state.slots {
		kinds[row.Slot.Allocation.Ingress.Kind]++
	}
	if want := map[domain.IngressKind]int{domain.IngressVPNClient: 2, domain.IngressGateway: 1, domain.IngressProxy: 1, domain.IngressForward: 1}; !reflect.DeepEqual(kinds, want) {
		t.Errorf("slots by kind: %v, want %v", kinds, want)
	}
	proxy := r.c.state.slots["lan-proxy"].Slot.Allocation
	if !proxy.IsListener() || proxy.Ingress.Password == "" || r.c.state.secrets[proxy.Ingress.Password].Reveal() != "proxy-pass" || !proxy.Ingress.UDP {
		t.Errorf("the proxy's allocation: %+v", proxy)
	}
	erased(t, r, remoteTexts...)
	r.close()
	reopened(t, dir)
}

// A gateway on v0.4.0 updates in place: its state.db, at schema 24, may hold rule entries in the range
// v0.5 reserves, which would refuse the whole file. What of a wider entry is still public stays. A rule
// left matching nothing goes, with what its slots carried and owed for it, and its service ends. A rule of
// the same ID on another route is left alone, and so is a list that names the range.
func TestStoreMigratesV040(t *testing.T) {
	dir := fixtureState(t, "state-v0.4.0.sql", 24)
	untouched := []string{"slots", "groups", "owners", "sources", "lineages", "match_sources", "match_slices", "switch_events", "pending", "secrets", "settings"}
	before := rows(t, dir, append(untouched, "routes", "rule_routes", "rule_pending", "landings")...)
	r := newRigAt(t, dir, t0.Add(10*time.Minute))
	if v := schemaVersion(t, r.c.store.writer); v != stateSchemaVersion {
		t.Fatalf("schema %d after the migration", v)
	}

	type shape struct {
		revision domain.RouteRevision
		rules    map[domain.RuleID][]string
	}
	got := map[domain.RouteID]shape{}
	for id, route := range r.c.world.routes {
		rules := map[domain.RuleID][]string{}
		for _, rule := range route.Rules {
			rules[rule.ID] = rule.Inline
		}
		got[id] = shape{route.Revision, rules}
	}
	public := []string{"domain:speedtest.example", "198.0.0.0/12", "198.16.0.0/15", "198.20.0.0/14", "198.24.0.0/13", "198.32.0.0/11", "198.64.0.0/10",
		"198.128.0.0/9", "203.0.113.0/24"}
	want := map[domain.RouteID]shape{
		"sr-tv": {2, map[domain.RuleID][]string{"r-streaming": nil, "r-mixed": public, "r-benchmark": nil}},
		"sr-mx": {2, map[domain.RuleID][]string{}},
		"sr-pc": {1, map[domain.RuleID][]string{"r-lab": {"domain:lab.example"}}},
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("routes after the migration:\n%v\nwant\n%v", got, want)
	}

	after := rows(t, dir, append(untouched, "routes", "rule_routes", "rule_pending", "landings")...)
	before["match_slices"] = splitSkipped(before["match_slices"])
	for _, table := range untouched {
		if !slices.Equal(before[table], after[table]) {
			t.Errorf("%s after the migration:\n%v\nwant\n%v", table, after[table], before[table])
		}
	}
	dropped := func(row string) bool {
		return strings.HasPrefix(row, "tv|r-lab|") || strings.HasPrefix(row, "mx|r-lab|")
	}
	for _, table := range []string{"rule_routes", "rule_pending"} {
		if want := slices.DeleteFunc(slices.Clone(before[table]), dropped); len(want) == len(before[table]) || !slices.Equal(after[table], want) {
			t.Errorf("%s after the migration:\n%v\nwant\n%v", table, after[table], want)
		}
	}
	for _, key := range []domain.RouteKey{{Slot: "tv", Rule: "r-lab"}, {Slot: "mx", Rule: "r-lab"}, {Slot: "pc", Rule: "r-lab"}, {Slot: "tv", Rule: "r-streaming"}} {
		ended := countRows(t, r, `SELECT count(*) FROM landings WHERE slot=? AND rule=? AND event IS NULL`, key.Slot, key.Rule)
		_, owed := r.c.state.pending[key]
		if kept := key.Slot == "pc" || key.Rule == "r-streaming"; (ended == 0) != kept || owed != kept {
			t.Errorf("%v ended %d times and owes a move %t", key, ended, owed)
		}
	}
	if n := len(after["landings"]) - len(before["landings"]); n != 2 {
		t.Errorf("%d landings were added", n)
	}

	if slots := r.desired().Slots(); len(slots) != 3 {
		t.Errorf("planned %d of the 3 slots", len(slots))
	}
	r.close()
	reopened(t, dir)
}

// A split entry never repeats one the rule already had, nor takes the rule past its room: there, its parts
// move out and the entries that stayed whole keep their place.
func TestMigratedEntriesFitTheirRule(t *testing.T) {
	parts := []string{"198.0.0.0/12", "198.16.0.0/15", "198.20.0.0/14", "198.24.0.0/13", "198.32.0.0/11", "198.64.0.0/10", "198.128.0.0/9"}
	entries, moved := publicEntries([]string{"198.128.0.0/9", "198.16.0.0/14", "198.0.0.0/8"})
	if want := []string{"198.128.0.0/9", "198.16.0.0/15", "198.0.0.0/12", "198.20.0.0/14", "198.24.0.0/13", "198.32.0.0/11", "198.64.0.0/10"}; !slices.Equal(entries, want) || moved != nil {
		t.Errorf("entries %v and %v, want %v", entries, moved, want)
	}
	var names, long []string
	for i := range domain.MaxInline - 1 {
		names = append(names, fmt.Sprintf("domain:n%d.example", i))
	}
	label := strings.Repeat("n", 62) + "."
	for i := range 16 { // 4,092 bytes with the range, which leave no room for its parts.
		long = append(long, fmt.Sprintf("domain:%s%s%x.example", strings.Repeat(label, 3), label[:49], i))
	}
	for name, stays := range map[string][]string{"entries": names, "bytes": long} {
		entries, moved := publicEntries(append([]string{"198.0.0.0/8"}, stays...))
		if !slices.Equal(entries, stays) || !slices.Equal(moved, parts) {
			t.Errorf("a rule full of %s kept %d and moved %v", name, len(entries), moved)
		}
	}
	if entries, moved := publicEntries(append([]string{"198.0.0.0/8", "198.128.0.0/9"}, names[1:]...)); len(entries) != domain.MaxInline-1 || !slices.Equal(moved, parts[:6]) {
		t.Errorf("a rule that has one of the parts kept %d entries and moved %v", len(entries), moved)
	}
}

// fullRoute is a v0.4.0 route whose one rule is full and holds a range wider than the one v0.5 reserves.
func fullRoute(t *testing.T, name string, refs int) []byte {
	t.Helper()
	w := routeWire{Name: name, Default: exitWire{Direct: true}, Rules: []routeRuleWire{{ID: "r-block", Inline: []string{"198.0.0.0/8"}, Exit: exitWire{Block: true}}}}
	for i := range domain.MaxInline - 1 {
		w.Rules[0].Inline = append(w.Rules[0].Inline, fmt.Sprintf("domain:n%d.example", i))
	}
	for i := range refs {
		w.Rules[0].Refs = append(w.Rules[0].Refs, sliceRefWire{Source: "streaming", Slice: fmt.Sprint(i)})
	}
	body, err := json.Marshal(w)
	if err != nil {
		t.Fatal(err)
	}
	return body
}

// A rule that blocks a range wider than the one v0.5 reserves, and has no room for its parts, goes on
// blocking every public address it did: the parts are a ruleset it refers to, one of its own for each rule.
func TestAFullRuleKeepsEveryPublicRangeItHeld(t *testing.T) {
	dir := fixtureState(t, "state-v0.4.0.sql", 24)
	db, err := openState(StatePath(dir), "")
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"block a", "block b"} {
		mustExec(t, db, `INSERT INTO routes VALUES(?,1,?,?)`, "sr-"+name[6:], name, fullRoute(t, name, 0))
	}
	db.Close()
	r := newRigAt(t, dir, t0.Add(10*time.Minute))
	want := rulelist.Entries(slices.Concat(fullRules(t, r, "sr-a").Inline, rulelist.Public("198.0.0.0/8")))
	names := map[string]bool{}
	for _, id := range []domain.RouteID{"sr-a", "sr-b"} {
		rule := fullRules(t, r, id)
		if len(rule.Inline) != domain.MaxInline-1 || len(rule.Refs) != 1 {
			t.Fatalf("%s holds %d entries of its own and refers to %v", id, len(rule.Inline), rule.Refs)
		}
		if got := r.c.matches(rule); got.Digest != want.Digest {
			t.Errorf("%s matches %v, want %v", id, got.IPs, want.IPs)
		}
		list := r.c.state.lists[rule.Refs[0].Source]
		if text, manual := list.Text(); !manual || text != strings.Join(rulelist.Public("198.0.0.0/8"), "\n") || !r.c.state.slices[rule.Refs[0]].Loaded() {
			t.Errorf("%s's ruleset: %+v", id, list)
		}
		names[list.Name] = true
	}
	if !maps.Equal(names, map[string]bool{"Around 198.18.0.0/15": true, "Around 198.18.0.0/15 2": true}) {
		t.Errorf("the rulesets are named %v", names)
	}
	r.close()
	reopened(t, dir)
}

func fullRules(t *testing.T, r *rig, id domain.RouteID) domain.RouteRule {
	t.Helper()
	route, ok := r.c.world.routes[id]
	if !ok || len(route.Rules) != 1 {
		t.Fatalf("route %s after the migration: %+v", id, route)
	}
	return route.Rules[0]
}

// Every fixture's file decodes on its own: each step of the chain is one migration, and the chain ends at
// the current schema.
func TestTheMigrationsChainToTheCurrentSchema(t *testing.T) {
	if stateSchemaVersion != 31 {
		t.Fatalf("schema %d, %d migrations from %d", stateSchemaVersion, len(migrations), oldestSchemaVersion)
	}
	for _, f := range fixtures {
		t.Run(f.file, func(t *testing.T) {
			dir := fixtureState(t, f.file, f.schema)
			st, q, err := openStore(context.Background(), dir)
			if err != nil {
				t.Fatal(err)
			}
			defer q.close()
			defer st.close()
			if _, _, err := st.recover(context.Background(), t0.Add(time.Hour), defaultTimings()); err != nil {
				t.Fatal(err)
			}
		})
	}
}

// The release guide lists each release's schema as "21 (v0.3.0)", and this build reads every one of them, the
// oldest being the oldest it upgrades. A schema no release has yet needs no word there.
func TestTheReleaseGuidesSchemasAreRead(t *testing.T) {
	guide, err := os.ReadFile("../../docs/release.md")
	if err != nil {
		t.Fatal(err)
	}
	var released []int
	for _, m := range regexp.MustCompile(`\b(\d+) \(v\d+\.\d+\.\d+\)`).FindAllStringSubmatch(string(guide), -1) {
		schema, _ := strconv.Atoi(m[1])
		released = append(released, schema)
	}
	if len(released) == 0 || slices.Min(released) != oldestSchemaVersion || slices.Max(released) > stateSchemaVersion {
		t.Errorf("docs/release.md lists the released schemas %v, and this build reads %d to %d", released, oldestSchemaVersion, stateSchemaVersion)
	}
}

// A migration that fails leaves the file as it was: at its schema, every row and table unchanged, with no
// step of the chain kept, even one that had succeeded. A schema 21 or 22 file's retagging fails on an
// allocation it can't read, the step to 24 on a settings row and the last on a route, each after every
// earlier one succeeded.
func TestAFailedMigrationLeavesTheFileUnchanged(t *testing.T) {
	for _, f := range fixtures {
		for _, c := range []struct {
			name, corrupt, refusal string
			before                 int // The schema the step that reads it takes a file to.
		}{
			{"allocation", `UPDATE slots SET allocation=CAST('{"ordinal":3,"tunnel":"not a tunnel"}' AS BLOB) WHERE id='mx'`, "slot mx allocation", 23},
			{"settings", `UPDATE settings SET body=CAST('{"remote":' AS BLOB)`, "to 24: settings", 24},
			{"route", `UPDATE routes SET body=CAST('{"rules":' AS BLOB) WHERE id='sr-tv'`, "to 28: route sr-tv", 28},
			// Its rule has room for neither the parts of its range nor a ruleset of them, and loses none.
			{"full rule", fmt.Sprintf(`INSERT INTO routes VALUES('sr-full',1,'full',X'%x')`, fullRoute(t, "full", domain.MaxRefs)), "to 28: route sr-full: rule r-block has no room", 28},
			{"fetch state", `INSERT INTO fetch_state VALUES('bad',CAST('{"etag":' AS BLOB))`, "to 31: source bad fetch state", 31},
		} {
			if f.schema >= c.before {
				continue
			}
			t.Run(f.file+"/"+c.name, func(t *testing.T) {
				dir := fixtureState(t, f.file, f.schema)
				db, err := openState(StatePath(dir), "")
				if err != nil {
					t.Fatal(err)
				}
				mustExec(t, db, c.corrupt)
				db.Close()
				tables := tablesOf(t, dir)
				before, stored := rows(t, dir, tables...), allocations(t, dir)
				if st, q, err := openStore(context.Background(), dir); err == nil {
					st.close()
					q.close()
					t.Fatal("a file the migration can't read opened")
				} else if !strings.Contains(err.Error(), c.refusal) {
					t.Errorf("refused with %v", err)
				}
				db, err = openState(StatePath(dir), "")
				if err != nil {
					t.Fatal(err)
				}
				defer db.Close()
				if v := schemaVersion(t, db); v != f.schema {
					t.Errorf("schema %d after the failed migration", v)
				}
				if got := tablesOf(t, dir); !slices.Equal(got, tables) {
					t.Errorf("tables after the failed migration: %v, want %v", got, tables)
				}
				if after := rows(t, dir, tables...); !reflect.DeepEqual(before, after) {
					t.Error("rows changed in the failed migration")
				}
				if after := allocations(t, dir); !reflect.DeepEqual(after, stored) {
					t.Errorf("allocations changed in the failed migration:\n%v\n%v", stored, after)
				}
			})
		}
	}
}

// A file at a schema this build doesn't upgrade, older than v0.3.0's or newer than its own, is refused
// before anything writes to it.
func TestAnUnsupportedSchemaIsRefusedUnchanged(t *testing.T) {
	for _, version := range []int{1, oldestSchemaVersion - 1, stateSchemaVersion + 1} {
		t.Run(fmt.Sprint(version), func(t *testing.T) {
			dir := fixtureState(t, "state-v0.3.0.sql", 21)
			db, err := openState(StatePath(dir), "")
			if err != nil {
				t.Fatal(err)
			}
			mustExec(t, db, fmt.Sprintf("PRAGMA user_version=%d", version))
			db.Close()
			file, err := os.ReadFile(StatePath(dir))
			if err != nil {
				t.Fatal(err)
			}
			if st, q, err := openStore(context.Background(), dir); err == nil {
				st.close()
				q.close()
				t.Fatal("opened")
			} else if !strings.Contains(err.Error(), fmt.Sprintf("schema version %d", version)) ||
				version > stateSchemaVersion && !strings.Contains(err.Error(), "a newer release wrote the file") {
				t.Errorf("refused with %v", err)
			}
			if after, err := os.ReadFile(StatePath(dir)); err != nil || !bytes.Equal(after, file) {
				t.Errorf("the refused file changed (%v)", err)
			}
			if _, err := os.Stat(StatePath(dir) + "-wal"); !errors.Is(err, os.ErrNotExist) {
				t.Errorf("the refused file has a WAL: %v", err)
			}
		})
	}
}

// Schemas 24 and 25 have the same tables as 26. Put the old binding
// fields back on every LAN row, including rows awaiting removal.
func legacyLANBindings(t *testing.T, db *sql.DB, version int) {
	t.Helper()
	const current, old = `"interfaces":["br0"]`, `"interface":"br0","address":"192.168.1.1"`
	mustExec(t, db, `UPDATE slots SET allocation=CAST(replace(CAST(allocation AS TEXT), ?, ?) AS BLOB)`, current, old)
	mustExec(t, db, `UPDATE request_receipts SET body=CAST(replace(CAST(body AS TEXT), ?, ?) AS BLOB)`, current, old)
	joinSkipped(t, db)
	mustExec(t, db, fmt.Sprintf("PRAGMA user_version=%d", version))
}

// joinSkipped puts match_slices back as schema 28 and older had it.
func joinSkipped(t *testing.T, db *sql.DB) {
	t.Helper()
	mustExec(t, db, `ALTER TABLE match_slices DROP COLUMN skipped_ipv6; ALTER TABLE match_slices DROP COLUMN skipped_pattern;
		ALTER TABLE match_slices RENAME COLUMN skipped_invalid TO skipped`)
}

// Schema 28 counted what a list skipped as one number. Pasted text skipped only IPv6; a feed's stands as
// invalid until the whole of it is read again.
func TestMigrateSkipped(t *testing.T) {
	dir := fixtureState(t, "state-v0.4.0.sql", 24)
	db, err := openState(StatePath(dir), "")
	if err != nil {
		t.Fatal(err)
	}
	mustExec(t, db, `UPDATE match_slices SET skipped=2 WHERE source_id='streaming';
		INSERT INTO secrets(ref, value) VALUES('u1', 'https://lists.example/ads'), ('u2', 'https://lists.example/geosite.dat');
		INSERT INTO match_sources VALUES('ads',1,'Ads','ads','feed',NULL,'u1',zeroblob(32),21600,0,'single',NULL,NULL,NULL),
			('dat',1,'Dat','dat','feed',NULL,'u2',randomblob(32),21600,0,'geodat','geosite',CAST('[{"n":"youtube","d":3,"s":4}]' AS BLOB),NULL);
		INSERT INTO match_source_fetches VALUES('ads','"v1"','Sun, 01 Nov 2026 10:00:00 GMT',1,1,1,0,'',NULL,'ok',NULL);
		INSERT INTO match_slices VALUES('ads','','d',CAST('domain:ads.example' AS BLOB),NULL,31,1,'')`)
	db.Close()
	r := newRigAt(t, dir, t0.Add(10*time.Minute))
	for id, want := range map[domain.MatchSourceID]domain.Skipped{"ads": {Invalid: 31}, "streaming": {IPv6: 2}, "benchmark": {}} {
		if got := r.c.state.slices[domain.SliceRef{Source: id}].Entries.Skipped; got != want {
			t.Errorf("%s skipped %+v, want %+v", id, got, want)
		}
	}
	if f := r.c.state.lists["ads"].Fetch; f.ETag != "" || f.LastModified != "" || f.WorkedAt.IsZero() {
		t.Errorf("the feed's next read may find it unchanged: %+v", f)
	}
	if _, tags, _ := r.c.state.lists["dat"].feedHolds().GeoDat(); !slices.Equal(tags, []domain.TagInfo{{Name: "youtube", Domains: 3, Skipped: domain.Skipped{Invalid: 4}}}) {
		t.Errorf("the bundle's tags %+v", tags)
	}
}

// A write whose answer was lost to the update lands once: its key gets the first answer, as it was given.
func TestAWriteReplaysAcrossTheSkippedMigration(t *testing.T) {
	for _, version := range []int{24, 26, 28} {
		t.Run(fmt.Sprint(version), func(t *testing.T) {
			const body = `{"kind":"manual","name":"Ads","text":"ads.example\n2001:db8::/32\n"}`
			r := newRig(t, t.TempDir())
			first := r.write(http.MethodPut, "api/lists", "put-ads", creates, body)
			if first.status != http.StatusOK {
				t.Fatalf("the create answered %d %s", first.status, first.body)
			}
			// The answer as the older build gave it.
			const now, then = `"skipped":{"ipv6":1,"pattern":0,"invalid":0}`, `"skipped":1`
			first.body = strings.Replace(first.body, now, then, 1)
			if !strings.Contains(first.body, then) {
				t.Fatalf("the answer counts nothing skipped: %s", first.body)
			}
			mustExec(t, r.c.store.writer, `UPDATE request_receipts SET body=CAST(? AS BLOB) WHERE request='put-ads'`, first.body)
			joinSkipped(t, r.c.store.writer)
			mustExec(t, r.c.store.writer, fmt.Sprintf("PRAGMA user_version=%d", version))
			before := rows(t, r.dir, "request_receipts")

			r = r.reopened()
			if v := schemaVersion(t, r.c.store.writer); v != stateSchemaVersion {
				t.Fatalf("schema %d after opening %d", v, version)
			}
			if after := rows(t, r.dir, "request_receipts"); !reflect.DeepEqual(after, before) {
				t.Errorf("receipts %v, want %v", after, before)
			}
			lists := maps.Clone(r.c.state.lists)
			again := r.write(http.MethodPut, "api/lists", "put-ads", creates, body)
			if again.status != first.status || again.body != first.body || again.revision != first.revision {
				t.Errorf("the resend answered %d at %s, %s\nwant %d at %s, %s", again.status, again.revision, again.body, first.status, first.revision, first.body)
			}
			if len(lists) != 1 || !reflect.DeepEqual(r.c.state.lists, lists) {
				t.Errorf("the resend wrote again: %+v, want %+v", r.c.state.lists, lists)
			}
		})
	}
}

func TestMigrateMultiNetwork(t *testing.T) {
	for _, version := range []int{24, 25} {
		t.Run(fmt.Sprint(version), func(t *testing.T) {
			r := newListenerRig(t)
			r.putSlot("vpn", exitIntent(t, "VPN", domain.DirectExit()))
			if err := r.putGateway(domain.DirectExit(), domain.HostScope{Protect: true}); err != nil {
				t.Fatal(err)
			}
			slotAnswered(t, r.putSlotBody("desk", "create-desk", creates, listenerBody("Desk", deskProxy)))
			slotAnswered(t, r.putSlotBody("game", "create-game", creates, listenerBody("Game", gameForward)))
			if _, err := r.take(DeleteSlot{ID: "game", Expected: 1}); err != nil {
				t.Fatal(err)
			}
			gone := []domain.RequestID{"create-desk", "create-game"}
			// Smart DNS first shipped in schema 25.
			if version == 25 {
				restricted := strings.Replace(smartIngress, "[]", `["192.168.1.2/32"]`, 1)
				slotAnswered(t, r.putSlotBody("dns", "create-dns", creates, listenerBody("DNS", restricted)))
				receiptRow(t, r.c.store.writer, "old-probe", 200, `{"id":"dns","smartDns": {"bridge": "br0","ipv4Probe":null}}`)
				gone = append(gone, "create-dns", "old-probe")
			}
			receiptRow(t, r.c.store.writer, "vpn-answer", 200, `{"ingress":{"kind":"vpnClient"},"unifi":{"interface":"pxa1"}}`)
			receiptRow(t, r.c.store.writer, "unrelated", 200, `{"name":"interface","bridge":"br0"}`)
			want := allocations(t, r.dir)
			legacyLANBindings(t, r.c.store.writer, version)
			old := allocations(t, r.dir)
			for id, row := range r.c.state.slots {
				a := row.Slot.Allocation
				if (old[string(id)] != want[string(id)]) != (a.IsListener() || a.IsSmartDNS()) {
					t.Fatalf("unexpected fixture allocation for %s", id)
				}
			}
			before := rows(t, r.dir, "slots", "secrets")
			r = r.reopened()
			if v := schemaVersion(t, r.c.store.writer); v != stateSchemaVersion {
				t.Fatalf("schema %d after opening %d", v, version)
			}
			if got := allocations(t, r.dir); !maps.Equal(got, want) {
				t.Fatalf("allocations after upgrade: %v, want %v", got, want)
			}
			if !reflect.DeepEqual(before, rows(t, r.dir, "slots", "secrets")) || !r.c.state.slots["game"].Deleting {
				t.Fatal("migration changed slot state or credentials")
			}
			for _, id := range append(gone, "vpn-answer", "unrelated") {
				if _, _, ok, err := r.c.store.receipt(t.Context(), id); err != nil || ok == slices.Contains(gone, id) {
					t.Errorf("receipt %s present %t: %v", id, ok, err)
				}
			}
			plan := r.desired()
			if removed := plan.Removals(); len(removed) != 1 || removed[0].ID != "game" || removed[0].Allocation.Ingress.Interfaces != "br0" {
				t.Fatalf("pending removal %+v", removed)
			}
			r = r.reopened()
			if !maps.Equal(allocations(t, r.dir), want) {
				t.Fatal("reopen changed allocations")
			}
		})
	}
}

func TestMigrationRollsBackBadLANAllocation(t *testing.T) {
	r := newListenerRig(t)
	slotAnswered(t, r.putSlotBody("desk", "desk", creates, listenerBody("Desk", deskProxy)))
	slotAnswered(t, r.putSlotBody("game", "game", creates, listenerBody("Game", gameForward)))
	legacyLANBindings(t, r.c.store.writer, 24)
	mustExec(t, r.c.store.writer, `UPDATE slots SET allocation=CAST(replace(CAST(allocation AS TEXT), 'br0', 'br0,br1') AS BLOB) WHERE id='game'`)
	r.close()
	before, receipts := allocations(t, r.dir), rows(t, r.dir, "request_receipts")
	if st, q, err := openStore(t.Context(), r.dir); err == nil {
		q.close()
		st.close()
		t.Fatal("accepted a malformed legacy bridge")
	} else if !strings.Contains(err.Error(), "slot game allocation") {
		t.Fatal(err)
	}
	db, err := openState(StatePath(r.dir), "")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if schemaVersion(t, db) != 24 || !maps.Equal(before, allocations(t, r.dir)) || !reflect.DeepEqual(receipts, rows(t, r.dir, "request_receipts")) {
		t.Fatal("failed upgrade changed the database")
	}
}

func TestMigratedListenerReservedPorts(t *testing.T) {
	for _, tc := range []struct {
		ingress string
		port    int
		busy    bool
	}{
		{deskProxy, 12341, true}, {gameForward, 12349, true}, {deskProxy, 51831, true},
		{gameForward, 51838, true}, {deskProxy, 53299, true}, {strings.Replace(gameForward, "tcp,udp", "tcp", 1), 51831, false},
	} {
		t.Run(fmt.Sprint(tc.port, "-", tc.busy), func(t *testing.T) {
			r := newListenerRig(t)
			v := slotAnswered(t, r.putSlotBody("desk", "create", creates, listenerBody("Desk", tc.ingress)))
			slotAnswered(t, r.putSlotBody("game", "create-game", creates, listenerBody("Game", strings.Replace(gameForward, ":3000", ":3001", 1))))
			legacyLANBindings(t, r.c.store.writer, 24)
			mustExec(t, r.c.store.writer, `UPDATE slots SET allocation=CAST(replace(CAST(allocation AS TEXT), ?, ?) AS BLOB) WHERE id='desk'`,
				fmt.Sprintf(`"port":%d`, v.Ingress.Port), fmt.Sprintf(`"port":%d`, tc.port))
			r = r.reopened()
			slots := r.desired().Slots()
			v = r.app.Snapshot().Slots[0]
			if !tc.busy {
				if len(slots) != 2 || v.Runtime.ErrorCode != nil {
					t.Fatal("TCP-only forward on a WireGuard port excluded")
				}
				return
			}
			if len(slots) != 1 || slots[0].Slot.ID != "game" {
				t.Fatal("reserved listener affected the other slots")
			}
			if int(v.Ingress.Port) != tc.port || v.Runtime.ErrorCode == nil || *v.Runtime.ErrorCode != "port_busy" ||
				len(v.Endpoints) != 1 || v.Endpoints[0].Ready || v.Endpoints[0].ErrorCode != "port_busy" {
				t.Fatal(v)
			}
			slotAnswered(t, r.putSlotBody("desk", "move", at(1), changeListener(tc.ingress)))
			if len(r.desired().Slots()) != 2 {
				t.Fatal("edited listener still excluded")
			}
		})
	}
}

func TestMigratedListenerAddressCollision(t *testing.T) {
	r := newListenerRig(t)
	r.putSlot("vpn", exitIntent(t, "VPN", domain.DirectExit()))
	slotAnswered(t, r.putSlotBody("desk", "desk", creates, listenerBody("Desk", deskProxy)))
	slotAnswered(t, r.putSlotBody("game", "game", creates, listenerBody("Game", gameForward)))
	legacyLANBindings(t, r.c.store.writer, 25)
	mustExec(t, r.c.store.writer, `UPDATE slots SET allocation=CAST(json_set(CAST(allocation AS TEXT),
		'$.address','192.168.1.2','$.port',1080) AS BLOB) WHERE id='game'`)
	r = r.reopened()
	if slots := r.desired().Slots(); len(slots) != 1 || slots[0].Slot.ID != "vpn" {
		t.Fatalf("ambiguous binding in plan: %+v", slots)
	}
	for _, id := range []domain.SlotID{"desk", "game"} {
		if v := r.slotViewOf(id); v.Runtime.ErrorCode == nil || *v.Runtime.ErrorCode != "port_busy" {
			t.Fatal(v)
		}
	}
	slotAnswered(t, r.putSlotBody("game", "move", at(1), changeListener(gameForward)))
	if len(r.desired().Slots()) != 3 {
		t.Fatal("moving the forward did not restore both listeners")
	}
}

// Schema 30 lets a Network name bridges it has everyone on. The Networks and receipts from before keep every
// byte, a create whose answer was lost to the update still lands once, and one can name them from then on.
func TestMigrateWhole(t *testing.T) {
	r := newSmartRig(t)
	r.c.lans = []LANView{{Name: "br0", Address: "192.168.1.1", Prefix: "192.168.1.0/24"}, {Name: "br20", Address: "192.168.20.1", Prefix: "192.168.20.0/24"}}
	create := smartBody("Family", domain.RouteExit("policy"), `{"kind":"smartDns","interfaces":["br0","br20"],"allow":["192.168.1.0/24","192.168.20.9/32"]}`)
	first := r.putSlotBody("dns", "new-dns", creates, create)
	slotAnswered(t, first)
	// What schema 29's build computed for this write.
	const digest = `{"Kind":4,"Interfaces":"br0,br20","Port":0,"Allow":"192.168.1.0/24,192.168.20.9/32","Username":"","Password":"","UDP":false,"Target":"","TargetPort":0,"Network":""}`
	if got := (ingressChange{config: r.c.state.slots["dns"].Slot.Allocation.Ingress}).digest(); !strings.HasPrefix(got, digest+":") {
		t.Fatalf("an ingress with no whole network digests as %s", got)
	}
	mustExec(t, r.c.store.writer, "PRAGMA user_version=29")
	before := rows(t, r.dir, "slots", "request_receipts")

	lans := r.c.lans
	r = r.reopened()
	r.c.lans = lans
	if v := schemaVersion(t, r.c.store.writer); v != stateSchemaVersion {
		t.Fatalf("schema %d after opening 29", v)
	}
	if after := rows(t, r.dir, "slots", "request_receipts"); !reflect.DeepEqual(after, before) {
		t.Errorf("after the migration:\n%v\nwant\n%v", after, before)
	}
	if again := r.putSlotBody("dns", "new-dns", creates, create); again.status != first.status || again.body != first.body || again.revision != first.revision {
		t.Errorf("the resend answered %d %s\nwant %d %s", again.status, again.body, first.status, first.body)
	}
	v := slotAnswered(t, r.putSlotBody("dns", "whole", at(1), changeListener(`{"kind":"smartDns","interfaces":["br0","br20"],"allow":["192.168.20.9/32"],"whole":["br0"]}`)))
	if v.Version != 2 || !slices.Equal(v.Ingress.Whole, []string{"br0"}) {
		t.Errorf("the edit answered %+v", v)
	}
	if got := allocations(t, r.dir)["dns"]; !strings.HasSuffix(got, `,"allow":"192.168.20.9/32","whole":["br0"]}`) {
		t.Errorf("stored as %s", got)
	}
}
