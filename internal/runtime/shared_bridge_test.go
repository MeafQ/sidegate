package runtime

import (
	"fmt"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"sidegate/internal/domain"
	"sidegate/internal/netdiag"
)

// kernelHolds makes every tool answer as a kernel that stands as spec has it, and fail any change.
func kernelHolds(t *testing.T, spec kernelSpec) func() string {
	t.Helper()
	var sets, routes strings.Builder
	for name, cidrs := range spec.ipsets {
		fmt.Fprintf(&sets, "Name: %s\nReferences: 9\nNumber of entries: %d\n", name, len(cidrs))
	}
	for range spec.routes {
		routes.WriteString("2 default dev lo proto 85 scope 254\n")
	}
	return smartDNSTools(t, `case "$*" in
	iptables-save) echo '`+saveOf(spec, "iptables")+`' ;;
	ip6tables-save*) echo '`+saveOf(spec, "ip6tables")+`' ;;
	"ip -N rule show") echo '`+strings.Join(append(slices.Clone(spec.rules), spec.wan[0].rules...), "\n")+`' ;;
	"ip -6 -N rule show") echo '`+strings.Join(spec.wan[1].rules, "\n")+`' ;;
	"ip -N route show table 8585") echo '`+wanGuardDump(spec.wan[0])+`' ;;
	"ip -6 -N route show table 8585") echo '`+wanGuardDump(spec.wan[1])+`' ;;
	"ip -N route show table 100") echo '`+routes.String()+`' ;;
	"ip -4 route show table all") ;;
	"ipset list -t") echo '`+sets.String()+`' ;;
	"systemctl show "*) echo "ActiveState=inactive" ;;
	*) echo "CHANGE $*" >>"$DNS_LOG"; cat >>"$DNS_LOG"; exit 1 ;;
	esac`)
}

