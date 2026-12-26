package catalogue

import (
	"context"
	"fmt"
	"maps"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"sidegate/internal/domain"
	"sidegate/internal/fetch"
)

// exitPool is six entry points with 50 exits behind them, each chosen by its Reality server name alone.
// An alias lists one exit again, under its name in another case and with another short ID.
func exitPool(kv ...string) []string {
	var lines []string
	for i, n := range []int{3, 5, 6, 8, 13, 15} {
		for j := range n {
			lines = append(lines, vless(fmt.Sprintf("Exit %d", j), append([]string{"host", fmt.Sprintf("pool%d.example.net", i), "sni", fmt.Sprintf("exit%d.example.org", j)}, kv...)...))
		}
	}
	return append(lines, vless("Alias", append([]string{"host", "pool0.example.net", "sni", "EXIT0.EXAMPLE.ORG", "sid", "0123456789abcdef"}, kv...)...))
}

// dials is what tells one server of exitPool from another.
func dials(s domain.Server) string {
	_, hops := s.Closure()
	return hops[0].Endpoint.Host + " " + strings.ToLower(hops[0].TLS.ServerName)
}

func TestSubscriptionRealitySNI(t *testing.T) {
	lines := exitPool()
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { fmt.Fprint(w, strings.Join(lines, "\n")) }))
	defer srv.Close()
	r := testFetcher(t, Limits{}).Fetch(context.Background(), NewRequest(testBasis, testUserAgent, domain.NewSecret(srv.URL), domain.Secret{}, FetchState{}))
	if r.Outcome != fetch.Updated || len(r.Document.Entries()) != 50 || len(r.Document.Diagnostics()) != 0 {
		t.Fatalf("outcome %v, %d servers, %v diagnostics; want 50 servers", r.Outcome, len(r.Document.Entries()), r.Document.Diagnostics())
	}
	seen := 0
	for _, e := range r.Document.Entries() {
		seen += len(e.Seen)
	}
	if seen != len(lines) {
		t.Fatalf("kept %d of %d sightings", seen, len(lines))
	}
}

// Every exit keeps its lineage, its label and what it dials through a reorder and new short IDs, and its
// lineage through a rotation of the one credential they share.
func TestContinuityOfAnExitPool(t *testing.T) {
	sim := newSim(t, exitPool()...)
	type held struct{ label, dials string }
	state := func() map[domain.LineageID]held {
		out := map[domain.LineageID]held{}
		for id, l := range sim.lineages {
			if l.Presence == domain.Present {
				out[id] = held{l.Label, dials(l.Server)}
			}
		}
		return out
	}
	before := state()
	if len(before) != 50 {
		t.Fatalf("%d servers, want 50", len(before))
	}
	for _, c := range []struct {
		name    string
		kv      []string
		changes int
	}{
		{"reordered", nil, 0},
		{"new short IDs", []string{"sid", "1234"}, 0},
		{"new credential", []string{"id", uuid(7)}, 50},
	} {
		lines := exitPool(c.kv...)
		slices.Reverse(lines)
		r := sim.refresh(lines...)
		if after := state(); len(r.Changes) != c.changes || len(r.Ambiguous)+len(r.Replaced) != 0 || len(sim.lineages) != 50 ||
			c.changes == 0 && !maps.Equal(after, before) {
			t.Fatalf("%s: %d changes, want %d; ambiguous %v, replaced %v, %d lineages", c.name, len(r.Changes), c.changes, r.Ambiguous, r.Replaced, len(sim.lineages))
		}
		for id, h := range state() {
			if h.dials != before[id].dials {
				t.Errorf("%s: %s dials %s, was %s", c.name, id, h.dials, before[id].dials)
			}
		}
		t.Logf("RESULT exit pool, %-57s kept %d/50 changes %d", c.name, len(state()), len(r.Changes))
	}
}

