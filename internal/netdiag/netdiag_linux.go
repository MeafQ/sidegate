package netdiag

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	netlinkSockDiag  = 4
	sockDiagByFamily = 20
	sockDestroy      = 21
	tcpEstablished   = 1
)

func openDiag() (int, error) {
	return syscall.Socket(syscall.AF_NETLINK, syscall.SOCK_RAW|syscall.SOCK_CLOEXEC, netlinkSockDiag)
}

// diagRequest is one struct nlmsghdr and struct inet_diag_req_v2, for TCP.
func diagRequest(kind, flags uint16, family, ext uint8, states uint32) []byte {
	req := make([]byte, 16+56)
	binary.LittleEndian.PutUint32(req[0:], uint32(len(req)))
	binary.LittleEndian.PutUint16(req[4:], kind)
	binary.LittleEndian.PutUint16(req[6:], flags)
	req[16], req[17], req[18] = family, syscall.IPPROTO_TCP, ext
	binary.LittleEndian.PutUint32(req[20:], states)
	return req
}

// DumpTCP asks inet_diag for established TCP sockets with tcp_info: one netlink dump
// per family, never a process per socket.
func DumpTCP(families []uint8) ([]TCPSocket, error) {
	fd, err := openDiag()
	if err != nil {
		return nil, err
	}
	defer syscall.Close(fd)
	return dumpFamilies(fd, families, dumpLimits{})
}

// DumpLiveTCP includes connections still downloading after the client half-closes.
// It stops on cancellation, at dumpBound or at maxDumped sockets, discarding partial results.
func DumpLiveTCP(ctx context.Context, families []uint8) ([]TCPSocket, error) {
	ctx, cancel := context.WithTimeout(ctx, dumpBound)
	defer cancel()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	fd, err := openDiag()
	if err != nil {
		return nil, err
	}
	defer syscall.Close(fd)
	slice := syscall.NsecToTimeval(dumpSlice.Nanoseconds())
	for _, opt := range []int{syscall.SO_RCVTIMEO, syscall.SO_SNDTIMEO} {
		if err := syscall.SetsockoptTimeval(fd, syscall.SOL_SOCKET, opt, &slice); err != nil {
			return nil, err
		}
	}
	return dumpFamilies(fd, families, dumpLimits{wait: ctx.Err, sockets: maxDumped, halfClosed: true})
}

const (
	// dumpBound is the longest DumpLiveTCP waits on the kernel, whatever its context allows.
	dumpBound = 2 * time.Second
	// dumpSlice is the longest one send or receive of DumpLiveTCP blocks before it looks at its
	// context again.
	dumpSlice = 100 * time.Millisecond
	// maxDumped is the most sockets DumpLiveTCP takes from one dump.
	maxDumped = 1 << 16
)

// dumpLimits bounds a dump. wait, when set, is asked after each send or receive that timed out or was
// interrupted, and its error ends the dump; unset, such a failure ends it at once. sockets, when set,
// fails a dump that holds more.
type dumpLimits struct {
	wait       func() error
	sockets    int
	halfClosed bool
}

func dumpFamilies(fd int, families []uint8, limits dumpLimits) ([]TCPSocket, error) {
	var out []TCPSocket
	states := uint32(1 << tcpEstablished)
	if limits.halfClosed {
		states |= 1 << tcpCloseWait
	}
	for _, family := range families {
		sockets, err := dumpSockets(fd, family, 1<<(attrTCPInfo-1), states, limits)
		if err != nil {
			return nil, err
		}
		out = append(out, sockets...)
		if limits.sockets > 0 && len(out) > limits.sockets {
			return nil, fmt.Errorf("inet_diag: more than %d sockets", limits.sockets)
		}
	}
	return out, nil
}

// retry says a send or receive that failed with err may be tried again under limits, or why not.
func (limits dumpLimits) retry(err error) error {
	if limits.wait == nil || !(errors.Is(err, syscall.EAGAIN) || errors.Is(err, syscall.EINTR)) {
		return err
	}
	return limits.wait()
}

