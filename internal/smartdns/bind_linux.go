package smartdns

import (
	"net"
	"os"
	"syscall"
)

func listenConfig(bridge string) net.ListenConfig {
	return net.ListenConfig{Control: func(network, _ string, c syscall.RawConn) error {
		var sockErr error
		err := c.Control(func(fd uintptr) {
			sockErr = configureSocket(int(fd), network, bridge)
		})
		if err != nil {
			return err
		}
		return sockErr
	}}
}

func configureSocket(fd int, network, bridge string) error {
	if err := syscall.SetsockoptString(fd, syscall.SOL_SOCKET, syscall.SO_BINDTODEVICE, bridge); err != nil {
		return os.NewSyscallError("setsockopt SO_BINDTODEVICE", err)
	}
	switch network {
	case "udp4":
		return os.NewSyscallError("setsockopt IP_PKTINFO", syscall.SetsockoptInt(fd, syscall.IPPROTO_IP, syscall.IP_PKTINFO, 1))
	case "udp6":
		return os.NewSyscallError("setsockopt IPV6_RECVPKTINFO", syscall.SetsockoptInt(fd, syscall.IPPROTO_IPV6, syscall.IPV6_RECVPKTINFO, 1))
	}
	return nil
}