// Siblings of one name are numbered, and given lineage IDs, by what they dial and not by their order.
func TestRealitySiblingsOfOneNameIgnoreFeedOrder(t *testing.T) {
	lines := []string{vless("Germany", "sni", "a.example.com"), vless("Germany", "sni", "b.example.com"), vless("Germany", "sni", "c.example.com")}
	read := func(lines []string) map[string]string {
		out := map[string]string{}
		for _, c := range Reconcile(nil, docOf(t, strings.Join(lines, "\n")), source, 1, 7, t0, grace).Changes {
			out[dials(c.Lineage.Server)] = c.Lineage.Label + " " + string(c.Lineage.ID)
		}
		return out
	}
	want := read(lines)
	slices.Reverse(lines)
	if got := read(lines); len(want) != 3 || !maps.Equal(got, want) {
		t.Fatalf("reversed: %v, want %v", got, want)
	}
}

// TestContinuityOfRealityExits plays each case's documents in turn, in both orders. follows maps a label
// of the first to the label of the last that must share its lineage. fresh, missing and replaced are as in
// TestContinuity, and dials is the server name each label is left with.
func TestContinuityOfRealityExits(t *testing.T) {
	at := func(label, sni string, kv ...string) string {
		return vless(label, append([]string{"host", "pool.example.net", "sni", sni}, kv...)...)
	}
	cases := []struct {
		name                     string
		docs                     [][]string
		follows                  map[string]string
		fresh, missing, replaced []string
		dials                    map[string]string
		ambiguous                int
	}{
		{
			name:    "credential of a pool rotated",
			docs:    [][]string{{at("🇩🇪 DE", "s1"), at("🇳🇱 NL", "s2")}, {at("🇩🇪 DE", "s1", "id", uuid(2)), at("🇳🇱 NL", "s2", "id", uuid(2))}},
			follows: map[string]string{"🇩🇪 DE": "🇩🇪 DE", "🇳🇱 NL": "🇳🇱 NL"},
			dials:   map[string]string{"🇩🇪 DE": "s1", "🇳🇱 NL": "s2"},
		},
		{
			name: "one credential on every host, one removed and one added",
			docs: [][]string{{vless("🇩🇪 DE", "host", "de.example.net"), vless("🇳🇱 NL", "host", "nl.example.net")},
				{vless("🇳🇱 NL", "host", "nl.example.net"), vless("🇯🇵 JP", "host", "jp.example.net")}},
			follows: map[string]string{"🇳🇱 NL": "🇳🇱 NL"}, fresh: []string{"🇯🇵 JP"}, missing: []string{"🇩🇪 DE"},
		},
		{
			name: "the same with no country in any name",
			docs: [][]string{{vless("Alpha", "host", "de.example.net"), vless("Beta", "host", "nl.example.net")},
				{vless("Beta", "host", "nl.example.net"), vless("Gamma", "host", "jp.example.net")}},
			follows: map[string]string{"Beta": "Beta"}, fresh: []string{"Gamma"}, missing: []string{"Alpha"},
		},
		{
			name:    "country relabelled on one connection",
			docs:    [][]string{{at("🇩🇪 DE", "s1")}, {at("🇳🇱 NL", "s1")}},
			follows: map[string]string{}, fresh: []string{"🇳🇱 NL"}, missing: []string{"🇩🇪 DE"},
		},
		{
			name:    "country relabelled and back, past the server listed meanwhile",
			docs:    [][]string{{at("🇩🇪 DE", "s1")}, {at("🇳🇱 NL", "s1")}, {at("🇩🇪 DE", "s1")}},
			follows: map[string]string{"🇩🇪 DE": "🇩🇪 DE"},
		},
		{
			name:    "protocol changed under one name and host",
			docs:    [][]string{{at("Edge", "s1")}, {"trojan://pw@pool.example.net:443?sni=pool.example.net#Edge"}},
			follows: map[string]string{}, fresh: []string{"Edge"}, missing: []string{"Edge"},
		},
		{
			name:    "labels of a pool swapped",
			docs:    [][]string{{at("🇩🇪 DE", "s1"), at("🇳🇱 NL", "s2")}, {at("🇳🇱 NL", "s1"), at("🇩🇪 DE", "s2")}},
			follows: map[string]string{"🇩🇪 DE": "🇩🇪 DE", "🇳🇱 NL": "🇳🇱 NL"}, replaced: []string{"🇩🇪 DE", "🇳🇱 NL"},
			dials: map[string]string{"🇩🇪 DE": "s2", "🇳🇱 NL": "s1"},
		},
		{
			name:    "new server name under a unique name of a pool",
			docs:    [][]string{{at("🇩🇪 DE", "s1"), at("🇳🇱 NL", "s2")}, {at("🇩🇪 DE", "s3"), at("🇳🇱 NL", "s2")}},
			follows: map[string]string{"🇩🇪 DE": "🇩🇪 DE", "🇳🇱 NL": "🇳🇱 NL"}, replaced: []string{"🇩🇪 DE"},
			dials: map[string]string{"🇩🇪 DE": "s3", "🇳🇱 NL": "s2"},
		},
		{
			name:    "new server name under a name two of a pool have",
			docs:    [][]string{{at("Germany", "s1"), at("Germany", "s2")}, {at("Germany", "s1"), at("Germany", "s3")}},
			follows: map[string]string{"Germany": "Germany"}, fresh: []string{"Germany 2"}, missing: []string{"Germany 2"},
			dials: map[string]string{"Germany": "s1", "Germany 2": "s3"}, ambiguous: 2,
		},
		{
			name:    "a pool shrunk to one, then another server name",
			docs:    [][]string{{at("Alpha", "s1"), at("Beta", "s2")}, {at("Alpha", "s1")}, {at("Gamma", "s3")}},
			follows: map[string]string{}, fresh: []string{"Gamma"}, missing: []string{"Alpha", "Beta"}, ambiguous: 3,
		},
		{
			name:    "a pool shrunk to its unflagged exit, then another country",
			docs:    [][]string{{at("🇩🇪 DE", "s1"), at("Edge", "s2")}, {at("Edge", "s2")}, {at("🇯🇵 JP", "s3")}},
			follows: map[string]string{}, fresh: []string{"🇯🇵 JP"}, missing: []string{"🇩🇪 DE", "Edge"}, ambiguous: 2,
		},
		{
			name:    "a pool shrunk to one country, then an unflagged exit",
			docs:    [][]string{{at("🇩🇪 DE", "s1"), at("🇳🇱 NL", "s2")}, {at("🇳🇱 NL", "s2")}, {at("Edge", "s3")}},
			follows: map[string]string{}, fresh: []string{"Edge"}, missing: []string{"🇩🇪 DE", "🇳🇱 NL"}, ambiguous: 3,
		},
		{
			name: "a pool shrunk to one country, then its missing exit back rotated beside an unflagged one",
			docs: [][]string{{at("🇩🇪 DE", "s1"), at("🇳🇱 NL", "s2")}, {at("🇳🇱 NL", "s2")},
				{at("🇩🇪 DE", "s1", "id", uuid(2)), at("Edge", "s3")}},
			follows: map[string]string{"🇩🇪 DE": "🇩🇪 DE"}, fresh: []string{"Edge"}, missing: []string{"🇳🇱 NL"}, ambiguous: 2,
		},
		{
			name:    "a pool shrunk to one country, then a third",
			docs:    [][]string{{at("🇩🇪 DE", "s1"), at("🇳🇱 NL", "s2")}, {at("🇳🇱 NL", "s2")}, {at("🇯🇵 JP", "s3")}},
			follows: map[string]string{}, fresh: []string{"🇯🇵 JP"}, missing: []string{"🇩🇪 DE", "🇳🇱 NL"},
		},
		{
			name:    "a pool of one country shrunk to one, then another exit there",
			docs:    [][]string{{at("🇩🇪 One", "s1"), at("🇩🇪 Two", "s2")}, {at("🇩🇪 One", "s1")}, {at("🇩🇪 Three", "s3")}},
			follows: map[string]string{}, fresh: []string{"🇩🇪 Three"}, missing: []string{"🇩🇪 One", "🇩🇪 Two"}, ambiguous: 3,
		},
		{
			name:    "a pool grown from one keeps the one it had",
			docs:    [][]string{{at("Alpha", "s1")}, {at("Alpha", "s1"), at("Beta", "s2")}},
			follows: map[string]string{"Alpha": "Alpha"}, fresh: []string{"Beta"},
			dials: map[string]string{"Alpha": "s1", "Beta": "s2"},
		},
		{
			name:    "server name and credential of the only exit rotated",
			docs:    [][]string{{at("Alpha 1 GB", "s1")}, {at("Alpha 2 GB", "s2", "id", uuid(2))}},
			follows: map[string]string{"Alpha 1 GB": "Alpha 2 GB"}, dials: map[string]string{"Alpha 2 GB": "s2"},
		},
	}
	for _, c := range cases {
		for _, reversed := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s/reversed=%t", c.name, reversed), func(t *testing.T) {
				var sim *catalogueSim
				var r Reconciliation
				var before map[string]domain.LineageID
				known := map[domain.LineageID]bool{}
				for n, doc := range c.docs {
					if doc = slices.Clone(doc); reversed {
						slices.Reverse(doc)
					}
					if n == 0 {
						sim = newSim(t, doc...)
						before = sim.present()
						continue
					}
					for id := range sim.lineages {
						known[id] = true
					}
					sim.now = sim.now.Add(time.Hour)
					r = sim.refresh(doc...)
				}
				after := sim.present()
				for old, now := range c.follows {
					if after[now] == "" || after[now] != before[old] {
						t.Errorf("%q -> %q: lineage %q, want %q", old, now, after[now], before[old])
					}
				}
				for _, label := range c.fresh {
					if id := after[label]; id == "" || known[id] {
						t.Errorf("%q: lineage %q, want a new one", label, id)
					}
				}
				for _, label := range c.missing {
					if got := sim.presence(before[label]); got != domain.Missing {
						t.Errorf("%q: presence %d, want Missing", label, got)
					}
				}
				if len(after) != len(c.follows)+len(c.fresh) {
					t.Errorf("present = %v, want %d kept and %d new", after, len(c.follows), len(c.fresh))
				}
				var replaced []string
				for _, e := range r.Replaced {
					replaced = append(replaced, e.Label)
				}
				if slices.Sort(replaced); !slices.Equal(replaced, c.replaced) {
					t.Errorf("replaced = %q, want %q", replaced, c.replaced)
				}
				if len(r.Ambiguous) != c.ambiguous {
					t.Errorf("ambiguous = %v, want %d", r.Ambiguous, c.ambiguous)
				}
				for label, sni := range c.dials {
					l := sim.lineages[after[label]]
					if got, _ := picks(l); got != sni || l.Reality != nil || l.Ref.Digest != revisionDigest(l.Identity.Strong, l.Server) {
						t.Errorf("%q dials %s with absences %v, want %s at once", label, got, l.Reality, sni)
					}
				}
				if !reversed {
					t.Logf("RESULT %-68s kept %d/%d new %d missing %d replaced %d ambiguous %d", c.name, len(c.follows), len(before), len(c.fresh), len(c.missing), len(replaced), len(r.Ambiguous))
				}
			})
		}
	}
}