func dumpSockets(fd int, family, ext uint8, states uint32, limits dumpLimits) ([]TCPSocket, error) {
	req := diagRequest(sockDiagByFamily, syscall.NLM_F_REQUEST|syscall.NLM_F_DUMP, family, ext, states)
	for {
		err := syscall.Sendto(fd, req, 0, &syscall.SockaddrNetlink{Family: syscall.AF_NETLINK})
		if err == nil {
			break
		}
		if err := limits.retry(err); err != nil {
			return nil, err
		}
	}
	var out []TCPSocket
	buf := make([]byte, 32<<10)
	for {
		n, _, err := syscall.Recvfrom(fd, buf, 0)
		if err != nil {
			if err := limits.retry(err); err != nil {
				return nil, err
			}
			continue
		}
		// A busy dump can keep returning successful reads past the deadline.
		if limits.wait != nil {
			if err := limits.wait(); err != nil {
				return nil, err
			}
		}
		msgs, err := syscall.ParseNetlinkMessage(buf[:n])
		if err != nil {
			return nil, err
		}
		for _, m := range msgs {
			// NLM_F_DUMP_INTR is absent from syscall on some Linux architectures.
			const dumpInterrupted = 0x10
			if limits.wait != nil && m.Header.Flags&dumpInterrupted != 0 {
				return nil, errors.New("inet_diag: interrupted socket dump")
			}
			switch m.Header.Type {
			case syscall.NLMSG_DONE:
				if limits.wait != nil && len(m.Data) >= 4 && binary.NativeEndian.Uint32(m.Data) != 0 {
					return nil, errors.New("inet_diag: incomplete socket dump")
				}
				return out, nil
			case syscall.NLMSG_ERROR:
				return nil, fmt.Errorf("inet_diag: netlink error")
			case sockDiagByFamily:
				if sock, ok := parseDiagMessage(m.Data); ok {
					out = append(out, sock)
				}
				if limits.sockets > 0 && len(out) > limits.sockets {
					return nil, fmt.Errorf("inet_diag: more than %d sockets", limits.sockets)
				}
			}
		}
	}
}

// CloseFlows destroys the established TCP sockets the core holds with this mark. The client gets a
// RST, the core's read fails, and the core drops its upstream socket for that flow. A half-closed
// flow counts, since a download can outlive the client's FIN. Slot inbounds listen on IPv4 only. Every
// socket is tried, whichever fails before it.
func CloseFlows(pid int, mark uint32) (int, error) {
	core, err := CoreSockets(pid)
	if err != nil {
		return 0, err
	}
	fd, err := openDiag()
	if err != nil {
		return 0, err
	}
	defer syscall.Close(fd)
	sockets, err := dumpSockets(fd, AFInet, 0, 1<<tcpEstablished|1<<tcpCloseWait, dumpLimits{})
	if err != nil {
		return 0, err
	}
	return destroyEach(flowsOf(sockets, mark, core), func(s TCPSocket) error { return destroySocket(fd, s) })
}

// destroyEach destroys every socket of sockets, and returns how many it destroyed and every failure but
// a socket that closed on its own since the dump.
func destroyEach(sockets []TCPSocket, destroy func(TCPSocket) error) (int, error) {
	closed := 0
	var errs []error
	for _, s := range sockets {
		switch err := destroy(s); {
		case err == nil:
			closed++
		case !errors.Is(err, syscall.ENOENT):
			errs = append(errs, err)
		}
	}
	return closed, errors.Join(errs...)
}

func destroySocket(fd int, s TCPSocket) error {
	req := diagRequest(sockDestroy, syscall.NLM_F_REQUEST|syscall.NLM_F_ACK, AFInet, 0, 0)
	copy(req[24:], s.id[:])
	if err := syscall.Sendto(fd, req, 0, &syscall.SockaddrNetlink{Family: syscall.AF_NETLINK}); err != nil {
		return err
	}
	buf := make([]byte, 4096)
	n, _, err := syscall.Recvfrom(fd, buf, 0)
	if err != nil {
		return err
	}
	msgs, err := syscall.ParseNetlinkMessage(buf[:n])
	if err != nil {
		return err
	}
	if len(msgs) != 1 || msgs[0].Header.Type != syscall.NLMSG_ERROR || len(msgs[0].Data) < 4 {
		return fmt.Errorf("inet_diag: unexpected answer to a destroy")
	}
	if code := int32(binary.LittleEndian.Uint32(msgs[0].Data)); code != 0 {
		return syscall.Errno(-code)
	}
	return nil
}

// CoreSockets lists the socket inodes pid holds open.
func CoreSockets(pid int) (map[uint32]bool, error) {
	dir := "/proc/" + strconv.Itoa(pid) + "/fd"
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	out := make(map[uint32]bool, len(entries))
	for _, e := range entries {
		link, err := os.Readlink(dir + "/" + e.Name())
		if err != nil {
			continue
		}
		if rest, ok := strings.CutPrefix(link, "socket:["); ok {
			if inode, err := strconv.ParseUint(strings.TrimSuffix(rest, "]"), 10, 32); err == nil {
				out[uint32(inode)] = true
			}
		}
	}
	return out, nil
}
