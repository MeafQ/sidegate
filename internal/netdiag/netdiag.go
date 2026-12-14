// Package netdiag reads and ends the gateway's TCP sockets through the kernel's inet_diag netlink
// interface. It holds no policy: the daemon decides which signals a socket raises and when a slot's
// flows end.
package netdiag

import (
	"context"
	"encoding/binary"
	"net/netip"
	"time"
)

// The address families DumpTCP takes.
const (
	AFInet  uint8 = 2
	AFInet6 uint8 = 10
)

// TCPSocket is one socket from an inet_diag dump. Absent fields stay nil.
type TCPSocket struct {
	// Local is the socket's own address. An accepted TPROXY socket's is the flow's original destination.
	Local         netip.AddrPort
	Remote        netip.AddrPort
	Inode         uint32
	Cookie        [8]byte `json:"-"` // Opaque idiag_cookie, two native-endian words.
	UID           uint32
	Mark          uint32
	Marked        bool     // The kernel sent INET_DIAG_MARK, which it sends only to a reader with CAP_NET_ADMIN.
	id            [48]byte // struct inet_diag_sockid, which is what SOCK_DESTROY names a socket by.
	SRTT, RTTVar  *time.Duration
	Unacked       *uint32
	LastAckRecv   *time.Duration
	TotalRetrans  *uint32
	SegsOut       *uint32
	BytesAcked    *uint64
	BytesReceived *uint64
	DeliveryRate  *uint64
}

const (
	tcpCloseWait  = 8
	diagMsgHeader = 72 // struct inet_diag_msg.
	attrTCPInfo   = 2  // INET_DIAG_INFO.
	attrMark      = 15 // INET_DIAG_MARK, sent to a reader with CAP_NET_ADMIN.
)

// flowsOf picks the sockets a close may destroy: the core's own, with this slot's mark. The core's
// sockets to servers hold no mark, and they end when the core's side of each flow does.
func flowsOf(sockets []TCPSocket, mark uint32, core map[uint32]bool) []TCPSocket {
	var out []TCPSocket
	for _, s := range sockets {
		if s.Mark == mark && core[s.Inode] {
			out = append(out, s)
		}
	}
	return out
}

// parseDiagMessage reads one struct inet_diag_msg and its attributes. tcp_info grew over
// kernel versions, so a field the kernel didn't send stays nil rather than reads as zero.
func parseDiagMessage(msg []byte) (TCPSocket, bool) {
	if len(msg) < diagMsgHeader {
		return TCPSocket{}, false
	}
	// struct inet_diag_sockid: sport, dport, src[4], dst[4], in network order.
	var local, remote netip.Addr
	switch msg[0] {
	case AFInet:
		local, remote = netip.AddrFrom4([4]byte(msg[8:12])), netip.AddrFrom4([4]byte(msg[24:28]))
	case AFInet6:
		local, remote = netip.AddrFrom16([16]byte(msg[8:24])).Unmap(), netip.AddrFrom16([16]byte(msg[24:40])).Unmap()
	default:
		return TCPSocket{}, false
	}
	sock := TCPSocket{
		Local:  netip.AddrPortFrom(local, binary.BigEndian.Uint16(msg[4:6])),
		Remote: netip.AddrPortFrom(remote, binary.BigEndian.Uint16(msg[6:8])),
		UID:    binary.LittleEndian.Uint32(msg[64:68]),
		Inode:  binary.LittleEndian.Uint32(msg[68:72]),
		Cookie: [8]byte(msg[44:52]),
		id:     [48]byte(msg[4:52]),
	}
	for rest := msg[diagMsgHeader:]; len(rest) >= 4; {
		length := int(binary.LittleEndian.Uint16(rest[:2]))
		kind := binary.LittleEndian.Uint16(rest[2:4])
		if length < 4 || length > len(rest) {
			break
		}
		switch {
		case kind == attrTCPInfo:
			parseTCPInfo(rest[4:length], &sock)
		case kind == attrMark && length >= 8:
			sock.Mark, sock.Marked = binary.LittleEndian.Uint32(rest[4:8]), true
		}
		rest = rest[min((length+3)&^3, len(rest)):]
	}
	return sock, true
}

// parseTCPInfo reads struct tcp_info by the offsets every kernel since 4.x agrees on.
func parseTCPInfo(info []byte, sock *TCPSocket) {
	u32 := func(off int) *uint32 {
		if off+4 > len(info) {
			return nil
		}
		v := binary.LittleEndian.Uint32(info[off:])
		return &v
	}
	u64 := func(off int) *uint64 {
		if off+8 > len(info) {
			return nil
		}
		v := binary.LittleEndian.Uint64(info[off:])
		return &v
	}
	micros := func(off int) *time.Duration {
		v := u32(off)
		if v == nil {
			return nil
		}
		d := time.Duration(*v) * time.Microsecond
		return &d
	}
	sock.Unacked = u32(24)
	if v := u32(56); v != nil {
		d := time.Duration(*v) * time.Millisecond
		sock.LastAckRecv = &d
	}
	sock.SRTT, sock.RTTVar = micros(68), micros(72)
	sock.TotalRetrans = u32(100)
	sock.BytesAcked = u64(120)
	sock.BytesReceived = u64(128)
	// In CLOSE_WAIT Linux includes the peer's FIN in bytes_received. Count
	// application bytes only, as on a connection that is still sending.
	if n := sock.BytesReceived; n != nil && info[0] == tcpCloseWait && *n > 0 {
		*n--
	}
	sock.SegsOut = u32(136)
	sock.DeliveryRate = u64(160)
}

// Standalone reads have no daemon lifetime to cache results across.
func DumpTCP(families []uint8) ([]TCPSocket, error) {
	return New(nil).DumpTCP(families)
}

func DumpLiveTCP(ctx context.Context, families []uint8) ([]TCPSocket, error) {
	return New(nil).DumpLiveTCP(ctx, families)
}

// CoreSockets lists the socket inodes pid holds open.
func CoreSockets(pid int) (map[uint32]bool, error) {
	return coreSockets(context.Background(), pid)
}

func ConntrackOriginalSource(network string, natSrc, dst netip.AddrPort) (netip.Addr, bool) {
	d := New(nil)
	defer d.Close()
	return d.ConntrackOriginalSource(network, natSrc, dst)
}
