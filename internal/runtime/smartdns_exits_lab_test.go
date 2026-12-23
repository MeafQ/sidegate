//go:build linux && lab

package runtime

import (
	"crypto/tls"
	"errors"
	"io"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	dns "golang.org/x/net/dns/dnsmessage"

	"sidegate/internal/domain"
	"sidegate/internal/netdiag"
)

const (
	exitClient = "192.168.20.2"
	publicWAN6 = "2001:db8:30::10"
	publicLAN6 = "2001:db8:21::2"
)

func (l *smartLab) applyExit(t *testing.T, p *Plan) kernelObs {
	t.Helper()
	l.w.gates.take(p)
	r, err := l.w.pass(t.Context(), p)
	labCheck(t, err)
	target, slot := p.slots[0], r.Slots[0]
	s := slot.SmartDNS
	whole := target.Slot.Allocation.Ingress.Allow == ""
	if slot.Phase != Ready || slot.ErrorCode != "" || !s.DNSReady || !s.ProxyReady || slot.Applied != target.Selection ||
		s.DNSEnabled != target.hasDomains() || s.IPEnabled != target.ipEnabled() || s.Bridges[0].IPv6Redirect != (whole && target.hasDomains()) ||
		s.Bridges[0].IPv6Blocked != (whole && !target.Selection.IsDirect()) {
		t.Fatalf("generation %d: %+v, status %+v, steps %v", p.generation, slot, s, r.Steps)
	}
	for _, rule := range target.Rules {
		if slot.Rules[rule.ID] != rule.Selection || slot.AppliedDigests[rule.ID] != rule.ListDigest {
			t.Fatalf("generation %d lost rule %s: %+v", p.generation, rule.ID, slot)
		}
	}
	have := l.observe(t, p)
	labCheck(t, have.ipsetErr)
	return have
}

// Check the original tuple, including its source port, so an unrelated
// connection or a fresh mapping after cleanup cannot satisfy the test.
func labTuple(t *testing.T, c net.Conn) *netdiag.ConntrackEntry {
	t.Helper()
	src := netip.MustParseAddrPort(c.LocalAddr().String())
	dst := netip.MustParseAddrPort(c.RemoteAddr().String())
	family := uint8(netdiag.AFInet)
	if src.Addr().Is6() {
		family = netdiag.AFInet6
	}
	entries, err := netdiag.DumpConntrack(family)
	labCheck(t, err)
	for _, e := range entries {
		o := e.Orig
		if netip.AddrPortFrom(o.SrcIP, o.SrcPort) == src && netip.AddrPortFrom(o.DstIP, o.DstPort) == dst {
			return &e
		}
	}
	return nil
}

func (l *smartLab) redirectedQUIC(t *testing.T, dst string) net.Conn {
	t.Helper()
	l.peer.quicRefused(t, dst)
	// A normal INPUT rejection can precede conntrack confirmation. Briefly
	// accept the translated port to leave a confirmed stale NAT mapping.
	port := strconv.Itoa(int(domain.SmartDNSRejectUDPPort))
	socket := labUDP(t, "192.168.20.1:"+port)
	defer socket.Close()
	labCommand(t, "iptables", "-I", "INPUT", "-p", "udp", "--dport", port, "-j", "ACCEPT")
	defer labCommand(t, "iptables", "-D", "INPUT", "-p", "udp", "--dport", port, "-j", "ACCEPT")
	c := l.peer.dial(t, "udp", dst+":443")
	sendLab(t, c, []byte("quic"))
	udpRead(t, socket)
	if e := labTuple(t, c); e == nil || e.Reply.SrcPort != domain.SmartDNSRejectUDPPort {
		t.Fatalf("missing QUIC redirect: %+v", e)
	}
	return c
}

