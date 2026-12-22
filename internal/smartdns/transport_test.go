package smartdns

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"maps"
	"net"
	"net/netip"
	"os"
	"sync"
	"syscall"
	"testing"
	"testing/synctest"
	"time"

	dns "golang.org/x/net/dns/dnsmessage"

	"sidegate/internal/domain"
)

func loopbackInterface(t *testing.T) string {
	t.Helper()
	ifaces, err := net.Interfaces()
	if err != nil {
		t.Fatal(err)
	}
	for _, iface := range ifaces {
		if iface.Flags&net.FlagLoopback != 0 {
			return iface.Name
		}
	}
	t.Fatal("missing loopback")
	return ""
}

func connect(t *testing.T, network, addr string) net.Conn {
	t.Helper()
	c, err := net.DialTimeout(network, addr, 2*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close() })
	if err := c.SetDeadline(time.Now().Add(5 * time.Second)); err != nil {
		t.Fatal(err)
	}
	return c
}

func roundTrip(t *testing.T, c net.Conn, wire []byte) []byte {
	t.Helper()
	if c.RemoteAddr().Network() == "tcp" {
		// Deliberately split the frame prefix across writes.
		frame := binary.BigEndian.AppendUint16(nil, uint16(len(wire)))
		frame = append(frame, wire...)
		if _, err := c.Write(frame[:1]); err != nil {
			t.Fatal(err)
		}
		if _, err := c.Write(frame[1:]); err != nil {
			t.Fatal(err)
		}
		reply, err := readFrame(c)
		if err != nil {
			t.Fatal(err)
		}
		return reply
	}
	if _, err := c.Write(wire); err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, maxWire)
	n, err := c.Read(buf)
	if err != nil {
		t.Fatal(err)
	}
	return buf[:n]
}

// A one-shot upstream only listens on the requested transport. It returns the
// exact wire message provided and captures every byte of the forwarded query.
func upstream(t *testing.T, network string, reply []byte) (string, <-chan []byte) {
	t.Helper()
	seen := make(chan []byte, 1)
	if network == "udp" {
		u, err := net.ListenUDP("udp4", &net.UDPAddr{})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { u.Close() })
		go func() {
			defer close(seen)
			buf := make([]byte, maxWire)
			n, peer, err := u.ReadFromUDP(buf)
			if err != nil {
				return
			}
			seen <- buf[:n]
			if reply != nil {
				u.WriteToUDP(reply, peer)
			}
		}()
		return fmt.Sprintf("127.0.0.1:%d", u.LocalAddr().(*net.UDPAddr).Port), seen
	}
	ln, err := net.Listen("tcp4", ":0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	go func() {
		defer close(seen)
		c, err := ln.Accept()
		if err != nil {
			return
		}
		defer c.Close()
		c.SetDeadline(time.Now().Add(3 * time.Second))
		var prefix [2]byte
		if _, err := io.ReadFull(c, prefix[:]); err != nil {
			return
		}
		wire := make([]byte, binary.BigEndian.Uint16(prefix[:]))
		if _, err := io.ReadFull(c, wire); err != nil {
			return
		}
		seen <- wire
		frame := binary.BigEndian.AppendUint16(nil, uint16(len(reply)))
		c.Write(append(frame, reply...))
	}()
	return fmt.Sprintf("127.0.0.1:%d", ln.Addr().(*net.TCPAddr).Port), seen
}

