package runtime

import (
	"fmt"
	"maps"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"sidegate/internal/netdiag"
	"sidegate/internal/smartdns"
)

func testIPMatcher(t *testing.T, cidrs ...string) *smartdns.IPMatcher {
	t.Helper()
	m, err := smartdns.CompileIP([]smartdns.IPRule{{ID: "proxy", Action: smartdns.ActionProxy, CIDRs: cidrs}}, smartdns.ActionDirect, nil)
	if err != nil {
		t.Fatal(err)
	}
	return m
}

func TestIPSetHeaders(t *testing.T) {
	const name = "sg4_abcdef012345"
	dump := "Name: foreign\nReferences: ?\nName: " + name + "\nType: hash:net\nReferences: 17\nNumber of entries: 512\n"
	for _, other := range []string{"sg4_", name + "0", "x" + name, name[:15], "sg4_ABCDEF012345", "sg4_gggggggggggg"} {
		dump += "Name: " + other + "\nReferences: 0\nNumber of entries: 0\n"
	}
	sets, err := parseIPSets([]byte(dump))
	if err != nil || len(sets) != 1 || sets[name] != (ipSetHeader{17, 512}) {
		t.Fatalf("headers %v, %v", sets, err)
	}
	for _, fields := range []string{"Number of entries: 1", "References: 0", "References: -1\nNumber of entries: 0", "References: bad\nNumber of entries: 0"} {
		if _, err := parseIPSets([]byte("Name: " + name + "\n" + fields)); err == nil {
			t.Errorf("accepted incomplete header %q", fields)
		}
	}
}

func TestIPSetRestoreAndVerify(t *testing.T) {
	var cidrs []string
	for i := range 131 {
		cidrs = append(cidrs, fmt.Sprintf("11.1.%d.1/32", i))
	}
	m := testIPMatcher(t, cidrs...)
	name := ipSetName(m)
	if len(name) != 16 || name != "sg4_"+m.CandidateDigest() || !ownedIPSet.MatchString(name) || ipSetName(nil) != "" || directSetName(m) != "" || directSetName(nil) != "" {
		t.Fatalf("set name %q", name)
	}
	next := name + "_next"
	fill := "ipset restore -!\ncreate " + next + " hash:net family inet hashsize 128 maxelem 256\nflush " + next + "\n"
	for _, cidr := range cidrs {
		fill += "add " + next + " " + cidr + "\n"
	}
	fill += "ipset list -t " + next + "\n"
	short := "ipset " + name + ": got 7 entries, want 131"
	// A set the rules may name is never written to, only replaced by one that holds everything.
	for _, c := range []struct {
		name    string
		have    ipSetHeaders
		entries int
		fails   string // The command that does.
		then    string
		err     string
	}{
		{"no set", nil, 131, "", "ipset rename " + next + " " + name + "\n", ""},
		{"a set short of addresses", ipSetHeaders{name: {9, 7}}, 131, "", "ipset swap " + next + " " + name + "\nipset destroy " + next + "\n", ""},
		{"a restore short of addresses", ipSetHeaders{name: {9, 7}}, 7, "", "", short},
		{"a failed swap", ipSetHeaders{name: {9, 7}}, 131, "swap", "ipset swap " + next + " " + name + "\n", "exit status 1"},
		{"a failed destroy", ipSetHeaders{name: {9, 7}}, 131, "destroy", "ipset swap " + next + " " + name + "\nipset destroy " + next + "\n", ""},
	} {
		t.Run(c.name, func(t *testing.T) {
			calls := smartDNSTools(t, `case "$2" in
	"`+c.fails+`") exit 1 ;;
	restore) cat >>"$DNS_LOG" ;;
	list) echo "Name: $4
References: 0
Number of entries: `+fmt.Sprint(c.entries)+`" ;;
	swap | rename | destroy) ;;
	*) exit 2 ;;
	esac`)
			k, have := &kernel{ipsetsClean: true}, kernelObs{ipsets: maps.Clone(c.have)}
			_, err := k.ensureIPSets(t.Context(), ipSets(m), &have)
			if got := calls(); got != fill+c.then || k.ipsetsClean {
				t.Fatalf("clean %v, calls %s", k.ipsetsClean, got)
			}
			if c.err != "" {
				if err == nil || !strings.Contains(err.Error(), c.err) || !maps.Equal(have.ipsets, c.have) {
					t.Fatalf("%v, have %v", err, have.ipsets)
				}
				return
			}
			if want := (ipSetHeader{c.have[name].references, 131}); err != nil || have.ipsets[name] != want || !have.hasIPSet(m) {
				t.Fatalf("%v, have %v", err, have.ipsets)
			}
			if steps, err := k.ensureIPSets(t.Context(), ipSets(m), &have); err != nil || len(steps) != 0 || calls() != fill+c.then {
				t.Fatalf("a whole set was replaced: %v, %v", steps, err)
			}
		})
	}
}