// 3x-ui re-picks its one exit's server name at random on every request, and its remarks count traffic: no
// key but the connection says it is one server.
func TestContinuityOfALoneExitRepickedUnderACounter(t *testing.T) {
	snis := []string{"www.a.com", "www.b.com", "www.c.com"}
	line := func(h int) string {
		return vless(fmt.Sprintf("🇩🇪 alice %d GB", h), "sni", snis[h*7%3], "sid", fmt.Sprintf("%04x", h%4))
	}
	sim := newSim(t, line(0))
	id := sim.present()["🇩🇪 alice 0 GB"]
	ref := sim.lineages[id].Ref
	for h := 1; h <= 72; h++ {
		sim.now = t0.Add(time.Duration(h) * time.Hour)
		r := sim.refresh(line(h))
		if l := sim.lineages[id]; len(sim.lineages) != 1 || l.Presence != domain.Present || l.Ref != ref || len(r.Replaced)+len(r.Ambiguous) != 0 {
			t.Fatalf("hour %d: %d lineages, presence %d, revised %t, replaced %v", h, len(sim.lineages), l.Presence, l.Ref != ref, r.Replaced)
		}
	}
	t.Logf("RESULT %-68s kept 1/1 revisions 0 over 72 refreshes", "lone exit re-picked under a traffic counter")
}

