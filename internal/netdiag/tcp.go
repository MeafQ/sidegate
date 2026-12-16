package netdiag

import (
	"context"
	"errors"
	"fmt"
	"net/netip"
	"slices"
	"syscall"
	"time"
)

const (
	tcpEstablished = 1
	dumpBound      = 2 * time.Second
	dumpSlice      = 100 * time.Millisecond
	maxDumped      = 1 << 16
)

type diagSocket interface {
	dumpSockets(ctx context.Context, family, ext uint8, states uint32) ([]TCPSocket, error)
	destroySocket(TCPSocket) error
	close()
}

func dumpFeature(family uint8) feature {
	if family == AFInet6 {
		return tcpDump6
	}
	return tcpDump4
}

func (d *Diag) openTCP(families []uint8) (diagSocket, error) {
	// Check every requested family before starting the first dump. A partial
	// sample cannot establish a baseline or an open-flow count.
	for _, family := range families {
		if family != AFInet && family != AFInet6 {
			return nil, fmt.Errorf("inet_diag: unknown family %d", family)
		}
		if err := d.blocked(dumpFeature(family)); err != nil {
			return nil, err
		}
	}
	if err := d.blocked(socketMarks); err != nil {
		return nil, err
	}
	fd, err := d.open()
	if err != nil {
		// Both families use the same NETLINK_SOCK_DIAG socket.
		d.record(tcpDump6, err)
		return nil, d.record(tcpDump4, err)
	}
	return fd, nil
}

// DumpTCP reads established sockets for the passive stall signal.
func (d *Diag) DumpTCP(families []uint8) ([]TCPSocket, error) {
	return d.dumpTCP(context.Background(), families, 1<<tcpEstablished)
}

// DumpLiveTCP includes downloads still in progress after the client's FIN.
func (d *Diag) DumpLiveTCP(ctx context.Context, families []uint8) ([]TCPSocket, error) {
	return d.dumpTCP(ctx, families, 1<<tcpEstablished|1<<tcpCloseWait)
}

func (d *Diag) dumpTCP(ctx context.Context, families []uint8, states uint32) ([]TCPSocket, error) {
	ctx, cancel := context.WithTimeout(ctx, dumpBound)
	defer cancel()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	fd, err := d.openTCP(families)
	if err != nil {
		return nil, err
	}
	defer fd.close()
	return d.dumpFamilies(ctx, fd, families, 1<<(attrTCPInfo-1), states)
}

func (d *Diag) dumpFamilies(ctx context.Context, fd diagSocket, families []uint8, ext uint8, states uint32) ([]TCPSocket, error) {
	var out []TCPSocket
	for _, family := range families {
		sockets, err := fd.dumpSockets(ctx, family, ext, states)
		if err := d.record(dumpFeature(family), err); err != nil {
			return nil, err
		}
		if len(out)+len(sockets) > maxDumped {
			return nil, fmt.Errorf("inet_diag: more than %d sockets", maxDumped)
		}
		out = append(out, sockets...)
	}
	// All three consumers identify sockets by mark. An omitted attribute is
	// different from an explicit mark of zero, and may recover with privileges.
	if slices.ContainsFunc(out, func(s TCPSocket) bool { return s.Marked }) {
		d.record(socketMarks, nil)
	} else if len(out) != 0 {
		return nil, d.record(socketMarks, fmt.Errorf("inet_diag: no socket marks: %w", syscall.EACCES))
	}
	return out, nil
}

// probeDestroy4 asks the TCP handler for an impossible tuple. Both ports and
// the exact cookie are zero. The all-ones cookie would disable cookie checking.
// ENOENT proves that the handler exists, but only a match checks CAP_NET_ADMIN.
func probeDestroy4(fd diagSocket) error {
	loopback := netip.AddrPortFrom(netip.AddrFrom4([4]byte{127, 0, 0, 1}), 0)
	s := TCPSocket{Local: loopback, Remote: loopback, Cookie: [8]byte{}}
	copy(s.id[4:8], loopback.Addr().AsSlice())
	copy(s.id[20:24], loopback.Addr().AsSlice())
	return fd.destroySocket(s)
}

