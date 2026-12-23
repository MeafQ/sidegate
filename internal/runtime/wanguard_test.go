package runtime

import (
	"errors"
	"fmt"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"sidegate/internal/domain"
	"sidegate/internal/smartdns"
)

// wanGuardDump is what `ip -N route show table 8585` prints of g.
func wanGuardDump(g wanGuard) string {
	numbers := map[string]string{"throw": rtnThrow + " ", "unreachable": rtnUnreachable + " ", "unicast": ""}
	var b strings.Builder
	for _, r := range g.routes {
		kind, rest, _ := strings.Cut(r, " ")
		dest, metric, _ := strings.Cut(rest, " metric ")
		fmt.Fprintf(&b, "%s%s proto 85", numbers[kind], dest)
		if metric != "" {
			b.WriteString(" metric " + metric)
		}
		b.WriteString(" \n")
	}
	return b.String()
}

// guardedWant is a Network of every shape on its own bridge: whole and blocked, two clients of a shared
// one, and one whose Direct rules leave its default nothing.
func guardedWant(t *testing.T) kernelWant {
	t.Helper()
	target := func(id domain.SlotID, ordinal uint8, bridge, allow string) SlotTarget {
		s := smartTarget(t, "")
		a, err := domain.AllocateSmartDNS(nil, domain.Ingress{Kind: domain.IngressSmartDNS, Interfaces: bridge, Allow: allow}, ordinal)
		if err != nil {
			t.Fatal(err)
		}
		s.Slot, s.Rules, s.Selection = domain.Slot{ID: id, Allocation: a}, nil, domain.Blocked()
		s.Bridges = []BridgeBinding{testBinding(bridge, "192.168."+strings.TrimPrefix(bridge, "br")+".1/24")}
		return s
	}
	const first = domain.FirstListenerOrdinal
	want := lanPlan(t, 1, []SlotTarget{
		target("whole", first, "br20", ""), target("clients", first+1, "br21", "192.168.21.0/25,192.168.21.200/32"), target("spared", first+2, "br22", ""),
	}).kernel(func(SlotTarget) bool { return true }, false)
	for i := range want.slots {
		want.slots[i].ipMatcher = testIPMatcher(t, "11.0.0.0/24")
		if want.slots[i].Slot == "spared" {
			want.slots[i].ipMatcher = &smartdns.IPMatcher{}
		}
	}
	want.lan, want.lan6 = lanPrefixes(map[string][]netip.Prefix{
		"br20": {netip.MustParsePrefix("192.168.20.1/24"), netip.MustParsePrefix("2001:db8:20::1/64"), netip.MustParsePrefix("fd20::1/64")},
		"br30": {netip.MustParsePrefix("203.0.113.1/28")}, "eth4": {netip.MustParsePrefix("11.0.0.1/24")},
	})
	return want
}

func TestWANGuardHoldsWhatANonDirectNetworkSendsOut(t *testing.T) {
	k := &kernel{}
	spec := k.render(guardedWant(t))
	const tail = " lookup 8585 proto 85"
	if want := []string{
		"101: from all fwmark 0/0x800 iif br20" + tail,
		"101: from 192.168.21.0/25 fwmark 0/0x800 iif br21" + tail,
		"101: from 192.168.21.200 fwmark 0/0x800 iif br21" + tail,
	}; !slices.Equal(spec.wan[0].rules, want) {
		t.Errorf("IPv4 rules %q, want %q", spec.wan[0].rules, want)
	}
	if want := []string{"101: from all fwmark 0/0x800 iif br20" + tail, "101: from all fwmark 0/0x800 iif br22" + tail}; !slices.Equal(spec.wan[1].rules, want) {
		t.Errorf("IPv6 rules %q, want %q: some of a bridge's clients can't be told by IPv6", spec.wan[1].rules, want)
	}
	routes := []string{"throw 203.0.113.0/28", sinkRoute, fallbackRoute}
	for _, p := range domain.RoutingExclusions() {
		routes = append(routes, "throw "+p.String())
	}
	slices.Sort(routes)
	if !slices.Equal(spec.wan[0].routes, routes) {
		t.Errorf("IPv4 table %q, want %q", spec.wan[0].routes, routes)
	}
	if want := []string{"throw 2001:db8:20::/64", "unreachable 2000::/3"}; !slices.Equal(spec.wan[1].routes, want) {
		t.Errorf("IPv6 table %q, want %q", spec.wan[1].routes, want)
	}
	if want := []string{"-A sidegate-prerouting -d 2000::/3 -i br20 -j MARK --set-xmark 0x800/0x800", "-A sidegate-prerouting -d 2000::/3 -i br22 -j MARK --set-xmark 0x800/0x800"}; !slices.Equal(spec.chains[manglePrerouting6], want) {
		t.Errorf("IPv6 marks %q, want %q", spec.chains[manglePrerouting6], want)
	}
	if want := []string{"-A sidegate-postrouting -d 2000::/3 ! -o br+ -m mark --mark 0x800/0xffff -j DROP"}; !slices.Equal(spec.chains[manglePostrouting6], want) {
		t.Errorf("IPv6 drop %q, want %q", spec.chains[manglePostrouting6], want)
	}

	direct := guardedWant(t)
	for i := range direct.slots {
		direct.slots[i].nonDirect = false
	}
	spec = k.render(direct)
	if !spec.wan[0].empty() || !spec.wan[1].empty() || spec.chains[manglePrerouting6] != nil || spec.chains[manglePostrouting6] != nil {
		t.Errorf("Direct Networks are guarded: %+v", spec.wan)
	}
}

