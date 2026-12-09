package catalogue

import (
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"
	"testing"
	"time"

	"sidegate/internal/domain"
)

// sip008Of builds a SIP008 document the way S08's FuzzReconcileIdempotent does: each six bytes of
// spec are one server's provider ID, remarks, host, port, password and method.
func sip008Of(t *testing.T, spec []byte) Document {
	t.Helper()
	type server struct {
		ID         string `json:"id"`
		Remarks    string `json:"remarks"`
		Server     string `json:"server"`
		ServerPort int    `json:"server_port"`
		Password   string `json:"password"`
		Method     string `json:"method"`
	}
	list := []server{}
	for i := 0; i+5 < len(spec) && len(list) < 8; i += 6 {
		id := ""
		if spec[i]%4 != 0 {
			id = fmt.Sprintf("id-%d", spec[i]%4)
		}
		method := "aes-128-gcm"
		if spec[i+5]%2 == 1 {
			method = "aes-256-gcm"
		}
		list = append(list, server{ID: id, Remarks: fmt.Sprintf("node-%d", spec[i+1]%4), Server: fmt.Sprintf("h%d.example.net", spec[i+2]%4),
			ServerPort: 443 + int(spec[i+3]%4), Password: fmt.Sprintf("pw-%d", spec[i+4]%4), Method: method})
	}
	raw, err := json.Marshal(map[string]any{"servers": list})
	if err != nil {
		t.Fatal(err)
	}
	doc, err := Parse(raw, SIP008, DefaultLimits())
	if err != nil {
		t.Fatal(err)
	}
	return doc
}

// committed is lineages with rec committed, as the controller stores a reconciliation.
func committed(lineages map[domain.LineageID]domain.Lineage, rec Reconciliation) map[domain.LineageID]domain.Lineage {
	next := maps.Clone(lineages)
	for _, c := range rec.Changes {
		next[c.Lineage.ID] = c.Lineage
	}
	for _, l := range rec.Restated {
		next[l.ID] = l
	}
	return next
}

// S08's crasher 5b6c1fd0b42d487d: a server that went missing, then listed twice, once with a
// provider ID and once without. The second read of the same document changes nothing.
func TestReconcileCrasher5b6c1fd0IsIdempotent(t *testing.T) {
	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	prev, next := sip008Of(t, []byte("000000")), sip008Of(t, []byte("000000100000"))
	empty := sip008Of(t, nil)
	state := committed(map[domain.LineageID]domain.Lineage{}, Reconcile(nil, prev, source, 1, 1, now, grace))
	state = committed(state, Reconcile(slices.Collect(maps.Values(state)), empty, source, 2, 2, now.Add(time.Minute), grace))

	at := now.Add(2 * time.Minute)
	state = committed(state, Reconcile(slices.Collect(maps.Values(state)), next, source, 3, 3, at, grace))
	again := Reconcile(slices.Collect(maps.Values(state)), next, source, 4, 4, at, grace)
	if len(again.Changes) != 0 || len(again.Restated) != 0 {
		t.Fatalf("the same document again: %d changes, %d restated, ambiguous %v, want none", len(again.Changes), len(again.Restated), again.Ambiguous)
	}
}

// R06's C34 shape: a server two provider IDs listed is listed with none, hourly. The first such
// refresh can't tell which lineage it is, and every refresh after it keeps the one it made: a
// missing twin never takes a present lineage's match.
func TestReconcileIdenticalRefreshesKeepOneLineage(t *testing.T) {
	const grace = 72 * time.Hour
	initial := docOf(t, `{"servers":[
		{"id":"id-1","remarks":"DE","server":"h0.example.net","server_port":443,"password":"pw","method":"aes-128-gcm"},
		{"id":"id-2","remarks":"DE","server":"h0.example.net","server_port":443,"password":"pw","method":"aes-128-gcm"}]}`)
	stable := docOf(t, `{"servers":[{"remarks":"DE","server":"h0.example.net","server_port":443,"password":"pw","method":"aes-128-gcm"}]}`)
	state := map[domain.LineageID]domain.Lineage{}
	apply := func(at int, doc Document) Reconciliation {
		rec := Reconcile(slices.Collect(maps.Values(state)), doc, source, 1, domain.CatalogueRevision(at), t0.Add(time.Duration(at)*time.Hour), grace)
		state = committed(state, rec)
		return rec
	}
	apply(1, initial)
	first := apply(2, stable)
	if len(first.Entries) != 1 {
		t.Fatalf("entries = %v, want one", first.Entries)
	}
	kept := first.Entries[0]
	for at := 3; at <= 201; at++ {
		rec := apply(at, stable)
		if !slices.Equal(rec.Entries, []domain.LineageID{kept}) {
			t.Fatalf("refresh %d: entries %v, want %s kept", at, rec.Entries, kept)
		}
		for _, c := range rec.Changes {
			if c.Previous == nil || c.Lineage.Presence != domain.Tombstone {
				t.Fatalf("refresh %d changed %s to %v, want only the twins buried", at, c.Lineage.ID, c.Lineage.Presence)
			}
		}
		if len(rec.Restated) != 0 {
			t.Fatalf("refresh %d restated %d lineages", at, len(rec.Restated))
		}
	}
	if len(state) != 3 {
		t.Errorf("lineages = %d, want the twins and the one kept", len(state))
	}
}

