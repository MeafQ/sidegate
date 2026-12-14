//go:build !linux

package netdiag

import "context"

func openDiag() (diagSocket, error)                             { return nil, ErrUnsupported }
func coreSockets(context.Context, int) (map[uint32]bool, error) { return nil, ErrUnsupported }