// Addresses a Direct rule takes from a default that isn't pass the guard by mark, and only they do.
func TestDirectIPRulesPassTheWANGuard(t *testing.T) {
	for _, c := range []struct {
		name  string
		rules []smartdns.IPRule
		def   smartdns.Action
		want  bool
	}{
		{"Direct under Block", []smartdns.IPRule{{ID: "d", Action: smartdns.ActionDirect, CIDRs: []string{"11.0.0.0/24"}}}, smartdns.ActionBlock, true},
		{"Direct domains alone", []smartdns.IPRule{{ID: "d", Action: smartdns.ActionDirect}}, smartdns.ActionBlock, false},
		{"Block under Direct", []smartdns.IPRule{{ID: "d", Action: smartdns.ActionDirect, CIDRs: []string{"11.0.0.0/25"}}, {ID: "b", Action: smartdns.ActionBlock, CIDRs: []string{"11.0.0.0/24"}}}, smartdns.ActionDirect, false},
	} {
		m, err := smartdns.CompileIP(c.rules, c.def, nil)
		if err != nil {
			t.Fatal(err)
		}
		target := smartTarget(t, "")
		run := smartDNSLines(target.Slot.Allocation, target.Bridges[0], false, true, false, "0x1fc/0xffffffff", m)[manglePrerouting]
		// By a set of their own: an address the other set lost isn't one of them.
		marks := slices.IndexFunc(run, func(line string) bool { return strings.Contains(line, "-j MARK") })
		if !c.want {
			if marks >= 0 {
				t.Errorf("%s: %q passes the guard", c.name, run[marks])
			}
			continue
		}
		mark := "-A sidegate-prerouting -i br20 -m set --match-set " + directSetName(m) + " dst -j MARK --set-xmark 0x800/0x800"
		if marks != len(run)-1 || run[marks] != mark || directSetName(m) == ipSetName(m) || !slices.Equal(ipSets(m)[directSetName(m)], []netip.Prefix{netip.MustParsePrefix("11.0.0.0/24")}) {
			t.Errorf("%s: mark at %d of %q, sets %v", c.name, marks, run, ipSets(m)[directSetName(m)])
		}
		// It is part of what makes the Network ready.
		have := kernelObs{ipsets: ipSetHeaders{ipSetName(m): {9, len(m.CandidateCIDRs())}}}
		without := have.hasIPSet(m)
		have.ipsets[directSetName(m)] = ipSetHeader{9, 1}
		if without || !have.hasIPSet(m) {
			t.Errorf("%s: whole without the Direct set %v, with it %v", c.name, without, have.hasIPSet(m))
		}
	}
}

// A ping goes to the guard, which answers it, only where the guard reads back. Anywhere else the DROP takes it.
func TestPingsReachOnlyAGuardThatStands(t *testing.T) {
	k := &kernel{}
	want := guardedWant(t)
	bare := k.render(want).chains[manglePrerouting]
	if slices.ContainsFunc(bare, func(line string) bool { return strings.Contains(line, "icmp") }) {
		t.Fatalf("pings pass the chain with no guard read back: %q", bare)
	}
	for i := range want.slots {
		want.slots[i].guarded = true
	}
	spec := k.render(want)
	set := " -m set --match-set " + ipSetName(want.slots[0].ipMatcher) + " dst"
	for _, from := range []string{" -i br20", " -s 192.168.21.0/25 -i br21", " -s 192.168.21.200/32 -i br21"} {
		chain, pre := spec.chains[manglePrerouting], "-A sidegate-prerouting"+from
		ping, drop := slices.Index(chain, pre+" -p icmp -m icmp --icmp-type 8"+set+" -j RETURN"), slices.Index(chain, pre+set+" -j DROP")
		if ping < 0 || drop < ping {
			t.Errorf("%s: a ping passes at %d and the rest is dropped at %d of %q", from, ping, drop, chain)
		}
	}
	if n := strings.Count(strings.Join(spec.chains[manglePrerouting], "\n"), "icmp-type"); n != 3 {
		t.Errorf("%d lines pass pings, want one for each source with a set", n)
	}
	// The Networks stand on their own runs, whichever way their pings go.
	for _, have := range []kernelObs{observed(spec), observed(k.render(guardedWant(t)))} {
		for key, p := range spec.bridges {
			if !smartRunsInPlace(key.bridge, false, p.runs, have) {
				t.Errorf("%s isn't up", key.slot)
			}
		}
	}

	in := domain.Ingress{Kind: domain.IngressSmartDNS, Interfaces: "br21", Allow: "192.168.21.0/25,192.168.21.200/32"}
	have := observed(spec).wan[0]
	if !have.holds("br20", domain.Ingress{}) || !have.holds("br21", in) || have.holds("br22", domain.Ingress{}) {
		t.Errorf("a whole guard holds what %q don't say", have.rules)
	}
	for name, broken := range map[string]wanGuard{
		"a client's rule gone": {rules: have.rules[:2], routes: have.routes},
		"nothing refuses":      {rules: have.rules, routes: []string{"throw 10.0.0.0/8"}},
		"unread":               {rules: have.rules, routes: have.routes, err: errors.New("no dump")},
		"someone's own route":  {rules: have.rules, routes: have.routes, foreign: true},
	} {
		if broken.holds("br21", in) {
			t.Errorf("%s: the guard is said to hold", name)
		}
	}
	if !(wanGuard{rules: have.rules, routes: []string{fallbackRoute}}).holds("br21", in) {
		t.Error("the route behind a downed sink doesn't count")
	}
}

