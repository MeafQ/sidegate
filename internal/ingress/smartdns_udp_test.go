package ingress

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"runtime"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"sidegate/internal/domain"
	"sidegate/internal/smartdns"
)

var (
	voice   = netip.MustParseAddrPort("198.18.1.10:50005")
	realUDP = netip.MustParseAddrPort("11.0.0.10:5353")
)

func TestSmartDNSUDPChecksum(t *testing.T) {
	src := netip.MustParseAddrPort("192.0.2.1:12345")
	dst := netip.MustParseAddrPort("198.51.100.2:53")
	// Fixed wire vectors include the UDP length twice (pseudo-header and
	// header), the odd trailing byte, and a computed checksum of zero.
	buf := bytes.Repeat([]byte{0xff}, 32)
	for _, tc := range []struct{ payload, header string }{
		{"", "303900350008e338"},
		{"12345678", "3039003500101254"},
		{"123456789", "303900350011d951"},
		{"\xe3\x34", "30390035000affff"},
	} {
		got := udpPacket(buf, src, dst, []byte(tc.payload))
		if fmt.Sprintf("%x", got[:8]) != tc.header || string(got[8:]) != tc.payload {
			t.Fatalf("packet for %q = %x, want header %s", tc.payload, got, tc.header)
		}
	}
}

type testDatagram struct {
	src, dst netip.AddrPort
	payload  string
}

type testReplySender struct {
	sent     chan testDatagram
	closed   atomic.Bool
	failNext atomic.Bool
}

func (s *testReplySender) Send(src, dst netip.AddrPort, payload []byte) error {
	if s.closed.Load() {
		return net.ErrClosed
	}
	if s.failNext.Swap(false) {
		return syscall.ENOBUFS
	}
	s.sent <- testDatagram{src, dst, string(payload)}
	return nil
}

func (s *testReplySender) Close() error {
	s.closed.Store(true)
	return nil
}

