package netdiag

import (
	"syscall"
	"time"
)

type netfilter struct {
	fd  int
	buf [4096]byte
}

func newConntrack() conntrackSocket { return &netfilter{fd: -1} }

func (c *netfilter) close() {
	if c.fd >= 0 {
		syscall.Close(c.fd)
		c.fd = -1
	}
}

func (c *netfilter) exchange(req []byte) ([]byte, error) {
	if c.fd < 0 {
		fd, err := openNetlink(syscall.NETLINK_NETFILTER, 25*time.Millisecond)
		if err != nil {
			return nil, err
		}
		c.fd = fd
	}
	if err := syscall.Sendto(c.fd, req, 0, &syscall.SockaddrNetlink{Family: syscall.AF_NETLINK}); err != nil {
		c.close()
		return nil, err
	}
	n, err := recvKernel(c.fd, c.buf[:])
	if err != nil {
		// A late reply after a timeout must never reach the next lookup.
		c.close()
		return nil, err
	}
	return c.buf[:n], nil
}
