package domain

import (
	"errors"
	"fmt"
	"net/netip"
	"slices"
	"strings"
	"testing"
)

func TestListenerAllocationIsIndependentOfClientsAndReservesEachProtocol(t *testing.T) {
	in := Ingress{Kind: IngressForward, Interfaces: "br20", Port: 3000, Target: "game.example", TargetPort: 53, Network: "tcp"}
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
	base := Ingress{Kind: IngressSmartDNS, Interfaces: "br20"}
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
		func(in *Ingress) { in.Interfaces = "eth0" },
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
	in := Ingress{Kind: IngressSmartDNS, Interfaces: "br10"}
	a, err := AllocateSmartDNS(nil, in, 0)
	if err != nil || !a.IsSmartDNS() || a.IsListener() || a.IsHost() || a.IsVPNClient() ||
		a.Ordinal != 10 || a.DNSPort != 53110 || a.TPROXYPort != 53210 || a.Ingress != in {
		t.Fatalf("first allocation: %+v, %v", a, err)
	}
	taken := []Allocation{a}
	in.Interfaces = "br0,br10,br20"
	if _, err := AllocateSmartDNS(taken, in, 0); !errors.Is(err, ErrBridgeBusy) {
		t.Fatalf("overlapping bridges: %v", err)
	}
	in.Interfaces = "br11"
	lan, err := AllocateListener(Ingress{Kind: IngressProxy, Interfaces: in.Interfaces, Port: 1080}, taken, 0)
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
	in := Ingress{Kind: IngressSmartDNS, Interfaces: "br1"}
	dns, err := AllocateSmartDNS(nil, in, 12)
	if err != nil {
		t.Fatal(err)
	}
	for _, listener := range []Ingress{
		{Kind: IngressProxy, Interfaces: in.Interfaces},
		{Kind: IngressForward, Interfaces: in.Interfaces, Network: "udp", Target: "example.org", TargetPort: 53},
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
			other.Ingress.Interfaces = "br2"
			wantBusy := port == SmartDNSRejectUDPPort
			if _, err := AllocateListener(other.Ingress, []Allocation{dns}, 0); (err != nil) != wantBusy {
				t.Errorf("other listener bridge on %d: %v", port, err)
			}
			if _, err := AllocateSmartDNS([]Allocation{other}, in, dns.Ordinal); (err != nil) != wantBusy {
				t.Errorf("other Smart DNS bridge on %d: %v", port, err)
			}
		}
	}
}

