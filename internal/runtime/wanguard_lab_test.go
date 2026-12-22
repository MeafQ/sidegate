//go:build linux && lab

package runtime

import (
	"errors"
	"fmt"
	"net"
	"net/netip"
	"os"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"

	dns "golang.org/x/net/dns/dnsmessage"
	"golang.org/x/sys/unix"

	"sidegate/internal/domain"
)

const (
	labGateway4 = "11.0.0.1"
	secondPeer  = "192.168.20.3"
)

// wanExit serves the WAN side: a VLESS exit, and payload over TCP and UDP behind it.
func (l *smartLab) wanExit(t *testing.T) (tcp *net.TCPListener, udp *net.UDPConn) {
	t.Helper()
	cert, key, _ := smartLabCert(t)
	l.wan.enter(t, func() {
		tcp, udp = labListen(t, wan4+":8443"), labUDP(t, wan4+":5353")
		startXray(t, obj{
			"inbounds": []obj{{"listen": wan4, "port": exitPort, "protocol": "vless",
				"settings": obj{"decryption": "none", "clients": []obj{{"id": liveUser}}},
				"streamSettings": obj{"network": "raw", "security": "tls",
					"tlsSettings": obj{"certificates": []obj{{"certificate": cert, "key": key}}}}}},
			"outbounds": []obj{{"protocol": "freedom", "sendThrough": wan4}},
		})
	})
	return tcp, udp
}

