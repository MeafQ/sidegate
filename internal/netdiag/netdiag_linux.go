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
)

type inetDiag int

func openDiag() (diagSocket, error) {
	fd, err := openNetlink(netlinkSockDiag, dumpSlice)
	if err != nil {
		return nil, err
	}
	return inetDiag(fd), nil
}

func (fd inetDiag) close() { syscall.Close(int(fd)) }

func openNetlink(protocol int, bound time.Duration) (int, error) {
	fd, err := syscall.Socket(syscall.AF_NETLINK, syscall.SOCK_RAW|syscall.SOCK_CLOEXEC, protocol)
	if err != nil {
		return -1, err
	}
	timeout := syscall.NsecToTimeval(bound.Nanoseconds())
	for _, opt := range []int{syscall.SO_RCVTIMEO, syscall.SO_SNDTIMEO} {
		if err := syscall.SetsockoptTimeval(fd, syscall.SOL_SOCKET, opt, &timeout); err != nil {
			syscall.Close(fd)
			return -1, err
		}
	}
	return fd, nil
}

// Only a complete kernel datagram can establish a capability or acknowledge a destroy.
func recvKernel(fd int, buf []byte) (int, error) {
	n, _, flags, from, err := syscall.Recvmsg(fd, buf, nil, 0)
	if err != nil {
		return 0, err
	}
	if peer, ok := from.(*syscall.SockaddrNetlink); !ok || peer.Pid != 0 {
		return 0, errors.New("netlink: unexpected peer")
	}
	if flags&syscall.MSG_TRUNC != 0 {
		return 0, errors.New("netlink: truncated datagram")
	}
	return n, nil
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

func retryDump(ctx context.Context, err error) error {
	if errors.Is(err, syscall.EAGAIN) || errors.Is(err, syscall.EINTR) {
		return ctx.Err()
	}
	return err
}

func (fd inetDiag) dumpSockets(ctx context.Context, family, ext uint8, states uint32) ([]TCPSocket, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	req := diagRequest(sockDiagByFamily, syscall.NLM_F_REQUEST|syscall.NLM_F_DUMP, family, ext, states)
	for {
		err := syscall.Sendto(int(fd), req, 0, &syscall.SockaddrNetlink{Family: syscall.AF_NETLINK})
		if err == nil {
			break
		}
		if err := retryDump(ctx, err); err != nil {
			return nil, err
		}
	}
	var out []TCPSocket
	buf := make([]byte, 32<<10)
	for {
		n, err := recvKernel(int(fd), buf)
		if err != nil {
			if err := retryDump(ctx, err); err != nil {
				return nil, err
			}
			continue
		}
		// A busy dump can keep returning successful reads past the deadline.
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		msgs, err := syscall.ParseNetlinkMessage(buf[:n])
		if err != nil {
			return nil, err
		}
		for _, m := range msgs {
			if err := dumpStatus(m.Header.Type, m.Header.Flags, m.Data); err != nil {
				return nil, err
			}
			switch m.Header.Type {
			case syscall.NLMSG_DONE:
				return out, nil
			case sockDiagByFamily:
				sock, ok := parseDiagMessage(m.Data)
				if !ok {
					return nil, errors.New("inet_diag: invalid socket message")
				}
				out = append(out, sock)
				if len(out) > maxDumped {
					return nil, fmt.Errorf("inet_diag: more than %d sockets", maxDumped)
				}
			}
		}
	}
}

func (fd inetDiag) destroySocket(s TCPSocket) error {
	req := diagRequest(sockDestroy, syscall.NLM_F_REQUEST|syscall.NLM_F_ACK, AFInet, 0, 0)
	copy(req[24:], s.id[:])
	if err := syscall.Sendto(int(fd), req, 0, &syscall.SockaddrNetlink{Family: syscall.AF_NETLINK}); err != nil {
		return err
	}
	buf := make([]byte, 4096)
	n, err := recvKernel(int(fd), buf)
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
	return netlinkError(msgs[0].Data)
}

func coreSockets(ctx context.Context, pid int) (map[uint32]bool, error) {
	dir := "/proc/" + strconv.Itoa(pid) + "/fd"
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	out := make(map[uint32]bool, len(entries))
	for _, e := range entries {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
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
