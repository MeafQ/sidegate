package netdiag

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net/netip"
	"runtime"
	"slices"
	"syscall"
	"testing"
)

// These fixtures use the Linux UAPI numbers even on non-Linux builders.
func ctMessage(kind, flags uint16, seq uint32, parts ...[]byte) []byte {
	b := make([]byte, 16)
	for _, part := range parts {
		b = append(b, part...)
	}
	binary.NativeEndian.PutUint32(b, uint32(len(b)))
	binary.NativeEndian.PutUint16(b[4:], kind)
	binary.NativeEndian.PutUint16(b[6:], flags)
	binary.NativeEndian.PutUint32(b[8:], seq)
	return b
}

func ctAttr(kind uint16, parts ...[]byte) []byte {
	body := bytes.Join(parts, nil)
	n := 4 + len(body)
	b := make([]byte, (n+3)&^3)
	binary.NativeEndian.PutUint16(b, uint16(n))
	binary.NativeEndian.PutUint16(b[2:], kind)
	copy(b[4:], body)
	return b
}

func wireTuple(kind uint16, tuple ConntrackTuple) []byte {
	src := uint16(1)
	if tuple.SrcIP.Is6() {
		src = 3
	}
	ip := ctAttr(0x8001, ctAttr(src, tuple.SrcIP.AsSlice()), ctAttr(src+1, tuple.DstIP.AsSlice()))
	num := ctAttr(1, []byte{tuple.Proto})
	if tuple.Proto == 1 {
		return ctAttr(kind, ip, ctAttr(0x8002, num, ctAttr(4, []byte{0, 8}), ctAttr(5, []byte{8}), ctAttr(6, []byte{0})))
	}
	return ctAttr(kind, ip, ctAttr(0x8002, num,
		ctAttr(2, binary.BigEndian.AppendUint16(nil, tuple.SrcPort)),
		ctAttr(3, binary.BigEndian.AppendUint16(nil, tuple.DstPort))))
}

func wireEntry(seq uint32, e ConntrackEntry) []byte {
	// Reply first, with other attributes interspersed as in a real dump.
	return ctMessage(0x100, 2, seq, []byte{e.Family, 0, 0, 0},
		wireTuple(0x8002, e.Reply), ctAttr(3, []byte{0, 0, 0, 8}),
		wireTuple(0x8001, e.Orig), ctAttr(12, binary.BigEndian.AppendUint32(nil, e.ID)))
}

func ctDone(seq uint32) []byte                     { return ctMessage(3, 2, seq, errnoData(0)) }
func ctAck(seq uint32, errno syscall.Errno) []byte { return ctMessage(2, 0, seq, errnoData(errno)) }

func dnsFlow(family uint8, id uint32, proto uint8) ConntrackEntry {
	client, gateway := netip.MustParseAddr("192.0.2.10"), netip.MustParseAddr("192.0.2.1")
	if family == AFInet6 {
		client, gateway = netip.MustParseAddr("2001:db8:1::10"), netip.MustParseAddr("2001:db8:1::1")
	}
	return ConntrackEntry{ID: id, Family: family,
		Orig:  ConntrackTuple{client, gateway, 40501, 53, proto},
		Reply: ConntrackTuple{gateway, client, 53110, 40501, proto}}
}

type tableRead struct {
	data []byte
	err  error
}

type tableSocket struct {
	sent   [][]byte
	reads  []tableRead
	closes int
}

func (s *tableSocket) send(req []byte) error {
	s.sent = append(s.sent, bytes.Clone(req))
	return nil
}

func (s *tableSocket) close() { s.closes++ }

func (s *tableSocket) recv(buf []byte) (int, error) {
	if len(s.reads) == 0 {
		return 0, io.EOF
	}
	r := s.reads[0]
	s.reads = s.reads[1:]
	if len(buf) < 64<<10 || len(buf) < len(r.data) {
		return 0, io.ErrShortBuffer
	}
	return copy(buf, r.data), r.err
}

