// Package ingress serves a mixed HTTP and SOCKS5 proxy, a fixed-target TCP/UDP
// forward, or a transparent Smart DNS TCP/UDP relay on selected LAN bridges.
// Every upstream connection goes through the dialer the listener is given.
// Nothing here logs, and credentials are held only in memory.
package ingress

import (
	"context"
	"crypto/subtle"
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"sidegate/internal/domain"
)

// Dial opens an upstream connection through the proxy core. network is "tcp" or
// "udp" and address is host:port, where host may be a DNS name. A "udp" Conn
// carries one datagram per Read and per Write. ctx bounds only the dial.
type Dial func(ctx context.Context, network, address string) (net.Conn, error)

var (
	// ErrInterfaceDown means the LAN bridge is missing, down, or no longer holds the address.
	ErrInterfaceDown = errors.New("ingress: LAN interface down or address missing")
	// ErrInvalid means the listener settings can't be served.
	ErrInvalid = errors.New("ingress: invalid listener settings")
)

// TCPIdle is how long a TCP connection may move no byte either way, long enough for a quiet SSH session
// or push channel. One whose client vanished ends sooner, on the keepalives Go turns on.
const TCPIdle = 2 * time.Hour

type limits struct {
	handshake time.Duration // Reading a request's head, from accept or from the previous request.
	dial      time.Duration
	tcpIdle   time.Duration // Neither direction moved a byte.
	tcpHalf   time.Duration // The same, once the client is done sending.
	udpIdle   time.Duration // A UDP flow neither sent nor received.
	closeWait time.Duration // How long Close waits for handlers to return.
	conns     int           // Concurrent TCP connections, SOCKS UDP control connections included.
	waiting   int           // More of them, whose clients are done sending.
	udpPeers  int           // Concurrent UDP forward peers.
	udpFlows  int           // Concurrent targets of one SOCKS UDP association.
	udpTotal  int           // Concurrent UDP flows of the listener.
	udpQueued int64         // Bytes of datagrams waiting for upstream, listener-wide.

	smartPeek       time.Duration // Waiting for a client's first request before going by its address.
	smartUnanswered time.Duration // Transparent UDP before the first reply.
	smartActive     time.Duration // Transparent UDP after the first reply.
}

var defaultLimits = limits{
	handshake: 15 * time.Second,
	dial:      15 * time.Second,
	tcpIdle:   TCPIdle,
	tcpHalf:   5 * time.Second, // A server that waits for its client's end, as an FTP upload's does, hears of it no sooner.
	udpIdle:   2 * time.Minute,
	closeWait: 2 * time.Second,
	conns:     512,
	waiting:   512,
	udpPeers:  512,
	udpFlows:  128,
	udpTotal:  1024,
	udpQueued: 8 << 20,

	smartPeek:       500 * time.Millisecond,
	smartUnanswered: 15 * time.Second,
	smartActive:     90 * time.Second,
}

// Listener serves one slot until Close.
type Listener struct {
	slot   domain.SlotID
	events *FlowEvents
	in     domain.Ingress
	h      host
	dial   Dial
	user   []byte
	pass   []byte
	allow  []netip.Prefix
	target string // A forward's host:port.

	bindMu    sync.Mutex // Serializes Sync, Status and shutdown, outside mu.
	bridges   map[string]*bridgeBind
	slotAddrs atomic.Pointer[[]netip.Addr]
	sem       chan struct{}
	flows     *udpTable // A UDP forward's per-peer flows.

	udpFlows  atomic.Int64 // Live UDP flows, forward peers and SOCKS targets alike.
	udpQueued atomic.Int64 // Bytes of datagrams queued for upstream.

	mu      sync.Mutex
	closed  bool
	open    map[io.Closer]*session
	waiting map[*session]wait
	wg      sync.WaitGroup
	once    sync.Once
}

// BridgeConfig is a bridge's live IPv4 snapshot. No addresses means unavailable.
type BridgeConfig struct {
	Name      string
	Addresses []netip.Addr
	Prefixes  []netip.Prefix
}

