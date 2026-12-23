package ingress

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"slices"
	"strconv"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"sidegate/internal/domain"
	"sidegate/internal/smartdns"
)

// SmartDNSDial opens the winning rule's TCP or UDP stream through the slot's core socket.
type SmartDNSDial func(ctx context.Context, network string, rule domain.RuleID, address string) (net.Conn, error)

// SmartDNSPolicy is one verified bridge revision. Match and MatchIP return true only
// for a usable relay route, including the default (""). Empty Allow means the bridge's subnets, and Whole adds
// them to it.
type SmartDNSPolicy struct {
	OnBlock     func(smartdns.BlockEvent) // The listener doesn't fill the slot, route, bridge and time.
	Match       func(hostname string) (rule domain.RuleID, ok bool)
	MatchIP     func(ip netip.Addr, hostname string) (rule domain.RuleID, blocked, ok bool) // hostname is "" when unknown.
	NameDecides func(ip netip.Addr) bool                                                    // Whether a hostname could change what MatchIP answers.
	Allow       string
	Whole       bool
	Prefixes    []netip.Prefix
	ProxyReady  bool
}

type smartDNSAdmission struct {
	SmartDNSPolicy
	networks []netip.Prefix
}

// SmartDNSOptions stays fixed across policy changes. Pin is the gateway's
// shared smartdns.Pool.Pin when DNS is enabled. All bridges must share a connection budget.
// Nil limits use the process-wide TCP and UDP budgets.
type SmartDNSOptions struct {
	Mark            uint32
	Pin             func(netip.Addr) (hostname string, release func(), ok bool)
	IsFakeIP        func(netip.Addr) bool
	Dial            SmartDNSDial
	GlobalConnLimit chan struct{}
	GlobalUDPLimit  chan struct{}
}

const (
	maxTCPPerClient = 256
	maxUDPPerClient = 64
)

var smartDNSBudget = make(chan struct{}, 2048)
var smartUDPBudget = make(chan struct{}, 1024)

// SmartDNSListener keeps accepting TCP while the core is down, so clients
// get an immediate reset for destinations that cannot be served.
type SmartDNSListener struct {
	*Listener
	*bridgeBind
	opts     SmartDNSOptions
	policy   atomic.Pointer[smartDNSAdmission]
	sessions map[smartUDPKey]*smartUDPFlow // Guarded by the listener lock.
	udpSeq   atomic.Uint64                 // Monotonic activity counter for answered UDP LRU eviction.
	reply    replySender
	blocks   udpBlocks // Only the UDP receive loop reports UDP blocks.
}

// The TPROXY routing rules own 0x169 and 0x1fc. Zero allows accepted sockets
// to inherit that mark, which would route their replies back to the gateway.
func validFlowMark(mark uint32) bool { return mark != 0 && mark != 0x169 && mark != 0x1fc }

// OpenSmartDNS listens on the bridge's TPROXY port. Admissions fail closed
// until SetPolicy publishes a ready policy.
func (e *FlowEvents) OpenSmartDNS(slot domain.SlotID, a domain.Allocation, bridge BridgeConfig, opts SmartDNSOptions) (*SmartDNSListener, error) {
	if err := a.Ingress.Validate(); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalid, err)
	}
	h := system
	h.control = func(iface string) func(string, string, syscall.RawConn) error {
		return bindTransparent(iface, opts.Mark)
	}
	return e.openSmartDNS(slot, a, bridge, opts, h)
}

