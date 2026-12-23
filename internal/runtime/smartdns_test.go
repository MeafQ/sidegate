package runtime

import (
	"errors"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"

	"sidegate/internal/domain"
	"sidegate/internal/ingress"
	"sidegate/internal/netdiag"
	"sidegate/internal/rulelist"
	"sidegate/internal/smartdns"
)

func smartTarget(t *testing.T, allow string) SlotTarget {
	t.Helper()
	a, err := domain.AllocateSmartDNS(nil, domain.Ingress{Kind: domain.IngressSmartDNS, Interfaces: "br20", Allow: allow}, domain.FirstListenerOrdinal)
	if err != nil {
		t.Fatal(err)
	}
	rules := []RuleTarget{ruleOn("proxy", "ab", domain.Serving(testRef("srv"))), ruleOn("native", "cd", domain.Direct()), ruleOn("block", "ef", domain.Blocked())}
	for i := range rules {
		rules[i].IPs = nil
	}
	return SlotTarget{Slot: domain.Slot{ID: "dns", Allocation: a}, Bridges: []BridgeBinding{testBinding("br20", "192.168.20.1/24")}, Selection: domain.Direct(), Rules: rules}
}

func TestSmartDNSPlan(t *testing.T) {
	target := smartTarget(t, "")
	target.Rules = append(target.Rules, RuleTarget{ID: "cidr", ListDigest: digestOf("11"), IPs: []string{"1.1.1.1/32"}, Selection: domain.Serving(testRef("srv"))})
	servers := lanServers(t)
	plan, err := NewPlan(1, []SlotTarget{target}, servers, nil)
	if err != nil {
		t.Fatal(err)
	}
	cp := plan.core(time.Now(), nil, nil)
	s := cp.Slots[0]
	if !s.SmartDNS || !s.Listener || s.Port != 0 || s.Mark != 0 || s.DefaultUser || !cp.needsDirect() || len(s.Rules) != 3 || s.Rules[1].ID != "native" || s.Rules[2].ID != "cidr" || s.Rules[0].ID != "proxy" || len(s.Rules[0].Domains)+len(s.Rules[0].IPs) != 0 {
		t.Fatalf("unexpected core plan: %+v", s)
	}
	if len(plan.Slots()[0].Rules) != 4 || len(plan.closing(time.Now(), nil)) != 0 {
		t.Fatal("lost matcher rules or closed a core-independent gate")
	}
	for name, edit := range map[string]func(*SlotTarget){
		"ordinal":     func(t *SlotTarget) { t.Slot.Allocation.Ordinal = 9 },
		"dns port":    func(t *SlotTarget) { t.Slot.Allocation.DNSPort++ },
		"tproxy port": func(t *SlotTarget) { t.Slot.Allocation.TPROXYPort++ },
		"peer port":   func(t *SlotTarget) { t.Slot.Allocation.PeerListenPort = 53000 },
		"tunnel":      func(t *SlotTarget) { t.Slot.Allocation.Tunnel = netip.MustParsePrefix("1.1.1.1/32") },
		"keys":        func(t *SlotTarget) { t.Slot.Allocation.Keys.HostPublic = "key" },
		"secret":      func(t *SlotTarget) { t.Keys.Client = domain.NewSecret("key") },
		"password":    func(t *SlotTarget) { t.Password = domain.NewSecret("pass") },
		"too many":    func(t *SlotTarget) { t.Rules = make([]RuleTarget, smartdns.MaxRules+1) },
	} {
		bad := target
		edit(&bad)
		if _, err := NewPlan(1, []SlotTarget{bad}, servers, nil); err == nil {
			t.Errorf("accepted bad %s", name)
		}
	}
	for _, port := range []uint16{target.Slot.Allocation.DNSPort, target.Slot.Allocation.TPROXYPort, domain.SmartDNSRejectUDPPort} {
		lan := lanTarget(lanSlot("proxy", 11, port, ""), domain.Direct())
		lan.Slot.Allocation.Ingress.Interfaces = "br20"
		lan.Bridges = nil
		for _, slots := range [][]SlotTarget{{target, lan}, {lan, target}} {
			if _, err := NewPlan(1, slots, servers, nil); err == nil {
				t.Errorf("accepted port clash on %d", port)
			}
		}
	}
	second := target
	second.Slot.ID = "dns2"
	second.Slot.Allocation.Ordinal++
	second.Slot.Allocation.DNSPort++
	second.Slot.Allocation.TPROXYPort++
	if _, err := NewPlan(1, []SlotTarget{target, second}, servers, nil); !errors.Is(err, domain.ErrBridgeBusy) {
		t.Fatalf("duplicate bridge: %v", err)
	}
}

func TestSmartDNSPlumbing(t *testing.T) {
	k := &kernel{}
	for _, allow := range []string{"", "192.168.20.2/32,192.168.20.128/25"} {
		a := smartTarget(t, allow).Slot.Allocation
		for _, ipv6 := range []bool{true, false} {
			for _, open := range []bool{true, false} {
				want := kernelWant{slots: []plumbing{{Slot: "dns", bridge: testBinding("br20", "192.168.20.1/24"), domains: true, Allocation: a, Open: open}}, core: true, ipv6NAT: ipv6}
				spec := k.render(want)
				if len(spec.links) != 0 || len(spec.chains[mangleOutput]) != 0 ||
					!slices.Equal(spec.rules, []string{smartDNSGuardRule(), smartDNSMarkRule("br20")}) || !slices.Equal(spec.routes, []string{localRoute}) || strings.Contains(strings.Join(spec.chains[filterOutput], " "), "53210") {
					t.Fatal("Smart DNS appeared as a VPN or core listener")
				}
				if !ready(spec, observed(spec), "dns") {
					t.Fatal("own rules not ready")
				}
				for _, ref := range []chainRef{natPrerouting6, filterInput6} {
					if (len(spec.chains[ref]) == 2) != (allow == "" && ipv6 && open) {
						t.Errorf("IPv6 %v on allow=%q ipv6=%v open=%v: %v", ref, allow, ipv6, open, spec.chains[ref])
					}
				}
				for _, ref := range []chainRef{rawPrerouting, natPrerouting, manglePrerouting} {
					if got := spec.chains[ref][0]; got != "-A sidegate-prerouting -d 198.18.0.0/24 -i br20 -j RETURN" {
						t.Fatal(got)
					}
				}
				for _, source := range strings.Split(allow, ",") {
					src := ""
					if source != "" {
						src = " -s " + source
					}
					pre := "-A sidegate-prerouting" + src + " -d 198.18.0.0/15 -i br20"
					in := "-A sidegate-input" + src + " -i br20"
					for ref, expected := range map[chainRef][]string{
						rawPrerouting: {pre + " -p udp -m udp ! --dport 443 -j CT --notrack"},
						rawOutput:     {"-A sidegate-output -p udp " + markMatch(flowMark(a)) + " -j CT --notrack"},
						filterOutput:  {"-A sidegate-output -o br20 -p udp " + markMatch(flowMark(a)) + " -j ACCEPT"},
						manglePrerouting: {
							pre + " -p tcp -j TPROXY --on-port 53210 --on-ip 0.0.0.0 --tproxy-mark 0x1fc/0xffffffff",
							pre + " -p udp -m udp ! --dport 443 -j TPROXY --on-port 53210 --on-ip 0.0.0.0 --tproxy-mark 0x1fc/0xffffffff",
						},
						natPrerouting: {pre + " -p tcp -j ACCEPT", pre + " -p udp -m udp --dport 443 -j REDIRECT --to-ports 53299"},
						filterInput: {
							in + " -p tcp -m iprange --dst-range 198.18.1.0-198.19.255.254 -m mark --mark 0x1fc -j ACCEPT",
							in + " -p udp -m udp ! --dport 443 -m iprange --dst-range 198.18.1.0-198.19.255.254 -m mark --mark 0x1fc -j ACCEPT",
							in + " -p udp -m udp --dport 53299 -m conntrack --ctorigdstport 443 --ctdir ORIGINAL -j REJECT --reject-with icmp-port-unreachable",
						},
					} {
						for _, line := range expected {
							if !slices.Contains(spec.chains[ref], line) {
								t.Errorf("missing %s", line)
							}
						}
					}
					for _, proto := range []string{"udp", "tcp"} {
						match := " -p " + proto + " -m " + proto + " --dport "
						if slices.Contains(spec.chains[natPrerouting], "-A sidegate-prerouting"+src+" -d 192.168.20.1/32 -i br20"+match+"53 -j REDIRECT --to-ports 53110") != open ||
							slices.Contains(spec.chains[filterInput], in+match+"53110 -m conntrack --ctorigdst 192.168.20.1 --ctorigdstport 53 --ctdir ORIGINAL -j ACCEPT") != open {
							t.Fatal("DNS gate disagrees with rules")
						}
					}
				}
				for ref, rules := range spec.slotLines["dns"] {
					for _, line := range rules {
						_, recognized := readDNSTarget(ref, line)
						if recognized != strings.Contains(line, "53110") {
							t.Errorf("fail-open match for %q = %v", line, recognized)
						}
					}
				}
			}
		}
	}
}

func TestSmartDNSRuleOwnershipAndOverlap(t *testing.T) {
	rules, err := parseRules([]byte("100: from all to 198.18.0.0/15 7 proto 85\n90: from all to 198.19.0.0/16 iif br20 lookup 13\n80: from all to 8.8.8.8 iif br20 lookup 12"))
	if err != nil {
		t.Fatal(err)
	}
	for _, link := range []string{"br20", "pxa1"} {
		ours, foreign := sortRules(rules, map[string]ruleReach{link: {}}, nil)
		if !slices.Equal(ours, []string{smartDNSGuardRule()}) || len(foreign) != map[string]int{"br20": 1, "pxa1": 0}[link] || len(foreign) > 0 && foreign[0] != rules[1].text {
			t.Fatalf("%s ours=%v foreign=%v", link, ours, foreign)
		}
	}
	for _, route := range []string{"198.19.4.1 dev br3 table 300", "198.16.0.0/12 dev eth1", "blackhole 198.18.0.0/15 table 5", "local 198.18.5.3 dev br5 table local"} {
		if !overlapsSmartDNS(nil, []byte(route)) {
			t.Errorf("missed %q", route)
		}
	}
	if overlapsSmartDNS(nil, []byte("local default dev lo table 100 proto 85\ndefault via 1.2.3.4 dev eth0\n198.20.0.0/15 dev br1")) || !overlapsSmartDNS(map[string][]netip.Prefix{"br3": {netip.MustParsePrefix("198.19.1.1/24")}}, nil) {
		t.Fatal("overlap check")
	}
	w := Worker{kernel: &kernel{}}
	tgt := smartTarget(t, "")
	want := kernelWant{slots: []plumbing{{Slot: "dns", bridge: testBinding("br20", "192.168.20.1/24"), domains: true, Allocation: tgt.Slot.Allocation, Open: true}, labPlumbing(1, true)}}
	have := observed(w.kernel.render(want))
	have.dns.overlap = true
	spec := w.kernel.render(w.dnsShape(want, have, false))
	if _, code := w.smartStatus(tgt, have); code != ErrorCodeSmartDNSOverlap || len(spec.chains[natPrerouting]) != 0 || !spec.links["pxa1"].up || !ready(spec, observed(spec), "slot1") {
		t.Fatal("overlap did not isolate Smart DNS")
	}
	plan := Plan{removals: []domain.Slot{tgt.Slot}}
	retired := plan.kernel(func(SlotTarget) bool { return false }, false)
	w.dns.guardUntil = time.Now().Add(time.Minute)
	if !slices.Equal(w.kernel.render(w.dnsShape(retired, have, false)).rules, []string{smartDNSGuardRule()}) || len(retired.retired) != 0 {
		t.Fatal("removed slot lost its guard")
	}
	w.dns.options.Teardown = true
	if !slices.Contains(w.kernel.render(w.dnsShape(retired, have, false)).rules, smartDNSGuardRule()) {
		t.Fatal("uninstall dropped guard before interception")
	}
	if len(w.kernel.render(w.dnsShape(retired, kernelObs{}, false)).rules) != 0 {
		t.Fatal("uninstall kept guard")
	}
}