// One present server beside a missing twin of the same connection: the feed listing it once
// matches the present one, and the twin stays missing.
func TestReconcileMissingTwinNeverVetoesAPresentMatch(t *testing.T) {
	sim := newSim(t, vless("A"))
	live := sim.present()["A"]
	twin := sim.lineages[live]
	twin.ID = "twin"
	twin, _ = twin.Unlisted(sim.now, grace)
	sim.lineages[twin.ID] = twin
	for range 3 {
		r := sim.refresh(vless("A"))
		if got := sim.present()["A"]; got != live || len(r.Changes) != 0 || len(r.Ambiguous) != 0 {
			t.Fatalf("present A = %s, %d changes, ambiguous %v, want %s matched", got, len(r.Changes), r.Ambiguous, live)
		}
	}
	if sim.presence(twin.ID) != domain.Missing {
		t.Errorf("twin = %v, want still missing", sim.presence(twin.ID))
	}
}

// C67: a feed that lists new servers each refresh keeps at most a whole document of them missing;
// past that the ones missing longest are buried at once, with no server and no identity.
func TestReconcileCapsMissingLineages(t *testing.T) {
	limit := maxMissing
	batch := func(round, n int) string {
		lines := make([]string, n)
		for i := range lines {
			lines[i] = vless(fmt.Sprintf("r%d-%d", round, i), "id", uuid(round*100_000+i), "host", fmt.Sprintf("h%d-%d.example.net", round, i))
		}
		return strings.Join(lines, "\n")
	}
	sim := &catalogueSim{t: t, lineages: map[domain.LineageID]domain.Lineage{}, now: t0}
	per := limit/2 + 1
	for round := range 5 {
		sim.now = t0.Add(time.Duration(round) * time.Minute)
		sim.apply(docOf(t, batch(round, per)))
	}
	missing := 0
	for _, l := range sim.lineages {
		switch l.Presence {
		case domain.Missing:
			missing++
		case domain.Tombstone:
			if _, hops := l.Server.Closure(); len(hops) > 0 || l.Identity != (domain.Identity{}) {
				t.Fatalf("tombstone %s keeps its server or identity", l.ID)
			}
		}
	}
	if missing > limit {
		t.Fatalf("missing = %d, want at most %d", missing, limit)
	}
	if missing != limit {
		t.Errorf("missing = %d, want the %d missing least long", missing, limit)
	}
}

// Two Reality servers on one host, told apart only by their keys, one of them missing. A refresh
// that reaches the host key keeps each lineage on its own key: the present one never takes the
// missing one's server, and the missing one comes back on its own.
func TestReconcileRealityTieSeesMissingLineages(t *testing.T) {
	one, two := vless("R", "id", uuid(1), "pbk", "key-one"), vless("⭐ R", "id", uuid(1), "pbk", "key-two")
	cases := []struct {
		name  string
		after []string
		kept  map[string]string // The label before each lineage, by its label after.
	}{
		{"both listed with swapped labels",
			[]string{vless("R", "id", uuid(2), "pbk", "key-two", "fp", "safari"), vless("⭐ R", "id", uuid(2), "pbk", "key-one", "fp", "safari")},
			map[string]string{"R": "⭐ R", "⭐ R": "R"}},
		{"only the missing one listed",
			[]string{vless("⭐ R", "id", uuid(2), "pbk", "key-two", "fp", "safari")},
			map[string]string{"⭐ R": "⭐ R"}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			sim := newSim(t, one, two)
			before := sim.present()
			sim.refresh(one)
			if sim.presence(before["⭐ R"]) != domain.Missing {
				t.Fatal("setup: ⭐ R is not missing")
			}
			sim.refresh(c.after...)
			after := sim.present()
			for now, old := range c.kept {
				if after[now] != before[old] {
					t.Errorf("%q: lineage %s, want %q's %s", now, after[now], old, before[old])
				}
			}
			if len(after) != len(c.kept) {
				t.Errorf("present %v, want only %v", after, c.kept)
			}
		})
	}
}
