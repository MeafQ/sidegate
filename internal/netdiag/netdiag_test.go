package netdiag

import (
	"encoding/binary"
	"net/netip"
	"testing"
	"time"
)

func TestParseDiagMessage(t *testing.T) {
	msg := make([]byte, diagMsgHeader)
	msg[0] = AFInet
	binary.BigEndian.PutUint16(msg[6:], 443)
	copy(msg[24:], []byte{198, 51, 100, 10})
	binary.LittleEndian.PutUint32(msg[64:], 0)
	binary.LittleEndian.PutUint32(msg[68:], 777)
	info := make([]byte, 168)
	binary.LittleEndian.PutUint32(info[24:], 3)      // unacked
	binary.LittleEndian.PutUint32(info[56:], 12000)  // last_ack_recv ms
	binary.LittleEndian.PutUint32(info[68:], 20000)  // rtt us
	binary.LittleEndian.PutUint32(info[72:], 5000)   // rttvar us
	binary.LittleEndian.PutUint32(info[100:], 9)     // total_retrans
	binary.LittleEndian.PutUint64(info[120:], 4096)  // bytes_acked
	binary.LittleEndian.PutUint64(info[128:], 8192)  // bytes_received
	binary.LittleEndian.PutUint32(info[136:], 200)   // segs_out
	binary.LittleEndian.PutUint64(info[160:], 12345) // delivery_rate
	attr := make([]byte, 4)
	binary.LittleEndian.PutUint16(attr, uint16(4+len(info)))
	binary.LittleEndian.PutUint16(attr[2:], attrTCPInfo)
	msg = append(append(msg, attr...), info...)

	sock, ok := parseDiagMessage(msg)
	if !ok {
		t.Fatal("not parsed")
	}
	if sock.Remote != netip.MustParseAddrPort("198.51.100.10:443") || sock.Inode != 777 {
		t.Fatalf("socket: %+v", sock)
	}
	if *sock.Unacked != 3 || *sock.LastAckRecv != 12*time.Second || *sock.SRTT != 20*time.Millisecond || *sock.RTTVar != 5*time.Millisecond ||
		*sock.TotalRetrans != 9 || *sock.BytesAcked != 4096 || *sock.BytesReceived != 8192 || *sock.SegsOut != 200 || *sock.DeliveryRate != 12345 {
		t.Fatalf("info: %+v", sock)
	}

	info[0] = tcpCloseWait
	binary.LittleEndian.PutUint64(info[128:], 8193)
	parseTCPInfo(info, &sock)
	if *sock.BytesReceived != 8192 || *sock.BytesAcked != 4096 {
		t.Fatal("a client half-close changed its payload counts")
	}

	short, ok := parseDiagMessage(append(msg[:diagMsgHeader:diagMsgHeader], append(attrShort(40), make([]byte, 40)...)...))
	if !ok || short.Unacked == nil || short.SRTT != nil || short.BytesReceived != nil || short.DeliveryRate != nil {
		t.Fatalf("a short tcp_info must leave later fields absent: %+v", short)
	}
	if _, ok := parseDiagMessage(msg[:10]); ok {
		t.Fatal("a truncated message parsed")
	}
}

func attrShort(n int) []byte {
	attr := make([]byte, 4)
	binary.LittleEndian.PutUint16(attr, uint16(4+n))
	binary.LittleEndian.PutUint16(attr[2:], attrTCPInfo)
	return attr
}

func TestACloseDestroysOnlyTheCoresSocketsWithTheSlotsMark(t *testing.T) {
	const slot, other uint32 = 0x16a, 0x16b
	sockets := []TCPSocket{
		{Inode: 1, Mark: slot},
		{Inode: 2, Mark: other},
		{Inode: 3, Mark: 0},
		{Inode: 4, Mark: slot},
	}
	got := flowsOf(sockets, slot, map[uint32]bool{1: true, 2: true, 3: true})
	if len(got) != 1 || got[0].Inode != 1 {
		t.Fatalf("destroys %+v", got)
	}
}

func TestParseDiagMessageReadsTheMarkAndTheSocketID(t *testing.T) {
	msg := make([]byte, diagMsgHeader)
	msg[0] = AFInet
	binary.BigEndian.PutUint16(msg[4:], 80)
	binary.BigEndian.PutUint16(msg[6:], 40000)
	copy(msg[8:], []byte{203, 0, 113, 81})
	copy(msg[24:], []byte{10, 70, 1, 2})
	cookie := [8]byte{0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef}
	copy(msg[44:52], cookie[:])
	attr := make([]byte, 8)
	binary.LittleEndian.PutUint16(attr, 8)
	binary.LittleEndian.PutUint16(attr[2:], attrMark)
	binary.LittleEndian.PutUint32(attr[4:], 0x16a)
	sock, ok := parseDiagMessage(append(msg, attr...))
	if !ok || sock.Mark != 0x16a || !sock.Marked || sock.Remote != netip.MustParseAddrPort("10.70.1.2:40000") {
		t.Fatalf("socket %+v, ok %t", sock, ok)
	}
	if sock.Local != netip.MustParseAddrPort("203.0.113.81:80") {
		t.Errorf("local %v, want the socket's own address", sock.Local)
	}
	if unmarked, _ := parseDiagMessage(msg); unmarked.Marked || unmarked.Mark != 0 {
		t.Errorf("a message with no mark reads as marked: %+v", unmarked)
	}
	if [48]byte(msg[4:52]) != sock.id {
		t.Fatalf("id %x", sock.id)
	}
	if sock.Cookie != cookie {
		t.Fatalf("cookie %x, want %x", sock.Cookie, cookie)
	}
}

// An accepted TPROXY socket's own end is the destination it was sent to, and its peer the client: the
// two read from their own halves of the socket ID, in both families.
func TestParseDiagMessageReadsTheLocalEndApartFromThePeer(t *testing.T) {
	msg := make([]byte, diagMsgHeader)
	msg[0] = AFInet6
	binary.BigEndian.PutUint16(msg[4:], 443)
	binary.BigEndian.PutUint16(msg[6:], 51000)
	copy(msg[8:], netip.MustParseAddr("2001:db8::443").AsSlice())
	copy(msg[24:], netip.MustParseAddr("::ffff:10.70.1.2").AsSlice())
	sock, ok := parseDiagMessage(msg)
	if !ok || sock.Local != netip.MustParseAddrPort("[2001:db8::443]:443") || sock.Remote != netip.MustParseAddrPort("10.70.1.2:51000") {
		t.Fatalf("socket %+v, ok %t", sock, ok)
	}
	if sock.BytesReceived != nil || sock.BytesAcked != nil {
		t.Errorf("a message with no tcp_info has counters: %+v", sock)
	}
}
