package runtime

import (
	"errors"
	"net/netip"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"

	"sidegate/internal/domain"
	"sidegate/internal/ingress"
	"sidegate/internal/netdiag"
	"sidegate/internal/smartdns"
)

func smartTarget(t *testing.T, allow string) SlotTarget {
	t.Helper()
	a, err := domain.AllocateSmartDNS(nil, domain.Ingress{Kind: domain.IngressSmartDNS, Interface: "br20", Address: netip.MustParseAddr("192.168.20.1"), Allow: allow}, domain.FirstListenerOrdinal)
	if err != nil {
		t.Fatal(err)
	}
	return SlotTarget{Slot: domain.Slot{ID: "dns", Allocation: a}, Selection: domain.Blocked(), Rules: []RuleTarget{
		ruleOn("proxy", "ab", domain.Serving(testRef("srv"))), ruleOn("native", "cd", domain.Direct()), ruleOn("block", "ef", domain.Blocked()),
		{ID: "cidr", ListDigest: digestOf("11"), IPs: []string{"1.1.1.1/32"}, Selection: domain.Serving(testRef("srv"))},
	}}
}

func TestSmartDNSPlan(t *testing.T) {
	target := smartTarget(t, "")
	servers := lanServers(t)
	plan, err := NewPlan(1, []SlotTarget{target}, servers, nil)
	if err != nil {
		t.Fatal(err)
	}
	cp := plan.core(time.Now(), nil, nil)
	s := cp.Slots[0]
	if !s.SmartDNS || !s.Listener || s.Port != 0 || s.Mark != 0 || s.Selection != domain.Blocked() || cp.needsDirect() || len(s.Rules) != 1 || s.Rules[0].ID != "proxy" || len(s.Rules[0].Domains)+len(s.Rules[0].IPs) != 0 {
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
		"direct":      func(t *SlotTarget) { t.Selection = domain.Direct() },
		"no domains":  func(t *SlotTarget) { t.Rules = t.Rules[3:] },
	} {
		bad := target
		edit(&bad)
		if _, err := NewPlan(1, []SlotTarget{bad}, servers, nil); err == nil {
			t.Errorf("accepted bad %s", name)
		}
	}
	for _, port := range []uint16{target.Slot.Allocation.DNSPort, target.Slot.Allocation.TPROXYPort, domain.SmartDNSRejectUDPPort} {
		lan := lanTarget(lanSlot("proxy", 11, port, ""), domain.Direct())
		lan.Slot.Allocation.Ingress.Interface = "br20"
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
				want := kernelWant{slots: []plumbing{{Slot: "dns", Allocation: a, Open: open}}, core: true, ipv6NAT: ipv6}
				spec := k.render(want)
				if len(spec.links) != 0 || len(spec.chains[rawPrerouting]) != 0 || len(spec.chains[mangleOutput]) != 0 ||
					!slices.Equal(spec.rules, []string{markRule(), smartDNSGuardRule()}) || !slices.Equal(spec.routes, []string{localRoute}) || strings.Contains(strings.Join(spec.chains[filterOutput], " "), "53210") {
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
				for _, ref := range []chainRef{natPrerouting, manglePrerouting} {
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
						manglePrerouting: {pre + " -p tcp -j TPROXY --on-port 53210 --on-ip 192.168.20.1 --tproxy-mark 0x169/0xffffffff"},
						natPrerouting:    {pre + " -p tcp -j ACCEPT", pre + " -p udp -j REDIRECT --to-ports 53299"},
						filterInput:      {in + " -p tcp -m iprange --dst-range 198.18.1.0-198.19.255.254 -m mark --mark 0x169 -j ACCEPT", in + " -p udp -m udp --dport 53299 -m conntrack --ctorigdst 198.18.0.0/15 --ctdir ORIGINAL -j REJECT --reject-with icmp-port-unreachable"},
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
		ours, foreign := sortRules(rules, map[string]netip.Prefix{link: {}}, nil)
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
	want := kernelWant{slots: []plumbing{{Slot: "dns", Allocation: tgt.Slot.Allocation, Open: true}, labPlumbing(1, true)}}
	have := observed(w.kernel.render(want))
	have.dns.overlap = true
	spec := w.kernel.render(w.dnsShape(want, have, false))
	if _, code := w.smartStatus(tgt, have); code != ErrorCodeSmartDNSOverlap || len(spec.chains[natPrerouting]) != 0 || !spec.links["pxa1"].up || !ready(spec, observed(spec), "slot1") {
		t.Fatal("overlap did not isolate Smart DNS")
	}
	plan := Plan{removals: []domain.Slot{tgt.Slot}}
	retired := plan.kernel(func(SlotTarget) bool { return false }, false)
	if !slices.Equal(w.kernel.render(retired).rules, []string{smartDNSGuardRule()}) || len(retired.retired) != 0 {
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
}

func (r *testSmartRelay) SetPolicy(p ingress.SmartDNSPolicy) error {
	r.policy = p
	return nil
}

func TestSmartDNSMatcherFollowsVerifiedRevision(t *testing.T) {
	tgt := smartTarget(t, "192.168.20.2/32")
	id, a := tgt.Slot.ID, tgt.Slot.Allocation
	plan := lanPlan(t, 1, []SlotTarget{tgt})
	cp := plan.core(time.Now(), nil, nil)
	slot := cp.Slots[0]
	v := &view{}
	w, err := Open(Options{DataDir: t.TempDir(), RunDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	w.gates.take(plan)
	if err := w.dns.start(); err != nil {
		t.Fatal(err)
	}
	defer w.dns.pool.Close()
	defer w.dns.server.Close()
	relay := &testSmartRelay{}
	w.dns.bound[id] = &smartBinding{a: a, relay: relay}
	publish := func(err error) *smartdns.Matcher {
		t.Helper()
		if err := w.syncSmartDNS(plan, cp, v, err, true); err != nil {
			t.Fatal(err)
		}
		return w.dns.server.Policy(a.Ingress.Interface).Matcher
	}
	read := func(s coreSlot) {
		v.hear(goodRead{obs: coreObservation{Running: true, Epoch: "core1", Applied: map[domain.SlotID]slotShown{id: s.shown(s.lists())}}})
	}
	if publish(nil) != nil || relay.policy.ProxyReady {
		t.Fatal("unverified policy published")
	}
	read(slot)
	old := publish(nil)
	for name, action := range map[string]smartdns.Action{"proxy.example": smartdns.ActionProxy, "native.example": smartdns.ActionDirect, "block.example": smartdns.ActionBlock} {
		if hit, ok := old.Match(name); !ok || hit.Action != action {
			t.Errorf("match %s = %+v", name, hit)
		}
		rule, ok := relay.policy.Match(name)
		if ok != (action == smartdns.ActionProxy) || ok && rule != "proxy" {
			t.Fatalf("relay admitted %s by %s", name, rule)
		}
	}
	shared, err := w.dns.matcher(tgt)
	if err != nil || shared != old || !relay.policy.ProxyReady || relay.policy.Allow != a.Ingress.Allow {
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
	tgt.Rules[0].ListDigest = digestOf("f1")
	tgt.Rules[0].Domains = []string{"full:new.example"}
	plan = lanPlan(t, 2, []SlotTarget{tgt})
	w.gates.take(plan)
	cp = plan.core(time.Now(), nil, nil)
	if publish(nil) != old || relay.policy.ProxyReady {
		t.Fatal("new domains admitted against previous read")
	}
	read(cp.Slots[0])
	if next := publish(nil); next == old || !relay.policy.ProxyReady {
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

func TestSmartDNSCountersAndOwnedDNSRules(t *testing.T) {
	d := dnsObservation{}
	target := dnsTarget{bridge: "br20", proto: "udp", dst: netip.MustParseAddr("192.168.20.1"), port: 53110}
	nat, input := target.rules()
	save := "*nat\n:sidegate-prerouting - [0:0]\n[23:777] -A PREROUTING -i br20 -j UBIOS_DNSFILTER_JUMP\n[1:42] -A PREROUTING -j sidegate-prerouting\n[12:555] " + nat + "\nCOMMIT\n"
	chains, jumps := readSave([]byte(save), "iptables", &d)
	if !d.filtering["br20"] || d.filtering["br30"] || d.packets["br20"][0] != 12 || jumps[natPrerouting][0] != 1 || chains[natPrerouting][0] != nat {
		t.Fatalf("bad counters %+v", d)
	}
	for _, line := range []string{strings.Replace(nat, "br20", "lo", 1), strings.Replace(nat, "53110", "53299", 1), strings.Replace(input, "--ctdir ORIGINAL ", "", 1), strings.Replace(input, "53110", "50535", 1), strings.Replace(nat, "--dport 53", "--dport 853", 1)} {
		for _, ref := range []chainRef{natPrerouting, filterInput} {
			if _, ok := readDNSTarget(ref, line); ok {
				t.Errorf("would remove %q", line)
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
	w.dns.bound[id] = &smartBinding{a: a, relay: relay}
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
	spec := k.render(kernelWant{slots: []plumbing{{Slot: "dns", Allocation: a, Open: true}}, ipv6NAT: true})
	have := kernelObs{rules: []string{markRule()}, routes: []string{localRoute}}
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
