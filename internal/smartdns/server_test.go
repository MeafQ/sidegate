package smartdns

import (
	"bytes"
	"context"
	"net/netip"
	"os"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	dns "golang.org/x/net/dns/dnsmessage"

	"sidegate/internal/domain"
)

var client4 = netip.MustParseAddr("10.0.10.9")

func synthetic(t *testing.T, s *Server, bridge string, client netip.Addr, name string, typ dns.Type) dns.Message {
	t.Helper()
	m := request(name, typ)
	reply := s.answer(t.Context(), Endpoint{bridge, 0}, client, "udp", pack(t, m))
	got := unpack(t, reply)
	if !got.Response || got.ID != m.ID || got.AuthenticData || !got.RecursionDesired || !got.RecursionAvailable || !got.CheckingDisabled ||
		len(got.Questions) != 1 || got.Questions[0] != m.Questions[0] {
		t.Fatalf("wrong response flags or question: %+v", got)
	}
	if len(got.Additionals) != 1 || got.Additionals[0].Header.Type != dns.TypeOPT || got.Additionals[0].Header.Class != 1232 ||
		!got.Additionals[0].Header.DNSSECAllowed() || len(got.Additionals[0].Body.(*dns.OPTResource).Options) != 0 {
		t.Fatalf("wrong EDNS response: %+v", got.Additionals)
	}
	return got
}

func checkNegative(t *testing.T, m dns.Message, code dns.RCode) {
	t.Helper()
	if m.RCode != code || len(m.Answers) != 0 || len(m.Authorities) != 1 ||
		m.Authorities[0].Header.TTL != 60 || m.Authorities[0].Header.Type != dns.TypeSOA ||
		m.Authorities[0].Body.(*dns.SOAResource).MinTTL != 60 || m.AuthenticData {
		t.Fatalf("want negative answer %v with 60s SOA, got %+v", code, m)
	}
}

