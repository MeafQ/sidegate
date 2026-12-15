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
	return transparentSocket(iface, mark, false)
}

func transparentSocket(iface string, mark uint32, reply bool) func(string, string, syscall.RawConn) error {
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
			set := func(level, opt, value int, name string) {
				if serr == nil {
					serr = os.NewSyscallError("setsockopt "+name, syscall.SetsockoptInt(int(fd), level, opt, value))
				}
			}
			set(syscall.SOL_IP, syscall.IP_TRANSPARENT, 1, "IP_TRANSPARENT")
			set(syscall.SOL_SOCKET, syscall.SO_MARK, int(mark), "SO_MARK")
			if reply {
				set(syscall.SOL_SOCKET, syscall.SO_REUSEADDR, 1, "SO_REUSEADDR")
				set(syscall.SOL_SOCKET, syscall.SO_RCVBUF, 4096, "SO_RCVBUF")
			} else if network == "udp4" {
				set(syscall.SOL_IP, syscall.IP_RECVORIGDSTADDR, 1, "IP_RECVORIGDSTADDR")
			}
		}); err != nil {
			return err
		}
		return serr
	}
}