// Another's throw in the guard's table lets out what it covers, so no ping may pass the chain for the
// guard to refuse, and one that already does is stopped.
func TestAForeignRouteInTheGuardsTableStopsPings(t *testing.T) {
	k := &kernel{}
	want := guardedWant(t)
	for i := range want.slots {
		want.slots[i].guarded = true
	}
	spec := k.render(want)
	k.tools = newTools(nil)
	smartDNSTools(t, `case "$*" in
	"ip -N route show table 8585") echo '`+wanGuardDump(spec.wan[0])+`throw 11.0.0.0/24' ;;
	"ip -6 -N route show table 8585") echo '`+wanGuardDump(spec.wan[1])+`' ;;
	esac`)
	have := observed(spec)
	have.wan, have.wanErr = [2]wanGuard{}, nil
	k.readWANGuard(t.Context(), spec, []byte(strings.Join(spec.wan[0].rules, "\n")), &have)
	if have.wanErr == nil || !strings.Contains(have.wanErr.Error(), `foreign route "throw 11.0.0.0/24"`) {
		t.Errorf("error %v, want the foreign route's", have.wanErr)
	}
	if have.wan[0].holds("br20", domain.Ingress{}) {
		t.Fatal("a guard with someone's own throw in its table is said to hold")
	}
	stop := stopsPings(t, spec, have)
	if stop.link == wanGuardLink {
		t.Error("the guard's own repair waits for the pings")
	}
	if n := strings.Count(stop.text, "-D sidegate-prerouting"); n != 3 {
		t.Errorf("%d lines go, want each source's: %q", n, stop.text)
	}
}

// stopsPings is the first change of what takes have to want, which must be pings' end.
func stopsPings(t *testing.T, want kernelSpec, have kernelObs) change {
	t.Helper()
	changes := diff(want, have)
	if len(changes) == 0 || changes[0].kind != pingStop {
		t.Fatalf("pings aren't stopped first: %q", kinds(changes))
	}
	return changes[0]
}

// A guard's rule goes only once no ping counts on it, whatever becomes of the chain.
func TestAGuardLeavesOnlyAfterItsPings(t *testing.T) {
	k := &kernel{gateLock: filepath.Join(t.TempDir(), "gates.lock")}
	want := guardedWant(t)
	for i := range want.slots {
		want.slots[i].guarded = true
	}
	have := observed(k.render(want))
	want.slots[1].nonDirect, want.slots[1].guarded = false, false
	spec := k.render(want)
	stop := stopsPings(t, spec, have)
	from := func(src string) string {
		return "-D sidegate-prerouting -s " + src + " -i br21 -p icmp -m icmp --icmp-type 8 -m set --match-set " + ipSetName(want.slots[1].ipMatcher) + " dst -j RETURN\n"
	}
	if text := "*mangle\n" + from("192.168.21.0/25") + from("192.168.21.200/32") + "COMMIT\n"; stop.text != text || stop.link != wanGuardLink {
		t.Errorf("the change of %q is %q, want %q", stop.link, stop.text, text)
	}

	for _, conflict := range []bool{false, true} {
		have := have
		have.chainsRead = true
		if conflict {
			have.foreignRoutes = []string{"local default dev lo scope host"}
		}
		record := fakeIP(t)
		restore := filepath.Join(filepath.Dir(record), "iptables-restore")
		if err := os.WriteFile(restore, []byte("#!/bin/sh\necho 'resource busy' >&2; exit 1\n"), 0o755); err != nil {
			t.Fatal(err)
		}
		if _, _, err := k.converge(t.Context(), spec, have, nil); err == nil || !strings.Contains(err.Error(), "stop pings no WAN guard answers: ") {
			t.Errorf("conflict %t: error %v, want the pings'", conflict, err)
		}
		if calls, _ := os.ReadFile(record); strings.Contains(string(calls), "rule del pref 101") {
			t.Errorf("conflict %t: the guard's rule went while its pings pass:\n%s", conflict, calls)
		}

		if err := os.WriteFile(restore, []byte("#!/bin/sh\necho restore >>"+record+"\ncat >>"+record+"\n"), 0o755); err != nil {
			t.Fatal(err)
		}
		if _, _, err := k.converge(t.Context(), spec, have, nil); err != nil && !conflict {
			t.Error(err)
		}
		calls, _ := os.ReadFile(record)
		stopped, out := strings.Index(string(calls), stop.text), strings.Index(string(calls), "rule del pref 101 from 192.168.21.0/25")
		if stopped < 0 || out < stopped {
			t.Errorf("conflict %t: pings stop at %d and the guard's rule goes at %d:\n%s", conflict, stopped, out, calls)
		}
	}
}

// Only a default that isn't Direct has a guard, so a blocked address under a Direct one drops its pings.
func TestADirectNetworkDropsPings(t *testing.T) {
	w, plan, _ := blockOnlyWorker(t, nil)
	want := plan.kernel(func(SlotTarget) bool { return false }, false)
	have := kernelObs{wan: [2]wanGuard{{rules: []string{wanGuardRule("br20", "192.168.20.2")}, routes: []string{fallbackRoute}}}}
	if w.dnsShape(want, have, false).slots[0].guarded {
		t.Error("a Direct Network's pings pass its chain")
	}
	want.slots[0].nonDirect = true
	w.dns.ips[want.slots[0].Slot] = w.dns.bound[smartBridgeKey{want.slots[0].Slot, "br20"}].ipMatcher
	if !w.dnsShape(want, have, false).slots[0].guarded {
		t.Error("a guarded Network's pings are dropped")
	}
}