func (b BridgeConfig) valid() bool {
	for _, ip := range b.Addresses {
		if !ip.Is4() || !ip.IsGlobalUnicast() {
			return false
		}
	}
	for _, p := range b.Prefixes {
		if !p.IsValid() || !p.Addr().Is4() || p.Masked() != p {
			return false
		}
	}
	return true
}

type BridgeStatus struct {
	Bridge    string
	Addresses []netip.Addr
	Bound     bool
	Err       error
}

type bridgeBind struct {
	name      string
	addresses []netip.Addr
	link      link
	networks  atomic.Pointer[[]netip.Prefix]
	ctx       context.Context
	cancel    context.CancelFunc
	tcp       net.Listener
	udp       *net.UDPConn
	failed    atomic.Pointer[error]
}

func (b *bridgeBind) stop() {
	b.cancel()
	if b.tcp != nil {
		b.tcp.Close()
	}
	if b.udp != nil {
		b.udp.Close()
	}
}

func (b *bridgeBind) err() error {
	if err := b.failed.Load(); err != nil {
		return *err
	}
	return nil
}

func (b *bridgeBind) health(h host) error {
	if err := b.err(); err != nil {
		return err
	}
	if b.ctx.Err() != nil {
		return net.ErrClosed
	}
	ln, err := h.lookup(b.name)
	if err != nil {
		return err
	}
	if ln != b.link {
		return ErrInterfaceDown
	}
	return nil
}

// Open starts one slot. Each bridge reports its own bind result, including
// failures that a later Sync can recover without disturbing its siblings.
func (e *FlowEvents) Open(slot domain.SlotID, in domain.Ingress, bridges []BridgeConfig, password domain.Secret, dial Dial) (*Listener, []BridgeStatus, error) {
	return e.open(slot, in, bridges, password, dial, system)
}

func (e *FlowEvents) open(slot domain.SlotID, in domain.Ingress, bridges []BridgeConfig, password domain.Secret, dial Dial, h host) (*Listener, []BridgeStatus, error) {
	if h.strict {
		if err := in.Validate(); err != nil {
			return nil, nil, fmt.Errorf("%w: %v", ErrInvalid, err)
		}
		if (in.Password == "") != password.IsZero() {
			return nil, nil, fmt.Errorf("%w: proxy credentials", ErrInvalid)
		}
		names := in.BridgeList()
		configs := make([]BridgeConfig, len(names))
		for _, b := range bridges {
			i, ok := slices.BinarySearch(names, b.Name)
			if !ok || configs[i].Name != "" || !b.valid() {
				return nil, nil, fmt.Errorf("%w: invalid bridge %q", ErrInvalid, b.Name)
			}
			configs[i] = b
		}
		for i, name := range names {
			configs[i].Name = name
		}
		bridges = configs
	}
	l := &Listener{slot: slot, events: e, in: in, h: h, dial: dial, open: map[io.Closer]*session{}, waiting: map[*session]wait{}, sem: make(chan struct{}, h.lim.conns), bridges: map[string]*bridgeBind{}}
	if err := l.configure(password); err != nil {
		return nil, nil, err
	}
	if in.Kind == domain.IngressForward && in.Network != "tcp" {
		l.flows = &udpTable{l: l, max: h.lim.udpPeers, flows: map[udpKey]*udpFlow{}, deliver: deliverForward}
	}
	return l, l.Sync(bridges), nil
}

// Sync also retires every session owned by a removed or replaced socket.
// A prefix change alone affects admission and keeps established sessions.
func (l *Listener) Sync(bridges []BridgeConfig) []BridgeStatus {
	l.bindMu.Lock()
	defer l.bindMu.Unlock()
	if l.closed || l.in.Kind == domain.IngressSmartDNS {
		return l.status()
	}
	desired := make(map[string]BridgeConfig, len(bridges))
	for _, cfg := range bridges {
		if cfg.Name == "" || (l.h.strict && !domain.LANBridge(cfg.Name)) {
			continue
		}
		desired[cfg.Name] = cfg
	}
	for name, b := range l.bridges {
		cfg, ok := desired[name]
		if !ok || len(cfg.Addresses) == 0 || l.h.strict && !cfg.valid() || b.health(l.h) != nil {
			b.stop()
			l.closeSessions(func(s *session) bool { return s.bridge == b })
			delete(l.bridges, name)
		}
	}
	var ready []*bridgeBind
	for name, cfg := range desired {
		b, bound := l.bridges[name]
		if !bound {
			b = &bridgeBind{name: name}
			b.ctx, b.cancel = context.WithCancel(context.Background())
			l.bridges[name] = b
		}
		b.addresses = slices.Clone(cfg.Addresses)
		allow := l.allow
		if allow == nil {
			allow = slices.Clone(cfg.Prefixes)
		}
		b.networks.Store(&allow)
		if bound {
			continue
		}
		if err := l.bind(b, cfg); err != nil {
			b.failed.Store(&err)
			b.stop()
			continue
		}
		ready = append(ready, b)
	}
	l.publishSlotAddrs()
	for _, b := range ready {
		l.serveBridge(b)
	}
	return l.status()
}

