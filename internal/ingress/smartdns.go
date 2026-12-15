package ingress

import (
	"context"
	"fmt"
	"io"
	"net"
	"net/netip"
	"strconv"
	"sync/atomic"
	"syscall"

	"sidegate/internal/domain"
	"sidegate/internal/smartdns"
)

// SmartDNSDial opens the winning rule's TCP stream through the slot's core socket.
type SmartDNSDial func(ctx context.Context, rule domain.RuleID, address string) (net.Conn, error)

// SmartDNSPolicy is one verified bridge revision. Match returns true only
// for a Proxy rule with a usable exit. Empty Allow means the bridge subnet.
type SmartDNSPolicy struct {
	Match      func(hostname string) (domain.RuleID, bool)
	MatchIP    func(netip.Addr) (rule domain.RuleID, blocked, allow bool)
	Allow      string
	ProxyReady bool
}

type smartDNSAdmission struct {
	SmartDNSPolicy
	networks []netip.Prefix
}

// SmartDNSOptions stays fixed across policy changes. Pin is the gateway's
// shared smartdns.Pool.Pin when DNS is enabled. All bridges must share a connection budget.
// Leaving GlobalConnLimit nil uses the process-wide default.
type SmartDNSOptions struct {
	Mark            uint32
	Pin             func(netip.Addr) (hostname string, release func(), ok bool)
	IsFakeIP        func(netip.Addr) bool
	OnBlock         func(clientIP netip.Addr, dst netip.AddrPort, network string, rule domain.RuleID)
	Dial            SmartDNSDial
	GlobalConnLimit chan struct{}
}

var smartDNSBudget = make(chan struct{}, 2048)

// SmartDNSListener keeps accepting TCP while the core is down, so clients
// get an immediate reset for destinations that cannot be served.
type SmartDNSListener struct {
	*Listener
	opts   SmartDNSOptions
	policy atomic.Pointer[smartDNSAdmission]
}

// The TPROXY routing rule owns 0x169. Zero allows accepted sockets to
// inherit that mark, which would route their replies back to the gateway.
func validFlowMark(mark uint32) bool { return mark != 0 && mark != 0x169 }

// OpenSmartDNS listens on the bridge's TPROXY port. Admissions fail closed
// until SetPolicy publishes a ready policy.
func (e *FlowEvents) OpenSmartDNS(slot domain.SlotID, a domain.Allocation, opts SmartDNSOptions) (*SmartDNSListener, error) {
	if err := a.Ingress.Validate(); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalid, err)
	}
	h := system
	h.control = func(iface string) func(string, string, syscall.RawConn) error {
		return bindTransparent(iface, opts.Mark)
	}
	return e.openSmartDNS(slot, a, opts, h)
}

func (e *FlowEvents) openSmartDNS(slot domain.SlotID, a domain.Allocation, opts SmartDNSOptions, h host) (*SmartDNSListener, error) {
	if !a.IsSmartDNS() || a.TPROXYPort == 0 && !h.anyPort || opts.Dial == nil || !validFlowMark(opts.Mark) {
		return nil, fmt.Errorf("%w: Smart DNS needs a bridge, TPROXY port, dial and distinct flow mark", ErrInvalid)
	}
	in := a.Ingress
	link, err := h.lookup(in.Interface, in.Address)
	if err != nil {
		return nil, err
	}
	tcp, err := h.listenTCP(in.Interface, netip.AddrPortFrom(in.Address, a.TPROXYPort))
	if err != nil {
		return nil, err
	}
	if opts.IsFakeIP == nil {
		opts.IsFakeIP = smartdns.ReservedPrefix.Contains
	}
	if opts.GlobalConnLimit == nil {
		opts.GlobalConnLimit = smartDNSBudget
	}
	l := &Listener{slot: slot, events: e, in: in, link: link, h: h, tcp: tcp,
		open: map[io.Closer]*session{}, sem: opts.GlobalConnLimit}
	l.ctx, l.cancel = context.WithCancel(context.Background())
	s := &SmartDNSListener{Listener: l, opts: opts}
	l.spawn(func() { l.acceptLoop(s.serve) })
	return s, nil
}

// SetPolicy replaces the matcher, client filter and readiness together.
// A malformed filter stops new admissions without dropping existing flows.
func (l *SmartDNSListener) SetPolicy(p SmartDNSPolicy) error {
	networks, err := allowedNetworks(p.Allow)
	if err != nil {
		l.policy.Store(nil)
		return err
	}
	if networks == nil {
		networks = []netip.Prefix{l.link.prefix.Masked()}
	}
	l.policy.Store(&smartDNSAdmission{p, networks})
	return nil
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
	dst := client.LocalAddr().(*net.TCPAddr).AddrPort()
	ip := dst.Addr().Unmap()
	var rule domain.RuleID
	var allow bool
	var address string
	if l.opts.IsFakeIP(ip) {
		if l.opts.Pin == nil {
			return
		}
		hostname, release, ok := l.opts.Pin(ip)
		if !ok {
			return
		}
		defer release()
		if !p.ProxyReady || p.Match == nil {
			return
		}
		rule, allow = p.Match(hostname)
		address = net.JoinHostPort(hostname, strconv.Itoa(int(dst.Port())))
	} else {
		if !ip.Is4() || p.MatchIP == nil {
			return
		}
		var blocked bool
		rule, blocked, allow = p.MatchIP(ip)
		if blocked {
			if l.opts.OnBlock != nil {
				l.opts.OnBlock(session.peer, dst, "tcp", rule)
			}
			return
		}
		address = dst.String()
	}
	if !p.ProxyReady || !allow || rule == "" {
		return
	}
	up, err := l.dialVia(session, "tcp", address, func(ctx context.Context, _, address string) (net.Conn, error) {
		return l.opts.Dial(ctx, rule, address)
	})
	if err != nil {
		return
	}
	defer l.release(up)
	client.(*net.TCPConn).SetLinger(-1)
	pipe(client, client, up, l.h.lim.tcpIdle)
}