func TestWANGuardReadsBackAsIPPrintsIt(t *testing.T) {
	rules, err := readWANGuardRules([]byte(`0:	from all lookup 255
100:	from all to 198.18.0.0/15 unreachable proto 85
101:	from 192.168.20.0/25 fwmark 0/0x800 iif br20 lookup 8585 proto 85
101:	from 192.168.20.200 fwmark 0/0x800 iif br20 lookup 8585 proto 85
101:	from all fwmark 0/0x800 iif br77 [detached] lookup 8585 proto 85
101:	from all fwmark 0/0x800 iif eth4 lookup 8585 proto 85
101:	from all iif br20 lookup 254
32766:	from all lookup 254
`))
	if want := []string{wanGuardRule("br20", "192.168.20.0/25"), wanGuardRule("br20", "192.168.20.200"), wanGuardRule("br77", "all")}; err != nil || !slices.Equal(rules, want) {
		t.Errorf("rules %q, %v, want %q", rules, err, want)
	}
	ours, foreign := readWANGuardRoutes([]byte("9 0.0.0.0/8 proto 85 \ndefault dev sidegate0 proto 85 scope 253 \n7 default proto 85 metric 1 \ndefault via 11.0.0.10 dev eth4 proto 4 metric 9 \n"))
	if want := []string{"throw 0.0.0.0/8", sinkRoute, fallbackRoute}; !slices.Equal(ours, want) || len(foreign) != 1 {
		t.Errorf("IPv4 table %q beside %q, want %q", ours, foreign, want)
	}
	ours, foreign = readWANGuardRoutes([]byte("9 2001:db8:21::/64 dev lo proto 85 metric 1024 pref medium\n7 2000::/3 dev lo proto 85 metric 1024 pref medium\n"))
	if want := []string{"throw 2001:db8:21::/64", "unreachable 2000::/3"}; !slices.Equal(ours, want) || len(foreign) != 0 {
		t.Errorf("IPv6 table %q beside %q, want %q", ours, foreign, want)
	}
}

func TestWANGuardGoesInChainFirstAndComesOutRuleFirst(t *testing.T) {
	k := &kernel{}
	spec := k.render(guardedWant(t))
	guards := func(changes []change) (out []string) {
		for _, c := range changes {
			if c.link == wanGuardLink || c.chain == manglePrerouting6 || c.chain == manglePostrouting6 {
				out = append(out, c.String())
			}
		}
		return out
	}
	in := diff(spec, kernelObs{allRPFilter: "0"})
	if want := []string{
		"ip6tables mangle sidegate-postrouting write", "ip6tables mangle sidegate-prerouting write", "ip route table 8585 write", "ip -6 route table 8585 write",
		"ip rule add " + spec.wan[0].rules[0], "ip rule add " + spec.wan[0].rules[1], "ip rule add " + spec.wan[0].rules[2],
		"ip -6 rule add " + spec.wan[1].rules[0], "ip -6 rule add " + spec.wan[1].rules[1],
	}; !slices.Equal(guards(in), want) {
		t.Errorf("guard goes in as\n%s\nwant\n%s", strings.Join(guards(in), "\n"), strings.Join(want, "\n"))
	}
	if got := kinds(diff(spec, observed(spec))); len(got) != 0 {
		t.Errorf("a guard that stands is written again: %q", got)
	}
	out := diff(k.render(kernelWant{}), observed(spec))
	if got := guards(out); len(got) != 9 || !strings.HasPrefix(got[0], "ip rule delete 101") || !strings.HasPrefix(got[4], "ip -6 rule delete 101") || got[5] != "ip6tables mangle sidegate-postrouting write" {
		t.Errorf("guard comes out as\n%s", strings.Join(got, "\n"))
	}
	table := func(changes []change) string {
		return changes[slices.IndexFunc(changes, func(c change) bool { return c.kind == wanTableWrite && c.family == 0 })].text
	}
	sink := "link add dev sidegate0 group 1431720001 type wireguard\nlink set dev sidegate0 up\n"
	tail := "route add unicast default dev sidegate0 table 8585 proto 85\nroute add unreachable default metric 1 table 8585 proto 85\n"
	if got := table(in); !strings.HasPrefix(got, "route add throw 0.0.0.0/8 table 8585 proto 85\n") || !strings.HasSuffix(got, sink+tail) {
		t.Errorf("the table goes in as\n%s", got)
	}
	if got := table(out); !strings.HasPrefix(got, "route del unreachable default metric 1 table 8585 proto 85\n") || !strings.HasSuffix(got, "\nlink del dev sidegate0\n") {
		t.Errorf("the table comes out as\n%s", got)
	}

	// Its link went down, which took the route along. The rest of the table is as it was.
	down := observed(spec)
	down.wan[0].routes = slices.DeleteFunc(slices.Clone(spec.wan[0].routes), func(r string) bool { return r == sinkRoute })
	if got := diff(spec, down); len(got) != 1 || got[0].text != "link set dev sidegate0 up\nroute add unicast default dev sidegate0 table 8585 proto 85\n" {
		t.Errorf("repairs the sink with %+v", got)
	}
	// What can't be read isn't guessed at.
	down.wan[0].err = os.ErrDeadlineExceeded
	if got := diff(spec, down); len(got) != 0 {
		t.Errorf("writes an unread guard: %q", kinds(got))
	}
}