// Device-bound sockets can receive traffic for any local address. Publish
// only this slot's working destinations, independently of peer admission.
// Caller holds bindMu.
func (l *Listener) publishSlotAddrs() {
	var addrs []netip.Addr
	for _, b := range l.bridges {
		if b.err() == nil {
			addrs = append(addrs, b.addresses...)
		}
	}
	slices.SortFunc(addrs, netip.Addr.Compare)
	addrs = slices.Compact(addrs)
	l.slotAddrs.Store(&addrs)
}

func (l *Listener) ownsSlotAddr(dst netip.Addr) bool {
	addrs := l.slotAddrs.Load()
	dst = dst.Unmap()
	return dst.Is4() && addrs != nil && slices.Contains(*addrs, dst)
}

func (l *Listener) socketFailed(b *bridgeBind, err error) {
	l.bindMu.Lock()
	defer l.bindMu.Unlock()
	if b.failed.CompareAndSwap(nil, &err) && l.in.Kind != domain.IngressSmartDNS {
		l.publishSlotAddrs()
	}
}

func (l *Listener) bind(b *bridgeBind, cfg BridgeConfig) error {
	if l.h.strict && !cfg.valid() {
		return ErrInvalid
	}
	if len(b.addresses) == 0 {
		return ErrInterfaceDown
	}
	var err error
	if b.link, err = l.h.lookup(b.name); err != nil {
		return err
	}
	at := netip.AddrPortFrom(l.h.address, l.in.Port)
	if l.in.Network != "udp" {
		if b.tcp, err = l.h.listenTCP(b.name, at); err != nil {
			return err
		}
		at = b.tcp.Addr().(*net.TCPAddr).AddrPort()
	}
	if l.flows != nil {
		if b.udp, err = l.h.listenUDP(b.name, at); err != nil {
			return err
		}
	}
	return nil
}

func (l *Listener) serveBridge(b *bridgeBind) {
	if b.tcp != nil {
		serve := l.serveProxy
		if l.in.Kind == domain.IngressForward {
			serve = l.serveForward
		}
		l.spawn(func() { l.acceptLoop(b, serve) })
	}
	if b.udp != nil {
		l.spawn(func() { l.forwardUDP(b) })
	}
}

// Status returns the last Sync's bind results and any subsequent socket
// failures. Alive additionally checks the live link and index.
func (l *Listener) Status() []BridgeStatus {
	l.bindMu.Lock()
	defer l.bindMu.Unlock()
	return l.status()
}

func (l *Listener) status() []BridgeStatus {
	out := make([]BridgeStatus, 0, len(l.bridges))
	for _, b := range l.bridges {
		err := b.err()
		if err == nil && l.closed {
			err = net.ErrClosed
		}
		out = append(out, BridgeStatus{Bridge: b.name, Addresses: slices.Clone(b.addresses), Bound: err == nil, Err: err})
	}
	slices.SortFunc(out, func(a, b BridgeStatus) int { return strings.Compare(a.Bridge, b.Bridge) })
	return out
}

