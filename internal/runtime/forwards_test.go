package runtime

import (
	"net/netip"
	"slices"
	"strings"
	"testing"

	"sidegate/internal/domain"
)

func udpForward(host string, first, last uint16) forward {
	return forward{netip.MustParseAddr(host), first, last}
}

func TestReadForwardsNamesTheUDPPortsAHostAnswersFrom(t *testing.T) {
	const host = "192.168.20.2"
	all := []forward{udpForward(host, 0, 0)}
	for _, c := range []struct {
		name, line string
		want       []forward
	}{
		{"one port onto another", "-A UBIOS_PREROUTING_USER_HOOK -d 11.0.0.1/32 -p udp -m udp --dport 5000 -j DNAT --to-destination " + host + ":5001", []forward{udpForward(host, 5001, 5001)}},
		{"a range", "-A PREROUTING -i eth4 -p udp -m udp --dport 8000:8010 -j DNAT --to-destination " + host + ":8000-8010", []forward{udpForward(host, 8000, 8010)}},
		{"a shifted range", "-A PREROUTING -p udp -m udp --dport 37000:37100 -j DNAT --to-destination " + host + ":27000-27100/37000", []forward{udpForward(host, 27000, 27100)}},
		{"the port it came for", "-A PREROUTING -p udp -m udp --dport 5000 -j DNAT --to-destination " + host, []forward{udpForward(host, 5000, 5000)}},
		{"several ports", "-A PREROUTING -p udp -m multiport --dports 7000,7002:7004 -j DNAT --to-destination " + host, []forward{udpForward(host, 7000, 7000), udpForward(host, 7002, 7004)}},
		{"UPnP's, with options after", "-A MINIUPNPD -p udp -m udp --dport 3074 -j DNAT --to-destination " + host + ":3074 --random --persistent", []forward{udpForward(host, 3074, 3074)}},
		{"every protocol", "-A PREROUTING -d 11.0.0.1/32 -j DNAT --to-destination " + host, all},
		{"every protocol but one", "-A PREROUTING -d 11.0.0.1/32 ! -p tcp -j DNAT --to-destination " + host, all},
		{"every port but one", "-A PREROUTING -p udp -m udp ! --dport 53 -j DNAT --to-destination " + host, all},
		{"TCP", "-A PREROUTING -p tcp -m tcp --dport 443 -j DNAT --to-destination " + host + ":443", nil},
		{"a range of hosts", "-A PREROUTING -p udp -m udp --dport 53 -j DNAT --to-destination 192.168.20.2-192.168.20.9", nil},
		{"a port alone", "-A PREROUTING -p udp -m udp --dport 53 -j DNAT --to-destination :5353", nil},
		{"another target's comment", `-A PREROUTING -p udp -m comment --comment "was \" -j DNAT --to-destination 192.168.20.9:1" -j ACCEPT`, nil},
		{"a comment ahead of the target", `-A PREROUTING -p udp -m udp --dport 9 -m comment --comment "a -p tcp -j DNAT x" -j DNAT --to-destination ` + host + ":9", []forward{udpForward(host, 9, 9)}},
	} {
		if got := readForwards(c.line); !slices.Equal(got, c.want) {
			t.Errorf("%s: read %v, want %v", c.name, got, c.want)
		}
	}
	save := "*nat\n:PREROUTING ACCEPT [0:0]\n[3:180] -A PREROUTING -p udp -m udp --dport 5000 -j DNAT --to-destination " + host + ":5000\nCOMMIT\n"
	for tool, want := range map[string]int{"iptables": 1, "ip6tables": 0} {
		var dns dnsObservation
		if readSave([]byte(save), tool, &dns); len(dns.forwards) != want {
			t.Errorf("%s-save read as %v", tool, dns.forwards)
		}
	}
}

func TestForwardsAreTheOnesTheirHostAnswersOverTheBridge(t *testing.T) {
	networks := dnsClients(map[string][]netip.Prefix{
		"br20": {netip.MustParsePrefix("192.168.20.1/24")}, "br21": {netip.MustParsePrefix("192.168.21.1/24")}, "eth4": {netip.MustParsePrefix("11.0.0.1/24")},
	})
	in := []forward{
		udpForward("192.168.20.3", 9000, 9000), udpForward("192.168.20.2", 5005, 5010), udpForward("192.168.20.2", 5000, 5004),
		udpForward("192.168.20.2", 5002, 5003), udpForward("192.168.20.2", 7000, 7000), udpForward("192.168.21.2", 1, 1), udpForward("192.168.20.1", 53, 53),
		udpForward("172.16.0.9", 4500, 4500), udpForward("192.168.20.4", 1, 1), udpForward("192.168.20.4", 0, 0), udpForward("192.168.20.2", 7000, 7000),
	}
	// 172.16.0.9 is behind a router of one LAN or another, so either bridge may carry its answers.
	want := []forward{udpForward("172.16.0.9", 4500, 4500), udpForward("192.168.20.2", 5000, 5010), udpForward("192.168.20.2", 7000, 7000),
		udpForward("192.168.20.3", 9000, 9000), udpForward("192.168.20.4", 0, 0)}
	if got := networks.forwardsOn("br20", in); !slices.Equal(got, want) {
		t.Errorf("br20 has %v, want %v", got, want)
	}
	for port := range uint16(maxForwardRanges) {
		in = append(in, udpForward("192.168.20.3", 9002+2*port, 9002+2*port))
	}
	want[3] = udpForward("192.168.20.3", 0, 0)
	if got := networks.forwardsOn("br20", in); !slices.Equal(got, want) {
		t.Errorf("a host with %d ranges: %v, want %v", maxForwardRanges+1, got, want)
	}
}

