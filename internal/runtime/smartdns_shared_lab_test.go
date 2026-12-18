//go:build linux && lab

package runtime

import (
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"slices"
	"syscall"
	"testing"
	"time"

	dns "golang.org/x/net/dns/dnsmessage"
	"sidegate/internal/domain"
)

const otherWAN = "11.0.0.11"

func sharedLabTargets(t *testing.T) (SlotTarget, SlotTarget) {
	t.Helper()
	a, b := sharedTargets(t)
	for _, s := range []*SlotTarget{&a, &b} {
		s.Slot.Allocation.Ingress.Interfaces = "br0"
		s.Bridges = []BridgeBinding{testBinding("br0", "192.168.20.1/24")}
		s.Selection = domain.Serving(testRef(string(s.Slot.ID)))
		s.Rules = []RuleTarget{{ID: "proxy", ListDigest: digestOf("ac"), Domains: []string{"full:proxy.example"}, Selection: s.Selection}}
	}
	a.Rules = append(a.Rules, ruleOn("only20", "ab", domain.Blocked()))
	return a, b
}

func sharedLabPlan(t *testing.T, generation uint64, slots []SlotTarget, removed ...domain.Slot) *Plan {
	t.Helper()
	p, err := NewPlan(generation, slots, map[domain.ServerRef]domain.Server{
		testRef("dns"):   smartLabServer(t, exitPort),
		testRef("other"): smartLabServer(t, exitPort+1),
	}, removed)
	labCheck(t, err)
	return &p
}

// Put both namespace peers on br0. Keep the original resolver addresses so
// the same sockets can check native DNS before and after a crash.
func (l *smartLab) shareLAN(t *testing.T) {
	t.Helper()
	labCommand(t, "ip", "link", "set", "br20", "down")
	labCommand(t, "ip", "link", "set", "br20", "name", "br0")
	labCommand(t, "ip", "link", "set", "br0", "up")
	labCommand(t, "ip", "-6", "addr", "replace", "fd20::1/64", "dev", "br0", "nodad")
	labCommand(t, "ip", "link", "set", "lan21", "nomaster")
	labCommand(t, "ip", "link", "set", "lan21", "master", "br0")
	l.peer2.enter(t, func() {
		labCommand(t, "ip", "addr", "flush", "dev", "client")
		labCommand(t, "ip", "addr", "add", "192.168.20.3/24", "dev", "client")
		labCommand(t, "ip", "route", "replace", "default", "via", "192.168.20.1")
	})
}

func (l *smartLab) sharedExits(t *testing.T) (*net.TCPListener, *net.UDPConn) {
	t.Helper()
	var tcp *net.TCPListener
	var udp *net.UDPConn
	cert, key, _ := smartLabCert(t)
	l.wan.enter(t, func() {
		labCommand(t, "ip", "addr", "add", otherWAN+"/32", "dev", "web")
		tcp = labListen(t, wan4+":8443")
		udp = labUDP(t, wan4+":5353")
		labUDP(t, wan4+":443")
		for i, ip := range []string{wan4, otherWAN} {
			startXray(t, obj{
				"inbounds": []obj{{"listen": wan4, "port": exitPort + i, "protocol": "vless",
					"settings":       obj{"decryption": "none", "clients": []obj{{"id": liveUser}}},
					"streamSettings": obj{"network": "raw", "security": "tls", "tlsSettings": obj{"certificates": []obj{{"certificate": cert, "key": key}}}}}},
				"outbounds": []obj{{"protocol": "freedom", "sendThrough": ip}},
			})
		}
	})
	return tcp, udp
}