func (l *Listener) configure(password domain.Secret) error {
	in := l.in
	if l.dial == nil || in.Interfaces == "" || (in.Port == 0 && !l.h.anyPort) {
		return fmt.Errorf("%w: needs a dial, networks and a port", ErrInvalid)
	}
	var err error
	if l.allow, err = in.AllowPrefixes(); err != nil {
		return fmt.Errorf("%w: %v", ErrInvalid, err)
	}
	switch in.Kind {
	case domain.IngressProxy:
		if in.Username == "" {
			return nil
		}
		pass := password.Reveal()
		if len(in.Username) > 255 || strings.Contains(in.Username, ":") || pass == "" || len(pass) > 255 {
			return fmt.Errorf("%w: proxy credentials", ErrInvalid)
		}
		l.user, l.pass = []byte(in.Username), []byte(pass)
	case domain.IngressForward:
		if in.Network != "tcp" && in.Network != "udp" && in.Network != "tcp,udp" {
			return fmt.Errorf("%w: forward network %q", ErrInvalid, in.Network)
		}
		if in.Target == "" || in.TargetPort == 0 || !validHost(in.Target) {
			return fmt.Errorf("%w: forward target", ErrInvalid)
		}
		l.target = net.JoinHostPort(in.Target, strconv.Itoa(int(in.TargetPort)))
	default:
		return fmt.Errorf("%w: kind %v", ErrInvalid, in.Kind)
	}
	return nil
}

// Close stops accepting, closes every session and socket, cancels pending dials,
// and waits a bounded time for handlers to return. It is idempotent.
func (l *Listener) Close() error {
	l.once.Do(func() {
		l.bindMu.Lock()
		l.mu.Lock()
		l.closed = true
		open := l.open
		l.open = nil
		l.mu.Unlock()
		for _, b := range l.bridges {
			b.stop()
		}
		l.bindMu.Unlock()
		for c := range open {
			c.Close()
		}
		done := make(chan struct{})
		go func() { l.wg.Wait(); close(done) }()
		t := time.NewTimer(l.h.lim.closeWait)
		defer t.Stop()
		select {
		case <-done:
		case <-t.C: // A Dial that ignores its context; its handler closes what it returns.
		}
	})
	return nil
}

// Alive requires every configured bridge to be healthy. Status distinguishes
// partial service from a slot with no working sockets.
func (l *Listener) Alive() bool {
	l.bindMu.Lock()
	defer l.bindMu.Unlock()
	if l.closed || len(l.bridges) == 0 {
		return false
	}
	for _, b := range l.bridges {
		if b.health(l.h) != nil {
			return false
		}
	}
	return true
}

// takeFlow reserves a place for one UDP flow under the listener-wide bound.
func (l *Listener) takeFlow() bool {
	if l.udpFlows.Add(1) > int64(l.h.lim.udpTotal) {
		l.udpFlows.Add(-1)
		return false
	}
	return true
}

// spawn runs f as a joined handler unless the listener is closed.
func (l *Listener) spawn(f func()) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed {
		return false
	}
	l.wg.Add(1)
	go func() {
		defer l.wg.Done()
		f()
	}()
	return true
}

// One accepted connection owns all its dials, including every target of a
// SOCKS UDP association. Each UDP forward peer or transparent UDP tuple owns a session.
type session struct {
	bridge  *bridgeBind
	peer    netip.Addr
	name    string // What a transparent TCP client asked for by address, guarded by the listener lock.
	control io.Closer
	ctx     context.Context
	cancel  context.CancelFunc
	leave   func() // Gives back the places a TCP client's connection takes, once.
}

func (b *bridgeBind) newSession(peer netip.Addr, control io.Closer) *session {
	ctx, cancel := context.WithCancel(b.ctx)
	return &session{bridge: b, peer: peer.Unmap(), control: control, ctx: ctx, cancel: cancel}
}

// CloseClient ends just this peer's sessions, keeping both listeners bound.
func (l *Listener) CloseClient(ip netip.Addr) int {
	if !ip.IsValid() {
		return 0
	}
	return l.closeSessions(func(s *session) bool { return s.peer == ip.Unmap() })
}

// CloseSessions ends every current session. Count each accepted TCP
// connection (including a SOCKS association) and each UDP peer or transparent tuple once.
func (l *Listener) CloseSessions() int { return l.closeSessions(func(*session) bool { return true }) }

