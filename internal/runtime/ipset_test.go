package runtime

import (
	"fmt"
	"net/netip"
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
	if len(name) != 16 || name != "sg4_"+m.CandidateDigest() || !ownedIPSet.MatchString(name) || ipSetName(nil) != "" {
		t.Fatalf("set name %q", name)
	}
	calls := smartDNSTools(t, `case "$*" in
	"ipset restore -!") cat >>"$DNS_LOG" ;;
	"ipset list -t `+name+`") echo "Name: $4
References: 0
Number of entries: 131" ;;
	*) exit 2 ;;
	esac`)
	k := &kernel{}
	if _, err := k.ensureIPSet(t.Context(), m); err != nil {
		t.Fatal(err)
	}
	want := "ipset restore -!\ncreate " + name + " hash:net family inet hashsize 128 maxelem 256\n"
	for _, cidr := range cidrs {
		want += "add " + name + " " + cidr + "\n"
	}
	want += "ipset list -t " + name + "\n"
	if got := calls(); got != want {
		t.Fatalf("restore: %s", got)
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
	"ipset list -t $NEW_SET") echo "Name: $NEW_SET
References: 0
Number of entries: 1" ;;
	"iptables-restore -w 5 --noflush") cat >>"$DNS_LOG" ;;
	"iptables-save -c") echo '`+saveOf(want, "iptables")+`' ;;
	"ip6tables-save -c") echo '`+saveOf(want, "ip6tables")+`' ;;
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
Name: sg4_fffffffffffff
References: 0
Number of entries: 0" ;;
	"ipset destroy $OLD_SET"|"ipset destroy sg4_ffffffffffff")
		[ "$(grep -c '^COMMIT' "$DNS_LOG")" = 4 ] || { echo EBUSY >&2; exit 1; } ;;
	*) exit 2 ;;
	esac`)
	after, steps, err := k.converge(t.Context(), want, have, nil)
	log := calls()
	verify := strings.Index(log, "ipset list -t "+ipSetName(next))
	if err != nil || after.readErr != nil || !ready(want, after, "dns") ||
		!strings.HasPrefix(log, "ipset restore -!\ncreate "+ipSetName(next)+" hash:net family inet hashsize 64 maxelem 64\n") ||
		verify < 0 || strings.Index(log, "iptables-restore") < verify || strings.LastIndex(log, "ipset list -t\n") < strings.LastIndex(log, "iptables-restore") ||
		!strings.Contains(log, "ipset destroy "+ipSetName(old)+"\n") || !strings.Contains(log, "ipset destroy sg4_ffffffffffff\n") ||
		strings.Count(log, "ipset destroy") != 2 || len(after.ipsets) != 2 {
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
	k := &kernel{}
	calls := smartDNSTools(t, "echo unexpected >&2; exit 1")
	if _, err := k.observeIPSets(t.Context(), false); err != nil {
		t.Fatal(err)
	}
	if _, err := k.observeIPSets(t.Context(), true); err == nil {
		t.Fatal("missing ipset not reported for IP routing")
	}
	if calls() != "ipset list -t\nipset list -t\n" {
		t.Fatal(calls())
	}
}

func TestIPSetConntrackScope(t *testing.T) {
	n := dnsClients(map[string][]netip.Prefix{
		"br20": {netip.MustParsePrefix("192.168.20.1/24")},
		"br21": {netip.MustParsePrefix("192.168.21.1/24")},
		"wan0": {netip.MustParsePrefix("11.0.0.1/24")},
	})
	m := testIPMatcher(t, "11.0.0.0/24")
	for _, allow := range []string{"", "192.168.20.2/32,192.168.20.4/32"} {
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
			{"192.168.20.3", "11.0.0.10", allow == ""},
			{"192.168.22.2", "11.0.0.10", allow == ""},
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