func TestSyntheticPolicyAndEvents(t *testing.T) {
	p := testPool(t, 1, PoolOptions{TTL: 30 * time.Second})
	var blocks []BlockEvent
	var probes []ProbeHit
	var drops []string
	s := NewServer(p, ServerOptions{
		OnDrop:  func(slot domain.SlotID, what string) { drops = append(drops, string(slot)+": "+what) },
		OnBlock: func(e BlockEvent) { blocks = append(blocks, e) },
		OnProbe: func(e ProbeHit) { probes = append(probes, e) },
	})
	defer s.Close()
	policy := Policy{Slot: "slot10", RouteID: "home", Matcher: mustCompile(t,
		Rule{"block", ActionBlock, []string{"domain:blocked.test", "domain:arpa", "domain:internal", "domain:net"}, false},
		Rule{"proxy", ActionProxy, []string{"domain:proxy.test", "domain:icloud.com"}, false},
	)}
	s.SetPolicy(Endpoint{"br10", 0}, policy)
	for _, tt := range []struct {
		name string
		typ  dns.Type
		code dns.RCode
	}{
		{"Use-Application-DNS.net", dns.TypeA, dns.RCodeNameError},
		{"Mask.iCloud.com", dns.TypeA, dns.RCodeNameError},
		{"mask.icloud.com", dns.TypeHTTPS, dns.RCodeNameError},
		{"mask-h2.icloud.com", dns.TypeAAAA, dns.RCodeNameError},
		{"_dns.resolver.arpa", dns.TypeSVCB, dns.RCodeSuccess},
		{"proxy.test", dns.TypeAAAA, dns.RCodeSuccess},
		{"proxy.test", dns.TypeHTTPS, dns.RCodeSuccess},
		{"proxy.test", dns.TypeSVCB, dns.RCodeSuccess},
		{"proxy.test", dns.TypeALL, dns.RCodeSuccess},
		{"Sub.Blocked.Test", dns.TypeMX, dns.RCodeNameError},
	} {
		checkNegative(t, synthetic(t, s, "br10", client4, tt.name, tt.typ), tt.code)
	}
	if len(blocks) != 1 || blocks[0].Slot != "slot10" || blocks[0].RouteID != "home" || blocks[0].Bridge != "br10" || blocks[0].RuleID != "block" ||
		blocks[0].ClientIP != client4 || blocks[0].Domain != "sub.blocked.test" || blocks[0].At.IsZero() {
		t.Fatalf("block events: %+v", blocks)
	}
	client6 := netip.MustParseAddr("2001:db8::1")
	a := synthetic(t, s, "br10", client6, "AbC.check.sidegate.internal", dns.TypeA)
	aaaa := synthetic(t, s, "br10", client4, "def.check.sidegate.internal", dns.TypeAAAA)
	if len(a.Answers) != 1 || a.Answers[0].Body.(*dns.AResource).A != [4]byte{127, 0, 0, 1} ||
		len(aaaa.Answers) != 1 || aaaa.Answers[0].Body.(*dns.AAAAResource).AAAA != netip.IPv6Loopback().As16() {
		t.Fatal("wrong probe addresses")
	}
	if len(probes) != 2 || probes[0].Slot != policy.Slot || probes[0].Bridge != "br10" || probes[0].Nonce != "abc" || probes[0].Family != 6 || probes[0].ClientIP != client6 ||
		probes[0].At.IsZero() || probes[1].Nonce != "def" || probes[1].Family != 4 || probes[1].ClientIP != client4 {
		t.Fatalf("probe events: %+v", probes)
	}
	if len(p.byDomain) != 0 {
		t.Fatal("allocated for a non-proxied A")
	}
	m := synthetic(t, s, "br10", client4, "www.Proxy.test", dns.TypeA)
	if m.RCode != dns.RCodeSuccess || len(m.Answers) != 1 || m.Answers[0].Header.TTL != 30 {
		t.Fatalf("proxy answer: %+v", m)
	}
	addr := netip.AddrFrom4(m.Answers[0].Body.(*dns.AResource).A)
	if !InPool(addr) {
		t.Fatal(addr)
	}
	// Inspect the WAL at the instant the answer is ready, before a close or compact.
	data, err := os.ReadFile(p.path)
	if err != nil || len(data) == 0 {
		t.Fatalf("no journal before reply: %v", err)
	}
	checkPin(t, p, addr, "www.proxy.test")
	if p.held[Holder{"br10", client4}] != 1 {
		t.Errorf("the pool counts %v", p.held)
	}
	s.SetPolicy(Endpoint{"br50", 0}, policy)
	next := synthetic(t, s, "br50", client6, "WWW.proxy.test", dns.TypeA)
	if next.Answers[0].Body.(*dns.AResource).A != addr.As4() {
		t.Fatal("did not share allocation")
	}
	full := synthetic(t, s, "br10", client4, "other.proxy.test", dns.TypeA)
	if full.RCode != dns.RCodeServerFailure || len(full.Answers) != 0 {
		t.Fatal("expected SERVFAIL on exhaustion")
	}
	if !slices.Equal(drops, []string{"slot10: lookups of new names"}) {
		t.Errorf("heard of dropped %v", drops)
	}
}

func TestPlainQueryAndJournalError(t *testing.T) {
	p := testPool(t, 8, PoolOptions{})
	s := NewServer(p, ServerOptions{OnDrop: func(_ domain.SlotID, what string) { t.Errorf("dropped %s over no limit", what) }})
	defer s.Close()
	if s.opts.Upstream != "127.0.0.1:53" {
		t.Fatal(s.opts.Upstream)
	}
	s.SetPolicy(Endpoint{"br0", 0}, Policy{Matcher: mustCompile(t, Rule{"proxy", ActionProxy, []string{"domain:proxy.test"}, false})})
	q := request("proxy.test", dns.TypeA)
	q.Additionals = nil
	m := unpack(t, s.answer(t.Context(), Endpoint{"br0", 0}, client4, "tcp", pack(t, q)))
	if len(m.Additionals) != 0 || len(m.Answers) != 1 || m.Answers[0].Header.TTL != 60 {
		t.Fatalf("plain answer: %+v", m)
	}
	if err := p.wal.Close(); err != nil {
		t.Fatal(err)
	}
	got := synthetic(t, s, "br0", client4, "failed.proxy.test", dns.TypeA)
	p.wal = nil
	if got.RCode != dns.RCodeServerFailure || len(got.Answers) != 0 {
		t.Fatal("journal failure yielded a usable answer")
	}
}