func (l *Listener) closeSessions(matches func(*session) bool) int {
	l.mu.Lock()
	if l.closed {
		l.mu.Unlock()
		return 0
	}
	var closing []io.Closer
	n := 0
	for c, s := range l.open {
		if !matches(s) {
			continue
		}
		delete(l.open, c)
		delete(l.waiting, s)
		closing = append(closing, c)
		if c == s.control {
			s.cancel()
			n++
		}
	}
	if l.flows != nil {
		for key, f := range l.flows.flows {
			if matches(f.owner) {
				l.flows.removeLocked(key, f)
				n++
			}
		}
	}
	l.mu.Unlock()
	for _, c := range closing {
		c.Close()
	}
	return n
}

func (l *Listener) owner(c net.Conn) *session {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.open[c]
}

// A dial or UDP bind can finish after a close has detached the session.
// Check under the same lock so a late result cannot reopen it.
func (l *Listener) track(c io.Closer, s *session) bool {
	l.mu.Lock()
	if l.closed || s == nil || s.ctx.Err() != nil {
		l.mu.Unlock()
		c.Close()
		return false
	}
	l.open[c] = s
	l.unlockFlow(c, false, nil)
	return true
}

func (l *Listener) release(c io.Closer) {
	l.untrack(c, nil)
	c.Close()
}

func (l *Listener) untrack(c io.Closer, readDone <-chan struct{}) {
	l.mu.Lock()
	if s := l.open[c]; s != nil && s.control == c {
		s.cancel()
		delete(l.waiting, s)
	}
	delete(l.open, c)
	l.unlockFlow(c, true, readDone)
}

// wait is a connection whose client is done sending: since when, and what it had received by then.
type wait struct {
	since time.Time
	m     *meter
	down  uint64
}

func (w wait) quiet() bool { return w.m.down.Load() == w.down }

// finished gives back the places of a connection whose client is done sending. Most such clients have
// closed it, but its server can't be told, so it stays until the server closes it or pipe gives up on a
// quiet one. A limit of their own holds those that wait: past it the one that has waited longest ends,
// first among those that received nothing since.
func (l *Listener) finished(m *meter) {
	l.mu.Lock()
	s := l.open[m]
	if s == nil {
		l.mu.Unlock()
		return
	}
	var over *session
	if len(l.waiting) >= l.h.lim.waiting {
		var last wait
		for s, w := range l.waiting {
			if over == nil || w.quiet() && !last.quiet() || w.quiet() == last.quiet() && w.since.Before(last.since) {
				over, last = s, w
			}
		}
		delete(l.waiting, over) // Its place is s's now, so another that finishes meanwhile picks one more.
	}
	l.waiting[s] = wait{time.Now(), m, m.down.Load()}
	l.mu.Unlock()
	s.leave()
	if over != nil {
		l.closeSessions(func(s *session) bool { return s == over })
		l.dropped("half-closed TCP connections")
	}
}

// Only the handler releases a meter. Close unblocks I/O but leaves final
// accounting to that handler, even after it has taken the open map away.
func (l *Listener) unlockFlow(c io.Closer, closed bool, readDone <-chan struct{}) {
	sink := l.events.sink.Load()
	if sink != nil && (sink.scope == "" || sink.scope == l.slot) {
		if m, ok := c.(*meter); ok {
			event := FlowEvent{Flow: m.snapshot(), Slot: l.slot, Asked: m.asked, Protocol: m.protocol, Rule: m.rule, At: time.Now().UTC(), Closed: closed}
			l.mu.Unlock()
			if readDone != nil {
				// The UDP writer has finished. Its reader can still return one
				// last datagram, even with an error from the socket close.
				<-readDone
				event.Down = m.down.Load()
				event.At = time.Now().UTC()
			}
			if !closed && l.in.Kind == domain.IngressSmartDNS && m.network == "tcp" && m.asked == "" {
				if dst, err := netip.ParseAddrPort(m.destination); err == nil {
					m.observe = &uploadObserver{events: l.events, generation: sink.generation, open: event, port: dst.Port()}
				}
			}
			sink.send(event)
			return
		}
	}
	l.mu.Unlock()
}

func tcpPeer(c net.Conn) netip.Addr {
	if a, ok := c.RemoteAddr().(*net.TCPAddr); ok {
		return a.AddrPort().Addr().Unmap()
	}
	return netip.Addr{}
}

