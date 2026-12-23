package ingress

import (
	"context"
	"errors"
	"io"
	"net"
	"net/netip"
	"path/filepath"
	"strconv"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"sidegate/internal/domain"
	"sidegate/internal/smartdns"
)

func smartListener(t *testing.T, events *FlowEvents, slot domain.SlotID, opts SmartDNSOptions) *SmartDNSListener {
	t.Helper()
	a := domain.Allocation{Ingress: domain.Ingress{Kind: domain.IngressSmartDNS, Interfaces: string(slot)}}
	l, err := events.openSmartDNS(slot, a, testBridge(a.Ingress.Interfaces), opts, newLoopback().host())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	return l
}

func smartPolicy(t *testing.T, action smartdns.Action) SmartDNSPolicy {
	t.Helper()
	m, err := smartdns.Compile([]smartdns.Rule{{ID: "video", Action: action, Domains: []string{"domain:example.net"}}})
	if err != nil {
		t.Fatal(err)
	}
	return SmartDNSPolicy{Prefixes: testBridge("br20").Prefixes, ProxyReady: true, Match: func(host string) (domain.RuleID, bool) {
		match, found := m.Match(host)
		return match.RuleID, found && match.Action == smartdns.ActionProxy
	}}
}

func expectReset(t *testing.T, l *SmartDNSListener) {
	t.Helper()
	expectTCPReset(t, l.tcp.Addr().String())
	if !l.Alive() || l.Err() != nil {
		t.Fatalf("listener failed after refusal: %v", l.Err())
	}
}

func expectTCPReset(t *testing.T, addr string) {
	t.Helper()
	c, err := net.DialTimeout("tcp4", addr, 2*time.Second)
	if err == nil {
		defer c.Close()
		c.SetReadDeadline(time.Now().Add(2 * time.Second))
		_, err = c.Read(make([]byte, 1))
	}
	if !errors.Is(err, syscall.ECONNRESET) {
		t.Fatalf("expected RST, got %v", err)
	}
}

