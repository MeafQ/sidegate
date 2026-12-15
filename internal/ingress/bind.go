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
	lookup  func(iface string, addr netip.Addr) (link, error)
	control func(iface string) func(network, address string, c syscall.RawConn) error
	reply   func(iface string, index int, mark uint32) (replySender, error)
	strict  bool // Validate the ingress as the domain does.
	anyPort bool // Port 0 picks a free port.
	lim     limits
}

// link is the interface a listener bound: a recreated bridge gets a new index,
// and a socket bound to the old one hears nothing.
type link struct {
	index  int
	prefix netip.Prefix // addr with the interface's network length.
}

type replySender interface {
	Send(src, dst netip.AddrPort, payload []byte) error
	Close() error
}

var system = host{lookup: lookupBridge, control: bindDevice, reply: openReplySender, strict: true, lim: defaultLimits}

// lookupBridge finds the up LAN bridge iface holding addr.
func lookupBridge(iface string, addr netip.Addr) (link, error) {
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
		n, ok := a.(*net.IPNet)
		if !ok {
			continue
		}
		ip, ok := netip.AddrFromSlice(n.IP)
		if !ok || ip.Unmap() != addr {
			continue
		}
		if ones, bits := n.Mask.Size(); bits == 32 || bits == 128 && ones >= 96 {
			if bits == 128 {
				ones -= 96
			}
			return link{index: ifi.Index, prefix: netip.PrefixFrom(addr, ones)}, nil
		}
	}
	return link{}, fmt.Errorf("%w: %s doesn't hold %s", ErrInterfaceDown, iface, addr)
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
