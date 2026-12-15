package ingress

import (
	"context"
	"encoding/binary"
	"net"
	"net/netip"

	"golang.org/x/sys/unix"
)

// Never connect these sockets. Linux 5.4 skips unconnected UDP sockets in
// TPROXY's established lookup, so later packets still reach the listener.
func listenTransparentReply(iface string, mark uint32, at netip.AddrPort) (*net.UDPConn, error) {
	lc := net.ListenConfig{Control: transparentSocket(iface, mark, true)}
	c, err := lc.ListenPacket(context.Background(), "udp4", at.String())
	if err != nil {
		return nil, err
	}
	return c.(*net.UDPConn), nil
}

func originalDestination(oob []byte, flags int) netip.AddrPort {
	var dst netip.AddrPort
	if flags&(unix.MSG_TRUNC|unix.MSG_CTRUNC) != 0 {
		return dst
	}
	for len(oob) > 0 {
		if len(oob) < unix.CmsgLen(0) {
			return netip.AddrPort{}
		}
		h, data, rest, err := unix.ParseOneSocketControlMessage(oob)
		if err != nil {
			return netip.AddrPort{}
		}
		oob = rest
		if h.Level != unix.SOL_IP || h.Type != unix.IP_ORIGDSTADDR {
			continue
		}
		if dst.IsValid() || len(data) != unix.SizeofSockaddrInet4 || binary.NativeEndian.Uint16(data) != unix.AF_INET {
			return netip.AddrPort{}
		}
		dst = netip.AddrPortFrom(netip.AddrFrom4([4]byte(data[4:8])), binary.BigEndian.Uint16(data[2:4]))
	}
	return dst
}
