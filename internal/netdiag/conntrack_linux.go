package netdiag

import (
	"context"
	"syscall"
	"time"
)

type netfilter struct {
	fd      int
	timeout time.Duration
	buf     [4096]byte
}

func newConntrack() conntrackSocket { return &netfilter{fd: -1, timeout: 25 * time.Millisecond} }

func (c *netfilter) close() {
	if c.fd >= 0 {
		syscall.Close(c.fd)
		c.fd = -1
	}
}

func (c *netfilter) send(req []byte) error {
	if c.fd < 0 {
		fd, err := openNetlink(syscall.NETLINK_NETFILTER, c.timeout)
		if err != nil {
			return err
		}
		c.fd = fd
	}
	return syscall.Sendto(c.fd, req, 0, &syscall.SockaddrNetlink{Family: syscall.AF_NETLINK})
}

func (c *netfilter) recv(buf []byte) (int, error) {
	return recvKernel(c.fd, buf)
}

func (c *netfilter) exchange(req []byte) ([]byte, error) {
	if err := c.send(req); err != nil {
		c.close()
		return nil, err
	}
	n, err := c.recv(c.buf[:])
	if err != nil {
		// A late reply after a timeout must never reach the next lookup.
		c.close()
		return nil, err
	}
	return c.buf[:n], nil
}

// DumpConntrack reads one complete AFInet or AFInet6 conntrack table.
func DumpConntrack(family uint8) ([]ConntrackEntry, error) {
	ctx, cancel := context.WithTimeout(context.Background(), dumpBound)
	defer cancel()
	c := conntrackTable{conntrackIO: &netfilter{fd: -1, timeout: dumpSlice}}
	defer c.close()
	dump, err := c.dump(ctx, family, nil)
	return dump.entries, err
}

// DeleteConntrack deletes only matched original tuples with their observed
// IDs. It verifies once and counts only acknowledged deletions.
func DeleteConntrack(family uint8, match ConntrackMatcher) (int, error) {
	ctx, cancel := context.WithTimeout(context.Background(), dumpBound)
	defer cancel()
	c := conntrackTable{conntrackIO: &netfilter{fd: -1, timeout: dumpSlice}}
	defer c.close()
	return c.delete(ctx, family, match)
}
