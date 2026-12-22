//go:build linux && lab

package runtime

import (
	"bytes"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"sidegate/internal/domain"
	"sidegate/internal/ingress"
	"sidegate/internal/netdiag"
	"sidegate/internal/smartdns"
)

func labUDP(t *testing.T, at string) *net.UDPConn {
	t.Helper()
	c, err := net.ListenUDP("udp4", net.UDPAddrFromAddrPort(netip.MustParseAddrPort(at)))
	labCheck(t, err)
	t.Cleanup(func() { c.Close() })
	return c
}

func (l *smartLab) udpClient(t *testing.T, ip string) *net.UDPConn {
	t.Helper()
	var c *net.UDPConn
	l.peer.enter(t, func() { c = labUDP(t, ip+":41020") })
	return c
}

func (peer smartNet) quicRefused(t *testing.T, ip string) {
	t.Helper()
	c := peer.dial(t, "udp", ip+":443")
	labCheck(t, c.SetDeadline(time.Now().Add(2*time.Second)))
	sendLab(t, c, []byte("QUIC"))
	if _, err := c.Read(make([]byte, 1)); !errors.Is(err, syscall.ECONNREFUSED) {
		t.Fatalf("UDP/443 to %s: %v", ip, err)
	}
}

func udpSend(t *testing.T, c *net.UDPConn, dst string, payload []byte) {
	t.Helper()
	labCheck(t, c.SetWriteDeadline(time.Now().Add(3*time.Second)))
	_, err := c.WriteToUDPAddrPort(payload, netip.MustParseAddrPort(dst))
	labCheck(t, err)
}

func udpRead(t *testing.T, c *net.UDPConn) (netip.AddrPort, []byte) {
	t.Helper()
	labCheck(t, c.SetReadDeadline(time.Now().Add(3*time.Second)))
	var buf [8192]byte
	n, from, err := c.ReadFromUDPAddrPort(buf[:])
	labCheck(t, err)
	return from, buf[:n]
}

func udpExpect(t *testing.T, c *net.UDPConn, dst string, data []byte) {
	t.Helper()
	from, got := udpRead(t, c)
	if from.String() != dst || !bytes.Equal(got, data) {
		t.Fatalf("%s received %d bytes from %s, expected %d from %s", c.LocalAddr(), len(got), from, len(data), dst)
	}
}

// The WAN's source proves which exit carried the request. Client-side source
// checks alone cannot distinguish a transparent relay from a native echo.
func udpExchange(t *testing.T, client, server *net.UDPConn, dst, source string, payload []byte) {
	t.Helper()
	udpSend(t, client, dst, payload)
	from, got := udpRead(t, server)
	if from.Addr().String() != source || !bytes.Equal(got, payload) {
		t.Fatalf("%s received %d bytes from %s, expected %d from %s", server.LocalAddr(), len(got), from, len(payload), source)
	}
	udpSend(t, server, from.String(), got)
	udpExpect(t, client, dst, payload)
}

func udpSilent(t *testing.T, c *net.UDPConn) {
	t.Helper()
	labCheck(t, c.SetReadDeadline(time.Now().Add(150*time.Millisecond)))
	if n, from, err := c.ReadFromUDPAddrPort(make([]byte, 64)); !errors.Is(err, os.ErrDeadlineExceeded) {
		t.Fatalf("%s expected silence, got %d bytes from %s: %v", c.LocalAddr(), n, from, err)
	}
}