func TestMultipartConntrackDump(t *testing.T) {
	for _, family := range []uint8{AFInet, AFInet6} {
		udp, tcp, last := dnsFlow(family, 0x12345678, 17), dnsFlow(family, 0, 6), dnsFlow(family, 0xfedcba98, 17)
		last.Orig.SrcPort, last.Reply.DstPort = 56789, 56789
		s := &tableSocket{reads: []tableRead{
			{data: append(wireEntry(1, udp), wireEntry(1, tcp)...)},
			{data: append(wireEntry(1, last), ctDone(1)...)},
		}}
		c := conntrackTable{conntrackIO: s}
		d, err := c.dump(t.Context(), family, nil)
		if err != nil || !slices.Equal(d.entries, []ConntrackEntry{udp, tcp, last}) {
			t.Fatalf("family %d: %+v, %v", family, d.entries, err)
		}
		want := ctMessage(0x101, 0x301, 1, []byte{family, 0, 0, 0})
		if len(s.sent) != 1 || !bytes.Equal(s.sent[0], want) {
			t.Fatalf("dump request %x, want %x", s.sent, want)
		}
	}
}

func TestScopedConntrackDelete(t *testing.T) {
	for _, family := range []uint8{AFInet, AFInet6} {
		expired := dnsFlow(family, 0x12345678, 17)
		client, gateway := expired.Orig.SrcIP, expired.Orig.DstIP
		other, local, remote := expired, expired, expired
		other.Orig.SrcIP, other.Reply.DstIP = client.Next(), client.Next()
		local.Orig.SrcIP, local.Reply.DstIP = gateway, gateway
		remote.Orig.DstIP = gateway.Next()
		notDNS, current := expired, expired
		notDNS.Orig.DstPort = 5353
		current.Reply.SrcPort = 53
		current.ID++ // Same original tuple, new mapping.
		raced := dnsFlow(family, 0xaabbccdd, 6)
		s := &tableSocket{reads: []tableRead{
			{data: slices.Concat(wireEntry(1, other), wireEntry(1, local), wireEntry(1, remote),
				wireEntry(1, expired), wireEntry(1, notDNS), ctDone(1))},
			{data: ctAck(2, syscall.ENOENT)},
			{data: slices.Concat(wireEntry(3, current), wireEntry(3, raced), wireEntry(3, local))},
			{data: ctDone(3)},
			{data: ctAck(4, 0)},
		}}
		c := conntrackTable{conntrackIO: s}
		deleted, err := c.delete(t.Context(), family, func(e ConntrackEntry) bool {
			return e.Orig.SrcIP == client && e.Orig.DstIP == gateway && e.Orig.DstPort == 53 &&
				(e.Orig.Proto == 6 || e.Orig.Proto == 17) && e.Reply.SrcIP == gateway &&
				e.Reply.SrcPort == 53110 && e.Reply.DstIP == client && e.Reply.DstPort == e.Orig.SrcPort
		})
		if err != nil || deleted != 1 || len(s.sent) != 4 {
			t.Fatalf("family %d: deleted %d, %v, sent %x", family, deleted, err, s.sent)
		}
		header := []byte{family, 0, 0, 0}
		for i, want := range [][]byte{
			ctMessage(0x101, 0x301, 1, header),
			ctMessage(0x102, 5, 2, header, wireTuple(0x8001, expired.Orig), ctAttr(12, []byte{0x12, 0x34, 0x56, 0x78})),
			ctMessage(0x101, 0x301, 3, header),
			ctMessage(0x102, 5, 4, header, wireTuple(0x8001, raced.Orig), ctAttr(12, []byte{0xaa, 0xbb, 0xcc, 0xdd})),
		} {
			if !bytes.Equal(s.sent[i], want) {
				t.Fatalf("family %d message %d: %x, want %x", family, i, s.sent[i], want)
			}
		}
	}
}