func (l *smartLab) rejectIPv6(t *testing.T) {
	t.Helper()
	l.peer.enter(t, func() {
		start := time.Now()
		c, err := net.DialTimeout("tcp6", net.JoinHostPort(publicWAN6, "8443"), time.Second)
		if err == nil {
			c.Close()
		}
		if !errors.Is(err, syscall.ECONNREFUSED) || time.Since(start) > 250*time.Millisecond {
			t.Fatalf("IPv6 did not fall back promptly: %v after %v", err, time.Since(start))
		}
	})
	c := l.peer.dial(t, "udp6", net.JoinHostPort(publicWAN6, "8443"))
	labCheck(t, c.SetDeadline(time.Now().Add(time.Second)))
	sendLab(t, c, []byte("ipv6"))
	if _, err := c.Read(make([]byte, 4)); !errors.Is(err, syscall.EACCES) {
		t.Fatalf("expected ICMPv6 administratively prohibited: %v", err)
	}
}

func (l *smartLab) nativeTCP(t *testing.T, ln *net.TCPListener, source string) net.Conn {
	t.Helper()
	c := l.peer.dial(t, "tcp", ln.Addr().String())
	echoLabTCP(t, c, labAccept(t, ln, source))
	return c
}

func echoLabTCP(t *testing.T, c, remote net.Conn) {
	t.Helper()
	for _, conn := range []net.Conn{c, remote} {
		labCheck(t, conn.SetDeadline(time.Now().Add(3*time.Second)))
	}
	sendLab(t, c, []byte("hello"))
	var buf [5]byte
	_, err := io.ReadFull(remote, buf[:])
	labCheck(t, err)
	sendLab(t, remote, buf[:])
	_, err = io.ReadFull(c, buf[:])
	labCheck(t, err)
	if string(buf[:]) != "hello" {
		t.Fatalf("unexpected echo %q", buf)
	}
}

// Counters outside the managed chains prove the mark on each actual packet.
func directPackets(t *testing.T, proto string) uint64 {
	t.Helper()
	save := labCommand(t, "iptables-save", "-c", "-t", "mangle")
	for line := range strings.SplitSeq(save, "\n") {
		words := strings.Fields(line)
		if field(words, "-A") == "POSTROUTING" && field(words, "-p") == proto && field(words, "--mark") == "0x2000" {
			packets, _, _ := strings.Cut(strings.TrimPrefix(line, "["), ":")
			n, err := strconv.ParseUint(packets, 10, 64)
			labCheck(t, err)
			return n
		}
	}
	t.Fatalf("no Direct %s counter in %s", proto, save)
	return 0
}

// dnsPackets counts the DNS connections from bridge that our redirect took over tool's family, each by
// its first packet: the rest pass NAT by conntrack.
func dnsPackets(t *testing.T, tool, bridge string) (total uint64) {
	t.Helper()
	chain := natPrerouting
	chain.tool = tool
	for line := range strings.SplitSeq(labCommand(t, tool+"-save", "-c", "-t", "nat"), "\n") {
		counts, rule, _ := strings.Cut(strings.TrimPrefix(line, "["), "] ")
		if target, ok := readDNSTarget(chain, rule); ok && target.bridge == bridge {
			packets, _, _ := strings.Cut(counts, ":")
			n, err := strconv.ParseUint(packets, 10, 64)
			labCheck(t, err)
			total += n
		}
	}
	return total
}