func TestDirectWireForwarding(t *testing.T) {
	bridge := loopbackInterface(t)
	policy := Policy{LocalDomain: "Site.Lan.", Matcher: mustCompile(t,
		Rule{"direct", ActionDirect, []string{"full:direct.example"}, false},
		Rule{"proxy", ActionProxy, []string{"domain:proxy.example"}, false},
		Rule{"block", ActionBlock, []string{"domain:local", "domain:internal", "domain:arpa", "domain:localdomain", "domain:lan", "domain:printer", "domain:example"}, false},
	)}
	for _, tt := range []struct {
		name    string
		typ     dns.Type
		network string
	}{
		{"Printer", dns.TypeA, "udp"},
		{"host.local", dns.TypeAAAA, "tcp"},
		{"home.internal", dns.TypeA, "udp"},
		{"two.parts.check.sidegate.internal", dns.TypeAAAA, "udp"},
		{"x.home.arpa", dns.TypeA, "udp"},
		{"host.localdomain", dns.TypeA, "udp"},
		{"1.0.0.10.in-addr.arpa", dns.TypePTR, "udp"},
		{"1.0.ip6.arpa", dns.TypePTR, "tcp"},
		{"host.site.lan", dns.TypeA, "tcp"},
		{"unmatched.test", dns.TypeHTTPS, "udp"},
		{"dIrEcT.example", dns.TypeA, "tcp"},
		{"proxy.example", dns.TypeTXT, "udp"},
		{"proxy.example", dns.TypeMX, "tcp"},
		{"_chat._tcp.proxy.example", dns.TypeSRV, "tcp"},
	} {
		t.Run(fmt.Sprintf("%s/%s/%s", tt.name, tt.typ, tt.network), func(t *testing.T) {
			m := request(tt.name, tt.typ)
			wire := pack(t, m)
			m.Response = true
			h := dns.ResourceHeader{Name: m.Questions[0].Name, Class: dns.ClassINET, TTL: 7200}
			// A Direct question remains Direct even when the CNAME points to a proxy name.
			m.Answers = []dns.Resource{{Header: h, Body: &dns.CNAMEResource{CNAME: dns.MustNewName("cdn.proxy.example.")}}}
			m.Authorities = []dns.Resource{{Header: h, Body: &dns.NSResource{NS: dns.MustNewName("ns.example.")}}}
			up, seen := upstream(t, tt.network, pack(t, m))
			s := NewServer(nil, ServerOptions{Upstream: up, Timeout: time.Second})
			defer s.Close()
			l, err := s.Listen(bridge, 0, false)
			if err != nil {
				t.Fatal(err)
			}
			s.SetPolicy(Endpoint{bridge, l.Port()}, policy)
			c := connect(t, tt.network, fmt.Sprintf("127.0.0.1:%d", l.Port()))
			got := roundTrip(t, c, wire)
			m.Answers[0].Header.TTL = 300
			m.Authorities[0].Header.TTL = 300
			if want := pack(t, m); !bytes.Equal(got, want) {
				t.Fatalf("response %x, want %x", got, want)
			}
			if forwarded := <-seen; !bytes.Equal(forwarded, wire) {
				t.Fatalf("query %x, want %x", forwarded, wire)
			}
		})
	}
}

func TestTCPPolicySwapAndShutdown(t *testing.T) {
	bridge := loopbackInterface(t)
	p := testPool(t, 4, PoolOptions{})
	s := NewServer(p, ServerOptions{Timeout: time.Minute})
	defer s.Close()
	l, err := s.Listen(bridge, 0, false)
	if err != nil {
		t.Fatal(err)
	}
	addr := fmt.Sprintf("127.0.0.1:%d", l.Port())
	tcp := connect(t, "tcp", addr)
	udp := connect(t, "udp", addr)
	wire := pack(t, request("change.example", dns.TypeA))
	s.SetPolicy(Endpoint{bridge, l.Port()}, Policy{Matcher: mustCompile(t, Rule{"block", ActionBlock, []string{"domain:example"}, false})})
	checkNegative(t, unpack(t, roundTrip(t, tcp, wire)), dns.RCodeNameError)
	s.SetPolicy(Endpoint{bridge, l.Port()}, Policy{Matcher: mustCompile(t, Rule{"proxy", ActionProxy, []string{"domain:example"}, false})})
	for _, c := range []net.Conn{tcp, udp} {
		got := unpack(t, roundTrip(t, c, wire))
		if len(got.Answers) != 1 || !InPool(netip.AddrFrom4(got.Answers[0].Body.(*dns.AResource).A)) {
			t.Fatal("stale policy")
		}
	}
	if _, err := tcp.Write([]byte{0}); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	wg.Go(func() { l.Close() })
	wg.Go(func() { s.Close() })
	wg.Go(func() { s.Close() })
	wg.Wait()
	var b [1]byte
	if _, err := tcp.Read(b[:]); err == nil || errors.Is(err, os.ErrDeadlineExceeded) {
		t.Fatalf("idle TCP client not closed: %v", err)
	}
	if _, err := s.Listen(bridge, 0, false); !errors.Is(err, net.ErrClosed) {
		t.Fatalf("listen after close: %v", err)
	}
}

