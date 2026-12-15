package domain

import (
	"errors"
	"net/netip"
	"strings"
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

func TestSmartDNSIngress(t *testing.T) {
	base := Ingress{Kind: IngressSmartDNS, Interface: "br20", Address: netip.MustParseAddr("192.168.1.1")}
	if base.Kind.String() != "smartDns" {
		t.Fatal(base.Kind.String())
	}
	for _, allow := range []string{"", "192.168.1.25/32,192.168.1.128/25", strings.Repeat("10.0.0.0/8,", 63) + "10.0.0.0/8"} {
		in := base
		in.Allow = allow
		if err := in.Validate(); err != nil {
			t.Fatalf("refused %q: %v", allow, err)
		}
	}
	for _, change := range []func(*Ingress){
		func(in *Ingress) { in.Interface = "eth0" },
		func(in *Ingress) { in.Address = netip.Addr{} },
		func(in *Ingress) { in.Address = netip.MustParseAddr("2001:db8::1") },
		func(in *Ingress) { in.Address = netip.MustParseAddr("127.0.0.1") },
		func(in *Ingress) { in.Allow = "192.168.1.23/24" },
		func(in *Ingress) { in.Allow = "192.168.1.0/24,::/0" },
		func(in *Ingress) { in.Allow = strings.Repeat("10.0.0.0/8,", 64) + "10.0.0.0/8" },
		func(in *Ingress) { in.Port = 53110 },
		func(in *Ingress) { in.Username = "user" },
		func(in *Ingress) { in.Password = "secret" },
		func(in *Ingress) { in.UDP = true },
		func(in *Ingress) { in.Target = "target.example" },
		func(in *Ingress) { in.TargetPort = 53 },
		func(in *Ingress) { in.Network = "tcp" },
	} {
		in := base
		change(&in)
		if _, err := AllocateSmartDNS(nil, in, 0); err == nil {
			t.Errorf("accepted %+v", in)
		}
	}
	if _, err := AllocateListener(base, nil, 0); err == nil {
		t.Fatal("Smart DNS allocated as a listener")
	}
	if _, err := AllocateSmartDNS(nil, Ingress{}, 0); err == nil {
		t.Fatal("VPN client allocated as Smart DNS")
	}
}

func TestSmartDNSReservesBridgeAndSharesLANOrdinals(t *testing.T) {
	in := Ingress{Kind: IngressSmartDNS, Interface: "br10", Address: netip.MustParseAddr("192.168.1.1")}
	a, err := AllocateSmartDNS(nil, in, 0)
	if err != nil || !a.IsSmartDNS() || a.IsListener() || a.IsHost() || a.IsVPNClient() ||
		a.Ordinal != 10 || a.DNSPort != 53110 || a.TPROXYPort != 53210 || a.Ingress != in {
		t.Fatalf("first allocation: %+v, %v", a, err)
	}
	taken := []Allocation{a}
	in.Address = netip.MustParseAddr("192.168.2.1")
	if _, err := AllocateSmartDNS(taken, in, 0); !errors.Is(err, ErrBridgeBusy) {
		t.Fatalf("same bridge with another address: %v", err)
	}
	in.Interface = "br11"
	lan, err := AllocateListener(Ingress{Kind: IngressProxy, Interface: in.Interface, Address: in.Address, Port: 1080}, taken, 0)
	if err != nil || lan.Ordinal != 11 || lan.IsSmartDNS() {
		t.Fatalf("listener after Smart DNS: %+v, %v", lan, err)
	}
	taken = append(taken, lan)
	for _, ordinal := range []uint8{HostOrdinal, 10, 11, LastListenerOrdinal + 1} {
		if _, err := AllocateSmartDNS(taken, in, ordinal); !errors.Is(err, ErrNoAllocation) {
			t.Errorf("ordinal %d: %v", ordinal, err)
		}
	}
	if last, err := AllocateSmartDNS(taken, in, 41); err != nil || last.Ordinal != 41 || last.DNSPort != 53141 || last.TPROXYPort != 53241 {
		t.Fatalf("last ordinal: %+v, %v", last, err)
	}
	if next, err := AllocateSmartDNS(taken, in, 0); err != nil || next.Ordinal != 12 {
		t.Fatalf("automatic ordinal: %+v, %v", next, err)
	}
}

func TestSmartDNSAndListenerPortConflictsAreSymmetric(t *testing.T) {
	in := Ingress{Kind: IngressSmartDNS, Interface: "br1", Address: netip.MustParseAddr("192.168.1.1")}
	dns, err := AllocateSmartDNS(nil, in, 12)
	if err != nil {
		t.Fatal(err)
	}
	for _, listener := range []Ingress{
		{Kind: IngressProxy, Interface: in.Interface, Address: in.Address},
		{Kind: IngressForward, Interface: in.Interface, Address: in.Address, Network: "udp", Target: "example.org", TargetPort: 53},
	} {
		listener.Port = SmartDNSRejectUDPPort
		if _, err := AllocateListener(listener, nil, 0); !errors.Is(err, ErrListenerBusy) {
			t.Errorf("reserved UDP rejection port available to %s: %v", listener.Kind, err)
		}
		for _, port := range []uint16{dns.DNSPort, dns.TPROXYPort, SmartDNSRejectUDPPort} {
			listener.Port = port
			if _, err := AllocateListener(listener, []Allocation{dns}, 0); !errors.Is(err, ErrListenerBusy) {
				t.Errorf("listener %s on %d: %v", listener.Kind, port, err)
			}
			other := Allocation{Ordinal: 10, Ingress: listener}
			if _, err := AllocateSmartDNS([]Allocation{other}, in, dns.Ordinal); !errors.Is(err, ErrListenerBusy) {
				t.Errorf("Smart DNS over %s on %d: %v", listener.Kind, port, err)
			}
			other.Ingress.Interface = "br2"
			other.Ingress.Address = netip.MustParseAddr("192.168.2.1")
			wantBusy := port == SmartDNSRejectUDPPort
			if _, err := AllocateListener(other.Ingress, []Allocation{dns}, 0); (err != nil) != wantBusy {
				t.Errorf("other listener address on %d: %v", port, err)
			}
			if _, err := AllocateSmartDNS([]Allocation{other}, in, dns.Ordinal); (err != nil) != wantBusy {
				t.Errorf("other Smart DNS address on %d: %v", port, err)
			}
		}
	}
}

func TestSmartDNSSkipsConflictingDerivedPorts(t *testing.T) {
	in := Ingress{Kind: IngressSmartDNS, Interface: "br1", Address: netip.MustParseAddr("192.168.1.1")}
	taken := []Allocation{
		{Ordinal: 12, Ingress: Ingress{Kind: IngressProxy, Interface: "br1", Address: netip.MustParseAddr("192.168.2.1"), Port: SmartDNSPort(10)}},
		{Ordinal: 13, Ingress: Ingress{Kind: IngressProxy, Interface: "br2", Address: in.Address, Port: SmartDNSTPROXYPort(11)}},
	}
	for i, listener := range taken {
		ordinal := uint8(10 + i)
		if _, err := AllocateSmartDNS(taken, in, ordinal); !errors.Is(err, ErrListenerBusy) {
			t.Errorf("fixed ordinal %d: %v", ordinal, err)
		}
		dns, err := AllocateSmartDNS(nil, in, ordinal)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := AllocateListener(listener.Ingress, []Allocation{dns}, 0); !errors.Is(err, ErrListenerBusy) {
			t.Errorf("listener on port %d: %v", listener.Ingress.Port, err)
		}
	}
	got, err := AllocateSmartDNS(taken, in, 0)
	if err != nil || got.Ordinal != 14 || got.DNSPort != SmartDNSPort(14) || got.TPROXYPort != SmartDNSTPROXYPort(14) {
		t.Fatalf("automatic allocation: %+v, %v", got, err)
	}
}