// A lone exit relabelled to another country is another server, and from then on one server, re-picked under
// a counter as before: the lineage the relabel left missing names no sibling of it.
func TestContinuityOfARelabelledLoneExit(t *testing.T) {
	for _, c := range []struct {
		name string
		snis []string // Of each refresh from the relabel on, over and over.
	}{
		{"relabelled, then re-picked", []string{"a", "b", "c", "b", "c"}},
		{"relabelled and re-picked at once", []string{"b", "c"}},
	} {
		t.Run(c.name, func(t *testing.T) {
			sim := newSim(t, vless("🇩🇪 alice 0 GB", "sni", "a"))
			de := sim.present()["🇩🇪 alice 0 GB"]
			var nl domain.LineageID
			for h := range 4 * int(grace/time.Hour) {
				sim.now = t0.Add(time.Duration(h+1) * time.Hour)
				sni := c.snis[h%len(c.snis)]
				r := sim.refresh(vless(fmt.Sprintf("🇳🇱 alice %d GB", h+1), "sni", sni))
				if h == 0 {
					nl = r.Entries[0]
				}
				if r.Entries[0] != nl || nl == de || len(sim.lineages) != 2 || len(r.Replaced)+len(r.Ambiguous) != 0 {
					t.Fatalf("refresh %d under %s: lineage %s, want %s; %d lineages, replaced %v, ambiguous %v", h+1, sni, r.Entries[0], nl, len(sim.lineages), r.Replaced, r.Ambiguous)
				}
			}
			if sim.presence(de) != domain.Tombstone {
				t.Errorf("the relabelled server has presence %d past its grace", sim.presence(de))
			}
			t.Logf("RESULT %-68s kept 1/1 over %d refreshes", c.name, 4*int(grace/time.Hour))
		})
	}
}