func TestSmartDNSUniversalExitsLive(t *testing.T) {
	l := newSmartLab(t, "")
	nativeDNS(t)
	// Activate conntrack before the first native IPv6 connection.
	labCommand(t, "ip6tables", "-A", "INPUT", "-m", "conntrack", "--ctstate", "ESTABLISHED", "-j", "ACCEPT")
	// Xray's ForceIPv4 lookup happens separately from the bridge query.
	// The script provides a private mount namespace for this gateway.
	hosts := filepath.Join(t.TempDir(), "hosts")
	labCheck(t, os.WriteFile(hosts, []byte(wan4+" mirror.example proxy.example\n"), 0644))
	labCommand(t, "mount", "--bind", hosts, "/etc/hosts")
	defer labCommand(t, "umount", "/etc/hosts")
	const hole = "11.0.0.24"
	var tcp, v6, ula, lan6, lan4, nas, native *net.TCPListener
	var udp, quic *net.UDPConn
	cert, key, _ := smartLabCert(t)
	l.wan.enter(t, func() {
		labCommand(t, "ip", "addr", "add", hole+"/32", "dev", "web")
		labCommand(t, "ip", "-6", "addr", "add", publicWAN6+"/64", "dev", "web", "nodad")
		tcp, native = labListen(t, wan4+":8443"), labListen(t, hole+":8443")
		v6, ula = labListen(t, net.JoinHostPort(publicWAN6, "8443")), labListen(t, net.JoinHostPort(wan6, "8443"))
		udp, quic = labUDP(t, wan4+":5353"), labUDP(t, wan4+":443")
		startXray(t, obj{
			"inbounds": []obj{{"listen": wan4, "port": exitPort, "protocol": "vless",
				"settings": obj{"decryption": "none", "clients": []obj{{"id": liveUser}}},
				"streamSettings": obj{"network": "raw", "security": "tls",
					"tlsSettings": obj{"certificates": []obj{{"certificate": cert, "key": key}}}}}},
			"outbounds": []obj{{"protocol": "freedom", "sendThrough": wan4}},
		})
	})
	labCommand(t, "ip", "-6", "addr", "add", "2001:db8:21::1/64", "dev", "br21", "nodad")
	l.peer2.enter(t, func() {
		labCommand(t, "ip", "-6", "addr", "add", publicLAN6+"/64", "dev", "client", "nodad")
		lan6 = labListen(t, net.JoinHostPort(publicLAN6, "8443"))
		nas = labListen(t, "192.168.21.2:8443")
	})
	for _, proto := range []string{"tcp", "udp"} {
		labCommand(t, "iptables", "-t", "mangle", "-A", "POSTROUTING", "-o", "wan0", "-p", proto, "-m", "mark", "--mark", "0x2000")
	}

	target := smartTarget(t, "")
	target.Rules = nil
	proxy := domain.Serving(testRef("srv"))
	gen := uint64(1)
	p := smartLabPlan(t, gen, target)
	core := l.startCore(t, p)
	apply := func(sel domain.Selection, rules ...RuleTarget) kernelObs {
		t.Helper()
		gen++
		target.Selection, target.Rules = sel, rules
		p = smartLabPlan(t, gen, target)
		return l.applyExit(t, p)
	}
	client := l.udpClient(t, exitClient)
	inert := func(have kernelObs) {
		t.Helper()
		if have.hasSmartDNS(target.Slot.Allocation) || len(have.ipsets) != 0 || slices.Contains(have.rules, smartDNSMarkRule("br20")) ||
			l.w.dns.bound[smartBridgeKey{target.Slot.ID, "br20"}] != nil || len(have.routes) != 0 {
			t.Fatalf("Direct retained interception: %+v", have)
		}
		l.nativeTCP(t, tcp, exitClient)
		l.nativeTCP(t, v6, "fd20::2")
		udpExchange(t, client, udp, wan4+":5353", exitClient, []byte("native"))
		udpExchange(t, client, quic, wan4+":443", exitClient, []byte("quic"))
	}
	inert(l.observe(t, p))
	live6 := l.nativeTCP(t, v6, "fd20::2")
	if labTuple(t, live6) == nil {
		t.Fatal("missing native IPv6 tuple")
	}
	plain := func(have kernelObs, entries int) string {
		t.Helper()
		l.peer.resolver(t, "udp", resolver4).address(t, "proxy.example", dns.TypeA, wan4, 1800)
		name := ipSetName(l.w.dns.ips[target.Slot.ID])
		if len(have.ipsets) != 1 || have.ipsets[name].entries != entries || len(redirects(have)) != 0 || l.w.dns.pool != nil {
			t.Fatalf("plain exit sets %v redirects %v, want %d entries", have.ipsets, redirects(have), entries)
		}
		l.rejectIPv6(t)
		l.nativeTCP(t, ula, "fd20::2")
		l.nativeTCP(t, lan6, "fd20::2")
		return name
	}
	// The public WAN gateway /32 splits the base 59-prefix cover into 82.
	set := plain(apply(proxy), 82)
	if labTuple(t, live6) != nil {
		t.Fatal("IPv6 conntrack survived enrollment")
	}
	// The WAN guard holds what the refusal lets by, so a flow gets out with both jumps gone.
	labCommand(t, "ip6tables", "-D", "FORWARD", "-j", "sidegate-forward")
	labCommand(t, "ip6tables", "-t", "mangle", "-D", "POSTROUTING", "-j", "sidegate-postrouting")
	live6 = l.nativeTCP(t, v6, "fd20::2")
	if labTuple(t, live6) == nil {
		t.Fatal("missing IPv6 flow during drift")
	}
	plain(apply(proxy), 82)
	if labTuple(t, live6) != nil {
		t.Fatal("IPv6 conntrack survived repair")
	}
	flow, _ := proxyStream(t, l.peer, tcp, wan4)
	udpExchange(t, client, udp, wan4+":5353", wan4, []byte("default"))
	if next := plain(apply(domain.Blocked()), 82); next != set {
		t.Fatal("Server to Block changed the candidate set")
	}
	labCheck(t, flow.SetReadDeadline(time.Now().Add(time.Second)))
	if _, err := flow.Read(make([]byte, 1)); !errors.Is(err, io.EOF) && !errors.Is(err, syscall.ECONNRESET) {
		t.Fatalf("same-set default change left TCP open: %v", err)
	}
	l.peer.reset(t, wan4)
	udpSend(t, client, wan4+":5353", []byte("blocked"))
	udpSilent(t, udp)
	q := l.redirectedQUIC(t, wan4)
	target.Slot.Allocation.Ingress.Allow = "192.168.20.3/32"
	apply(domain.Blocked())
	if labTuple(t, q) != nil {
		t.Fatal("Allow shrink left a QUIC REDIRECT")
	}
	l.nativeTCP(t, v6, "fd20::2")
	l.nativeTCP(t, tcp, exitClient)
	target.Slot.Allocation.Ingress.Allow = ""
	apply(proxy)
	proxyEcho(t, l.peer, tcp, wan4)
	q = l.redirectedQUIC(t, wan4)
	inert(apply(domain.Direct()))
	if labTuple(t, q) != nil {
		t.Fatal("Direct left a QUIC REDIRECT")
	}
	t.Log("Direct, Server and Block switched live, including scoped QUIC cleanup and IPv6 drift repair")

	// With a private gateway the catch-all needs exactly the base cover.
	labCommand(t, "ip", "addr", "add", "10.30.0.1/24", "dev", "wan0")
	l.wan.enter(t, func() {
		labCommand(t, "ip", "addr", "add", "10.30.0.10/24", "dev", "web")
		labCommand(t, "ip", "route", "replace", "192.168.0.0/16", "via", "10.30.0.1")
	})
	labCommand(t, "ip", "addr", "del", "11.0.0.1/24", "dev", "wan0")
	labCommand(t, "ip", "route", "replace", "default", "via", "10.30.0.10")
	plain(apply(domain.Blocked()), 59)
	plain(apply(proxy), 59)
	proxyEcho(t, l.peer, tcp, wan4)
	labCommand(t, "ip", "addr", "add", "203.0.113.1/24", "dev", "br21")
	l.peer2.enter(t, func() {
		labCommand(t, "ip", "addr", "add", "203.0.113.2/24", "dev", "client")
		lan4 = labListen(t, "203.0.113.2:8443")
	})
	apply(proxy)
	l.nativeTCP(t, lan4, exitClient)
	l.nativeTCP(t, nas, exitClient)

	mirror := RuleTarget{ID: "A", Selection: domain.Direct(), ListDigest: digestOf("1a"), Domains: []string{"full:mirror.example", "full:nas.example"}}
	via := RuleTarget{ID: "a", Selection: proxy, ListDigest: digestOf("2a"), Domains: []string{"full:proxy.example"}}
	bypass := RuleTarget{ID: "hole", Selection: domain.Direct(), ListDigest: digestOf("3a"), IPs: []string{hole + "/32"}}
	apply(domain.Direct(), mirror, via)
	d := l.peer.resolver(t, "udp", resolver4)
	d.address(t, "mirror.example", dns.TypeA, wan4, 300)
	proxyEcho(t, l.peer, tcp, d.fake(t, "proxy.example"))
	checkMirror := func() {
		t.Helper()
		d.address(t, "unmatched.example", dns.TypeA, wan4, 300)
		d.address(t, "nas.example", dns.TypeA, "192.168.21.2", 300)
		l.nativeTCP(t, nas, exitClient)
		ip := d.fake(t, "mirror.example")
		for _, typ := range []dns.Type{dns.TypeAAAA, dns.TypeHTTPS, dns.TypeSVCB, dns.TypeALL} {
			d.negative(t, "mirror.example", typ, dns.RCodeSuccess)
		}
		beforeTCP, beforeUDP := directPackets(t, "tcp"), directPackets(t, "udp")
		c := l.peer.dial(t, "tcp", ip+":8443")
		sendLab(t, c, []byte("open"))
		server := labAccept(t, tcp, "10.30.0.1")
		labCheck(t, server.SetDeadline(time.Now().Add(3*time.Second)))
		_, err := io.ReadFull(server, make([]byte, 4))
		labCheck(t, err)
		echoLabTCP(t, c, server)
		udpExchange(t, client, udp, ip+":5353", "10.30.0.1", []byte("mirror"))
		if directPackets(t, "tcp") <= beforeTCP || directPackets(t, "udp") <= beforeUDP {
			t.Fatal("missing Direct mark on mirrored TCP or UDP")
		}
	}
	apply(proxy, bypass, mirror, via)
	l.nativeTCP(t, native, exitClient)
	proxyEcho(t, l.peer, tcp, wan4)
	proxyEcho(t, l.peer, tcp, d.fake(t, "proxy.example"))
	checkMirror()

	// Age the probe drain without sleeping. The same live core must retain
	// only its guarded Direct path and its blackhole.
	blocked, err := NewPlan(gen+1, []SlotTarget{{Slot: target.Slot, Bridges: target.Bridges, Selection: domain.Blocked(), Rules: []RuleTarget{mirror}}}, nil, nil)
	labCheck(t, err)
	l.w.drain.step(blocked, time.Now().Add(-2*drainInterval))
	l.applyExit(t, &blocked)
	out, err := l.w.core.api.listOutbounds(t.Context())
	labCheck(t, err)
	if !slices.Contains(out, directTag) || slices.ContainsFunc(out, func(tag string) bool { return strings.HasPrefix(tag, "o.") }) {
		t.Fatalf("expected mirror with no remote servers: %v", out)
	}
	l.peer.reset(t, wan4)
	checkMirror()
	q = l.redirectedQUIC(t, d.fake(t, "mirror.example"))
	empty, err := NewPlan(gen+2, []SlotTarget{{Slot: target.Slot, Bridges: target.Bridges, Selection: domain.Direct()}}, nil, nil)
	labCheck(t, err)
	// The lab's read-only service adapter reports a stopped unit after exit.
	labCheck(t, core.Kill())
	t.Setenv("LAB_CORE_PID", "0")
	have := l.applyExit(t, &empty)
	if !slices.Contains(have.rules, smartDNSGuardRule()) || labTuple(t, q) != nil || len(have.chains) != 0 {
		t.Fatalf("inert bridge after DNS: rules %v, chains %v", have.rules, have.chains)
	}
	inert(have)
	t.Log("Direct, Proxy and Block routes verified with A/a users, mirrored TCP/UDP mark 0x2000, native NAS and an empty server inventory")
}

