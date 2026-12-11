package daemon

import (
	"context"
	"encoding/json"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"

	"sidegate/internal/catalogue"
	"sidegate/internal/domain"
	gateway "sidegate/internal/runtime"
)

// v020State writes testdata/state-v0.2.0.sql, a state.db v0.2.0 wrote at schema 20, into a data dir, with
// edit applied to its text first, and returns the dir.
func v020State(t *testing.T, edit func(string) string) string {
	t.Helper()
	dump, err := os.ReadFile("testdata/state-v0.2.0.sql")
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	db, err := openState(StatePath(dir), "")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	text := string(dump)
	if edit != nil {
		text = edit(text)
	}
	mustExec(t, db, text)
	if v := schemaVersion(t, db); v != previousSchemaVersion {
		t.Fatalf("the fixture is at schema %d", v)
	}
	return dir
}

// rawLineages is every lineage body of a state.db as it is stored, by ID.
func rawLineages(t *testing.T, dir string) map[string]string {
	t.Helper()
	db, err := openState(StatePath(dir), "")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	rows, err := db.Query(`SELECT id, body FROM lineages`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	out := map[string]string{}
	for rows.Next() {
		var id, body string
		if err := rows.Scan(&id, &body); err != nil {
			t.Fatal(err)
		}
		out[id] = body
	}
	return out
}

// finalMaskOf is the finalmask of each outbound, with every number a string: Xray reads a range from
// either, and v0.2.0 sent ranges as strings where the canonical form keeps a number.
func finalMaskOf(t *testing.T, outbounds any) []any {
	t.Helper()
	b, err := json.Marshal(outbounds)
	if err != nil {
		t.Fatal(err)
	}
	var list []map[string]any
	if err := json.Unmarshal(b, &list); err != nil {
		t.Fatal(err)
	}
	var strung func(any) any
	strung = func(v any) any {
		switch v := v.(type) {
		case float64:
			b, _ := json.Marshal(v)
			return string(b)
		case []any:
			for i := range v {
				v[i] = strung(v[i])
			}
		case map[string]any:
			for k := range v {
				v[k] = strung(v[k])
			}
		}
		return v
	}
	var out []any
	for _, o := range list {
		stream, _ := o["streamSettings"].(map[string]any)
		out = append(out, strung(stream["finalmask"]))
	}
	return out
}

// A gateway on v0.2.0 updates in place: its state.db, at schema 20, opens at 21 with every server it held
// the one it was. A Salamander password and each TCP mask are the masks a parse of the same text makes
// today, byte for byte, and render as v0.2.0 sent them. Each server is keyed as a parse keys it today, so
// the next refresh matches it by its strong identity, and keeps its revision, which slots, owners, records
// and the running core's outbounds name: nothing moves.
func TestStoreMigratesV020(t *testing.T) {
	dir := v020State(t, nil)
	before := rawLineages(t, dir)
	r := newRigAt(t, dir, t0.Add(10*time.Minute))
	if v := schemaVersion(t, r.c.store.writer); v != stateSchemaVersion {
		t.Fatalf("schema %d after the migration", v)
	}
	text, err := os.ReadFile("testdata/servers-v0.2.0.txt")
	if err != nil {
		t.Fatal(err)
	}
	doc, err := catalogue.ParsePasted(string(text), catalogue.Limits{})
	if err != nil {
		t.Fatal(err)
	}
	fresh := map[string]catalogue.Entry{}
	for _, e := range doc.Entries() {
		fresh[e.Label] = e
	}
	var v020 map[string]any
	if b, err := os.ReadFile("testdata/outbounds-v0.2.0.json"); err != nil || json.Unmarshal(b, &v020) != nil {
		t.Fatalf("outbounds: %v", err)
	}

	all := r.c.world.catalogue.All()
	if len(all) != len(before) {
		t.Fatalf("%d servers after the migration, %d before", len(all), len(before))
	}
	masked := r.c.world.catalogue.Source("masked")
	if len(masked) != len(fresh) {
		t.Fatalf("%d pasted servers after the migration, want %d", len(masked), len(fresh))
	}
	for _, l := range all {
		var stored struct {
			Ref refWire `json:"ref"`
		}
		if err := json.Unmarshal([]byte(before[string(l.ID)]), &stored); err != nil {
			t.Fatal(err)
		}
		if ref, _ := refFromWire(stored.Ref); l.Ref != ref {
			t.Errorf("%s: revision %v, v0.2.0 stored %v", l.Label, l.Ref, ref)
		}
		_, hops := l.Server.Closure()
		switch l.ID {
		case "gone":
			if l.Presence != domain.Tombstone || len(hops) != 0 || l.Identity != (domain.Identity{}) {
				t.Errorf("the deleted server reads %v %v %+v", l.Presence, hops, l.Identity)
			}
			continue
		case "miss":
			if l.Presence != domain.Missing || l.MissingSince.IsZero() {
				t.Errorf("the missing server reads %v since %v", l.Presence, l.MissingSince)
			}
		}
		if want := catalogue.Reidentify(l); l.Identity != want {
			t.Errorf("%s: identity %+v, want %+v", l.Label, l.Identity, want)
		}
		got, err := gateway.ServerOutbounds(l.Server)
		if err != nil {
			t.Fatalf("%s renders: %v", l.Label, err)
		}
		if !reflect.DeepEqual(finalMaskOf(t, got), finalMaskOf(t, v020[l.Label])) {
			gb, _ := json.Marshal(got)
			wb, _ := json.Marshal(v020[l.Label])
			t.Errorf("%s renders its finalmask otherwise than v0.2.0:\n%s\n%s", l.Label, gb, wb)
		}
		if l.Source != "masked" {
			continue
		}
		e, ok := fresh[l.Label]
		if !ok {
			t.Fatalf("no fresh parse of %s", l.Label)
		}
		if l.Identity != e.Identity {
			t.Errorf("%s: identity %+v, a parse today keys it %+v", l.Label, l.Identity, e.Identity)
		}
		_, freshHops := e.Server.Closure()
		for i, h := range hops {
			a, b := h.Transport.FinalMask, freshHops[i].Transport.FinalMask
			if len(a.TCP) != len(b.TCP) || len(a.UDP) != len(b.UDP) || !reflect.DeepEqual(a.Quic, b.Quic) {
				t.Fatalf("%s: finalmask %v, a parse today makes %v", l.Label, a, b)
			}
			for j := range a.TCP {
				if a.TCP[j].Type != b.TCP[j].Type || a.TCP[j].Settings.Reveal() != b.TCP[j].Settings.Reveal() {
					t.Errorf("%s: TCP mask %s %s, a parse today makes %s %s", l.Label, a.TCP[j].Type, a.TCP[j].Settings.Reveal(), b.TCP[j].Type, b.TCP[j].Settings.Reveal())
				}
			}
			for j := range a.UDP {
				if a.UDP[j].Type != b.UDP[j].Type || a.UDP[j].Settings.Reveal() != b.UDP[j].Settings.Reveal() {
					t.Errorf("%s: UDP mask %s %s, a parse today makes %s %s", l.Label, a.UDP[j].Type, a.UDP[j].Settings.Reveal(), b.UDP[j].Type, b.UDP[j].Settings.Reveal())
				}
			}
		}
		ob, _ := gateway.ServerOutbounds(e.Server)
		gb, _ := json.Marshal(got)
		fb, _ := json.Marshal(ob)
		if string(gb) != string(fb) {
			t.Errorf("%s renders\n%s\na parse today renders\n%s", l.Label, gb, fb)
		}
	}
	for _, label := range []string{"HY2-salamander", "HY2-salamander-quic", "VLESS-fragment", "VLESS-fragment-lists", "Trojan-header-custom"} {
		if _, hops := r.lineageLabelled("masked", label).Server.Closure(); hops[0].Transport.FinalMask.IsZero() {
			t.Errorf("%s lost its masks", label)
		}
	}

	// The next refresh of the same servers matches each by its strong identity, and revises none.
	if rec := catalogue.Reconcile(masked, doc, "masked", 2, 2, r.clock, time.Hour); len(rec.Changes) != 0 {
		for _, c := range rec.Changes {
			t.Errorf("a refresh after the migration revises %s from %v", c.Lineage.Label, c.Previous)
		}
	}

	// Every route stays on the revision it was on, which the catalogue still holds: no switch, and none
	// after the daemon settles on a WAN that reads up.
	for _, row := range r.c.state.slots {
		for _, key := range row.keys(r.c.world.routes) {
			state := row.route(key.Rule)
			for _, ref := range []domain.ServerRef{state.LastServed, func() domain.ServerRef { s, _ := state.Selection.Server(); return s }()} {
				if ref == (domain.ServerRef{}) {
					continue
				}
				if l, ok := r.c.world.catalogue.Lookup(ref.Lineage); !ok || l.Ref != ref {
					t.Errorf("route %v names %v, which the catalogue holds as %v", key, ref, l.Ref)
				}
			}
		}
	}
	switches := countRows(t, r, `SELECT count(*) FROM switch_events`)
	r.settle()
	r.frame(domain.WANUp)
	r.settle()
	if got := countRows(t, r, `SELECT count(*) FROM switch_events`); got != switches {
		events, _ := r.app.Switches(context.Background())
		t.Errorf("%d switches after the migration settled, %d before: %+v", got, switches, events)
	}

	// It is at schema 21 for good: a restart opens it as it is.
	after := rawLineages(t, dir)
	r = r.reopened()
	if again := rawLineages(t, dir); !reflect.DeepEqual(after, again) {
		t.Error("a restart rewrote the migrated lineages")
	}
}

// A schema 20 lineage this build can't carry fails the migration whole: the file stays at schema 20 with
// every row as it was, so the update puts v0.2.0 back on the file it left.
func TestStoreMigrationRollsBackWhole(t *testing.T) {
	ctx := context.Background()
	for name, edit := range map[string]func(string) string{
		"an unknown TCP mask": func(s string) string {
			return strings.Replace(s, `{"type":"fragment","fragment":{"packets":"tlshello","length":"100-200"`, `{"type":"noise","fragment":{"packets":"tlshello","length":"100-200"`, 1)
		},
		"a mask without its settings": func(s string) string {
			return strings.Replace(s, `{"type":"fragment","fragment":{"packets":"1-3"`, `{"type":"fragment","headerCustom":{"clients":[]},"fragment":{"packets":"1-3"`, 1)
		},
		"a fragment's malformed range": func(s string) string {
			return strings.Replace(s, `"length":"100-200"`, `"length":"x-200"`, 1)
		},
		"a header-custom item over its bounds": func(s string) string {
			return strings.Replace(s, `{"rand":16,"randRange":"0-127"}`, `{"rand":40000,"randRange":"0-127"}`, 1)
		},
		"a Salamander password off Hysteria": func(s string) string {
			return strings.Replace(s, `"transport":{"kind":1,"tcpMasks":[{"type":"fragment","fragment":{"packets":"1-3"`, `"transport":{"kind":1,"salamander":"pw-pw","tcpMasks":[{"type":"fragment","fragment":{"packets":"1-3"`, 1)
		},
	} {
		t.Run(name, func(t *testing.T) {
			var edited bool
			dir := v020State(t, func(s string) string {
				out := edit(s)
				edited = out != s
				return out
			})
			if !edited {
				t.Fatal("the edit matched nothing in the fixture")
			}
			before := rawLineages(t, dir)
			if _, _, err := openStore(ctx, dir); err == nil || !strings.Contains(err.Error(), "schema version 20 to 21") {
				t.Fatalf("opened with %v, want the migration refused", err)
			}
			db, err := openState(StatePath(dir), "")
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			if v := schemaVersion(t, db); v != previousSchemaVersion {
				t.Errorf("the refused file reads schema %d", v)
			}
			if after := rawLineages(t, dir); !reflect.DeepEqual(before, after) {
				t.Error("the refused migration changed lineages")
			}
		})
	}
}
