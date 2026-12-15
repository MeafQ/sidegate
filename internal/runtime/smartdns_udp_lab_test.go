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

func (l *smartLab) quicRefused(t *testing.T, ip string) {
	t.Helper()
	c := l.peer.dial(t, "udp", ip+":443")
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

func replySockets(t *testing.T, dst string, want int) {
	t.Helper()
	dump := labCommand(t, "ss", "-H4uan")
	ip, port, err := net.SplitHostPort(dst)
	labCheck(t, err)
	count := 0
	for line := range strings.SplitSeq(dump, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 5 || strings.Replace(fields[3], "%br20", "", 1) != dst {
			continue
		}
		if fields[0] != "UNCONN" || fields[3] != ip+"%br20:"+port || fields[4] != "0.0.0.0:*" {
			t.Fatalf("wrong transparent socket: %s", line)
		}
		count++
	}
	if count != want {
		t.Fatalf("expected %d sockets for %s, got %d\n%s", want, dst, count, dump)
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
	relay := w.dns.bound[target.Slot.ID].relay
	c := l.udpClient(t, peer1)
	fake := l.peer.resolver(t, "udp", resolver4).fake(t, "voice.example")
	voice := fake + ":50005"
	for _, data := range [][]byte{[]byte("first"), bytes.Repeat([]byte{0x33}, ingress.MaxUDPPayload), []byte("last")} {
		udpExchange(t, c, servers["voice"], voice, wan4, data)
	}
	udpSend(t, c, voice, make([]byte, ingress.MaxUDPPayload+1))
	udpSilent(t, servers["voice"])
	replySockets(t, voice, 1)
	if flows := relay.Flows(); len(flows) != 1 || flows[0].Network != "udp" || flows[0].Destination != "voice.example:50005" ||
		flows[0].Up != ingress.MaxUDPPayload+9 || flows[0].Down != flows[0].Up {
		t.Fatalf("voice flow %+v", flows)
	}
	// These two names have voice.example's preferred pool offset (15254).
	// An idle assignment would retire as soon as the first collision walks it.
	collide := func(name string, want bool) {
		t.Helper()
		elapsed.Add(int64(time.Hour))
		_, err := pool.Allocate(name)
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
	replySockets(t, voice, 0)
	t.Logf("voice.example at %s echoed through %d bytes, pinned until CloseSessions", voice, ingress.MaxUDPPayload)

	for i := range 3 {
		for _, path := range []struct{ dst, source string }{{direct, peer1}, {first, wan4}, {second, exit2}} {
			udpExchange(t, c, servers[path.dst], path.dst+":5353", path.source, []byte(fmt.Sprintf("%s-%d", path.dst, i)))
		}
	}
	l.blockedUDP(t, c, servers[blocked], target.Slot.ID)
	l.quicRefused(t, fake)
	l.quicRefused(t, first)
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
	replySockets(t, shared, 1)
	udpConntrack(t, other, "", shared)
	if relay.CloseClient(netip.MustParseAddr(peer1)) != 2 {
		t.Fatal("first client's sessions not isolated")
	}
	replySockets(t, shared, 1)
	replySockets(t, second+":5353", 0)
	udpExchange(t, other, servers[first], shared, wan4, []byte("survivor"))
	if relay.CloseSessions() != 1 {
		t.Fatal("second client's session missing")
	}
	replySockets(t, shared, 0)
	t.Log("two br20 clients shared one unconnected reply socket, no relay conntrack in either direction")

	report, err := w.pass(t.Context(), &plan)
	labCheck(t, err)
	obs := l.observe(t, &plan)
	base := plan.kernel(func(SlotTarget) bool { return false }, true)
	base.local = obs.local
	spec := w.kernel.render(w.dnsShape(base, obs, false))
	if len(report.Steps) != 0 || !ready(spec, obs, target.Slot.ID) || len(diff(spec, obs)) != 0 {
		t.Fatalf("steady state: steps %v diff %v", report.Steps, diff(spec, obs))
	}
	labCheck(t, FailOpenDNS(t.Context()))
	after := l.observe(t, &plan)
	if !after.smartRouting() || len(redirects(after)) != 0 {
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
