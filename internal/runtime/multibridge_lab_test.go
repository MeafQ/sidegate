//go:build linux && lab

package runtime

import (
	"bufio"
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"

	dns "golang.org/x/net/dns/dnsmessage"

	"sidegate/internal/domain"
)

func twoLANs() []BridgeBinding {
	a, b := testBinding("br20", "192.168.20.1/24"), testBinding("br21", "192.168.21.1/24")
	a.LocalDomain, b.LocalDomain = "first.lan", "second.lan"
	return []BridgeBinding{a, b}
}

func (l *smartLab) reconcile(t *testing.T, plan *Plan) Report {
	t.Helper()
	l.w.gates.take(plan)
	r, err := l.w.pass(t.Context(), plan)
	if err != nil || len(r.Slots) != len(plan.slots) {
		t.Fatalf("pass %d: %+v, %v", plan.generation, r, err)
	}
	return r
}

func TestSmartDNSMultiBridgeSamePortLive(t *testing.T) {
	l := newSmartLab(t, "")
	nativeDNS(t)
	hosts := filepath.Join(t.TempDir(), "hosts")
	labCheck(t, os.WriteFile(hosts, []byte(wan4+" mirror.example proxy.example\n"), 0644))
	labCommand(t, "mount", "--bind", hosts, "/etc/hosts")
	defer labCommand(t, "umount", "/etc/hosts")
	const blocked = "11.0.0.12"
	var tcp *net.TCPListener
	var udp, denied *net.UDPConn
	cert, key, _ := smartLabCert(t)
	l.wan.enter(t, func() {
		labCommand(t, "ip", "addr", "add", blocked+"/32", "dev", "web")
		tcp = labListen(t, wan4+":8443")
		udp, denied = labUDP(t, wan4+":5353"), labUDP(t, blocked+":5353")
		labUDP(t, wan4+":443")
		startXray(t, obj{
			"inbounds": []obj{{"listen": wan4, "port": exitPort, "protocol": "vless",
				"settings":       obj{"decryption": "none", "clients": []obj{{"id": liveUser}}},
				"streamSettings": obj{"network": "raw", "security": "tls", "tlsSettings": obj{"certificates": []obj{{"certificate": cert, "key": key}}}}}},
			"outbounds": []obj{{"protocol": "freedom", "sendThrough": wan4}},
		})
	})
	for _, proto := range []string{"tcp", "udp"} {
		labCommand(t, "iptables", "-t", "mangle", "-A", "POSTROUTING", "-o", "wan0", "-p", proto, "-m", "mark", "--mark", "0x2000")
	}
	target := smartTarget(t, "")
	target.Slot.Allocation.Ingress.Interfaces = "br20,br21"
	target.Bridges = twoLANs()
	target.Selection = domain.Blocked()
	target.Rules = []RuleTarget{
		{ID: "proxy", ListDigest: digestOf("a1"), Selection: domain.Serving(testRef("srv")), Domains: []string{"full:proxy.example", "domain:first.lan", "domain:second.lan"}, IPs: []string{wan4 + "/32"}},
		{ID: "mirror", ListDigest: digestOf("a2"), Selection: domain.Direct(), Domains: []string{"full:mirror.example"}},
		{ID: "block", ListDigest: digestOf("a3"), Selection: domain.Blocked(), Domains: []string{"full:blocked.example"}, IPs: []string{blocked + "/32"}},
	}
	plan := smartLabPlan(t, 1, target)
	l.startCore(t, plan)
	steady := func(p *Plan) *SmartDNSStatus {
		t.Helper()
		report := l.reconcile(t, p)
		have := l.observe(t, p)
		base := p.kernel(func(SlotTarget) bool { return false }, true)
		base.local = have.local
		spec := l.w.kernel.render(l.w.dnsShape(base, have, false))
		if changes := diff(spec, have); len(changes) != 0 || len(report.Steps) != 0 {
			t.Fatalf("steady state changed: %v, steps %v", changes, report.Steps)
		}
		if len(have.chains[rawOutput]) != 1 || !strings.HasSuffix(have.chains[rawOutput][0], " -j CT --notrack") {
			t.Fatal(have.chains[rawOutput])
		}
		return report.Slots[0].SmartDNS
	}
	have := l.observe(t, plan)
	if len(redirects(have)) != 8 || len(have.ipsets) != 1 || len(l.w.dns.bound) != 2 {
		t.Fatalf("redirects %v, sets %v, bindings %v", redirects(have), have.ipsets, l.w.dns.bound)
	}
	var keep, remote net.Conn
	var dnsFlows [2]*labDNS
	var fake string
	for i, peer := range []smartNet{l.peer, l.peer2} {
		b := target.Bridges[i]
		ip := b.Addresses[0]
		v6 := []string{resolver6, "[fd21::1]:53"}[i]
		bound := l.w.dns.bound[smartBridgeKey{target.Slot.ID, b.Bridge}]
		if bound == nil || bound.listener.Port() != 53110 || bound.ipMatcher != l.w.dns.ips[target.Slot.ID] ||
			!have.bridgeRouting(b.Bridge, true) || !have.blocksWAN6(b.Bridge) ||
			!slices.Contains(have.chains[filterOutput], "-A sidegate-output -o "+b.Bridge+" -p udp "+markMatch(flowMark(bound.a))+" -j ACCEPT") ||
			!strings.Contains(strings.Join(have.chains[manglePrerouting], "\n"), "-i "+b.Bridge+" -p tcp -j TPROXY --on-port 53210 --on-ip 0.0.0.0 --tproxy-mark 0x1fc/0xffffffff") {
			t.Fatalf("missing %s plumbing: %v %v", b.Bridge, have.rules, have.chains)
		}
		for _, addr := range []string{ip.String() + ":53", v6} {
			for _, proto := range []string{"udp", "tcp"} {
				d := peer.resolver(t, proto, addr)
				d.address(t, "printer."+b.LocalDomain, dns.TypeA, wan4, 300)
				d.fake(t, "printer."+target.Bridges[1-i].LocalDomain)
				if proto == "udp" && addr != v6 {
					dnsFlows[i] = d
				}
			}
		}
		d := dnsFlows[i]
		d.negative(t, "blocked.example", dns.TypeA, dns.RCodeNameError)
		fake = d.fake(t, "proxy.example")
		c, server := proxyStream(t, peer, tcp, fake)
		checkLabSplice(t, c, server)
		echoLabTCP(t, c, server)
		if i == 0 {
			keep, remote = c, server
		}
		proxyEcho(t, peer, tcp, wan4)
		var client *net.UDPConn
		peer.enter(t, func() { client = labUDP(t, ip.Next().String()+":41020") })
		for _, dst := range []string{fake, wan4} {
			udpExchange(t, client, udp, dst+":5353", wan4, []byte(b.Bridge))
			quic := peer.dial(t, "udp", dst+":443")
			labCheck(t, quic.SetDeadline(time.Now().Add(2*time.Second)))
			sendLab(t, quic, []byte("QUIC"))
			if _, err := quic.Read(make([]byte, 1)); !errors.Is(err, syscall.ECONNREFUSED) {
				t.Fatalf("%s QUIC %s: %v", b.Bridge, dst, err)
			}
		}
		peer.reset(t, blocked)
		udpSend(t, client, blocked+":5353", []byte("blocked"))
		udpSilent(t, denied)
		mirror := d.fake(t, "mirror.example")
		beforeTCP, beforeUDP := directPackets(t, "tcp"), directPackets(t, "udp")
		direct := peer.dial(t, "tcp", mirror+":8443")
		sendLab(t, direct, []byte("x"))
		dst := labAccept(t, tcp, "11.0.0.1")
		labCheck(t, dst.SetDeadline(time.Now().Add(3*time.Second)))
		_, err := io.ReadFull(dst, make([]byte, 1))
		labCheck(t, err)
		echoLabTCP(t, direct, dst)
		udpExchange(t, client, udp, mirror+":5353", "11.0.0.1", []byte("mirror"))
		if directPackets(t, "tcp") <= beforeTCP || directPackets(t, "udp") <= beforeUDP {
			t.Fatalf("missing Direct marks on %s", b.Bridge)
		}
		t.Logf("%s shared 53110/53210, dual-stack DNS, FakeIP, real IP, QUIC, Block and mirrored Direct verified", b.Bridge)
	}
	status := steady(plan)
	if len(status.Bridges) != 2 {
		t.Fatal(status)
	}
	for _, s := range status.Bridges {
		if !s.DNSReady || !s.ProxyReady || !s.IPv6Blocked || !s.IPv6Redirect || dnsPackets(t, "iptables", s.Bridge) == 0 || dnsPackets(t, "ip6tables", s.Bridge) == 0 {
			t.Fatal(s)
		}
	}
	for i, peer := range []smartNet{l.peer, l.peer2} {
		b := target.Bridges[i]
		before := dnsPackets(t, "iptables", b.Bridge)
		peer.resolver(t, "udp", b.Addresses[0].String()+":53").fake(t, "proxy.example")
		if dnsPackets(t, "iptables", b.Bridge) <= before {
			t.Fatalf("%s: a new query passed the redirect by", b.Bridge)
		}
	}
	if after := steady(plan); !after.Equal(*status) {
		t.Fatalf("DNS traffic alone changed the report from %+v to %+v", status, after)
	}
	labCheck(t, FailOpenDNS(t.Context(), l.w.dns.options.RunDir))
	if after := l.observe(t, plan); after.needsFailOpen(func(dnsTarget) bool { return true }) || len(redirects(after)) != 0 {
		t.Fatalf("DNS exceptions survived fail-open: %v", after.chains)
	}
	for _, d := range dnsFlows {
		if labTuple(t, d.Conn) != nil {
			t.Fatal("stale DNS tuple", d.RemoteAddr())
		}
		d.address(t, "proxy.example", dns.TypeA, wan4, 1800)
	}
	l.apply(t, plan)
	steady(plan)
	for _, d := range dnsFlows {
		d.fake(t, "proxy.example")
		if e := labTuple(t, d.Conn); e == nil || e.Reply.SrcPort != 53110 {
			t.Fatal("missing translated DNS tuple", e)
		}
	}
	// Keep the first relay and both its TCP and UDP clients alive across
	// a sibling removal and a missing network on a non-Direct default.
	first := l.w.dns.bound[smartBridgeKey{target.Slot.ID, "br20"}]
	target.Slot.Allocation.Ingress.Interfaces = "br20"
	target.Bridges = target.Bridges[:1]
	single := smartLabPlan(t, 2, target)
	l.apply(t, single)
	after := l.observe(t, single)
	if after.hasInterception(target.Slot.Allocation, "br21") || after.hasForward6("br21") || slices.Contains(after.rules, smartDNSMarkRule("br21")) ||
		labTuple(t, dnsFlows[1].Conn) != nil || labTuple(t, dnsFlows[0].Conn) == nil || len(l.w.dns.bound) != 1 {
		t.Fatalf("incorrect removal: %v %v", after.rules, after.chains)
	}
	dnsFlows[1].address(t, "proxy.example", dns.TypeA, wan4, 1800)
	echoLabTCP(t, keep, remote)
	target.Slot.Allocation.Ingress.Interfaces = "br20,br22"
	partial := smartLabPlan(t, 3, target)
	r := l.reconcile(t, partial)
	s := r.Slots[0]
	have = l.observe(t, partial)
	lan, _ := lanPrefixes(have.addrs)
	if s.ErrorCode != "" || s.Phase != Ready || !s.SmartDNS.Bridges[0].ProxyReady || s.SmartDNS.Bridges[1].ErrorCode != ErrorCodeInterfaceDown ||
		!containsRun(have.chains[manglePrerouting], smartFence("br22", target.Slot.Allocation.Ingress, lan)) ||
		l.w.dns.bound[smartBridgeKey{target.Slot.ID, "br20"}] != first {
		t.Fatalf("partial service: %+v %v", s.SmartDNS, have.chains[manglePrerouting])
	}
	steady(partial)
	echoLabTCP(t, keep, remote)
	proxyEcho(t, l.peer, tcp, dnsFlows[0].fake(t, "proxy.example"))
	// Add a new local address to a running relay. Both the DNS destinations
	// and the client admission policy must change without rebinding.
	labCommand(t, "ip", "addr", "add", "192.168.30.1/24", "dev", "br20")
	var secondary *net.UDPConn
	l.peer.enter(t, func() {
		labCommand(t, "ip", "addr", "add", "192.168.30.2/24", "dev", "client")
		secondary = labUDP(t, "192.168.30.2:41020")
	})
	extra := testBinding("br20", "192.168.30.1/24")
	target.Bridges[0].Addresses = append(target.Bridges[0].Addresses, extra.Addresses...)
	target.Bridges[0].Prefixes = append(target.Bridges[0].Prefixes, extra.Prefixes...)
	expanded := smartLabPlan(t, 4, target)
	l.apply(t, expanded)
	for _, proto := range []string{"tcp", "udp"} {
		d := l.peer.resolver(t, proto, "192.168.30.1:53")
		fake = d.fake(t, "proxy.example")
	}
	udpExchange(t, secondary, udp, fake+":5353", wan4, []byte("new subnet"))
	if len(redirects(l.observe(t, expanded))) != 6 || l.w.dns.bound[smartBridgeKey{target.Slot.ID, "br20"}] != first {
		t.Fatal("new subnet replaced relay or lost a DNS destination")
	}
	steady(expanded)
	echoLabTCP(t, keep, remote)
	t.Log("zero steady-state changes, fail-open on both bridges, scoped removal, partial failure and live subnet addition verified")
}

