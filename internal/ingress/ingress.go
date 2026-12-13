// Package ingress serves a LAN slot's listener: a mixed HTTP and SOCKS5 proxy or a
// fixed-target TCP/UDP forward, bound to one LAN bridge address. It never dials
// out itself; every upstream connection goes through the Dial it is given.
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

type limits struct {
	handshake time.Duration // Reading a request's head, from accept or from the previous request.
	dial      time.Duration
	tcpIdle   time.Duration // Neither direction moved a byte.
	udpIdle   time.Duration // A UDP flow neither sent nor received.
	closeWait time.Duration // How long Close waits for handlers to return.
	conns     int           // Concurrent TCP connections, SOCKS UDP control connections included.
	udpPeers  int           // Concurrent UDP forward peers.
	udpFlows  int           // Concurrent targets of one SOCKS UDP association.
	udpTotal  int           // Concurrent UDP flows of the listener.
	udpQueued int64         // Bytes of datagrams waiting for upstream, listener-wide.
}

var defaultLimits = limits{
	handshake: 15 * time.Second,
	dial:      15 * time.Second,
	tcpIdle:   10 * time.Minute,
	udpIdle:   2 * time.Minute,
	closeWait: 2 * time.Second,
	conns:     512,
	udpPeers:  512,
	udpFlows:  128,
	udpTotal:  1024,
	udpQueued: 8 << 20,
}

// Listener serves one slot until Close.
type Listener struct {
	in     domain.Ingress
	h      host
	dial   Dial
	user   []byte
	pass   []byte
	link   link // The interface at Open; Alive fails once it changes.
	allow  []netip.Prefix
	target string // A forward's host:port.

	ctx    context.Context
	cancel context.CancelFunc
	tcp    net.Listener
	udp    *net.UDPConn
	sem    chan struct{}
	flows  *udpTable // A UDP forward's per-peer flows.

	udpFlows  atomic.Int64 // Live UDP flows, forward peers and SOCKS targets alike.
	udpQueued atomic.Int64 // Bytes of datagrams queued for upstream.

	mu     sync.Mutex
	closed bool
	open   map[io.Closer]struct{}
	wg     sync.WaitGroup
	failed atomic.Bool
	once   sync.Once
}

// Open binds the slot's socket on its LAN bridge and starts serving. A missing
// bridge or address fails with ErrInterfaceDown; a taken port wraps the bind
// error, so errors.Is(err, syscall.EADDRINUSE) holds.
func Open(in domain.Ingress, password domain.Secret, dial Dial) (*Listener, error) {
	return open(in, password, dial, system)
}

func open(in domain.Ingress, password domain.Secret, dial Dial, h host) (*Listener, error) {
	if h.strict {
		if err := in.Validate(); err != nil {
			return nil, fmt.Errorf("%w: %v", ErrInvalid, err)
		}
	}
	l := &Listener{in: in, h: h, dial: dial, open: map[io.Closer]struct{}{}, sem: make(chan struct{}, h.lim.conns)}
	if err := l.configure(password); err != nil {
		return nil, err
	}
	ln, err := h.lookup(in.Interface, in.Address)
	if err != nil {
		return nil, err
	}
	l.link = ln
	if l.allow == nil {
		l.allow = []netip.Prefix{ln.prefix.Masked()}
	}
	l.ctx, l.cancel = context.WithCancel(context.Background())
	tcp := in.Kind == domain.IngressProxy || in.Network != "udp"
	udp := in.Kind == domain.IngressForward && in.Network != "tcp"
	port := in.Port
	if tcp {
		if l.tcp, err = h.listenTCP(in.Interface, netip.AddrPortFrom(in.Address, port)); err != nil {
			l.cancel()
			return nil, err
		}
		port = uint16(l.tcp.Addr().(*net.TCPAddr).Port)
	}
	if udp {
		if l.udp, err = h.listenUDP(in.Interface, netip.AddrPortFrom(in.Address, port)); err != nil {
			l.cancel()
			if l.tcp != nil {
				l.tcp.Close()
			}
			return nil, err
		}
		l.flows = &udpTable{l: l, ctx: l.ctx, max: h.lim.udpPeers, flows: map[string]*udpFlow{}, deliver: func(f *udpFlow, b []byte) {
			l.udp.WriteToUDPAddrPort(b, f.peer)
		}}
	}
	if l.tcp != nil {
		serve := l.serveProxy
		if in.Kind == domain.IngressForward {
			serve = l.serveForward
		}
		l.spawn(func() { l.acceptLoop(serve) })
	}
	if l.udp != nil {
		l.spawn(l.forwardUDP)
	}
	return l, nil
}

