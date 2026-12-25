package runtime

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"maps"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"sidegate/internal/domain"
)

func labPlumbing(ordinal uint8, open bool) plumbing {
	return plumbing{
		Slot: domain.SlotID("slot" + string('0'+ordinal)),
		Allocation: domain.Allocation{
			Ordinal: ordinal, Tunnel: netip.MustParsePrefix("10.70." + string('0'+ordinal) + ".0/30"),
			PeerListenPort: 51830 + uint16(ordinal), TPROXYPort: 12340 + uint16(ordinal),
			Keys: domain.SlotKeys{ClientPublic: "client" + string('0'+ordinal)},
		},
		HostKey: domain.NewSecret("host" + string('0'+ordinal)),
		Open:    open,
	}
}

// observed is what inspection would read back after spec was applied exactly.
func observed(spec kernelSpec) kernelObs {
	obs := kernelObs{links: map[string]link{}, chains: map[chainRef][]string{}, jumps: map[chainRef][]int{},
		rules: slices.Clone(spec.rules), routes: slices.Clone(spec.routes), wan: spec.wan, allRPFilter: "0"}
	obs.wan[0].sink = len(spec.wan[0].routes) > 0
	for name, cidrs := range spec.ipsets {
		if obs.ipsets == nil {
			obs.ipsets = ipSetHeaders{}
		}
		obs.ipsets[name] = ipSetHeader{references: 9, entries: len(cidrs)}
	}
	for name, l := range spec.links {
		l.slot = ""
		obs.links[name] = l
	}
	for ref, lines := range spec.chains {
		obs.chains[ref] = slices.Clone(lines)
		obs.jumps[ref] = []int{0}
	}
	return obs
}

func kinds(changes []change) []string {
	var out []string
	for _, c := range changes {
		out = append(out, c.String())
	}
	return out
}

