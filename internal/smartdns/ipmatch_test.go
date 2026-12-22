package smartdns

import (
	"errors"
	"fmt"
	"net/netip"
	"slices"
	"sync"
	"testing"

	"sidegate/internal/domain"
)

func mustCompileIP(t testing.TB, rules []IPRule, exclude ...netip.Prefix) *IPMatcher {
	t.Helper()
	m, err := CompileIP(rules, ActionDirect, exclude)
	if err != nil {
		t.Fatal(err)
	}
	return m
}

// An empty expected match means Direct, whether explicit or by default.
func checkIP(t *testing.T, m *IPMatcher, ip netip.Addr, want IPMatch) {
	t.Helper()
	got, ok := m.Match(ip)
	if got != want || ok != (want.Action != ActionDirect) {
		t.Fatalf("Match(%s) = %+v, %v, want %+v", ip, got, ok, want)
	}
	covered := slices.ContainsFunc(m.CandidateCIDRs(), func(p netip.Prefix) bool { return p.Contains(ip.Unmap()) })
	if covered != ok {
		t.Fatalf("%s: candidate = %v, matched = %v", ip, covered, ok)
	}
}

func TestIPMatchRouteOrder(t *testing.T) {
	const host = "1.1.1.1/32"
	const subnet = "1.1.1.0/24"
	m := mustCompileIP(t, []IPRule{
		{"direct", ActionDirect, []string{"1.0.0.0/8"}},
		{"proxy", ActionProxy, []string{host}},
	})
	checkIP(t, m, netip.MustParseAddr("1.1.1.1"), IPMatch{})
	if !m.Empty() || len(m.CandidateCIDRs()) != 0 {
		t.Fatal("shadowed Proxy produced candidates")
	}

	for _, c := range []struct {
		name          string
		first, second Action
	}{
		{"Direct before Proxy", ActionDirect, ActionProxy},
		{"Block before Proxy", ActionBlock, ActionProxy},
		{"Proxy before Proxy", ActionProxy, ActionProxy},
		{"Proxy before Block", ActionProxy, ActionBlock},
		{"Proxy before Direct", ActionProxy, ActionDirect},
	} {
		t.Run(c.name, func(t *testing.T) {
			rules := []IPRule{
				{"first", c.first, []string{host}},
				{"second", c.second, []string{subnet}},
			}
			m := mustCompileIP(t, rules)
			for i := range 256 {
				r := 1
				if i == 1 {
					r = 0
				}
				var want IPMatch
				if rules[r].Action != ActionDirect {
					want = IPMatch{r, rules[r].ID, rules[r].Action}
				}
				checkIP(t, m, netip.AddrFrom4([4]byte{1, 1, 1, byte(i)}), want)
			}
			if c.first != ActionDirect && c.second != ActionDirect {
				if got := m.CandidateCIDRs(); !slices.Equal(got, []netip.Prefix{netip.MustParsePrefix(subnet)}) {
					t.Fatalf("expected one candidate across winners, got %v", got)
				}
			}
		})
	}
}

func TestIPMatchExclusions(t *testing.T) {
	gateway := netip.MustParsePrefix("203.0.113.1/32")
	lan := netip.MustParsePrefix("203.0.113.67/26")
	m := mustCompileIP(t, []IPRule{
		{"block", ActionBlock, []string{"203.0.113.0/24"}},
		{"proxy", ActionProxy, []string{"0.0.0.0/0"}},
	}, lan, gateway, gateway, netip.MustParsePrefix("10.1.0.0/16"))
	for _, ip := range []string{
		"0.0.0.0", "0.255.255.255", "10.0.0.1", "10.255.255.255", "100.64.0.0", "100.127.255.255",
		"127.0.0.1", "169.254.0.1", "172.16.0.0", "172.31.255.255", "192.168.1.1", "198.18.1.1",
		"198.19.255.255", "203.0.113.1", "203.0.113.64", "203.0.113.127", "224.0.0.0", "239.255.255.255",
		"240.0.0.0", "255.255.255.255",
	} {
		checkIP(t, m, netip.MustParseAddr(ip), IPMatch{})
	}
	for _, ip := range []string{"203.0.113.0", "203.0.113.2", "203.0.113.63", "203.0.113.128", "203.0.113.255"} {
		checkIP(t, m, netip.MustParseAddr(ip), IPMatch{0, "block", ActionBlock})
	}
	for _, ip := range []string{
		"1.0.0.0", "9.255.255.255", "11.0.0.0", "100.63.255.255", "100.128.0.0", "128.0.0.0",
		"169.255.0.0", "172.32.0.0", "192.169.0.0", "198.17.255.255", "198.20.0.0", "223.255.255.255",
	} {
		checkIP(t, m, netip.MustParseAddr(ip), IPMatch{1, "proxy", ActionProxy})
	}
}

