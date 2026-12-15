//go:build !linux

package ingress

import (
	"errors"
	"net/netip"
)

func openReplySender(string, int, uint32) (replySender, error) {
	return nil, errors.ErrUnsupported
}

func originalDestination([]byte, int) netip.AddrPort { return netip.AddrPort{} }