func expectUDPReply(t *testing.T, l *SmartDNSListener, src, dst netip.AddrPort, payload string) {
	t.Helper()
	select {
	case got := <-l.reply.(*testReplySender).sent:
		if got != (testDatagram{src, dst, payload}) {
			t.Fatalf("reply %+v, want %s -> %s %q", got, src, dst, payload)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("missing reply %s -> %s %q", src, dst, payload)
	}
}

// Inject the kernel's tuple at sendUDP and capture replies in memory. Both
// sides of the upstream still exercise actual UDP I/O on Darwin.
func udpBridge(t *testing.T, events *FlowEvents, opts SmartDNSOptions, configure func(*host)) *SmartDNSListener {
	t.Helper()
	h := newLoopback().host()
	h.reply = func(iface string, _ int, mark uint32) (replySender, error) {
		if iface != "br20" || mark != 0x173 {
			t.Fatalf("reply socket on %s with mark %#x", iface, mark)
		}
		return &testReplySender{sent: make(chan testDatagram, 16)}, nil
	}
	if configure != nil {
		configure(&h)
	}
	opts.Mark = 0x173
	a := domain.Allocation{Ingress: domain.Ingress{Kind: domain.IngressSmartDNS, Interfaces: "br20"}}
	l, err := events.openSmartDNS("lan", a, testBridge(a.Ingress.Interfaces), opts, h)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	if l.tcp.Addr().String() != l.udp.LocalAddr().String() {
		t.Fatal("TCP and UDP ports differ")
	}
	return l
}

func udpPolicy(t *testing.T, l *SmartDNSListener, p SmartDNSPolicy) {
	t.Helper()
	p.Prefixes = testBridge("br20").Prefixes
	if err := l.SetPolicy(p); err != nil {
		t.Fatal(err)
	}
}

func udpPin(pins *atomic.Int32) func(netip.Addr) (string, func(), bool) {
	return func(ip netip.Addr) (string, func(), bool) {
		if ip != voice.Addr() {
			return "", nil, false
		}
		pins.Add(1)
		return "media.example.net", func() { pins.Add(-1) }, true
	}
}

func TestSmartDNSUDPForwardAndMeter(t *testing.T) {
	events := new(FlowEvents)
	seen := make(chan FlowEvent, 8)
	events.SetSink("", func(e FlowEvent) { seen <- e })
	core := newCore()
	const address = "media.example.net:50005"
	core.route("udp", address, echoUDP(t))
	var pins atomic.Int32
	l := udpBridge(t, events, SmartDNSOptions{Pin: udpPin(&pins), Dial: func(ctx context.Context, network string, rule domain.RuleID, addr string) (net.Conn, error) {
		if network != "udp" || rule != "video" || addr != address || pins.Load() != 1 {
			t.Errorf("dial %s %s %s, pins %d", network, rule, addr, pins.Load())
		}
		return core.dial(ctx, network, addr)
	}}, nil)
	peer := netip.AddrPortFrom(localhost, 4567)
	udpPolicy(t, l, smartPolicy(t, smartdns.ActionProxy))
	for _, msg := range []string{"one", "two"} {
		l.sendUDP(peer, voice, []byte(msg))
		expectUDPReply(t, l, voice, peer, "echo:"+msg)
		if pins.Load() != 1 {
			t.Fatalf("pins %d", pins.Load())
		}
		// Until an explicit close, a tuple keeps its original decision.
		udpPolicy(t, l, SmartDNSPolicy{})
	}
	if len(core.Calls()) != 1 {
		t.Fatalf("re-dialed: %v", core.Calls())
	}
	flow := waitFlows(t, l.Listener, Flow{Network: "udp", ClientIP: localhost.String(), Destination: address, Up: 6, Down: 16})[0]
	if n := l.CloseClient(localhost.Next()); n != 0 {
		t.Fatalf("wrong peer: %d", n)
	}
	if l.CloseClient(localhost) != 1 || l.CloseSessions() != 0 || !l.Alive() {
		t.Fatal("CloseClient failed")
	}
	waitClosed(t, core.upstreams()[0])
	waitFlows(t, l.Listener)
	l.Close()
	if len(seen) != 2 || pins.Load() != 0 || len(l.sessions) != 0 || l.udpQueued.Load() != 0 {
		t.Fatalf("events=%d pins=%d sessions=%d queued=%d", len(seen), pins.Load(), len(l.sessions), l.udpQueued.Load())
	}
	open, closed := <-seen, <-seen
	if open.Closed || open.ID != flow.ID || open.Slot != "lan" || !closed.Closed || closed.Flow != flow || closed.Slot != open.Slot {
		t.Fatalf("open %+v closed %+v", open, closed)
	}
}

func TestSmartDNSCloseToAnAddress(t *testing.T) {
	core := newCore()
	l := udpBridge(t, new(FlowEvents), SmartDNSOptions{IsFakeIP: func(netip.Addr) bool { return false },
		Dial: func(ctx context.Context, network string, _ domain.RuleID, address string) (net.Conn, error) {
			return core.dial(ctx, network, address)
		}}, nil)
	udpPolicy(t, l, SmartDNSPolicy{ProxyReady: true, MatchIP: func(netip.Addr, string) (domain.RuleID, bool, bool) { return "", false, true }})
	peer := netip.AddrPortFrom(localhost, 4567)
	moved, stays := netip.MustParseAddrPort("11.0.0.1:5000"), netip.MustParseAddrPort("11.0.0.2:5000")
	udp := echoUDP(t)
	for _, dst := range []netip.AddrPort{moved, stays} {
		core.route("udp", dst.String(), udp)
		l.sendUDP(peer, dst, []byte("hi"))
		expectUDPReply(t, l, dst, peer, "echo:hi")
	}
	core.route("tcp", tcpAddr(l.Listener), echoTCP(t))
	c := dialTCP(t, tcpAddr(l.Listener))
	io.WriteString(c, "hi")
	mustRead(t, c, "hi")
	closeTo := func(ip netip.Addr) int {
		return l.CloseTo(func(dst netip.Addr, _ string) bool { return dst == ip })
	}
	if n := closeTo(moved.Addr()); n != 1 || len(l.Flows()) != 2 {
		t.Fatalf("closed %d, left %+v", n, l.Flows())
	}
	io.WriteString(c, "on")
	mustRead(t, c, "on")
	if n := closeTo(localhost); n != 1 || len(l.Flows()) != 1 || l.Flows()[0].Destination != stays.String() {
		t.Fatalf("closed %d, left %+v", n, l.Flows())
	}
	expectEOF(t, c)
}

func TestSmartDNSUDPRefusals(t *testing.T) {
	var pins, dials, lookups atomic.Int32
	peer := netip.AddrPortFrom(localhost, 4567)
	opts := SmartDNSOptions{Pin: func(ip netip.Addr) (string, func(), bool) {
		lookups.Add(1)
		return udpPin(&pins)(ip)
	}, Dial: func(context.Context, string, domain.RuleID, string) (net.Conn, error) {
		dials.Add(1)
		return nil, syscall.ECONNREFUSED
	}}
	l := udpBridge(t, new(FlowEvents), opts, nil)
	send := func() { l.sendUDP(peer, voice, []byte("voice")) }
	send()
	ready := smartPolicy(t, smartdns.ActionProxy)
	udpPolicy(t, l, ready)
	for _, dst := range []netip.AddrPort{{}, netip.MustParseAddrPort("[::1]:53"), netip.AddrPortFrom(voice.Addr(), 0), netip.AddrPortFrom(voice.Addr(), 443)} {
		l.sendUDP(peer, dst, []byte("invalid"))
	}
	l.sendUDP(peer, voice, make([]byte, MaxUDPPayload+1))
	l.sendUDP(netip.MustParseAddrPort("192.168.1.1:4567"), voice, []byte("denied"))
	if lookups.Load() != 0 {
		t.Fatal("invalid packet reached Pin")
	}
	l.sendUDP(peer, netip.MustParseAddrPort("198.18.1.11:50005"), []byte("unknown"))
	for _, policy := range []SmartDNSPolicy{{}, {ProxyReady: true}, {ProxyReady: true, Match: func(string) (domain.RuleID, bool) { return "", false }}, smartPolicy(t, smartdns.ActionDirect), smartPolicy(t, smartdns.ActionBlock)} {
		udpPolicy(t, l, policy)
		send()
	}
	udpPolicy(t, l, ready)
	if lookups.Load() != 6 || pins.Load() != 0 || l.CloseSessions() != 0 {
		t.Fatalf("lookups %d pins %d", lookups.Load(), pins.Load())
	}
	// A stale decision must release the pin.
	udpPolicy(t, l, SmartDNSPolicy{ProxyReady: true, Match: func(string) (domain.RuleID, bool) {
		udpPolicy(t, l, SmartDNSPolicy{})
		return "stale", true
	}})
	send()
	opts.Pin = nil
	noPool := udpBridge(t, new(FlowEvents), opts, nil)
	udpPolicy(t, noPool, ready)
	noPool.sendUDP(peer, voice, []byte("no pool"))
	if dials.Load() != 0 || pins.Load() != 0 {
		t.Fatal("refusal leaked a dial or pin")
	}
	udpPolicy(t, l, ready)
	send()
	for end := time.Now().Add(2 * time.Second); pins.Load() != 0 && time.Now().Before(end); {
		time.Sleep(time.Millisecond)
	}
	l.Close()
	if dials.Load() != 1 || pins.Load() != 0 || len(l.sessions) != 0 || l.udpQueued.Load() != 0 {
		t.Fatal("dial failure leaked resources")
	}
}

func TestSmartDNSUDPRealIPAndBlocks(t *testing.T) {
	var blocks, matches int
	core := newCore()
	core.route("udp", realUDP.String(), echoUDP(t))
	peer := netip.AddrPortFrom(localhost, 4567)
	l := udpBridge(t, new(FlowEvents), SmartDNSOptions{
		Dial: func(ctx context.Context, network string, rule domain.RuleID, address string) (net.Conn, error) {
			if rule != "" {
				t.Errorf("wrong rule %s", rule)
			}
			return core.dial(ctx, network, address)
		},
	}, nil)
	set := func(rule domain.RuleID, ready bool) {
		udpPolicy(t, l, SmartDNSPolicy{
			OnBlock: func(ev smartdns.BlockEvent) {
				if ev != (smartdns.BlockEvent{ClientIP: localhost, Domain: realUDP.String(), Network: "udp", RuleID: "block"}) {
					t.Errorf("block %+v", ev)
				}
				blocks++
			},
			ProxyReady: ready, MatchIP: func(ip netip.Addr, _ string) (domain.RuleID, bool, bool) {
				matches++
				return rule, rule == "block", rule == "proxy" || rule == ""
			}})
	}
	set("block", false)
	l.sendUDP(netip.MustParseAddrPort("10.0.0.1:5010"), realUDP, nil)
	for i := range 20 {
		l.sendUDP(netip.AddrPortFrom(localhost, uint16(5000+i)), realUDP, []byte("drop"))
	}
	for _, rule := range []domain.RuleID{"direct", "miss", "proxy"} {
		set(rule, rule != "proxy")
		l.sendUDP(peer, realUDP, []byte("drop"))
	}
	if matches != 23 || blocks != 1 || l.CloseSessions() != 0 {
		t.Fatalf("matches %d blocks %d", matches, blocks)
	}
	set("", true)
	for range 2 {
		l.sendUDP(peer, realUDP, []byte("ok"))
		expectUDPReply(t, l, realUDP, peer, "echo:ok")
	}
	if matches != 24 || len(core.Calls()) != 1 || l.CloseSessions() != 1 {
		t.Fatalf("matches %d dials %v", matches, core.Calls())
	}
	var rates udpBlocks
	now := time.Now()
	for i := range 1000 {
		if rates.admit(localhost, netip.AddrPortFrom(realUDP.Addr(), uint16(1000+i)), now) != (i < 256) {
			t.Fatalf("unexpected rate limit at %d", i)
		}
	}
	if len(rates.seen) != 256 || !rates.admit(localhost, realUDP, now.Add(time.Second)) || len(rates.seen) != 1 {
		t.Fatal("block budget failed to expire")
	}
}

func TestSmartDNSUDPBudgetsAndSharedReplies(t *testing.T) {
	var pins atomic.Int32
	started := make(chan struct{}, 66)
	opts := SmartDNSOptions{Pin: udpPin(&pins), Dial: func(ctx context.Context, _ string, _ domain.RuleID, _ string) (net.Conn, error) {
		started <- struct{}{}
		<-ctx.Done()
		return nil, ctx.Err()
	}}
	var dropsA, dropsB dropCounts
	a, b := udpBridge(t, dropsA.events(), opts, nil), udpBridge(t, dropsB.events(), opts, nil)
	budget := a.opts.GlobalUDPLimit
	if budget != b.opts.GlobalUDPLimit || cap(budget) != 1024 || len(budget) != 0 {
		t.Fatal("wrong shared gateway limit")
	}
	udpPolicy(t, a, smartPolicy(t, smartdns.ActionProxy))
	udpPolicy(t, b, smartPolicy(t, smartdns.ActionProxy))
	mapped := netip.MustParseAddr("::ffff:127.0.0.1")
	for i := range 64 {
		a.sendUDP(netip.AddrPortFrom(mapped, uint16(1000+i)), voice, []byte("queued"))
	}
	a.sendUDP(netip.AddrPortFrom(localhost, 2000), voice, []byte("no answered flow"))
	b.sendUDP(netip.AddrPortFrom(localhost, 2000), voice, []byte("65th"))
	if pins.Load() != 64 || len(budget) != 64 || b.CloseSessions() != 0 {
		t.Fatal("per-client budget or pin accounting")
	}
	separate := opts
	separate.GlobalUDPLimit = make(chan struct{}, 1)
	isolated := udpBridge(t, new(FlowEvents), separate, nil)
	udpPolicy(t, isolated, smartPolicy(t, smartdns.ActionProxy))
	isolated.sendUDP(netip.AddrPortFrom(localhost, 2000), voice, []byte("separate budget"))
	if isolated.CloseSessions() != 1 || len(separate.GlobalUDPLimit) != 0 {
		t.Fatal("client count crossed budgets")
	}
	isolated.Close()
	for range cap(budget) - 65 {
		budget <- struct{}{}
	}
	defer func() {
		a.Close()
		b.Close()
		for len(budget) > 0 {
			<-budget
		}
	}()
	other := netip.AddrPortFrom(localhost.Next(), 2000)
	a.sendUDP(other, voice, []byte("last"))
	b.sendUDP(other, voice, []byte("full"))
	if len(budget) != 1024 || pins.Load() != 65 || b.CloseSessions() != 0 {
		t.Fatal("gateway budget or pin accounting")
	}
	dropsA.expect(t, map[string]int{"lan: UDP datagrams": 1})
	dropsB.expect(t, map[string]int{"lan: UDP datagrams": 2})
	waitClosed(t, started)
	reply := a.reply.(*testReplySender)
	if a.CloseClient(localhost) != 64 || pins.Load() != 1 {
		t.Fatal("client isolation")
	}
	if a.CloseSessions() != 1 || pins.Load() != 0 || a.udpQueued.Load() != 0 || reply.closed.Load() {
		t.Fatal("closing the last client must leave the bridge sender open")
	}
	a.Listener.Close()
	if !reply.closed.Load() {
		t.Fatal("listener left reply sender open")
	}
	b.sendUDP(other, voice, []byte("again"))
	b.Close()
	if pins.Load() != 0 || len(budget) != cap(budget)-65 || b.udpQueued.Load() != 0 {
		t.Fatal("Close leaked capacity")
	}
}

func TestSmartDNSUDPAnsweredEviction(t *testing.T) {
	core := newCore()
	core.route("udp", "media.example.net:50005", echoUDP(t))
	var pins atomic.Int32
	budget := make(chan struct{}, 64)
	l := udpBridge(t, new(FlowEvents), SmartDNSOptions{Pin: udpPin(&pins), GlobalUDPLimit: budget,
		Dial: func(ctx context.Context, network string, _ domain.RuleID, addr string) (net.Conn, error) {
			return core.dial(ctx, network, addr)
		},
	}, nil)
	udpPolicy(t, l, smartPolicy(t, smartdns.ActionProxy))
	active := netip.AddrPortFrom(localhost, 4567)
	exchange := func(client netip.AddrPort, data string) {
		t.Helper()
		l.sendUDP(client, voice, []byte(data))
		expectUDPReply(t, l, voice, client, "echo:"+data)
	}
	exchange(active, "start")
	for i := range 200 {
		if i%20 == 0 {
			exchange(active, "voice")
		}
		exchange(netip.AddrPortFrom(localhost, uint16(5000+i)), fmt.Sprint(i))
	}
	exchange(active, "end")
	if len(core.Calls()) != 201 || len(budget) != 64 || pins.Load() != 64 {
		t.Fatalf("dials=%d budget=%d pins=%d", len(core.Calls()), len(budget), pins.Load())
	}
	// The active call and the most recent 63 queries must still be open.
	for i := 200 - 63; i < 200; i++ {
		exchange(netip.AddrPortFrom(localhost, uint16(5000+i)), "again")
	}
	if len(core.Calls()) != 201 {
		t.Fatal("recent query was evicted")
	}
	l.Close()
	if len(budget) != 0 || pins.Load() != 0 || l.udpQueued.Load() != 0 {
		t.Fatal("eviction leaked budget, pins or queued data")
	}
	for _, done := range core.upstreams() {
		waitClosed(t, done)
	}
}

func TestSmartDNSUDPTransientReplyFailure(t *testing.T) {
	core := newCore()
	core.route("udp", realUDP.String(), echoUDP(t))
	l := udpBridge(t, new(FlowEvents), SmartDNSOptions{Dial: func(ctx context.Context, network string, _ domain.RuleID, addr string) (net.Conn, error) {
		return core.dial(ctx, network, addr)
	}}, nil)
	udpPolicy(t, l, SmartDNSPolicy{ProxyReady: true, MatchIP: func(netip.Addr, string) (domain.RuleID, bool, bool) {
		return "proxy", false, true
	}})
	peer := netip.AddrPortFrom(localhost, 4567)
	l.reply.(*testReplySender).failNext.Store(true)
	l.sendUDP(peer, realUDP, []byte("drop"))
	l.sendUDP(peer, realUDP, []byte("keep"))
	expectUDPReply(t, l, realUDP, peer, "echo:keep")
	if len(core.Calls()) != 1 {
		t.Fatal("ENOBUFS forced a new dial")
	}
}

func TestSmartDNSUDPQueueBounds(t *testing.T) {
	for _, limit := range []int64{2 * MaxUDPPayload, 1 << 20} {
		var pins atomic.Int32
		l := udpBridge(t, new(FlowEvents), SmartDNSOptions{Pin: udpPin(&pins), GlobalUDPLimit: make(chan struct{}, 1),
			Dial: func(ctx context.Context, _ string, _ domain.RuleID, _ string) (net.Conn, error) {
				<-ctx.Done()
				return nil, ctx.Err()
			},
		}, func(h *host) { h.lim.udpQueued = limit })
		udpPolicy(t, l, smartPolicy(t, smartdns.ActionProxy))
		peer := netip.AddrPortFrom(localhost, 40800)
		data := bytes.Repeat([]byte("x"), MaxUDPPayload)
		for range 50 {
			l.sendUDP(peer, voice, data)
		}
		l.sendUDP(netip.AddrPortFrom(localhost, 40801), voice, data)
		if pins.Load() != 1 || l.udpQueued.Load() != min(limit, 16*MaxUDPPayload) {
			t.Fatalf("pins %d, queued %d", pins.Load(), l.udpQueued.Load())
		}
		l.Close()
		if pins.Load() != 0 || l.udpQueued.Load() != 0 || len(l.opts.GlobalUDPLimit) != 0 {
			t.Fatal("queue not drained")
		}
	}
}

func TestSmartDNSUDPIdle(t *testing.T) {
	if defaultLimits.smartUnanswered != 15*time.Second || defaultLimits.smartActive != 90*time.Second {
		t.Fatal("unexpected idle defaults")
	}
	silent := listenUDP(t)
	peer := netip.AddrPortFrom(localhost, 4567)
	core := newCore()
	core.route("udp", "media.example.net:50005", echoUDP(t))
	core.route("udp", "media.example.net:50006", silent.LocalAddr().String())
	var pins atomic.Int32
	l := udpBridge(t, new(FlowEvents), SmartDNSOptions{Pin: udpPin(&pins), Dial: func(ctx context.Context, network string, _ domain.RuleID, addr string) (net.Conn, error) {
		return core.dial(ctx, network, addr)
	}}, func(h *host) {
		h.lim.smartUnanswered = 150 * time.Millisecond
		h.lim.smartActive = 750 * time.Millisecond
	})
	udpPolicy(t, l, smartPolicy(t, smartdns.ActionProxy))
	l.sendUDP(peer, voice, []byte("answered"))
	expectUDPReply(t, l, voice, peer, "echo:answered")
	l.sendUDP(peer, netip.AddrPortFrom(voice.Addr(), 50006), []byte("silent"))
	if _, ok := readDatagram(t, silent, time.Second); !ok {
		t.Fatal("missing request")
	}
	up := core.upstreams()
	waitClosed(t, up[1])
	waitFlows(t, l.Listener, Flow{Network: "udp", ClientIP: localhost.String(), Destination: "media.example.net:50005", Up: 8, Down: 13})
	waitClosed(t, up[0])
	waitFlows(t, l.Listener)
	l.Close()
	if pins.Load() != 0 {
		t.Fatal("idle pin leak")
	}
}

func TestSmartDNSUDPUnansweredFlood(t *testing.T) {
	const unanswered = 150 * time.Millisecond
	silent := listenUDP(t)
	core := newCore()
	core.route("udp", realUDP.String(), silent.LocalAddr().String())
	l := udpBridge(t, new(FlowEvents), SmartDNSOptions{Dial: func(ctx context.Context, network string, _ domain.RuleID, addr string) (net.Conn, error) {
		return core.dial(ctx, network, addr)
	}}, func(h *host) { h.lim.smartUnanswered = unanswered })
	udpPolicy(t, l, SmartDNSPolicy{ProxyReady: true, MatchIP: func(netip.Addr, string) (domain.RuleID, bool, bool) {
		return "proxy", false, true
	}})
	send := func() { l.sendUDP(netip.AddrPortFrom(localhost, 4567), realUDP, []byte("no reply")) }
	send()
	if _, ok := readDatagram(t, silent, time.Second); !ok {
		t.Fatal("missing first request")
	}
	done := core.upstreams()[0]
	tick := time.NewTicker(unanswered / 10)
	defer tick.Stop()
	timeout := time.After(3 * unanswered)
	for n := 0; ; n++ {
		select {
		case <-done:
			if n < 2 {
				t.Fatal("upstream closed before sustained traffic")
			}
			return
		case <-tick.C:
			send()
		case <-timeout:
			t.Fatal("client sends extended the unanswered deadline")
		}
	}
}

func TestSmartDNSUDPListenerFailure(t *testing.T) {
	l := udpBridge(t, new(FlowEvents), SmartDNSOptions{Dial: func(context.Context, string, domain.RuleID, string) (net.Conn, error) { return nil, net.ErrClosed }}, nil)
	l.udp.Close()
	for end := time.Now().Add(time.Second); l.Alive() && time.Now().Before(end); {
		time.Sleep(time.Millisecond)
	}
	if l.Alive() || !errors.Is(l.Err(), net.ErrClosed) {
		t.Fatalf("closed UDP listener still healthy: %v", l.Err())
	}
}

func TestSmartDNSUDPOriginalDestination(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("Linux IP_ORIGDSTADDR")
	}
	// Capture the native ABI rather than assuming a cmsghdr width.
	dst, src := listenUDP(t), listenUDP(t)
	raw, err := dst.SyscallConn()
	if err != nil {
		t.Fatal(err)
	}
	var setErr error
	if err := raw.Control(func(fd uintptr) {
		const recvOrigDstAddr = 20
		setErr = syscall.SetsockoptInt(int(fd), syscall.IPPROTO_IP, recvOrigDstAddr, 1)
	}); err != nil || setErr != nil {
		t.Fatalf("enable original destination: %v, %v", err, setErr)
	}
	at := dst.LocalAddr().(*net.UDPAddr).AddrPort()
	if _, err := src.WriteToUDPAddrPort([]byte("x"), at); err != nil {
		t.Fatal(err)
	}
	dst.SetReadDeadline(time.Now().Add(2 * time.Second))
	oob := make([]byte, 128)
	_, size, flags, _, err := dst.ReadMsgUDPAddrPort(make([]byte, 2), oob)
	if err != nil {
		t.Fatal(err)
	}
	oob = oob[:size]
	if got := originalDestination(oob, flags); got != at {
		t.Fatalf("destination %v, want %v", got, at)
	}
	for n := range size {
		if got := originalDestination(oob[:n], 0); got.IsValid() {
			t.Fatalf("accepted %d-byte fragment as %v", n, got)
		}
	}
	wrongFamily := bytes.Clone(oob)
	clear(wrongFamily[len(wrongFamily)-16:][:2])
	for _, bad := range [][]byte{wrongFamily, bytes.Repeat(oob, 2), append(bytes.Clone(oob), 0)} {
		if got := originalDestination(bad, 0); got.IsValid() {
			t.Fatalf("accepted malformed destination as %v", got)
		}
	}
	for _, flag := range []int{syscall.MSG_TRUNC, syscall.MSG_CTRUNC} {
		if got := originalDestination(oob, flag); got.IsValid() {
			t.Fatalf("accepted truncated message as %v", got)
		}
	}
}