func TestDiffFromNothingBuildsGuardBeforeListenersAndOpensLast(t *testing.T) {
	k := &kernel{}
	spec := k.render(kernelWant{slots: []plumbing{labPlumbing(1, true)}})
	got := kinds(diff(spec, kernelObs{allRPFilter: "0"}))
	want := []string{
		"iptables raw sidegate-prerouting write",
		"iptables mangle sidegate-prerouting write",
		"iptables filter sidegate-input write",
		"iptables filter sidegate-output write",
		"ip6tables filter sidegate-input write",
		"ip6tables filter sidegate-output write",
		"ip rule add 99: from all fwmark 0x169 lookup 100 proto 85",
		"ip rule add 100: from all iif pxa1 unreachable proto 85",
		"ip route add local default dev lo proto 85 scope 254 table 100",
		"link pxa1 create",
		"link pxa1 wireguard config",
		"link pxa1 sysctl accept_local=1 rp_filter=0",
		"link pxa1 up",
	}
	if !slices.Equal(got, want) {
		t.Fatalf("changes:\n%s\nwant:\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
}

func TestDiffOfAppliedSpecIsEmpty(t *testing.T) {
	k := &kernel{}
	spec := k.render(kernelWant{slots: []plumbing{labPlumbing(1, true), labPlumbing(2, false)}})
	if got := diff(spec, observed(spec)); len(got) != 0 {
		t.Fatalf("second reconcile would change %v", kinds(got))
	}
}

func TestForeignFlushRewritesOnlyOurChainAndClosesNothingItCanRepair(t *testing.T) {
	k := &kernel{}
	spec := k.render(kernelWant{slots: []plumbing{labPlumbing(1, true)}})
	have := observed(spec)
	mangle := manglePrerouting
	delete(have.jumps, mangle)
	have.rules = have.rules[1:]

	if ready(spec, have, "slot1") {
		t.Fatal("slot ready with its jump and mark rule gone")
	}
	got := diff(spec, have)
	if want := []string{"iptables mangle sidegate-prerouting write", "ip rule add 99: from all fwmark 0x169 lookup 100 proto 85"}; !slices.Equal(kinds(got), want) {
		t.Fatalf("repair = %v, want %v", kinds(got), want)
	}
	payload := got[0].text
	for _, line := range []string{"*mangle", ":sidegate-prerouting - [0:0]", "-I PREROUTING 1 -j sidegate-prerouting", "COMMIT"} {
		if !strings.Contains(payload, line+"\n") {
			t.Errorf("payload lacks %q:\n%s", line, payload)
		}
	}
	if strings.Contains(payload, "-D PREROUTING") || strings.Contains(payload, "-F PREROUTING") {
		t.Errorf("payload touches more than our jump:\n%s", payload)
	}
}

func TestMisplacedOrDuplicatedJumpIsReinsertedFirst(t *testing.T) {
	k := &kernel{}
	spec := k.render(kernelWant{slots: []plumbing{labPlumbing(1, true)}})
	have := observed(spec)
	have.jumps[manglePrerouting] = []int{1, 3}
	got := diff(spec, have)
	if len(got) != 1 {
		t.Fatalf("changes %v", kinds(got))
	}
	if n := strings.Count(got[0].text, "-D PREROUTING -j sidegate-prerouting\n"); n != 2 {
		t.Errorf("deletes %d jumps, want 2:\n%s", n, got[0].text)
	}
}

func TestAddingASlotKeepsTheOtherReady(t *testing.T) {
	k := &kernel{}
	before := k.render(kernelWant{slots: []plumbing{labPlumbing(1, true)}})
	after := k.render(kernelWant{slots: []plumbing{labPlumbing(1, true), labPlumbing(2, false)}})
	have := observed(before)
	if !ready(after, have, "slot1") {
		t.Fatal("adding slot2 made slot1 unready, which would close its gate")
	}
	if ready(after, have, "slot2") {
		t.Fatal("slot2 ready before its plumbing exists")
	}
	for _, c := range diff(after, have) {
		if c.link == "pxa1" {
			t.Errorf("adding slot2 changes pxa1: %s", c)
		}
	}
}

func egressGuard(tunnel string) []string {
	return []string{
		"-A sidegate-output -s " + tunnel + " -o wgclt+ -j RETURN",
		"-A sidegate-output -s " + tunnel + " ! -o lo -j DROP",
	}
}

func TestEachSlotsTunnelLeavesOnlyByAClientOrLoopback(t *testing.T) {
	k := &kernel{}
	spec := k.render(kernelWant{slots: []plumbing{labPlumbing(1, true), labPlumbing(2, false)}})
	output := filterOutput
	chain := spec.chains[output]
	for _, tunnel := range []string{"10.70.1.0/30", "10.70.2.0/30"} {
		if !containsRun(chain, egressGuard(tunnel)) {
			t.Errorf("sidegate-output lacks %s's RETURN by wgclt+ then DROP but by lo:\n%s", tunnel, strings.Join(chain, "\n"))
		}
	}
	var payload string
	for _, c := range diff(spec, kernelObs{allRPFilter: "0"}) {
		if c.kind == chainWrite && c.chain == output {
			payload = c.text
		}
	}
	if !strings.Contains(payload, "-I OUTPUT 1 -j sidegate-output\n") {
		t.Errorf("the guard's chain is not jumped to first in OUTPUT:\n%s", payload)
	}
}

// Only the client UniFi holds for a slot refuses, by its own address: the owner's own clients share the
// name and may hold another of the slot's /30, and UniFi may number a slot's client anything.
func TestAVPNClientRefusesWhatTheCoreWontCarry(t *testing.T) {
	addrs := map[string][]netip.Prefix{
		"wgclt1": {netip.MustParsePrefix("10.99.0.2/32")},
		"wgclt2": {netip.MustParsePrefix("10.70.1.1/32")},
		"wgclt3": {netip.MustParsePrefix("10.70.1.3/32")},
		"wgclt7": {netip.MustParsePrefix("10.70.1.2/30")},
		"pxa1":   {netip.MustParsePrefix("10.70.1.1/30")},
		"br0":    {netip.MustParsePrefix("192.168.1.1/24")},
	}
	refusals := []string{
		"-A sidegate-forward -o wgclt7 -p udp -m udp --dport 443 -j REJECT --reject-with icmp-port-unreachable",
		"-A sidegate-forward -o wgclt7 -p tcp -j RETURN",
		"-A sidegate-forward -o wgclt7 -p udp -j RETURN",
		"-A sidegate-forward -o wgclt7 -j REJECT --reject-with icmp-admin-prohibited",
	}
	refused := labPlumbing(1, true)
	refused.Refused = true
	for _, c := range []struct {
		name string
		want kernelWant
		says []string
	}{
		{"its client is up", kernelWant{slots: []plumbing{labPlumbing(1, true), labPlumbing(2, true)}, addrs: addrs}, refusals},
		{"its gate is closed", kernelWant{slots: []plumbing{labPlumbing(1, false)}, addrs: addrs}, refusals},
		{"it has no client yet", kernelWant{slots: []plumbing{labPlumbing(2, true)}, addrs: addrs}, nil},
		{"UniFi refused it", kernelWant{slots: []plumbing{refused}, addrs: addrs}, nil},
		{"the gateway holds its /30", kernelWant{slots: []plumbing{labPlumbing(1, true)}, addrs: addrs, local: []netip.Addr{netip.MustParseAddr("10.70.1.1")}}, nil},
	} {
		spec := (&kernel{}).render(c.want)
		got, written := spec.chains[filterForward]
		if !slices.Equal(got, c.says) || written != (c.says != nil) {
			t.Errorf("%s: forward chain %q, written %t; want %q", c.name, got, written, c.says)
		}
		bare := observed(spec)
		delete(bare.chains, filterForward)
		delete(bare.jumps, filterForward)
		for _, p := range c.want.slots {
			if !ready(spec, bare, p.Slot) {
				t.Errorf("%s: %s waits for its refusals, whose DROPs stand", c.name, p.Slot)
			}
		}
		if lines := spec.chains[manglePrerouting]; !slices.Contains(lines, "-A sidegate-prerouting -i pxa"+string('0'+c.want.slots[0].Allocation.Ordinal)+" -j DROP") {
			t.Errorf("%s: the link lost its DROP: %q", c.name, lines)
		}
	}
	have := observed((&kernel{}).render(kernelWant{slots: []plumbing{labPlumbing(1, true)}, addrs: addrs}))
	if !slices.ContainsFunc(diff(kernelSpec{}, have), func(c change) bool {
		return c.chain == filterForward && strings.Contains(c.text, "-D FORWARD -j sidegate-forward\n") && strings.Contains(c.text, "-X sidegate-forward\n")
	}) {
		t.Errorf("the last slot's removal leaves its refusals: %q", kinds(diff(kernelSpec{}, have)))
	}
}

func TestASlotIsNotReadyWithoutItsEgressGuard(t *testing.T) {
	k := &kernel{}
	spec := k.render(kernelWant{slots: []plumbing{labPlumbing(1, true), labPlumbing(2, true)}})
	output := filterOutput
	for _, line := range egressGuard("10.70.1.0/30") {
		have := observed(spec)
		i := slices.Index(have.chains[output], line)
		if i < 0 {
			t.Fatalf("render lacks %q", line)
		}
		have.chains[output] = slices.Delete(have.chains[output], i, i+1)
		if ready(spec, have, "slot1") {
			t.Errorf("slot1 ready over a read without %q", line)
		}
		if !ready(spec, have, "slot2") {
			t.Errorf("slot1's missing %q made slot2 unready", line)
		}
		if got := kinds(diff(spec, have)); !slices.Equal(got, []string{"iptables filter sidegate-output write"}) {
			t.Errorf("repair of a missing %q = %v", line, got)
		}
	}
}

func TestEmptySpecRemovesOnlyWhatWeOwn(t *testing.T) {
	k := &kernel{}
	have := observed(k.render(kernelWant{slots: []plumbing{labPlumbing(1, true)}}))
	got := kinds(diff(k.render(kernelWant{}), have))
	want := []string{
		"link pxa1 down",
		"ip rule delete 99: from all fwmark 0x169 lookup 100 proto 85",
		"ip rule delete 100: from all iif pxa1 unreachable proto 85",
		"link pxa1 delete",
		"iptables raw sidegate-prerouting write",
		"iptables mangle sidegate-prerouting write",
		"iptables filter sidegate-input write",
		"iptables filter sidegate-output write",
		"ip6tables filter sidegate-input write",
		"ip6tables filter sidegate-output write",
		"ip route delete local default dev lo proto 85 scope 254 table 100",
	}
	if !slices.Equal(got, want) {
		t.Fatalf("teardown:\n%s\nwant:\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	payload := diff(k.render(kernelWant{}), have)[5].text
	if want := "*mangle\n-D PREROUTING -j sidegate-prerouting\n-F sidegate-prerouting\n-X sidegate-prerouting\nCOMMIT\n"; payload != want {
		t.Fatalf("teardown payload:\n%s", payload)
	}
}

func TestClosingAGateTouchesOnlyItsLink(t *testing.T) {
	k := &kernel{}
	have := observed(k.render(kernelWant{slots: []plumbing{labPlumbing(1, true), labPlumbing(2, true)}}))
	got := kinds(diff(k.render(kernelWant{slots: []plumbing{labPlumbing(1, false), labPlumbing(2, true)}}), have))
	if !slices.Equal(got, []string{"link pxa1 down"}) {
		t.Fatalf("changes %v", got)
	}
}

func TestALongLineHidesNoneAfterIt(t *testing.T) {
	long := strings.Repeat("x", 100<<10)
	if got := lines([]byte("# a comment\n\n first\n" + long + "\nlast")); !slices.Equal(got, []string{"first", long, "last"}) {
		t.Errorf("read %d lines", len(got))
	}
}

func TestParseSaveFindsOurChainsAndJumpPositions(t *testing.T) {
	save := `# Generated by iptables-save v1.8.4
*mangle
:PREROUTING ACCEPT [10:20]
:UBIOS_PREROUTING_USER_HOOK - [0:0]
:sidegate-prerouting - [0:0]
-A PREROUTING -j UBIOS_PREROUTING_USER_HOOK
-A PREROUTING -j sidegate-prerouting
-A UBIOS_PREROUTING_USER_HOOK -d 203.0.113.81/32 -j MARK --set-xmark 0x6b0000/0x7f0000
-A sidegate-prerouting -i pxa1 -j DROP
COMMIT
*filter
:INPUT ACCEPT [0:0]
-A INPUT -j ACCEPT
COMMIT
`
	chains, jumps := parseSave([]byte(save), "iptables")
	mangle := manglePrerouting
	if !slices.Equal(chains[mangle], []string{"-A sidegate-prerouting -i pxa1 -j DROP"}) {
		t.Errorf("mangle chain %q", chains[mangle])
	}
	if !slices.Equal(jumps[mangle], []int{1}) {
		t.Errorf("mangle jumps %v, want [1]", jumps[mangle])
	}
	if _, ok := chains[filterInput]; ok {
		t.Error("filter chain reported without a declaration")
	}
	if _, ok := chains[rawPrerouting]; ok {
		t.Error("raw chain reported for a table iptables-save did not print")
	}
	if v6, _ := parseSave([]byte(save), "ip6tables"); len(v6) != 1 || !slices.Equal(v6[manglePrerouting6], chains[mangle]) {
		t.Errorf("ip6tables-save output read as %v, want its own mangle chain", v6)
	}
}

// UniFi's mangle OUTPUT ORs WAN-failover bits into a new outbound packet's mark before filter OUTPUT, so
// markGuard matches only a server mark's class bits, whatever its ID, and writes the match as
// iptables-save prints it back.
func TestMarkGuardMatchesTheClassBitsAndReadsBackFromSave(t *testing.T) {
	spec := (&kernel{}).render(kernelWant{core: true})
	v4 := []string{
		"-A sidegate-output -o lo -m mark --mark 0x8000/0xc000 -j REJECT --reject-with icmp-port-unreachable",
		"-A sidegate-output -o br+ -m mark --mark 0x8000/0xc000 -j REJECT --reject-with icmp-port-unreachable",
		"-A sidegate-output -m mark --mark 0x8000/0xc000 -m addrtype --dst-type LOCAL -j REJECT --reject-with icmp-port-unreachable",
		"-A sidegate-output -d 0.0.0.0/8 -m mark --mark 0x8000/0xc000 -j REJECT --reject-with icmp-port-unreachable",
		"-A sidegate-output -d 10.0.0.0/8 -m mark --mark 0x8000/0xc000 -j REJECT --reject-with icmp-port-unreachable",
		"-A sidegate-output -d 100.64.0.0/10 -m mark --mark 0x8000/0xc000 -j REJECT --reject-with icmp-port-unreachable",
		"-A sidegate-output -d 127.0.0.0/8 -m mark --mark 0x8000/0xc000 -j REJECT --reject-with icmp-port-unreachable",
		"-A sidegate-output -d 169.254.0.0/16 -m mark --mark 0x8000/0xc000 -j REJECT --reject-with icmp-port-unreachable",
		"-A sidegate-output -d 172.16.0.0/12 -m mark --mark 0x8000/0xc000 -j REJECT --reject-with icmp-port-unreachable",
		"-A sidegate-output -d 192.168.0.0/16 -m mark --mark 0x8000/0xc000 -j REJECT --reject-with icmp-port-unreachable",
		"-A sidegate-output -d 198.18.0.0/15 -m mark --mark 0x8000/0xc000 -j REJECT --reject-with icmp-port-unreachable",
		"-A sidegate-output -d 224.0.0.0/4 -m mark --mark 0x8000/0xc000 -j REJECT --reject-with icmp-port-unreachable",
		"-A sidegate-output -d 240.0.0.0/4 -m mark --mark 0x8000/0xc000 -j REJECT --reject-with icmp-port-unreachable",
		"-A sidegate-output -o lo -m mark --mark 0x2000/0xffff -j REJECT --reject-with icmp-port-unreachable",
		"-A sidegate-output -o br+ -m mark --mark 0x2000/0xffff -j REJECT --reject-with icmp-port-unreachable",
		"-A sidegate-output -m mark --mark 0x2000/0xffff -m addrtype --dst-type LOCAL -j REJECT --reject-with icmp-port-unreachable",
		"-A sidegate-output -d 0.0.0.0/8 -m mark --mark 0x2000/0xffff -j REJECT --reject-with icmp-port-unreachable",
		"-A sidegate-output -d 10.0.0.0/8 -m mark --mark 0x2000/0xffff -j REJECT --reject-with icmp-port-unreachable",
		"-A sidegate-output -d 100.64.0.0/10 -m mark --mark 0x2000/0xffff -j REJECT --reject-with icmp-port-unreachable",
		"-A sidegate-output -d 127.0.0.0/8 -m mark --mark 0x2000/0xffff -j REJECT --reject-with icmp-port-unreachable",
		"-A sidegate-output -d 169.254.0.0/16 -m mark --mark 0x2000/0xffff -j REJECT --reject-with icmp-port-unreachable",
		"-A sidegate-output -d 172.16.0.0/12 -m mark --mark 0x2000/0xffff -j REJECT --reject-with icmp-port-unreachable",
		"-A sidegate-output -d 192.168.0.0/16 -m mark --mark 0x2000/0xffff -j REJECT --reject-with icmp-port-unreachable",
		"-A sidegate-output -d 198.18.0.0/15 -m mark --mark 0x2000/0xffff -j REJECT --reject-with icmp-port-unreachable",
		"-A sidegate-output -d 224.0.0.0/4 -m mark --mark 0x2000/0xffff -j REJECT --reject-with icmp-port-unreachable",
		"-A sidegate-output -d 240.0.0.0/4 -m mark --mark 0x2000/0xffff -j REJECT --reject-with icmp-port-unreachable",
	}
	v6 := []string{
		"-A sidegate-output -o lo -m mark --mark 0x8000/0xc000 -j REJECT --reject-with icmp6-port-unreachable",
		"-A sidegate-output -o br+ -m mark --mark 0x8000/0xc000 -j REJECT --reject-with icmp6-port-unreachable",
		"-A sidegate-output -m mark --mark 0x8000/0xc000 -m addrtype --dst-type LOCAL -j REJECT --reject-with icmp6-port-unreachable",
		"-A sidegate-output -d ::1/128 -m mark --mark 0x8000/0xc000 -j REJECT --reject-with icmp6-port-unreachable",
		"-A sidegate-output -d fc00::/7 -m mark --mark 0x8000/0xc000 -j REJECT --reject-with icmp6-port-unreachable",
		"-A sidegate-output -d fe80::/10 -m mark --mark 0x8000/0xc000 -j REJECT --reject-with icmp6-port-unreachable",
		"-A sidegate-output -d ff00::/8 -m mark --mark 0x8000/0xc000 -j REJECT --reject-with icmp6-port-unreachable",
		"-A sidegate-output -m mark --mark 0x2000/0xffff -j REJECT --reject-with icmp6-port-unreachable",
	}
	if !slices.Equal(spec.chains[outputV4], v4) {
		t.Errorf("IPv4 guard\n%s\nwant\n%s", strings.Join(spec.chains[outputV4], "\n"), strings.Join(v4, "\n"))
	}
	if !slices.Equal(spec.chains[outputV6], v6) {
		t.Errorf("IPv6 guard\n%s\nwant\n%s", strings.Join(spec.chains[outputV6], "\n"), strings.Join(v6, "\n"))
	}

	// What the gateway's -save tools print, UniFi's failover mark beside ours, reads back as rendered.
	have := observed(spec)
	for tool, save := range map[string]string{
		"iptables": `*mangle
:OUTPUT ACCEPT [0:0]
:UBIOS_WF_OUT_JUMP - [0:0]
-A OUTPUT -j UBIOS_WF_OUT_JUMP
-A UBIOS_WF_OUT_JUMP -m conntrack --ctstate NEW -j MARK --set-xmark 0x21940000/0x3ffe0000
COMMIT
*filter
:OUTPUT ACCEPT [0:0]
:sidegate-output - [0:0]
-A OUTPUT -j sidegate-output
` + strings.Join(v4, "\n") + "\nCOMMIT\n",
		"ip6tables": `*filter
:OUTPUT ACCEPT [0:0]
:sidegate-output - [0:0]
-A OUTPUT -j sidegate-output
` + strings.Join(v6, "\n") + "\nCOMMIT\n",
	} {
		chains, _ := parseSave([]byte(save), tool)
		if len(chains) != 1 {
			t.Fatalf("%s-save read as %v, want sidegate-output alone", tool, chains)
		}
		for ref, lines := range chains {
			have.chains[ref] = lines
		}
	}
	for _, c := range diff(spec, have) {
		if c.kind == chainWrite {
			t.Errorf("a saved guard reads back changed: %s", c)
		}
	}
}

func TestParseRulesKeepsOurPreferencesNormalized(t *testing.T) {
	out := "0:\tfrom all lookup 255\n99:\tfrom all fwmark 0x169 lookup 100\n100:\tfrom all iif pxa3 [detached] 7\n32766:\tfrom all lookup 254\n"
	got, err := parseRules([]byte(out))
	if err != nil {
		t.Fatal(err)
	}
	var texts []string
	for _, r := range got {
		texts = append(texts, r.text)
	}
	if want := []string{"0: from all lookup 255", "99: from all fwmark 0x169 lookup 100", "100: from all iif pxa3 unreachable"}; !slices.Equal(texts, want) {
		t.Fatalf("rules %q", texts)
	}
}

// classify runs rules, as `ip -N rule show` prints them, through sortRules with
// slot1 on pxa1.
func classify(t *testing.T, lines ...string) (ours, foreign []string) {
	t.Helper()
	rules, err := parseRules([]byte(strings.Join(lines, "\n")))
	if err != nil {
		t.Fatal(err)
	}
	return sortRules(rules, map[string]ruleReach{"pxa1": {tunnel: netip.MustParsePrefix("10.70.1.0/30")}}, nil)
}

func TestOnlyOurExactRulesInReachAreOurs(t *testing.T) {
	ours, foreign := classify(t,
		"99: from all fwmark 0x169 lookup 100 proto 85",
		"100: from all iif pxa1 7 proto 85",
		"100: from all iif pxa1 7",
		"100: from all iif pxa1 lookup 254 proto 85",
		"99: from all fwmark 0x169 lookup 100",
		"100: from all iif pxa9 7",
		"100: from all iif pxa9 7 proto 85",
		"100: from all iif foreign0 7 proto 85",
	)
	if want := []string{"99: from all fwmark 0x169 lookup 100 proto 85", "100: from all iif pxa1 unreachable proto 85"}; !slices.Equal(ours, want) {
		t.Errorf("ours %q, want %q", ours, want)
	}
	if want := []string{"100: from all iif pxa1 unreachable", "100: from all iif pxa1 lookup 254 proto 85", "99: from all fwmark 0x169 lookup 100"}; !slices.Equal(foreign, want) {
		t.Errorf("foreign %q, want %q: a rule on a link outside reach is neither, marker or no marker", foreign, want)
	}
}

func TestAForeignRuleIsAConflictOnlyIfItCanMatchPxaTraffic(t *testing.T) {
	cases := []struct {
		name, rule string
		conflict   bool
	}{
		{"iif outside our links", "100:\tfrom all iif wg9 [detached] lookup 52", false},
		{"source, then iif outside", "100:\tfrom 10.0.0.0/8 iif wg9 [detached] lookup 52", false},
		{"fwmark, then iif outside", "100:\tfrom all fwmark 0x80000/0xff0000 iif wg9 [detached] lookup 52", false},
		{"destination, then iif outside", "100:\tfrom all to 10.0.0.0/8 iif wg9 [detached] lookup 52", false},
		{"tos, then iif outside", "100:\tfrom all tos 0x10 iif wg9 [detached] lookup 52", false},
		{"negated iif outside", "100:\tnot from all iif wg9 [detached] lookup 52", true},
		{"negated iif on the only link", "100:\tnot from all iif pxa1 lookup 52", false},
		{"fwmark, then iif on our link", "100:\tfrom all fwmark 0x169 iif pxa1 lookup 52", true},
		{"a mark pxa traffic never carries", "100:\tfrom all fwmark 0x1 iif pxa1 7 proto 85", false},
		{"Tailscale's mark", "100:\tfrom all fwmark 0x80000/0xff0000 lookup 52", false},
		{"Tailscale's negated mark at our preference", "100:\tnot from all fwmark 0x80000/0xff0000 lookup 52", true},
		{"Tailscale's negated mark after ours", "5270:\tnot from all fwmark 0x80000/0xff0000 lookup 52", false},
		{"goto after ours", "5290:\tfrom 10.77.0.0/16 goto 32000", false},
		{"goto at our preference", "100:\tfrom all goto 5270 [unresolved]", true},
		{"goto from outside the tunnels", "100:\tfrom 10.77.0.0/16 goto 5270", false},
		{"a source no tunnel holds", "100:\tfrom 10.99.0.1 lookup 52", false},
		{"a source inside the tunnel", "100:\tfrom 10.70.1.2 lookup 52", true},
		{"a destination", "100:\tfrom all to 8.8.8.8 lookup 52", true},
		{"tos", "100:\tfrom all tos 0x10 lookup 52", true},
		{"output device", "100:\tfrom all oif eth4 lookup 52", false},
		{"a selector this reader does not know", "100:\tfrom all dscp 8 lookup 52", true},
		{"before ours", "50:\tfrom all lookup 52", true},
		{"the local table", "0:\tfrom all lookup 255", false},
		{"blackhole", "99:\tfrom all blackhole", true},
		{"after ours", "32765:\tfrom all fwmark 0x10000/0x10000 blackhole", false},
	}
	for _, c := range cases {
		_, foreign := classify(t, c.rule)
		if got := len(foreign) > 0; got != c.conflict {
			t.Errorf("%s: %q: conflict = %v, want %v", c.name, c.rule, got, c.conflict)
		}
	}
}

func TestTeardownRemovesOurRulesWithoutTheirLinksAndNothingUnmarked(t *testing.T) {
	k := &kernel{}
	have := observed(k.render(kernelWant{slots: []plumbing{labPlumbing(1, true)}}))
	clear(have.links)
	parsed, err := parseRules([]byte(strings.Join(append(slices.Clone(have.rules), "100: from all iif pxa1 unreachable"), "\n")))
	if err != nil {
		t.Fatal(err)
	}
	have.rules, have.foreignRules = sortRules(parsed, map[string]ruleReach{}, []string{"pxa1"})
	got := kinds(diff(k.render(kernelWant{}), have))
	for _, c := range got {
		if strings.Contains(c, "rule") && !strings.HasSuffix(c, " proto 85") {
			t.Errorf("teardown touches an unmarked rule: %s", c)
		}
	}
	if !slices.Contains(got, "ip rule delete 100: from all iif pxa1 unreachable proto 85") {
		t.Errorf("teardown kept our pxa1 rule once pxa1 was gone: %v", got)
	}
	if links, shared := conflicts(have); len(links)+len(shared) != 0 {
		t.Errorf("an unmarked rule at a name nobody wants is a conflict: %v %v", links, shared)
	}
}

func TestConflictsAreReportedNotTakenOver(t *testing.T) {
	k := &kernel{}
	have := observed(k.render(kernelWant{slots: []plumbing{labPlumbing(1, true)}}))
	if links, shared := conflicts(have); len(links)+len(shared) != 0 {
		t.Fatalf("our own state reported as conflicts: %v %v", links, shared)
	}
	have.foreignRules = []string{"100: from all iif pxa1 lookup main"}
	have.foreignRoutes = []string{"local default dev lo scope host"}
	have.foreign = []string{"pxa2"}
	have.allRPFilter = "2"
	if links, shared := conflicts(have); len(links) != 3 || len(shared) != 1 {
		t.Fatalf("conflicts %q and %q, want the link, rp_filter and the rule in the links' way, and the route in every slot's", links, shared)
	}
}

// fakeIP puts an ip on PATH that records its arguments, and returns the record.
func fakeIP(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	record := filepath.Join(dir, "calls")
	if err := os.WriteFile(filepath.Join(dir, "ip"), []byte("#!/bin/sh\necho \"$*\" >>"+record+"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	return record
}

// opener is an opening that confirms and records each slot it opens.
type opener struct {
	mu     sync.Mutex
	opened []domain.SlotID
}

func (o *opener) open(_ context.Context, slot domain.SlotID) error {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.opened = append(o.opened, slot)
	return nil
}

func TestAGateOpensOnlyOnAConfirmationCloseGatesCannotInterleave(t *testing.T) {
	calls := fakeIP(t)
	k := &kernel{gateLock: filepath.Join(t.TempDir(), "gates.lock")}
	ctx := context.Background()

	err := k.open(ctx, "slot1", func(context.Context, domain.SlotID) error {
		if lock, err := lockFile(k.gateLock, syscall.LOCK_EX|syscall.LOCK_NB); err == nil {
			lock.Close()
			t.Error("close-gates could take the gate lock between the confirmation and the link up")
		}
		return errors.New("core restarted")
	})
	if err == nil {
		t.Fatal("a failed confirmation opened the gate")
	}
	if err := k.open(ctx, "slot1", nil); err == nil {
		t.Fatal("a gate opened with nothing to confirm it")
	}
	if _, err := os.Stat(calls); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("a tool ran for an opening")
	}

	var o opener
	if err := k.open(ctx, "slot1", o.open); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(o.opened, []domain.SlotID{"slot1"}) {
		t.Errorf("opened %v", o.opened)
	}
	lock, err := lockFile(k.gateLock, syscall.LOCK_EX|syscall.LOCK_NB)
	if err != nil {
		t.Fatal("the gate lock is still held after the gate opened")
	}
	lock.Close()
}

func TestOneLinksFailureStopsOnlyWhatDependsOnIt(t *testing.T) {
	calls := fakeIP(t)
	script := "#!/bin/sh\necho \"$*\" >>" + calls + "\ncase \"$*\" in *pxa1*) echo busy >&2; exit 2;; esac\n"
	if err := os.WriteFile(filepath.Join(filepath.Dir(calls), "ip"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	k := &kernel{gateLock: filepath.Join(t.TempDir(), "gates.lock")}
	spec := k.render(kernelWant{slots: []plumbing{labPlumbing(1, true), labPlumbing(2, true)}})
	var o opener
	confirm := o.open
	changes := []change{
		{kind: ruleAdd, link: "pxa1", text: ingressRule("pxa1")},
		{kind: linkUp, link: "pxa1"},
		{kind: linkUp, link: "pxa2"},
	}
	_, done, err := k.applyAll(context.Background(), changes, spec, kernelObs{}, confirm)
	if err == nil || !strings.Contains(err.Error(), "pxa1") {
		t.Errorf("error = %v, want pxa1's", err)
	}
	if !slices.Equal(done, []string{"link pxa2 up"}) {
		t.Errorf("done %q", done)
	}
	got, _ := os.ReadFile(calls)
	if want := "rule add pref 100 iif pxa1 unreachable proto 85\n"; string(got) != want || !slices.Equal(o.opened, []domain.SlotID{"slot2"}) {
		t.Errorf("ip calls %q, want %q, and opened %v, want slot2: a link whose rule failed must not open", got, want, o.opened)
	}

	os.Remove(calls)
	shared := []change{{kind: ruleAdd, text: "100: from all iif pxa1 unreachable proto 85"}, {kind: linkUp, link: "pxa2"}}
	if _, done, _ := k.applyAll(context.Background(), shared, spec, kernelObs{}, confirm); len(done) != 0 {
		t.Errorf("a gate opened after shared state failed: %q", done)
	}
}

// A gate waits for the chains a slot's own lines stand in. One that can't be written and holds none is
// said, and written again by the next pass.
func TestAGateWaitsOnlyForTheChainsItStandsIn(t *testing.T) {
	addrs := map[string][]netip.Prefix{"wgclt7": {netip.MustParsePrefix("10.70.1.2/30")}}
	k := &kernel{gateLock: filepath.Join(t.TempDir(), "gates.lock")}
	spec := k.render(kernelWant{slots: []plumbing{labPlumbing(1, true)}, addrs: addrs})
	for _, c := range []struct {
		broken chainRef
		opened []domain.SlotID
	}{{filterForward, []domain.SlotID{"slot1"}}, {filterInput, nil}} {
		have := observed(spec)
		delete(have.chains, c.broken)
		delete(have.jumps, c.broken)
		l := have.links["pxa1"]
		l.up = false
		have.links["pxa1"] = l
		restore := filepath.Join(filepath.Dir(fakeIP(t)), "iptables-restore")
		if err := os.WriteFile(restore, []byte("#!/bin/sh\necho 'No chain/target/match by that name' >&2; exit 1\n"), 0o755); err != nil {
			t.Fatal(err)
		}
		var o opener
		_, _, err := k.converge(t.Context(), spec, have, o.open)
		if !slices.Equal(o.opened, c.opened) {
			t.Errorf("with %s unwritten, opened %v, want %v", c.broken.chain, o.opened, c.opened)
		}
		if err == nil || !strings.Contains(err.Error(), c.broken.chain+" write") {
			t.Errorf("error %v, want %s's", err, c.broken.chain)
		}
		if again := kinds(diff(spec, have)); !slices.Contains(again, "iptables filter "+c.broken.chain+" write") {
			t.Errorf("the next pass leaves %s: %q", c.broken.chain, again)
		}
	}
}

func TestWhileTheCoreRunsOnlyRootReachesItsListeners(t *testing.T) {
	k := &kernel{}
	output := filterOutput
	probesOnly := k.render(kernelWant{core: true})
	if want := markGuard("iptables", nil); !slices.Equal(probesOnly.chains[output], want) {
		t.Errorf("a core with no slots guards %q, want its marks' guard alone: its API and probe are sockets only root reaches", probesOnly.chains[output])
	}
	if len(probesOnly.links) != 0 || len(probesOnly.rules) != 0 || len(probesOnly.routes) != 0 {
		t.Error("a core with no slots got slot plumbing")
	}
	if len(probesOnly.chains) != 2 || probesOnly.chains[filterOutput] == nil || probesOnly.chains[filterOutput6] == nil {
		t.Errorf("a core with no slots touched chains outside filter OUTPUT: %v", slices.Collect(maps.Keys(probesOnly.chains)))
	}
	slots := k.render(kernelWant{slots: []plumbing{labPlumbing(2, true), labPlumbing(1, true)}, core: true})
	guard := slots.chains[output][:2]
	if !strings.Contains(guard[0], "-p tcp -m multiport --dports 12341,12342 ") ||
		!strings.Contains(guard[1], "-p udp -m multiport --dports 12341,12342 ") {
		t.Errorf("guard %q", guard)
	}
	if !ready(slots, observed(slots), "slot1") {
		t.Error("the guard ahead of a slot's lines keeps it from reading back ready")
	}
	if got := kinds(diff(k.render(kernelWant{}), observed(probesOnly))); !slices.Contains(got, "iptables filter sidegate-output write") {
		t.Errorf("teardown left the guard: %v", got)
	}
}

func TestDumpReadsBothWireGuardFormats(t *testing.T) {
	for name, dump := range map[string]string{
		"standard": "priv\tpub\t51831\toff\npeer\t(none)\t(none)\t10.70.1.0/30\t0\t0\t0\t25\n",
		"ubiquiti": "priv\tpub\t(none)\t51831\toff\npeer\t(none)\t(none)\t10.70.1.0/30\t0\t0\t0\t25\t0\n",
	} {
		l := link{peers: map[string]peer{}}
		if err := parseDump(&l, "pxa1", []byte(dump)); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if l.privateKey != "priv" || l.listenPort != 51831 || l.peers["peer"] != (peer{allowedIPs: "10.70.1.0/30", keepalive: "25"}) {
			t.Errorf("%s: %+v", name, l)
		}
	}
	if err := parseDump(&link{peers: map[string]peer{}}, "pxa1", []byte("a\tb\tc\n")); err == nil {
		t.Error("a line of another shape was accepted")
	}
}

func TestAHandshakeSaysTheClientIsConnected(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	dump := func(at int64) []byte {
		// Ubiquiti's wg adds a field to each line.
		return fmt.Appendf(nil, "priv\tpub\t0\t51831\toff\npeer\t(none)\t127.0.0.1:1\t10.70.1.2/32\t%d\t1\t2\t25\t0\n", at)
	}
	cases := []struct {
		name string
		at   int64
		up   bool
		want bool
	}{
		{"never", 0, true, false},
		{"just now", now.Unix() - 5, true, true},
		{"a rekey ago", now.Unix() - 125, true, true},
		{"gone quiet", now.Unix() - 200, true, false},
		{"gate closed", now.Unix() - 5, false, false},
	}
	for _, c := range cases {
		l := link{peers: map[string]peer{}, up: c.up}
		if err := parseDump(&l, "pxa1", dump(c.at)); err != nil {
			t.Fatal(err)
		}
		if got := tunnelAlive(l, now); got != c.want {
			t.Errorf("%s: %v", c.name, got)
		}
	}
}

// Step portheld passes only on the refusal of pxa1's own up, which a link writer reports in Go's words
// for the errno, lowercase, where iproute2 capitalised them.
func TestTheHeldPortStepReadsTheRefusalALinkUpReports(t *testing.T) {
	srv := domain.Serving(testRef("srv"))
	plan := &Plan{slots: []SlotTarget{workerTarget(workerSlot("slot1", 1), srv, Passage{}), workerTarget(workerSlot("slot2", 2), srv, Passage{})}}
	fakeLinks(t, map[string]int{"pxa1": linkGroup, "pxa2": linkGroup})
	g := &gates{plan: plan, write: func(string, bool) error { return syscall.EADDRINUSE }}
	k := &kernel{gateLock: filepath.Join(t.TempDir(), "gates.lock"), gates: g}
	want := kernelSpec{links: map[string]link{"pxa1": {slot: "slot1"}, "pxa2": {slot: "slot2"}}}
	open := func(_ context.Context, slot domain.SlotID) error { return g.open(plan, slot, shownOn(srv)) }
	refused := func(c change) string {
		_, err := k.apply(context.Background(), c, want, open)
		if err == nil {
			t.Fatalf("%s was not refused", c)
		}
		return err.Error()
	}
	// go test sees only the files the test itself reads, so without this a cached pass would outlive a change to the script.
	const script = "../../lab/runtime.sh"
	if _, err := os.ReadFile(script); err != nil {
		t.Fatal(err)
	}
	for log, reported := range map[string]bool{
		refused(change{kind: linkUp, link: "pxa1"}):   true,
		refused(change{kind: linkUp, link: "pxa2"}):   false,
		refused(change{kind: linkDown, link: "pxa1"}): false,
	} {
		step := exec.Command("bash", "-c", `source "$1" 2>/dev/null && refused_up pxa1`, "portheld", script)
		step.Stdin = strings.NewReader("pass 3: 1 steps: " + log + "\n")
		if err := step.Run(); (err == nil) != reported {
			t.Errorf("refused_up pxa1 on %q: %v, want reported %t", log, err, reported)
		}
	}
}

// linkMessage is one RTM_NEWLINK message of a dump, as rtnetlink writes it.
func linkMessage(flags uint16, name string, ifiFlags uint32, group uint32) []byte {
	order := binary.NativeEndian
	attr := func(kind uint16, value []byte) []byte {
		b := order.AppendUint16(nil, uint16(4+len(value)))
		b = append(order.AppendUint16(b, kind), value...)
		return append(b, make([]byte, align4(len(b))-len(b))...)
	}
	body := make([]byte, ifinfoHeader)
	order.PutUint32(body[8:], ifiFlags)
	body = append(body, attr(iflaIfname, append([]byte(name), 0))...)
	body = append(body, attr(iflaGroup, order.AppendUint32(nil, group))...)
	return netlinkMessage(rtmNewLink, flags, body)
}

func doneMessage(status int32) []byte {
	return netlinkMessage(nlmsgDone, 0, binary.NativeEndian.AppendUint32(nil, uint32(status)))
}

func netlinkMessage(kind, flags uint16, body []byte) []byte {
	order := binary.NativeEndian
	b := order.AppendUint32(nil, uint32(nlmsgHeader+len(body)))
	b = order.AppendUint16(order.AppendUint16(b, kind), flags)
	b = order.AppendUint32(order.AppendUint32(b, 1), 0)
	return append(b, body...)
}

// A link's up and its group come from one message, so no two moments meet in one link. A dump the
// kernel marks interrupted, or one that ends on an error, is no sample.
func TestALinkSampleIsOneMessage(t *testing.T) {
	whole := slices.Concat(linkMessage(0, "lo", syscall.IFF_UP, 0), linkMessage(0, "pxa1", syscall.IFF_UP, linkGroup),
		linkMessage(0, "pxa2", 0, linkGroup), linkMessage(0, "pxa3", syscall.IFF_UP, 4242), doneMessage(0))
	links, err := parseLinkDump(whole)
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]linkSample{"lo": {up: true}, "pxa1": {up: true, ours: true}, "pxa2": {ours: true}, "pxa3": {up: true}}
	if !maps.Equal(links, want) {
		t.Errorf("the dump read %v, want %v", links, want)
	}
	for name, dump := range map[string][]byte{
		"interrupted":            slices.Concat(linkMessage(0, "pxa1", syscall.IFF_UP, linkGroup), linkMessage(nlmFDumpIntr, "pxa2", 0, linkGroup), doneMessage(0)),
		"ended on an error":      slices.Concat(linkMessage(0, "lo", syscall.IFF_UP, 0), doneMessage(-4)),
		"with no NLMSG_DONE":     linkMessage(0, "pxa1", syscall.IFF_UP, linkGroup),
		"cut inside its message": whole[:20],
	} {
		if links, err := parseLinkDump(dump); err == nil {
			t.Errorf("a dump %s read as %v", name, links)
		}
	}
}

func TestStaleLinkWithoutWireGuardDoesNotFenceNetwork(t *testing.T) {
	k, _, dir := guardKernel(t)
	if err := os.WriteFile(filepath.Join(dir, "sys/pxa1/flags"), []byte("0x1003\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PROBE_DIR", dir)
	target := smartTarget(t, "192.168.20.2/32")
	want := k.render(lanPlan(t, 1, []SlotTarget{target}).kernel(func(SlotTarget) bool { return true }, true))
	calls := smartDNSTools(t, `case "$*" in
	iptables-save) echo '`+saveOf(want, "iptables")+`' ;;
	ip6tables-save) echo '`+saveOf(want, "ip6tables")+`' ;;
	"ip -N rule show") echo '`+strings.Join(want.rules, "\n")+`' ;;
	"ip -N route show table 100") echo "2 default dev lo proto 85 scope 254" ;;
	"ip -4 route show table all"|"ipset list -t") ;;
	"ip link del dev pxa1") mv "$PROBE_DIR/sys/pxa1" "$PROBE_DIR/deleted" ;;
	*) exit 127 ;;
	esac`)
	have := k.observe(t.Context(), want)
	if have.readErr != nil || !have.links["pxa1"].up {
		t.Fatalf("stale link observation: %v\n%s", have.readErr, calls())
	}
	after, steps, err := k.converge(t.Context(), want, have, nil)
	if err != nil || after.readErr != nil || len(after.links) != 0 || !slices.Equal(steps, []string{"link pxa1 down", "link pxa1 delete"}) ||
		!after.bridgeRouting("br20", true) || strings.Contains(calls(), "wg ") || !strings.Contains(calls(), "ip link del dev pxa1") {
		t.Fatalf("steps=%v read=%v err=%v\n%s", steps, after.readErr, err, calls())
	}
}

func TestListenerWithoutIPSet(t *testing.T) {
	fakeLinks(t, nil)
	k := &kernel{}
	proxy := lanSlot("proxy", domain.FirstListenerOrdinal, 1080, "")
	plan := lanPlan(t, 1, []SlotTarget{lanTarget(proxy, domain.Direct())})
	spec := k.render(plan.kernel(func(SlotTarget) bool { return true }, true))
	calls := smartDNSTools(t, `case "$*" in
	iptables-save) echo '`+saveOf(spec, "iptables")+`' ;;
	ip6tables-save) echo '`+saveOf(spec, "ip6tables")+`' ;;
	"ipset list -t") exit 127 ;;
	esac`)
	have := k.observe(t.Context(), spec)
	if _, steps, err := k.converge(t.Context(), spec, have, nil); err != nil || len(steps) != 0 || have.readErr != nil || have.ipsetErr != nil ||
		!k.ipsetsClean || !strings.Contains(calls(), "ipset list -t") {
		t.Fatalf("listener: steps=%v err=%v read=%v ipset=%v\n%s", steps, err, have.readErr, have.ipsetErr, calls())
	}
}

func TestIPSetInventoryRetriesAfterTransientFailure(t *testing.T) {
	fakeLinks(t, nil)
	k := &kernel{}
	calls := smartDNSTools(t, `case "$*" in
	"ipset list -t")
		if [ ! -f "$DNS_LOG.attempt" ]; then
			touch "$DNS_LOG.attempt"; echo "dump interrupted" >&2; exit 1
		fi
		echo "Name: sg4_abcdef012345
References: 0
Number of entries: 1" ;;
	esac`)
	want := kernelSpec{}
	have := k.observe(t.Context(), want)
	if have.readErr != nil || have.ipsetErr == nil || k.ipsetsClean {
		t.Fatalf("read=%v ipset=%v clean=%t", have.readErr, have.ipsetErr, k.ipsetsClean)
	}
	if _, _, err := k.converge(t.Context(), want, have, nil); err == nil || !strings.Contains(err.Error(), "dump interrupted") || k.ipsetsClean {
		t.Fatalf("empty teardown lost inventory error: %v, clean=%t", err, k.ipsetsClean)
	}
	have = k.observe(t.Context(), want)
	if _, _, err := k.converge(t.Context(), want, have, nil); err != nil || !k.ipsetsClean || !strings.Contains(calls(), "ipset destroy sg4_abcdef012345") {
		t.Fatalf("retry: %v\n%s", err, calls())
	}
}

func TestListenerPlanOnlyRequiresBaseGuards(t *testing.T) {
	proxy := lanSlot("proxy", domain.FirstListenerOrdinal, 1080, "")
	forward := lanSlot("forward", domain.FirstListenerOrdinal+1, 8080, "")
	forward.Allocation.Ingress.Kind = domain.IngressForward
	forward.Allocation.Ingress.Target = "example.org"
	forward.Allocation.Ingress.TargetPort = 443
	forward.Allocation.Ingress.Network = "tcp"
	plan := lanPlan(t, 1, []SlotTarget{lanTarget(proxy, domain.Direct()), lanTarget(forward, domain.Direct())})
	spec := (&kernel{}).render(plan.kernel(func(SlotTarget) bool { return true }, true))
	have := observed(spec)
	have.chainsRead = true
	if len(spec.chains) != 2 || !guarded(spec, have) || !plan.NeedsCore(time.Now()) {
		t.Fatalf("listener guard: %+v", spec.chains)
	}
	for ref, rules := range spec.chains {
		if !slices.Equal(rules, markGuard(ref.tool, nil)) || strings.Contains(strings.Join(rules, " "), "-m owner") || strings.Contains(strings.Join(rules, " "), "-m multiport") {
			t.Errorf("non-base guard: %v", rules)
		}
	}
}