func (e *FlowEvents) openSmartDNS(slot domain.SlotID, a domain.Allocation, bridge BridgeConfig, opts SmartDNSOptions, h host) (*SmartDNSListener, error) {
	if !a.IsSmartDNS() || !a.Ingress.HasBridge(bridge.Name) || h.strict && !bridge.valid() || a.TPROXYPort == 0 && !h.anyPort || opts.Dial == nil || !validFlowMark(opts.Mark) {
		return nil, fmt.Errorf("%w: Smart DNS needs a bridge, TPROXY port, dial and distinct flow mark", ErrInvalid)
	}
	in := a.Ingress
	if len(bridge.Addresses) == 0 {
		return nil, ErrInterfaceDown
	}
	link, err := h.lookup(bridge.Name)
	if err != nil {
		return nil, err
	}
	tcp, err := h.listenTCP(bridge.Name, netip.AddrPortFrom(h.address, a.TPROXYPort))
	if err != nil {
		return nil, err
	}
	at := tcp.Addr().(*net.TCPAddr).AddrPort()
	udp, err := h.listenUDP(bridge.Name, at)
	if err != nil {
		tcp.Close()
		return nil, err
	}
	var reply replySender
	if h.reply != nil { // TCP-only test hosts have no transparent UDP path.
		reply, err = h.reply(bridge.Name, link.index, opts.Mark)
		if err != nil {
			udp.Close()
			tcp.Close()
			return nil, fmt.Errorf("ingress: UDP replies on %s: %w", bridge.Name, err)
		}
	}
	if opts.IsFakeIP == nil {
		opts.IsFakeIP = smartdns.ReservedPrefix.Contains
	}
	if opts.GlobalConnLimit == nil {
		opts.GlobalConnLimit = smartDNSBudget
	}
	if opts.GlobalUDPLimit == nil {
		opts.GlobalUDPLimit = smartUDPBudget
	}
	if h.lim.smartPeek == 0 {
		h.lim.smartPeek = defaultLimits.smartPeek
	}
	if h.lim.smartUnanswered == 0 {
		h.lim.smartUnanswered = defaultLimits.smartUnanswered
	}
	if h.lim.smartActive == 0 {
		h.lim.smartActive = defaultLimits.smartActive
	}
	b := &bridgeBind{name: bridge.Name, addresses: slices.Clone(bridge.Addresses), link: link, tcp: tcp, udp: udp}
	b.ctx, b.cancel = context.WithCancel(context.Background())
	l := &Listener{slot: slot, events: e, in: in, h: h, bridges: map[string]*bridgeBind{bridge.Name: b},
		open: map[io.Closer]*session{}, waiting: map[*session]wait{}, sem: opts.GlobalConnLimit}
	s := &SmartDNSListener{Listener: l, bridgeBind: b, opts: opts, sessions: make(map[smartUDPKey]*smartUDPFlow), reply: reply}
	if reply != nil {
		l.spawn(s.receiveUDP)
	}
	l.spawn(func() { l.acceptLoop(b, s.serve) })
	return s, nil
}

func (l *SmartDNSListener) Err() error { return l.bridgeBind.err() }

// SetPolicy replaces the matcher, client filter and readiness together.
// A malformed filter stops new admissions without dropping existing flows.
func (l *SmartDNSListener) SetPolicy(p SmartDNSPolicy) error {
	networks, err := (domain.Ingress{Allow: p.Allow}).AllowPrefixes()
	if err != nil {
		l.policy.Store(nil)
		return fmt.Errorf("%w: %v", ErrInvalid, err)
	}
	if networks == nil || p.Whole {
		networks = append(networks, p.Prefixes...)
	}
	old := l.policy.Swap(&smartDNSAdmission{p, networks})
	if old != nil && !slices.Equal(old.networks, networks) {
		l.closeSessions(func(s *session) bool { return !permits(networks, s.peer) })
	}
	return nil
}

// CloseTo ends the sessions moved picks by the address their client was going to and the
// hostname it asked for there, "" when unknown. They count as CloseSessions counts them.
func (l *SmartDNSListener) CloseTo(moved func(ip netip.Addr, hostname string) bool) int {
	return l.closeSessions(func(s *session) bool {
		if f, ok := s.control.(*smartUDPFlow); ok {
			return moved(f.key.dst.Addr(), "")
		}
		return moved(l.h.originalDst(s.control.(net.Conn)).Addr().Unmap(), s.name)
	})
}

// Only TLS and plain HTTP name a host first, so no other port is worth holding up.
func (l *SmartDNSListener) peeks(p *smartDNSAdmission, dst netip.AddrPort) bool {
	return (dst.Port() == 443 || dst.Port() == 80) && p.NameDecides != nil &&
		!l.opts.IsFakeIP(dst.Addr().Unmap()) && p.NameDecides(dst.Addr().Unmap())
}

