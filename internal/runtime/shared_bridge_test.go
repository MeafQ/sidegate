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
			b.flushed, b.flushedAllow = ipSetName(m), s.Slot.Allocation.Ingress.Allow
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