// Under a Direct default a flushed set lets what its rules name out by the WAN: nothing fences the Network,
// and it has no WAN guard. It isn't ready for as long as that lasts, and each pass tries to fill the set
// again, swapping it in only whole.
func TestAFlushedSetUnderDirectIsNotReadyUntilRepaired(t *testing.T) {
	w, plan, spec := blockOnlyWorker(t, nil)
	set := ipSetName(spec.bridges[smartBridgeKey{"dns", "br20"}].ipMatcher)
	if len(spec.wan[0].rules)+len(spec.wan[1].rules) != 0 {
		t.Fatalf("a Direct default has a WAN guard: %+v", spec.wan)
	}
	dir := t.TempDir()
	t.Setenv("SETS", dir)
	write := func(name, text string) {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	calls := smartDNSTools(t, `header() { echo "Name: $1
References: $2
Number of entries: $(cat "$SETS/$1")"; }
	case "$*" in
	iptables-save) echo '`+saveOf(spec, "iptables")+`' ;;
	ip6tables-save) echo '`+saveOf(spec, "ip6tables")+`' ;;
	"iptables-restore "*) cat >>"$DNS_LOG" ;;
	"ip -N rule show") echo '`+smartDNSMarkRule("br20")+`' ;;
	"ip -N route show table 100") echo "2 default dev lo proto 85 scope 254" ;;
	"ip -6 -N rule show" | *"route show table 8585") ;;
	"systemctl show "*) echo "ActiveState=inactive" ;;
	"ipset list -t") header `+set+` 9 ;;
	"ipset list -t `+set+`_next") header `+set+`_next 0 ;;
	"ipset restore -!") cat >/dev/null; [ ! -e "$SETS/broken" ] || exit 1; echo 1 >"$SETS/`+set+`_next" ;;
	"ipset swap `+set+`_next `+set+`") mv "$SETS/`+set+`_next" "$SETS/`+set+`" ;;
	"ipset destroy `+set+`_next") ;;
	*) exit 2 ;;
	esac`)
	const repaired = "the repair works"
	for _, step := range []struct {
		name            string
		entries, broken bool
		ready           bool
		swaps           int
	}{
		{"whole", true, false, true, 0},
		{"flushed, and the repair fails", false, true, false, 0},
		{"still", false, true, false, 0},
		{repaired, false, false, true, 1},
		{"whole again", true, false, true, 1},
	} {
		if step.name == "whole" {
			write(set, "1")
		} else if !step.entries {
			write(set, "0")
		}
		os.Remove(filepath.Join(dir, "broken"))
		if step.broken {
			write("broken", "")
		}
		report, err := w.pass(t.Context(), plan)
		log := calls()
		one := report.Slots[0]
		if step.name == repaired {
			// Connections it let out are evicted before it is ready, over a netlink this test doesn't have.
			if err != nil && !strings.Contains(err.Error(), "Smart DNS IPv4 conntrack: ") {
				t.Errorf("%s: %v", step.name, err)
			}
			w.dns.bound[smartBridgeKey{"dns", "br20"}].flushed = set
		} else if (err == nil) != step.ready || one.SmartDNS.DNSReady != step.ready || (one.Phase == Ready) != step.ready {
			t.Errorf("%s: phase %v, %+v, error %v", step.name, one.Phase, one.SmartDNS, err)
		}
		if swaps := strings.Count(log, "ipset swap "); swaps != step.swaps {
			t.Errorf("%s: %d swaps, want %d:\n%s", step.name, swaps, step.swaps, log)
		}
		if strings.Contains(log, "-A sidegate-prerouting") || strings.Contains(log, "pref 101") {
			t.Errorf("%s: the Network's rules changed:\n%s", step.name, log)
		}
	}
}

func TestIPSetConvergeSwitch(t *testing.T) {
	fakeLinks(t, nil)
	k := &kernel{}
	a := smartTarget(t, "192.168.20.2/32").Slot.Allocation
	spec := func(m *smartdns.IPMatcher) kernelSpec {
		return k.render(kernelWant{slots: []plumbing{{Slot: "dns", bridge: testBinding("br20", "192.168.20.1/24"), Allocation: a, ips: true, ipMatcher: m}}})
	}
	old := testIPMatcher(t, "11.0.0.10/32")
	next := testIPMatcher(t, "11.0.0.20/32")
	before, want := spec(old), spec(next)
	have := observed(before)
	have.ipsets = ipSetHeaders{ipSetName(old): {9, 1}}
	t.Setenv("OLD_SET", ipSetName(old))
	t.Setenv("NEW_SET", ipSetName(next))
	calls := smartDNSTools(t, `case "$*" in
	"ipset restore -!") cat >>"$DNS_LOG" ;;
	"ipset list -t ${NEW_SET}_next") echo "Name: $4
References: 0
Number of entries: 1" ;;
	"ipset rename ${NEW_SET}_next $NEW_SET") ;;
	"iptables-restore -w 5 --noflush") cat >>"$DNS_LOG" ;;
	iptables-save) echo '`+saveOf(want, "iptables")+`' ;;
	ip6tables-save) echo '`+saveOf(want, "ip6tables")+`' ;;
	"ip -N rule show") echo '`+smartDNSMarkRule("br20")+`' ;;
	"ip -N route show table 100") echo "2 default dev lo proto 85 scope 254" ;;
	"ipset list -t") echo "Name: $OLD_SET
References: 0
Number of entries: 1
Name: $NEW_SET
References: 9
Number of entries: 1
Name: sg4_eeeeeeeeeeee
References: 1
Number of entries: 10
Name: sg4_ffffffffffff
References: 0
Number of entries: 0
Name: sg4_aaaaaaaaaaaa_next
References: 0
Number of entries: 5
Name: sg4_fffffffffffff
References: 0
Number of entries: 0" ;;
	"ipset destroy $OLD_SET"|"ipset destroy sg4_ffffffffffff"|"ipset destroy sg4_aaaaaaaaaaaa_next")
		[ "$(grep -c '^COMMIT' "$DNS_LOG")" = 4 ] || { echo EBUSY >&2; exit 1; } ;;
	*) exit 2 ;;
	esac`)
	after, steps, err := k.converge(t.Context(), want, have, nil)
	log := calls()
	verify := strings.Index(log, "ipset rename "+ipSetName(next)+"_next "+ipSetName(next)+"\n")
	if err != nil || after.readErr != nil || !ready(want, after, "dns") ||
		!strings.HasPrefix(log, "ipset restore -!\ncreate "+ipSetName(next)+"_next hash:net family inet hashsize 64 maxelem 64\n") ||
		verify < 0 || strings.Index(log, "iptables-restore") < verify || strings.LastIndex(log, "ipset list -t\n") < strings.LastIndex(log, "iptables-restore") ||
		!strings.Contains(log, "ipset destroy "+ipSetName(old)+"\n") || !strings.Contains(log, "ipset destroy sg4_ffffffffffff\n") ||
		!strings.Contains(log, "ipset destroy sg4_aaaaaaaaaaaa_next\n") || strings.Count(log, "ipset destroy") != 3 || len(after.ipsets) != 2 {
		t.Fatalf("switch: %v, %v, %v\n%s", err, after.readErr, steps, log)
	}
	if _, steps, err := k.converge(t.Context(), want, after, nil); err != nil || len(steps) != 0 || calls() != log {
		t.Fatalf("replayed on steady state: %v %v\n%s", steps, err, calls())
	}
}

func TestIPSetIncompleteRestoreKeepsOldReferences(t *testing.T) {
	k := &kernel{}
	p := plumbing{Slot: "dns", bridge: testBinding("br20", "192.168.20.1/24"), Allocation: smartTarget(t, "").Slot.Allocation, ips: true, ipMatcher: testIPMatcher(t, "11.0.0.10/32")}
	have := observed(k.render(kernelWant{slots: []plumbing{p}}))
	have.ipsets = ipSetHeaders{ipSetName(p.ipMatcher): {9, 1}}
	p.ipMatcher = testIPMatcher(t, "11.0.0.20/32")
	want := k.render(kernelWant{slots: []plumbing{p}})
	calls := smartDNSTools(t, `case "$2" in
	restore) cat >/dev/null ;;
	list) echo "Name: $4
References: 0
Number of entries: 0" ;;
	*) exit 2 ;;
	esac`)
	after, _, err := k.converge(t.Context(), want, have, nil)
	if err == nil || !strings.Contains(err.Error(), "got 0 entries") || !slices.Equal(after.chains[manglePrerouting], have.chains[manglePrerouting]) ||
		strings.Contains(calls(), "iptables-restore") || strings.Contains(calls(), "destroy") {
		t.Fatalf("failed restore: %v\n%s", err, calls())
	}
}

func TestIPSetOptionalReadFailure(t *testing.T) {
	for _, tc := range []struct {
		name, command string
		absent        bool
	}{
		{"missing", "exit 127", true},
		{"unsupported", "echo 'ipset v7.17: Kernel error received: Protocol not supported' >&2; exit 1", true},
		{"permission", "echo 'ipset v7.17: Kernel error received: Operation not permitted' >&2; exit 1", false},
		{"unrelated", "echo 'list failed: Protocol not supported' >&2; exit 1", false},
		{"interrupted", "exit 124", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			k := &kernel{}
			smartDNSTools(t, tc.command)
			if _, err := k.observeIPSets(t.Context(), false); (err == nil) != tc.absent {
				t.Fatalf("optional inventory: %v", err)
			}
			if _, err := k.observeIPSets(t.Context(), true); err == nil {
				t.Fatal("missing ipset not reported for IP routing")
			}
		})
	}
}

