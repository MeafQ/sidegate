package domain

import (
	"errors"
	"net/netip"
	"testing"
)

// C07: a new slot's /30 never lands on an address or network the gateway already holds. The ordinal, and
// with it the link and the ports, stays the lowest free; only the tunnel moves on to the next clean /30.
// An allocation already made is never renumbered, whatever overlaps it now.
func TestB09_C07_AllocateSkipsATunnelTheGatewayUses(t *testing.T) {
	avoid := []netip.Prefix{netip.MustParsePrefix("10.70.1.0/24"), netip.MustParsePrefix("10.70.3.2/32")}
	first, err := Allocate(nil, avoid, SlotKeys{})
	if err != nil || first.Ordinal != 1 || first.PeerListenPort != 51831 || first.TPROXYPort != 12341 || first.Tunnel.String() != "10.70.2.0/30" {
		t.Fatalf("first allocation %+v, %v; want ordinal 1 on 10.70.2.0/30", first, err)
	}
	second, err := Allocate([]Allocation{first}, avoid, SlotKeys{})
	if err != nil || second.Ordinal != 2 || second.Tunnel.String() != "10.70.4.0/30" {
		t.Fatalf("second allocation %+v, %v; want ordinal 2 on 10.70.4.0/30", second, err)
	}

	old := Allocation{Ordinal: 1, Tunnel: netip.MustParsePrefix("10.70.1.0/30"), PeerListenPort: 51831, TPROXYPort: 12341}
	taken := []Allocation{old}
	next, err := Allocate(taken, avoid, SlotKeys{})
	if err != nil || next.Ordinal != 2 || next.Tunnel.String() != "10.70.2.0/30" || taken[0] != old {
		t.Fatalf("beside an overlapping slot: %+v, %v, and it now reads %+v", next, err, taken[0])
	}

	if _, err := Allocate(nil, []netip.Prefix{netip.MustParsePrefix("10.70.0.0/16")}, SlotKeys{}); !errors.Is(err, ErrNoAllocation) {
		t.Fatalf("every /30 the gateway holds: %v", err)
	}
}