func TestProxyQueriesThrottleJournalRenewals(t *testing.T) {
	now := time.Unix(100, 0)
	p := testPool(t, 1, PoolOptions{Now: func() time.Time { return now }})
	s := NewServer(p, ServerOptions{})
	defer s.Close()
	s.SetPolicy(Endpoint{"br0", 0}, Policy{Matcher: mustCompile(t, Rule{"proxy", ActionProxy, []string{"domain:proxy.test"}, false})})
	query := func() {
		t.Helper()
		m := synthetic(t, s, "br0", client4, "proxy.test", dns.TypeA)
		if len(m.Answers) != 1 || m.Answers[0].Body.(*dns.AResource).A != poolAddr(0).As4() {
			t.Fatalf("lost durable mapping: %+v", m)
		}
	}
	checkRecords := func(want int) {
		t.Helper()
		data, err := os.ReadFile(p.path)
		if err != nil || bytes.Count(data, []byte{'\n'}) != want {
			t.Fatalf("want %d WAL records, got %q, %v", want, data, err)
		}
	}
	query()
	for range 100 {
		now = now.Add(DefaultTTL / 200)
		query()
	}
	checkRecords(1)
	now = now.Add(time.Nanosecond)
	query()
	checkRecords(2)

	now = now.Add(DefaultTTL)
	if err := p.wal.Close(); err != nil {
		t.Fatal(err)
	}
	query()
	p.wal = nil
	checkRecords(2)
}

func TestAtomicListenerPolicies(t *testing.T) {
	var hits atomic.Int32
	s := NewServer(nil, ServerOptions{OnBlock: func(e BlockEvent) {
		if string(e.RuleID) != string(e.Slot) {
			t.Errorf("torn policy: %+v", e)
		}
		hits.Add(1)
	}})
	defer s.Close()
	policy := func(id string) Policy {
		return Policy{Slot: domain.SlotID(id), Matcher: mustCompile(t, Rule{domain.RuleID(id), ActionBlock, []string{"domain:blocked.test"}, false})}
	}
	a, b := policy("a"), policy("b")
	s.SetPolicy(Endpoint{"br0", 0}, a)
	s.SetPolicy(Endpoint{"br0", 53111}, b)
	wire := pack(t, request("blocked.test", dns.TypeAAAA))
	var wg sync.WaitGroup
	wg.Go(func() {
		for range 500 {
			s.SetPolicy(Endpoint{"br0", 0}, b)
			s.SetPolicy(Endpoint{"br0", 0}, a)
		}
	})
	for range 8 {
		wg.Go(func() {
			for range 100 {
				s.answer(context.Background(), Endpoint{"br0", 0}, client4, "udp", wire)
				if got := s.Policy(Endpoint{"br0", 53111}); got.Slot != b.Slot || got.Matcher != b.Matcher || got.LocalDomain != b.LocalDomain || got.PassThrough != nil {
					t.Error("other listener changed")
				}
			}
		})
	}
	wg.Wait()
	s.ClearPolicy(Endpoint{"br0", 0})
	if s.Policy(Endpoint{"br0", 53111}).Slot != b.Slot {
		t.Fatal("cleared a sibling")
	}
	if hits.Load() != 800 {
		t.Fatalf("%d block events", hits.Load())
	}
}

