package ingress

import (
	"bufio"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"maps"
	"net"
	"net/netip"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"sidegate/internal/domain"
)

// loopback is a test interface: 127.0.0.1/8 named test0, which tests can take down or recreate.
type loopback struct {
	down  atomic.Bool
	index atomic.Int32
}

func newLoopback() *loopback {
	return &loopback{}
}

func (lo *loopback) lookup(_ string) (link, error) {
	if lo.down.Load() {
		return link{}, fmt.Errorf("%w: test0", ErrInterfaceDown)
	}
	return link{index: int(lo.index.Load())}, nil
}

func (lo *loopback) host() host {
	return host{address: localhost, lookup: lo.lookup, anyPort: true, lim: limits{
		handshake: 2 * time.Second,
		dial:      2 * time.Second,
		tcpIdle:   5 * time.Second,
		tcpHalf:   5 * time.Second,
		udpIdle:   5 * time.Second,
		closeWait: 2 * time.Second,
		conns:     64,
		waiting:   64,
		udpPeers:  8,
		udpFlows:  8,
		udpTotal:  64,
		udpQueued: 1 << 20,
	}}
}

var localhost = netip.MustParseAddr("127.0.0.1")

func proxyIngress() domain.Ingress {
	return domain.Ingress{Kind: domain.IngressProxy, Interfaces: "test0"}
}

func forwardIngress(network string) domain.Ingress {
	return domain.Ingress{Kind: domain.IngressForward, Interfaces: "test0", Target: "svc.test", TargetPort: 7000, Network: network}
}

// dropCounts hears what the limits drop.
type dropCounts struct {
	mu sync.Mutex
	n  map[string]int
}

func (d *dropCounts) events() *FlowEvents {
	return &FlowEvents{OnDrop: func(slot domain.SlotID, what string) {
		d.mu.Lock()
		defer d.mu.Unlock()
		if d.n == nil {
			d.n = map[string]int{}
		}
		d.n[string(slot)+": "+what]++
	}}
}

func (d *dropCounts) expect(t *testing.T, want map[string]int) {
	t.Helper()
	d.mu.Lock()
	defer d.mu.Unlock()
	if !maps.Equal(d.n, want) {
		t.Errorf("heard of dropped %v, want %v", d.n, want)
	}
}

func open(in domain.Ingress, password domain.Secret, dial Dial, h host) (*Listener, error) {
	return openOn(new(FlowEvents), in, password, dial, h)
}

func openOn(events *FlowEvents, in domain.Ingress, password domain.Secret, dial Dial, h host) (*Listener, error) {
	l, statuses, err := events.open("test", in, []BridgeConfig{testBridge(in.Interfaces)}, password, dial, h)
	if err == nil && !statuses[0].Bound {
		l.Close()
		return nil, statuses[0].Err
	}
	return l, err
}

func testBridge(name string) BridgeConfig {
	return BridgeConfig{Name: name, Addresses: []netip.Addr{localhost}, Prefixes: []netip.Prefix{netip.MustParsePrefix("127.0.0.0/8")}}
}

func openTest(t *testing.T, h host, in domain.Ingress, password string, dial Dial) *Listener {
	t.Helper()
	l, err := open(in, domain.NewSecret(password), dial, h)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	t.Cleanup(func() { l.Close() })
	return l
}

func tcpAddr(l *Listener) string { return l.bridges[l.in.Interfaces].tcp.Addr().String() }

// fakeCore stands in for Xray: it maps "network address" to a local test server.
type fakeCore struct {
	mu     sync.Mutex
	routes map[string]string
	calls  []string
	closed []chan struct{}
	hook   func(ctx context.Context, network, address string) error // Runs before the dial.
}

func newCore() *fakeCore { return &fakeCore{routes: map[string]string{}} }

func (f *fakeCore) route(network, address, to string) {
	f.mu.Lock()
	f.routes[network+" "+address] = to
	f.mu.Unlock()
}

func (f *fakeCore) dial(ctx context.Context, network, address string) (net.Conn, error) {
	f.mu.Lock()
	f.calls = append(f.calls, network+" "+address)
	to, ok := f.routes[network+" "+address]
	hook := f.hook
	f.mu.Unlock()
	if hook != nil {
		if err := hook(ctx, network, address); err != nil {
			return nil, err
		}
	}
	if !ok {
		return nil, errors.New("fake core: no route")
	}
	var d net.Dialer
	c, err := d.DialContext(ctx, network, to)
	if err != nil {
		return nil, err
	}
	done := make(chan struct{})
	f.mu.Lock()
	f.closed = append(f.closed, done)
	f.mu.Unlock()
	return &watchedConn{Conn: c, done: done}, nil
}

func (f *fakeCore) Calls() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.calls)
}

func (f *fakeCore) count(call string) int {
	n := 0
	for _, c := range f.Calls() {
		if c == call {
			n++
		}
	}
	return n
}