func (l *SmartDNSListener) serve(client net.Conn) {
	session := l.owner(client)
	if session == nil {
		return
	}
	p := l.policy.Load()
	if p == nil || !permits(p.networks, session.peer) {
		return
	}
	key := smartClient{l.opts.GlobalConnLimit, session.peer.Unmap()}
	if !smartTCPClients.take(key, maxTCPPerClient) {
		l.dropped("TCP connections")
		return
	}
	leave := session.leave
	session.leave = sync.OnceFunc(func() {
		smartTCPClients.release(key)
		leave()
	})
	defer session.leave()
	dst := l.h.originalDst(client)
	first := &peek{client: client}
	if l.peeks(p, dst) {
		first = peekRequest(client, l.h.lim.smartPeek)
		l.mu.Lock()
		session.name = first.host
		l.mu.Unlock()
		// An edit during the wait either shows here or finds the name in CloseTo.
		if p = l.policy.Load(); p == nil || !permits(p.networks, session.peer) || session.ctx.Err() != nil {
			return
		}
	}
	target := l.targetFor(p, session.peer, dst, "tcp", first.host, first.protocol)
	defer target.release()
	if !target.ok {
		return
	}
	up, err := l.dialTarget(session, "tcp", target)
	if err != nil {
		return
	}
	defer l.release(up)
	client.(*net.TCPConn).SetLinger(-1)
	l.pipe(client, first, up)
}

// A recording can end or rotate between writes. Keep only its generation,
// so a quiet socket cannot retain a discarded recording queue.
type uploadObserver struct {
	events     *FlowEvents
	generation uint64
	open       FlowEvent
	port       uint16
	prefix     requestPrefix
}

func (o *uploadObserver) wrote(b []byte) bool {
	sink := o.events.sink.Load()
	if sink == nil || sink.generation != o.generation {
		return true
	}
	host, protocol, done := o.prefix.add(b)
	if host != "" {
		event := o.open
		event.OriginalDestination = event.Destination
		event.Destination = net.JoinHostPort(host, strconv.Itoa(int(o.port)))
		event.Protocol = protocol
		sink.send(event)
	}
	return done
}

type smartTarget struct {
	rule            domain.RuleID
	ok              bool
	address         string
	asked, protocol string // As FlowEvent's.
	unpin           func()
}

func (t smartTarget) release() {
	if t.unpin != nil {
		t.unpin()
	}
}

// The caller owns the pin even on refusal, through the last byte of a
// successful relay. Real addresses are classified without touching the pool.
func (l *SmartDNSListener) targetFor(p *smartDNSAdmission, peer netip.Addr, dst netip.AddrPort, network, host, protocol string) (t smartTarget) {
	ip := dst.Addr().Unmap()
	if l.opts.IsFakeIP(ip) {
		if l.opts.Pin == nil {
			return
		}
		hostname, release, ok := l.opts.Pin(ip)
		if !ok {
			return
		}
		t.unpin = release
		if !p.ProxyReady || p.Match == nil {
			return
		}
		t.rule, t.ok = p.Match(hostname)
		t.address = net.JoinHostPort(hostname, strconv.Itoa(int(dst.Port())))
	} else {
		if !ip.Is4() || p.MatchIP == nil {
			return
		}
		rule, blocked, permitted := p.MatchIP(ip, host)
		if host != "" {
			t.asked, t.protocol = net.JoinHostPort(host, strconv.Itoa(int(dst.Port()))), protocol
		}
		if blocked {
			if p.OnBlock != nil && (network != "udp" || l.blocks.admit(peer, dst, time.Now())) {
				ev := smartdns.BlockEvent{ClientIP: peer, Network: network, Domain: dst.String(), RuleID: rule}
				if t.asked != "" {
					ev.Domain, ev.OriginalDestination, ev.Protocol = t.asked, ev.Domain, t.protocol
				}
				p.OnBlock(ev)
			}
			return
		}
		t.rule, t.ok = rule, permitted
		t.address = dst.String()
	}
	t.ok = p.ProxyReady && t.ok
	return
}