// A forwarded port's answers pass ahead of all that takes a client's traffic: TPROXY, the DROP behind it,
// a fence and, for UDP, the rule that hides them from conntrack.
func TestForwardedAnswersPassAheadOfInterception(t *testing.T) {
	a, b := sharedTargets(t)
	a.Selection, b.Selection = domain.Blocked(), domain.Blocked()
	k := &kernel{}
	want := lanPlan(t, 1, []SlotTarget{a, b}).kernel(func(SlotTarget) bool { return true }, false)
	for i := range want.slots {
		want.slots[i].ipMatcher = testIPMatcher(t, "11.0.0.0/24")
		want.slots[i].forwards = []forward{udpForward("192.168.20.2", 5000, 5010), udpForward("192.168.20.9", 0, 0)}
	}
	answers := []string{
		"-A sidegate-prerouting -i br20 -m conntrack --ctstate DNAT --ctdir REPLY -j MARK --set-xmark 0x800/0x800",
		"-A sidegate-prerouting -i br20 -m mark --mark 0x800/0xffff -j RETURN",
	}
	tracked := []string{
		"-A sidegate-prerouting -s 192.168.20.2/32 -i br20 -p udp -m udp --sport 5000:5010 -j RETURN",
		"-A sidegate-prerouting -s 192.168.20.9/32 -i br20 -p udp -j RETURN",
	}
	ahead := func(chain, first []string, before string) {
		t.Helper()
		at := slices.IndexFunc(chain, func(line string) bool { return strings.Contains(line, before) })
		if at < 0 || !containsRun(chain[:at], first) || strings.Count(strings.Join(chain, "\n"), strings.Join(first, "\n")) != 1 {
			t.Errorf("want %q once, ahead of the first %q:\n%s", first, before, strings.Join(chain, "\n"))
		}
	}
	spec := k.render(want)
	ahead(spec.chains[manglePrerouting], answers, "-m set")
	ahead(spec.chains[rawPrerouting], tracked, "-m set")

	// UPnP opens a port, and nothing of the Networks' own reads as missing until the next pass writes it.
	live := observedChains(spec)
	live.chains[rawPrerouting] = slices.DeleteFunc(live.chains[rawPrerouting], func(line string) bool { return line == tracked[0] })
	if !ready(spec, live, a.Slot.ID) || !ready(spec, live, b.Slot.ID) {
		t.Error("a new forward made a Network unready")
	}
	if got := kinds(diff(spec, live)); !slices.Equal(got, []string{"iptables raw sidegate-prerouting write"}) {
		t.Errorf("a new forward: %q", got)
	}

	// One Network fails. Its fence goes in behind the answers, which the other's rules were also behind.
	want.slots[0].fence, want.slots[0].ipMatcher, want.slots[0].omitDNS = true, nil, true
	fenced := k.render(want)
	ahead(fenced.chains[manglePrerouting], answers, "-j DROP")
	writes := fenceWrites(fenced, observedChains(spec))
	if len(writes) == 0 || writes[0].chain != manglePrerouting {
		t.Fatalf("fence writes %v", kinds(writes))
	}
	ahead(strings.Split(writes[0].text, "\n"), answers, "-j DROP")
	if writes = fenceWrites(fenced, observedChains(kernelSpec{})); len(writes) == 0 {
		t.Fatal("no fence on a bare gateway")
	}
	ahead(strings.Split(writes[0].text, "\n"), answers, "-j DROP")

	// Its answers are no slot's, so what is left of them holds back no Network's removal.
	left := observedChains(kernelSpec{chains: map[chainRef][]string{manglePrerouting: answers, rawPrerouting: tracked}})
	host := a.Slot.Allocation
	host.Ingress.Allow = "192.168.20.2/32"
	if left.hasInterception(host, "br20") {
		t.Error("a forwarded port's answers read as a Network's interception")
	}
}

// Nothing intercepts what no Network here takes, so there is nothing to pass by.
func TestForwardsNeedNothingBesideDirect(t *testing.T) {
	target := smartTarget(t, "")
	want := lanPlan(t, 1, []SlotTarget{target}).kernel(func(SlotTarget) bool { return true }, false)
	want.slots[0].forwards = []forward{udpForward("192.168.20.2", 5000, 5000)}
	spec := (&kernel{}).render(want)
	for _, ref := range []chainRef{rawPrerouting, manglePrerouting} {
		if got := strings.Join(spec.chains[ref], "\n"); strings.Contains(got, "0x800") || strings.Contains(got, "192.168.20.2") {
			t.Errorf("a Direct Network with domain rules alone has %s:\n%s", ref.table, got)
		}
	}
}

// observedChains is a readback of spec's chains.
func observedChains(spec kernelSpec) kernelObs {
	have := observed(spec)
	have.chainsRead = true
	return have
}