func TestSmartDNSConntrackScope(t *testing.T) {
	n := dnsClients(map[string][]netip.Prefix{"br20": {netip.MustParsePrefix("192.168.20.1/24"), netip.MustParsePrefix("fd20::1/64")}, "br30": {netip.MustParsePrefix("192.168.30.1/24"), netip.MustParsePrefix("fd30::1/64")}})
	for _, ipv6 := range []bool{true, false} {
		client, gateway, other, local := "192.168.20.2", "192.168.20.1", "192.168.20.3", "192.168.30.1"
		target := dnsTarget{bridge: "br20", port: 53110, proto: "udp", src: netip.MustParsePrefix("192.168.20.2/32"), dst: netip.MustParseAddr(gateway)}
		if ipv6 {
			client, gateway, other, local = "fd20::2", "fd20::1", "fd30::2", "fd30::1"
			target.src = netip.Prefix{}
			target.dst = netip.Addr{}
		}
		for _, opening := range []bool{true, false} {
			d := dnsTransitions{pending: dnsTargets{target: opening}}
			port := target.port
			if opening {
				port = 53
			}
			o := netdiag.ConntrackTuple{SrcIP: netip.MustParseAddr(client), DstIP: netip.MustParseAddr(gateway), SrcPort: 44555, DstPort: 53, Proto: syscall.IPPROTO_UDP}
			r := netdiag.ConntrackTuple{SrcIP: o.DstIP, DstIP: o.SrcIP, SrcPort: port, DstPort: o.SrcPort, Proto: o.Proto}
			entry := netdiag.ConntrackEntry{Orig: o, Reply: r}
			if !d.obsolete(n, entry) {
				t.Fatal("missed obsolete reply")
			}
			for _, alter := range []func(*netdiag.ConntrackEntry){
				func(e *netdiag.ConntrackEntry) {
					e.Orig.SrcIP = netip.MustParseAddr(other)
					e.Reply.DstIP = e.Orig.SrcIP
				},
				func(e *netdiag.ConntrackEntry) {
					e.Orig.SrcIP = netip.MustParseAddr(local)
					e.Reply.DstIP = e.Orig.SrcIP
				},
				func(e *netdiag.ConntrackEntry) { e.Orig.SrcIP = e.Orig.DstIP; e.Reply.DstIP = e.Orig.SrcIP },
				func(e *netdiag.ConntrackEntry) {
					e.Orig.DstIP = netip.MustParseAddr("1.1.1.1")
					e.Reply.SrcIP = e.Orig.DstIP
				},
				func(e *netdiag.ConntrackEntry) { e.Orig.DstPort++ },
				func(e *netdiag.ConntrackEntry) { e.Orig.Proto = syscall.IPPROTO_TCP; e.Reply.Proto = e.Orig.Proto },
				func(e *netdiag.ConntrackEntry) { e.Reply.SrcIP = netip.MustParseAddr(local) },
				func(e *netdiag.ConntrackEntry) { e.Reply.DstPort++ },
				func(e *netdiag.ConntrackEntry) { e.Reply.SrcPort++ },
			} {
				bad := entry
				alter(&bad)
				if d.obsolete(n, bad) {
					t.Errorf("would delete unrelated flow %+v", bad)
				}
			}
		}
	}
}

type testSmartRelay struct {
	fakeListener
	policy ingress.SmartDNSPolicy
	names  map[string]string // What the session to each destination asked for.
}

func (r *testSmartRelay) SetPolicy(p ingress.SmartDNSPolicy) error {
	r.policy = p
	return nil
}

func (r *testSmartRelay) CloseTo(moved func(netip.Addr, string) bool) int {
	r.mu.Lock()
	defer r.mu.Unlock()
	n := len(r.sessions)
	r.sessions = slices.DeleteFunc(r.sessions, func(f ingress.Flow) bool {
		return moved(netip.MustParseAddrPort(f.Destination).Addr(), r.names[f.Destination])
	})
	return n - len(r.sessions)
}

func smartTestWorker(t *testing.T, plan *Plan) (*Worker, *testSmartRelay) {
	t.Helper()
	w, err := Open(Options{DataDir: t.TempDir(), RunDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	w.gates.take(plan)
	if err := w.dns.start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		w.dns.server.Close()
		w.dns.pool.Close()
	})
	tgt := plan.slots[slices.IndexFunc(plan.slots, func(t SlotTarget) bool { return t.Slot.Allocation.IsSmartDNS() })]
	relay := &testSmartRelay{}
	b := &smartBinding{bridge: tgt.Bridges[0], a: tgt.Slot.Allocation, relay: relay}
	if tgt.ipEnabled() {
		w.dns.ips[tgt.Slot.ID], err = w.dns.compileIPs(tgt, nil)
		if err != nil {
			t.Fatal(err)
		}
	}
	if err := w.publishSmartDNS(b, tgt, unclaimed); err != nil {
		t.Fatal(err)
	}
	w.dns.bound[smartBridgeKey{tgt.Slot.ID, "br20"}] = b
	return w, relay
}

func TestSmartDNSMatcherFollowsVerifiedRevision(t *testing.T) {
	tgt := smartTarget(t, "192.168.20.2/32")
	tgt.Bridges[0].LocalDomain = "Site.Lan."
	id := tgt.Slot.ID
	plan := lanPlan(t, 1, []SlotTarget{tgt})
	cp := plan.core(time.Now(), nil, nil)
	slot := cp.Slots[0]
	v := &view{}
	w, relay := smartTestWorker(t, plan)
	publish := func(err error) *smartdns.Matcher {
		t.Helper()
		if err := w.syncSmartDNS(plan, cp, v, err, true, true); err != nil {
			t.Fatal(err)
		}
		return w.dns.server.Policy(smartdns.Endpoint{Bridge: "br20", Port: 53110}).Matcher
	}
	read := func(s coreSlot) {
		v.hear(goodRead{obs: coreObservation{Running: true, Epoch: "core1", Applied: map[domain.SlotID]slotShown{id: s.shown(s.lists())}}})
	}
	initial := w.dns.server.Policy(smartdns.Endpoint{Bridge: "br20", Port: 53110})
	if initial.Slot != id || initial.LocalDomain != "site.lan" || initial.Matcher == nil ||
		publish(nil) != initial.Matcher || relay.policy.ProxyReady || relay.policy.Allow != tgt.Slot.Allocation.Ingress.Allow {
		t.Fatal("new binding must enforce DNS policy before proxy admission")
	}
	actions := map[string]smartdns.Action{"proxy.example": smartdns.ActionProxy, "native.example": smartdns.ActionDirect, "block.example": smartdns.ActionBlock}
	for name, action := range actions {
		if hit, ok := initial.Matcher.Match(name); !ok || hit.Action != action {
			t.Errorf("match %s = %+v", name, hit)
		}
	}
	read(slot)
	old := publish(nil)
	if w.dns.server.Policy(smartdns.Endpoint{Bridge: "br20", Port: 53110}).Matcher != initial.Matcher || !relay.policy.ProxyReady {
		t.Fatal("verification changed the DNS policy or left the relay closed")
	}
	for name, action := range actions {
		rule, ok := relay.policy.Match(name)
		if ok != (action == smartdns.ActionProxy) || ok && rule != "proxy" {
			t.Fatalf("relay admitted %s by %s", name, rule)
		}
	}
	shared, err := w.dns.matcher(plan.slots[0])
	if err != nil || shared != old || !relay.policy.ProxyReady || relay.policy.Allow != tgt.Slot.Allocation.Ingress.Allow {
		t.Fatal("policy not shared or admitted")
	}
	for _, e := range []event{startRead{}, everySlot, addFailed{slot: id}} {
		v = &view{}
		read(slot)
		publish(nil)
		v.hear(e)
		if publish(nil) != old || relay.policy.ProxyReady {
			t.Fatalf("%T should suspend proxy only", e)
		}
	}
	v = &view{}
	read(slot)
	if publish(errors.New("unreadable")) != old || relay.policy.ProxyReady {
		t.Fatal("read error affected DNS or admitted proxy")
	}
	if publish(nil) != old || !relay.policy.ProxyReady {
		t.Fatal("verified policy did not resume after retry")
	}
	tgt.Rules[0].ListDigest = digestOf("f1")
	tgt.Rules[0].Domains = []string{"full:new.example"}
	tgt.Bridges[0].LocalDomain = "next.lan"
	plan = lanPlan(t, 2, []SlotTarget{tgt})
	w.gates.take(plan)
	cp = plan.core(time.Now(), nil, nil)
	if publish(nil) != old || relay.policy.ProxyReady || w.dns.server.Policy(smartdns.Endpoint{Bridge: "br20", Port: 53110}).Matcher != initial.Matcher {
		t.Fatal("new domains admitted against previous read")
	}
	read(cp.Slots[0])
	if next := publish(nil); next == old || !relay.policy.ProxyReady || w.dns.server.Policy(smartdns.Endpoint{Bridge: "br20", Port: 53110}).LocalDomain != "next.lan" {
		t.Fatal("new revision failed to land")
	}
	if _, ok := relay.policy.Match("new.example"); !ok {
		t.Fatal("new proxy not admitted")
	}
	if _, ok := relay.policy.Match("proxy.example"); ok {
		t.Fatal("stale FakeIP admitted")
	}
	v.hear(goodRead{obs: coreObservation{}})
	if hit, ok := publish(nil).Match("new.example"); !ok || hit.Action != smartdns.ActionProxy || relay.policy.ProxyReady {
		t.Fatal("outage lost last verified A policy")
	}
}

func TestSmartDNSAdmissionAcrossPlanChanges(t *testing.T) {
	tgt := smartTarget(t, "")
	vpn := workerTarget(workerSlot("vpn", 1), domain.Direct(), Passage{})
	plan := lanPlan(t, 1, []SlotTarget{tgt, vpn})
	w, relay := smartTestWorker(t, plan)
	cp := plan.core(time.Now(), nil, nil)
	slot := cp.Slots[0]
	v := &view{}
	v.hear(goodRead{obs: coreObservation{Running: true, Epoch: "core1", Applied: map[domain.SlotID]slotShown{slot.ID: slot.shown(slot.lists())}}})
	sync := func(publish bool) {
		t.Helper()
		if err := w.syncSmartDNS(plan, cp, v, nil, publish, true); err != nil {
			t.Fatal(err)
		}
	}
	admitted := func() bool {
		if !relay.policy.ProxyReady {
			return false
		}
		rule, ok := relay.policy.Match("proxy.example")
		return ok && rule == "proxy"
	}
	sync(true)
	vpn.Selection = domain.Serving(testRef("srv"))
	w.gates.take(lanPlan(t, 2, []SlotTarget{vpn, tgt}))
	if !admitted() {
		t.Fatal("VPN Client move interrupted Smart DNS before reconcile")
	}
	for _, publish := range []bool{false, true} {
		sync(publish)
		if !admitted() {
			t.Fatalf("an in-flight pass suspended an unchanged bridge (publish=%t)", publish)
		}
	}
	for name, edit := range map[string]func(*SlotTarget){
		"allow":     func(t *SlotTarget) { t.Slot.Allocation.Ingress.Allow = "192.168.20.2/32" },
		"bridge":    func(t *SlotTarget) { t.Slot.Allocation.Ingress.Interfaces = "br21"; t.Bridges = nil },
		"list":      func(t *SlotTarget) { t.Rules[0].ListDigest = digestOf("ff") },
		"order":     func(t *SlotTarget) { t.Rules[0], t.Rules[1] = t.Rules[1], t.Rules[0] },
		"selection": func(t *SlotTarget) { t.Rules[0].Selection = domain.Blocked() },
		"passage":   func(t *SlotTarget) { t.Rules[0].Passage = BridgeUntil(time.Now().Add(time.Hour)) },
	} {
		changed := smartTarget(t, "")
		edit(&changed)
		w.gates.take(lanPlan(t, 3, []SlotTarget{changed}))
		if admitted() {
			t.Errorf("admitted stale policy after %s changed", name)
		}
	}
	w.gates.take(&Plan{})
	if admitted() {
		t.Fatal("removed slot admitted")
	}
	sync(true)
	if relay.policy.ProxyReady {
		t.Fatal("stale pass republished a removed slot")
	}
}

func TestSmartDNSIncompleteCoreRead(t *testing.T) {
	plan := lanPlan(t, 1, []SlotTarget{smartTarget(t, "")})
	w, relay := smartTestWorker(t, plan)
	cp := plan.core(time.Now(), nil, nil)
	slot := cp.Slots[0]
	v := &view{}
	v.hear(goodRead{obs: coreObservation{Running: true, Epoch: "core1", Applied: map[domain.SlotID]slotShown{slot.ID: slot.shown(slot.lists())}}})
	for _, revoke := range []event{startRead{epoch: "core2"}, slotScope(slot.ID), addFailed{slot: slot.ID}, nil} {
		w.coreRead.expired(nil, time.Now())
		w.gates.publish(v.claims())
		if err := w.syncSmartDNS(plan, cp, v, nil, true, true); err != nil {
			t.Fatal(err)
		}
		unread := func() {
			t.Helper()
			if err := w.syncSmartDNS(plan, cp, &view{}, errors.New("timeout"), true, true); err != nil {
				t.Fatal(err)
			}
		}
		w.gates.hear(slotScope("other"))
		unread()
		if !relay.policy.ProxyReady {
			t.Fatal("one incomplete read suspended a still-vouched policy")
		}
		if revoke != nil {
			w.gates.hear(revoke)
		} else {
			w.coreRead.at = time.Now().Add(-readBound)
		}
		unread()
		if relay.policy.ProxyReady {
			t.Fatalf("unread admission outlived its proof after %T", revoke)
		}
	}
}

