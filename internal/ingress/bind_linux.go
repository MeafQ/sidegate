package ingress

import (
	"os"
	"syscall"
)

// bindDevice pins a socket to iface, so it neither accepts nor sends through another interface.
func bindDevice(iface string) func(string, string, syscall.RawConn) error {
	return func(_, _ string, c syscall.RawConn) error {
		var serr error
		if err := c.Control(func(fd uintptr) {
			serr = syscall.SetsockoptString(int(fd), syscall.SOL_SOCKET, syscall.SO_BINDTODEVICE, iface)
		}); err != nil {
			return err
		}
		if serr != nil {
			return os.NewSyscallError("setsockopt SO_BINDTODEVICE", serr)
		}
		return nil
	}
}