func TestIPSetConntrackScope(t *testing.T) {
	n := dnsClients(map[string][]netip.Prefix{
		"br20": {netip.MustParsePrefix("192.168.20.1/24")},
		"br21": {netip.MustParsePrefix("192.168.21.1/24")},
		"wan0": {netip.MustParsePrefix("11.0.0.1/24")},
	})
	m := testIPMatcher(t, "11.0.0.0/24")
	const broad = "192.168.0.0/16"
	for _, allow := range []string{"", broad, "192.168.20.2/32,192.168.20.4/32"} {
		tgt := smartTarget(t, allow)
		b := tgt.Bridges[0]
		b.Prefixes = append(b.Prefixes, netip.MustParsePrefix("192.168.22.0/24"))
		match := ipSetClients(n, tgt.Slot.Allocation.Ingress, b, m)
		for _, tc := range []struct {
			src, dst string
			want     bool
		}{
			{"192.168.20.2", "11.0.0.10", true},
			{"192.168.20.4", "11.0.0.20", true},
			{"192.168.20.3", "11.0.0.10", allow == "" || allow == broad},
			{"192.168.22.2", "11.0.0.10", allow == "" || allow == broad},
			{"192.168.99.5", "11.0.0.10", allow == broad},
			{"192.168.20.2", "11.0.0.1", false},
			{"192.168.20.2", "11.0.1.10", false},
			{"192.168.20.1", "11.0.0.10", false},
			{"192.168.21.2", "11.0.0.10", false},
		} {
			entry := netdiag.ConntrackEntry{Orig: netdiag.ConntrackTuple{SrcIP: netip.MustParseAddr(tc.src), DstIP: netip.MustParseAddr(tc.dst)}}
			if match(entry) != tc.want {
				t.Errorf("allow %q: %+v", allow, tc)
			}
		}
	}
}