// A table that can't be written keeps the rules off it, and costs a VPN Client nothing. A conflict in
// what every slot shares holds nothing of the guard back.
func TestAFailedWANGuardHoldsBackItselfAlone(t *testing.T) {
	k := &kernel{gateLock: filepath.Join(t.TempDir(), "gates.lock")}
	want := guardedWant(t)
	want.slots = append(want.slots, labPlumbing(1, true))
	spec := k.render(want)
	have := observed(spec)
	have.wan = [2]wanGuard{}
	l := have.links["pxa1"]
	l.up = false
	have.links["pxa1"] = l
	record := fakeIP(t)
	if err := os.WriteFile(filepath.Join(filepath.Dir(record), "ip"), []byte("#!/bin/sh\necho \"$*\" >>"+record+"\ncase \"$*\" in '-batch -') echo 'Unknown device type' >&2; exit 1 ;; esac\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	var o opener
	_, done, err := k.converge(t.Context(), spec, have, o.open)
	if err == nil || !strings.Contains(err.Error(), "ip route table 8585 write") || !strings.Contains(err.Error(), "Unknown device type") {
		t.Errorf("error %v, want the table's", err)
	}
	if !slices.Equal(done, []string{"link pxa1 up"}) || !slices.Equal(o.opened, []domain.SlotID{"slot1"}) {
		t.Errorf("done %q, opened %v, want pxa1 alone", done, o.opened)
	}

	record = fakeIP(t)
	have.foreignRoutes = []string{"local default dev lo scope host"}
	have.chainsRead = true
	if _, done, err = k.converge(t.Context(), spec, have, nil); err == nil || len(done) != 7 {
		t.Errorf("a conflict in table 100 left the guard at %q, %v", done, err)
	}
	calls, _ := os.ReadFile(record)
	for _, call := range []string{"-batch -\n", "-6 -batch -\n", "rule add pref 101 from 192.168.21.200 fwmark 0/0x800 iif br21 lookup 8585 proto 85\n", "-6 rule add pref 101 fwmark 0/0x800 iif br20 lookup 8585 proto 85\n"} {
		if !strings.Contains(string(calls), call) {
			t.Errorf("no `ip %s` in\n%s", strings.TrimSpace(call), calls)
		}
	}
}

func TestTheGuardThatStandsIsKeptForTheNextBoot(t *testing.T) {
	dir := t.TempDir()
	k := &kernel{}
	spec := k.render(guardedWant(t))
	files := WANGuardFiles(dir)
	kept := func() (out [2]string) {
		for i, path := range files {
			b, err := os.ReadFile(path)
			if err != nil && !os.IsNotExist(err) {
				t.Fatal(err)
			}
			out[i] = string(b)
		}
		return out
	}
	if err := keepWANGuard(dir, spec, kernelObs{}); err != nil || kept() != [2]string{} {
		t.Errorf("kept a guard that doesn't stand: %q, %v", kept(), err)
	}
	if err := keepWANGuard(dir, spec, observed(spec)); err != nil {
		t.Fatal(err)
	}
	v4, v6 := kept()[0], kept()[1]
	if !strings.HasPrefix(v4, "route add throw 0.0.0.0/8 ") || !strings.Contains(v4, "\nlink add dev sidegate0 ") ||
		!strings.HasSuffix(v4, "\nrule add pref 101 from 192.168.21.200 fwmark 0/0x800 iif br21 lookup 8585 proto 85\n") {
		t.Errorf("IPv4 file:\n%s", v4)
	}
	if want := "route add throw 2001:db8:20::/64 table 8585 proto 85\nroute add unreachable 2000::/3 table 8585 proto 85\n" +
		"rule add pref 101 fwmark 0/0x800 iif br20 lookup 8585 proto 85\nrule add pref 101 fwmark 0/0x800 iif br22 lookup 8585 proto 85\n"; v6 != want {
		t.Errorf("IPv6 file:\n%s\nwant\n%s", v6, want)
	}
	unread := observed(k.render(kernelWant{}))
	unread.wan[1].err = os.ErrDeadlineExceeded
	if err := keepWANGuard(dir, kernelSpec{}, unread); err != nil || kept() != [2]string{"", v6} {
		t.Errorf("after IPv4's guard went and IPv6's went unread: %q, %v", kept(), err)
	}
}

// A Network set to Direct with a rule of its own is let out before its chain is written without the marks.
func TestADirectNetworkIsLetOutBeforeItsChainChanges(t *testing.T) {
	w, plan, spec := blockOnlyWorker(t, nil)
	spec.chains[manglePrerouting] = nil
	name := ipSetName(spec.bridges[smartBridgeKey{"dns", "br20"}].ipMatcher)
	calls := smartDNSTools(t, `case "$*" in
	iptables-save) echo '`+saveOf(spec, "iptables")+`' ;;
	ip6tables-save) ;;
	"ip -N rule show") printf '%s\n' '`+smartDNSMarkRule("br20")+`' '`+wanGuardRule("br20", "192.168.20.2")+`' ;;
	"ip -N route show table 100") echo "2 default dev lo proto 85 scope 254" ;;
	"ipset list -t") echo "Name: `+name+`
References: 9
Number of entries: 1" ;;
	"systemctl show "*) echo "ActiveState=inactive" ;;
	esac`)
	w.pass(t.Context(), plan)
	log := calls()
	out, chain := strings.Index(log, "ip rule del pref 101 from 192.168.20.2 fwmark 0/0x800 iif br20 lookup 8585 proto 85\n"), strings.Index(log, "iptables-restore")
	if out < 0 || chain < 0 || out > chain {
		t.Errorf("the guard's rule goes at %d and the chain is written at %d:\n%s", out, chain, log)
	}
}

// The pass that lets a Network out ahead of its chains stops its pings first too, and a restore that fails
// keeps the guard's rule, which answers them, for as long as it does.
func TestADirectNetworkKeepsItsGuardUntilItsPingsStop(t *testing.T) {
	w, plan, spec := blockOnlyWorker(t, nil)
	set := ipSetName(spec.bridges[smartBridgeKey{"dns", "br20"}].ipMatcher)
	spec.chains[manglePrerouting] = append(guardPings(plan.slots[0].Slot.Allocation.Ingress, "br20", set), spec.chains[manglePrerouting]...)
	for _, fails := range []bool{true, false} {
		restored := map[bool]string{true: "exit 1", false: ""}[fails]
		calls := smartDNSTools(t, `case "$*" in
		iptables-save) echo '`+saveOf(spec, "iptables")+`' ;;
		ip6tables-save) ;;
		"iptables-restore "*) cat >>"$DNS_LOG"; `+restored+` ;;
		"ip -N rule show") printf '%s\n' '`+smartDNSMarkRule("br20")+`' '`+wanGuardRule("br20", "192.168.20.2")+`' ;;
		"ip -N route show table 100") echo "2 default dev lo proto 85 scope 254" ;;
		"ipset list -t") echo "Name: `+set+`
References: 9
Number of entries: 1" ;;
		"systemctl show "*) echo "ActiveState=inactive" ;;
		esac`)
		_, err := w.pass(t.Context(), plan)
		log := calls()
		stopped, out := strings.Index(log, "-D sidegate-prerouting"), strings.Index(log, "ip rule del pref 101")
		if stopped < 0 || fails != (err != nil && strings.Contains(err.Error(), "stop pings no WAN guard answers: ")) {
			t.Errorf("fails %t: the pings stop at %d, error %v:\n%s", fails, stopped, err, log)
		}
		if fails && out >= 0 || !fails && out < stopped {
			t.Errorf("fails %t: pings stop at %d and the guard's rule goes at %d:\n%s", fails, stopped, out, log)
		}
	}
}

func TestDropWANGuardLeavesNothingBehind(t *testing.T) {
	fakeLinks(t, nil)
	guarded := guardedWant(t)
	for i := range guarded.slots {
		guarded.slots[i].guarded = true
	}
	spec := (&kernel{}).render(guarded)
	spec.chains[filterForward] = refuseUncarried("wgclt1")
	dir := t.TempDir()
	if err := keepWANGuard(dir, spec, observed(spec)); err != nil {
		t.Fatal(err)
	}
	script := `case "$*" in
	iptables-save) echo '` + saveOf(spec, "iptables") + `' ;;
	ip6tables-save) echo '` + saveOf(spec, "ip6tables") + `' ;;
	"ip -N rule show") echo '` + strings.Join(spec.wan[0].rules, "\n") + `' ;;
	"ip -N route show table 8585") echo '` + wanGuardDump(spec.wan[0]) + `' ;;
	`
	calls := smartDNSTools(t, script+`"ip -6 -N rule show") echo "Dump terminated" >&2; exit 1 ;;
	esac`)
	if err := DropWANGuard(t.Context(), dir, t.TempDir()); err == nil || !strings.Contains(err.Error(), "Dump terminated") {
		t.Errorf("error %v, want what kept IPv6's guard from being read", err)
	}
	if _, err := os.Stat(WANGuardFiles(dir)[1]); err != nil {
		t.Error("IPv6's file went while its guard may stand")
	}
	log := calls()
	for _, call := range []string{"ip rule del pref 101 fwmark 0/0x800 iif br20 lookup 8585 proto 85\n", "ip -batch -\n", "ip6tables-restore -w 5 --noflush\n", "\niptables-restore -w 5 --noflush\n"} {
		if !strings.Contains(log, call) {
			t.Errorf("no %q in\n%s", call, log)
		}
	}
	if stop, out := strings.Index(log, "iptables-restore"), strings.Index(log, "ip rule del"); stop > out {
		t.Errorf("the guard goes before its pings:\n%s", log)
	}
	smartDNSTools(t, "")
	if err := DropWANGuard(t.Context(), dir, t.TempDir()); err != nil {
		t.Error(err)
	}
	for _, path := range WANGuardFiles(dir) {
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Errorf("%s is left", path)
		}
	}
}

// A Network set to Direct isn't up while a guard rule its last exit needed still refuses it, though the tool
// that deletes it answers every time. One on another bridge, or for a sibling's clients, says nothing of it.
func TestADirectNetworkWaitsForItsGuardToGo(t *testing.T) {
	for _, c := range []struct {
		name, rule string
		six, held  bool
	}{
		{"its own", wanGuardRule("br20", "192.168.20.2"), false, true},
		{"a wider one an edit left", wanGuardRule("br20", "all"), false, true},
		{"IPv6's", wanGuardRule("br20", "all"), true, true},
		{"another bridge's", wanGuardRule("br21", "all"), false, false},
		{"a sibling's", wanGuardRule("br20", "192.168.20.200"), false, false},
		{"none", "", false, false},
	} {
		for _, inert := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s, inert %t", c.name, inert), func(t *testing.T) {
				w, plan, spec := blockOnlyWorker(t, nil)
				chains := saveOf(spec, "iptables")
				if inert {
					tgt := plan.slots[0]
					tgt.Rules = nil
					plan = lanPlan(t, 2, []SlotTarget{tgt})
					w.gates.take(plan)
					clear(w.dns.bound)
					chains = saveOf(w.kernel.render(plan.kernel(func(SlotTarget) bool { return false }, false)), "iptables")
				}
				plan.slots[0].CloseOps = []domain.EventID{"direct"}
				rules := map[bool]string{c.six: c.rule}
				smartDNSTools(t, `case "$*" in
				iptables-save) echo '`+chains+`' ;;
				"ip -N rule show") printf '%s\n' '`+smartDNSMarkRule("br20")+`' '`+rules[false]+`' ;;
				"ip -6 -N rule show") printf '%s\n' '`+rules[true]+`' ;;
				"ip -N route show table 8585") echo '`+wanGuardDump(wanGuard{routes: []string{fallbackRoute}})+`' ;;
				"ip -N route show table 100") echo "2 default dev lo proto 85 scope 254" ;;
				"ipset list -t") echo "Name: `+ipSetName(spec.bridges[smartBridgeKey{"dns", "br20"}].ipMatcher)+`
References: 9
Number of entries: 1" ;;
				"systemctl show "*) echo "ActiveState=inactive" ;;
				esac`)
				for range 2 {
					report, _ := w.pass(t.Context(), plan)
					got := report.Slots[0]
					if up := got.Phase == Ready || got.NetworkEstablished || got.SmartDNS.DNSReady || got.Applied.IsDirect() || len(got.FlowsClosed) > 0; up == c.held {
						t.Fatalf("held %t: %+v, %+v", c.held, got, got.SmartDNS)
					}
					if (got.ErrorCode == ErrorCodeSmartDNSRouting) != c.held {
						t.Fatalf("held %t: error %q", c.held, got.ErrorCode)
					}
				}
			})
		}
	}
}