// An allow list with all of br0 and one client of br20 takes br0's IPv6 DNS and refuses its IPv6 to the
// WAN, by its bridge alone, and leaves br20's to UniFi.
func TestSmartDNSMixedBridgeIPv6Live(t *testing.T) {
	l := newSmartLab(t, "")
	for _, b := range []struct{ was, name, addr string }{{"br20", "br0", "fd20::1/64"}, {"br21", "br20", "fd21::1/64"}} {
		labCommand(t, "ip", "link", "set", b.was, "down")
		labCommand(t, "ip", "link", "set", b.was, "name", b.name)
		labCommand(t, "ip", "link", "set", b.name, "up")
		labCommand(t, "ip", "-6", "addr", "replace", b.addr, "dev", b.name, "nodad") // Down took it.
	}
	nativeDNS(t)
	payload := l.exit(t)
	var native *net.TCPListener
	l.wan.enter(t, func() {
		labCommand(t, "ip", "-6", "addr", "add", publicWAN6+"/64", "dev", "web", "nodad")
		native = labListen(t, net.JoinHostPort(publicWAN6, "8443"))
	})
	const other6 = "[fd21::1]:53"
	open6 := func(peer smartNet, source string) (net.Conn, net.Conn) {
		t.Helper()
		c := peer.dial(t, "tcp", native.Addr().String())
		remote := labAccept(t, native, source)
		echoLabTCP(t, c, remote)
		return c, remote
	}
	wholeFlow, _ := open6(l.peer, "fd20::2")
	pickedFlow, pickedRemote := open6(l.peer2, "fd21::2")
	staleDNS := l.peer.resolver(t, "udp", resolver6)
	staleDNS.address(t, "proxy.example", dns.TypeA, wan4, 1800)

	target := smartTarget(t, "")
	in := &target.Slot.Allocation.Ingress
	in.Interfaces, in.Allow = "br0,br20", "192.168.20.0/24,192.168.21.2/32"
	target.Bridges = []BridgeBinding{testBinding("br0", "192.168.20.1/24"), testBinding("br20", "192.168.21.1/24")}
	target.Selection = domain.Blocked()
	target.Rules = []RuleTarget{
		{ID: "proxy", ListDigest: digestOf("a1"), Selection: domain.Serving(testRef("srv")), Domains: []string{"full:proxy.example"}},
		{ID: "block", ListDigest: digestOf("a2"), Selection: domain.Blocked(), Domains: []string{"full:blocked.example"}},
	}
	// check says which bridges' IPv6 is taken, by the report and by the rules ip6tables reads back.
	check := func(p *Plan, whole ...string) {
		t.Helper()
		l.reconcile(t, p)
		r := l.reconcile(t, p)
		s := r.Slots[0]
		if s.Phase != Ready || s.ErrorCode != "" || len(r.Steps) != 0 || len(s.SmartDNS.Bridges) != 2 {
			t.Fatalf("generation %d: %+v, status %+v, steps %v", p.generation, s, s.SmartDNS, r.Steps)
		}
		for _, b := range s.SmartDNS.Bridges {
			if want := slices.Contains(whole, b.Bridge); !b.DNSReady || !b.ProxyReady || b.IPv6Redirect != want || b.IPv6Blocked != want {
				t.Fatalf("generation %d: %+v, want its IPv6 taken: %v", p.generation, b, want)
			}
		}
		var redirect, reject, guard []string
		for _, name := range whole {
			for _, proto := range []string{"udp", "tcp"} {
				redirect = append(redirect, "-A sidegate-prerouting -i "+name+" -p "+proto+" -m addrtype --dst-type LOCAL -m "+proto+" --dport 53 -j REDIRECT --to-ports 53110")
			}
			reject = append(reject, rejectWAN6(name)...)
			guard = append(guard, wanGuardRule(name, "all"))
		}
		have := l.observe(t, p)
		if !slices.Equal(have.chains[natPrerouting6], redirect) || !slices.Equal(have.chains[filterForward6], reject) || !slices.Equal(have.wan[1].rules, guard) {
			t.Fatalf("generation %d: IPv6 redirects %q, refusals %q, guard %q", p.generation, have.chains[natPrerouting6], have.chains[filterForward6], have.wan[1].rules)
		}
	}
	mixed := smartLabPlan(t, 1, target)
	l.launchCore(t, mixed)
	check(mixed, "br0")

	// A client may ask from its link-local address, which comes with a zone. Addresses of the test's own
	// skip the wait for the kernel's.
	labCommand(t, "ip", "-6", "addr", "add", "fe80::1/64", "dev", "br0", "nodad")
	var linkLocal string
	l.peer.enter(t, func() {
		labCommand(t, "ip", "-6", "addr", "add", "fe80::2/64", "dev", "client", "nodad")
		client, err := net.InterfaceByName("client")
		labCheck(t, err)
		linkLocal = fmt.Sprintf("[fe80::1%%%d]:53", client.Index) // By number: Go looks a name up in the gateway.
	})
	for _, addr := range []string{resolver4, resolver6, linkLocal} {
		for _, proto := range []string{"udp", "tcp"} {
			d := l.peer.resolver(t, proto, addr)
			if from := d.LocalAddr().String(); addr == linkLocal && !strings.HasPrefix(from, "[fe80::2%") {
				t.Fatal("asked from", from)
			}
			d.negative(t, "blocked.example", dns.TypeA, dns.RCodeNameError)
			d.negative(t, "proxy.example", dns.TypeAAAA, dns.RCodeSuccess)
			proxyEcho(t, l.peer, payload, d.fake(t, "proxy.example"))
		}
	}
	staleDNS.fake(t, "proxy.example")
	if labTuple(t, wholeFlow) != nil {
		t.Fatal("br0 kept an IPv6 flow from before")
	}
	l.rejectIPv6(t)
	t.Log("br0, taken whole by its subnet: IPv6 DNS over UDP and TCP answered, also link-local, and its IPv6 to the WAN refused")

	picked := func() {
		t.Helper()
		for _, proto := range []string{"udp", "tcp"} {
			l.peer2.resolver(t, proto, "192.168.21.1:53").fake(t, "proxy.example")
			l.peer2.resolver(t, proto, other6).address(t, "proxy.example", dns.TypeA, wan4, 1800)
		}
		echoLabTCP(t, pickedFlow, pickedRemote)
		open6(l.peer2, "fd21::2")
	}
	picked()
	if dnsPackets(t, "ip6tables", "br0") == 0 || dnsPackets(t, "ip6tables", "br20") != 0 {
		t.Fatal("IPv6 DNS redirected on the wrong bridge")
	}
	t.Log("br20, one client picked: its IPv4 DNS answered, its IPv6 left to UniFi")

	// A wiped ip6tables comes back, and a list with only a part of br0 gives its IPv6 up.
	wipe(t, "ip6tables", "nat", "filter")
	check(mixed, "br0")
	l.peer.resolver(t, "udp", resolver6).fake(t, "proxy.example")
	l.rejectIPv6(t)
	in.Allow = "192.168.20.2/32,192.168.21.2/32"
	check(smartLabPlan(t, 2, target))
	l.peer.resolver(t, "udp", resolver4).fake(t, "proxy.example")
	for _, proto := range []string{"udp", "tcp"} {
		l.peer.resolver(t, proto, resolver6).address(t, "proxy.example", dns.TypeA, wan4, 1800)
	}
	open6(l.peer, "fd20::2")
	picked()
	t.Log("repaired after a wipe, and br0's IPv6 returned to UniFi once only a part of it was picked")
}