// An owner's rule is not the provider's word: writing, changing or dropping one moves no server.
func TestACountryRuleVetoesNoMatch(t *testing.T) {
	read := func(rules ...CountryRule) Document {
		t.Helper()
		countries, err := newCountryResolver(CountryPolicy{LabelRules: rules})
		if err != nil {
			t.Fatal(err)
		}
		doc, err := parse([]byte(vless("🇩🇪 Edge")), Detect, Limits{}, countries, false)
		if err != nil {
			t.Fatal(err)
		}
		return doc
	}
	sim := &catalogueSim{t: t, lineages: map[domain.LineageID]domain.Lineage{}, now: t0}
	for _, c := range []struct {
		country string
		rules   []CountryRule
	}{{"DE", nil}, {"NL", []CountryRule{{"Edge", "nl"}}}, {"FR", []CountryRule{{"Edge", "fr"}}}, {"DE", nil}} {
		sim.apply(read(c.rules...))
		if len(sim.lineages) != 1 {
			t.Fatalf("%s: %d lineages, want the one", c.country, len(sim.lineages))
		}
		for _, l := range sim.lineages {
			if l.Country.Code != c.country {
				t.Fatalf("country %+v, want %s", l.Country, c.country)
			}
		}
	}
}

// chainedNames is chainedReality with the server name of each hop.
func chainedNames(first, second string) string {
	body := chainedReality("aa", "bb")
	body = strings.Replace(body, "www.example.com", first, 1)
	return strings.Replace(body, "www.example.com", second, 1)
}

// The server name of every Reality hop tells servers apart, and no two chains read as one.
func TestRealityScopeCoversEveryHop(t *testing.T) {
	scope := func(first, second string) string {
		return realityScope(docOf(t, chainedNames(first, second)).entries[0].Server)
	}
	base := scope("ab", "c")
	if base == scope("a", "bc") || base == scope("ab", "d") || base == scope("c", "ab") {
		t.Error("two chains of other server names have one scope")
	}
	if base != scope("AB", "C") {
		t.Error("the case of a server name changed its scope")
	}
	if got := realityScope(docOf(t, "trojan://pw@a.example.net:443?sni=a.example.net#T").entries[0].Server); got != "" {
		t.Errorf("a server with no Reality hop has scope %q", got)
	}
}

// A pasted source lists each server name of one host, and each server's text gives that server back.
func TestPastedRealitySiblingsKeepTheirText(t *testing.T) {
	a, b := vless("A", "sni", "a.example.com"), vless("B", "sni", "b.example.com")
	twin := vless("A too", "sni", "A.example.com", "sid", "1234")
	for _, lines := range [][]string{{a, b, twin}, {twin, b, a}} {
		doc, err := ParsePasted(strings.Join(lines, "\n"), Limits{})
		if err != nil || len(doc.entries) != 2 {
			t.Fatalf("%d servers, %v, want 2", len(doc.entries), err)
		}
		for _, e := range doc.entries {
			back := mustParse(t, e.Raw).entries[0]
			if revisionDigest(back.Identity.Strong, back.Server) != revisionDigest(e.Identity.Strong, e.Server) {
				t.Errorf("%s dials another server than its text:\n%s", e.Label, e.Raw)
			}
		}
	}
}