func TestMirroredDirectAnswers(t *testing.T) {
	question := request("mirror.example", dns.TypeA)
	matcher := mustCompile(t, Rule{ID: "native", Action: ActionDirect, Domains: []string{"full:mirror.example"}, Mirror: true})
	pool := testPool(t, 1, PoolOptions{TTL: 30 * time.Second})
	for _, tc := range []struct {
		name      string
		addresses []string
		native    bool
	}{
		{"private", []string{"10.0.10.50", "192.168.0.1"}, true},
		{"nxdomain", nil, true},
		{"truncated", nil, true},
		{"truncated wrong question", nil, false},
		{"intercepted", []string{"11.0.0.10"}, false},
		{"mixed", []string{"10.0.10.50", "11.0.0.10"}, false},
		{"empty", nil, false},
		{"no predicate", []string{"10.0.10.50"}, false},
		{"error", []string{"10.0.10.50"}, false},
		{"wrong id", []string{"10.0.10.50"}, false},
		{"timeout", nil, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m := question
			m.Response = true
			for _, ip := range tc.addresses {
				m.Answers = append(m.Answers, dns.Resource{
					Header: dns.ResourceHeader{Name: question.Questions[0].Name, Class: dns.ClassINET, TTL: 1800},
					Body:   &dns.AResource{A: netip.MustParseAddr(ip).As4()},
				})
			}
			switch tc.name {
			case "truncated", "truncated wrong question":
				m.Truncated = true
				if tc.name == "truncated wrong question" {
					m.Questions = request("other.example", dns.TypeA).Questions
				}
			case "nxdomain":
				m.RCode = dns.RCodeNameError
			case "error":
				m.RCode = dns.RCodeServerFailure
			case "wrong id":
				m.ID++
			}
			wire := pack(t, m)
			if tc.name == "timeout" {
				wire = nil
			}
			addr, seen := upstream(t, "udp", wire)
			s := NewServer(pool, ServerOptions{Upstream: addr, Timeout: 200 * time.Millisecond})
			defer s.Close()
			policy := Policy{Matcher: matcher, PassThrough: netip.Addr.IsPrivate}
			if tc.name == "no predicate" {
				policy.PassThrough = nil
			}
			s.SetPolicy(Endpoint{"br0", 0}, policy)
			query := pack(t, question)
			got := unpack(t, s.answer(t.Context(), Endpoint{"br0", 0}, client4, "udp", query))
			select {
			case sent := <-seen:
				if !bytes.Equal(sent, query) {
					t.Fatal("upstream received a modified query")
				}
			default:
				t.Fatal("mirror skipped upstream")
			}
			if tc.name == "nxdomain" || tc.name == "truncated" {
				if got.Truncated != m.Truncated || got.RCode != m.RCode || got.ID != m.ID || got.Questions[0] != question.Questions[0] || len(got.Answers) != 0 || len(pool.byDomain) != 0 {
					t.Fatalf("expected upstream response without FakeIP: %+v", got)
				}
				return
			}
			if got.RCode != dns.RCodeSuccess || len(got.Answers) == 0 {
				t.Fatalf("unexpected answer %+v", got)
			}
			if tc.native {
				if len(got.Answers) != len(tc.addresses) || len(pool.byDomain) != 0 {
					t.Fatal("lost native addresses or allocated a FakeIP")
				}
				for i, a := range got.Answers {
					if a.Header.TTL != directTTL || a.Body.(*dns.AResource).A != netip.MustParseAddr(tc.addresses[i]).As4() {
						t.Errorf("address %d: %+v", i, a)
					}
				}
			} else if len(got.Answers) != 1 || got.Answers[0].Header.TTL != 30 || !InPool(netip.AddrFrom4(got.Answers[0].Body.(*dns.AResource).A)) {
				t.Fatalf("expected a FakeIP: %+v", got)
			}
		})
	}
}