func TestConntrackDeleteWaitsForACompleteDump(t *testing.T) {
	e := dnsFlow(AFInet, 31, 17)
	partial := wireEntry(1, e)
	for _, interrupted := range []tableRead{
		{err: syscall.EINTR}, {err: syscall.ENOBUFS}, {err: syscall.EAGAIN},
		{data: ctMessage(3, 0x12, 1)}, {data: ctMessage(4, 0, 1)},
		{data: ctMessage(3, 2, 1, errnoData(syscall.ENOBUFS))},
	} {
		s := &tableSocket{reads: []tableRead{{data: partial}, interrupted, {data: ctDone(2)}, {data: ctDone(3)}}}
		c := conntrackTable{conntrackIO: s}
		deleted, err := c.delete(t.Context(), AFInet, func(ConntrackEntry) bool { return true })
		if err != nil || deleted != 0 || s.closes != 1 || len(s.sent) != 3 {
			t.Fatalf("interruption %+v: deleted %d, %v, socket %+v", interrupted, deleted, err, s)
		}
		for _, req := range s.sent {
			if binary.NativeEndian.Uint16(req[4:]) != 0x101 {
				t.Fatalf("acted on a partial dump: %x", req)
			}
		}
	}
	s := &tableSocket{reads: []tableRead{{err: syscall.ENOBUFS}, {err: syscall.ENOBUFS}, {err: syscall.ENOBUFS}, {data: ctDone(4)}}}
	c := conntrackTable{conntrackIO: s}
	if _, err := c.dump(t.Context(), AFInet, nil); !errors.Is(err, syscall.ENOBUFS) || len(s.sent) != 3 {
		t.Fatalf("unbounded retries: %v, sent %x", err, s.sent)
	}
}

func TestConntrackRejectsIncompleteOrUnrelatedReplies(t *testing.T) {
	e := dnsFlow(AFInet, 31, 17)
	entry := wireEntry(1, e)
	bad := func(offset int, value uint16) []byte {
		msg := bytes.Clone(entry)
		binary.NativeEndian.PutUint16(msg[offset:], value)
		return msg
	}
	for name, reply := range map[string][]byte{
		"wrong data sequence":       wireEntry(2, e),
		"wrong completion sequence": ctDone(2),
		"short header":              entry[:15],
		"short datagram":            entry[:len(entry)-1],
		"invalid length":            bad(0, 15),
		"not multipart":             bad(6, 0),
		"unknown message":           bad(4, 42),
		"wrong family":              wireEntry(1, dnsFlow(AFInet6, 32, 17)),
		"no reply tuple":            bad(22, 0),
		"no original tuple":         bad(82, 0),
		"no ID":                     bad(len(entry)-6, 0),
		"short ID":                  bad(len(entry)-8, 7),
		"short reply port":          bad(64, 5),
		"short orig IP":             bad(88, 7),
		"duplicate ID":              ctMessage(0x100, 2, 1, entry[16:], ctAttr(12, []byte{0, 0, 0, 2})),
		"duplicate zone":            ctMessage(0x100, 2, 1, entry[16:], ctAttr(18, []byte{0, 1}), ctAttr(18, []byte{0, 2})),
		"incomplete done":           ctMessage(3, 2, 1, errnoData(syscall.EPERM)),
		"no done":                   ctAck(1, 0),
		"dump error":                ctAck(1, syscall.ENOENT),
		"trailing data":             append(ctDone(1), entry...),
	} {
		t.Run(name, func(t *testing.T) {
			s := &tableSocket{reads: []tableRead{{data: entry}, {data: reply}}}
			c := conntrackTable{conntrackIO: s}
			deleted, err := c.delete(t.Context(), AFInet, func(ConntrackEntry) bool { return true })
			if err == nil || deleted != 0 || len(s.sent) != 1 || (name != "no done" && errors.Is(err, io.EOF)) {
				t.Fatalf("deleted %d, err %v, sent %x", deleted, err, s.sent)
			}
		})
	}
}