// An add revives the one missing server it is, and an edit into it buries it. A sibling and a server of
// another country stay missing, as do two it may be either of, and one past its grace goes either way.
func TestAnAddOrEditTakesOnlyItsOwnServer(t *testing.T) {
	first := func(at domain.CatalogueRevision, line string) domain.Lineage {
		return Reconcile(nil, docOf(t, line), source, 1, at, t0, grace).Changes[0].Lineage
	}
	missing := func(at domain.CatalogueRevision, line string) domain.Lineage {
		l, _ := first(at, line).Unlisted(t0, grace)
		return l
	}
	own, sibling := vless("🇩🇪 DE", "sni", "s1.example.com"), vless("🇩🇪 DE", "sni", "s2.example.com")
	dutch, unflagged := vless("🇳🇱 NL", "sni", "s1.example.com"), vless("Edge", "sni", "s1.example.com")
	de, nl := missing(1, own), missing(2, dutch)
	edited := first(3, "trojan://pw@t.example.net:443?sni=t.example.net#T")
	for _, c := range []struct {
		name, line string
		missing    []domain.Lineage
		at         time.Time
		twin       bool // The entry is de.
		buried     []domain.LineageID
	}{
		{"its own server", own, []domain.Lineage{de}, t0.Add(grace - time.Second), true, nil},
		{"its own server beside one of another country", own, []domain.Lineage{de, nl}, t0, true, nil},
		{"a sibling", sibling, []domain.Lineage{de}, t0, false, nil},
		{"its server in another country", dutch, []domain.Lineage{de}, t0, false, nil},
		{"either of two", unflagged, []domain.Lineage{de, nl}, t0, false, nil},
		{"its server past grace", own, []domain.Lineage{de}, t0.Add(grace), false, []domain.LineageID{de.ID}},
		{"two past grace, one of another country", own, []domain.Lineage{de, nl}, t0.Add(grace), false, []domain.LineageID{de.ID, nl.ID}},
		{"a sibling past grace", sibling, []domain.Lineage{de}, t0.Add(grace), false, nil},
	} {
		// check says the changes are the present lineage, wanted, and the tombstones, in ID order.
		check := func(t *testing.T, r Reconciliation, present domain.LineageID, buried []domain.LineageID) {
			t.Helper()
			want := map[domain.LineageID]domain.Presence{present: domain.Present}
			for _, id := range buried {
				want[id] = domain.Tombstone
			}
			got := map[domain.LineageID]domain.Presence{}
			for _, change := range r.Changes {
				got[change.Lineage.ID] = change.Lineage.Presence
			}
			sorted := slices.IsSortedFunc(r.Changes, func(a, b Change) int { return strings.Compare(string(a.Lineage.ID), string(b.Lineage.ID)) })
			if !maps.Equal(got, want) || len(r.Changes) != len(want) || !sorted {
				t.Errorf("changes = %v (%d, in ID order %t), want %v", got, len(r.Changes), sorted, want)
			}
		}
		t.Run("add/"+c.name, func(t *testing.T) {
			r := Added(c.missing, domain.Feed{}, docOf(t, c.line), source, 2, 4, c.at)
			if got := r.Entries[0] == de.ID; got != c.twin || r.Entries[0] == nl.ID {
				t.Errorf("the entry is %s, want de %s: %t", r.Entries[0], de.ID, c.twin)
			}
			check(t, r, r.Entries[0], c.buried)
		})
		t.Run("edit/"+c.name, func(t *testing.T) {
			buried := slices.Clone(c.buried)
			if c.twin {
				buried = append(buried, de.ID)
			}
			check(t, Edited(append(slices.Clone(c.missing), edited), domain.Feed{}, edited, docOf(t, c.line), 2, 4, c.at), edited.ID, buried)
		})
	}
}