// A client that resolved a name elsewhere connects to the real address, and its TLS or HTTP
// request still puts it on the name's rule, through the real kernel path and core.
func TestSmartDNSNameAtRealAddressLive(t *testing.T) {
	l := newSmartLab(t, "")
	nativeDNS(t)
	certLines, keyLines, _ := smartLabCert(t)
	pair, err := tls.X509KeyPair([]byte(strings.Join(certLines, "\n")), []byte(strings.Join(keyLines, "\n")))
	labCheck(t, err)
	const closed4 = "11.0.0.12" // An IP rule blocks it.
	var https, plain *net.TCPListener
	l.wan.enter(t, func() {
		labCommand(t, "ip", "addr", "add", closed4+"/24", "dev", "web")
		labListen(t, closed4+":80")
		https, plain = labListen(t, wan4+":443"), labListen(t, wan4+":80")
		startXray(t, obj{
			"inbounds": []obj{{"listen": wan4, "port": exitPort, "protocol": "vless",
				"settings": obj{"decryption": "none", "clients": []obj{{"id": liveUser}}},
				"streamSettings": obj{"network": "raw", "security": "tls",
					"tlsSettings": obj{"certificates": []obj{{"certificate": certLines, "key": keyLines}}}}}},
			"outbounds": []obj{{"protocol": "freedom", "sendThrough": wan4}},
		})
	})
	rule := func(id domain.RuleID, sel domain.Selection, digest, entry string) RuleTarget {
		r := RuleTarget{ID: id, ListDigest: digestOf(digest), Selection: sel}
		if strings.Contains(entry, "/") {
			r.IPs = []string{entry}
		} else {
			r.Domains = []string{"domain:" + entry}
		}
		return r
	}
	target := smartTarget(t, "")
	target.Rules = []RuleTarget{
		rule("native", domain.Direct(), "a1", "native.example"),
		rule("ads", domain.Blocked(), "a2", "ads.example"),
		rule("vpn", domain.Serving(testRef("srv")), "a3", "vpn.example"),
		rule("exit", domain.Serving(testRef("srv")), "a4", wan4+"/32"),
		rule("ip", domain.Blocked(), "a5", closed4+"/32"),
	}
	l.startCore(t, smartLabPlan(t, 1, target))
	const gateway = "11.0.0.1"
	request := func(ln *net.TCPListener, name string) net.Conn {
		t.Helper()
		c := l.peer.dial(t, "tcp", ln.Addr().String())
		labCheck(t, c.SetDeadline(time.Now().Add(5*time.Second)))
		if ln == https {
			c = tls.Client(c, &tls.Config{ServerName: name, InsecureSkipVerify: true})
		}
		return c
	}
	hello := func(name string) []byte { return []byte("GET / HTTP/1.1\r\nHost: " + name + "\r\n\r\n") }
	for name, source := range map[string]string{"www.native.example": gateway, "www.vpn.example": wan4} {
		for _, ln := range []*net.TCPListener{https, plain} {
			c := request(ln, name)
			sent := make(chan error, 1)
			go func() {
				_, err := c.Write(hello(name)) // The handshake comes first over TLS.
				sent <- err
			}()
			server := labAccept(t, ln, source)
			labCheck(t, server.SetDeadline(time.Now().Add(5*time.Second)))
			if ln == https {
				server = tls.Server(server, &tls.Config{Certificates: []tls.Certificate{pair}})
			}
			got := make([]byte, len(hello(name)))
			_, err := io.ReadFull(server, got)
			labCheck(t, err)
			labCheck(t, <-sent)
			if string(got) != string(hello(name)) {
				t.Fatalf("%s got %q", name, got)
			}
			echoLabTCP(t, c, server)
		}
	}
	const ads = "www.ads.example"
	for ln, proto := range map[*net.TCPListener]string{https: "tls", plain: "http"} {
		c := request(ln, ads)
		_, err := c.Write(hello(ads))
		if err == nil {
			_, err = c.Read(make([]byte, 1))
		}
		if !errors.Is(err, syscall.ECONNRESET) {
			t.Fatalf("%s: expected a reset, got %v", proto, err)
		}
		_, port, _ := net.SplitHostPort(ln.Addr().String())
		if e := <-l.blocks; e.RuleID != "ads" || e.Domain != ads+":"+port || e.OriginalDestination != ln.Addr().String() || e.Protocol != proto || e.Network != "tcp" {
			t.Fatalf("block %+v", e)
		}
	}
	// No name an earlier rule takes opens an address an IP rule blocks.
	for _, name := range []string{"www.native.example", "www.vpn.example"} {
		var c net.Conn
		var err error
		l.peer.enter(t, func() { c, err = net.DialTimeout("tcp", closed4+":80", 2*time.Second) })
		if err == nil { // The reset can beat connect.
			labCheck(t, c.SetDeadline(time.Now().Add(5*time.Second)))
			if _, err = c.Write(hello(name)); err == nil {
				_, err = c.Read(make([]byte, 1))
			}
			c.Close()
		}
		if !errors.Is(err, syscall.ECONNRESET) {
			t.Fatalf("%s at a blocked address: expected a reset, got %v", name, err)
		}
		if e := <-l.blocks; e.RuleID != "ip" || e.Domain != closed4+":80" || e.OriginalDestination != "" {
			t.Fatalf("%s at a blocked address: %+v", name, e)
		}
	}
	t.Log("TLS and HTTP names at one real address went Direct, through the server and to Block, and opened no blocked address")
}