func TestConntrackDeleteACK(t *testing.T) {
	e := dnsFlow(AFInet, 42, 17)
	dump := append(wireEntry(1, e), ctDone(1)...)
	for _, ack := range [][]byte{
		ctAck(1, 0), ctAck(3, syscall.ENOENT), ctDone(2), ctMessage(2, 0, 2),
		ctAck(2, syscall.EPERM), append(ctAck(2, 0), ctAck(2, 0)...),
	} {
		s := &tableSocket{reads: []tableRead{{data: dump}, {data: ack}, {data: ctDone(3)}}}
		c := conntrackTable{conntrackIO: s}
		if n, err := c.delete(t.Context(), AFInet, func(ConntrackEntry) bool { return true }); err == nil || n != 0 || len(s.sent) != 2 {
			t.Fatalf("ack %x: deleted %d, %v, sent %x", ack, n, err, s.sent)
		}
	}

	s := &tableSocket{reads: []tableRead{{data: dump}, {err: syscall.EINTR}, {data: ctAck(3, syscall.ENOENT)}, {data: ctDone(4)}}}
	c := conntrackTable{conntrackIO: s}
	if n, err := c.delete(t.Context(), AFInet, func(ConntrackEntry) bool { return true }); err != nil || n != 0 ||
		len(s.sent) != 4 || !bytes.Equal(s.sent[1][16:], s.sent[2][16:]) || s.closes != 1 {
		t.Fatalf("lost ACK: deleted %d, %v, sent %x", n, err, s.sent)
	}
}

func TestConntrackPortlessFlowsAndZones(t *testing.T) {
	icmp := dnsFlow(AFInet, 0, 1)
	icmp.Orig.SrcPort, icmp.Orig.DstPort = 0, 0
	icmp.Reply.SrcPort, icmp.Reply.DstPort = 0, 0
	e := dnsFlow(AFInet, 123, 17)
	zone := ctAttr(18, []byte{0, 22})
	zoned := ctMessage(0x100, 2, 1, wireEntry(1, e)[16:], zone)
	s := &tableSocket{reads: []tableRead{{data: slices.Concat(wireEntry(1, icmp), zoned, ctDone(1))}, {data: ctAck(2, 0)}, {data: ctDone(3)}}}
	c := conntrackTable{conntrackIO: s}
	var got []ConntrackEntry
	n, err := c.delete(t.Context(), AFInet, func(entry ConntrackEntry) bool {
		got = append(got, entry)
		return entry.Orig.Proto == 17
	})
	if err != nil || n != 1 || !slices.Equal(got, []ConntrackEntry{icmp, e}) {
		t.Fatalf("got %+v, deleted %d, %v", got, n, err)
	}
	if value := conntrackAttr(s.sent[1][20:], 18); !bytes.Equal(value, []byte{0, 22}) {
		t.Fatalf("lost zone: %x", s.sent[1])
	}
}

func TestConntrackRequiresFamilyAndScope(t *testing.T) {
	s := &tableSocket{}
	c := conntrackTable{conntrackIO: s}
	if _, err := c.dump(t.Context(), 0, nil); err == nil {
		t.Error("accepted an unspecified family")
	}
	if _, err := c.delete(t.Context(), AFInet, nil); err == nil {
		t.Error("accepted unscoped deletion")
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := c.dump(ctx, AFInet6, nil); !errors.Is(err, context.Canceled) {
		t.Errorf("cancelled dump: %v", err)
	}
	if len(s.sent) != 0 {
		t.Errorf("unexpected requests: %x", s.sent)
	}
	if runtime.GOOS != "linux" {
		if entries, err := DumpConntrack(AFInet); !errors.Is(err, ErrUnsupported) || len(entries) != 0 {
			t.Errorf("unsupported dump: %v, %v", entries, err)
		}
		if n, err := DeleteConntrack(AFInet6, nil); !errors.Is(err, ErrUnsupported) || n != 0 {
			t.Errorf("unsupported delete: %v, %v", n, err)
		}
	}
}