func TestIPMatchAddresses(t *testing.T) {
	ip := netip.MustParseAddr("149.154.160.1")
	for _, m := range []*IPMatcher{nil, {}, mustCompileIP(t, nil)} {
		if !m.Empty() || len(m.CandidateCIDRs()) != 0 || m.CandidateDigest() != "e3b0c44298fc" {
			t.Fatal("expected the empty candidate set")
		}
		checkIP(t, m, ip, IPMatch{})
	}
	rules := []IPRule{{"domain-only", ActionProxy, nil}, {"id", ActionBlock, []string{"149.154.160.0/20"}}}
	m := mustCompileIP(t, rules)
	rules[1].ID = "changed"
	rules[1].CIDRs[0] = "1.1.1.1/32"
	checkIP(t, m, ip, IPMatch{1, "id", ActionBlock})
	checkIP(t, m, netip.MustParseAddr("::ffff:149.154.160.1"), IPMatch{1, "id", ActionBlock})
	checkIP(t, m, netip.MustParseAddr("2001:db8::1"), IPMatch{})
	checkIP(t, m, netip.Addr{}, IPMatch{})
	if allocs := testing.AllocsPerRun(1000, func() { m.Match(ip) }); allocs != 0 {
		t.Errorf("Match allocated %g times", allocs)
	}
}

func TestCompileIPValidation(t *testing.T) {
	rules := make([]IPRule, MaxRules)
	rules[MaxRules-1] = IPRule{"last", ActionProxy, []string{"1.2.3.4/32"}}
	m := mustCompileIP(t, rules)
	checkIP(t, m, netip.MustParseAddr("1.2.3.4"), IPMatch{MaxRules - 1, "last", ActionProxy})
	if _, err := CompileIP(append(rules, IPRule{}), ActionDirect, nil); !errors.Is(err, domain.ErrTooManyRules) {
		t.Fatalf("oversize route: %v", err)
	}
	if _, err := CompileIP([]IPRule{{Action: 99}}, ActionDirect, nil); err == nil {
		t.Fatal("accepted invalid action")
	}
	for _, cidr := range []string{"", "1.2.3.4", "1.2.3.4/33", "300.0.0.0/8", "domain:example.org", "::/0", "::ffff:1.2.3.4/128"} {
		if _, err := CompileIP([]IPRule{{"bad", ActionDirect, []string{cidr}}}, ActionDirect, nil); err == nil {
			t.Errorf("accepted %q", cidr)
		}
	}
	for _, p := range []netip.Prefix{{}, netip.MustParsePrefix("::1/128")} {
		if _, err := CompileIP(nil, ActionDirect, []netip.Prefix{p}); err == nil {
			t.Errorf("accepted exclusion %v", p)
		}
	}
}

func TestCoverPrefixes(t *testing.T) {
	const last = ^uint32(0)
	for _, c := range []struct {
		lo, hi uint32
		want   []string
	}{
		{0, last, []string{"0.0.0.0/0"}},
		{0, 0, []string{"0.0.0.0/32"}},
		{last, last, []string{"255.255.255.255/32"}},
		{0, 6, []string{"0.0.0.0/30", "0.0.0.4/31", "0.0.0.6/32"}},
		{last - 6, last, []string{"255.255.255.249/32", "255.255.255.250/31", "255.255.255.252/30"}},
		{3, 13, []string{"0.0.0.3/32", "0.0.0.4/30", "0.0.0.8/30", "0.0.0.12/31"}},
	} {
		var got []string
		for p := range coverPrefixes([]ipSpan{{ipInterval{c.lo, c.hi}, 0}}) {
			got = append(got, p.String())
		}
		if !slices.Equal(got, c.want) {
			t.Errorf("[%d,%d]: got %v, want %v", c.lo, c.hi, got, c.want)
		}
	}
}