func TestFlushIPv6WANOnly(t *testing.T) {
	have := kernelObs{
		addrs: map[string][]netip.Prefix{
			"br20": {netip.MustParsePrefix("fd20::1/64"), netip.MustParsePrefix("2001:db8:20::1/64"), netip.MustParsePrefix("fe80::1/64")},
			"br21": {netip.MustParsePrefix("fd21::1/64"), netip.MustParsePrefix("2001:db8:21::1/64")},
			"wan0": {netip.MustParsePrefix("2001:db8:1::1/64")},
		},
		jumps:  map[chainRef][]int{filterForward6: {0}},
		chains: map[chainRef][]string{filterForward6: rejectWAN6("br20")},
	}
	d := smartRuntime{}
	var swept bool
	err := d.flushIPv6(have, func(family uint8, match netdiag.ConntrackMatcher) (int, error) {
		if family != netdiag.AFInet6 {
			t.Fatalf("family %d", family)
		}
		swept = true
		for _, tc := range []struct {
			src, dst string
			want     bool
		}{
			{"2001:db8:20::2", "2606:4700:4700::1111", true},
			{"fd20::2", "3fff::1", true},
			{"fd20::2", "4000::1", false},
			{"fd20::2", "2001:db8:1::1", false},
			{"fd20::2", "fd20::1", false},
			{"fd20::2", "fd20::3", false},
			{"fd20::2", "fd21::3", false},
			{"fd20::2", "2001:db8:20::3", false},
			{"fd20::2", "2001:db8:21::3", false},
			{"fd20::2", "fe80::2", false},
			{"fe80::2", "2606:4700:4700::1111", false},
			{"fd21::2", "2606:4700:4700::1111", false},
			{"fd20::1", "2606:4700:4700::1111", false},
		} {
			entry := netdiag.ConntrackEntry{Orig: netdiag.ConntrackTuple{SrcIP: netip.MustParseAddr(tc.src), DstIP: netip.MustParseAddr(tc.dst), DstPort: 53}}
			if match(entry) != tc.want {
				t.Errorf("%s -> %s: want selected=%t", tc.src, tc.dst, tc.want)
			}
		}
		return 0, nil
	})
	if err != nil || !swept || !d.flushed6["br20"] || d.flushed6["br21"] {
		t.Fatalf("sweep=%t flushed=%v err=%v", swept, d.flushed6, err)
	}
}