// A rollback leaves the gateway to a daemon that doesn't know the guard, so tools that answered aren't
// enough: whatever reads back after them, or would come back at the next boot, fails it.
func TestDropWANGuardFailsWhileAnyOfItStands(t *testing.T) {
	fakeLinks(t, nil)
	rule := wanGuardRule("br20", "all")
	for _, c := range []struct{ name, four, six string }{{"IPv4's rule", rule, ""}, {"IPv6's rule", "", rule}, {"neither", "", ""}} {
		dir := t.TempDir()
		for _, path := range WANGuardFiles(dir) {
			if err := os.WriteFile(path, []byte(bootRules([]string{rule})[0]+"\n"), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		calls := smartDNSTools(t, `case "$*" in
		"ip -N rule show") echo '`+c.four+`' ;;
		"ip -6 -N rule show") echo '`+c.six+`' ;;
		esac`)
		err := DropWANGuard(t.Context(), dir, t.TempDir())
		stands := c.four+c.six != ""
		if stands != (err != nil && strings.Contains(err.Error(), "still there: "+rule)) || !stands && err != nil {
			t.Errorf("%s: error %v", c.name, err)
		}
		if stands && !strings.Contains(calls(), "rule del pref 101") {
			t.Errorf("%s: no delete in\n%s", c.name, calls())
		}
	}
	dir := t.TempDir()
	if err := os.WriteFile(WANGuardFiles(dir)[1], nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := wanGuardGone(dir, kernelObs{}); err == nil || !strings.Contains(err.Error(), "boot file is still there") {
		t.Errorf("with a boot file left: %v", err)
	}
}

// A guard left behind goes on refusing what its Network sends, so a delete isn't reported, nor an uninstall
// done, until the guard reads back gone. One that can't be read may still stand.
func TestADeleteAndAnUninstallWaitForTheGuardToGo(t *testing.T) {
	r := newPassRig(t, false)
	beside := r.besideNetwork(1)
	left := wanGuardRule("br20", "all") + "\n"
	remove := func(name string) {
		if err := os.RemoveAll(filepath.Join(r.dir, name)); err != nil {
			t.Fatal(err)
		}
	}
	var network domain.Slot
	for _, target := range beside.slots {
		if target.Slot.Allocation.IsSmartDNS() {
			network = target.Slot
		}
	}
	clear(r.w.dns.bound)
	for _, c := range []struct {
		name   string
		rules  [2]string
		unread string // The file whose read fails.
		says   string
	}{
		{"IPv4's rule left", [2]string{left, ""}, "", ""},
		{"IPv6's rule left", [2]string{"", left}, "", ""},
		{"IPv6's rules unread", [2]string{}, "rules6", "reading the IPv6 WAN guard: "},
		{"IPv4's table unread", [2]string{}, "guard", "reading the IPv4 WAN guard: "},
		{"IPv6's table unread", [2]string{}, "guard6", "reading the IPv6 WAN guard: "},
		{"the guard gone", [2]string{}, "", ""},
	} {
		gone := c.rules == [2]string{} && c.unread == ""
		for _, way := range []struct {
			name  string
			slots []SlotTarget
		}{{"delete", []SlotTarget{workerTarget(workerSlot("slot1", 1), domain.Serving(testRef("srv")), Passage{})}}, {"uninstall", nil}} {
			t.Run(c.name+"/"+way.name, func(t *testing.T) {
				plan, err := NewPlan(2, way.slots, r.servers, []domain.Slot{network})
				if err != nil {
					t.Fatal(err)
				}
				spec := r.w.kernel.render(plan.kernel(func(SlotTarget) bool { return false }, len(way.slots) > 0))
				for _, tool := range []string{"iptables", "ip6tables"} {
					r.write("kernel/"+tool, saveOf(spec, tool))
				}
				r.write("kernel/rules", strings.Join(spec.rules, "\n")+"\n"+c.rules[0])
				r.write("kernel/rules6", c.rules[1])
				r.write("kernel/guard", "")
				r.write("kernel/guard6", "")
				if c.unread != "" {
					remove("kernel/" + c.unread)
				}
				remove("sys/" + wanSink)
				r.w.kernel.wanGuardGone = false
				report, err := r.w.pass(t.Context(), &plan)
				if slices.Contains(report.Deleted, network.ID) != gone {
					t.Errorf("the delete is reported as %v, error %v", report.Deleted, err)
				}
				if c.says != "" && (err == nil || !strings.Contains(err.Error(), c.says)) {
					t.Errorf("error %v, want %q", err, c.says)
				}
			})
		}
	}
}

// An edit can change whom a Network's guard refuses, and a delete then names only the last of it. What an
// earlier guard left counts as well, in the kernel and in the boot files, and a sibling's own guard doesn't.
func TestADeleteAfterAnEditWaitsForTheEarlierGuard(t *testing.T) {
	allocate := func(allow string, ordinal uint8) domain.Allocation {
		a, err := domain.AllocateSmartDNS(nil, domain.Ingress{Kind: domain.IngressSmartDNS, Interfaces: "br20", Allow: allow}, ordinal)
		if err != nil {
			t.Fatal(err)
		}
		return a
	}
	gone := domain.Slot{ID: "gone", Allocation: allocate("192.168.20.0/25", domain.FirstListenerOrdinal)}
	sibling := smartTarget(t, "")
	sibling.Slot = domain.Slot{ID: "beside", Allocation: allocate("192.168.20.200/32", domain.FirstListenerOrdinal+1)}
	sibling.Rules, sibling.Selection = nil, domain.Blocked()
	sibling.Bridges = []BridgeBinding{testBinding("br20", "192.168.20.1/24")}
	want := lanPlan(t, 2, []SlotTarget{sibling}).kernel(func(SlotTarget) bool { return true }, false)
	want.slots[0].ipMatcher = testIPMatcher(t, "11.0.0.0/24")
	spec := (&kernel{}).render(want)
	all, all6 := wanGuardRule("br20", "all"), wanGuardRule("br20", "all")
	boot := func(rule string) string { return bootRules([]string{rule})[0] + "\n" }
	for name, c := range map[string]struct {
		rules, boot [2]string
		reject6     bool
		left        bool
	}{
		"nothing left":             {},
		"IPv4's whole rule":        {rules: [2]string{all, ""}, left: true},
		"IPv6's whole rule":        {rules: [2]string{"", all6}, left: true},
		"IPv6's refusal":           {reject6: true, left: true},
		"a rule on another bridge": {rules: [2]string{wanGuardRule("br21", "192.168.20.0/25"), ""}, left: true},
		"IPv4's boot file":         {boot: [2]string{boot(all), ""}, left: true},
		"IPv6's boot file":         {boot: [2]string{"", boot(all6)}, left: true},
		"the sibling's boot file":  {boot: [2]string{boot(spec.wan[0].rules[0]), ""}},
	} {
		dir := t.TempDir()
		have := observed(spec)
		for i, rule := range c.rules {
			if rule != "" {
				have.wan[i].rules = append(slices.Clone(have.wan[i].rules), rule)
			}
			if c.boot[i] != "" {
				if err := os.WriteFile(WANGuardFiles(dir)[i], []byte(c.boot[i]), 0o600); err != nil {
					t.Fatal(err)
				}
			}
		}
		if c.reject6 {
			have.chains[filterForward6] = rejectWAN6("br20")
		}
		if left := wanGuardLeft(dir, spec, have); left != c.left {
			t.Errorf("%s: left %t", name, left)
		}
	}

	r := newPassRig(t, false)
	r.besideNetwork(1)
	clear(r.w.dns.bound)
	plan, err := NewPlan(2, []SlotTarget{workerTarget(workerSlot("slot1", 1), domain.Serving(testRef("srv")), Passage{})}, r.servers, []domain.Slot{gone})
	if err != nil {
		t.Fatal(err)
	}
	bare := r.w.kernel.render(plan.kernel(func(SlotTarget) bool { return false }, true))
	for _, tool := range []string{"iptables", "ip6tables"} {
		r.write("kernel/"+tool, saveOf(bare, tool))
	}
	for _, empty := range []string{"rules6", "guard", "guard6"} {
		r.write("kernel/"+empty, "")
	}
	if err := os.RemoveAll(filepath.Join(r.dir, "sys", wanSink)); err != nil {
		t.Fatal(err)
	}
	deleted := func(rules string) bool {
		t.Helper()
		r.write("kernel/rules", strings.Join(bare.rules, "\n")+"\n"+rules)
		r.w.kernel.wanGuardGone = false
		report, err := r.w.pass(t.Context(), &plan)
		if rules != "" && (err == nil || !strings.Contains(err.Error(), "ip rule delete "+all)) {
			t.Errorf("error %v, want the rule's delete", err)
		}
		return slices.Contains(report.Deleted, gone.ID)
	}
	if deleted(all + "\n") { // The rig's ip deletes no rule.
		t.Error("the delete is reported while its earlier guard stands")
	}
	// A boot file nothing can replace brings the guard back at the next boot.
	path := WANGuardFiles(r.w.dns.options.DataDir)[0]
	if err := os.MkdirAll(filepath.Join(path, "stuck"), 0o700); err != nil {
		t.Fatal(err)
	}
	if deleted("") {
		t.Error("the delete is reported while the boot file stands")
	}
	if err := os.RemoveAll(path); err != nil {
		t.Fatal(err)
	}
	if !deleted("") {
		t.Error("the delete isn't reported with the guard gone")
	}
}