func TestCandidateDigest(t *testing.T) {
	a := mustCompileIP(t, []IPRule{
		{"first", ActionBlock, []string{"1.2.3.128/25", "1.2.3.192/26", "1.2.3.128/25"}},
		{"second", ActionProxy, []string{"1.2.3.64/26", "1.2.3.0/26"}},
	})
	b := mustCompileIP(t, []IPRule{{"all", ActionProxy, []string{"1.2.3.0/24"}}})
	c := mustCompileIP(t, []IPRule{{"all", ActionProxy, []string{"1.2.3.0/24"}}}, netip.MustParsePrefix("1.2.3.1/32"))
	if len(a.spans) != 2 || !slices.Equal(a.CandidateCIDRs(), b.CandidateCIDRs()) {
		t.Fatalf("unexpected spans or cover: %v, %v", a.spans, a.CandidateCIDRs())
	}
	digest := a.CandidateDigest()
	if digest != "7179d5c23a29" || digest != b.CandidateDigest() || digest == c.CandidateDigest() {
		t.Fatalf("digests: %q, %q, %q", digest, b.CandidateDigest(), c.CandidateDigest())
	}
}

func TestIPSetLimitAfterSplitting(t *testing.T) {
	// Removing one host from each /24 leaves eight prefixes per /24.
	holes := make([]string, 1<<16)
	for i := range holes {
		holes[i] = fmt.Sprintf("11.%d.%d.0/32", i>>8, i&255)
	}
	rules := []IPRule{
		{"direct", ActionDirect, holes},
		{"proxy", ActionProxy, []string{"11.0.0.0/8"}},
	}
	if n := len(mustCompileIP(t, rules).CandidateCIDRs()); n != MaxCompiledIPSetEntries {
		t.Fatalf("got %d candidates, want %d", n, MaxCompiledIPSetEntries)
	}
	rules[1].CIDRs = append(rules[1].CIDRs, "12.0.0.0/32")
	if m, err := CompileIP(rules, ActionDirect, nil); m != nil || !errors.Is(err, ErrIPSetTooLarge) {
		t.Fatalf("over budget: matcher %p, err %v", m, err)
	}
}

func TestIPMatcherCache(t *testing.T) {
	var cache IPMatcherCache
	rules := []IPRule{{"id", ActionBlock, []string{"203.0.113.0/24"}}}
	gateway := netip.MustParsePrefix("203.0.113.1/32")
	var results [32]*IPMatcher
	var wg sync.WaitGroup
	for i := range results {
		wg.Go(func() {
			exclude := []netip.Prefix{gateway}
			if i%2 == 0 {
				exclude = append(exclude, netip.MustParsePrefix("10.1.0.0/16"), gateway)
			}
			m, err := cache.Compile("revision", rules, ActionDirect, exclude)
			if err != nil {
				t.Error(err)
				return
			}
			results[i] = m
			if _, ok := m.Match(gateway.Addr()); ok {
				t.Error("matched excluded gateway")
			}
		})
	}
	wg.Wait()
	for _, m := range results {
		if m != results[0] || len(m.CandidateCIDRs()) == 0 || &m.CandidateCIDRs()[0] != &results[0].CandidateCIDRs()[0] {
			t.Fatal("did not share matcher and candidates")
		}
	}
	m, err := cache.Compile("revision", rules, ActionDirect, nil)
	if err != nil || m == results[0] {
		t.Fatalf("changed exclusions: %p, %v", m, err)
	}
	checkIP(t, m, gateway.Addr(), IPMatch{0, "id", ActionBlock})
	other, err := cache.Compile("new revision", nil, ActionDirect, nil)
	if err != nil || other == m || !other.Empty() {
		t.Fatalf("new revision: %p, %v", other, err)
	}
}