// ProbeTCPDestroy reports whether an IPv4 close can be attempted. Check
// dispatch once, independently of any real socket or activity sample.
func (d *Diag) ProbeTCPDestroy() bool {
	allowed := func() bool {
		return d.blocked(tcpDump4) == nil && d.blocked(tcpDestroy4) == nil && d.blocked(socketMarks) == nil
	}
	if !allowed() {
		return false
	}
	d.probe.Do(func() {
		if d.Capabilities().TCPDestroy4 != Unknown || !allowed() {
			return
		}
		fd, err := d.open()
		if err != nil {
			d.record(tcpDump4, err)
			return
		}
		defer fd.close()
		if err := probeDestroy4(fd); err != nil {
			d.record(tcpDestroy4, err)
		}
	})
	return allowed()
}

// CloseFlows resets the core's IPv4 sockets with the slot's mark. A download
// can outlive the client's FIN. The dump and all destroys share one deadline.
func (d *Diag) CloseFlows(ctx context.Context, pid int, mark uint32) (int, error) {
	return d.closeFlows(ctx, pid, mark, nil)
}

// INET_DIAG_NOCOOKIE disables cookie matching even when both ports match.
var wildcardCookie = [8]byte{0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff}

// CloseClientFlows requires positive attribution before each destroy. A known
// different client is out of scope. Only unidentifiable flows count as skipped.
func (d *Diag) CloseClientFlows(ctx context.Context, pid int, mark uint32, peer, clientIP netip.Addr) (closed, skipped int, err error) {
	closed, err = d.closeFlows(ctx, pid, mark, func(s TCPSocket) bool {
		wrongPeer := peer.IsValid() && s.Remote.Addr().Unmap() != peer.Unmap()
		if wrongPeer || s.Cookie == [8]byte{} || s.Cookie == wildcardCookie {
			skipped++
			return false
		}
		// The accepted TPROXY socket's local end is the original destination.
		orig, ok := d.ConntrackOriginalSource("tcp", s.Remote, s.Local)
		if !ok {
			skipped++
			return false
		}
		return orig.Unmap() == clientIP.Unmap()
	})
	return closed, skipped, err
}

func (d *Diag) closeFlows(ctx context.Context, pid int, mark uint32, match func(TCPSocket) bool) (int, error) {
	ctx, cancel := context.WithTimeout(ctx, dumpBound)
	defer cancel()
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	if err := d.blocked(tcpDestroy4); err != nil {
		return 0, err
	}
	families := []uint8{AFInet}
	fd, err := d.openTCP(families)
	if err != nil {
		return 0, err
	}
	defer fd.close()
	core, err := d.owned(ctx, pid)
	if err != nil {
		return 0, err
	}
	sockets, err := d.dumpFamilies(ctx, fd, families, 0, 1<<tcpEstablished|1<<tcpCloseWait)
	if err != nil {
		return 0, err
	}
	return d.destroyEach(ctx, fd, flowsOf(sockets, mark, core), match)
}

// Stop on a lost ACK, which could otherwise be mistaken for the reply to
// the next destroy on the same descriptor. Only a successful real destroy
// establishes permission, even when a client close counts vanished matches.
func (d *Diag) destroyEach(ctx context.Context, fd diagSocket, sockets []TCPSocket, match func(TCPSocket) bool) (int, error) {
	closed := 0
	var errs []error
	for _, s := range sockets {
		if ctx.Err() != nil {
			break
		}
		if match != nil && !match(s) {
			continue
		}
		if ctx.Err() != nil {
			break
		}
		err := fd.destroySocket(s)
		if unsupported(err) {
			// A TCP socket can enter TIME_WAIT after the dump. Its
			// EOPNOTSUPP says nothing about the kernel's destroy handler.
			if ctx.Err() != nil {
				break
			}
			err = probeDestroy4(fd)
			if !errors.Is(err, syscall.ENOENT) {
				if err == nil {
					err = errors.New("inet_diag: unexpected destroy probe success")
				}
				return closed, d.record(tcpDestroy4, err)
			}
		}
		switch {
		case err == nil:
			closed++
			d.record(tcpDestroy4, nil)
		case errors.Is(err, syscall.ENOENT):
			if match != nil {
				closed++
			}
		case errors.Is(err, syscall.EAGAIN), errors.Is(err, syscall.EINTR),
			errors.Is(err, syscall.ETIMEDOUT), errors.Is(err, context.DeadlineExceeded), errors.Is(err, context.Canceled):
			return closed, errors.Join(append(errs, err)...)
		default:
			errs = append(errs, err)
		}
	}
	err := errors.Join(append(errs, ctx.Err())...)
	if err != nil {
		d.record(tcpDestroy4, err)
	}
	return closed, err
}
