//go:build linux && lab

package runtime

import (
	"net"
	"net/netip"
	"os"
	"strings"
	"testing"

	"sidegate/internal/domain"
)

// A Network with everyone on one bridge and a device on another sends nothing of the first to the WAN while
// UniFi renumbers it, gives it one more subnet or takes its IPv4 away, before the next pass as after it. A
// Direct Network's clients behind a router there still get out.
func TestSmartDNSWholeBridgeLive(t *testing.T) {
	l := newSmartLab(t, "")
	nativeDNS(t)
	labCommand(t, "sysctl", "-qw", "net.ipv4.conf.wan0.rp_filter=2", "net.ipv6.icmp.ratelimit=0", "net.ipv4.icmp_ratelimit=0")
	const moved, added, behind, public6 = "10.77.0.2", "10.78.0.2", "10.9.0.2", "2001:db8:20::2"
	labCommand(t, "ip", "-6", "addr", "add", "2001:db8:20::1/64", "dev", "br20", "nodad")
	mac, err := os.ReadFile("/sys/class/net/br20/address")
	labCheck(t, err)
	var payload *net.TCPListener
	l.wan.enter(t, func() {
		labCommand(t, "ip", "route", "add", "10.0.0.0/8", "via", labGateway4)
		labCommand(t, "ip", "-6", "addr", "add", publicWAN6+"/64", "dev", "web", "nodad")
		payload = labListen(t, wan4+":8443")
	})
	l.peer.enter(t, func() {
		labCommand(t, "ip", "-6", "addr", "add", public6+"/64", "dev", "client", "nodad")
		for _, ip := range []string{moved + "/24", added + "/24", behind + "/32"} {
			labCommand(t, "ip", "addr", "add", ip, "dev", "client")
		}
		// A client goes on sending to a gateway address the bridge has lost.
		labCommand(t, "ip", "neigh", "replace", "192.168.20.1", "lladdr", strings.TrimSpace(string(mac)), "nud", "permanent", "dev", "client")
	})
	seen := l.watchWAN(t)
	silent := func(stage string, clients ...string) {
		t.Helper()
		seen()
		for _, ip := range clients {
			l.peer.knock(t, ip, wan4)
		}
		l.peer.knock(t, public6, publicWAN6)
		for len(l.blocks) > 0 {
			<-l.blocks
		}
		if out := seen(append(clients, public6)...); len(out) != 0 {
			t.Fatalf("%s: the WAN saw %q", stage, out)
		}
		t.Logf("%s: nothing of %v or IPv6 reached the WAN", stage, clients)
	}
	native := func(stage string) {
		t.Helper()
		var c net.Conn
		l.peer.enter(t, func() {
			var err error
			c, err = (&net.Dialer{LocalAddr: &net.TCPAddr{IP: net.ParseIP(behind)}}).DialContext(t.Context(), "tcp", wan4+":8443")
			if err != nil {
				t.Fatalf("%s: the Direct client: %v", stage, err)
			}
		})
		defer c.Close()
		echoLabTCP(t, c, labAccept(t, payload, behind))
	}
	l.peer.knock(t, exitClient, wan4)
	if len(seen(exitClient)) == 0 {
		t.Fatal("without a Network nothing reached the WAN either")
	}

	family := smartTarget(t, "")
	family.Slot.Allocation.Ingress.Interfaces, family.Slot.Allocation.Ingress.Allow, family.Slot.Allocation.Ingress.Whole = "br20,br21", "192.168.21.2/32", "br20"
	family.Selection, family.Rules = domain.Blocked(), nil
	generation := uint64(0)
	var siblings []SlotTarget
	plan := func(cidrs ...string) *Plan {
		t.Helper()
		home := BridgeBinding{Bridge: "br20", IPv6: true}
		for _, cidr := range cidrs {
			p := netip.MustParsePrefix(cidr)
			home.Addresses, home.Prefixes = append(home.Addresses, p.Addr()), append(home.Prefixes, p.Masked())
		}
		family.Bridges = []BridgeBinding{home, testBinding("br21", "192.168.21.1/24")}
		for i := range siblings {
			siblings[i].Bridges = []BridgeBinding{home}
		}
		generation++
		return smartLabPlan(t, generation, append([]SlotTarget{family}, siblings...)...)
	}
	settled := func(p *Plan, up bool) {
		t.Helper()
		l.reconcile(t, p)
		r := l.reconcile(t, p)
		rows := r.Slots[0].SmartDNS.Bridges
		if len(r.Steps) != 0 || rows[0].DNSReady != up || !rows[0].IPv6Blocked || !rows[1].DNSReady || rows[1].IPv6Blocked {
			t.Fatalf("generation %d: %+v, steps %v", p.generation, rows, r.Steps)
		}
		for i, path := range WANGuardFiles(l.w.dns.options.DataDir) {
			if kept, err := os.ReadFile(path); err != nil || !strings.Contains(string(kept), " iif br20 ") {
				t.Fatalf("the next boot's IPv%d guard is %q, %v", 4+2*i, kept, err)
			}
		}
	}
	first := plan("192.168.20.1/24")
	l.launchCore(t, first)
	settled(first, true)
	silent("as made", exitClient)
	labCommand(t, "ip", "addr", "add", "10.77.0.1/24", "dev", "br20")
	labCommand(t, "ip", "addr", "del", "192.168.20.1/24", "dev", "br20")
	silent("renumbered, before a pass", moved, exitClient)
	settled(plan("10.77.0.1/24"), true)
	silent("renumbered", moved, exitClient)
	labCommand(t, "ip", "addr", "add", "10.78.0.1/24", "dev", "br20")
	silent("one subnet more, before a pass", moved, added)
	settled(plan("10.77.0.1/24", "10.78.0.1/24"), true)
	silent("one subnet more", moved, added)
	labCommand(t, "ip", "-4", "addr", "flush", "dev", "br20")
	silent("without IPv4, before a pass", moved, added)
	settled(plan(), false)
	silent("without IPv4", moved, added)

	labCommand(t, "ip", "addr", "add", "10.77.0.1/24", "dev", "br20")
	labCommand(t, "ip", "route", "add", "10.9.0.0/24", "via", moved, "dev", "br20")
	in := domain.Ingress{Kind: domain.IngressSmartDNS, Interfaces: "br20", Allow: "10.9.0.0/24"}
	a, err := domain.AllocateSmartDNS([]domain.Allocation{family.Slot.Allocation}, in, 0)
	labCheck(t, err)
	siblings = []SlotTarget{{Slot: domain.Slot{ID: "routed", Allocation: a}, Selection: domain.Direct()}}
	p := plan("10.77.0.1/24")
	settled(p, true)
	native("beside a Direct Network")
	silent("beside a Direct Network", moved)
	wipe(t, "iptables", "raw", "mangle", "nat")
	silent("the chains gone", moved, behind)
	settled(p, true)
	native("a pass after the chains went")
}
