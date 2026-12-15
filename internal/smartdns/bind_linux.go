package smartdns

import (
	"net"
	"os"
	"syscall"
)

func listenConfig(bridge string) net.ListenConfig {
	return net.ListenConfig{Control: func(_, _ string, c syscall.RawConn) error {
		var sockErr error
		err := c.Control(func(fd uintptr) {
			sockErr = syscall.SetsockoptString(int(fd), syscall.SOL_SOCKET, syscall.SO_BINDTODEVICE, bridge)
		})
		if err != nil {
			return err
		}
		return os.NewSyscallError("setsockopt SO_BINDTODEVICE", sockErr)
	}}
}