// checkIPSpace scans the original rules in order for every address of a public
// test network. The oracle uses only netip containment and the caller's exclusions.
func checkIPSpace(t *testing.T, space netip.Prefix, rules []IPRule, exclude []netip.Prefix) {
	t.Helper()
	m := mustCompileIP(t, rules, exclude...)
	if len(m.DirectCIDRs()) != 0 || m.DirectDigest() != "" {
		t.Fatalf("under a Direct default Direct rules cover %v", m.DirectCIDRs())
	}
	// Under any other default what Direct rules win is named too, and whatever is left is the default's.
	held, err := CompileIP(rules, ActionBlock, exclude)
	if err != nil {
		t.Fatal(err)
	}
	for _, cover := range [][]netip.Prefix{m.CandidateCIDRs(), held.DirectCIDRs()} {
		for i, p := range cover {
			if p != p.Masked() || p.Bits() < space.Bits() || !space.Contains(p.Addr()) {
				t.Fatalf("invalid candidate %v for %v", p, space)
			}
			if i > 0 {
				prev := cover[i-1]
				if !prev.Addr().Less(p.Addr()) || prev.Overlaps(p) {
					t.Fatalf("unordered or overlapping candidates: %v, %v", prev, p)
				}
				if prev.Bits() == p.Bits() && netip.PrefixFrom(p.Addr(), p.Bits()-1).Contains(prev.Addr()) {
					t.Fatalf("mergeable candidates: %v, %v", prev, p)
				}
			}
		}
	}
	parsed := make([][]netip.Prefix, len(rules))
	for i, r := range rules {
		for _, cidr := range r.CIDRs {
			parsed[i] = append(parsed[i], netip.MustParsePrefix(cidr))
		}
	}
	for ip := space.Addr(); space.Contains(ip); ip = ip.Next() {
		contains := func(p netip.Prefix) bool { return p.Contains(ip) }
		var want, wantHeld IPMatch
		var direct bool
		if !slices.ContainsFunc(exclude, contains) {
			wantHeld = IPMatch{len(rules), "", ActionBlock}
			for i, prefixes := range parsed {
				if slices.ContainsFunc(prefixes, contains) {
					if direct = rules[i].Action == ActionDirect; !direct {
						want = IPMatch{i, rules[i].ID, rules[i].Action}
					}
					wantHeld = want
					break
				}
			}
		}
		checkIP(t, m, ip, want)
		checkIP(t, held, ip, wantHeld)
		if got := slices.ContainsFunc(held.DirectCIDRs(), contains); got != direct {
			t.Fatalf("%s: covered as Direct = %v, want %v", ip, got, direct)
		}
	}
}

func TestCompileIPExhaustive(t *testing.T) {
	space := netip.MustParsePrefix("203.0.112.0/20")
	rules := []IPRule{
		{"direct", ActionDirect, []string{"203.0.121.1/32", "203.0.112.0/29", "203.0.118.0/24", "203.0.118.64/26"}},
		{"block", ActionBlock, []string{"203.0.115.0/24", "203.0.119.0/24", "203.0.121.64/26", "203.0.112.6/31"}},
		{"proxy", ActionProxy, []string{"203.0.116.0/22", "203.0.112.0/22", "203.0.121.0/24", "203.0.112.0/22"}},
		{"direct2", ActionDirect, []string{"203.0.120.0/22", "203.0.124.8/29"}},
		{"proxy2", ActionProxy, []string{"203.0.124.0/24", "203.0.126.0/23"}},
		{"block2", ActionBlock, []string{"203.0.112.0/20"}},
	}
	checkIPSpace(t, space, rules, []netip.Prefix{
		netip.MustParsePrefix("203.0.126.32/27"),
		netip.MustParsePrefix("203.0.115.9/32"),
		netip.MustParsePrefix("203.0.127.255/32"),
	})
}