func TestSmartDNSSharedBridgeLive(t *testing.T) {
	l := newSmartLab(t, "")
	l.shareLAN(t)
	nativeDNS(t)
	hosts := filepath.Join(t.TempDir(), "hosts")
	labCheck(t, os.WriteFile(hosts, []byte(wan4+" proxy.example\n"), 0644))
	labCommand(t, "mount", "--bind", hosts, "/etc/hosts")
	defer labCommand(t, "umount", "/etc/hosts")
	tcp, udp := l.sharedExits(t)
	a, b := sharedLabTargets(t)
	whole := a.Slot.Allocation.Ingress
	whole.Allow = ""
	if _, err := domain.AllocateSmartDNS([]domain.Allocation{a.Slot.Allocation, b.Slot.Allocation}, whole, 0); !errors.Is(err, domain.ErrBridgeBusy) {
		t.Fatal(err)
	}
	plan := sharedLabPlan(t, 1, []SlotTarget{a, b})
	peers := []smartNet{l.peer, l.peer2}
	resolvers := []*labDNS{l.peer.resolver(t, "udp", resolver4), l.peer2.resolver(t, "udp", resolver4)}
	// Every query from a peer uses the same connected socket and source port.
	var fake string
	checkDNS := func() {
		t.Helper()
		for i, d := range resolvers {
			got := d.fake(t, "proxy.example")
			if fake != "" && got != fake {
				t.Fatalf("FakeIP changed from %s to %s", fake, got)
			}
			fake = got
			if e := labTuple(t, d.Conn); e == nil || e.Reply.SrcPort != uint16(53110+i) {
				t.Fatalf("DNS peer %d: %+v", i, e)
			}
		}
		resolvers[0].negative(t, "only20.example", dns.TypeA, dns.RCodeNameError)
		resolvers[1].address(t, "only20.example", dns.TypeA, wan4, 300)
	}
	t.Setenv("SIDEGATE_SHARED", "1")
	dir := l.w.dns.options.RunDir
	crashDuringDNS(t, dir, checkDNS)
	labCommand(t, "./sidegated", "dns-failopen", "--run-dir", dir)
	if have := l.observe(t, plan); have.needsFailOpen(func(dnsTarget) bool { return true }) {
		t.Fatal("redirect or exception survived crash")
	}
	for _, d := range resolvers {
		if labTuple(t, d.Conn) != nil {
			t.Fatal("stale DNS tuple")
		}
		d.address(t, "proxy.example", dns.TypeA, wan4, 1800)
	}
	l.launchCore(t, plan)
	check := func(p *Plan) Report {
		t.Helper()
		r := l.reconcile(t, p)
		for _, s := range r.Slots {
			d := s.SmartDNS
			if s.Phase != Ready || s.ErrorCode != "" || !d.DNSReady || !d.ProxyReady || d.Bridges[0].IPv6Blocked || d.Bridges[0].IPv6Redirect {
				t.Fatalf("generation %d: %+v status %+v, steps %v", p.generation, s, d, r.Steps)
			}
		}
		have := l.observe(t, p)
		n := 0
		for _, rule := range have.rules {
			if rule == smartDNSMarkRule("br0") {
				n++
			}
		}
		if (len(p.slots) > 0 && n != 1) || (len(p.slots) == 0 && n != 0) || have.hasForward6("br0") || len(have.chains[natPrerouting6]) != 0 {
			t.Fatalf("unexpected IPv6 or routing state %v", have.rules)
		}
		return r
	}
	check(plan)
	checkDNS()
	l.peer.resolver(t, "udp", resolver6).address(t, "proxy.example", dns.TypeA, wan4, 1800)
	t.Log("both DNS listeners recovered after SIGKILL and dns-failopen, IPv6 stayed native")
	open := func(peer smartNet, ip, source string) (net.Conn, net.Conn) {
		t.Helper()
		c := peer.dial(t, "tcp", ip+":8443")
		sendLab(t, c, []byte("x"))
		dst := labAccept(t, tcp, source)
		labCheck(t, dst.SetReadDeadline(time.Now().Add(3*time.Second)))
		_, err := io.ReadFull(dst, make([]byte, 1))
		labCheck(t, err)
		echoLabTCP(t, c, dst)
		return c, dst
	}
	for i, peer := range peers {
		from := []string{wan4, otherWAN}[i]
		var client *net.UDPConn
		peer.enter(t, func() { client = labUDP(t, fmt.Sprintf("192.168.20.%d:41020", i+2)) })
		for _, dst := range []string{wan4, fake} {
			open(peer, dst, from)
			udpExchange(t, client, udp, dst+":5353", from, []byte("shared"))
			peer.quicRefused(t, dst)
		}
	}
	t.Log("same FakeIP and real IPv4 via two distinct exits, TCP, UDP and QUIC reject")
	for _, table := range []string{"raw", "mangle", "nat"} {
		labCommand(t, "iptables", "-t", table, "-F", "sidegate-prerouting")
	}
	labCommand(t, "iptables", "-F", "sidegate-input")
	check(plan)
	checkDNS()
	keep, remote := open(l.peer2, fake, otherWAN)
	// Force an independent bind failure on the lower ordinal.
	labCheck(t, l.w.dns.bound[smartBridgeKey{"dns", "br0"}].relay.Close())
	busy := labListen(t, "0.0.0.0:53210")
	r := l.reconcile(t, plan)
	if r.Slots[0].ErrorCode != ErrorCodePortBusy || r.Slots[1].Phase != Ready || !r.Slots[1].SmartDNS.ProxyReady {
		t.Fatalf("fence: %+v", r)
	}
	resolvers[0].address(t, "proxy.example", dns.TypeA, wan4, 1800)
	l.peer.enter(t, func() {
		c, err := net.DialTimeout("tcp4", wan4+":8443", 500*time.Millisecond)
		if err == nil {
			c.Close()
			t.Fatal("fenced slot client unexpectedly reached WAN")
		}
	})
	resolvers[1].fake(t, "proxy.example")
	open(l.peer2, fake, otherWAN)
	open(l.peer2, wan4, otherWAN)
	echoLabTCP(t, keep, remote)
	labCheck(t, busy.Close())
	check(plan)
	checkDNS()
	t.Log("reprovision recovered both slots and a lower-ordinal fence spared its sibling")

	old, oldRemote := open(l.peer, fake, wan4)
	a.Slot.Allocation.Ingress.Allow = "192.168.20.4/32"
	b.Slot.Allocation.Ingress.Allow = "192.168.20.2/32,192.168.20.3/32"
	moved := sharedLabPlan(t, 2, []SlotTarget{a, b})
	check(moved)
	labCheck(t, oldRemote.SetReadDeadline(time.Now().Add(3*time.Second)))
	if _, err := oldRemote.Read(make([]byte, 1)); !errors.Is(err, io.EOF) && !errors.Is(err, syscall.ECONNRESET) {
		t.Fatalf("old TCP flow not closed: %v", err)
	}
	old.Close()
	resolvers[0].address(t, "only20.example", dns.TypeA, wan4, 300)
	if e := labTuple(t, resolvers[0].Conn); e == nil || e.Reply.SrcPort != 53111 {
		t.Fatalf("DNS port handoff: %+v", e)
	}
	open(l.peer, fake, otherWAN)
	echoLabTCP(t, keep, remote)
	t.Log("client moved on a fixed DNS source port, only its TCP flow closed")
	a, b = sharedLabTargets(t)
	check(sharedLabPlan(t, 3, []SlotTarget{a, b}))
	checkDNS()
	inert := a
	inert.Rules, inert.Selection = nil, domain.Direct()
	check(sharedLabPlan(t, 4, []SlotTarget{inert, b}))
	check(sharedLabPlan(t, 5, []SlotTarget{a, b}))
	removed := sharedLabPlan(t, 6, []SlotTarget{b}, a.Slot)
	if r := check(removed); !slices.Equal(r.Deleted, []domain.SlotID{a.Slot.ID}) {
		t.Fatalf("missing deletion: %+v", r)
	}
	for _, port := range []string{"53110", "53210"} {
		labCheck(t, labListen(t, "0.0.0.0:"+port).Close())
		labCheck(t, labUDP(t, "0.0.0.0:"+port).Close())
	}
	resolvers[1].fake(t, "proxy.example")
	echoLabTCP(t, keep, remote)
	var err error
	alloc := a.Slot.Allocation
	a.Slot.Allocation, err = domain.AllocateSmartDNS([]domain.Allocation{b.Slot.Allocation}, alloc.Ingress, 0)
	labCheck(t, err)
	if a.Slot.Allocation != alloc {
		t.Fatal("ordinal or ports changed")
	}
	check(sharedLabPlan(t, 7, []SlotTarget{a, b}))
	checkDNS()
	if r := check(sharedLabPlan(t, 8, nil, a.Slot, b.Slot)); !slices.Equal(r.Deleted, []domain.SlotID{a.Slot.ID, b.Slot.ID}) {
		t.Fatalf("missing final deletions: %+v", r)
	}
	t.Log("inert sibling ready, removal acknowledged, sockets and ordinal reused, last mark rule retired")
}