// A server on a Proxy-default Network answers what a forwarded port brings it, from an address the
// Network itself proxies. What the server opens on its own is still proxied, from the same port too.
func TestSmartDNSPortForwardLive(t *testing.T) {
	l := newSmartLab(t, "")
	nativeDNS(t)
	labCommand(t, "sysctl", "-qw", "net.ipv4.conf.wan0.rp_filter=2")
	payload, remote := l.wanExit(t)
	var web *net.TCPListener
	var game, late *net.UDPConn
	l.peer.enter(t, func() {
		web, game, late = labListen(t, exitClient+":8080"), labUDP(t, exitClient+":5000"), labUDP(t, exitClient+":5001")
	})
	forward := func(proto, port, to string) {
		t.Helper()
		labCommand(t, "iptables", "-t", "nat", "-A", "PREROUTING", "-i", "wan0", "-d", labGateway4+"/32", "-p", proto, "--dport", port, "-j", "DNAT", "--to-destination", exitClient+":"+to)
	}
	datagram := func(c net.Conn, server *net.UDPConn, text string) {
		t.Helper()
		sendLab(t, c, []byte(text))
		from, got := udpRead(t, server)
		if from.Addr().String() != wan4 || string(got) != text {
			t.Fatalf("%s: server got %q from %s", text, got, from)
		}
		udpSend(t, server, from.String(), got)
		labCheck(t, c.SetReadDeadline(time.Now().Add(2*time.Second)))
		var buf [64]byte
		if n, err := c.Read(buf[:]); err != nil || string(buf[:n]) != text {
			t.Fatalf("%s: the answer over UDP came back as %q, %v", text, buf[:n], err)
		}
	}
	forward("tcp", "18080", "8080")
	forward("udp", "15000", "5000")
	forward("udp", "15009", "5009")
	var tcp, udp net.Conn
	var accepted net.Conn
	answers := func(stage string) {
		t.Helper()
		if tcp != nil { // Opened before the stage began.
			echoLabTCP(t, tcp, accepted)
			datagram(udp, game, stage+", an open one")
		}
		tcp, udp = l.wan.dial(t, "tcp", labGateway4+":18080"), l.wan.dial(t, "udp", labGateway4+":15000")
		accepted = labAccept(t, web, wan4)
		echoLabTCP(t, tcp, accepted)
		datagram(udp, game, stage)
		closed := l.wan.dial(t, "udp", labGateway4+":15009")
		sendLab(t, closed, []byte(stage))
		labCheck(t, closed.SetReadDeadline(time.Now().Add(2*time.Second)))
		if _, err := closed.Read(make([]byte, 1)); !errors.Is(err, syscall.ECONNREFUSED) {
			t.Fatalf("%s: a closed UDP port answered %v, want its ICMP error", stage, err)
		}
		t.Logf("%s: TCP, UDP and an ICMP error reached the WAN client", stage)
	}
	answers("without a Network")
	labCheck(t, tcp.Close())
	tcp = nil

	target := smartTarget(t, "")
	target.Selection, target.Rules = domain.Serving(testRef("srv")), nil
	p := smartLabPlan(t, 1, target)
	l.launchCore(t, p)
	have := l.applyExit(t, p)
	if have.wanErr != nil || len(have.wan[0].rules) != 1 || !have.wan[0].sink || len(have.wan[1].rules) != 1 {
		t.Fatalf("the WAN guard doesn't stand: %+v, %v", have.wan, have.wanErr)
	}
	own := func() {
		t.Helper()
		proxyEcho(t, l.peer, payload, wan4)
		udpExchange(t, game, remote, wan4+":5353", wan4, []byte("from the forwarded port"))
	}
	answers("Proxy")
	transferLab(t, accepted, tcp, "forwarded download")
	transferLab(t, tcp, accepted, "forwarded upload")
	own()
	labCommand(t, "sysctl", "-qw", "net.ipv4.conf.all.src_valid_mark=0")
	answers("Proxy, src_valid_mark=0")
	own()
	labCommand(t, "sysctl", "-qw", "net.ipv4.conf.all.src_valid_mark=1")

	// TCP needs no pass. UDP is let past conntrack's blind spot by the next one.
	forward("tcp", "18081", "8080")
	c := l.wan.dial(t, "tcp", labGateway4+":18081")
	echoLabTCP(t, c, labAccept(t, web, wan4))
	forward("udp", "15001", "5001")
	l.applyExit(t, p)
	datagram(l.wan.dial(t, "udp", labGateway4+":15001"), late, "a port opened later")

	// Another program's rule fences the Network, which costs the forwarded ports nothing.
	labCommand(t, "ip", "rule", "add", "pref", "90", "iif", "br20", "to", "11.0.0.99", "lookup", "main")
	l.w.gates.take(p)
	r, err := l.w.pass(t.Context(), p)
	if err != nil || r.Slots[0].ErrorCode != ErrorCodeSmartDNSRouting || !l.w.dnsShape(p.kernel(func(SlotTarget) bool { return false }, true), l.observe(t, p), false).slots[0].fence {
		t.Fatalf("no fence: %+v, %v", r.Slots, err)
	}
	answers("fenced")
	udpSend(t, game, wan4+":5353", []byte("held"))
	udpSilent(t, remote)
	labCommand(t, "ip", "rule", "del", "pref", "90", "iif", "br20", "to", "11.0.0.99", "lookup", "main")
	l.applyExit(t, p)
	answers("recovered")
	own()
}

// watchWAN reads the wire on the WAN's side of the gateway. The lab masquerades nothing, so what a client
// sent straight out still has its address.
func (l *smartLab) watchWAN(t *testing.T) func(sources ...string) []string {
	t.Helper()
	return l.wan.watch(t, "web")
}

