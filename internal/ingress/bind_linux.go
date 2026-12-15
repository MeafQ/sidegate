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

// The listener's nonzero mark wins over an incoming TPROXY mark when
// tcp_fwmark_accept is enabled. Replies must never follow that mark to lo.
func bindTransparent(iface string, mark uint32) func(string, string, syscall.RawConn) error {
	bind := bindDevice(iface)
	return func(network, address string, c syscall.RawConn) error {
		if !validFlowMark(mark) {
			return ErrInvalid
		}
		if err := bind(network, address, c); err != nil {
			return err
		}
		var serr error
		if err := c.Control(func(fd uintptr) {
			if err := syscall.SetsockoptInt(int(fd), syscall.SOL_IP, syscall.IP_TRANSPARENT, 1); err != nil {
				serr = os.NewSyscallError("setsockopt IP_TRANSPARENT", err)
				return
			}
			if err := syscall.SetsockoptInt(int(fd), syscall.SOL_SOCKET, syscall.SO_MARK, int(mark)); err != nil {
				serr = os.NewSyscallError("setsockopt SO_MARK", err)
			}
		}); err != nil {
			return err
		}
		return serr
	}
}
