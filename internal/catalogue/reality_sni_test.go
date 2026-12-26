package catalogue

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"sidegate/internal/domain"
	"sidegate/internal/fetch"
)

// One shared entry point per pool. Only the Reality name chooses an exit.
// A second short ID under the same name must not create another server.
func TestSubscriptionRealitySNI(t *testing.T) {
	var lines []string
	for i, n := range []int{3, 5, 6, 8, 13, 15} {
		for j := range n {
			lines = append(lines, vless(fmt.Sprintf("Exit %d", j), "host", fmt.Sprintf("pool%d.example.net", i), "sni", fmt.Sprintf("exit%d.example.org", j)))
		}
	}
	lines = append(lines, vless("Alias", "host", "pool0.example.net", "sni", "EXIT0.EXAMPLE.ORG", "sid", "0123456789abcdef"))
	body := strings.Join(lines, "\n")
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { fmt.Fprint(w, body) }))
	defer srv.Close()
	f := testFetcher(t, Limits{})
	req := NewRequest(testBasis, testUserAgent, domain.NewSecret(srv.URL), domain.Secret{}, FetchState{})
	for _, tc := range []struct {
		split bool
		want  int
	}{{false, 6}, {true, 50}, {false, 6}} {
		r := f.Fetch(context.Background(), req.WithRealitySNI(tc.split))
		if r.Outcome != fetch.Updated || len(r.Document.Entries()) != tc.want || len(r.Document.Diagnostics()) != 0 {
			t.Fatalf("split=%t: outcome %v, %d servers, %v diagnostics; want %d servers", tc.split, r.Outcome, len(r.Document.Entries()), r.Document.Diagnostics(), tc.want)
		}
		seen := 0
		for _, e := range r.Document.Entries() {
			seen += len(e.Seen)
		}
		if seen != len(lines) {
			t.Fatalf("split=%t: kept %d of %d sightings", tc.split, seen, len(lines))
		}
	}
}

func TestRealitySNIRefreshAndToggle(t *testing.T) {
	a, b := vless("DE", "sni", "de.example.com"), vless("NL", "sni", "nl.example.com")
	sim := newSim(t, a, b)
	names := func(split bool, lines ...string) Reconciliation {
		t.Helper()
		doc, err := parse([]byte(strings.Join(lines, "\n")), Detect, Limits{}, &countryResolver{}, parseOptions{splitRealitySNI: split})
		if err != nil {
			t.Fatal(err)
		}
		return sim.apply(doc)
	}
	initial := sim.present()
	if len(initial) != 1 {
		t.Fatal(initial)
	}
	for label, id := range initial {
		first := names(true, b, a)
		ids := sim.present()
		if len(ids) != 2 || ids[label] != id || len(first.Ambiguous) != 0 {
			t.Fatalf("split: %v -> %v, ambiguous %v", initial, ids, first.Ambiguous)
		}
		again := names(true, a, strings.Replace(b, "sid=63ecb9e95ef79ad3", "sid=1234", 1))
		if len(again.Changes) != 0 || !slices.Equal(again.Entries, []domain.LineageID{ids["DE"], ids["NL"]}) {
			t.Fatalf("order or short ID changed the variants: %v", again.Entries)
		}
		collapsed := names(false, b, a)
		if !slices.Equal(collapsed.Entries, []domain.LineageID{id}) {
			t.Fatalf("collapsed to %v, want %s", collapsed.Entries, id)
		}
		restored := names(true, a, b)
		if !slices.Equal(restored.Entries, again.Entries) {
			t.Fatalf("re-enabling lost the original lineages: %v", restored.Entries)
		}
		third := vless("FR", "sni", "fr.example.com")
		changed := names(true, a, third)
		if changed.Entries[0] != ids["DE"] || changed.Entries[1] == ids["NL"] {
			t.Fatal("one Reality exit inherited another's lineage")
		}
	}
}