func TestSmartDNSFenceLive(t *testing.T) {
	l := newSmartLab(t, "")
	t.Setenv("LAB_CORE_PID", "0")
	nativeDNS(t)
	labCommand(t, "ip", "addr", "add", "203.0.113.1/24", "dev", "br21")
	var lan, nas *net.TCPListener
	l.peer2.enter(t, func() {
		labCommand(t, "ip", "addr", "add", "203.0.113.2/24", "dev", "client")
		lan = labListen(t, "203.0.113.2:8443")
		nas = labListen(t, "192.168.21.2:8443")
	})
	var udp *net.UDPConn
	l.wan.enter(t, func() {
		labCommand(t, "ip", "-6", "addr", "add", publicWAN6+"/64", "dev", "web", "nodad")
		labListen(t, net.JoinHostPort(publicWAN6, "8443"))
		labListen(t, wan4+":8443")
		udp = labUDP(t, wan4+":5353")
	})
	client := l.udpClient(t, exitClient)
	udpExchange(t, client, udp, wan4+":5353", exitClient, []byte("before"))
	target := smartTarget(t, "")
	target.Selection, target.Rules = domain.Blocked(), nil
	// This rule would divert marked traffic before Sidegate's lookup.
	labCommand(t, "ip", "rule", "add", "pref", "90", "iif", "br20", "to", wan4, "lookup", "main")
	for i, allow := range []string{"", "192.168.20.2/32", "192.168.20.3/32"} {
		target.Slot.Allocation.Ingress.Allow = allow
		p, err := NewPlan(uint64(i+1), []SlotTarget{target}, nil, nil)
		labCheck(t, err)
		l.w.gates.take(&p)
		r, err := l.w.pass(t.Context(), &p)
		labCheck(t, err)
		slot := r.Slots[0]
		have := l.observe(t, &p)
		lans, _ := lanPrefixes(have.addrs)
		if slot.ErrorCode != ErrorCodeSmartDNSRouting || slot.SmartDNS.DNSReady || slot.SmartDNS.ProxyReady ||
			slot.SmartDNS.Bridges[0].IPv6Blocked != (allow == "") || len(have.ipsets) != 0 || slices.Contains(have.rules, smartDNSMarkRule("br20")) ||
			!containsRun(have.chains[manglePrerouting], smartFence("br20", target.Slot.Allocation.Ingress, lans)) {
			t.Fatalf("conflict: %+v, status %+v, kernel %+v", slot, slot.SmartDNS, have)
		}
		l.nativeTCP(t, lan, exitClient)
		l.nativeTCP(t, nas, exitClient)
		l.peer.resolver(t, "udp", resolver4).address(t, "local.example", dns.TypeA, wan4, 1800)
		if allow == "" {
			l.rejectIPv6(t)
		}
		if allow == "192.168.20.3/32" {
			udpExchange(t, client, udp, wan4+":5353", exitClient, []byte("outside"))
		} else {
			udpSend(t, client, wan4+":5353", []byte("blocked"))
			udpSilent(t, udp)
		}
	}
	labCommand(t, "ip", "rule", "del", "pref", "90", "iif", "br20", "to", wan4, "lookup", "main")
	target.Slot.Allocation.Ingress.Allow = ""
	p, err := NewPlan(4, []SlotTarget{target}, nil, nil)
	labCheck(t, err)
	l.applyExit(t, &p)
	l.peer.reset(t, wan4)
	t.Log("routing conflict fenced only authorized sources, preserved local and connected LAN traffic, and recovered")
}
