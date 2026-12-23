package ingress

import (
	"context"
	"fmt"
	"net"
	"net/netip"
	"syscall"

	"sidegate/internal/domain"
)

// host is how a listener finds and binds its interface. Production is system;
// tests bind loopback through their own host.
type host struct {
	lookup  func(iface string) (link, error)
	address netip.Addr
	control func(iface string) func(network, address string, c syscall.RawConn) error
	reply   func(iface string, index int, mark uint32) (replySender, error)
	strict  bool // Validate the ingress as the domain does.
	anyPort bool // Port 0 picks a free port.
	lim     limits

	// original is where an accepted client was going, its local address when nil.
	original func(net.Conn) netip.AddrPort
}

func (h host) originalDst(c net.Conn) netip.AddrPort {
	if h.original != nil {
		return h.original(c)
	}
	return c.LocalAddr().(*net.TCPAddr).AddrPort()
}

// link is the interface a listener bound: a recreated bridge gets a new index,
// and a socket bound to the old one hears nothing.
type link struct {
	index int
}

type replySender interface {
	Send(src, dst netip.AddrPort, payload []byte) error
	Close() error
}

var system = host{address: netip.IPv4Unspecified(), lookup: lookupBridge, control: bindDevice, reply: openReplySender, strict: true, lim: defaultLimits}

// lookupBridge checks the live link independently of the plan's address snapshot.
func lookupBridge(iface string) (link, error) {
	if !domain.LANBridge(iface) {
		return link{}, fmt.Errorf("%w: %q is not a LAN bridge", ErrInvalid, iface)
	}
	ifi, err := net.InterfaceByName(iface)
	if err != nil {
		return link{}, fmt.Errorf("%w: %s: %v", ErrInterfaceDown, iface, err)
	}
	if ifi.Flags&net.FlagUp == 0 {
		return link{}, fmt.Errorf("%w: %s is down", ErrInterfaceDown, iface)
	}
	addrs, err := ifi.Addrs()
	if err != nil {
		return link{}, fmt.Errorf("%w: %s: %v", ErrInterfaceDown, iface, err)
	}
	for _, a := range addrs {
		if n, ok := a.(*net.IPNet); ok && n.IP.To4() != nil {
			return link{index: ifi.Index}, nil
		}
	}
	return link{}, fmt.Errorf("%w: %s has no IPv4 address", ErrInterfaceDown, iface)
}

func (h host) config(iface string) net.ListenConfig {
	var lc net.ListenConfig
	if h.control != nil {
		lc.Control = h.control(iface)
	}
	return lc
}

func (h host) listenTCP(iface string, at netip.AddrPort) (net.Listener, error) {
	lc := h.config(iface)
	ln, err := lc.Listen(context.Background(), "tcp4", at.String())
	if err != nil {
		return nil, fmt.Errorf("ingress: listen tcp %s on %s: %w", at, iface, err)
	}
	return ln, nil
}

func (h host) listenUDP(iface string, at netip.AddrPort) (*net.UDPConn, error) {
	lc := h.config(iface)
	pc, err := lc.ListenPacket(context.Background(), "udp4", at.String())
	if err != nil {
		return nil, fmt.Errorf("ingress: listen udp %s on %s: %w", at, iface, err)
	}
	return pc.(*net.UDPConn), nil
}