// Exercise the protocol on the same connection that will carry payload.
func labSOCKS(t *testing.T, peer smartNet, gateway string, command byte) (net.Conn, netip.AddrPort) {
	t.Helper()
	c := peer.dial(t, "tcp", gateway+":1080")
	labCheck(t, c.SetDeadline(time.Now().Add(3*time.Second)))
	sendLab(t, c, []byte{5, 1, 0})
	var reply [10]byte
	_, err := io.ReadFull(c, reply[:2])
	labCheck(t, err)
	if reply[0] != 5 || reply[1] != 0 {
		t.Fatal(reply)
	}
	addr := netip.MustParseAddrPort(wan4 + ":8443")
	if command == 3 {
		addr = netip.AddrPortFrom(netip.IPv4Unspecified(), 0)
	}
	sendLab(t, c, append([]byte{5, command, 0}, socksAddress(addr)...))
	_, err = io.ReadFull(c, reply[:])
	labCheck(t, err)
	if !bytes.Equal(reply[:4], []byte{5, 0, 0, 1}) {
		t.Fatal(reply)
	}
	return c, netip.AddrPortFrom(netip.AddrFrom4([4]byte(reply[4:8])), binary.BigEndian.Uint16(reply[8:]))
}

func socksAddress(addr netip.AddrPort) []byte {
	return binary.BigEndian.AppendUint16(append([]byte{1}, addr.Addr().AsSlice()...), addr.Port())
}

