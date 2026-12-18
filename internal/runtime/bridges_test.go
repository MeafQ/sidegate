package runtime

import (
	"net/netip"
	"slices"
	"testing"

	"sidegate/internal/ingress"
)

func testBinding(name, cidr string) BridgeBinding {
	p := netip.MustParsePrefix(cidr)
	return BridgeBinding{Bridge: name, Addresses: []netip.Addr{p.Addr()}, Prefixes: []netip.Prefix{p.Masked()}, IPv6: true}
}

func TestBridgeDiscoveryIdentity(t *testing.T) {
	target := smartTarget(t, "")
	target.Slot.Allocation.Ingress.Interfaces = "br20,br21,br22"
	a, b := testBinding("br20", "192.168.20.1/24"), testBinding("br21", "192.168.21.1/24")
	address := a.Addresses[0]
	extra := netip.MustParsePrefix("192.168.30.1/24")
	a.Addresses = []netip.Addr{extra.Addr(), address, address}
	a.Prefixes = append(a.Prefixes, extra, extra.Masked())
	target.Bridges = []BridgeBinding{b, a}
	plan := lanPlan(t, 1, []SlotTarget{target})
	got := plan.Slots()[0].Bridges
	if len(got) != 3 || got[0].Bridge != "br20" || got[1].Bridge != "br21" || got[2].Bridge != "br22" || len(got[2].Addresses) != 0 ||
		!slices.Equal(got[0].Addresses, []netip.Addr{address, extra.Addr()}) ||
		!slices.Equal(got[0].Prefixes, []netip.Prefix{a.Prefixes[0], extra.Masked()}) {
		t.Fatal(got)
	}
	sent := plan.Identity()
	next := lanPlan(t, 2, plan.Slots())
	a.Addresses[0] = netip.Addr{}
	got[0].Prefixes[0] = netip.Prefix{}
	if !sent.Covers(*next) || !next.Identity().Covers(*plan) {
		t.Fatal("plan retained caller-owned slices")
	}
	for name, change := range map[string]func(*BridgeBinding){
		"addresses": func(b *BridgeBinding) { b.Addresses = b.Addresses[:1] },
		"prefixes":  func(b *BridgeBinding) { b.Prefixes = b.Prefixes[:1] },
		"ipv6":      func(b *BridgeBinding) { b.IPv6 = false },
		"domain":    func(b *BridgeBinding) { b.LocalDomain = "site.lan" },
	} {
		slots := plan.Slots()
		change(&slots[0].Bridges[0])
		next := lanPlan(t, 3, slots)
		if sent.Covers(*next) || slots[0].Slot.Allocation != target.Slot.Allocation {
			t.Errorf("missed %s", name)
		}
	}
	for _, bad := range [][]BridgeBinding{{b, b}, {{Bridge: "br23"}}, {a}, {{Bridge: "br21", Prefixes: []netip.Prefix{netip.MustParsePrefix("::/0")}}}} {
		target.Bridges = bad
		if _, err := NewPlan(2, []SlotTarget{target}, lanServers(t), nil); err == nil {
			t.Errorf("accepted %v", bad)
		}
	}
}

func TestSmartDNSBridgeIdentityAndActivity(t *testing.T) {
	target := smartTarget(t, "")
	a := &target.Slot.Allocation
	a.Ingress.Interfaces = "br20,br21"
	target.Bridges = append(target.Bridges, testBinding("br21", "192.168.21.1/24"))
	plan := lanPlan(t, 1, []SlotTarget{target})
	w, relay := smartTestWorker(t, plan)
	second := &testSmartRelay{}
	w.gates.listeners = map[string]listening{}
	for i, bridge := range target.Bridges {
		r := []*testSmartRelay{relay, second}[i]
		r.sessions = []ingress.Flow{{ID: uint64(i + 1), ClientIP: bridge.Addresses[0].Next().String()}}
		w.gates.listeners[gateName(*a)+":"+bridge.Bridge] = listening{slot: target.Slot.ID, ingress: a.Ingress, l: r}
		w.dns.bound[smartBridgeKey{target.Slot.ID, bridge.Bridge}] = &smartBinding{a: *a, bridge: bridge, relay: r}
	}
	if len(w.gates.flows()) != 2 {
		t.Fatal(w.gates.flows())
	}
	r, err := w.closeRequested(closeRequest{ctx: t.Context(), slot: target.Slot.ID})
	if err != nil || r.LANClosed != 2 || len(w.gates.flows()) != 0 {
		t.Fatal(r, err)
	}
	spec := w.kernel.render(plan.kernel(func(SlotTarget) bool { return true }, true))
	if len(spec.chains[rawOutput]) != 1 {
		t.Fatal(spec.chains[rawOutput])
	}
	obs := observed(spec)
	if !obs.hasInterception(*a, "br20") || !obs.hasInterception(*a, "br21") || obs.hasInterception(*a, "br22") {
		t.Fatal("wrong bridge ownership")
	}
	obs.chains = map[chainRef][]string{rawOutput: spec.chains[rawOutput]}
	if obs.hasInterception(*a, "br20") {
		t.Fatal("shared mark claimed one bridge")
	}
	status, _ := w.smartStatus(target, obs)
	same, _ := w.smartStatus(target, obs)
	if !status.Equal(*same) {
		t.Fatal("identical status not equal")
	}
	same.Bridges[1].Addresses[0] = netip.Addr{}
	if status.Equal(*same) || !target.Bridges[1].Addresses[0].IsValid() {
		t.Fatal("lost a bridge address change")
	}
	same, _ = w.smartStatus(target, obs)
	same.Bridges[0].IPv6Probe.Nonce = "test"
	if status.Equal(*same) {
		t.Fatal("lost a bridge probe")
	}
}