func (l *Listener) configure(password domain.Secret) error {
	in := l.in
	if l.dial == nil || in.Interface == "" || !in.Address.Is4() || (in.Port == 0 && !l.h.anyPort) {
		return fmt.Errorf("%w: needs a dial, an interface, an IPv4 address and a port", ErrInvalid)
	}
	if in.Allow != "" {
		for cidr := range strings.SplitSeq(in.Allow, ",") {
			p, err := netip.ParsePrefix(cidr)
			if err != nil || !p.Addr().Is4() || p.Masked().String() != cidr {
				return fmt.Errorf("%w: allowed network %q", ErrInvalid, cidr)
			}
			l.allow = append(l.allow, p)
		}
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
		l.mu.Lock()
		l.closed = true
		open := l.open
		l.open = nil
		l.mu.Unlock()
		l.cancel()
		if l.tcp != nil {
			l.tcp.Close()
		}
		if l.udp != nil {
			l.udp.Close()
		}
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

// Alive reports whether the listener is serving and its bridge still holds the
// address with the network it had at Open.
func (l *Listener) Alive() bool {
	l.mu.Lock()
	closed := l.closed
	l.mu.Unlock()
	if closed || l.failed.Load() {
		return false
	}
	ln, err := l.h.lookup(l.in.Interface, l.in.Address)
	return err == nil && ln == l.link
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

// track registers c for Close. It is false, and c is closed, once the listener is.
func (l *Listener) track(c io.Closer) bool {
	l.mu.Lock()
	if l.closed {
		l.mu.Unlock()
		c.Close()
		return false
	}
	l.open[c] = struct{}{}
	l.mu.Unlock()
	return true
}

func (l *Listener) release(c io.Closer) {
	l.mu.Lock()
	delete(l.open, c)
	l.mu.Unlock()
	c.Close()
}

func (l *Listener) permit(a net.Addr) bool {
	var ip netip.Addr
	switch a := a.(type) {
	case *net.TCPAddr:
		ip = a.AddrPort().Addr()
	case *net.UDPAddr:
		ip = a.AddrPort().Addr()
	default:
		return false
	}
	return l.permitIP(ip)
}

func (l *Listener) permitIP(ip netip.Addr) bool {
	ip = ip.Unmap()
	if !ip.Is4() {
		return false
	}
	for _, p := range l.allow {
		if p.Contains(ip) {
			return true
		}
	}
	return false
}

func (l *Listener) acceptLoop(serve func(net.Conn)) {
	for {
		c, err := l.tcp.Accept()
		if err != nil {
			if l.ctx.Err() != nil {
				return
			}
			if transient(err) {
				select {
				case <-l.ctx.Done():
					return
				case <-time.After(50 * time.Millisecond):
				}
				continue
			}
			l.failed.Store(true)
			return
		}
		// The source is checked before a byte of any protocol is read.
		if !l.permit(c.RemoteAddr()) {
			c.Close()
			continue
		}
		select {
		case l.sem <- struct{}{}:
		default:
			c.Close()
			continue
		}
		if !l.track(c) {
			<-l.sem
			continue
		}
		if !l.spawn(func() {
			defer func() { <-l.sem }()
			defer l.release(c)
			serve(c)
		}) {
			l.release(c)
			<-l.sem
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
func (l *Listener) dialTCP(address string) (net.Conn, error) {
	return l.dialTracked(l.ctx, "tcp", address)
}

// dialTracked dials through the core within ctx and tracks the result, metered
// as a Flow. Callers release it.
func (l *Listener) dialTracked(ctx context.Context, network, address string) (net.Conn, error) {
	ctx, cancel := context.WithTimeout(ctx, l.h.lim.dial)
	defer cancel()
	c, err := l.dial(ctx, network, address)
	if err != nil {
		return nil, err
	}
	if c == nil {
		return nil, errors.New("ingress: dial returned no connection")
	}
	m := &meter{Conn: c, network: network, destination: address}
	if !l.track(m) {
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