func labProxyTCP(t *testing.T, peer smartNet, gateway string, tcp *net.TCPListener) (net.Conn, net.Conn) {
	t.Helper()
	c := peer.dial(t, "tcp", gateway+":1080")
	labCheck(t, c.SetDeadline(time.Now().Add(3*time.Second)))
	sendLab(t, c, []byte("CONNECT "+wan4+":8443 HTTP/1.1\r\nHost: "+wan4+":8443\r\n\r\n"))
	res, err := http.ReadResponse(bufio.NewReader(c), &http.Request{Method: http.MethodConnect})
	labCheck(t, err)
	if res.StatusCode != 200 {
		t.Fatal(res.Status)
	}
	return c, labStream(t, c, tcp)
}

func labStream(t *testing.T, c net.Conn, tcp *net.TCPListener) net.Conn {
	t.Helper()
	sendLab(t, c, []byte("x"))
	remote := labAccept(t, tcp, "11.0.0.1")
	labCheck(t, remote.SetDeadline(time.Now().Add(3*time.Second)))
	_, err := io.ReadFull(remote, make([]byte, 1))
	labCheck(t, err)
	echoLabTCP(t, c, remote)
	return remote
}

func TestListenerMultiBridgeLive(t *testing.T) {
	l := newSmartLab(t, "")
	t.Cleanup(l.w.gates.closeListeners)
	var tcp *net.TCPListener
	var udp *net.UDPConn
	l.wan.enter(t, func() {
		tcp = labListen(t, wan4+":8443")
		udp = labUDP(t, wan4+":8443")
	})
	// A wildcard bind on an unrelated device must not conflict.
	hold := net.ListenConfig{Control: func(_, _ string, c syscall.RawConn) error {
		var sockErr error
		if err := c.Control(func(fd uintptr) {
			sockErr = syscall.SetsockoptString(int(fd), syscall.SOL_SOCKET, syscall.SO_BINDTODEVICE, "br21")
		}); err != nil {
			return err
		}
		return sockErr
	}}
	other, err := hold.Listen(t.Context(), "tcp4", "192.168.21.1:1080")
	labCheck(t, err)
	defer other.Close()
	proxy := domain.Ingress{Kind: domain.IngressProxy, Interfaces: "br20,br21", Port: 1080, UDP: true}
	forward := domain.Ingress{Kind: domain.IngressForward, Interfaces: proxy.Interfaces, Port: 2222, Network: "tcp,udp", Target: wan4, TargetPort: 8443}
	bridges := twoLANs()
	makePlan := func(gen uint64) *Plan {
		t.Helper()
		p, err := NewPlan(gen, []SlotTarget{
			{Slot: domain.Slot{ID: "desk", Allocation: domain.Allocation{Ingress: proxy, Ordinal: 10}}, Bridges: bridges, Selection: domain.Direct()},
			{Slot: domain.Slot{ID: "forward", Allocation: domain.Allocation{Ingress: forward, Ordinal: 11}}, Bridges: bridges, Selection: domain.Direct()},
		}, nil, nil)
		labCheck(t, err)
		return &p
	}
	p := makePlan(1)
	l.launchCore(t, p)
	r := l.reconcile(t, p)
	s := r.Slots[0]
	if s.Phase != Ready || !s.NetworkEstablished || !s.Applied.IsDirect() || s.ErrorCode != "" || len(s.ListenerBridges) != 2 ||
		!s.ListenerBridges[0].Ready || s.ListenerBridges[1].Ready || s.ListenerBridges[1].ErrorCode != ErrorCodePortBusy {
		t.Fatalf("partial listener: %+v, steps %v", s, r.Steps)
	}
	keep, remote := labProxyTCP(t, l.peer, "192.168.20.1", tcp)
	l.peer.resetAt(t, "192.168.21.1:1080") // The sibling failed to bind.
	first := l.w.gates.lan("lan10")
	labCheck(t, other.Close())
	ready := func(p *Plan) {
		t.Helper()
		for _, s := range l.reconcile(t, p).Slots {
			if s.Phase != Ready || s.ErrorCode != "" || len(s.ListenerBridges) != 2 || !s.ListenerBridges[0].Ready || !s.ListenerBridges[1].Ready {
				t.Fatalf("unavailable listener: %+v", s)
			}
		}
		if l.w.gates.lan("lan10") != first {
			t.Fatal("slot listener replaced")
		}
		echoLabTCP(t, keep, remote)
	}
	ready(p)
	// Add a second subnet after the sockets and a long-lived session exist.
	labCommand(t, "ip", "addr", "add", "192.168.30.1/24", "dev", "br20")
	l.peer.enter(t, func() { labCommand(t, "ip", "addr", "add", "192.168.30.2/24", "dev", "client") })
	second := testBinding("br20", "192.168.30.1/24")
	bridges[0].Addresses = append(bridges[0].Addresses, second.Addresses...)
	bridges[0].Prefixes = append(bridges[0].Prefixes, second.Prefixes...)
	ready(makePlan(2))
	var primary *net.UDPConn
	for i, network := range []struct {
		peer    smartNet
		gateway string
		client  string
	}{
		{l.peer, "192.168.20.1", "192.168.20.2:41020"},
		{l.peer2, "192.168.21.1", "192.168.21.2:41020"},
		{l.peer, "192.168.30.1", "192.168.30.2:41020"},
		{l.peer, "192.168.21.1", "192.168.20.2:41021"},
		{l.peer2, "192.168.30.1", "192.168.21.2:41021"},
	} {
		peer, gw := network.peer, network.gateway
		labProxyTCP(t, peer, gw, tcp)
		c, _ := labSOCKS(t, peer, gw, 1)
		labStream(t, c, tcp)
		ctrl, at := labSOCKS(t, peer, gw, 3)
		if at.Addr().String() != gw || at.Port() == 0 {
			t.Fatalf("UDP ASSOCIATE %s on %s", at, gw)
		}
		var client *net.UDPConn
		peer.enter(t, func() { client = labUDP(t, network.client) })
		payload := []byte("associate " + gw)
		frame := append(append([]byte{0, 0, 0}, socksAddress(netip.MustParseAddrPort(wan4+":8443"))...), payload...)
		udpSend(t, client, at.String(), frame)
		from, data := udpRead(t, udp)
		if from.Addr().String() != "11.0.0.1" || !bytes.Equal(data, payload) {
			t.Fatal(from, data)
		}
		udpSend(t, udp, from.String(), data)
		udpExpect(t, client, at.String(), frame)
		ctrl.Close()
		labStream(t, peer.dial(t, "tcp", gw+":2222"), tcp)
		udpExchange(t, client, udp, gw+":2222", "11.0.0.1", payload)
		if i == 0 {
			primary = client
		}
		t.Logf("%s HTTP CONNECT, SOCKS TCP/UDP and forward TCP/UDP verified", gw)
	}
	// One client tuple, two local destination addresses, different reply sources.
	for _, gw := range []string{"192.168.30.1", "192.168.21.1", "192.168.20.1"} {
		udpExchange(t, primary, udp, gw+":2222", "11.0.0.1", []byte(gw))
	}
	for _, dst := range []string{"11.0.0.1", "192.168.20.1", "192.168.21.1"} {
		for _, port := range []string{":1080", ":2222"} {
			l.wan.enter(t, func() {
				c, err := net.DialTimeout("tcp", dst+port, time.Second)
				if c != nil {
					c.Close()
				}
				if !errors.Is(err, syscall.ECONNREFUSED) {
					t.Fatalf("WAN to %s%s: %v", dst, port, err)
				}
			})
		}
		c := l.wan.dial(t, "udp", dst+":2222")
		labCheck(t, c.SetDeadline(time.Now().Add(time.Second)))
		sendLab(t, c, []byte("WAN"))
		if _, err := c.Read(make([]byte, 1)); !errors.Is(err, syscall.ECONNREFUSED) {
			t.Fatalf("WAN UDP to %s: %v", dst, err)
		}
	}
	echoLabTCP(t, keep, remote)
	available := bridges
	bridges = nil
	down := makePlan(3)
	for range 2 {
		for _, s := range l.reconcile(t, down).Slots {
			if s.Phase != Closed || s.NetworkEstablished || s.ErrorCode != ErrorCodeInterfaceDown || len(s.ListenerBridges) != 2 {
				t.Fatalf("total outage: %+v", s)
			}
		}
	}
	bridges = available
	for _, s := range l.reconcile(t, makePlan(4)).Slots {
		if s.Phase != Ready || s.ErrorCode != "" || !s.NetworkEstablished || l.w.gates.lan("lan10") != first {
			t.Fatalf("failed to recover in place: %+v", s)
		}
	}
	labProxyTCP(t, l.peer2, "192.168.21.1", tcp)
	// Reuse the port on disjoint bridges. Each ingress must reject the
	// other's destination even though its socket hears the source LAN.
	proxy.Interfaces, forward.Interfaces, forward.Port = "br20", "br21", proxy.Port
	split, err := NewPlan(5, []SlotTarget{
		{Slot: domain.Slot{ID: "desk", Allocation: domain.Allocation{Ingress: proxy, Ordinal: 10}}, Bridges: bridges[:1], Selection: domain.Direct()},
		{Slot: domain.Slot{ID: "forward", Allocation: domain.Allocation{Ingress: forward, Ordinal: 11}}, Bridges: bridges[1:], Selection: domain.Direct()},
	}, nil, nil)
	labCheck(t, err)
	for _, s := range l.reconcile(t, &split).Slots {
		if s.Phase != Ready || s.ErrorCode != "" {
			t.Fatalf("shared port: %+v", s)
		}
	}
	labProxyTCP(t, l.peer, "192.168.20.1", tcp)
	labStream(t, l.peer2.dial(t, "tcp", "192.168.21.1:1080"), tcp)
	l.peer.resetAt(t, "192.168.21.1:1080")
	l.peer2.resetAt(t, "192.168.20.1:1080")
	var client *net.UDPConn
	l.peer2.enter(t, func() { client = labUDP(t, "192.168.21.2:41022") })
	udpExchange(t, client, udp, "192.168.21.1:1080", "11.0.0.1", []byte("owned"))
	udpSend(t, client, "192.168.20.1:1080", []byte("other slot"))
	udpSilent(t, udp)
	t.Log("br21 port_busy recovered, br20 session preserved, cross-bridge service and disjoint slot isolation verified")
}
