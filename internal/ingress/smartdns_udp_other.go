//go:build !linux

package ingress

import (
	"errors"
	"net"
	"net/netip"
)

func listenTransparentReply(string, uint32, netip.AddrPort) (*net.UDPConn, error) {
	return nil, errors.ErrUnsupported
}

func originalDestination([]byte, int) netip.AddrPort { return netip.AddrPort{} }