func TestSmartDNSAdmission(t *testing.T) {
	pool, err := smartdns.OpenPool(filepath.Join(t.TempDir(), "fakeip.wal"), smartdns.PoolOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	ip, err := pool.Allocate("media.example.net", smartdns.Holder{Bridge: "br0", Client: localhost})
	if err != nil {
		t.Fatal(err)
	}
	var unknown, failDial atomic.Bool
	var pins, dials atomic.Int32
	echo := echoTCP(t)
	addresses := make(chan string, 2)
	opts := SmartDNSOptions{Mark: 0x173,
		IsFakeIP: func(netip.Addr) bool { return true },
		Pin: func(addr netip.Addr) (string, func(), bool) {
			// The loopback socket stands in for TPROXY's synthetic local address.
			if addr != localhost {
				t.Errorf("looked up %v", addr)
			}
			if unknown.Load() {
				return pool.Pin(netip.MustParseAddr("198.18.1.1"))
			}
			name, release, ok := pool.Pin(ip)
			if !ok {
				t.Error("missing allocation")
				return "", nil, false
			}
			pins.Add(1)
			return name, func() { release(); pins.Add(-1) }, true
		},
		Dial: func(ctx context.Context, network string, rule domain.RuleID, address string) (net.Conn, error) {
			dials.Add(1)
			if network != "tcp" || pins.Load() != 1 || rule != "video" {
				t.Errorf("dial on %q with %d pins", rule, pins.Load())
			}
			if failDial.Load() {
				return nil, syscall.ECONNREFUSED
			}
			addresses <- address
			return (&net.Dialer{}).DialContext(ctx, "tcp4", echo)
		},
	}
	events := new(FlowEvents)
	seen := make(chan FlowEvent, 4)
	events.SetSink("", func(e FlowEvent) { seen <- e })
	l := smartListener(t, events, "br10", opts)
	defer l.Close()
	if l.ownsSlotAddr(localhost) {
		t.Fatal("TPROXY must serve original destinations outside the slot address set")
	}
	ready := smartPolicy(t, smartdns.ActionProxy)
	set := func(p SmartDNSPolicy) {
		t.Helper()
		if err := l.SetPolicy(p); err != nil {
			t.Fatal(err)
		}
	}
	reset := func() {
		t.Helper()
		expectReset(t, l)
		if n := pins.Load(); n != 0 {
			t.Fatalf("%d leaked pins", n)
		}
	}
	reset() // No verified policy yet.
	set(ready)
	unknown.Store(true)
	reset()
	unknown.Store(false)
	for _, action := range []smartdns.Action{smartdns.ActionDirect, smartdns.ActionBlock} {
		set(ready)
		set(smartPolicy(t, action)) // Changed after DNS issued the IP.
		reset()
	}
	down := ready
	down.ProxyReady = false
	set(down)
	reset()
	denied := ready
	denied.Allow = "10.0.0.0/8"
	set(denied)
	reset()
	set(ready)
	if err := l.SetPolicy(SmartDNSPolicy{Prefixes: testBridge("br20").Prefixes, Match: ready.Match, ProxyReady: true, Allow: "bad"}); err == nil {
		t.Fatal("invalid filter accepted")
	}
	reset()
	if dials.Load() != 0 {
		t.Fatal("a refusal reached the core")
	}
	set(ready)
	failDial.Store(true)
	reset()
	if dials.Load() != 1 {
		t.Fatal("dial failure was not exercised")
	}
	failDial.Store(false)
	ready.Allow, ready.Whole = denied.Allow, true // The bridge's own subnets beside the list that left them out.
	set(ready)
	dst := net.JoinHostPort("media.example.net", strconv.Itoa(l.tcp.Addr().(*net.TCPAddr).Port))
	c := dialTCP(t, tcpAddr(l.Listener))
	io.WriteString(c, "request")
	mustRead(t, c, "request")
	if got := <-addresses; got != dst || pins.Load() != 1 {
		t.Fatalf("dialed %q, want %q with one pin, got %d", got, dst, pins.Load())
	}
	open := <-seen
	flow := Flow{ID: open.ID, ClientIP: localhost.String(), Network: "tcp", Destination: dst, Up: 7, Down: 7}
	waitFlows(t, l.Listener, flow)
	if open.Closed || open.Slot != "br10" || open.ID == 0 || open.Destination != dst {
		t.Fatalf("open event %+v", open)
	}
	if l.CloseClient(netip.MustParseAddr("127.0.0.2")) != 0 || l.CloseClient(localhost) != 1 {
		t.Fatal("CloseClient did not isolate the LAN peer")
	}
	expectEOF(t, c)
	waitFlows(t, l.Listener)
	l.Close()
	select {
	case closed := <-seen:
		if !closed.Closed || closed.Slot != open.Slot || closed.Flow != flow {
			t.Fatalf("terminal event %+v", closed)
		}
	default:
		t.Fatal("missing terminal event")
	}
	if pins.Load() != 0 || l.Alive() || l.Err() != nil {
		t.Fatalf("after close: pins %d, alive %v, err %v", pins.Load(), l.Alive(), l.Err())
	}
}

func TestSmartDNSGatewayBudget(t *testing.T) {
	for _, budget := range []chan struct{}{nil, make(chan struct{}, 1)} {
		events := new(FlowEvents)
		started := make(chan struct{}, 1)
		released := make(chan struct{}, 1)
		opts := SmartDNSOptions{Mark: 0x173, GlobalConnLimit: budget,
			IsFakeIP: func(netip.Addr) bool { return true },
			Pin: func(netip.Addr) (string, func(), bool) {
				return "media.example.net", func() { released <- struct{}{} }, true
			},
			Dial: func(ctx context.Context, _ string, _ domain.RuleID, _ string) (net.Conn, error) {
				started <- struct{}{}
				<-ctx.Done()
				return nil, ctx.Err()
			}}
		a := smartListener(t, events, "br10", opts)
		b := smartListener(t, events, "br11", opts)
		if budget == nil {
			budget = a.sem
			if cap(budget) != 2048 {
				t.Fatalf("gateway capacity %d", cap(budget))
			}
		}
		if a.sem != budget || b.sem != budget {
			t.Fatal("budgets are not shared")
		}
		// Reserve all but one place without requiring thousands of test FDs.
		for range cap(budget) - 1 {
			budget <- struct{}{}
		}
		for _, l := range []*SmartDNSListener{a, b} {
			if err := l.SetPolicy(smartPolicy(t, smartdns.ActionProxy)); err != nil {
				t.Fatal(err)
			}
		}
		client := dialTCP(t, tcpAddr(a.Listener))
		waitClosed(t, started)
		expectReset(t, b)
		if a.CloseSessions() != 1 {
			t.Fatal("pending dial escaped CloseSessions")
		}
		expectEOF(t, client)
		waitClosed(t, released)
		a.Close()
		if len(budget) != cap(budget)-1 {
			t.Fatal("the dial did not return its place")
		}
		dialTCP(t, tcpAddr(b.Listener))
		waitClosed(t, started)
		b.Close()
		waitClosed(t, released)
		for range cap(budget) - 1 {
			<-budget
		}
	}
}

func TestSmartDNSInvalidMark(t *testing.T) {
	a := domain.Allocation{Ingress: domain.Ingress{Kind: domain.IngressSmartDNS, Interfaces: "br10"}}
	for _, mark := range []uint32{0, 0x169, 0x1fc} {
		opts := SmartDNSOptions{Mark: mark,
			Pin:  func(netip.Addr) (string, func(), bool) { return "", nil, false },
			Dial: func(context.Context, string, domain.RuleID, string) (net.Conn, error) { return nil, net.ErrClosed }}
		if _, err := new(FlowEvents).openSmartDNS("slot", a, testBridge(a.Ingress.Interfaces), opts, newLoopback().host()); !errors.Is(err, ErrInvalid) {
			t.Fatalf("mark %#x: %v", mark, err)
		}
	}
}

func TestSmartDNSRealIPAdmission(t *testing.T) {
	echo := echoTCP(t)
	var dials, matches, blocks atomic.Int32
	var dest netip.AddrPort
	l := smartListener(t, new(FlowEvents), "br20", SmartDNSOptions{
		Mark: 0x173,
		Dial: func(ctx context.Context, network string, rule domain.RuleID, address string) (net.Conn, error) {
			dials.Add(1)
			if network != "tcp" || rule != "" || address != dest.String() {
				t.Errorf("dialed %s via %s", address, rule)
			}
			return (&net.Dialer{}).DialContext(ctx, "tcp4", echo)
		},
	})
	dest = l.tcp.Addr().(*net.TCPAddr).AddrPort()
	set := func(ready bool, action domain.RuleID, allow string) {
		t.Helper()
		err := l.SetPolicy(SmartDNSPolicy{
			OnBlock: func(ev smartdns.BlockEvent) {
				if ev != (smartdns.BlockEvent{ClientIP: localhost, Domain: dest.String(), Network: "tcp", RuleID: "block"}) {
					t.Errorf("bad block event %+v", ev)
				}
				blocks.Add(1)
			},
			Prefixes: testBridge("br20").Prefixes, Allow: allow, ProxyReady: ready, MatchIP: func(ip netip.Addr, _ string) (domain.RuleID, bool, bool) {
				matches.Add(1)
				if ip != localhost {
					t.Errorf("matched %v", ip)
				}
				return action, action == "block", action == "proxy" || action == ""
			}})
		if err != nil {
			t.Fatal(err)
		}
	}
	expectReset(t, l)
	set(true, "block", "10.0.0.0/8")
	expectReset(t, l)
	if matches.Load() != 0 || blocks.Load() != 0 {
		t.Fatal("unauthorized client reached policy")
	}
	for _, ready := range []bool{false, true} {
		for _, action := range []domain.RuleID{"block", "direct", "miss"} {
			set(ready, action, "")
			expectReset(t, l)
		}
	}
	set(false, "proxy", "")
	expectReset(t, l)
	if blocks.Load() != 2 || matches.Load() != 7 || dials.Load() != 0 {
		t.Fatalf("blocks %d, matches %d, dials %d", blocks.Load(), matches.Load(), dials.Load())
	}
	set(true, "", "")
	c := dialTCP(t, tcpAddr(l.Listener))
	io.WriteString(c, "hello")
	mustRead(t, c, "hello")
	if dials.Load() != 1 {
		t.Fatal("proxy did not dial once")
	}
}

func TestSmartDNSFinishedClientGivesUpItsPlaces(t *testing.T) {
	addr, accept := heldTCP(t)
	core := newCore()
	core.route("tcp", "svc.test:7000", addr)
	budget := make(chan struct{}, 2)
	l := smartListener(t, new(FlowEvents), "br20", SmartDNSOptions{Mark: 0x173, GlobalConnLimit: budget,
		Dial: func(ctx context.Context, network string, _ domain.RuleID, _ string) (net.Conn, error) {
			return core.dial(ctx, network, "svc.test:7000")
		}})
	if err := l.SetPolicy(SmartDNSPolicy{Prefixes: testBridge("br20").Prefixes, ProxyReady: true,
		MatchIP: func(netip.Addr, string) (domain.RuleID, bool, bool) { return "", false, true }}); err != nil {
		t.Fatal(err)
	}
	places := func(want int) {
		t.Helper()
		smartTCPClients.Lock()
		client := smartTCPClients.count[smartClient{budget, localhost}]
		smartTCPClients.Unlock()
		if client != want || len(budget) != want {
			t.Fatalf("the client holds %d places and the gateway %d, want %d", client, len(budget), want)
		}
	}
	client := dialTCP(t, tcpAddr(l.Listener))
	server := accept()
	places(1)
	client.(*net.TCPConn).CloseWrite()
	waitFor(t, "the gateway's place", func() bool { return len(budget) == 0 })
	places(0)
	io.WriteString(server, "late")
	mustRead(t, client, "late")
	server.Close()
	expectEOF(t, client)
	l.Close()
	places(0)
}

func TestSmartDNSPerClientTCPBudget(t *testing.T) {
	budget := make(chan struct{}, 2048)
	key := smartClient{budget, localhost}
	for range maxTCPPerClient - 1 {
		if !smartTCPClients.take(key, maxTCPPerClient) {
			t.Fatal("TCP limit reached early")
		}
		defer smartTCPClients.release(key)
	}
	started := make(chan struct{}, 2)
	opts := SmartDNSOptions{Mark: 0x173, GlobalConnLimit: budget,
		Dial: func(ctx context.Context, _ string, rule domain.RuleID, _ string) (net.Conn, error) {
			if rule != "" {
				t.Errorf("unexpected default user %q", rule)
			}
			started <- struct{}{}
			<-ctx.Done()
			return nil, ctx.Err()
		}}
	policy := SmartDNSPolicy{Prefixes: testBridge("br20").Prefixes, ProxyReady: true, MatchIP: func(netip.Addr, string) (domain.RuleID, bool, bool) { return "", false, true }}
	var drops dropCounts
	a := smartListener(t, drops.events(), "br20", opts)
	b := smartListener(t, drops.events(), "br21", opts)
	for _, l := range []*SmartDNSListener{a, b} {
		if err := l.SetPolicy(policy); err != nil {
			t.Fatal(err)
		}
	}
	dialTCP(t, tcpAddr(a.Listener))
	waitClosed(t, started)
	expectReset(t, b)
	drops.expect(t, map[string]int{"br21: TCP connections": 1})
	for _, other := range []smartClient{{budget, localhost.Next()}, {make(chan struct{}, 1), localhost}} {
		if !smartTCPClients.take(other, maxTCPPerClient) {
			t.Fatal("one client exhausted another client's budget")
		}
		smartTCPClients.release(other)
	}
	a.Close()
	dialTCP(t, tcpAddr(b.Listener))
	waitClosed(t, started)
	b.Close()
	if len(budget) != 0 {
		t.Fatal("global TCP budget leaked")
	}
	smartTCPClients.Lock()
	count := smartTCPClients.count[key]
	smartTCPClients.Unlock()
	if count != 255 {
		t.Fatalf("per-client reservation count %d", count)
	}
}