// watch reads link's wire. Each call takes what has come since the last one from sources.
func (ns smartNet) watch(t *testing.T, link string) func(sources ...string) []string {
	t.Helper()
	var fd int
	ns.enter(t, func() {
		dev, err := net.InterfaceByName(link)
		labCheck(t, err)
		all := uint16(unix.ETH_P_ALL<<8&0xff00 | unix.ETH_P_ALL>>8)
		fd, err = unix.Socket(unix.AF_PACKET, unix.SOCK_DGRAM|unix.SOCK_CLOEXEC, int(all))
		labCheck(t, err)
		t.Cleanup(func() { unix.Close(fd) })
		labCheck(t, unix.Bind(fd, &unix.SockaddrLinklayer{Protocol: all, Ifindex: dev.Index}))
	})
	return func(sources ...string) []string {
		t.Helper()
		time.Sleep(50 * time.Millisecond)
		var seen []string
		buf := make([]byte, 65536)
		for {
			n, _, err := unix.Recvfrom(fd, buf, unix.MSG_DONTWAIT)
			if errors.Is(err, unix.EAGAIN) {
				return seen
			}
			labCheck(t, err)
			var src, dst netip.Addr
			var proto byte
			switch {
			case n >= 20 && buf[0]>>4 == 4:
				src, dst, proto = netip.AddrFrom4([4]byte(buf[12:16])), netip.AddrFrom4([4]byte(buf[16:20])), buf[9]
			case n >= 40 && buf[0]>>4 == 6:
				src, dst, proto = netip.AddrFrom16([16]byte(buf[8:24])), netip.AddrFrom16([16]byte(buf[24:40])), buf[6]
			}
			if slices.Contains(sources, src.String()) {
				seen = append(seen, fmt.Sprintf("%s > %s proto %d", src, dst, proto))
			}
		}
	}
}

// knock sends from source all a client could: TCP, UDP, QUIC and a ping to each of dsts, at ports nobody
// accepts on. What comes of them is the watch's to say.
func (ns smartNet) knock(t *testing.T, source string, dsts ...string) {
	t.Helper()
	from := netip.MustParseAddr(source)
	ping, icmp := []byte{8, 0, 0xf7, 0xff, 0, 0, 0, 0}, "ip4:icmp"
	if from.Is6() {
		ping, icmp = []byte{128, 0, 0, 0, 0, 0, 0, 0}, "ip6:ipv6-icmp"
	}
	ns.enter(t, func() {
		for _, dst := range dsts {
			tcp := net.Dialer{Timeout: 300 * time.Millisecond, LocalAddr: &net.TCPAddr{IP: from.AsSlice()}}
			if c, err := tcp.DialContext(t.Context(), "tcp", net.JoinHostPort(dst, "9")); err == nil {
				c.Close()
			}
			for _, port := range []string{"5353", "443"} {
				c, err := (&net.Dialer{LocalAddr: &net.UDPAddr{IP: from.AsSlice()}}).DialContext(t.Context(), "udp", net.JoinHostPort(dst, port))
				labCheck(t, err)
				c.Write([]byte("knock"))
				c.Close()
			}
			c, err := (&net.Dialer{LocalAddr: &net.IPAddr{IP: from.AsSlice()}}).DialContext(t.Context(), icmp, dst)
			labCheck(t, err)
			c.Write(ping)
			c.Close()
		}
	})
}

// ping sends one echo request to dst and says what a client hears: "reply", or the ICMP error's type and
// code, such as "3/1", with who sent it, or "silence".
func (ns smartNet) ping(t *testing.T, source, dst string) string {
	t.Helper()
	var c *net.IPConn
	ns.enter(t, func() {
		var err error
		c, err = net.ListenIP("ip4:icmp", &net.IPAddr{IP: net.ParseIP(source)})
		labCheck(t, err)
	})
	defer c.Close()
	to := net.ParseIP(dst).To4()
	_, err := c.WriteTo([]byte{8, 0, 0xf7, 0xff, 0, 0, 0, 0}, &net.IPAddr{IP: to})
	labCheck(t, err)
	labCheck(t, c.SetReadDeadline(time.Now().Add(500*time.Millisecond)))
	buf := make([]byte, 1500)
	for {
		n, from, err := c.ReadFrom(buf)
		switch {
		case errors.Is(err, os.ErrDeadlineExceeded):
			return "silence"
		case err != nil:
			t.Fatal(err)
		case n >= 8 && buf[0] == 0 && from.String() == dst:
			return "reply"
		case n >= 28 && buf[0] == 3 && slices.Equal(buf[24:28], to):
			return fmt.Sprintf("%d/%d from %s", buf[0], buf[1], from)
		}
	}
}