func tcpLocal(c net.Conn) netip.Addr {
	if a, ok := c.LocalAddr().(*net.TCPAddr); ok {
		return a.AddrPort().Addr().Unmap()
	}
	return netip.Addr{}
}

func (b *bridgeBind) permitIP(ip netip.Addr) bool { return permits(*b.networks.Load(), ip) }

func permits(allow []netip.Prefix, ip netip.Addr) bool {
	ip = ip.Unmap()
	if !ip.Is4() {
		return false
	}
	for _, p := range allow {
		if p.Contains(ip) {
			return true
		}
	}
	return false
}

func (l *Listener) acceptLoop(b *bridgeBind, serve func(net.Conn)) {
	for {
		c, err := b.tcp.Accept()
		if err != nil {
			if b.ctx.Err() != nil {
				return
			}
			if transient(err) {
				select {
				case <-b.ctx.Done():
					return
				case <-time.After(50 * time.Millisecond):
				}
				continue
			}
			l.socketFailed(b, err)
			return
		}
		// The source is checked before a byte of any protocol is read.
		peer := tcpPeer(c)
		if l.in.Kind == domain.IngressSmartDNS {
			// Smart DNS checks the peer against the same snapshot as the
			// hostname. Reset every refusal, including a full gateway budget.
			c.(*net.TCPConn).SetLinger(0)
		} else if !b.permitIP(peer) {
			c.Close()
			continue
		} else if !l.ownsSlotAddr(tcpLocal(c)) {
			if tcp, ok := c.(*net.TCPConn); ok {
				tcp.SetLinger(0)
			}
			c.Close()
			continue
		}
		select {
		case l.sem <- struct{}{}:
		default:
			c.Close()
			l.dropped("TCP connections")
			continue
		}
		s := b.newSession(peer, c)
		s.leave = sync.OnceFunc(func() { <-l.sem })
		if !l.track(c, s) {
			s.leave()
			continue
		}
		if !l.spawn(func() {
			defer s.leave()
			defer l.release(c)
			serve(c)
		}) {
			l.release(c)
			s.leave()
		}
	}
}

func transient(err error) bool {
	for _, e := range []error{syscall.EMFILE, syscall.ENFILE, syscall.ENOBUFS, syscall.ENOMEM, syscall.ECONNABORTED, syscall.EINTR} {
		if errors.Is(err, e) {
			return true
		}
	}
	return false
}

// dialTCP dials through the core and tracks the result. Callers release it.
func (l *Listener) dialTCP(address string, client net.Conn) (*meter, error) {
	return l.dialTracked(l.owner(client), "tcp", address)
}

// dialTracked dials through the core within the session and tracks the result, metered
// as a Flow. Callers release it.
func (l *Listener) dialTracked(s *session, network, address string) (*meter, error) {
	return l.dialVia(s, &meter{network: network, destination: address}, l.dial)
}

// dialVia is dialTracked for m, which says where it goes and why.
func (l *Listener) dialVia(s *session, m *meter, dial Dial) (*meter, error) {
	if s == nil || s.ctx.Err() != nil {
		return nil, net.ErrClosed
	}
	ctx, cancel := context.WithTimeout(s.ctx, l.h.lim.dial)
	defer cancel()
	c, err := dial(ctx, m.network, m.destination)
	if err != nil {
		return nil, err
	}
	if c == nil {
		return nil, errors.New("ingress: dial returned no connection")
	}
	m.Conn, m.clientIP = c, s.peer.String()
	if !l.track(m, s) {
		return nil, net.ErrClosed
	}
	return m, nil
}

func (l *Listener) credentials(user, pass []byte) bool {
	u := subtle.ConstantTimeCompare(user, l.user)
	p := subtle.ConstantTimeCompare(pass, l.pass)
	return u&p == 1
}

// validHost accepts an IPv4 literal or a DNS name, as a dial address host.
func validHost(h string) bool {
	if len(h) == 0 || len(h) > 255 {
		return false
	}
	if a, err := netip.ParseAddr(h); err == nil {
		return a.Is4() || a.Is6()
	}
	for i := 0; i < len(h); i++ {
		c := h[i]
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '-' || c == '.' || c == '_') {
			return false
		}
	}
	return true
}