func TestIPv6Probe(t *testing.T) {
	ln, err := net.Listen("tcp6", "[::]:0")
	if err != nil {
		t.Skipf("IPv6 unavailable: %v", err)
	}
	ln.Close()
	bridge := loopbackInterface(t)
	hits := make(chan ProbeHit, 2)
	s := NewServer(nil, ServerOptions{OnProbe: func(hit ProbeHit) { hits <- hit }})
	defer s.Close()
	l, err := s.Listen(bridge, 0, true)
	if err != nil {
		t.Fatal(err)
	}
	for _, network := range []string{"udp6", "tcp6"} {
		c := connect(t, network, fmt.Sprintf("[::1]:%d", l.Port()))
		m := unpack(t, roundTrip(t, c, pack(t, request("nonce.check.sidegate.internal", dns.TypeA))))
		if len(m.Answers) != 1 {
			t.Fatal("missing IPv6 probe reply")
		}
		if hit := <-hits; hit.Family != 6 || hit.ClientIP != netip.IPv6Loopback() || hit.Bridge != bridge {
			t.Fatal(hit)
		}
	}
}

type acceptErrorOnce struct {
	net.Listener
	err error
}

func (c *acceptErrorOnce) Accept() (net.Conn, error) {
	if err := c.err; err != nil {
		c.err = nil
		return nil, err
	}
	return c.Listener.Accept()
}

type readErrorOnce struct {
	*net.UDPConn
	err error
}

func (c *readErrorOnce) ReadMsgUDPAddrPort(buf, oob []byte) (int, int, int, netip.AddrPort, error) {
	if err := c.err; err != nil {
		c.err = nil
		return 0, 0, 0, netip.AddrPort{}, err
	}
	return c.UDPConn.ReadMsgUDPAddrPort(buf, oob)
}

func TestListenerRetriesTransientErrors(t *testing.T) {
	s := NewServer(nil, ServerOptions{})
	defer s.Close()
	l := &Listener{server: s, bridge: loopbackInterface(t)}
	l.ctx, l.cancel = context.WithCancelCause(t.Context())
	defer l.Close()
	if err := l.bind(listenConfig(l.bridge), "4"); err != nil {
		t.Fatal(err)
	}
	pair := l.sockets[0]
	l.wg.Go(func() { l.accept(&acceptErrorOnce{pair.tcp, os.NewSyscallError("accept", syscall.EMFILE)}) })
	l.wg.Go(func() { l.receive(&readErrorOnce{pair.udp, os.NewSyscallError("recvmsg", syscall.ENOBUFS)}) })
	wire := pack(t, request("use-application-dns.net", dns.TypeA))
	for _, network := range []string{"tcp", "udp"} {
		c := connect(t, network, fmt.Sprintf("127.0.0.1:%d", l.Port()))
		checkNegative(t, unpack(t, roundTrip(t, c, wire)), dns.RCodeNameError)
	}
	if !l.Alive() || l.Err() != nil {
		t.Fatalf("listener failed after retry: %v", l.Err())
	}
	l.Close()
	if l.Alive() || l.Err() != nil {
		t.Fatalf("unclean shutdown: %v", l.Err())
	}
}

func TestListenerReportsTerminalErrorAndReleasesPort(t *testing.T) {
	bridge := loopbackInterface(t)
	s := NewServer(nil, ServerOptions{})
	defer s.Close()
	l, err := s.Listen(bridge, 0, false)
	if err != nil {
		t.Fatal(err)
	}
	l.receive(&readErrorOnce{l.sockets[0].udp, os.NewSyscallError("recvmsg", syscall.EINVAL)})
	if l.Alive() || !errors.Is(l.Err(), syscall.EINVAL) {
		t.Fatalf("terminal error lost: %v", l.Err())
	}
	if _, err := s.Listen(bridge, l.Port(), false); err != nil {
		t.Fatalf("replace failed listener: %v", err)
	}
}

