package ingress

import (
	"os"
	"syscall"
)

func setDevice(fd int, iface string) error {
	return os.NewSyscallError("setsockopt SO_BINDTODEVICE", syscall.SetsockoptString(fd, syscall.SOL_SOCKET, syscall.SO_BINDTODEVICE, iface))
}

// bindDevice pins a socket to iface, so it neither accepts nor sends through another interface.
func bindDevice(iface string) func(string, string, syscall.RawConn) error {
	return func(network, _ string, c syscall.RawConn) error {
		var serr error
		if err := c.Control(func(fd uintptr) {
			serr = setDevice(int(fd), iface)
			if serr == nil && network == "udp4" {
				serr = os.NewSyscallError("setsockopt IP_PKTINFO", syscall.SetsockoptInt(int(fd), syscall.IPPROTO_IP, syscall.IP_PKTINFO, 1))
			}
		}); err != nil {
			return err
		}
		return serr
	}
}

// The listener's nonzero mark wins over an incoming TPROXY mark when
// tcp_fwmark_accept is enabled. Replies must never follow that mark to lo.
func setTransparent(fd int, iface string, mark uint32) error {
	if !validFlowMark(mark) {
		return ErrInvalid
	}
	if err := setDevice(fd, iface); err != nil {
		return err
	}
	if err := syscall.SetsockoptInt(fd, syscall.SOL_IP, syscall.IP_TRANSPARENT, 1); err != nil {
		return os.NewSyscallError("setsockopt IP_TRANSPARENT", err)
	}
	return os.NewSyscallError("setsockopt SO_MARK", syscall.SetsockoptInt(fd, syscall.SOL_SOCKET, syscall.SO_MARK, int(mark)))
}

func bindTransparent(iface string, mark uint32) func(string, string, syscall.RawConn) error {
	return func(network, _ string, c syscall.RawConn) error {
		var serr error
		if err := c.Control(func(fd uintptr) {
			serr = setTransparent(int(fd), iface, mark)
			if serr == nil && network == "udp4" {
				serr = os.NewSyscallError("setsockopt IP_RECVORIGDSTADDR", syscall.SetsockoptInt(int(fd), syscall.SOL_IP, syscall.IP_RECVORIGDSTADDR, 1))
			}
		}); err != nil {
			return err
		}
		return serr
	}
}
