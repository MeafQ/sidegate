package domain

import (
	"errors"
	"net/netip"
	"testing"
)

func TestListenerAllocationIsIndependentOfClientsAndReservesEachProtocol(t *testing.T) {
	in := Ingress{Kind: IngressForward, Interface: "br20", Address: netip.MustParseAddr("192.168.1.1"), Port: 3000, Target: "game.example", TargetPort: 53, Network: "tcp"}
	taken := []Allocation{HostAllocation()}
	for i := uint8(1); i < HostOrdinal; i++ {
		taken = append(taken, Allocation{Ordinal: i})
	}
	for i := range MaxListeners {
		in.Port = uint16(3000 + i/2)
		in.Network = []string{"tcp", "udp"}[i%2]
		a, err := AllocateListener(in, taken, 0)
		if err != nil || int(a.Ordinal) != FirstListenerOrdinal+i {
			t.Fatalf("%d: %+v, %v", i, a, err)
		}
		taken = append(taken, a)
		if _, err := AllocateListener(in, taken, 0); !errors.Is(err, ErrListenerBusy) {
			t.Fatalf("duplicate %s: %v", in.Network, err)
		}
	}
	in.Port++
	if _, err := AllocateListener(in, taken, 0); !errors.Is(err, ErrNoAllocation) {
		t.Fatalf("overflow: %v", err)
	}
	taken = append(taken[:HostOrdinal], taken[HostOrdinal+1:]...)
	a, err := AllocateListener(in, taken, 0)
	if err != nil || a.Ordinal != FirstListenerOrdinal {
		t.Fatalf("reuse: %+v, %v", a, err)
	}
	in.Network = "tcp,udp"
	in.Port = 3000
	if _, err := AllocateListener(in, taken, a.Ordinal); !errors.Is(err, ErrListenerBusy) {
		t.Fatalf("one protocol already in use: %v", err)
	}
}