func (l *SmartDNSListener) dialTarget(s *session, network string, t smartTarget) (*meter, error) {
	m := &meter{network: network, destination: t.address, asked: t.asked, protocol: t.protocol, rule: &t.rule}
	return l.dialVia(s, m, func(ctx context.Context, network, address string) (net.Conn, error) {
		return l.opts.Dial(ctx, network, t.rule, address)
	})
}

// MaxUDPPayload is Xray v26.10.31's XUDP payload bound. It reserves 666
// bytes of its 8192-byte buffer for framing. Larger packets can be dropped
// or split even though a VLESS length field can describe them.
const MaxUDPPayload = 8192 - 666

// udpPacket writes an RFC 768 datagram into scratch space for a bounded
// Smart DNS reply. The IPv4 pseudo-header contributes only to the checksum.
func udpPacket(buf []byte, src, dst netip.AddrPort, payload []byte) []byte {
	packet := buf[:8+len(payload)]
	binary.BigEndian.PutUint16(packet, src.Port())
	binary.BigEndian.PutUint16(packet[2:], dst.Port())
	binary.BigEndian.PutUint16(packet[4:], uint16(len(packet)))
	binary.BigEndian.PutUint16(packet[6:], 0)
	copy(packet[8:], payload)

	sum := uint32(syscall.IPPROTO_UDP + len(packet))
	for _, ip := range [2][4]byte{src.Addr().As4(), dst.Addr().As4()} {
		sum += uint32(binary.BigEndian.Uint16(ip[:])) + uint32(binary.BigEndian.Uint16(ip[2:]))
	}
	b := packet
	for len(b) >= 2 {
		sum += uint32(binary.BigEndian.Uint16(b))
		b = b[2:]
	}
	if len(b) != 0 {
		sum += uint32(b[0]) << 8
	}
	for sum > 0xffff {
		sum = sum>>16 + sum&0xffff
	}
	checksum := ^uint16(sum)
	if checksum == 0 {
		checksum = 0xffff // Zero on the wire means no checksum.
	}
	binary.BigEndian.PutUint16(packet[6:], checksum)
	return packet
}

type smartUDPKey struct {
	client, dst netip.AddrPort
}

// Keep one second of hits. At saturation suppress new keys too, so rotating
// ports or destinations cannot flood the recorder. The source port is ignored.
type udpBlocks struct {
	seen  map[smartUDPKey]time.Time
	order [256]smartUDPKey
	next  int
}

func (b *udpBlocks) admit(peer netip.Addr, dst netip.AddrPort, now time.Time) bool {
	key := smartUDPKey{netip.AddrPortFrom(peer, 0), dst}
	if b.seen == nil {
		b.seen = make(map[smartUDPKey]time.Time)
	}
	for len(b.seen) > 0 {
		old := b.order[b.next]
		if now.Sub(b.seen[old]) < time.Second {
			break
		}
		delete(b.seen, old)
		b.next = (b.next + 1) % len(b.order)
	}
	if _, ok := b.seen[key]; ok || len(b.seen) == len(b.order) {
		return false
	}
	b.order[(b.next+len(b.seen))%len(b.order)] = key
	b.seen[key] = now
	return true
}

func (l *SmartDNSListener) receiveUDP() {
	// Listener.Close closes the receive socket and joins this loop.
	defer l.reply.Close()
	var buf [MaxUDPPayload + 1]byte
	var oob [128]byte
	for {
		n, oobn, flags, client, err := l.udp.ReadMsgUDPAddrPort(buf[:], oob[:])
		if err != nil {
			if l.ctx.Err() != nil {
				return
			}
			if transient(err) || errors.Is(err, syscall.ECONNREFUSED) {
				select {
				case <-l.ctx.Done():
					return
				case <-time.After(50 * time.Millisecond):
					continue
				}
			}
			l.failed.CompareAndSwap(nil, &err)
			return
		}
		l.sendUDP(client, originalDestination(oob[:oobn], flags), buf[:n])
	}
}

type smartUDPFlow struct {
	l      *SmartDNSListener
	key    smartUDPKey
	owner  *session
	target smartTarget
	queue  chan *[]byte
	once   sync.Once

	up       net.Conn // Published to eviction by answered.
	answered atomic.Bool
	last     atomic.Uint64
}

