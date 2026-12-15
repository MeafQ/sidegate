package ingress

import (
	"encoding/binary"
	"net"
	"net/netip"
	"os"
	"sync"

	"golang.org/x/sys/unix"
)

// A raw socket never reserves a UDP port. One bridge can answer from any
// original destination, even a port held by a wildcard listener on the gateway.
type rawReplySender struct {
	mu  sync.Mutex // Serializes sendmsg, its scratch addresses and close.
	fd  int
	to  unix.SockaddrInet4
	oob []byte
}

func openReplySender(iface string, index int, mark uint32) (replySender, error) {
	fd, err := unix.Socket(unix.AF_INET, unix.SOCK_RAW|unix.SOCK_CLOEXEC|unix.SOCK_NONBLOCK, unix.IPPROTO_UDP)
	if err != nil {
		return nil, os.NewSyscallError("socket IPPROTO_UDP", err)
	}
	if err := configureReplySender(fd, iface, mark); err != nil {
		unix.Close(fd)
		return nil, err
	}
	oob := unix.PktInfo4(&unix.Inet4Pktinfo{Ifindex: int32(index)})
	return &rawReplySender{fd: fd, oob: oob}, nil
}

func configureReplySender(fd int, iface string, mark uint32) error {
	// SOCK_RAW also receives copies of inbound UDP. Discard them before
	// queueing and drain anything that arrived before the filter attached.
	drop := unix.SockFilter{Code: unix.BPF_RET | unix.BPF_K, K: 0}
	if err := unix.SetsockoptSockFprog(fd, unix.SOL_SOCKET, unix.SO_ATTACH_FILTER, &unix.SockFprog{Len: 1, Filter: &drop}); err != nil {
		return os.NewSyscallError("setsockopt SO_ATTACH_FILTER", err)
	}
	if err := unix.SetsockoptInt(fd, unix.SOL_SOCKET, unix.SO_RCVBUF, 4096); err != nil {
		return os.NewSyscallError("setsockopt SO_RCVBUF", err)
	}
	for {
		_, _, err := unix.Recvfrom(fd, nil, 0)
		if err == unix.EAGAIN {
			break
		}
		if err != nil && err != unix.EINTR {
			return os.NewSyscallError("recvfrom", err)
		}
	}
	if err := setTransparent(fd, iface, mark); err != nil {
		return err
	}
	// Leave IP_HDRINCL off so Linux builds the IP header and fragments
	// replies larger than the bridge MTU.
	return os.NewSyscallError("setsockopt IP_MTU_DISCOVER", unix.SetsockoptInt(fd, unix.SOL_IP, unix.IP_MTU_DISCOVER, unix.IP_PMTUDISC_DONT))
}

var replyPackets = sync.Pool{New: func() any { return new([8 + MaxUDPPayload]byte) }}

func (s *rawReplySender) Send(src, dst netip.AddrPort, payload []byte) error {
	buf := replyPackets.Get().(*[8 + MaxUDPPayload]byte)
	defer replyPackets.Put(buf)
	packet := udpPacket(buf[:], src, dst, payload)
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.fd < 0 {
		return net.ErrClosed
	}
	s.to.Addr = dst.Addr().As4()
	// In in_pktinfo, ipi_spec_dst follows the four-byte interface index.
	ip := src.Addr().As4()
	copy(s.oob[unix.CmsgLen(0)+4:], ip[:])
	for {
		err := unix.Sendmsg(s.fd, packet, s.oob, &s.to, 0)
		if err != unix.EINTR {
			return err
		}
	}
}

func (s *rawReplySender) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.fd < 0 {
		return nil
	}
	err := unix.Close(s.fd)
	s.fd = -1
	return err
}

func originalDestination(oob []byte, flags int) netip.AddrPort {
	var dst netip.AddrPort
	if flags&(unix.MSG_TRUNC|unix.MSG_CTRUNC) != 0 {
		return dst
	}
	for len(oob) > 0 {
		if len(oob) < unix.CmsgLen(0) {
			return netip.AddrPort{}
		}
		h, data, rest, err := unix.ParseOneSocketControlMessage(oob)
		if err != nil {
			return netip.AddrPort{}
		}
		oob = rest
		if h.Level != unix.SOL_IP || h.Type != unix.IP_ORIGDSTADDR {
			continue
		}
		if dst.IsValid() || len(data) != unix.SizeofSockaddrInet4 || binary.NativeEndian.Uint16(data) != unix.AF_INET {
			return netip.AddrPort{}
		}
		dst = netip.AddrPortFrom(netip.AddrFrom4([4]byte(data[4:8])), binary.BigEndian.Uint16(data[2:4]))
	}
	return dst
}