// bridgeAddrs makes addrs every interface's, with wanSink up where a guard stands.
func bridgeAddrs(t *testing.T, addrs map[string][]netip.Prefix, guarded bool) {
	t.Helper()
	was := interfaceAddrs
	interfaceAddrs = func() (map[string][]netip.Prefix, error) { return addrs, nil }
	t.Cleanup(func() { interfaceAddrs = was })
	links := map[string]int{}
	if guarded {
		links[wanSink] = linkGroup
	}
	fakeLinks(t, links)
	for name := range links {
		if err := os.WriteFile(filepath.Join(sysNet, name, "flags"), []byte("0x1003\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

// networksPlan is a plan of Networks that need no core.
func networksPlan(t *testing.T, generation uint64, slots ...SlotTarget) *Plan {
	t.Helper()
	plan, err := NewPlan(generation, slots, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	return &plan
}

// steadyWorker has b's relays bound and every set compiled, over the kernel its plan ends with.
func steadyWorker(t *testing.T, plan *Plan, addrs map[string][]netip.Prefix) (*Worker, kernelSpec) {
	t.Helper()
	w, err := Open(Options{DataDir: t.TempDir(), RunDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	w.gates.take(plan)
	have := kernelObs{addrs: addrs, chainsRead: true}
	for _, s := range plan.slots {
		if s.inert() {
			continue
		}
		m, err := w.dns.compileIPs(s, addrs)
		if err != nil {
			t.Fatal(err)
		}
		w.dns.ips[s.Slot.ID] = m
		for _, bridge := range s.Bridges {
			key := smartBridgeKey{s.Slot.ID, bridge.Bridge}
			if len(bridge.Addresses) == 0 {
				w.dns.failed[key] = ErrorCodeInterfaceDown
				continue
			}
			b := &smartBinding{bridge: bridge, a: s.Slot.Allocation, relay: &testSmartRelay{}}
			w.dns.bound[key] = b
			if err := w.publishSmartDNS(b, s, unclaimed); err != nil {
				t.Fatal(err)
			}
			b.flushed, b.flushedFor = ipSetName(m), s.Slot.Allocation.Ingress
		}
	}
	w.dns.flushed6 = map[string]bool{"br20": true, "br21": true}
	var spec kernelSpec
	for range 3 { // The guard has to read back before its pings are let to it.
		spec = w.shape(plan.kernel(func(SlotTarget) bool { return false }, false), have, false)
		have = observedChains(spec)
		have.addrs = addrs
	}
	return w, spec
}

func sharedSlot(t *testing.T, id domain.SlotID, ordinal uint8, in domain.Ingress, sel domain.Selection, bridges ...BridgeBinding) SlotTarget {
	t.Helper()
	in.Kind = domain.IngressSmartDNS
	a, err := domain.AllocateSmartDNS(nil, in, ordinal)
	if err != nil {
		t.Fatal(err)
	}
	return SlotTarget{Slot: domain.Slot{ID: id, Allocation: a}, Selection: sel, Bridges: bridges}
}

// A Network with everyone on a bridge refuses its IPv6. Another with clients behind a router there, once
// Direct, has none of that to wait for, and leaves it standing.
func TestADirectNetworkSettlesBesideAWholeSibling(t *testing.T) {
	addrs := map[string][]netip.Prefix{"br20": {netip.MustParsePrefix("192.168.20.1/24"), netip.MustParsePrefix("2001:db8:20::1/64")}}
	bridge := testBinding("br20", "192.168.20.1/24")
	const first = domain.FirstListenerOrdinal
	for _, ruled := range []bool{false, true} {
		t.Run(fmt.Sprintf("with a rule %t", ruled), func(t *testing.T) {
			bridgeAddrs(t, addrs, true)
			a := sharedSlot(t, "whole", first, domain.Ingress{Interfaces: "br20", Allow: "192.168.20.0/24"}, domain.Blocked(), bridge)
			b := sharedSlot(t, "routed", first+1, domain.Ingress{Interfaces: "br20", Allow: "10.9.0.0/24"}, domain.Direct(), bridge)
			if ruled {
				b.Rules = []RuleTarget{{ID: "block", ListDigest: digestOf("ab"), IPs: []string{"11.0.0.12/32"}, Selection: domain.Blocked()}}
			}
			b.CloseOps = []domain.EventID{"direct"}
			plan := networksPlan(t, 1, a, b)
			w, spec := steadyWorker(t, plan, addrs)
			if len(spec.wan[1].rules) != 1 || !slices.Equal(spec.chains[filterForward6], rejectWAN6("br20")) {
				t.Fatalf("the whole Network's IPv6 isn't refused: %q, %q", spec.wan[1].rules, spec.chains[filterForward6])
			}
			calls := kernelHolds(t, spec)
			for range 2 {
				report, err := w.pass(t.Context(), plan)
				if err != nil || strings.Contains(calls(), "CHANGE") {
					t.Fatalf("steps %q, %v\n%s", report.Steps, err, calls())
				}
				for _, s := range report.Slots {
					if s.Phase != Ready || s.ErrorCode != "" || !s.SmartDNS.DNSReady || !s.SmartDNS.ProxyReady {
						t.Fatalf("%s: %+v, %+v", s.Slot, s, s.SmartDNS)
					}
				}
				if got := report.Slots[1]; !got.Applied.IsDirect() || !slices.Equal(got.FlowsClosed, []domain.EventID{"direct"}) {
					t.Fatalf("the Direct Network hasn't landed: %+v", got)
				}
			}
			// The same refusals with no sibling to want them are what a failed delete left.
			alone := networksPlan(t, 2, b)
			w.gates.take(alone)
			have := observedChains(spec)
			have.addrs = addrs
			if _, code := w.smartStatus(alone.slots[0], have); code != ErrorCodeSmartDNSRouting {
				t.Errorf("left alone, its status is %q", code)
			}
		})
	}
}

// A gone bridge needs no DNS guard, no route to the relay and no chain, so a pass has nothing to write
// and to take back.
func TestAMissingBridgeSettles(t *testing.T) {
	for name, sel := range map[string]domain.Selection{"Direct": domain.Direct(), "Block": domain.Blocked()} {
		t.Run(name, func(t *testing.T) {
			addrs := map[string][]netip.Prefix{}
			bridgeAddrs(t, map[string][]netip.Prefix{"eth4": {netip.MustParsePrefix("203.0.113.9/24")}}, !sel.IsDirect())
			gone := BridgeBinding{Bridge: "br20"}
			s := sharedSlot(t, "dns", domain.FirstListenerOrdinal, domain.Ingress{Interfaces: "br20"}, sel, gone)
			s.Rules = []RuleTarget{{ID: "block", ListDigest: digestOf("ab"), Domains: []string{"domain:ads.example"}, IPs: []string{"11.0.0.12/32"}, Selection: domain.Blocked()}}
			plan := networksPlan(t, 1, s)
			w, spec := steadyWorker(t, plan, addrs)
			calls := kernelHolds(t, spec)
			for i := range 2 {
				report, err := w.pass(t.Context(), plan)
				if err != nil || len(report.Steps) != 0 || strings.Contains(calls(), "CHANGE") {
					t.Fatalf("pass %d: steps %q, %v\n%s", i+1, report.Steps, err, calls())
				}
				if code := report.Slots[0].ErrorCode; code != ErrorCodeInterfaceDown {
					t.Fatalf("error %q", code)
				}
			}
		})
	}
}

// mangled is what the chain does with TCP that src opens to dst over bridge: the port that takes it, or the
// verdict that ends it, "native" where the mark takes it past the WAN guard.
func mangled(t *testing.T, chain []string, m map[string][]netip.Prefix, bridge, src, dst string) string {
	t.Helper()
	from, to := netip.MustParseAddr(src), netip.MustParseAddr(dst)
	native := false
	for _, line := range chain {
		words := strings.Fields(line)
		holds := func(flag string, ip netip.Addr) bool {
			cidr := field(words, flag)
			return cidr == "" || netip.MustParsePrefix(cidr).Contains(ip)
		}
		set := field(words, "--match-set")
		if field(words, "-i") != bridge || !holds("-s", from) || !holds("-d", to) || field(words, "-p") != "" && field(words, "-p") != "tcp" ||
			strings.Contains(line, "conntrack") || strings.Contains(line, "addrtype") || strings.Contains(line, "-m mark") ||
			set != "" && !slices.ContainsFunc(m[set], func(p netip.Prefix) bool { return p.Contains(to) }) {
			continue
		}
		switch field(words, "-j") {
		case "MARK":
			native = true
		case "TPROXY":
			return field(words, "--on-port")
		case "RETURN":
			if native {
				return "native"
			}
			return "RETURN"
		default:
			return field(words, "-j")
		}
	}
	return "missed"
}

const publicHost = "198.51.100.7"

// A Network that has everyone on one bridge and a device on another takes whoever is on the first, whatever
// its subnets are now: another one, one more, or none while the bridge has lost its IPv4.
func TestAWholeBridgeIsHeldWhateverItsSubnets(t *testing.T) {
	const v6 = "2001:db8:20::1/64"
	for name, subnets := range map[string][]string{
		"as made":        {"192.168.20.1/24", v6},
		"renumbered":     {"10.7.0.1/24", v6},
		"with one more":  {"10.7.0.1/24", "10.8.0.1/24", v6},
		"with IPv6 only": {v6},
	} {
		t.Run(name, func(t *testing.T) {
			addrs := map[string][]netip.Prefix{"br21": {netip.MustParsePrefix("192.168.21.1/24")}}
			home := BridgeBinding{Bridge: "br20", IPv6: true}
			for _, cidr := range subnets {
				p := netip.MustParsePrefix(cidr)
				addrs["br20"] = append(addrs["br20"], p)
				if p.Addr().Is4() {
					home.Addresses, home.Prefixes = append(home.Addresses, p.Addr()), append(home.Prefixes, p.Masked())
				}
			}
			bridgeAddrs(t, addrs, true)
			in := domain.Ingress{Interfaces: "br20,br21", Allow: "192.168.21.9/32", Whole: "br20"}
			family := sharedSlot(t, "family", domain.FirstListenerOrdinal, in, domain.Blocked(), home, testBinding("br21", "192.168.21.1/24"))
			plan := networksPlan(t, 1, family)
			w, spec := steadyWorker(t, plan, addrs)

			port := fmt.Sprint(family.Slot.Allocation.TPROXYPort)
			chain := spec.chains[manglePrerouting]
			taken := port
			if len(home.Addresses) == 0 {
				taken = "DROP" // Nothing can serve it, and nothing gets out.
			}
			for _, c := range []struct{ bridge, src, want string }{
				{"br20", "192.168.20.7", taken}, {"br20", "10.7.0.7", taken}, {"br20", "10.8.0.7", taken}, {"br21", "192.168.21.9", port}, {"br21", "192.168.21.10", "missed"},
			} {
				if got := mangled(t, chain, spec.ipsets, c.bridge, c.src, publicHost); got != c.want {
					t.Errorf("%s on %s: %s, want %s", c.src, c.bridge, got, c.want)
				}
			}
			if want := []string{wanGuardRule("br21", "192.168.21.9"), wanGuardRule("br20", "all")}; !slices.Equal(spec.wan[0].rules, want) {
				t.Errorf("IPv4 guard %q, want %q", spec.wan[0].rules, want)
			}
			if !slices.Equal(spec.wan[1].rules, []string{wanGuardRule("br20", "all")}) || !slices.Equal(spec.chains[filterForward6], rejectWAN6("br20")) {
				t.Errorf("IPv6 guard %q, refusal %q", spec.wan[1].rules, spec.chains[filterForward6])
			}

			calls := kernelHolds(t, spec)
			report, err := w.pass(t.Context(), plan)
			if err != nil || strings.Contains(calls(), "CHANGE") {
				t.Fatalf("steps %q, %v\n%s", report.Steps, err, calls())
			}
			rows := report.Slots[0].SmartDNS.Bridges
			if up := len(home.Addresses) > 0; !rows[0].IPv6Blocked || rows[0].DNSReady != up || !rows[1].DNSReady {
				t.Errorf("reported %+v", rows)
			}
			for i, path := range WANGuardFiles(w.dns.options.DataDir) {
				if kept, err := os.ReadFile(path); err != nil || !strings.Contains(string(kept), " iif br20 ") {
					t.Errorf("the next boot's IPv%d guard is %q, %v", 4+2*i, kept, err)
				}
			}
		})
	}
}

// Clients behind a router on a bridge someone else has whole stay with the Network that lists them, whichever
// was made first, and the whole one's rules, which name no source, take everyone else there.
func TestListedClientsPassAWholeSibling(t *testing.T) {
	addrs := map[string][]netip.Prefix{"br20": {netip.MustParsePrefix("192.168.20.1/24"), netip.MustParsePrefix("2001:db8:20::1/64")}, "br21": {netip.MustParsePrefix("192.168.21.1/24")}}
	home, desk := testBinding("br20", "192.168.20.1/24"), testBinding("br21", "192.168.21.1/24")
	const first = domain.FirstListenerOrdinal
	const ruledHost = "11.0.0.12"
	for _, routedFirst := range []bool{false, true} {
		for name, c := range map[string]struct {
			exit      domain.Selection
			ruled     bool
			unmatched string
		}{
			"Direct":             {domain.Direct(), false, "native"},
			"Direct with a rule": {domain.Direct(), true, "native"},
			"Block":              {domain.Blocked(), true, "port"},
		} {
			t.Run(fmt.Sprintf("%s, first %t", name, routedFirst), func(t *testing.T) {
				bridgeAddrs(t, addrs, true)
				ordinals := [2]uint8{first, first + 1}
				if routedFirst {
					ordinals = [2]uint8{first + 1, first}
				}
				family := sharedSlot(t, "family", ordinals[0], domain.Ingress{Interfaces: "br20,br21", Allow: "192.168.21.9/32", Whole: "br20"}, domain.Blocked(), home, desk)
				routed := sharedSlot(t, "routed", ordinals[1], domain.Ingress{Interfaces: "br20", Allow: "10.9.0.0/24"}, c.exit, home)
				if c.ruled {
					routed.Rules = []RuleTarget{{ID: "block", ListDigest: digestOf("ab"), IPs: []string{ruledHost + "/32"}, Selection: domain.Blocked()}}
				}
				plan := networksPlan(t, 1, family, routed)
				w, spec := steadyWorker(t, plan, addrs)
				port := func(s SlotTarget) string { return fmt.Sprint(s.Slot.Allocation.TPROXYPort) }
				own := c.unmatched
				if own == "port" {
					own = port(routed)
				}
				byRule := own
				if c.ruled {
					byRule = port(routed)
				}
				check := func(when string, chain []string, sets map[string][]netip.Prefix, whole string) {
					t.Helper()
					for _, p := range []struct{ src, dst, want string }{
						{"192.168.20.7", publicHost, whole}, {"192.168.20.7", ruledHost, whole}, {"10.10.0.7", publicHost, whole},
						{"10.9.0.7", publicHost, own}, {"10.9.0.7", ruledHost, byRule},
					} {
						if got := mangled(t, chain, sets, "br20", p.src, p.dst); got != p.want {
							t.Errorf("%s, %s to %s: %s, want %s\n%s", when, p.src, p.dst, got, p.want, strings.Join(chain, "\n"))
						}
					}
				}
				check("steady", spec.chains[manglePrerouting], spec.ipsets, port(family))
				for _, ref := range []chainRef{rawPrerouting, natPrerouting} {
					pass := slices.Index(spec.chains[ref], passClient("br20", netip.MustParsePrefix("10.9.0.0/24")))
					whole := slices.IndexFunc(spec.chains[ref], func(line string) bool {
						return strings.Contains(line, " -i br20 ") && strings.Contains(line, "--match-set") && field(strings.Fields(line), "-s") == ""
					})
					if pass < 0 || whole < pass {
						t.Errorf("%s passes the listed clients at %d, ahead of %d", ref.table, pass, whole)
					}
				}

				calls := kernelHolds(t, spec)
				for range 2 {
					report, err := w.pass(t.Context(), plan)
					if err != nil || strings.Contains(calls(), "CHANGE") {
						t.Fatalf("steps %q, %v\n%s", report.Steps, err, calls())
					}
					for _, s := range report.Slots {
						if s.Phase != Ready || s.ErrorCode != "" || !s.SmartDNS.DNSReady {
							t.Fatalf("%s: %+v, %+v", s.Slot, s, s.SmartDNS)
						}
					}
				}

				// The guard's rule for everyone holds a Direct Network's clients too, once their mark is gone.
				if c.exit.IsDirect() {
					have := observedChains(spec)
					have.addrs = addrs
					if w.heldOffWAN(routed, "br20", have) {
						t.Error("held off the WAN with its mark in place")
					}
					have.chains[manglePrerouting] = slices.DeleteFunc(slices.Clone(have.chains[manglePrerouting]), func(line string) bool {
						return line == passNative("br20", netip.MustParsePrefix("10.9.0.0/24"))
					})
					if !w.heldOffWAN(routed, "br20", have) {
						t.Error("let out with no mark")
					}
				}

				// A fence for everyone has no source either, and stands after what the sibling has.
				have := observedChains(spec)
				have.addrs = addrs
				w.dns.failed[smartBridgeKey{"family", "br20"}] = ErrorCodeSmartDNSRouting
				fenced := w.shape(plan.kernel(func(SlotTarget) bool { return false }, false), have, false)
				check("fenced", fenced.chains[manglePrerouting], fenced.ipsets, "DROP")
				for _, change := range fenceWrites(fenced, have) {
					if change.chain == manglePrerouting {
						chain := slices.DeleteFunc(strings.Split(change.text, "\n"), func(line string) bool { return !strings.HasPrefix(line, "-A sidegate-prerouting") })
						check("fenced alone", chain, spec.ipsets, "DROP")
					}
				}
			})
		}
	}
}

// Going from a subnet to its whole bridge takes only who is new off their old flows, and the relay and DNS
// admit them.
func TestAWholeBridgeAdmitsWhoComesToIt(t *testing.T) {
	addrs := map[string][]netip.Prefix{"br20": {netip.MustParsePrefix("192.168.20.1/24"), netip.MustParsePrefix("10.8.0.1/24")}, "br21": {netip.MustParsePrefix("192.168.21.1/24")}}
	bridgeAddrs(t, addrs, true)
	home := testBinding("br20", "192.168.20.1/24")
	home.Addresses, home.Prefixes = append(home.Addresses, netip.MustParseAddr("10.8.0.1")), append(home.Prefixes, netip.MustParsePrefix("10.8.0.0/24"))
	was := domain.Ingress{Interfaces: "br20,br21", Allow: "10.9.0.0/24,192.168.20.0/24,192.168.21.9/32"}
	slot := sharedSlot(t, "family", domain.FirstListenerOrdinal, was, domain.Blocked(), home, testBinding("br21", "192.168.21.1/24"))
	w, _ := steadyWorker(t, networksPlan(t, 1, slot), addrs)
	b := w.dns.bound[smartBridgeKey{"family", "br20"}]
	in := slot.Slot.Allocation.Ingress
	in.Allow, in.Whole = "10.9.0.0/24,192.168.21.9/32", "br20"
	if err := w.updateSmartClients(b, in); err != nil {
		t.Fatal(err)
	}
	if p := b.relay.(*testSmartRelay).policy; !p.Whole || p.Allow != in.Allow || len(b.dnsAllow(in)) != 0 {
		t.Errorf("the relay admits %q and whole %t", p.Allow, p.Whole)
	}
	n := dnsClients(addrs)
	for src, want := range map[string]bool{"192.168.20.7": true, "10.8.0.7": true, "10.9.0.7": true, "192.168.21.9": false, "10.10.0.7": false} {
		if got := ipSetClients(n, in, b.bridge, b.ipMatcher)(netdiag.ConntrackEntry{Orig: netdiag.ConntrackTuple{SrcIP: netip.MustParseAddr(src), DstIP: netip.MustParseAddr(publicHost)}}); got != want {
			t.Errorf("sweeps %s on the whole bridge: %t, want %t", src, got, want)
		}
	}
	if sameClients(was, in, "br20") || !sameClients(in, in, "br20") {
		t.Error("the sweep's scope")
	}
}
