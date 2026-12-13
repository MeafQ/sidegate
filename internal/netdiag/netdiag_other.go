//go:build !linux

package netdiag

import (
	"context"
	"errors"
)

// inet_diag exists only on the gateway. Elsewhere passive socket signals are absent,
// and absence is never a zero.
func DumpTCP([]uint8) ([]TCPSocket, error) { return nil, errors.New("inet_diag needs linux") }

func DumpLiveTCP(context.Context, []uint8) ([]TCPSocket, error) {
	return nil, errors.New("inet_diag needs linux")
}

func CoreSockets(int) (map[uint32]bool, error) { return nil, errors.New("inet_diag needs linux") }

func CloseFlows(int, uint32) (int, error) { return 0, errors.New("inet_diag needs linux") }