func TestSmartDNSUDPBindRollback(t *testing.T) {
	held := listenUDP(t)
	at := held.LocalAddr().(*net.UDPAddr).AddrPort()
	a := domain.Allocation{Ingress: domain.Ingress{Kind: domain.IngressSmartDNS, Interfaces: "br20"}, TPROXYPort: at.Port()}
	opts := SmartDNSOptions{Mark: 0x173, Dial: func(context.Context, string, domain.RuleID, string) (net.Conn, error) { return nil, net.ErrClosed }}
	if l, err := new(FlowEvents).openSmartDNS("lan", a, testBridge(a.Ingress.Interfaces), opts, newLoopback().host()); !errors.Is(err, syscall.EADDRINUSE) {
		if l != nil {
			l.Close()
		}
		t.Fatalf("expected UDP port conflict, got %v", err)
	}
	ln, err := net.Listen("tcp4", at.String())
	if err != nil {
		t.Fatalf("TCP listener leaked after failed UDP bind: %v", err)
	}
	ln.Close()

	held.Close()
	h := newLoopback().host()
	h.reply = func(string, int, uint32) (replySender, error) { return nil, syscall.EPERM }
	if l, err := new(FlowEvents).openSmartDNS("lan", a, testBridge(a.Ingress.Interfaces), opts, h); !errors.Is(err, syscall.EPERM) {
		if l != nil {
			l.Close()
		}
		t.Fatalf("expected sender failure, got %v", err)
	}
	ln, err = net.Listen("tcp4", at.String())
	if err != nil {
		t.Fatalf("TCP listener leaked after sender failure: %v", err)
	}
	ln.Close()
	udp, err := net.ListenUDP("udp4", net.UDPAddrFromAddrPort(at))
	if err != nil {
		t.Fatalf("UDP listener leaked after sender failure: %v", err)
	}
	udp.Close()
}