func TestSmartDNSSkipsConflictingDerivedPorts(t *testing.T) {
	in := Ingress{Kind: IngressSmartDNS, Interfaces: "br1,br2"}
	taken := []Allocation{
		{Ordinal: 12, Ingress: Ingress{Kind: IngressProxy, Interfaces: "br1", Port: SmartDNSPort(10)}},
		{Ordinal: 13, Ingress: Ingress{Kind: IngressProxy, Interfaces: "br2", Port: SmartDNSTPROXYPort(11)}},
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

func TestBridgeSelection(t *testing.T) {
	names := []string{"br2", "br0", "br10"}
	got, err := NormalizeBridges(names)
	if err != nil || got != "br0,br10,br2" || names[0] != "br2" {
		t.Fatal(got, err, names)
	}
	in := Ingress{Kind: IngressSmartDNS, Interfaces: got}
	if err := in.Validate(); err != nil || !in.HasBridge("br10") || in.HasBridge("br1") || len(in.BridgeList()) != 3 {
		t.Fatal(in, err)
	}
	if (Ingress{}).HasBridge("") || len((Ingress{}).BridgeList()) != 0 {
		t.Fatal("wrong empty bridge selection")
	}
	in.Allow = "10.0.0.0/8,10.0.10.248/32"
	if err := in.Validate(); err != nil {
		t.Fatal(err)
	}
	var manyBridges, manyAllow []string
	for i := range 17 {
		manyBridges = append(manyBridges, fmt.Sprintf("br%02d", i))
		manyAllow = append(manyAllow, fmt.Sprintf("10.0.%d.0/24", i))
	}
	if err := (Ingress{Kind: IngressSmartDNS, Interfaces: strings.Join(manyBridges, ","), Allow: strings.Join(manyAllow[:16], ",")}).Validate(); err == nil {
		t.Fatal("accepted more than MaxSmartDNSAllowPairs combinations")
	}
	if err := (Ingress{Kind: IngressSmartDNS, Interfaces: strings.Join(manyBridges[:16], ","), Allow: strings.Join(manyAllow[:16], ",")}).Validate(); err != nil {
		t.Fatal(err)
	}
	in.Kind, in.Port = IngressProxy, SmartDNSRejectUDPPort
	if err := in.Validate(); err != nil {
		t.Fatal(err)
	}
	in.Kind, in.Network, in.Target, in.TargetPort = IngressForward, "tcp", "svc.example", 80
	if err := in.Validate(); err != nil {
		t.Fatal(err)
	}
	in.Port = 1080
	other := Ingress{Kind: IngressProxy, Interfaces: "br1,br2", Port: 1080}
	if _, err := AllocateListener(in, []Allocation{{Ingress: other}}, 0); !errors.Is(err, ErrListenerBusy) {
		t.Fatal(err)
	}
	other.Interfaces = "br1"
	if _, err := AllocateListener(in, []Allocation{{Ingress: other}}, 0); err != nil {
		t.Fatal(err)
	}
	var max []string
	for i := range 65 {
		max = append(max, fmt.Sprintf("br%02d", i))
	}
	if _, err := NormalizeBridges(max[:64]); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{"", "br1,br0", "br2,br2", ",br0", "br1,", "br1, br2", "br1,wan0", strings.Join(max, ",")} {
		in.Interfaces = bad
		if in.Validate() == nil {
			t.Errorf("accepted %q", bad)
		}
	}
	for _, port := range []uint16{12341, 12348, HostTPROXYPort, SmartDNSRejectUDPPort} {
		p := Ingress{Kind: IngressProxy, Interfaces: "br0", Port: port}
		if err := p.Validate(); err != nil {
			t.Fatalf("port %d Validate: %v", port, err)
		}
		if _, err := AllocateListener(p, nil, 0); !errors.Is(err, ErrListenerBusy) {
			t.Fatalf("proxy port %d = %v, want ErrListenerBusy", port, err)
		}
	}
	wgTCP := Ingress{Kind: IngressForward, Interfaces: "br0", Port: 51831, Network: "tcp", Target: "svc.example", TargetPort: 80}
	if _, err := AllocateListener(wgTCP, nil, 0); err != nil {
		t.Fatalf("TCP forward on WireGuard port: %v", err)
	}
	wgUDP := wgTCP
	wgUDP.Network = "udp"
	if _, err := AllocateListener(wgUDP, nil, 0); !errors.Is(err, ErrListenerBusy) {
		t.Fatalf("UDP forward on WireGuard port = %v, want ErrListenerBusy", err)
	}
}

func TestAllowPrefixes(t *testing.T) {
	if got, err := (Ingress{}).AllowPrefixes(); err != nil || got != nil {
		t.Fatalf("empty Allow supplied a client scope: %v, %v", got, err)
	}
	const allow = "192.168.1.0/24,10.0.0.7/32"
	if got, err := (Ingress{Allow: allow}).AllowPrefixes(); err != nil || len(got) != 2 || got[0].String()+","+got[1].String() != allow {
		t.Fatalf("allowed networks = %v, %v", got, err)
	}
	for _, bad := range []string{"10.0.0.7", "10.0.0.7/24", "::/0", allow + ",", allow + ",bad", strings.Repeat("10.0.0.0/8,", 64) + "10.0.0.1/32"} {
		if got, err := (Ingress{Allow: bad}).AllowPrefixes(); err == nil || got != nil {
			t.Errorf("invalid Allow %q yielded %v, %v", bad, got, err)
		}
	}
}

func TestSmartDNSSharedNetworks(t *testing.T) {
	in := Ingress{Kind: IngressSmartDNS, Interfaces: "br0,br20", Allow: "10.0.0.0/25,10.1.0.1/32"}
	a, err := AllocateSmartDNS(nil, in, 0)
	if err != nil {
		t.Fatal(err)
	}
	b := Ingress{Kind: IngressSmartDNS, Interfaces: "br0,br30", Allow: "10.0.0.128/25"}
	second, err := AllocateSmartDNS([]Allocation{a}, b, 0)
	if err != nil || a.Ordinal == second.Ordinal || a.DNSPort == second.DNSPort || a.TPROXYPort == second.TPROXYPort {
		t.Fatalf("%+v: %v", second, err)
	}
	for _, allow := range []string{"10.0.0.0/25", "10.0.0.1/32", "10.1.0.0/24", "0.0.0.0/0", "10.5.0.0/16,10.1.0.1/32"} {
		b.Allow = allow
		if _, err := AllocateSmartDNS([]Allocation{a}, b, 0); !errors.Is(err, ErrAllowOverlap) {
			t.Fatalf("%s: %v", allow, err)
		}
	}
	b.Allow = ""
	if _, err := AllocateSmartDNS([]Allocation{a}, b, 0); !errors.Is(err, ErrBridgeBusy) {
		t.Fatal(err)
	}
	whole := Allocation{Ingress: b}
	if _, err := AllocateSmartDNS([]Allocation{whole}, in, 0); !errors.Is(err, ErrBridgeBusy) {
		t.Fatal(err)
	}
	in.Interfaces = "br1"
	if _, err := AllocateSmartDNS([]Allocation{a, second}, in, 0); err != nil {
		t.Fatal(err)
	}
}

func TestCoversAll(t *testing.T) {
	for _, c := range []struct {
		allow, subnets string
		want           bool
	}{
		{"", "", true},
		{"", "192.168.1.0/24", true},
		{"192.168.1.0/24", "", false}, // A bridge that is down has no subnet to have all of.
		{"192.168.1.0/24,192.168.20.9/32", "192.168.1.0/24", true},
		{"192.168.1.0/24,192.168.20.9/32", "192.168.1.1/24", true}, // As an interface has it.
		{"192.168.1.0/24,192.168.20.9/32", "192.168.20.0/24", false},
		{"192.168.1.0/25", "192.168.1.0/24", false},
		{"192.168.1.0/25,192.168.1.128/25", "192.168.1.200/24", true},
		{"192.168.1.0/25,192.168.1.128/26", "192.168.1.0/24", false},
		{"192.168.0.0/16", "192.168.1.0/24", true},
		{"0.0.0.0/0", "192.168.1.0/24", true},
		{"192.168.1.0/24", "192.168.1.0/24,10.0.0.0/24", false},
		{"10.0.0.0/24,192.168.1.0/24", "192.168.1.0/24,10.0.0.0/24", true},
	} {
		var subnets []netip.Prefix
		for _, s := range strings.FieldsFunc(c.subnets, func(r rune) bool { return r == ',' }) {
			subnets = append(subnets, netip.MustParsePrefix(s))
		}
		if got := (Ingress{Allow: c.allow}).CoversAll(subnets); got != c.want {
			t.Errorf("%q has all of %q: %v, want %v", c.allow, c.subnets, got, c.want)
		}
	}
}

func TestWholeNetworks(t *testing.T) {
	in := Ingress{Kind: IngressSmartDNS, Interfaces: "br0,br20", Allow: "192.168.20.9/32", Whole: "br0"}
	if err := in.Validate(); err != nil || !in.HasWhole("br0") || in.HasWhole("br20") || in.HasWhole("") || !slices.Equal(in.WholeList(), []string{"br0"}) {
		t.Fatal(in, err)
	}
	renumbered := []netip.Prefix{netip.MustParsePrefix("10.7.0.0/24"), netip.MustParsePrefix("10.8.0.0/24")}
	for _, subnets := range [][]netip.Prefix{nil, renumbered} {
		if !in.CoversBridge("br0", subnets) || in.CoversBridge("br20", subnets) || !(Ingress{}).CoversBridge("br20", subnets) {
			t.Errorf("who has everyone on %v", subnets)
		}
	}
	in.Whole = "br0,br20"
	if err := in.Validate(); err != nil {
		t.Fatal(err)
	}
	for _, whole := range []string{"br1", "br20,br0", "br0,br0", "br0,", "eth0"} {
		in.Whole = whole
		if in.Validate() == nil {
			t.Errorf("accepted %q", whole)
		}
	}
	in.Whole, in.Allow = "br0", ""
	if in.Validate() == nil {
		t.Error("accepted a whole network with no list")
	}
	if (Ingress{Kind: IngressProxy, Interfaces: "br0", Port: 1080, Allow: "10.0.0.0/8", Whole: "br0"}).Validate() == nil {
		t.Error("accepted a whole network of a proxy's")
	}
	var bridges, allow []string
	for i := range 17 {
		bridges = append(bridges, fmt.Sprintf("br%02d", i))
		allow = append(allow, fmt.Sprintf("10.0.%d.0/24", i))
	}
	many := Ingress{Kind: IngressSmartDNS, Interfaces: strings.Join(bridges, ","), Allow: strings.Join(allow[:16], ","), Whole: "br00"}
	if err := many.Validate(); err != nil {
		t.Errorf("a whole network counts against the list: %v", err)
	}
}

func TestWholeNetworksShareNoClients(t *testing.T) {
	whole := Allocation{Ordinal: 10, Ingress: Ingress{Kind: IngressSmartDNS, Interfaces: "br0,br20", Allow: "192.168.20.9/32", Whole: "br0"}}
	other := Ingress{Kind: IngressSmartDNS, Interfaces: "br0,br30"}
	for _, c := range []struct {
		allow, whole string
		want         error
	}{
		{"", "", ErrBridgeBusy},
		{"10.9.0.0/24", "br0", ErrBridgeBusy},
		{"10.9.0.0/24", "br30", nil},
		{"10.9.0.0/24", "", nil},
		{"192.168.20.9/32", "", ErrAllowOverlap},
		{"0.0.0.0/0", "", ErrAllowOverlap},
	} {
		other.Allow, other.Whole = c.allow, c.whole
		if _, err := AllocateSmartDNS([]Allocation{whole}, other, 0); !errors.Is(err, c.want) {
			t.Errorf("%q with %q whole beside it: %v, want %v", c.allow, c.whole, err, c.want)
		}
		if _, err := AllocateSmartDNS([]Allocation{{Ordinal: 11, Ingress: other}}, whole.Ingress, 0); !errors.Is(err, c.want) {
			t.Errorf("it beside %q with %q whole: %v, want %v", c.allow, c.whole, err, c.want)
		}
	}
	other.Whole = ""
	subnets := []netip.Prefix{netip.MustParsePrefix("192.168.1.0/24"), netip.MustParsePrefix("192.168.2.0/24")}
	for allow, want := range map[string]bool{"192.168.2.7/32": true, "192.168.0.0/16": true, "10.9.0.0/24": false} {
		other.Allow = allow
		if whole.Ingress.ClaimsWhole(other, "br0", subnets) != want || other.ClaimsWhole(whole.Ingress, "br0", subnets) != want {
			t.Errorf("%s has clients of the whole network: want %v", allow, want)
		}
		if other.ClaimsWhole(whole.Ingress, "br30", subnets) || other.ClaimsWhole(whole.Ingress, "br20", subnets) {
			t.Errorf("%s has clients of a bridge no one has whole", allow)
		}
	}
}