func wipe(t *testing.T, tool string, tables ...string) {
	t.Helper()
	for _, table := range tables {
		labCommand(t, tool, "-t", table, "-F")
		labCommand(t, tool, "-t", table, "-X")
	}
}

// Whatever a firewall reload takes, a Network that isn't Direct sends nothing straight to the WAN, keeps
// its LANs and the gateway, and is whole again after a pass.
func TestSmartDNSWANGuardLive(t *testing.T) {
	l := newSmartLab(t, "")
	nativeDNS(t)
	const hole = "11.0.0.24"
	client := []string{exitClient, "fd20::2"}
	// Every knock is refused by ICMP, more often than the kernel would answer one client.
	labCommand(t, "sysctl", "-qw", "net.ipv4.conf.wan0.rp_filter=2", "net.ipv6.icmp.ratelimit=0", "net.ipv4.icmp_ratelimit=0")
	payload, _ := l.wanExit(t)
	var direct, lan, nas, lan6 *net.TCPListener
	l.wan.enter(t, func() {
		labCommand(t, "ip", "addr", "add", hole+"/32", "dev", "web")
		labCommand(t, "ip", "-6", "addr", "add", publicWAN6+"/64", "dev", "web", "nodad")
		direct = labListen(t, hole+":8443")
	})
	labCommand(t, "ip", "addr", "add", "203.0.113.1/24", "dev", "br21")
	labCommand(t, "ip", "-6", "addr", "add", "2001:db8:21::1/64", "dev", "br21", "nodad")
	l.peer2.enter(t, func() {
		labCommand(t, "ip", "addr", "add", "203.0.113.2/24", "dev", "client")
		labCommand(t, "ip", "-6", "addr", "add", publicLAN6+"/64", "dev", "client", "nodad")
		lan, nas, lan6 = labListen(t, "203.0.113.2:8443"), labListen(t, "192.168.21.2:8443"), labListen(t, net.JoinHostPort(publicLAN6, "8443"))
	})
	l.peer.enter(t, func() { labCommand(t, "ip", "addr", "add", secondPeer+"/24", "dev", "client") })

	seen := l.watchWAN(t)
	knock := func() {
		t.Helper()
		seen()
		l.peer.knock(t, exitClient, wan4, hole)
		l.peer.knock(t, "fd20::2", publicWAN6)
	}
	knock()
	if got := seen(client...); len(got) < 12 {
		t.Fatalf("without a Network the WAN saw only %q", got)
	}

	target := smartTarget(t, "")
	target.Selection = domain.Serving(testRef("srv"))
	target.Rules = []RuleTarget{{ID: "hole", ListDigest: digestOf("ab"), IPs: []string{hole + "/32"}, Selection: domain.Direct()}}
	p := smartLabPlan(t, 1, target)
	l.launchCore(t, p)
	l.applyExit(t, p)
	local := func() {
		t.Helper()
		l.nativeTCP(t, lan, exitClient)
		l.nativeTCP(t, nas, exitClient)
		l.nativeTCP(t, lan6, "fd20::2")
		l.peer.resolver(t, "udp", resolver4).address(t, "local.example", dns.TypeA, wan4, 1800)
		l.peer.resolver(t, "tcp", resolver6).address(t, "local.example", dns.TypeA, wan4, 1800)
	}
	whole := func(stage string) {
		t.Helper()
		local()
		proxyEcho(t, l.peer, payload, wan4)
		l.nativeTCP(t, direct, exitClient)
		l.rejectIPv6(t)
		if got := l.peer.ping(t, exitClient, wan4); got != "3/1 from 192.168.20.1" {
			t.Fatalf("%s: a ping to the exit's side heard %s, want the gateway's host unreachable", stage, got)
		}
		if got := l.peer.ping(t, exitClient, hole); got != "reply" {
			t.Fatalf("%s: a ping to the Direct rule's address heard %s", stage, got)
		}
		knock()
		if got := seen(client...); len(got) == 0 || slices.ContainsFunc(got, func(s string) bool { return !strings.Contains(s, "> "+hole+" ") }) {
			t.Fatalf("%s: the WAN saw %q, want what went to the Direct rule's address alone", stage, got)
		}
	}
	whole("standing")

	every := []string{"raw", "mangle", "nat", "filter"}
	for _, c := range []struct {
		name string
		take func()
		open bool // The Direct rule's address is still reached.
	}{
		{"every table", func() { wipe(t, "iptables", every...); wipe(t, "ip6tables", every...) }, false},
		{"mangle", func() { wipe(t, "iptables", "mangle") }, false},
		{"nat", func() { wipe(t, "iptables", "nat") }, true},
		{"raw", func() { wipe(t, "iptables", "raw") }, true},
		{"IPv6 filter", func() { wipe(t, "ip6tables", "filter") }, true},
		{"IPv6 mangle", func() { wipe(t, "ip6tables", "mangle") }, true},
		{"the set of what isn't Direct", func() { labCommand(t, "ipset", "flush", ipSetName(l.w.dns.ips[target.Slot.ID])) }, true},
		{"the set of what is", func() { labCommand(t, "ipset", "flush", directSetName(l.w.dns.ips[target.Slot.ID])) }, false},
		{"every table and the sink", func() {
			wipe(t, "iptables", every...)
			wipe(t, "ip6tables", every...)
			labCommand(t, "ip", "link", "del", wanSink)
		}, false},
		{"mangle and the sink set down", func() { wipe(t, "iptables", "mangle"); labCommand(t, "ip", "link", "set", wanSink, "down") }, false},
	} {
		c.take()
		knock()
		got := seen(client...)
		if c.open {
			got = slices.DeleteFunc(got, func(s string) bool { return strings.Contains(s, "> "+hole+" ") })
		}
		if len(got) != 0 {
			t.Fatalf("with %s wiped the WAN saw %q", c.name, got)
		}
		local()
		if have := l.applyExit(t, p); len(have.ipsets) != 2 {
			t.Fatalf("after %s: sets %v", c.name, have.ipsets)
		}
		whole("after " + c.name)
		t.Logf("%s wiped: nothing reached the WAN, LANs and the gateway answered, and a pass repaired it", c.name)
	}

	// Someone's own route in the guard's table lets out what it covers, so a ping stops at the chain.
	foreign := []string{"throw", wan4 + "/32", "table", "8585"}
	labCommand(t, "ip", append([]string{"route", "add"}, foreign...)...)
	l.w.gates.take(p)
	if _, err := l.w.pass(t.Context(), p); err == nil || !strings.Contains(err.Error(), "foreign route") {
		t.Fatalf("a foreign route in the guard's table: %v", err)
	}
	seen()
	if got, out := l.peer.ping(t, exitClient, wan4), seen(client...); got != "silence" || len(out) != 0 {
		t.Fatalf("past a foreign route a ping heard %s, and the WAN saw %q", got, out)
	}
	labCommand(t, "ip", append([]string{"route", "del"}, foreign...)...)
	l.applyExit(t, p)
	whole("after a foreign route")

	// The next boot lays the same guard from what the last pass kept, before there is a bridge.
	for i, path := range WANGuardFiles(l.w.dns.options.DataDir) {
		show := ipTool(i) + ` -N rule show; ` + ipTool(i) + ` -N route show table 8585`
		live, err := readBackGuard(labCommand(t, "sh", "-c", show))
		labCheck(t, err)
		kept, err := readBackGuard(labCommand(t, "unshare", "-n", "sh", "-c", ipTool(i)+` -force -batch "$1"; `+show, "sh", path))
		labCheck(t, err)
		if len(live.rules) != 1 || len(live.routes) < 2 || !slices.Equal(live.rules, kept.rules) || !slices.Equal(live.routes, kept.routes) {
			t.Fatalf("%s lays %+v, want %+v", path, kept, live)
		}
	}

	// Only the clients a shared bridge gives the Network are its to hold.
	target.Slot.Allocation.Ingress.Allow = exitClient + "/32"
	p = smartLabPlan(t, 2, target)
	l.applyExit(t, p)
	wipe(t, "iptables", every...)
	seen()
	l.peer.knock(t, exitClient, wan4, hole)
	l.peer.knock(t, secondPeer, wan4)
	if got := seen(exitClient, secondPeer); len(got) < 4 || slices.ContainsFunc(got, func(s string) bool { return strings.HasPrefix(s, exitClient+" ") }) {
		t.Fatalf("a shared bridge sent %q, want %s's alone", got, secondPeer)
	}
	l.applyExit(t, p)

	// Direct with a rule of its own, then with none: nothing is held, and nothing is left for a boot.
	target.Slot.Allocation.Ingress.Allow = ""
	target.Selection = domain.Direct()
	const blocked = "11.0.0.12"
	target.Rules = []RuleTarget{{ID: "block", ListDigest: digestOf("cd"), IPs: []string{blocked + "/32"}, Selection: domain.Blocked()}}
	for i, rules := range [][]RuleTarget{target.Rules, nil} {
		target.Rules = rules
		p = smartLabPlan(t, uint64(3+i), target)
		have := l.applyExit(t, p)
		l.nativeTCP(t, payload, exitClient)
		seen()
		if got := l.peer.ping(t, exitClient, blocked); len(rules) != 0 && (got != "silence" || len(seen(client...)) != 0) {
			t.Fatalf("a blocked address under Direct answered a ping with %s", got)
		}
		if !have.wan[0].empty() || !have.wan[1].empty() || have.chains[manglePrerouting6] != nil || have.chains[manglePostrouting6] != nil {
			t.Fatalf("a Direct Network is still guarded: %+v", have.wan)
		}
		for _, path := range WANGuardFiles(l.w.dns.options.DataDir) {
			if _, err := os.Stat(path); !os.IsNotExist(err) {
				t.Fatalf("%s is left for the next boot: %v", path, err)
			}
		}
	}

	// A release that doesn't know the guard is put back: nothing of it may stay.
	target.Selection, target.Rules = domain.Blocked(), nil
	p = smartLabPlan(t, 5, target)
	l.applyExit(t, p)
	pings := func(line string) bool { return strings.Contains(line, "--icmp-type") }
	if have := l.applyExit(t, p); !slices.ContainsFunc(have.chains[manglePrerouting], pings) {
		t.Fatalf("a Block-default Network's pings don't reach its guard: %q", have.chains[manglePrerouting])
	}
	labCheck(t, DropWANGuard(t.Context(), l.w.dns.options.DataDir, l.w.dns.options.RunDir))
	have := l.observe(t, p)
	if !have.wan[0].empty() || !have.wan[1].empty() || have.wanErr != nil || have.chains[manglePrerouting6] != nil || have.chains[manglePostrouting6] != nil || linkOwned(wanSink) ||
		slices.ContainsFunc(have.chains[manglePrerouting], pings) {
		t.Fatalf("dropping the guard left %+v, %v, %q", have.wan, have.wanErr, have.chains[manglePrerouting])
	}
}

// readBackGuard parses `ip -N rule show` and the guard's table after it.
func readBackGuard(out string) (wanGuard, error) {
	var rules, routes []string
	for line := range strings.Lines(out) {
		if pref, _, ok := strings.Cut(line, ":\t"); ok && strings.Trim(pref, "0123456789") == "" {
			rules = append(rules, line)
		} else {
			routes = append(routes, line)
		}
	}
	g := wanGuard{}
	var err error
	g.rules, err = readWANGuardRules([]byte(strings.Join(rules, "")))
	g.routes, _ = readWANGuardRoutes([]byte(strings.Join(routes, "")))
	return g, err
}
