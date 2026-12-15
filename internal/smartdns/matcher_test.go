package smartdns

import (
	"errors"
	"fmt"
	"sync"
	"testing"

	"sidegate/internal/domain"
)

func mustCompile(t testing.TB, rules ...Rule) *Matcher {
	t.Helper()
	m, err := Compile(rules)
	if err != nil {
		t.Fatal(err)
	}
	return m
}

func TestMatchRouteOrder(t *testing.T) {
	rules := []Rule{
		{"first", ActionDirect, []string{"full:Direct.Test.", "domain:Parent.TEST."}, false},
		{"ip-only", ActionProxy, nil, false},
		{"middle", ActionBlock, []string{"full:exact.test", "full:child.parent.test", "domain:deeper.parent.test", "domain:com"}, false},
		{"last", ActionProxy, []string{"domain:exact.test", "full:direct.test", "domain:parent.test", "domain:other.test", "domain:com"}, false},
	}
	m := mustCompile(t, rules...)
	rules[0].ID = "changed"
	rules[0].Domains[1] = "domain:changed.test"
	for _, tt := range []struct {
		name string
		want Match
	}{
		{"ChIlD.PaReNt.TeSt.", Match{"first", 0, ActionDirect, false}},
		{"x.deeper.parent.test", Match{"first", 0, ActionDirect, false}},
		{"parent.test", Match{"first", 0, ActionDirect, false}},
		{"DIRECT.TEST.", Match{"first", 0, ActionDirect, false}},
		{"exact.test", Match{"middle", 2, ActionBlock, false}},
		{"WWW.Example.COM.", Match{"middle", 2, ActionBlock, false}},
		{"child.exact.test", Match{"last", 3, ActionProxy, false}},
		{"other.test.", Match{"last", 3, ActionProxy, false}},
		{"nonparent.test", Match{}},
		{"x.direct.test", Match{}},
		{"parent.test.other", Match{}},
		{".", Match{}},
	} {
		got, ok := m.Match(tt.name)
		if got != tt.want || ok != (tt.want.RuleID != "") {
			t.Errorf("%q: got %+v, %v, want %+v", tt.name, got, ok, tt.want)
		}
	}
}

func TestCompileLimits(t *testing.T) {
	rules := make([]Rule, MaxRules)
	rules[MaxRules-1] = Rule{"end", ActionBlock, []string{"full:end.test"}, false}
	m := mustCompile(t, rules...)
	if got, ok := m.Match("end.test"); !ok || got.RuleIndex != 31 {
		t.Fatalf("last rule: %+v, %v", got, ok)
	}
	if _, err := Compile(append(rules, Rule{})); !errors.Is(err, domain.ErrTooManyRules) {
		t.Fatalf("oversize route: %v", err)
	}
	for _, invalid := range []Rule{{Action: 99}, {Domains: []string{"domain:"}}, {Domains: []string{"regexp:test"}}} {
		if _, err := Compile([]Rule{invalid}); err == nil {
			t.Errorf("accepted %+v", invalid)
		}
	}
}

func TestMatcherCacheSharesConcurrentRevisions(t *testing.T) {
	var cache MatcherCache
	rules := []Rule{{"id", ActionBlock, []string{"domain:example.test"}, false}}
	var results [32]*Matcher
	var wg sync.WaitGroup
	for i := range results {
		wg.Go(func() {
			m, err := cache.Compile("route/digest-1", rules)
			if err != nil {
				t.Error(err)
			}
			results[i] = m
		})
	}
	wg.Wait()
	for _, m := range results {
		if m == nil || m != results[0] {
			t.Fatal("did not share route revision")
		}
	}
	m, err := cache.Compile("route/digest-2", nil)
	if err != nil || m == results[0] {
		t.Fatalf("new revision: %p, %v", m, err)
	}
}

func BenchmarkMatcher250K(b *testing.B) {
	domains := make([]string, 250000)
	for i := range domains {
		domains[i] = fmt.Sprintf("domain:d%d.example", i)
	}
	m := mustCompile(b, Rule{"big", ActionProxy, domains, false})
	b.ReportAllocs()
	for b.Loop() {
		if _, ok := m.Match("www.d249999.example."); !ok {
			b.Fatal("missing match")
		}
	}
}