func (l *smartLab) blockedUDP(t *testing.T, client, server *net.UDPConn, slot domain.SlotID) {
	t.Helper()
	dst := server.LocalAddr().String()
	for range 4 {
		udpSend(t, client, dst, []byte("blocked"))
	}
	select {
	case e := <-l.blocks:
		if e.Network != "udp" || e.ClientIP != client.LocalAddr().(*net.UDPAddr).AddrPort().Addr() || e.Domain != dst ||
			e.RuleID != "block" || e.Slot != slot || e.Bridge != "br20" || e.At.IsZero() {
			t.Fatalf("UDP block event %+v", e)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("missing UDP block")
	}
	udpSilent(t, server)
	udpSilent(t, client)
	if len(l.blocks) != 0 {
		t.Fatal("duplicate UDP block")
	}
}

// Check both tuple orientations. Native traffic from the very same socket
// must be visible, so an empty or incorrectly filtered dump cannot pass.
func udpConntrack(t *testing.T, client *net.UDPConn, direct string, relayed ...string) {
	t.Helper()
	dump, err := netdiag.DumpConntrack(netdiag.AFInet)
	labCheck(t, err)
	peer := client.LocalAddr().(*net.UDPAddr).AddrPort()
	tracked := false
	for _, e := range dump {
		for _, tuple := range []netdiag.ConntrackTuple{e.Orig, e.Reply} {
			if tuple.Proto != syscall.IPPROTO_UDP {
				continue
			}
			src, dst := netip.AddrPortFrom(tuple.SrcIP, tuple.SrcPort), netip.AddrPortFrom(tuple.DstIP, tuple.DstPort)
			if dst == peer {
				src, dst = dst, src
			}
			if src != peer {
				continue
			}
			if slices.Contains(relayed, dst.String()) {
				t.Fatalf("tracked relay tuple %+v", e)
			}
			tracked = tracked || dst.String() == direct
		}
	}
	if direct != "" && !tracked {
		t.Fatalf("missing native UDP control %s -> %s", peer, direct)
	}
}

// /proc/net/raw shows the IPv4 protocol in the port field. The bridge
// sender must stay unbound, with no queued copies of intercepted traffic.
func rawReplySockets(t *testing.T, want int) {
	t.Helper()
	dump, err := os.ReadFile("/proc/net/raw")
	labCheck(t, err)
	count := 0
	for line := range strings.SplitSeq(string(dump), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 5 || !strings.HasSuffix(fields[1], ":0011") {
			continue
		}
		if fields[1] != "00000000:0011" || fields[2] != "00000000:0000" || !strings.HasSuffix(fields[4], ":00000000") {
			t.Fatalf("unexpected raw UDP socket: %s", line)
		}
		count++
	}
	if count != want {
		t.Fatalf("expected %d raw UDP sockets, got %d\n%s", want, count, dump)
	}
}

func gatewayWildcard(t *testing.T, port string) {
	t.Helper()
	c := labUDP(t, "0.0.0.0:"+port)
	raw, err := c.SyscallConn()
	labCheck(t, err)
	var reuse int
	var optErr error
	labCheck(t, raw.Control(func(fd uintptr) {
		reuse, optErr = syscall.GetsockoptInt(int(fd), syscall.SOL_SOCKET, syscall.SO_REUSEADDR)
	}))
	labCheck(t, optErr)
	if reuse != 0 {
		t.Fatalf("wildcard %s has SO_REUSEADDR", c.LocalAddr())
	}
}

func TestSmartDNSUDPLive(t *testing.T) {
	l := newSmartLab(t, "")
	w := l.w
	const (
		peer1   = "192.168.20.2"
		peer2   = "192.168.20.3"
		direct  = "11.0.0.11"
		first   = "11.0.0.12"
		second  = "11.0.0.13"
		blocked = "11.0.0.14"
		exit2   = "11.0.0.15"
	)
	l.peer.enter(t, func() { labCommand(t, "ip", "addr", "add", peer2+"/24", "dev", "client") })
	cert, key, _ := smartLabCert(t)
	servers := map[string]*net.UDPConn{}
	l.wan.enter(t, func() {
		for _, ip := range []string{direct, first, second, blocked, exit2} {
			labCommand(t, "ip", "addr", "add", ip+"/32", "dev", "web")
		}
		for _, ip := range []string{direct, first, second, blocked} {
			servers[ip] = labUDP(t, ip+":5353")
			labUDP(t, ip+":443")
		}
		servers["voice"] = labUDP(t, wan4+":50005")
		servers["51999"] = labUDP(t, first+":51999")
		servers["51998"] = labUDP(t, first+":51998")
		for i, source := range []string{wan4, exit2} {
			startXray(t, obj{
				"inbounds": []obj{{"listen": wan4, "port": exitPort + i, "protocol": "vless",
					"settings":       obj{"decryption": "none", "clients": []obj{{"id": liveUser}}},
					"streamSettings": obj{"network": "raw", "security": "tls", "tlsSettings": obj{"certificates": []obj{{"certificate": cert, "key": key}}}}}},
				"outbounds": []obj{{"tag": "public", "protocol": "freedom", "sendThrough": source},
					{"tag": "voice", "protocol": "freedom", "sendThrough": source, "settings": obj{"redirect": wan4 + ":50005"}}},
				"routing": obj{"rules": []obj{{"domain": []string{"full:voice.example"}, "port": "50005", "outboundTag": "voice"}}},
			})
		}
	})

	target := smartTarget(t, "")
	target.Rules = []RuleTarget{
		{ID: "direct", ListDigest: digestOf("10"), IPs: []string{direct + "/32"}, Selection: domain.Direct()},
		{ID: "one", ListDigest: digestOf("11"), IPs: []string{first + "/32"}, Domains: []string{"full:voice.example"}, Selection: domain.Serving(testRef("one"))},
		{ID: "two", ListDigest: digestOf("12"), IPs: []string{second + "/32"}, Selection: domain.Serving(testRef("two"))},
		{ID: "block", ListDigest: digestOf("13"), IPs: []string{blocked + "/32"}, Selection: domain.Blocked()},
	}
	plan, err := NewPlan(1, []SlotTarget{target}, map[domain.ServerRef]domain.Server{
		testRef("one"): smartLabServer(t, exitPort), testRef("two"): smartLabServer(t, exitPort+1),
	}, nil)
	labCheck(t, err)
	// Advance only the pool clock to force collisions beyond TTL and grace.
	var elapsed atomic.Int64
	pool, err := smartdns.OpenPool(filepath.Join(w.dns.options.RunDir, "fakeip.wal"), smartdns.PoolOptions{
		Now: func() time.Time { return time.Now().Add(time.Duration(elapsed.Load())) },
	})
	labCheck(t, err)
	w.dns.pool = pool
	w.dns.server = smartdns.NewServer(pool, smartdns.ServerOptions{})
	core := l.startCore(t, &plan)
	relay := w.dns.bound[smartBridgeKey{target.Slot.ID, "br20"}].relay
	c := l.udpClient(t, peer1)
	rawReplySockets(t, 1)
	fake := l.peer.resolver(t, "udp", resolver4).fake(t, "voice.example")
	voice := fake + ":50005"
	for _, data := range [][]byte{[]byte("first"), bytes.Repeat([]byte{0x33}, ingress.MaxUDPPayload), []byte("last")} {
		udpExchange(t, c, servers["voice"], voice, wan4, data)
	}
	udpSend(t, c, voice, make([]byte, ingress.MaxUDPPayload+1))
	udpSilent(t, servers["voice"])
	rawReplySockets(t, 1)
	if flows := relay.Flows(); len(flows) != 1 || flows[0].Network != "udp" || flows[0].Destination != "voice.example:50005" ||
		flows[0].Up != ingress.MaxUDPPayload+9 || flows[0].Down != flows[0].Up {
		t.Fatalf("voice flow %+v", flows)
	}
	// These two names have voice.example's preferred pool offset (15254).
	// An idle assignment would retire as soon as the first collision walks it.
	collide := func(name string, want bool) {
		t.Helper()
		elapsed.Add(int64(time.Hour))
		_, err := pool.Allocate(name, smartdns.Holder{Bridge: "br0", Client: netip.MustParseAddr(peer1)})
		labCheck(t, err)
		host, release, ok := pool.Pin(netip.MustParseAddr(fake))
		if ok {
			release()
		}
		if ok != want || ok && host != "voice.example" {
			t.Fatalf("after %s pin = %s, %v", name, host, ok)
		}
	}
	collide("probe5286.example", true)
	udpExchange(t, c, servers["voice"], voice, wan4, []byte("still pinned"))
	if relay.CloseSessions() != 1 || len(relay.Flows()) != 0 {
		t.Fatal("failed to close voice")
	}
	collide("probe139900.example", false)
	rawReplySockets(t, 1)
	t.Logf("voice.example at %s echoed through %d bytes, pinned until CloseSessions", voice, ingress.MaxUDPPayload)

	for i := range 3 {
		for _, path := range []struct{ dst, source string }{{direct, peer1}, {first, wan4}, {second, exit2}} {
			udpExchange(t, c, servers[path.dst], path.dst+":5353", path.source, []byte(fmt.Sprintf("%s-%d", path.dst, i)))
		}
	}
	l.blockedUDP(t, c, servers[blocked], target.Slot.ID)
	l.peer.quicRefused(t, fake)
	l.peer.quicRefused(t, first)
	udpConntrack(t, c, direct+":5353", voice, first+":5353", second+":5353", blocked+":5353")
	t.Log("one client socket reached Direct and two distinct VLESS exits, Block stayed silent, both QUIC destinations returned ECONNREFUSED")

	// Keep both requests outstanding, then answer them in reverse order.
	other := l.udpClient(t, peer2)
	shared := first + ":5353"
	for round := range 3 {
		clients := []*net.UDPConn{c, other}
		messages := map[string]*net.UDPConn{}
		for _, client := range clients {
			msg := fmt.Sprintf("%s-%d", client.LocalAddr(), round)
			messages[msg] = client
			udpSend(t, client, shared, []byte(msg))
		}
		fromA, dataA := udpRead(t, servers[first])
		fromB, dataB := udpRead(t, servers[first])
		if fromA == fromB || fromA.Addr().String() != wan4 || fromB.Addr().String() != wan4 ||
			messages[string(dataA)] == nil || messages[string(dataB)] == nil || bytes.Equal(dataA, dataB) {
			t.Fatalf("unexpected shared requests %q from %s and %q from %s", dataA, fromA, dataB, fromB)
		}
		udpSend(t, servers[first], fromB.String(), dataB)
		udpSend(t, servers[first], fromA.String(), dataA)
		for msg, client := range messages {
			udpExpect(t, client, shared, []byte(msg))
		}
	}
	rawReplySockets(t, 1)
	udpConntrack(t, other, "", shared)
	if relay.CloseClient(netip.MustParseAddr(peer1)) != 2 {
		t.Fatal("first client's sessions not isolated")
	}
	rawReplySockets(t, 1)
	udpExchange(t, other, servers[first], shared, wan4, []byte("survivor"))
	if relay.CloseSessions() != 1 {
		t.Fatal("second client's session missing")
	}
	t.Log("two br20 clients shared one raw sender, no relay conntrack in either direction")

	t.Run("gateway_binds_first", func(t *testing.T) {
		defer relay.CloseSessions()
		gatewayWildcard(t, "51999")
		udpExchange(t, c, servers["51999"], first+":51999", wan4, []byte("port occupied"))
	})
	t.Run("relay_opens_first", func(t *testing.T) {
		defer relay.CloseSessions()
		dst := first + ":51998"
		udpExchange(t, c, servers["51998"], dst, wan4, []byte("before bind"))
		flows := relay.Flows()
		if len(flows) != 1 || flows[0].Destination != dst {
			t.Fatalf("expected live relay to %s, got %+v", dst, flows)
		}
		gatewayWildcard(t, "51998")
		udpExchange(t, c, servers["51998"], dst, wan4, []byte("after bind"))
		if after := relay.Flows(); len(after) != 1 || after[0].ID != flows[0].ID {
			t.Fatalf("gateway bind interrupted relay: %+v", after)
		}
	})
	t.Run("fragmented_reply", func(t *testing.T) {
		defer relay.CloseSessions()
		bridge, err := net.InterfaceByName("br20")
		labCheck(t, err)
		if bridge.MTU != 1500 {
			t.Fatalf("expected br20 MTU 1500, got %d", bridge.MTU)
		}
		data := bytes.Repeat([]byte("0123456789"), 300)
		udpExchange(t, c, servers[first], shared, wan4, data)
	})
	t.Run("100_client_ports", func(t *testing.T) {
		// Keep sockets open so the kernel cannot reuse a source port.
		var clients [100]*net.UDPConn
		l.peer.enter(t, func() {
			for i := range clients {
				clients[i] = labUDP(t, peer1+":0")
			}
		})
		for i, client := range clients {
			udpExchange(t, client, servers[first], shared, wan4, []byte(fmt.Sprintf("query-%d", i)))
		}
		rawReplySockets(t, 1)
		if n := relay.CloseSessions(); n != 64 {
			t.Fatalf("after 100 answered queries, %d sessions remain", n)
		}
	})

	report, err := w.pass(t.Context(), &plan)
	labCheck(t, err)
	obs := l.observe(t, &plan)
	base := plan.kernel(func(SlotTarget) bool { return false }, true)
	base.local = obs.local
	spec := w.kernel.render(w.dnsShape(base, obs, false))
	if len(report.Steps) != 0 || !ready(spec, obs, target.Slot.ID) || len(diff(spec, obs)) != 0 {
		t.Fatalf("steady state: steps %v diff %v", report.Steps, diff(spec, obs))
	}
	labCheck(t, FailOpenDNS(t.Context(), w.dns.options.RunDir))
	after := l.observe(t, &plan)
	if !after.bridgeRouting("br20", true) || len(redirects(after)) != 0 {
		t.Fatal("fail-open disrupted routing or retained DNS interception")
	}
	// FailOpenDNS deletes only the port-53 rules. Even an emptied chain
	// and its jump remain until normal reconciliation.
	for ref, lines := range spec.chains {
		spec.chains[ref] = slices.DeleteFunc(lines, func(line string) bool {
			_, dns := readDNSTarget(ref, line)
			return dns
		})
	}
	if changes := diff(spec, after); len(changes) != 0 {
		t.Fatalf("fail-open changed more than DNS interception: %v", changes)
	}
	labCheck(t, core.Kill())
	t.Setenv("LAB_CORE_PID", "0")
	labCheck(t, w.stopSmartDNS())
	rawReplySockets(t, 0)
	uninstall, err := Open(Options{DataDir: t.TempDir(), RunDir: smartRunDir(t), Teardown: true})
	labCheck(t, err)
	empty, err := NewPlan(2, nil, nil, []domain.Slot{target.Slot})
	labCheck(t, err)
	uninstall.gates.take(&empty)
	_, err = uninstall.pass(t.Context(), &empty)
	labCheck(t, err)
	after = uninstall.kernel.observe(t.Context(), kernelSpec{})
	labCheck(t, after.readErr)
	if changes := diff(kernelSpec{}, after); len(changes) != 0 || strings.TrimSpace(labCommand(t, "ipset", "list", "-n")) != "" {
		t.Fatalf("teardown left changes %v, sets %v", changes, after.ipsets)
	}
	t.Log("zero steady-state writes, fail-open preserved relay rules, teardown removed all chains, routes and sets")
}