func FuzzCompileIP(f *testing.F) {
	f.Add([]byte{0, 1, 8, 1, 0, 0})
	f.Add([]byte{8, 128, 7, 2, 129, 8, 1, 128, 1, 4, 0, 0})
	f.Add([]byte{2, 64, 2, 1, 66, 8, 0, 1, 8, 1, 128, 1, 7, 0, 0})
	space := netip.MustParsePrefix("203.0.113.0/24")
	f.Fuzz(func(t *testing.T, data []byte) {
		rules := make([]IPRule, 8)
		for i := range rules {
			rules[i] = IPRule{ID: domain.RuleID(fmt.Sprint(i)), Action: Action(i % 3)}
		}
		var exclude []netip.Prefix
		// Each triple selects a rule (or exclusion), address and prefix length.
		// Leave host bits set to exercise masking as well as canonical prefixes.
		for i := 0; i+2 < len(data) && i < 3*64; i += 3 {
			r := int(data[i]) % (len(rules) + 1)
			addr := netip.AddrFrom4([4]byte{203, 0, 113, data[i+1]})
			p := netip.PrefixFrom(addr, 24+int(data[i+2]%9))
			if r == len(rules) {
				exclude = append(exclude, p)
			} else {
				rules[r].CIDRs = append(rules[r].CIDRs, p.String())
			}
		}
		checkIPSpace(t, space, rules, exclude)
	})
}

func BenchmarkIPMatcher250k(b *testing.B) {
	// Scatter every other address in a public /8 so no entries coalesce.
	cidrs := make([]string, 250_000)
	queries := make([]netip.Addr, len(cidrs))
	for i := range cidrs {
		v := (i * 7919 % len(cidrs)) * 2
		addr := netip.AddrFrom4([4]byte{11, byte(v >> 16), byte(v >> 8), byte(v)})
		cidrs[i] = netip.PrefixFrom(addr, 32).String()
		if i%2 == 1 {
			addr = addr.Next()
		}
		queries[i] = addr
	}
	rules := []IPRule{{"big", ActionProxy, cidrs}}
	b.Run("Compile", func(b *testing.B) {
		b.ReportAllocs()
		for b.Loop() {
			m := mustCompileIP(b, rules)
			if len(m.CandidateCIDRs()) != len(cidrs) {
				b.Fatal("wrong candidate count")
			}
		}
	})
	b.Run("Match", func(b *testing.B) {
		m := mustCompileIP(b, rules)
		b.ReportAllocs()
		i := 0
		for b.Loop() {
			if _, ok := m.Match(queries[i]); ok != (i%2 == 0) {
				b.Fatalf("wrong result for %s", queries[i])
			}
			i = (i + 1) % len(queries)
		}
	})
}

func TestIPDefaultAndFinalClaim(t *testing.T) {
	var cache IPMatcherCache
	rules := make([]IPRule, MaxRules)
	rules[0] = IPRule{"first", ActionBlock, []string{"11.0.0.1/32"}}
	rules[MaxRules-1] = IPRule{"last", ActionDirect, []string{"11.0.0.0/24"}}
	var before *IPMatcher
	for _, def := range []Action{ActionProxy, ActionBlock} {
		m, err := cache.Compile("same rules", rules, def, nil)
		if err != nil {
			t.Fatal(err)
		}
		checkIP(t, m, netip.MustParseAddr("11.0.0.1"), IPMatch{0, "first", ActionBlock})
		checkIP(t, m, netip.MustParseAddr("11.0.0.2"), IPMatch{})
		checkIP(t, m, netip.MustParseAddr("11.0.1.0"), IPMatch{MaxRules, "", def})
		checkIP(t, m, netip.MustParseAddr("10.0.0.1"), IPMatch{})
		if before != nil && (before == m || before.CandidateDigest() != m.CandidateDigest()) {
			t.Fatal("action change must replace the matcher while sharing the candidate set")
		}
		before = m
		plain, err := CompileIP(nil, def, nil)
		if err != nil || len(plain.CandidateCIDRs()) != 59 || slices.ContainsFunc(plain.CandidateCIDRs(), func(p netip.Prefix) bool { return p.Bits() == 0 }) {
			t.Fatalf("plain %v: %v %v", def, plain.CandidateCIDRs(), err)
		}
		checkIP(t, plain, netip.MustParseAddr("8.8.8.8"), IPMatch{0, "", def})
	}
	if _, err := CompileIP(nil, 99, nil); err == nil {
		t.Fatal("accepted invalid default")
	}
}