// upstreams are the close signals of every connection dialed so far.
func (f *fakeCore) upstreams() []chan struct{} {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.closed)
}

type watchedConn struct {
	net.Conn
	once sync.Once
	done chan struct{}
}

func (c *watchedConn) Close() error {
	c.once.Do(func() { close(c.done) })
	return c.Conn.Close()
}

func waitFor(t *testing.T, what string, done func() bool) {
	t.Helper()
	for deadline := time.Now().Add(3 * time.Second); !done(); time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("waited in vain for ", what)
		}
	}
}

func waitClosed(t *testing.T, done chan struct{}) {
	t.Helper()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("upstream connection was not closed")
	}
}

// echoTCP echoes every connection until it closes.
func echoTCP(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				defer c.Close()
				io.Copy(c, c)
			}()
		}
	}()
	return ln.Addr().String()
}

// echoUDP answers each datagram with "echo:" and the datagram.
func echoUDP(t *testing.T) string {
	t.Helper()
	pc, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { pc.Close() })
	go func() {
		buf := make([]byte, 64<<10)
		for {
			n, from, err := pc.ReadFrom(buf)
			if err != nil {
				return
			}
			pc.WriteTo(append([]byte("echo:"), buf[:n]...), from)
		}
	}()
	return pc.LocalAddr().String()
}

func dialTCP(t *testing.T, addr string) net.Conn {
	t.Helper()
	c, err := net.DialTimeout("tcp4", addr, 2*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close() })
	c.SetDeadline(time.Now().Add(5 * time.Second))
	return c
}

func listenUDP(t *testing.T) *net.UDPConn {
	t.Helper()
	pc, err := net.ListenUDP("udp4", net.UDPAddrFromAddrPort(netip.AddrPortFrom(localhost, 0)))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { pc.Close() })
	return pc
}

func mustRead(t *testing.T, r io.Reader, want string) {
	t.Helper()
	got := make([]byte, len(want))
	if _, err := io.ReadFull(r, got); err != nil {
		t.Fatalf("read %q: %v", want, err)
	}
	if string(got) != want {
		t.Fatalf("read %q, want %q", got, want)
	}
}

// expectEOF asserts the peer closed without sending anything.
func expectEOF(t *testing.T, c net.Conn) {
	t.Helper()
	c.SetReadDeadline(time.Now().Add(3 * time.Second))
	b := make([]byte, 1)
	n, err := c.Read(b)
	if n != 0 || err == nil || isTimeout(err) {
		t.Fatalf("read %d bytes, err %v; want closed", n, err)
	}
}

func readDatagram(t *testing.T, pc *net.UDPConn, wait time.Duration) ([]byte, bool) {
	t.Helper()
	pc.SetReadDeadline(time.Now().Add(wait))
	buf := make([]byte, 64<<10)
	n, _, err := pc.ReadFromUDPAddrPort(buf)
	if err != nil {
		if isTimeout(err) {
			return nil, false
		}
		t.Fatal(err)
	}
	return buf[:n], true
}

// socksGreet negotiates; with user set it authenticates and returns the auth status.
func socksGreet(t *testing.T, c net.Conn, user, pass string) byte {
	t.Helper()
	br := bufio.NewReader(c)
	if user == "" {
		c.Write([]byte{5, 1, 0})
		mustRead(t, br, "\x05\x00")
		return 0
	}
	c.Write([]byte{5, 2, 0, 2})
	mustRead(t, br, "\x05\x02")
	msg := []byte{1, byte(len(user))}
	msg = append(msg, user...)
	msg = append(msg, byte(len(pass)))
	msg = append(msg, pass...)
	c.Write(msg)
	reply := make([]byte, 2)
	if _, err := io.ReadFull(br, reply); err != nil {
		t.Fatal(err)
	}
	return reply[1]
}

func socksDomain(cmd byte, host string, port uint16) []byte {
	b := []byte{5, cmd, 0, 3, byte(len(host))}
	b = append(b, host...)
	return binary.BigEndian.AppendUint16(b, port)
}

// socksReply reads a SOCKS reply with an IPv4 bound address.
func socksReply(t *testing.T, c net.Conn) (byte, netip.AddrPort) {
	t.Helper()
	b := make([]byte, 10)
	if _, err := io.ReadFull(c, b); err != nil {
		t.Fatalf("socks reply: %v", err)
	}
	if b[0] != 5 || b[3] != 1 {
		t.Fatalf("socks reply %x", b)
	}
	return b[1], netip.AddrPortFrom(netip.AddrFrom4([4]byte(b[4:8])), binary.BigEndian.Uint16(b[8:]))
}

func datagram(host string, port uint16, payload string) []byte {
	b := []byte{0, 0, 0, 3, byte(len(host))}
	b = append(b, host...)
	b = binary.BigEndian.AppendUint16(b, port)
	return append(b, payload...)
}