func TestSmartDNSUDPLateDial(t *testing.T) {
	var pins atomic.Int32
	started, resume := make(chan struct{}), make(chan struct{})
	up, remote := net.Pipe()
	defer remote.Close()
	defer up.Close()
	events := new(FlowEvents)
	events.SetSink("", func(e FlowEvent) { t.Errorf("late dial became visible: %+v", e) })
	opts := SmartDNSOptions{Pin: udpPin(&pins), Dial: func(context.Context, string, domain.RuleID, string) (net.Conn, error) {
		close(started)
		<-resume
		return up, nil
	}}
	l := udpBridge(t, events, opts, nil)
	peer := netip.AddrPortFrom(localhost, 5000)
	udpPolicy(t, l, smartPolicy(t, smartdns.ActionProxy))
	l.sendUDP(peer, voice, []byte("pending"))
	waitClosed(t, started)
	closed := l.CloseSessions()
	close(resume)
	if closed != 1 || pins.Load() != 0 || l.udpQueued.Load() != 0 {
		t.Fatalf("pending sessions closed %d, pins %d queued %d", closed, pins.Load(), l.udpQueued.Load())
	}
	expectEOF(t, remote)
	l.Close()
	// A slab that cannot fit must leave no socket, budget or pin behind.
	small := udpBridge(t, events, opts, func(h *host) { h.lim.udpQueued = 1 })
	udpPolicy(t, small, smartPolicy(t, smartdns.ActionProxy))
	small.sendUDP(peer, voice, []byte("full"))
	if small.CloseSessions() != 0 || pins.Load() != 0 || len(small.opts.GlobalUDPLimit) != 0 || small.udpQueued.Load() != 0 {
		t.Fatal("first packet rejected but session retained")
	}
}