// Intercept the worker's tool runner so no command can reach the host tables.
func smartDNSTools(t *testing.T, script string) func() string {
	t.Helper()
	dir := t.TempDir()
	log := filepath.Join(dir, "calls")
	t.Setenv("DNS_LOG", log)
	body := "#!/bin/sh\nshift 3\necho \"$*\" >>\"$DNS_LOG\"\n" + script
	if err := os.WriteFile(filepath.Join(dir, "timeout"), []byte(body), 0755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	return func() string {
		data, err := os.ReadFile(log)
		if err != nil {
			t.Fatal(err)
		}
		return string(data)
	}
}

func TestSmartDNSRouteReadFailure(t *testing.T) {
	fakeLinks(t, nil)
	tgt := smartTarget(t, "192.168.20.2/32")
	active := lanPlan(t, 1, []SlotTarget{tgt})
	w, relay := smartTestWorker(t, active)
	b := w.dns.bound[smartBridgeKey{tgt.Slot.ID, "br20"}]
	var err error
	b.listener, err = w.dns.server.Listen("lo", 0, false)
	if err != nil {
		t.Fatal(err)
	}
	slot := active.core(time.Now(), nil, nil).Slots[0]
	if err := w.publishSmartDNS(b, active.slots[0], slot.shown(slot.lists())); err != nil {
		t.Fatal(err)
	}
	relay.sessions = []ingress.Flow{{ClientIP: "192.168.20.2"}}
	live := w.kernel.render(active.kernel(func(SlotTarget) bool { return true }, true))
	calls := smartDNSTools(t, `case "$*" in
	iptables-save) echo '`+saveOf(live, "iptables")+`' ;;
	ip6tables-save) echo '`+saveOf(live, "ip6tables")+`' ;;
	"ip -N rule show") echo '`+strings.Join(live.rules, "\n")+`' ;;
	"ip -N route show table 100") echo "2 default dev lo proto 85 scope 254" ;;
	"ip -4 route show table all") echo "dump interrupted" >&2; exit 1 ;;
	"ip -6 -N rule show" | *"route show table 8585") ;;
	*) exit 2 ;;
	esac`)
	// A second bridge in the same pass has never had the overlap check.
	fresh := smartTarget(t, "")
	fresh.Slot.ID = "new"
	a := &fresh.Slot.Allocation
	a.Ordinal++
	a.TPROXYPort++
	a.DNSPort++
	a.Ingress.Interfaces = "br21"
	fresh.Bridges = []BridgeBinding{testBinding("br21", "192.168.21.1/24")}
	plan := lanPlan(t, 2, []SlotTarget{tgt, fresh})
	w.gates.take(plan)
	want := plan.kernel(func(SlotTarget) bool { return false }, true)
	have, err := w.prepareSmartDNS(t.Context(), plan, &Report{}, want, w.kernel.render(want))
	if !errors.Is(err, have.dns.err) || err == nil || !strings.Contains(err.Error(), "dump interrupted") || have.readErr != nil {
		t.Fatalf("wanted only a route dump error, got %v (read %v)", err, have.readErr)
	}
	if status, code := w.smartStatus(tgt, have); code != "" || !status.DNSReady || !status.ProxyReady ||
		w.dns.bound[smartBridgeKey{tgt.Slot.ID, "br20"}] != b || len(relay.Flows()) != 1 || strings.Contains(calls(), "-restore") {
		t.Fatalf("existing DNS disrupted: %+v %q\n%s", status, code, calls())
	}
	if status, code := w.smartStatus(fresh, have); code != ErrorCodeSmartDNSRouting || status.DNSReady || w.dns.bound[smartBridgeKey{fresh.Slot.ID, "br21"}] != nil {
		t.Fatalf("unchecked bridge admitted: %+v %q", status, code)
	}
	for _, opening := range []bool{false, true} {
		spec := w.kernel.render(w.dnsShape(want, have, opening))
		if changes := diff(spec, have); len(changes) != 0 {
			t.Fatalf("route error changed interception: %v", kinds(changes))
		}
	}
	have.dns.overlap = true
	spec := w.kernel.render(w.dnsShape(want, have, false))
	if _, code := w.smartStatus(tgt, have); code != ErrorCodeSmartDNSOverlap || len(spec.slotLines[tgt.Slot.ID]) != 0 {
		t.Fatal("route read error masked a confirmed overlap")
	}
}

func TestSmartDNSIPv6Probe(t *testing.T) {
	calls := smartDNSTools(t, "exit 1")
	k := &kernel{}
	inspect := func(allow string) {
		a := smartTarget(t, allow).Slot.Allocation
		spec := k.render(kernelWant{slots: []plumbing{{Slot: "dns", bridge: testBinding("br20", "192.168.20.1/24"), domains: true, Allocation: a}}})
		k.inspectDNS(t.Context(), spec, &dnsObservation{}, nil, nil)
	}
	inspect("192.168.20.2/32")
	if strings.Contains(calls(), "ip6tables-save") {
		t.Fatal("probed IPv6 for restricted clients")
	}
	inspect("")
	inspect("")
	if strings.Count(calls(), "ip6tables-save -t nat") != 1 {
		t.Fatalf("missing NAT table should be probed once per pass: %s", calls())
	}
}

func TestSmartDNSFailOpenAfterLockTimeout(t *testing.T) {
	path := filepath.Join(t.TempDir(), "xtables.lock")
	lock, err := lockFile(path, syscall.LOCK_EX)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	target := dnsTarget{bridge: "br20", proto: "udp", dst: netip.MustParseAddr("192.168.20.1"), port: 53110}
	nat, _ := target.rules()
	calls := smartDNSTools(t, `case "$1" in
	iptables-save) echo '*nat
:sidegate-prerouting - [0:0]
-A PREROUTING -j sidegate-prerouting
`+nat+`
COMMIT' ;;
	iptables-restore) cat >>"$DNS_LOG" ;;
	esac`)
	k := kernel{transitions: newDNSTransitions(t.TempDir())}
	err = k.failOpenAfterLock(t.Context(), path, time.Millisecond)
	if err == nil || !strings.Contains(err.Error(), "still held") ||
		!strings.Contains(calls(), "iptables-restore -w 5 --noflush\n*nat\n-D"+nat[2:]+"\nCOMMIT") {
		t.Fatalf("lock timeout should be reported alongside a deletion attempt: %v\n%s", err, calls())
	}
}

func TestSmartDNSOwnedDNSRules(t *testing.T) {
	d := dnsObservation{}
	target := dnsTarget{bridge: "br20", proto: "udp", dst: netip.MustParseAddr("192.168.20.1"), port: 53110}
	nat, input := target.rules()
	save := "*nat\n:sidegate-prerouting - [0:0]\n-A PREROUTING -i br20 -j UBIOS_DNSFILTER_JUMP\n-A PREROUTING -j sidegate-prerouting\n" + nat + "\n-A UBIOS_DNSFILTER_JUMP -p udp -m udp --dport 53 -j REDIRECT --to-ports 53\nCOMMIT\n"
	chains, jumps := readSave([]byte(save), "iptables", &d)
	if !d.filtersDNS("br20") || d.filtersDNS("br30") || jumps[natPrerouting][0] != 1 || chains[natPrerouting][0] != nat {
		t.Fatalf("read %+v, jumps %v, chains %v", d, jumps, chains)
	}
	for _, line := range []string{strings.Replace(nat, "br20", "lo", 1), strings.Replace(nat, "53110", "53299", 1), strings.Replace(input, "--ctdir ORIGINAL ", "", 1), strings.Replace(input, "53110", "50535", 1), strings.Replace(nat, "--dport 53", "--dport 853", 1)} {
		for _, ref := range []chainRef{natPrerouting, filterInput} {
			if _, ok := readDNSTarget(ref, line); ok {
				t.Errorf("would remove %q", line)
			}
		}
	}
}

func TestContentFilteringIsFoundWhereItsRedirectsReach(t *testing.T) {
	// UniFi declares its filter's chains while the filter is off. Its WAN failover redirects DNS too, and is no filter.
	const unifi = `# Generated by iptables-save v1.8.7
*nat
:PREROUTING ACCEPT [0:0]
:OUTPUT ACCEPT [0:0]
:DNSFILTER - [0:0]
:UBIOS_DNSFILTER_JUMP - [0:0]
:UBIOS_PREROUTING_JUMP - [0:0]
:UBIOS_WF_PRE_JUMP - [0:0]
:sidegate-prerouting - [0:0]
-A PREROUTING -j sidegate-prerouting
-A PREROUTING -j UBIOS_PREROUTING_JUMP
-A UBIOS_PREROUTING_JUMP -j UBIOS_WF_PRE_JUMP
-A UBIOS_WF_PRE_JUMP -p udp -m mark --mark 0x1a0000/0x7e0000 -m udp --dport 53 -m addrtype --dst-type LOCAL -j REDIRECT --to-ports 20201
-A sidegate-prerouting -d 10.0.10.1/32 -i br10 -p udp -m udp --dport 53 -j REDIRECT --to-ports 53110
`
	const jump, redirect = "-A UBIOS_PREROUTING_JUMP -j UBIOS_DNSFILTER_JUMP", " -p udp -m udp --dport 53 -j REDIRECT --to-ports 53"
	all := []string{"br0", "br10", "br50"}
	for _, c := range []struct {
		name  string
		rules []string
		want  []string
	}{
		{"off", nil, nil},
		{"a jump to an empty chain", []string{jump}, nil},
		{"a jump on to an empty chain", []string{jump, "-A UBIOS_DNSFILTER_JUMP -j DNSFILTER"}, nil},
		{"a chain that only returns", []string{jump, "-A UBIOS_DNSFILTER_JUMP -i br50 -j RETURN"}, nil},
		{"a chain nothing jumps to", []string{"-A DNSFILTER" + redirect}, nil},
		{"a scoped redirect", []string{jump, "-A UBIOS_DNSFILTER_JUMP -i br50" + redirect}, []string{"br50"}},
		{"a scoped jump", []string{"-A UBIOS_PREROUTING_JUMP -i br50 -j DNSFILTER", "-A DNSFILTER -p udp -m udp --dport 53 -j DNAT --to-destination 10.0.50.1:53"}, []string{"br50"}},
		{"a scoped jump on from an unscoped one", []string{jump, "-A UBIOS_DNSFILTER_JUMP -i br50 -j DNSFILTER", "-A DNSFILTER" + redirect}, []string{"br50"}},
		{"a scope inside a wildcard", []string{"-A UBIOS_PREROUTING_JUMP -i br+ -j DNSFILTER", "-A DNSFILTER -i br50" + redirect}, []string{"br50"}},
		{"scopes no bridge meets", []string{"-A UBIOS_PREROUTING_JUMP -i br10 -j DNSFILTER", "-A DNSFILTER -i br50" + redirect}, nil},
		{"two scoped jumps", []string{"-A UBIOS_PREROUTING_JUMP -i br0 -j DNSFILTER", "-A UBIOS_PREROUTING_JUMP -i br50 -j DNSFILTER", "-A DNSFILTER" + redirect}, []string{"br0", "br50"}},
		{"every bridge but one", []string{"-A UBIOS_PREROUTING_JUMP ! -i br10 -j DNSFILTER", "-A DNSFILTER" + redirect}, []string{"br0", "br50"}},
		{"a wildcard", []string{jump, "-A UBIOS_DNSFILTER_JUMP -i br+" + redirect}, all},
		{"no scope", []string{jump, "-A UBIOS_DNSFILTER_JUMP -j DNSFILTER", "-A DNSFILTER" + redirect}, all},
		{"a chain of another name under the filter", []string{jump, "-A UBIOS_DNSFILTER_JUMP -i br50 -g FAMILY", "-A FAMILY" + redirect}, []string{"br50"}},
	} {
		for _, tool := range []string{"iptables", "ip6tables"} {
			var d dnsObservation
			readSave([]byte(unifi+strings.Join(append(c.rules, "COMMIT\n"), "\n")), tool, &d)
			got := slices.DeleteFunc(slices.Clone(all), func(bridge string) bool { return !d.filtersDNS(bridge) })
			if !slices.Equal(got, c.want) {
				t.Errorf("%s: %s-save filters %v, want %v", c.name, tool, got, c.want)
			}
		}
	}
}

func TestSmartDNSCloseSessions(t *testing.T) {
	tgt := smartTarget(t, "")
	plan := lanPlan(t, 1, []SlotTarget{tgt})
	w, err := Open(Options{DataDir: t.TempDir(), RunDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	w.gates.take(plan)
	relay := &testSmartRelay{}
	relay.sessions = []ingress.Flow{{ClientIP: "192.168.20.2"}, {ClientIP: "192.168.20.3"}}
	a, id := tgt.Slot.Allocation, tgt.Slot.ID
	w.dns.bound[smartBridgeKey{id, "br20"}] = &smartBinding{bridge: tgt.Bridges[0], a: a, relay: relay}
	w.gates.listeners = map[string]listening{gateName(a): {slot: id, ingress: a.Ingress, l: relay}}
	w.gates.take(&Plan{})
	if len(w.gates.flows()) != 2 || !relay.Alive() {
		t.Fatal("intake tore down daemon relay")
	}
	for _, ip := range []netip.Addr{netip.MustParseAddr("192.168.20.3"), {}} {
		r, err := w.closeRequested(closeRequest{ctx: t.Context(), slot: id, clientIP: ip})
		if err != nil || r.LANClosed != 1 || !relay.Alive() {
			t.Fatalf("close %s: %+v %v", ip, r, err)
		}
	}
}

func TestSmartDNSGuardPrecedesDNSWrites(t *testing.T) {
	k := &kernel{}
	a := smartTarget(t, "").Slot.Allocation
	spec := k.render(kernelWant{slots: []plumbing{{Slot: "dns", bridge: testBinding("br20", "192.168.20.1/24"), domains: true, Allocation: a, Open: true}}, ipv6NAT: true})
	have := kernelObs{rules: []string{smartDNSMarkRule("br20")}, routes: []string{localRoute}}
	changes := diff(spec, have)
	if !slices.Contains(kinds(changes), "ip rule add "+smartDNSGuardRule()) {
		t.Fatal("guard not installed")
	}
	for _, change := range changes {
		if change.kind == chainWrite && strings.Contains(change.text, "53110") {
			t.Fatal("DNS published without guard readback")
		}
	}
	have.rules = append(have.rules, smartDNSGuardRule())
	if !slices.ContainsFunc(diff(spec, have), func(c change) bool { return c.chain == natPrerouting && strings.Contains(c.text, "53110") }) {
		t.Fatal("guard did not release DNS writes")
	}
}

func TestSmartDNSLinkLocalScope(t *testing.T) {
	n := dnsClients(map[string][]netip.Prefix{"br20": {netip.MustParsePrefix("fe80::1/64")}, "br30": {netip.MustParsePrefix("fe80::2/64")}})
	target := dnsTarget{bridge: "br20", proto: "udp", port: 53110}
	o := netdiag.ConntrackTuple{SrcIP: netip.MustParseAddr("fe80::3"), DstIP: netip.MustParseAddr("fe80::1"), Proto: syscall.IPPROTO_UDP}
	if !n.selects(target, o) {
		t.Fatal("missed same-bridge resolver")
	}
	o.DstIP = netip.MustParseAddr("fe80::2")
	if n.selects(target, o) {
		t.Fatal("would clear another bridge's resolver")
	}
}

func TestSmartDNSRemoveLastSlotWhileDraining(t *testing.T) {
	tgt := smartTarget(t, "")
	p := lanPlan(t, 1, []SlotTarget{tgt})
	w, err := Open(Options{DataDir: t.TempDir(), RunDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	w.corePlan(*p, now, nil)
	removed, err := NewPlan(2, nil, nil, []domain.Slot{tgt.Slot})
	if err != nil {
		t.Fatal(err)
	}
	cp := w.corePlan(removed, now, nil)
	if len(cp.Draining) != 1 || len(cp.Servers) != 1 || len(cp.Slots) != 0 {
		t.Fatalf("lost drain on removal: %+v", cp)
	}
}

func TestSmartDNSIPOnlyReady(t *testing.T) {
	tgt := smartTarget(t, "192.168.20.2/32")
	tgt.Rules = []RuleTarget{
		{ID: "native", ListDigest: digestOf("ab"), IPs: []string{"11.0.0.9/32"}, Selection: domain.Direct()},
		{ID: "blocked", ListDigest: digestOf("cd"), IPs: []string{"11.0.0.10/32"}, Selection: domain.Blocked()},
		{ID: "proxy", ListDigest: digestOf("ef"), IPs: []string{"11.0.0.0/24"}, Selection: domain.Serving(testRef("srv"))},
	}
	plan := lanPlan(t, 1, []SlotTarget{tgt})
	cp := plan.core(time.Now(), nil, nil)
	slot := cp.Slots[0]
	if len(slot.Rules) != 1 || slot.Rules[0].ID != "proxy" || slot.sniffs() || cp.needsDirect() {
		t.Fatalf("IP VLESS routes %+v", slot)
	}
	w, err := Open(Options{DataDir: t.TempDir(), RunDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	w.gates.take(plan)
	relay := &testSmartRelay{}
	b := &smartBinding{bridge: tgt.Bridges[0], a: tgt.Slot.Allocation, relay: relay}
	local := map[string][]netip.Prefix{"wan0": {netip.MustParsePrefix("11.0.0.1/24"), netip.MustParsePrefix("::1/128")}}
	w.dns.ips[slot.ID], err = w.dns.compileIPs(tgt, local)
	if err != nil {
		t.Fatal(err)
	}
	w.dns.bound[smartBridgeKey{slot.ID, "br20"}] = b
	if err := w.publishSmartDNS(b, plan.slots[0], unclaimed); err != nil {
		t.Fatal(err)
	}
	if b.listener != nil || w.dns.pool != nil || relay.policy.Match != nil || relay.policy.MatchIP == nil {
		t.Fatal("unexpected DNS service or missing IP policy")
	}
	check := func(addr string, id domain.RuleID, block, allow bool) {
		t.Helper()
		rule, blocked, allowed := relay.policy.MatchIP(netip.MustParseAddr(addr), "")
		if rule != id || blocked != block || allowed != allow {
			t.Fatalf("%s got %s, blocked %v, allowed %v", addr, rule, blocked, allowed)
		}
	}
	check("11.0.0.1", "", false, false)
	check("11.0.0.9", "", false, false)
	check("11.0.0.10", "blocked", true, false)
	check("11.0.0.11", "proxy", false, false)
	shared, err := w.dns.compileIPs(tgt, local)
	if err != nil || shared != b.ipMatcher {
		t.Fatalf("IP matcher was not shared: %v", err)
	}
	before := kernelObs{rules: []string{smartDNSMarkRule("br20")}, routes: []string{localRoute}, dns: dnsObservation{overlap: true, ipv6NAT: true}}
	render := func() kernelSpec {
		base := plan.kernel(func(SlotTarget) bool { return false }, true)
		return w.kernel.render(w.dnsShape(base, before, true))
	}
	spec := render()
	if spec.probeIPv6NAT || !slices.Equal(spec.rules, []string{smartDNSMarkRule("br20")}) || len(spec.ipsets) != 1 {
		t.Fatalf("IP-only rules %+v", spec)
	}
	mangle := strings.Join(spec.chains[manglePrerouting], "\n")
	setMatch := " -m set --match-set " + ipSetName(shared) + " dst"
	if !strings.Contains(mangle, " -p udp -m udp ! --dport 443"+setMatch+" -j TPROXY") ||
		!strings.Contains(mangle, " -p udp -m udp --dport 443"+setMatch+" -j RETURN") ||
		strings.Contains(mangle, " -p udp"+setMatch+" -j RETURN") ||
		!strings.Contains(mangle, setMatch+" -j DROP") {
		t.Fatalf("IP-only mangle did not restrict UDP RETURN to port 443:\n%s", mangle)
	}
	for ref, lines := range spec.slotLines[slot.ID] {
		for _, line := range lines {
			if ref.tool != "iptables" || strings.Contains(line, "198.18.") || strings.Contains(line, "--dport 53 ") ||
				strings.Contains(line, "53110") || ref.builtin != "OUTPUT" && !strings.Contains(line, " -s 192.168.20.2/32 -i br20 ") {
				t.Fatalf("unexpected %v: %s", ref, line)
			}
		}
	}
	have := observed(spec)
	have.dns = before.dns
	have.ipsets = ipSetHeaders{ipSetName(shared): {9, len(shared.CandidateCIDRs())}}
	b.flushed = ipSetName(shared)
	b.flushedAllow = b.a.Ingress.Allow
	report := w.finish(Report{}, *plan, cp, nil, coreObservation{}, have, &view{}, nil, false)
	r := report.Slots[0]
	if s := r.SmartDNS; !r.NetworkEstablished || r.Phase != Ready || r.ErrorCode != "" || !s.DNSReady || s.DNSEnabled || !s.IPEnabled || s.ProxyReady || s.Bridges[0].IPv6Redirect {
		t.Fatalf("IP-only bridge %+v, %+v", r, s)
	}
	have.ipsetErr = errors.New("missing ipset")
	if s, code := w.smartStatus(tgt, have); code != ErrorCodeSmartDNSRouting || s.DNSReady {
		t.Fatalf("missing ipset: %s, %+v", code, s)
	}
	w.dns.guardUntil = time.Now().Add(time.Minute)
	if !slices.Contains(render().rules, smartDNSGuardRule()) {
		t.Fatal("lost cached FakeIP guard")
	}
	w.dns.guardUntil = time.Now().Add(-time.Minute)
	if slices.Contains(render().rules, smartDNSGuardRule()) {
		t.Fatal("kept expired guard")
	}
	v := &view{}
	v.hear(goodRead{obs: coreObservation{Running: true, Epoch: "core1", Applied: map[domain.SlotID]slotShown{slot.ID: slot.shown(slot.lists())}}})
	if err := w.syncSmartDNS(plan, cp, v, nil, true, true); err != nil || !relay.policy.ProxyReady {
		t.Fatalf("no proxy proof: %v", err)
	}
	check("11.0.0.11", "proxy", false, true)
	b.suspend()
	if relay.policy.ProxyReady || relay.policy.Allow != b.a.Ingress.Allow {
		t.Fatal("suspending proxy lost the client filter or left the gate open")
	}
	check("11.0.0.10", "blocked", true, false)
	// A classification change can keep the same set name. It still needs
	// an immediate new admission policy and removal of old relay sessions.
	relay.sessions = []ingress.Flow{{ClientIP: "192.168.20.2", Destination: "11.0.0.11:443"}}
	tgt.Rules[2].Selection = domain.Blocked()
	plan = lanPlan(t, 2, []SlotTarget{tgt})
	w.gates.take(plan)
	w.dns.ips[slot.ID], err = w.dns.compileIPs(tgt, local)
	if err != nil {
		t.Fatal(err)
	}
	if err := w.publishSmartDNS(b, plan.slots[0], unclaimed); err != nil {
		t.Fatal(err)
	}
	if ipSetName(shared) != ipSetName(b.ipMatcher) || len(relay.Flows()) != 0 {
		t.Fatal("stale sessions survived a same-set Proxy to Block edit")
	}
	check("11.0.0.11", "proxy", true, false)
}

// Most of a refreshed list, and of the Internet beside a new address of the gateway's, is what it was.
func TestSmartDNSChangeEndsOnlyTheSessionsItMoves(t *testing.T) {
	tgt := smartTarget(t, "")
	tgt.Rules = []RuleTarget{
		{ID: "first", ListDigest: digestOf("aa"), Domains: []string{"domain:first.example"}, IPs: []string{"11.0.1.0/24"}, Selection: domain.Serving(testRef("srv"))},
		{ID: "second", ListDigest: digestOf("bb"), Domains: []string{"domain:example"}, IPs: []string{"11.0.0.0/16"}, Selection: domain.Serving(testRef("srv"))},
	}
	tgt.Selection = domain.Serving(testRef("srv"))
	w, relay := smartTestWorker(t, lanPlan(t, 1, []SlotTarget{tgt}))
	b := w.dns.bound[smartBridgeKey{tgt.Slot.ID, "br20"}]
	fake := func(name string) string {
		t.Helper()
		ip, err := w.dns.pool.Allocate(name, smartdns.Holder{Bridge: "br20", Client: netip.MustParseAddr("192.168.20.2")})
		if err != nil {
			t.Fatal(err)
		}
		return ip.String()
	}
	wan := map[string][]netip.Prefix{"eth8": {netip.MustParsePrefix("12.0.0.1/24")}}
	servers, generation := lanServers(t), uint64(1)
	publish := func(what string, verified bool, open []string, left ...string) {
		t.Helper()
		relay.sessions = nil
		for _, ip := range open {
			relay.sessions = append(relay.sessions, ingress.Flow{Destination: ip + ":443"})
		}
		generation++
		plan, err := NewPlan(generation, []SlotTarget{tgt}, servers, nil)
		if err != nil {
			t.Fatal(err)
		}
		w.gates.take(&plan)
		if w.dns.ips[tgt.Slot.ID], err = w.dns.compileIPs(tgt, wan); err != nil {
			t.Fatal(err)
		}
		shown := unclaimed
		if verified {
			slot := plan.core(time.Now(), nil, nil).Slots[0]
			shown = slot.shown(slot.lists())
		}
		if err := w.publishSmartDNS(b, plan.slots[0], shown); err != nil {
			t.Fatal(err)
		}
		var got []string
		for _, f := range relay.Flows() {
			got = append(got, netip.MustParseAddrPort(f.Destination).Addr().String())
		}
		if !slices.Equal(got, left) {
			t.Errorf("%s left %v, want %v", what, got, left)
		}
	}
	first, second := fake("a.first.example"), fake("b.example")
	all := []string{"11.0.1.5", "11.0.0.5", "13.0.0.5", "12.0.0.9", first, second}
	publish("the core's readback", true, all, all...)
	wan["eth9"] = []netip.Prefix{netip.MustParsePrefix("12.0.0.9/24")}
	publish("a second WAN address", true, all, "11.0.1.5", "11.0.0.5", "13.0.0.5", first, second)
	tgt.Rules[0].ListDigest = digestOf("ac")
	tgt.Rules[0].IPs = append(tgt.Rules[0].IPs, "11.0.0.4/31")
	tgt.Rules[0].Domains = append(tgt.Rules[0].Domains, "full:b.example")
	publish("a list not read back yet", false, all, "11.0.1.5", "13.0.0.5", "12.0.0.9", first, second)
	publish("a list read back", true, append(all, "198.19.9.9"), "11.0.1.5", "11.0.0.5", "13.0.0.5", "12.0.0.9", first)
	tgt.Bridges[0].LocalDomain = "lan.example"
	publish("another local domain", true, all)
	tgt.Rules[1].Selection = domain.Blocked()
	publish("a rule that blocks now", true, []string{"11.0.0.9", first, fake("c.example")}, first)
	tgt.Rules = tgt.Rules[1:]
	publish("a rule gone", true, []string{"11.0.1.5", "13.0.0.5", first, fake("c.example")}, "13.0.0.5", fake("c.example"))
	tgt.Selection = domain.Serving(testRef("other"))
	servers[testRef("other")] = servers[testRef("srv")]
	publish("another default", true, all)

	// The same address, going to two names.
	tgt.Rules = []RuleTarget{
		{ID: "name", ListDigest: digestOf("ca"), Domains: []string{"full:a.example"}, Selection: domain.Direct()},
		{ID: "ips", ListDigest: digestOf("cb"), IPs: []string{"11.0.1.0/24"}, Selection: domain.Blocked()},
	}
	publish("rules by name and address", true, nil)
	relay.names = map[string]string{"14.0.0.1:443": "a.example", "14.0.0.2:443": "b.example"}
	named := []string{"14.0.0.1", "14.0.0.2", "14.0.0.3"}
	publish("nothing", true, named, named...)
	tgt.Rules[0].ListDigest, tgt.Rules[0].Domains = digestOf("cc"), []string{"full:a.example", "full:b.example"}
	publish("a name added", false, named, "14.0.0.1", "14.0.0.3")
	publish("a name added, read back", true, named, named...)
	tgt.Rules = []RuleTarget{tgt.Rules[1], tgt.Rules[0]}
	publish("another order that takes the same", false, named, named...)
	tgt.Rules = tgt.Rules[:1]
	publish("the names gone", true, named, "14.0.0.3")
}

// A name's new rule holds at once for the connections to real addresses it has open, whether or not the core
// can be read to verify it. What DNS answered keeps its rules until then.
func TestSmartDNSBlockedNameEndsItsStreamsWithTheCoreUnread(t *testing.T) {
	tgt := smartTarget(t, "")
	tgt.Selection = domain.Serving(testRef("srv"))
	tgt.Rules = []RuleTarget{{ID: "native", ListDigest: digestOf("d1"), Domains: []string{"full:native.example"}, Selection: domain.Direct()}}
	plan := lanPlan(t, 1, []SlotTarget{tgt})
	w, relay := smartTestWorker(t, plan)
	b := w.dns.bound[smartBridgeKey{tgt.Slot.ID, "br20"}]
	slot := plan.core(time.Now(), nil, nil).Slots[0]
	if err := w.publishSmartDNS(b, plan.slots[0], slot.shown(slot.lists())); err != nil {
		t.Fatal(err)
	}
	fake, err := w.dns.pool.Allocate("native.example", smartdns.Holder{Bridge: "br20", Client: netip.MustParseAddr("192.168.20.2")})
	if err != nil {
		t.Fatal(err)
	}
	relay.sessions = []ingress.Flow{{Destination: "14.0.0.1:443"}, {Destination: "14.0.0.2:443"}, {Destination: fake.String() + ":443"}}
	relay.names = map[string]string{"14.0.0.1:443": "native.example", "14.0.0.2:443": "other.example"}
	answers := b.matcher

	tgt.Rules[0].Selection = domain.Blocked()
	next := lanPlan(t, 2, []SlotTarget{tgt})
	w.gates.take(next)
	have := kernelObs{addrs: map[string][]netip.Prefix{}}
	ips, err := w.dns.compileIPs(next.slots[0], have.addrs)
	if err != nil {
		t.Fatal(err)
	}
	have.ipsets = ipSetHeaders{ipSetName(ips): {9, len(ips.CandidateCIDRs())}}
	if err := w.prepareSmartSlot(t.Context(), &Report{}, have, next.slots[0]); err != nil {
		t.Fatal(err)
	}
	if err := w.syncSmartDNS(next, next.core(time.Now(), nil, nil), &view{}, errors.New("unreadable core"), false, true); err != nil {
		t.Fatal(err)
	}
	if left := relay.Flows(); len(left) != 2 || slices.ContainsFunc(left, func(f ingress.Flow) bool { return f.Destination == "14.0.0.1:443" }) {
		t.Errorf("open: %+v", left)
	}
	if _, blocked, _ := relay.policy.MatchIP(netip.MustParseAddr("14.0.0.1"), "native.example"); !blocked || relay.policy.ProxyReady || b.verified != nil {
		t.Errorf("the name is blocked %t, ready %t", blocked, relay.policy.ProxyReady)
	}
	if b.matcher != answers || w.dns.server.Policy(b.endpoint()).Matcher != answers {
		t.Error("DNS answers by the new rules before the core verified them")
	}
}

func TestSmartDNSRealAddressByName(t *testing.T) {
	tgt := smartTarget(t, "")
	tgt.Selection = domain.Serving(testRef("srv"))
	on := func(id domain.RuleID, sel domain.Selection, name, ip string) RuleTarget {
		r := RuleTarget{ID: id, ListDigest: digestOf("d1"), Selection: sel}
		if name != "" {
			r.Domains = []string{"full:" + name}
		}
		if ip != "" {
			r.IPs = []string{ip + "/32"}
		}
		return r
	}
	tgt.Rules = []RuleTarget{
		on("early", domain.Blocked(), "", "11.0.0.1"),
		on("native", domain.Direct(), "native.example", ""),
		on("ads", domain.Blocked(), "ads.example", ""),
		on("hole", domain.Direct(), "", "11.0.0.3"),
		on("late", domain.Blocked(), "", "11.0.0.2"),
		on("exit", domain.Serving(testRef("srv")), "", "11.0.0.4"),
		on("vpn", domain.Serving(testRef("srv")), "vpn.example", ""),
	}
	plan := lanPlan(t, 1, []SlotTarget{tgt})
	w, relay := smartTestWorker(t, plan)
	b := w.dns.bound[smartBridgeKey{tgt.Slot.ID, "br20"}]
	check := func(ready bool) {
		t.Helper()
		for _, tc := range []struct {
			ip, name    string
			rule        domain.RuleID
			blocked, ok bool
			decides     bool
		}{
			{"11.0.0.1", "native.example", "early", true, false, false},
			{"11.0.0.2", "native.example", "late", true, false, false}, // No name takes an address a rule blocks.
			{"11.0.0.2", "ads.example", "late", true, false, false},
			{"11.0.0.2", "vpn.example", "late", true, false, false},
			{"11.0.0.2", "", "late", true, false, false},
			{"11.0.0.4", "native.example", "native", false, true, true},
			{"11.0.0.4", "ads.example", "ads", true, false, true},
			{"11.0.0.4", "", "exit", false, true, true},
			{"11.0.0.3", "vpn.example", "", false, false, false}, // Direct takes it before the relay.
			{"14.0.0.1", "native.example", "native", false, true, true},
			{"14.0.0.1", "vpn.example", "vpn", false, true, true},
			{"14.0.0.1", "other.example", "", false, true, true},
		} {
			ip := netip.MustParseAddr(tc.ip)
			rule, blocked, ok := relay.policy.MatchIP(ip, tc.name)
			if rule != tc.rule || blocked != tc.blocked || ok != (tc.ok && ready) || relay.policy.NameDecides(ip) != tc.decides {
				t.Errorf("ready %v, %q at %s: rule %q, blocked %v, ok %v", ready, tc.name, tc.ip, rule, blocked, ok)
			}
		}
	}
	check(false)
	slot := plan.core(time.Now(), nil, nil).Slots[0]
	if err := w.publishSmartDNS(b, plan.slots[0], slot.shown(slot.lists())); err != nil {
		t.Fatal(err)
	}
	check(true)
}

func TestSmartDNSMixedBridge(t *testing.T) {
	tgt := smartTarget(t, "")
	tgt.Rules[0].IPs = []string{"11.0.0.0/24"}
	plan := lanPlan(t, 1, []SlotTarget{tgt})
	w, relay := smartTestWorker(t, plan)
	b := w.dns.bound[smartBridgeKey{tgt.Slot.ID, "br20"}]
	slot := plan.core(time.Now(), nil, nil).Slots[0]
	if err := w.publishSmartDNS(b, plan.slots[0], slot.shown(slot.lists())); err != nil {
		t.Fatal(err)
	}
	rule, ok := relay.policy.Match("proxy.example")
	ipRule, blocked, allow := relay.policy.MatchIP(netip.MustParseAddr("11.0.0.10"), "")
	if !ok || rule != "proxy" || ipRule != rule || blocked || !allow {
		t.Fatal("mixed policy did not use the same verified rule")
	}
	var err error
	b.listener, err = w.dns.server.Listen("lo", 0, false)
	if err != nil {
		t.Fatal(err)
	}
	want := plan.kernel(func(SlotTarget) bool { return false }, true)
	have := observed(w.kernel.render(want))
	spec := w.kernel.render(w.dnsShape(want, have, true))
	mangle := strings.Join(spec.chains[manglePrerouting], "\n")
	setMatch := " -m set --match-set " + ipSetName(b.ipMatcher) + " dst"
	if !strings.Contains(mangle, " -p udp -m udp ! --dport 443"+setMatch+" -j TPROXY") ||
		!strings.Contains(mangle, " -p udp -m udp --dport 443"+setMatch+" -j RETURN") ||
		strings.Contains(mangle, " -p udp"+setMatch+" -j RETURN") ||
		!strings.Contains(mangle, setMatch+" -j DROP") {
		t.Fatalf("mixed mangle did not restrict UDP RETURN to port 443:\n%s", mangle)
	}
	if input := strings.Join(spec.chains[filterInput], "\n"); strings.Count(input, "--ctorigdstport 443") != 1 {
		t.Fatalf("mixed bridge needs one QUIC rejection per source: %s", input)
	}
	nat := strings.Join(spec.chains[natPrerouting], "\n")
	if !strings.Contains(nat, "--match-set "+ipSetName(b.ipMatcher)+" dst -j ACCEPT") ||
		!strings.Contains(nat, "--dport 53 -j REDIRECT") || !strings.Contains(nat, "-d 198.18.0.0/15") {
		t.Fatal(nat)
	}
}

func TestPrivateIPv4MatchesSmartDNSAndRulelist(t *testing.T) {
	all, err := smartdns.CompileIP([]smartdns.IPRule{{ID: "all", Action: smartdns.ActionProxy, CIDRs: []string{"0.0.0.0/0"}}}, smartdns.ActionDirect, nil)
	if err != nil {
		t.Fatal(err)
	}
	wantExcluded := make([]netip.Prefix, 0, len(privateIPv4))
	for _, s := range privateIPv4 {
		p := netip.MustParsePrefix(s)
		wantExcluded = append(wantExcluded, p)
		if _, ok := all.Match(p.Addr()); ok {
			t.Errorf("smartdns.CompileIP did not exclude privateIPv4 %s", p)
		}
		var le rulelist.LineError
		if _, err := rulelist.Parse(p.Addr().String()+"\n", true); !errors.As(err, &le) || le.Fault != rulelist.Private {
			t.Errorf("rulelist.Parse(%s) = %v, want Private", p.Addr(), err)
		}
	}
	// Verify smartdns and rulelist excluded nothing outside privateIPv4 by
	// checking both boundary neighbours of each private range are public.
	for _, p := range wantExcluded {
		prev := p.Masked().Addr().Prev()
		if prev.IsValid() && !slices.ContainsFunc(wantExcluded, func(x netip.Prefix) bool { return x.Contains(prev) }) {
			if _, ok := all.Match(prev); !ok {
				t.Errorf("smartdns.CompileIP unexpectedly excluded %s", prev)
			}
			if _, err := rulelist.Parse(prev.String()+"\n", true); err != nil {
				t.Errorf("rulelist.Parse unexpectedly rejected %s: %v", prev, err)
			}
		}
		last := p.Masked().Addr()
		b := last.As4()
		hostMask := ^uint32(0) >> p.Bits()
		v := uint32(b[0])<<24 | uint32(b[1])<<16 | uint32(b[2])<<8 | uint32(b[3])
		v |= hostMask
		next := netip.AddrFrom4([4]byte{byte(v >> 24), byte(v >> 16), byte(v >> 8), byte(v)}).Next()
		if next.IsValid() && !slices.ContainsFunc(wantExcluded, func(x netip.Prefix) bool { return x.Contains(next) }) {
			if _, ok := all.Match(next); !ok {
				t.Errorf("smartdns.CompileIP unexpectedly excluded %s", next)
			}
			if _, err := rulelist.Parse(next.String()+"\n", true); err != nil {
				t.Errorf("rulelist.Parse unexpectedly rejected %s: %v", next, err)
			}
		}
	}
}

func TestSmartDNSOutputKeepsObservedGuards(t *testing.T) {
	k := &kernel{}
	dns := plumbing{Slot: "dns", bridge: testBinding("br20", "192.168.20.1/24"), domains: true, Allocation: smartTarget(t, "").Slot.Allocation}
	// The core can still be using a previous slot's control ports.
	previous := k.render(kernelWant{slots: []plumbing{labPlumbing(1, true)}, core: true})
	have := previous.chains[filterOutput]
	next := k.render(kernelWant{slots: []plumbing{labPlumbing(2, true), dns}, core: true})
	want := append(slices.Clone(have), next.slotLines["dns"][filterOutput]...)
	got := smartDNSOutput(have, next.chains[filterOutput])
	if !slices.Equal(got, want) || !slices.Equal(smartDNSOutput(got, nil), have) {
		t.Fatalf("bridge change rewrote existing guards: %v", got)
	}
}

func TestSmartDNSBlockOnlySteadyState(t *testing.T) {
	t.Run("no servers", func(t *testing.T) { blockOnlySteadyState(t, nil) })
	t.Run("refused library server", func(t *testing.T) { blockOnlySteadyState(t, lanServers(t)) })
}

func blockOnlyWorker(t *testing.T, servers map[domain.ServerRef]domain.Server) (*Worker, *Plan, kernelSpec) {
	t.Helper()
	fakeLinks(t, nil)
	tgt := smartTarget(t, "192.168.20.2/32")
	tgt.Rules = []RuleTarget{{ID: "block", ListDigest: digestOf("ab"), IPs: []string{"11.0.0.12/32"}, Selection: domain.Blocked()}}
	plan, err := NewPlan(1, []SlotTarget{tgt}, servers, nil)
	if err != nil {
		t.Fatal(err)
	}
	if plan.NeedsCore(time.Now()) != (len(servers) > 0) {
		t.Fatal("unexpected core demand before reading verdicts")
	}
	w, err := Open(Options{DataDir: t.TempDir(), RunDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	w.gates.take(&plan)
	if len(servers) > 0 {
		w.core.judged.Store(book(map[domain.ServerRef]verdict{testRef("srv"): {state: verdictRefused, reason: "bad key"}}))
	}
	m, err := w.dns.compileIPs(tgt, nil)
	if err != nil {
		t.Fatal(err)
	}
	name := ipSetName(m)
	w.dns.bound[smartBridgeKey{tgt.Slot.ID, "br20"}] = &smartBinding{bridge: tgt.Bridges[0], a: tgt.Slot.Allocation, relay: &testSmartRelay{}, ipMatcher: m, flushed: name, flushedAllow: tgt.Slot.Allocation.Ingress.Allow}
	want := plan.kernel(func(SlotTarget) bool { return false }, false)
	want.slots[0].ipMatcher = m
	return w, &plan, w.kernel.render(want)
}

func blockOnlyTools(t *testing.T, spec kernelSpec) func() string {
	t.Helper()
	name := ipSetName(spec.bridges[smartBridgeKey{"dns", "br20"}].ipMatcher)
	return smartDNSTools(t, `case "$*" in
	iptables-save) echo '`+saveOf(spec, "iptables")+`' ;;
	ip6tables-save) echo '`+saveOf(spec, "ip6tables")+`' ;;
	"ip -N rule show") echo '`+smartDNSMarkRule("br20")+`' ;;
	"ip -N route show table 100") echo "2 default dev lo proto 85 scope 254" ;;
	"ipset list -t") echo "Name: `+name+`
References: 9
Number of entries: 1" ;;
	"systemctl show "*) echo "ActiveState=inactive" ;;
	"iptables-restore "*) cat >>"$DNS_LOG"; exit 1 ;;
	"ip -6 -N rule show" | *"route show table 8585") ;;
	*) exit 2 ;;
	esac`)
}

func blockOnlySteadyState(t *testing.T, servers map[domain.ServerRef]domain.Server) {
	w, plan, spec := blockOnlyWorker(t, servers)
	calls := blockOnlyTools(t, spec)
	for range 2 {
		report, err := w.pass(t.Context(), plan)
		if err != nil || len(report.Refused) != len(servers) || len(report.Steps) != 0 || strings.Contains(calls(), "-restore") ||
			len(report.Slots) != 1 || !report.Slots[0].SmartDNS.DNSReady || !report.Slots[0].SmartDNS.ProxyReady ||
			!report.Slots[0].Applied.IsDirect() || !report.Slots[0].Rules["block"].IsBlocked() ||
			report.Slots[0].AppliedDigests["block"] != plan.slots[0].Rules[0].ListDigest {
			t.Fatalf("Block-only pass: %+v, %v\n%s", report, err, calls())
		}
	}
}

func TestSmartDNSFailedMangleWithholdsNotrack(t *testing.T) {
	w, plan, spec := blockOnlyWorker(t, nil)
	spec.chains[manglePrerouting] = nil
	spec.chains[rawPrerouting] = nil
	calls := blockOnlyTools(t, spec)
	_, err := w.pass(t.Context(), plan)
	log := calls()
	if err == nil || !strings.Contains(log, "-j TPROXY") || strings.Contains(log, "-j CT --notrack") {
		t.Fatalf("expected a failed TPROXY write and no untracking: %v\n%s", err, log)
	}
}

func TestSmartDNSRecordingFollowsRouteWithIdenticalRules(t *testing.T) {
	tgt := smartTarget(t, "")
	tgt.Rules = tgt.Rules[2:]
	tgt.Rules[0].IPs = []string{"11.0.0.12/32"}
	w, relay := smartTestWorker(t, lanPlan(t, 1, []SlotTarget{tgt}))
	var got domain.RouteID
	w.dns.options.OnSmartDNSBlock = func(ev smartdns.BlockEvent) { got = ev.RouteID }
	for i, id := range []domain.RouteID{"home", "work"} {
		intent, err := domain.NewIntent("LAN", domain.RouteExit(id), nil)
		if err != nil {
			t.Fatal(err)
		}
		tgt.Slot.Intent = intent
		plan := lanPlan(t, uint64(i+2), []SlotTarget{tgt})
		w.gates.take(plan)
		if err := w.syncSmartDNS(plan, corePlan{}, &view{}, nil, false, true); err != nil {
			t.Fatal(err)
		}
		relay.policy.OnBlock(smartdns.BlockEvent{Domain: "11.0.0.12:443", RuleID: "block"})
		if dns := w.dns.server.Policy(smartdns.Endpoint{Bridge: "br20", Port: 53110}).RouteID; got != id || dns != id {
			t.Fatalf("IP route %q and DNS route %q, want %q", got, dns, id)
		}
	}
}

func TestSmartDNSLocalRevisionDuringCoreOutage(t *testing.T) {
	tgt := smartTarget(t, "")
	tgt.Rules = tgt.Rules[1:]
	plan, err := NewPlan(1, []SlotTarget{tgt}, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	w, relay := smartTestWorker(t, &plan)
	sync := func(p *Plan) {
		t.Helper()
		w.gates.take(p)
		if err := w.syncSmartDNS(p, corePlan{}, &view{}, errors.New("unreadable core"), false, true); err != nil {
			t.Fatal(err)
		}
	}
	sync(&plan)
	if !relay.policy.ProxyReady || plan.NeedsCore(time.Now()) {
		t.Fatal("local policy was not verified independently")
	}
	tgt.Rules[0].Selection = domain.Blocked()
	next, err := NewPlan(2, []SlotTarget{tgt}, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	sync(&next)
	m := w.dns.server.Policy(smartdns.Endpoint{Bridge: "br20", Port: 53110}).Matcher
	if hit, ok := m.Match("native.example"); !ok || hit.Action != smartdns.ActionBlock || !relay.policy.ProxyReady {
		t.Fatal("local change waited on Xray")
	}
	tgt.Rules[0].Selection = domain.Closed(domain.NoUsableServer)
	down, err := NewPlan(3, []SlotTarget{tgt}, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	sync(&down)
	if !down.NeedsCore(time.Now()) || relay.policy.ProxyReady {
		t.Fatal("unavailable Proxy rule bypassed verification")
	}
}

func TestSmartDNSFlushRearmsOnDriftAndToggle(t *testing.T) {
	tgt := smartTarget(t, "")
	tgt.Rules = []RuleTarget{{ID: "block", ListDigest: digestOf("aa"), IPs: []string{"11.0.0.10/32"}, Selection: domain.Blocked()}}
	plan, err := NewPlan(1, []SlotTarget{tgt}, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	w, err := Open(Options{DataDir: t.TempDir(), RunDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	w.gates.take(&plan)
	relay := &testSmartRelay{}
	b := &smartBinding{bridge: tgt.Bridges[0], a: tgt.Slot.Allocation, relay: relay}
	w.dns.ips[tgt.Slot.ID], err = w.dns.compileIPs(tgt, nil)
	if err != nil {
		t.Fatal(err)
	}
	w.dns.bound[smartBridgeKey{tgt.Slot.ID, "br20"}] = b
	if err := w.publishSmartDNS(b, plan.slots[0], unclaimed); err != nil {
		t.Fatal(err)
	}
	setA := ipSetName(b.ipMatcher)
	b.flushed = setA

	// Trigger 1: nat drift observed in flushIPs clears b.flushed so repair flushes conntrack.
	base := plan.kernel(func(SlotTarget) bool { return false }, false)
	spec := w.kernel.render(w.dnsShape(base, kernelObs{rules: []string{smartDNSMarkRule("br20")}, routes: []string{localRoute}}, true))
	drifted := observed(spec)
	drifted.ipsets = ipSetHeaders{setA: {6, len(b.ipMatcher.CandidateCIDRs())}}
	delete(drifted.chains, natPrerouting)
	if err := w.dns.flushIPs(drifted); err != nil {
		t.Fatal(err)
	}
	if b.flushed != "" {
		t.Fatalf("nat drift did not clear flushed marker: %q", b.flushed)
	}

	// Trigger 2: A -> B -> A toggle clears b.flushed even before flushIPs runs for B.
	b.flushed = setA
	tgtB := tgt
	tgtB.Rules = []RuleTarget{{ID: "block", ListDigest: digestOf("bb"), IPs: []string{"11.0.0.20/32"}, Selection: domain.Blocked()}}
	planB, err := NewPlan(2, []SlotTarget{tgtB}, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	w.gates.take(&planB)
	w.dns.ips[tgt.Slot.ID], err = w.dns.compileIPs(tgtB, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := w.publishSmartDNS(b, planB.slots[0], unclaimed); err != nil {
		t.Fatal(err)
	}
	if b.flushed != "" {
		t.Fatalf("set change A -> B did not clear flushed marker: %q", b.flushed)
	}
	w.gates.take(&plan)
	w.dns.ips[tgt.Slot.ID], err = w.dns.compileIPs(tgt, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := w.publishSmartDNS(b, plan.slots[0], unclaimed); err != nil {
		t.Fatal(err)
	}
	if b.flushed != "" {
		t.Fatalf("toggle back to A kept stale flushed marker: %q", b.flushed)
	}
}

func TestSmartDNSDefaultAdmission(t *testing.T) {
	tgt := smartTarget(t, "")
	tgt.Selection, tgt.Rules = domain.Serving(testRef("srv")), nil
	plan := lanPlan(t, 1, []SlotTarget{tgt})
	w, relay := smartTestWorker(t, plan)
	v := &view{}
	publish := func(cp corePlan) slotShown {
		t.Helper()
		if len(cp.Slots) != 1 || !cp.Slots[0].DefaultUser || len(cp.Slots[0].users()) != 1 {
			t.Fatalf("lost default user: %+v", cp)
		}
		s := cp.Slots[0]
		shown := s.shown(s.lists())
		v.hear(goodRead{obs: coreObservation{Running: true, Epoch: "core", Applied: map[domain.SlotID]slotShown{s.ID: shown}}})
		if err := w.syncSmartDNS(plan, cp, v, nil, true, true); err != nil {
			t.Fatal(err)
		}
		return shown
	}
	ready := plan.core(time.Now(), nil, nil)
	shown := publish(ready)
	if shown.routes[""] != tgt.Selection || !relay.policy.ProxyReady {
		t.Fatal("default was not verified")
	}
	addr := netip.MustParseAddr("11.0.0.10")
	if rule, block, ok := relay.policy.MatchIP(addr, ""); rule != "" || block || !ok {
		t.Fatalf("default admission %q, block %v, ok %v", rule, block, ok)
	}
	waiting := plan.core(time.Now(), nil, book(map[domain.ServerRef]verdict{testRef("srv"): {state: verdictPending}}))
	if shown := publish(waiting); !shown.routes[""].IsDownBlocked() || relay.policy.ProxyReady {
		t.Fatal("pending default was accepted as a verified drop")
	}
	for _, down := range []domain.Selection{domain.Closed(domain.NoUsableServer), domain.DownBlocked(domain.NoUsableServer)} {
		tgt.Selection = down
		next, err := NewPlan(2, []SlotTarget{tgt}, nil, nil)
		if err != nil {
			t.Fatal(err)
		}
		plan = &next
		w.gates.take(plan)
		shown := publish(plan.core(time.Now(), nil, nil))
		if !relay.policy.ProxyReady || !plan.slots[0].smartApplied(shown).routes[""].IsDownBlocked() {
			t.Fatalf("down default lost its provisioned drop: %+v", shown)
		}
		if _, blocked, allow := relay.policy.MatchIP(addr, ""); blocked || allow {
			t.Fatal("down default admitted traffic or counted a policy block")
		}
	}
}

func TestSmartDNSMirrorProjectionAndGuards(t *testing.T) {
	tgt := smartTarget(t, "")
	direct := RuleTarget{ID: "direct", ListDigest: digestOf("11"), Selection: domain.Direct(), Domains: []string{"full:mirror.example"}}
	block := RuleTarget{ID: "block", ListDigest: digestOf("22"), Selection: domain.Blocked(), IPs: []string{"11.0.0.0/24"}}
	tgt.Rules = []RuleTarget{block, direct}
	if len(tgt.projectSmartDNS().core) != 0 {
		t.Fatal("an earlier IP rule triggered mirroring")
	}
	tgt.Rules = []RuleTarget{direct, block}
	plan, err := NewPlan(1, []SlotTarget{tgt}, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	w, relay := smartTestWorker(t, &plan)
	cp := plan.core(time.Now(), nil, nil)
	if !cp.needsDirect() || len(cp.Slots) != 1 || len(cp.installed()) != 0 {
		t.Fatal("mirror did not provision a guarded WAN-only core")
	}
	slot := cp.Slots[0]
	shown := slot.shown(slot.lists())
	if _, ok := shown.routes[""]; ok || len(shown.routes) != 1 || !shown.routes["direct"].IsDirect() {
		t.Fatalf("anonymous drop leaked into user routes: %+v", shown.routes)
	}
	v := &view{}
	v.hear(goodRead{obs: coreObservation{Running: true, Applied: map[domain.SlotID]slotShown{slot.ID: shown}}})
	want := w.kernel.render(plan.kernel(func(SlotTarget) bool { return false }, true))
	for _, missing := range []chainRef{filterOutput, {}, filterOutput6, {}} {
		have := observed(want)
		have.chainsRead = true
		delete(have.jumps, missing)
		if err := w.syncSmartDNS(&plan, cp, v, nil, true, guarded(want, have)); err != nil {
			t.Fatal(err)
		}
		if relay.policy.ProxyReady != (missing == (chainRef{})) {
			t.Fatalf("admission with missing guard %v: %+v", missing, relay.policy)
		}
		if relay.policy.ProxyReady {
			if rule, ok := relay.policy.Match("mirror.example"); rule != "direct" || !ok {
				t.Fatalf("mirror admission %q %v", rule, ok)
			}
		}
	}
	policy := w.dns.server.Policy(smartdns.Endpoint{Bridge: "br20", Port: 53110})
	if hit, ok := policy.Matcher.Match("mirror.example"); !ok || !hit.Mirror || hit.Action != smartdns.ActionDirect ||
		!policy.PassThrough(netip.MustParseAddr("10.0.10.50")) || policy.PassThrough(netip.MustParseAddr("11.0.0.10")) {
		t.Fatal("DNS and relay projection differ")
	}
	if result := plan.slots[0].smartApplied(shown); !result.routes[""].IsDirect() || !result.routes["block"].IsBlocked() || len(shown.routes) != 1 {
		t.Fatalf("local and verified decisions: %+v", result)
	}
}

func TestSmartDNSDefaultExclusions(t *testing.T) {
	d := newSmartRuntime(Options{})
	tgt := smartTarget(t, "")
	tgt.Selection, tgt.Rules = domain.Blocked(), nil
	addrs := map[string][]netip.Prefix{
		"br21":   {netip.MustParsePrefix("203.0.113.1/24")},
		"wan0":   {netip.MustParsePrefix("11.0.0.1/24")},
		"wgclt0": {netip.MustParsePrefix("12.1.2.3/32")},
	}
	m, err := d.compileIPs(tgt, addrs)
	if err != nil {
		t.Fatal(err)
	}
	for _, ip := range []string{"203.0.113.55", "11.0.0.1", "12.1.2.3"} {
		if _, hit := m.Match(netip.MustParseAddr(ip)); hit {
			t.Errorf("intercepted %s", ip)
		}
	}
	tgt.Rules = []RuleTarget{{ID: "dns", ListDigest: digestOf("ac"), Domains: []string{"full:test.example"}, Selection: domain.Blocked()}}
	next, err := d.compileIPs(tgt, addrs)
	if err != nil {
		t.Fatal(err)
	}
	addr := netip.MustParseAddr("11.0.0.10")
	if hit, ok := next.Match(addr); !ok || hit.RuleIndex != 1 || hit.RuleID != "" || hit.Action != smartdns.ActionBlock ||
		m == next || ipSetName(m) != ipSetName(next) {
		t.Fatalf("default index, WAN subnet or digest changed incorrectly: %+v", hit)
	}
}

func TestSmartDNSMirrorWithHostSlotStaysGuarded(t *testing.T) {
	// Regression for Review U1 B1: when a Host slot has non-empty owners,
	// base must receive owners before checking OUTPUT guards for mirrored Direct.
	host := SlotTarget{
		Slot:      domain.Slot{ID: "gateway", Allocation: domain.HostAllocation()},
		Selection: domain.Direct(),
	}
	mirror := smartTarget(t, "")
	mirror.Rules = []RuleTarget{
		{ID: "direct", ListDigest: digestOf("11"), Selection: domain.Direct(), Domains: []string{"full:mirror.example"}},
		{ID: "block", ListDigest: digestOf("22"), Selection: domain.Blocked(), IPs: []string{"11.0.0.0/24"}},
	}
	plan, err := NewPlan(1, []SlotTarget{host, mirror}, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	w, relay := smartTestWorker(t, &plan)
	cp := plan.core(time.Now(), nil, nil)
	slot := cp.Slots[0]
	for _, s := range cp.Slots {
		if s.ID == mirror.Slot.ID {
			slot = s
		}
	}
	shown := slot.shown(slot.lists())
	v := &view{}
	v.hear(goodRead{obs: coreObservation{Running: true, Applied: map[domain.SlotID]slotShown{slot.ID: shown}}})

	owners := hostOwners{uids: []uint32{999}}
	base := plan.kernel(func(SlotTarget) bool { return false }, true)
	// Converged kernel state includes host owner REJECT rules in filterOutput6.
	convergedWant := base
	convergedWant.owners = owners
	converged := observed(w.kernel.render(convergedWant))
	converged.chainsRead = true

	// Publish once with converged guards.
	if err := w.syncSmartDNS(&plan, cp, v, nil, true, true); err != nil {
		t.Fatal(err)
	}
	if !relay.policy.ProxyReady {
		t.Fatal("expected initial ProxyReady=true")
	}
	// Simulate the pre-pass guard check in Worker.pass with owners populated on base.
	base.local, base.owners = converged.local, owners
	guards := guarded(w.kernel.render(w.dnsShape(base, converged, false)), converged)
	if !guards {
		t.Fatal("OUTPUT guards read false when Host slot has non-empty owners")
	}
	if err := w.syncSmartDNS(&plan, cp, v, nil, false, guards); err != nil {
		t.Fatal(err)
	}
	if !relay.policy.ProxyReady {
		t.Fatal("steady-state syncSmartDNS suspended mirrored Direct bridge alongside Host slot")
	}
}

func TestSmartDNSDirectOnlyIPRulesAreInert(t *testing.T) {
	tgt := smartTarget(t, "")
	tgt.Selection = domain.Direct()
	tgt.Rules = []RuleTarget{{ID: "direct", ListDigest: digestOf("33"), IPs: []string{"11.0.0.10/32"}, Selection: domain.Direct()}}
	plan, err := NewPlan(1, []SlotTarget{tgt}, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if !tgt.inert() {
		t.Fatal("Direct-default route with Direct-only IP rules must be inert")
	}
	want := plan.kernel(func(SlotTarget) bool { return false }, false)
	if len(want.slots) != 1 || want.slots[0].ips || want.slots[0].domains {
		t.Fatalf("inert slot requested kernel plumbing: %+v", want.slots)
	}
	w, err := Open(Options{DataDir: t.TempDir(), RunDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	spec := w.kernel.render(want)
	if spec.checkIPs {
		t.Fatal("inert Direct-only IP bridge enabled spec.checkIPs")
	}
	have := kernelObs{chainsRead: true, ipsetErr: errors.New("ipset unavailable")}
	status, code := w.smartStatus(tgt, have)
	if code != "" || status.IPEnabled || !status.DNSReady || !status.ProxyReady {
		t.Fatalf("inert bridge status=%+v code=%q, want ready without IPEnabled", status, code)
	}
	rawOnly := kernelObs{
		chains: map[chainRef][]string{
			rawOutput: {"-A sidegate-output -p udp " + markMatch(flowMark(tgt.Slot.Allocation)) + " -j CT --notrack"},
		},
	}
	if !rawOnly.hasSmartDNS(tgt.Slot.Allocation) {
		t.Fatal("hasSmartDNS missed slot-level raw OUTPUT notrack rule")
	}
	if rawOnly.hasInterception(tgt.Slot.Allocation, "br20") {
		t.Fatal("hasInterception must remain bridge-scoped")
	}
}

func TestSmartDNSAllowEditEvictsOnlyNewIPSetClients(t *testing.T) {
	w, _, _ := blockOnlyWorker(t, nil)
	b := w.dns.bound[smartBridgeKey{"dns", "br20"}]
	b.a.Ingress.Allow = "192.168.20.2/32,192.168.20.3/32"
	spec := w.kernel.render(kernelWant{slots: []plumbing{{Slot: "dns", Allocation: b.a, bridge: b.bridge, ipMatcher: b.ipMatcher, ips: true}}})
	have := observed(spec)
	have.ipsets = ipSetHeaders{ipSetName(b.ipMatcher): {9, 1}}
	checked := false
	err := w.dns.flushIPv4(have, func(family uint8, match netdiag.ConntrackMatcher) (int, error) {
		checked = true
		for _, src := range []string{"192.168.20.2", "192.168.20.3", "192.168.20.4"} {
			entry := netdiag.ConntrackEntry{Orig: netdiag.ConntrackTuple{SrcIP: netip.MustParseAddr(src), DstIP: netip.MustParseAddr("11.0.0.12")}}
			if family != netdiag.AFInet || match(entry) != (src == "192.168.20.3") {
				t.Fatalf("unexpected conntrack sweep for %s", src)
			}
		}
		return 1, nil
	})
	if err != nil || !checked || b.flushedAllow != b.a.Ingress.Allow {
		t.Fatalf("allow edit sweep: %v, flushed %q", err, b.flushedAllow)
	}
}

func TestSmartDNSFailedIPv4FlushGatesBridgeUntilRetry(t *testing.T) {
	w, plan, spec := blockOnlyWorker(t, nil)
	b := w.dns.bound[smartBridgeKey{"dns", "br20"}]
	b.flushed = ""
	have := observed(spec)
	have.ipsets = ipSetHeaders{ipSetName(b.ipMatcher): {9, 1}}
	remove := func(family uint8, match netdiag.ConntrackMatcher) (int, error) {
		if family != netdiag.AFInet || match == nil {
			t.Fatal("expected scoped IPv4 sweep")
		}
		return 0, syscall.EPERM
	}
	if err := w.dns.flushIPv4(have, remove); !errors.Is(err, syscall.EPERM) {
		t.Fatalf("flush: %v", err)
	}
	if s, code := w.smartStatus(plan.slots[0], have); code != ErrorCodeSmartDNSRouting || s.DNSReady || s.ProxyReady || w.dns.cleanupPending(have, smartBridgeKey{"dns", "br21"}, b.a.Ingress) {
		t.Fatalf("after failed sweep: %s %+v", code, s)
	}
	if err := w.dns.flushIPv4(have, func(uint8, netdiag.ConntrackMatcher) (int, error) { return 0, nil }); err != nil {
		t.Fatal(err)
	}
	if s, code := w.smartStatus(plan.slots[0], have); code != "" || !s.DNSReady {
		t.Fatalf("after retry: %s %+v", code, s)
	}
}

func TestSmartDNSFailOpenResumesCleanup(t *testing.T) {
	v4 := dnsTarget{bridge: "br20", proto: "udp", dst: netip.MustParseAddr("192.168.20.1"), src: netip.MustParsePrefix("192.168.20.2/32"), port: 53110}
	v6 := dnsTarget{bridge: "br20", proto: "tcp", port: 53110}
	nat4, _ := v4.rules()
	nat6, _ := v6.rules()
	orig := netdiag.ConntrackTuple{SrcIP: v4.src.Addr(), SrcPort: 40000, DstIP: v4.dst, DstPort: 53, Proto: syscall.IPPROTO_UDP}
	reply := netdiag.ConntrackTuple{SrcIP: v4.dst, SrcPort: v4.port, DstIP: orig.SrcIP, DstPort: orig.SrcPort, Proto: orig.Proto}
	old := interfaceAddrs
	interfaceAddrs = func() (map[string][]netip.Prefix, error) {
		return map[string][]netip.Prefix{"br20": {netip.MustParsePrefix("192.168.20.1/24"), netip.MustParsePrefix("fd20::1/64")}}, nil
	}
	t.Cleanup(func() { interfaceAddrs = old })

	for _, retry := range []string{"backoff", "hook", "worker", "teardown"} {
		t.Run(retry, func(t *testing.T) {
			dir := t.TempDir()
			lock := filepath.Join(dir, "xtables.lock")
			fakeLinks(t, nil)
			calls := smartDNSTools(t, `case "$1" in
			iptables-save|ip6tables-save)
				[ ! -f "$DNS_LOG.$1" ] || exit 0
				echo '*nat
:sidegate-prerouting - [0:0]
-A PREROUTING -j sidegate-prerouting'
				if [ "$1" = iptables-save ]; then echo '`+nat4+`'; else echo '`+nat6+`'; fi
				echo COMMIT ;;
			iptables-restore|ip6tables-restore) cat >>"$DNS_LOG"; touch "$DNS_LOG.${1%-restore}-save" ;;
			systemctl) echo ActiveState=inactive ;;
			esac`)
			failed := errors.New("interrupted dump")
			attempts, done6 := 0, 0
			remove := func(family uint8, match netdiag.ConntrackMatcher) (int, error) {
				if family == netdiag.AFInet6 {
					done6++
					return 0, nil
				}
				if !match(netdiag.ConntrackEntry{Orig: orig, Reply: reply}) {
					t.Fatal("lost stale DNS mapping")
				}
				attempts++
				if attempts == 1 || retry != "backoff" && attempts <= 3 {
					return 0, failed
				}
				return 1, nil
			}
			hook := func() error {
				k := kernel{transitions: newDNSTransitions(dir)}
				k.transitions.remove = remove
				return k.failOpenAfterLock(t.Context(), lock, time.Second)
			}
			path := newDNSTransitions(dir).path
			err := hook()
			if retry == "backoff" {
				if err != nil || attempts != 2 {
					t.Fatalf("backoff: attempts=%d err=%v", attempts, err)
				}
			} else {
				if !errors.Is(err, failed) || attempts != 3 {
					t.Fatalf("first hook: attempts=%d err=%v\n%s", attempts, err, calls())
				}
				if data, err := os.ReadFile(path); err != nil || string(data) != nat4+"\n" {
					t.Fatalf("pending targets: %q, %v", data, err)
				}
				if retry == "hook" {
					err = hook()
				} else {
					w, openErr := Open(Options{RunDir: dir, DataDir: t.TempDir(), Teardown: retry == "teardown"})
					if openErr != nil {
						t.Fatal(openErr)
					}
					w.kernel.transitions.remove = remove
					plan := &Plan{}
					w.gates.take(plan)
					_, err = w.pass(t.Context(), plan)
				}
				if err != nil || attempts != 4 {
					t.Fatalf("retry: attempts=%d err=%v\n%s", attempts, err, calls())
				}
			}
			if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) || done6 != 1 || strings.Count(calls(), "-restore ") != 2 {
				t.Fatalf("cleanup file=%v IPv6 sweeps=%d\n%s", err, done6, calls())
			}
		})
	}
}

func sharedTargets(t *testing.T) (SlotTarget, SlotTarget) {
	t.Helper()
	a, b := smartTarget(t, "192.168.20.2/32"), smartTarget(t, "192.168.20.3/32")
	b.Slot.ID = "other"
	var err error
	b.Slot.Allocation, err = domain.AllocateSmartDNS([]domain.Allocation{a.Slot.Allocation}, b.Slot.Allocation.Ingress, 0)
	if err != nil {
		t.Fatal(err)
	}
	return a, b
}

func TestSmartDNSSharedPlumbing(t *testing.T) {
	a, b := sharedTargets(t)
	k := &kernel{}
	plan := lanPlan(t, 1, []SlotTarget{a, b})
	want := plan.kernel(func(SlotTarget) bool { return true }, false)
	spec := k.render(want)
	have := observed(spec)
	have.chainsRead = true
	if !ready(spec, have, "dns") || !ready(spec, have, "other") || !slices.Equal(spec.rules, []string{smartDNSGuardRule(), smartDNSMarkRule("br20")}) {
		t.Fatal("shared routing", spec.rules)
	}
	for _, ref := range smartServiceChains {
		if strings.Count(strings.Join(spec.chains[ref], "\n"), smartServiceReturn("br20")) != 1 {
			t.Fatal(ref, spec.chains[ref])
		}
	}
	first := spec.bridges[smartBridgeKey{"dns", "br20"}]
	second := spec.bridges[smartBridgeKey{"other", "br20"}]
	have.chains[manglePrerouting] = slices.DeleteFunc(have.chains[manglePrerouting], func(line string) bool { return slices.Contains(first.runs[manglePrerouting], line) })
	spec.deferSmartNotrack(have)
	if ready(spec, have, "dns") || !ready(spec, have, "other") || !slices.Contains(spec.chains[rawPrerouting], smartServiceReturn("br20")) || !containsRun(spec.chains[rawPrerouting], second.runs[rawPrerouting]) || containsRun(spec.chains[rawPrerouting], first.runs[rawPrerouting]) {
		t.Fatal("deferred sibling notrack")
	}
	deleteService := observed(spec)
	deleteService.chains[natPrerouting] = deleteService.chains[natPrerouting][1:]
	if ready(spec, deleteService, "other") {
		t.Fatal("missing service return")
	}
	only := k.render(kernelWant{slots: want.slots[1:]})
	after := observed(only)
	after.chainsRead = true
	if after.holds(a.Slot.Allocation) || !after.holds(b.Slot.Allocation) || !slices.Contains(after.rules, smartDNSMarkRule("br20")) {
		t.Fatal("removal ownership", after.rules)
	}
	a.Rules = nil
	w := Worker{dns: newSmartRuntime(Options{})}
	w.dns.bound[smartBridgeKey{"other", "br20"}] = &smartBinding{ipMatcher: testIPMatcher(t, "11.0.0.0/24")}
	if status, code := w.smartStatus(a, after); code != "" || !status.DNSReady || !status.ProxyReady {
		t.Fatalf("inert sibling %+v %s", status, code)
	}
	if !w.dns.cleanupPending(after, smartBridgeKey{"other", "br20"}, b.Slot.Allocation.Ingress) {
		t.Fatal("lost pending cleanup")
	}
	want.slots[0].fence = true
	want.slots[1].ipMatcher = testIPMatcher(t, "11.0.0.0/24")
	fenced := k.render(want)
	changes := fenceWrites(fenced, after)
	if len(changes) != 1 || strings.Contains(changes[0].text, "--match-set") || !strings.Contains(changes[0].text, strings.Join(second.runs[manglePrerouting], "\n")) {
		t.Fatal("fence imported sibling revision", changes)
	}
	previous := smartFence("br20", b.Slot.Allocation.Ingress, nil)
	after.chains[manglePrerouting] = previous
	changes = fenceWrites(fenced, after)
	if len(changes) != 1 || strings.Contains(changes[0].text, "--match-set") || !strings.Contains(changes[0].text, strings.Join(previous, "\n")) {
		t.Fatal("lost sibling fence while preparing its set", changes)
	}
	for _, line := range fenced.bridges[smartBridgeKey{"dns", "br20"}].runs[manglePrerouting] {
		if !strings.Contains(line, " -s 192.168.20.2/32 ") {
			t.Fatal("unscoped fence", line)
		}
	}
}

func TestSmartDNSFenceSamePortOnDifferentBridges(t *testing.T) {
	a, b := sharedTargets(t)
	for _, s := range []*SlotTarget{&a, &b} {
		s.Slot.Allocation.Ingress.Interfaces = "br20,br21"
		s.Bridges = append(s.Bridges, testBinding("br21", "192.168.21.1/24"))
	}
	k := &kernel{}
	plan := lanPlan(t, 1, []SlotTarget{a, b})
	want := plan.kernel(func(SlotTarget) bool { return true }, false)
	active := k.render(want)
	have := observed(active)
	have.chainsRead = true
	// Each port is healthy on one bridge and fenced on the other.
	for i, p := range want.slots {
		want.slots[i].fence = (p.Slot == a.Slot.ID) == (p.bridge.Bridge == "br20")
	}
	fenced := k.render(want)
	changes := fenceWrites(fenced, have)
	if len(changes) != 1 {
		t.Fatalf("expected one mangle restore, got %v", changes)
	}
	for key, p := range active.bridges {
		for _, line := range p.runs[manglePrerouting] {
			if strings.Contains(changes[0].text, line) == fenced.bridges[key].fence {
				t.Fatalf("wrong TPROXY rule for %v: %s", key, line)
			}
		}
	}
}

func TestSmartDNSAllowEditBeforeVerification(t *testing.T) {
	a, _ := sharedTargets(t)
	p := lanPlan(t, 1, []SlotTarget{a})
	w, relay := smartTestWorker(t, p)
	b := w.dns.bound[smartBridgeKey{"dns", "br20"}]
	a.Slot.Allocation.Ingress.Allow = "192.168.20.4/32"
	if !b.matches(a.Slot.Allocation) {
		t.Fatal("allow edit would close the listener")
	}
	if err := w.updateSmartBinding(b, a, a.Bridges[0]); err != nil || relay.policy.Allow != a.Slot.Allocation.Ingress.Allow {
		t.Fatalf("stale relay policy %+v %v", relay.policy, err)
	}
}

func TestSmartDNSDeferNotrackWithOmittedDNS(t *testing.T) {
	a, _ := sharedTargets(t)
	a.Rules = append(a.Rules, RuleTarget{ID: "ip", ListDigest: digestOf("ab"), IPs: []string{"11.0.0.0/24"}, Selection: domain.Serving(testRef("srv"))})
	k := &kernel{}
	want := lanPlan(t, 1, []SlotTarget{a}).kernel(func(SlotTarget) bool { return true }, false)
	want.slots[0].omitDNS = true
	want.slots[0].ipMatcher = testIPMatcher(t, "11.0.0.0/24")
	spec := k.render(want)
	have := observed(spec)
	spec.deferSmartNotrack(have)
	if len(spec.chains[rawPrerouting]) == 0 {
		t.Fatal("deferSmartNotrack dropped raw CT --notrack when omitDNS hid service return")
	}
}

func TestSmartDNSFenceReleasesRemovedClientMatchSet(t *testing.T) {
	a, b := sharedTargets(t)
	a.Slot.Allocation.Ingress.Allow = "192.168.20.2/32,192.168.20.4/32"
	a.Rules = append(a.Rules, RuleTarget{ID: "ip", ListDigest: digestOf("ab"), IPs: []string{"11.0.0.0/24"}, Selection: domain.Serving(testRef("srv"))})
	b.Rules = append(b.Rules, RuleTarget{ID: "ip", ListDigest: digestOf("cd"), IPs: []string{"12.0.0.0/24"}, Selection: domain.Serving(testRef("srv"))})
	k := &kernel{}
	prev := lanPlan(t, 1, []SlotTarget{a, b}).kernel(func(SlotTarget) bool { return true }, false)
	prev.slots[0].ipMatcher = testIPMatcher(t, "11.0.0.0/24")
	prev.slots[1].ipMatcher = testIPMatcher(t, "12.0.0.0/24")
	have := observed(k.render(prev))
	have.chainsRead = true

	// Remove 192.168.20.4/32 from slot a while slot a is fenced and slot b stays live.
	a.Slot.Allocation.Ingress.Allow = "192.168.20.2/32"
	next := lanPlan(t, 2, []SlotTarget{a, b}).kernel(func(SlotTarget) bool { return true }, false)
	next.slots[0].fence = true
	next.slots[0].ipMatcher = prev.slots[0].ipMatcher
	next.slots[1].ipMatcher = prev.slots[1].ipMatcher
	changes := fenceWrites(k.render(next), have)
	if len(changes) != 1 {
		t.Fatalf("expected one mangle restore, got %v", changes)
	}
	if strings.Contains(changes[0].text, "192.168.20.4/32") {
		t.Fatalf("removed client kept stale match-set drop/return:\n%s", changes[0].text)
	}
	if !strings.Contains(changes[0].text, "192.168.20.3/32") || !strings.Contains(changes[0].text, ipSetName(prev.slots[1].ipMatcher)) {
		t.Fatalf("healthy sibling match-set lost:\n%s", changes[0].text)
	}
}