func TestListenerBackoffIsBoundedAndCancellable(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := &Listener{}
		l.ctx, l.cancel = context.WithCancelCause(t.Context())
		defer l.stop(nil)
		var delay time.Duration
		for i, err := range []error{
			syscall.EMFILE, syscall.ENFILE, syscall.ENOBUFS, syscall.ENOMEM,
			syscall.EAGAIN, syscall.EINTR, syscall.ECONNABORTED, os.ErrDeadlineExceeded,
		} {
			start := time.Now()
			want := min(5*time.Millisecond<<i, 250*time.Millisecond)
			if !l.retry(err, &delay) || time.Since(start) != want {
				t.Fatalf("backoff after %v: waited %v, want %v", err, time.Since(start), want)
			}
		}
		start := time.Now()
		time.AfterFunc(time.Millisecond, func() { l.stop(nil) })
		if l.retry(syscall.EMFILE, &delay) || time.Since(start) != time.Millisecond {
			t.Fatal("listener did not interrupt its backoff on close")
		}
	})
}

func TestIdleTCPDoesNotStarveUDP(t *testing.T) {
	s := NewServer(nil, ServerOptions{MaxConcurrent: 1, MaxTCPConns: 1, Timeout: time.Minute})
	defer s.Close()
	l, err := s.Listen(loopbackInterface(t), 0, false)
	if err != nil {
		t.Fatal(err)
	}
	addr := fmt.Sprintf("127.0.0.1:%d", l.Port())
	wire := pack(t, request("use-application-dns.net", dns.TypeA))
	// Wait for the first connection to be accepted, then leave it idle.
	tcp := connect(t, "tcp", addr)
	checkNegative(t, unpack(t, roundTrip(t, tcp, wire)), dns.RCodeNameError)
	extra := connect(t, "tcp", addr)
	var b [1]byte
	if _, err := extra.Read(b[:]); err == nil || errors.Is(err, os.ErrDeadlineExceeded) {
		t.Fatalf("TCP connection cap not enforced: %v", err)
	}
	udp := connect(t, "udp", addr)
	checkNegative(t, unpack(t, roundTrip(t, udp, wire)), dns.RCodeNameError)
}