func TestSmartDNSUDPGlobalCapRecyclesOwnAnsweredAndQueueFullPreservesFlow(t *testing.T) {
	budget := make(chan struct{}, 2)
	dial := func(context.Context, string, domain.RuleID, string) (net.Conn, error) {
		c, s := net.Pipe()
		go func() {
			defer s.Close()
			var buf [64]byte
			for {
				n, err := s.Read(buf[:])
				if err != nil {
					return
				}
				_, _ = s.Write(buf[:n])
			}
		}()
		return c, nil
	}
	l := udpBridge(t, new(FlowEvents), SmartDNSOptions{Dial: dial, GlobalUDPLimit: budget}, func(h *host) {
		h.lim.udpQueued = 2048 // Room for exactly one small slab.
	})
	udpPolicy(t, l, SmartDNSPolicy{
		Allow:      "127.0.0.0/8",
		ProxyReady: true,
		MatchIP:    func(netip.Addr, string) (domain.RuleID, bool, bool) { return "r1", false, true },
	})
	c1 := netip.AddrPortFrom(netip.MustParseAddr("127.0.0.2"), 4001)
	c2 := netip.AddrPortFrom(netip.MustParseAddr("127.0.0.3"), 4002)
	dst := netip.MustParseAddrPort("11.0.0.10:5353")
	waitDrained := func() {
		t.Helper()
		deadline := time.Now().Add(2 * time.Second)
		for l.udpQueued.Load() != 0 {
			if time.Now().After(deadline) {
				t.Fatalf("udpQueued did not drain: %d", l.udpQueued.Load())
			}
			time.Sleep(time.Millisecond)
		}
	}
	l.sendUDP(c1, dst, []byte("one"))
	expectUDPReply(t, l, dst, c1, "one")
	waitDrained()
	l.sendUDP(c2, dst, []byte("two"))
	expectUDPReply(t, l, dst, c2, "two")
	waitDrained()
	// Global budget (2) is full while c1 holds only 1 flow (< 64); a new port
	// from c1 recycles c1's own answered flow without touching c2.
	c1Next := netip.AddrPortFrom(netip.MustParseAddr("127.0.0.2"), 4003)
	l.sendUDP(c1Next, dst, []byte("three"))
	expectUDPReply(t, l, dst, c1Next, "three")
	waitDrained()
	// Wait for the evicted flow's goroutine to untrack its closed upstream.
	deadline := time.Now().Add(2 * time.Second)
	for len(l.Flows()) != 2 {
		if time.Now().After(deadline) {
			t.Fatalf("expected 2 live flows (c1Next + c2), got %d", len(l.Flows()))
		}
		time.Sleep(time.Millisecond)
	}
	// If udpQueued is saturated before startUDP, existing flows must NOT be evicted.
	l.udpQueued.Store(2048)
	l.sendUDP(netip.AddrPortFrom(netip.MustParseAddr("127.0.0.2"), 4004), dst, []byte("drop"))
	l.udpQueued.Store(0)
	if len(l.Flows()) != 2 {
		t.Fatalf("queue saturation evicted a live flow: %d", len(l.Flows()))
	}
}

func TestSmartDNSAllowEditRetiresOnlyRemovedPeers(t *testing.T) {
	core := newCore()
	core.route("udp", "media.example.net:50005", echoUDP(t))
	var pins atomic.Int32
	l := udpBridge(t, new(FlowEvents), SmartDNSOptions{Pin: udpPin(&pins), Dial: func(ctx context.Context, network string, _ domain.RuleID, addr string) (net.Conn, error) {
		return core.dial(ctx, network, addr)
	}}, nil)
	p := smartPolicy(t, smartdns.ActionProxy)
	p.Allow = "127.0.0.0/24"
	udpPolicy(t, l, p)
	send := func(ip netip.Addr) {
		peer := netip.AddrPortFrom(ip, 4567)
		l.sendUDP(peer, voice, []byte("hi"))
		expectUDPReply(t, l, voice, peer, "echo:hi")
	}
	send(localhost)
	send(localhost.Next())
	p.Allow = localhost.String() + "/32"
	udpPolicy(t, l, p)
	send(localhost)
	if len(core.Calls()) != 2 || l.CloseClient(localhost.Next()) != 0 || l.CloseClient(localhost) != 1 {
		t.Fatal("allow edit replaced retained flow or kept removed peer")
	}
}