type smartClient struct {
	budget chan struct{}
	peer   netip.Addr
}

type clientCounts struct {
	sync.Mutex
	count map[smartClient]int
}

var smartTCPClients, smartUDPClients clientCounts

func (c *clientCounts) take(key smartClient, limit int) bool {
	c.Lock()
	defer c.Unlock()
	if c.count[key] >= limit {
		return false
	}
	if c.count == nil {
		c.count = make(map[smartClient]int)
	}
	c.count[key]++
	return true
}

func (c *clientCounts) release(key smartClient) {
	c.Lock()
	defer c.Unlock()
	c.count[key]--
	if c.count[key] == 0 {
		delete(c.count, key)
	}
}

func (l *SmartDNSListener) oldestAnsweredLocked(peer netip.Addr) *smartUDPFlow {
	var oldest *smartUDPFlow
	var last uint64
	for _, f := range l.sessions {
		if f.owner.peer == peer && f.answered.Load() {
			if at := f.last.Load(); oldest == nil || at < last {
				oldest, last = f, at
			}
		}
	}
	return oldest
}

// With the listener locked, reserve a new slot or transfer one from this
// client's least recently active answered flow on the same bridge.
func (l *SmartDNSListener) takeUDP(peer netip.Addr) (*smartUDPFlow, bool) {
	client := smartClient{l.opts.GlobalUDPLimit, peer.Unmap()}
	if smartUDPClients.take(client, maxUDPPerClient) {
		select {
		case client.budget <- struct{}{}:
			return nil, true
		default:
			smartUDPClients.release(client)
		}
	}
	oldest := l.oldestAnsweredLocked(client.peer)
	return oldest, oldest != nil
}

func (l *SmartDNSListener) returnUDP(peer netip.Addr) {
	client := smartClient{l.opts.GlobalUDPLimit, peer.Unmap()}
	<-client.budget
	smartUDPClients.release(client)
}

func (l *SmartDNSListener) sendUDP(client, dst netip.AddrPort, payload []byte) {
	if !dst.Addr().Is4() || dst.Port() == 0 || dst.Port() == 443 || len(payload) > MaxUDPPayload {
		return
	}
	p := l.policy.Load()
	if p == nil || !permits(p.networks, client.Addr()) {
		return
	}
	key := smartUDPKey{client, dst}
	l.mu.Lock()
	if f := l.sessions[key]; f != nil {
		f.enqueueLocked(payload)
		l.mu.Unlock()
		return
	}
	l.mu.Unlock()

	// Matching can consult the worker's gates. Never hold the listener lock
	// across it, and reject an admission overtaken by a policy change.
	target := l.targetFor(p, client.Addr(), dst, "udp", "", "")
	if !target.ok || !l.startUDP(key, p, target, payload) {
		target.release()
	}
}

// Only the receive loop creates flows. Publish the flow as its session's
// control so CloseClient and CloseSessions also find dials still in progress.
func (l *SmartDNSListener) startUDP(key smartUDPKey, p *smartDNSAdmission, target smartTarget, payload []byte) bool {
	b := l.allocUDP(payload)
	if b == nil {
		return false
	}
	l.mu.Lock()
	peer := key.client.Addr()
	if l.closed || l.policy.Load() != p {
		l.mu.Unlock()
		l.recycleUDP(b)
		return false
	}
	evicted, ok := l.takeUDP(peer)
	if !ok {
		l.mu.Unlock()
		l.recycleUDP(b)
		l.dropped("UDP datagrams")
		return false
	}
	if evicted != nil {
		evicted.detachLocked()
	}
	f := &smartUDPFlow{l: l, key: key, target: target, queue: make(chan *[]byte, 16)}
	f.owner = l.newSession(peer, f)
	l.sessions[key], l.open[f] = f, f.owner
	f.queue <- b
	l.mu.Unlock()
	if evicted != nil {
		evicted.up.Close() // Unblock a pending write as well as the reader.
		evicted.Close()
	}
	if !l.spawn(f.run) {
		f.Close()
	}
	return true
}