// A client with more queries waiting on the upstream and more idle connections than the server takes leaves
// another client its answers, the server's own and the upstream's.
func TestAFloodLeavesOthersTheirAnswers(t *testing.T) {
	ln, err := net.Listen("tcp6", "[::1]:0")
	if err != nil {
		t.Skipf("IPv6 unavailable: %v", err)
	}
	ln.Close()
	const most, share = 12, 4 // One client gets a third.
	waits, served := pack(t, request("waits.example", dns.TypeA)), pack(t, request("served.example", dns.TypeA))
	up, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer up.Close()
	waiting := make(chan struct{}, 100)
	go func() {
		buf := make([]byte, maxWire)
		for {
			n, peer, err := up.ReadFromUDP(buf)
			switch {
			case err != nil:
				return
			case bytes.Equal(buf[:n], waits):
				waiting <- struct{}{}
			default:
				buf[2] |= 0x80 // A response.
				up.WriteToUDP(buf[:n], peer)
			}
		}
	}()
	bridge := loopbackInterface(t)
	var mu sync.Mutex
	drops := map[string]int{}
	s := NewServer(nil, ServerOptions{Upstream: up.LocalAddr().String(), Timeout: time.Minute, MaxConcurrent: most, MaxTCPConns: most,
		OnDrop: func(slot domain.SlotID, what string) {
			mu.Lock()
			defer mu.Unlock()
			drops[string(slot)+": "+what]++
		}})
	defer s.Close()
	l, err := s.Listen(bridge, 0, true)
	if err != nil {
		t.Fatal(err)
	}
	s.SetPolicy(Endpoint{bridge, l.Port()}, Policy{Slot: "net"})
	flooder, other := fmt.Sprintf("127.0.0.1:%d", l.Port()), fmt.Sprintf("[::1]:%d", l.Port())

	udp := connect(t, "udp", flooder)
	for range 5 * most {
		if _, err := udp.Write(waits); err != nil {
			t.Fatal(err)
		}
	}
	taken := 0
	for quiet := time.After(5 * time.Second); taken <= most; taken++ {
		select {
		case <-waiting:
			if taken+1 == share {
				quiet = time.After(200 * time.Millisecond)
			}
			continue
		case <-quiet:
		}
		break
	}
	if taken != share {
		t.Errorf("one client has %d queries waiting of the %d the server takes, want %d", taken, most, share)
	}
	open := 0
	for range 5 * most {
		c := connect(t, "tcp", flooder)
		c.SetReadDeadline(time.Now().Add(20 * time.Millisecond))
		var b [1]byte
		if _, err := c.Read(b[:]); errors.Is(err, os.ErrDeadlineExceeded) {
			open++
		}
	}
	if open != share {
		t.Errorf("one client has %d connections open of the %d the server takes, want %d", open, most, share)
	}

	for _, network := range []string{"udp", "tcp"} {
		c := connect(t, network, other)
		checkNegative(t, unpack(t, roundTrip(t, c, pack(t, request("use-application-dns.net", dns.TypeA)))), dns.RCodeNameError)
	}
	if got := unpack(t, roundTrip(t, connect(t, "udp", other), served)); !got.Response || got.RCode != dns.RCodeSuccess {
		t.Errorf("the upstream's answer to another client: %+v", got)
	}
	s.Close()
	for what, p := range map[string]*places{"queries": s.queries, "connections": s.conns} {
		if p.free != most || len(p.held) != 0 {
			t.Errorf("with everything closed %d %s are free, and %v are held", p.free, what, p.held)
		}
	}
	if want := map[string]int{"net: DNS queries": 5*most - share, "net: DNS connections": 5*most - share}; !maps.Equal(drops, want) {
		t.Errorf("heard of dropped %v, want %v", drops, want)
	}
}

func TestUpstreamTimeoutAndShutdown(t *testing.T) {
	bridge := loopbackInterface(t)
	wire := pack(t, request("silent.example", dns.TypeA))
	up, _ := upstream(t, "udp", nil)
	s := NewServer(nil, ServerOptions{Upstream: up, Timeout: 50 * time.Millisecond})
	got := unpack(t, s.answer(t.Context(), Endpoint{bridge, 0}, client4, "udp", wire))
	if got.RCode != dns.RCodeServerFailure || got.AuthenticData {
		t.Fatal("expected SERVFAIL on timeout")
	}
	s.Close()

	up, seen := upstream(t, "udp", nil)
	s = NewServer(nil, ServerOptions{Upstream: up, Timeout: time.Minute, MaxConcurrent: 1})
	defer s.Close()
	l, err := s.Listen(bridge, 0, false)
	if err != nil {
		t.Fatal(err)
	}
	addr := fmt.Sprintf("127.0.0.1:%d", l.Port())
	udp := connect(t, "udp", addr)
	if _, err := udp.Write(wire); err != nil {
		t.Fatal(err)
	}
	select {
	case <-seen:
	case <-time.After(2 * time.Second):
		t.Fatal("upstream never received datagram")
	}
	// A blocked UDP query consumes the only UDP worker. TCP remains usable.
	tcp := connect(t, "tcp", addr)
	blocked := pack(t, request("use-application-dns.net", dns.TypeA))
	checkNegative(t, unpack(t, roundTrip(t, tcp, blocked)), dns.RCodeNameError)
	done := make(chan struct{})
	go func() { s.Close(); close(done) }()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("close did not interrupt upstream read")
	}
}

func TestTCPFrameTruncation(t *testing.T) {
	for _, b := range [][]byte{nil, {1}, {0, 2, 1}} {
		if _, err := readFrame(bytes.NewReader(b)); err == nil {
			t.Errorf("accepted short frame %x", b)
		}
	}
}
