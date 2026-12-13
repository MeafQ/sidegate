//go:build !linux

package ingress

import (
	"errors"
	"syscall"
)

// bindDevice has no equivalent off Linux, so production listeners don't bind there.
func bindDevice(string) func(string, string, syscall.RawConn) error {
	return func(string, string, syscall.RawConn) error { return errors.ErrUnsupported }
}
