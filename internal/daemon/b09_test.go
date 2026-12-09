package daemon

import (
	"net/netip"
	"testing"

	"sidegate/internal/domain"
)

// C07: a new slot's /30 avoids the networks the gateway's own interfaces hold, so its DROP never covers
// a LAN's gateway address.
func TestB09_C07_ANewSlotAvoidsTheGatewaysOwnNetworks(t *testing.T) {
	lan := netip.MustParsePrefix("10.70.1.1/24")
	saved := localPrefixes
	localPrefixes = func() []netip.Prefix { return []netip.Prefix{lan} }
	t.Cleanup(func() { localPrefixes = saved })
	r := newRig(t, t.TempDir())
	r.putSlot("slot1", exitIntent(t, "EU", domain.DirectExit()))
	got := r.c.state.slots["slot1"].Slot.Allocation
	if got.Ordinal != 1 || got.Tunnel.Overlaps(lan.Masked()) {
		t.Fatalf("slot1 took %+v over the LAN %s", got, lan.Masked())
	}
}
