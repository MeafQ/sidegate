package runtime

import (
	"syscall"
	"time"
)

// getHostRule says whether hostRule is in place, from one RTM_GETRULE dump of the IPv4 rules.
func getHostRule() (bool, error) {
	dump, err := syscall.NetlinkRIB(syscall.RTM_GETRULE, syscall.AF_INET)
	if err != nil {
		return false, err
	}
	return parseHostRuleDump(dump)
}

// ruleRequest sends one request about hostRule on a socket of its own and waits for the kernel's ack,
// at most a few seconds, so nothing can hold the gate lock on it.
func ruleRequest(kind, flags uint16) error {
	fd, err := syscall.Socket(syscall.AF_NETLINK, syscall.SOCK_RAW|syscall.SOCK_CLOEXEC, syscall.NETLINK_ROUTE)
	if err != nil {
		return err
	}
	defer syscall.Close(fd)
	wait := syscall.NsecToTimeval((5 * time.Second).Nanoseconds())
	if err := syscall.SetsockoptTimeval(fd, syscall.SOL_SOCKET, syscall.SO_RCVTIMEO, &wait); err != nil {
		return err
	}
	kernel := &syscall.SockaddrNetlink{Family: syscall.AF_NETLINK}
	if err := syscall.Bind(fd, &syscall.SockaddrNetlink{Family: syscall.AF_NETLINK}); err != nil {
		return err
	}
	const seq = 1
	if err := syscall.Sendto(fd, hostRuleMessage(kind, nlmFRequest|nlmFAck|flags, seq), 0, kernel); err != nil {
		return err
	}
	buf := make([]byte, 8192)
	for {
		n, _, err := syscall.Recvfrom(fd, buf, 0)
		if err == syscall.EINTR {
			continue
		}
		if err != nil {
			return err
		}
		if done, err := parseAck(buf[:n], seq); done {
			return err
		}
	}
}