var smallUDP = sync.Pool{New: func() any { b := make([]byte, 2048); return &b }}
var largeUDP = sync.Pool{New: func() any { b := make([]byte, MaxUDPPayload); return &b }}

func (l *SmartDNSListener) allocUDP(data []byte) *[]byte {
	pool, size := &smallUDP, 2048
	if len(data) > size {
		pool, size = &largeUDP, MaxUDPPayload
	}
	// Charge the slab, not the payload. A flood of tiny datagrams still
	// holds real memory while the core is waiting for an exit.
	if l.udpQueued.Add(int64(size)) > l.h.lim.udpQueued {
		l.udpQueued.Add(-int64(size))
		return nil
	}
	b := pool.Get().(*[]byte)
	*b = append((*b)[:0], data...)
	return b
}

func (l *SmartDNSListener) recycleUDP(b *[]byte) {
	l.udpQueued.Add(-int64(cap(*b)))
	if cap(*b) == MaxUDPPayload {
		largeUDP.Put(b)
	} else {
		smallUDP.Put(b)
	}
}

func (f *smartUDPFlow) enqueueLocked(data []byte) bool {
	if f.owner.ctx.Err() != nil || len(f.queue) == cap(f.queue) {
		return false
	}
	b := f.l.allocUDP(data)
	if b == nil {
		return false
	}
	f.queue <- b
	return true
}

func (f *smartUDPFlow) recycle(b *[]byte) { f.l.recycleUDP(b) }

func (f *smartUDPFlow) Close() error {
	f.once.Do(f.stop)
	return nil
}

// A client close can race the relay's own exit. Both must observe the
// release, including the pool callback that runs outside the listener lock.
func (f *smartUDPFlow) stop() {
	l := f.l
	l.mu.Lock()
	// An eviction already detached the flow and transferred its budget.
	if l.sessions[f.key] == f {
		f.detachLocked()
		l.returnUDP(f.owner.peer)
	}
	l.mu.Unlock()
	f.target.release()
}

func (f *smartUDPFlow) detachLocked() {
	delete(f.l.sessions, f.key)
	delete(f.l.open, f)
	f.owner.cancel()
	close(f.queue)
	for b := range f.queue {
		f.recycle(b)
	}
}

func (f *smartUDPFlow) run() {
	defer f.Close()
	up, err := f.l.dialTarget(f.owner, "udp", f.target)
	if err != nil {
		return
	}
	f.up = up
	lim := f.l.h.lim
	// The first deadline is absolute, even if the client keeps sending.
	// After a reply, either direction refreshes the shared I/O deadline.
	up.SetDeadline(time.Now().Add(lim.smartUnanswered))
	var mu sync.Mutex
	touch := func(reply bool) {
		if !reply && !f.answered.Load() {
			return
		}
		mu.Lock()
		defer mu.Unlock()
		if !reply && !f.answered.Load() {
			return
		}
		f.last.Store(f.l.udpSeq.Add(1))
		if reply {
			f.answered.Store(true)
		}
		up.SetDeadline(time.Now().Add(lim.smartActive))
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		buf := relayBuffers.Get().(*[8 << 10]byte)
		defer relayBuffers.Put(buf)
		for {
			n, err := up.Read(buf[:])
			if err != nil || f.owner.ctx.Err() != nil {
				return
			}
			if n <= MaxUDPPayload {
				touch(true)
				if err := f.l.reply.Send(f.key.dst, f.key.client, buf[:n]); err != nil {
					if errors.Is(err, syscall.ENOBUFS) || errors.Is(err, syscall.EAGAIN) ||
						errors.Is(err, syscall.EWOULDBLOCK) || errors.Is(err, syscall.EINTR) {
						continue
					}
					return
				}
			}
		}
	}()
	defer func() {
		up.Close()
		<-done
		f.l.untrack(up, nil)
	}()
	for {
		select {
		case <-done:
			return
		case <-f.owner.ctx.Done():
			return
		case b, ok := <-f.queue:
			if !ok {
				return
			}
			if f.owner.ctx.Err() != nil {
				f.recycle(b)
				return
			}
			touch(false)
			_, err := up.Write(*b)
			f.recycle(b)
			if err != nil {
				return
			}
		}
	}
}
