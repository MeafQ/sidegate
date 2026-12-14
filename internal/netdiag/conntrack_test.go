package netdiag

import (
	"encoding/binary"
	"errors"
	"net/netip"
	"syscall"
	"testing"
	"testing/synctest"
	"time"
)

func TestConntrackRequest(t *testing.T) {
	nat := netip.MustParseAddrPort("10.70.7.2:49153")
	dst := netip.MustParseAddrPort("203.0.113.20:443")
	for network, proto := range map[string]byte{"tcp": 6, "udp": 17} {
		b, ok := conntrackRequest(network, nat, dst, 123)
		order := binary.NativeEndian
		if !ok || order.Uint32(b[:]) != 72 || order.Uint16(b[4:]) != 0x101 || order.Uint16(b[6:]) != 1 ||
			order.Uint32(b[8:]) != 123 || order.Uint32(b[12:]) != 0 || [4]byte(b[16:]) != [4]byte{2} {
			t.Fatalf("%s header: %x", network, b)
		}
		for _, a := range []struct {
			offset     int
			size, kind uint16
		}{
			{20, 52, 0x8002}, {24, 20, 0x8001}, {28, 8, 1}, {36, 8, 2},
			{44, 28, 0x8002}, {48, 5, 1}, {56, 6, 2}, {64, 6, 3},
		} {
			if order.Uint16(b[a.offset:]) != a.size || order.Uint16(b[a.offset+2:]) != a.kind {
				t.Errorf("%s attribute at %d: %x", network, a.offset, b[a.offset:a.offset+4])
			}
		}
		if [4]byte(b[32:]) != dst.Addr().As4() || [4]byte(b[40:]) != nat.Addr().As4() ||
			[4]byte(b[52:]) != [4]byte{proto} || [4]byte(b[60:]) != [4]byte{1, 187} || [4]byte(b[68:]) != [4]byte{192, 1} {
			t.Fatalf("%s reply tuple: %x", network, b[20:])
		}
	}
	v6 := netip.MustParseAddrPort("[2001:db8::1]:53")
	for _, tc := range []struct {
		network  string
		src, dst netip.AddrPort
	}{
		{"tcp", v6, dst}, {"udp", nat, v6}, {"icmp", nat, dst}, {"tcp", netip.AddrPort{}, dst},
		{"udp", nat, netip.MustParseAddrPort("203.0.113.20:0")},
	} {
		if _, ok := conntrackRequest(tc.network, tc.src, tc.dst, 1); ok {
			t.Errorf("accepted %+v", tc)
		}
	}
}

func conntrackReply(seq uint32, lan netip.Addr) [60]byte {
	order := binary.NativeEndian
	// Put another tuple and an unrelated, padded attribute before the source.
	var b [60]byte
	order.PutUint32(b[:], uint32(len(b)))
	order.PutUint16(b[4:], 0x100)
	order.PutUint32(b[8:], seq)
	b[16] = 2
	attr := func(off int, length, kind uint16) {
		order.PutUint16(b[off:], length)
		order.PutUint16(b[off+2:], kind)
	}
	attr(20, 16, 0x8002)
	attr(24, 12, 0x8001)
	attr(28, 8, 1)
	copy(b[32:], []byte{203, 0, 113, 20})
	attr(36, 24, 0x8001)
	attr(40, 20, 0x8001)
	attr(44, 5, 2)
	attr(52, 8, 1)
	copy(b[56:], lan.AsSlice())
	return b
}

func TestConntrackSource(t *testing.T) {
	order := binary.NativeEndian
	nat := netip.MustParseAddr("10.70.7.2")
	lan := netip.MustParseAddr("192.168.1.10")
	b := conntrackReply(42, lan)
	if got, err := conntrackSource(b[:], 42, nat); err != nil || got != lan {
		t.Fatalf("SNAT source %v, %v", got, err)
	}
	reject := func(msg []byte) {
		t.Helper()
		if got, err := conntrackSource(msg, 42, nat); got.IsValid() {
			t.Fatalf("unexpected source %v, %v from %x", got, err, msg)
		}
	}
	for _, ip := range []string{nat.String(), "127.1.2.3", "0.0.0.0"} {
		msg := b
		copy(msg[56:], netip.MustParseAddr(ip).AsSlice())
		reject(msg[:])
	}
	for cut := range len(b) {
		msg := b
		reject(msg[:cut])
		order.PutUint32(msg[:], uint32(cut))
		reject(msg[:cut])
	}
	for off, value := range map[int]uint16{
		8: 41, 16: 10, 20: 0, 36: 25, 38: 2, 40: 3, 42: 2, 44: 17, 52: 7, 54: 2,
	} {
		msg := b
		order.PutUint16(msg[off:], value)
		reject(msg[:])
	}
	order.PutUint16(b[4:], 2)           // NLMSG_ERROR
	order.PutUint32(b[16:], 0xfffffffe) // -ENOENT
	reject(b[:])
}

type fakeConntrack struct {
	calls, closes int
	openErr       error
	replyErr      syscall.Errno
}

func (c *fakeConntrack) close() { c.closes++ }

func (c *fakeConntrack) exchange(req []byte) ([]byte, error) {
	c.calls++
	if c.openErr != nil {
		return nil, c.openErr
	}
	seq := binary.NativeEndian.Uint32(req[8:])
	if c.replyErr == 0 {
		b := conntrackReply(seq, netip.MustParseAddr("192.168.1.10"))
		return b[:], nil
	}
	b := make([]byte, 20)
	binary.NativeEndian.PutUint32(b, 20)
	binary.NativeEndian.PutUint16(b[4:], nlmsgError)
	binary.NativeEndian.PutUint32(b[8:], seq)
	copy(b[16:], errnoData(c.replyErr))
	return b, nil
}

func TestConntrackErrorRequiresMatchingRequest(t *testing.T) {
	for _, errno := range []syscall.Errno{syscall.EPERM, syscall.EACCES, syscall.EOPNOTSUPP, syscall.EPROTONOSUPPORT, syscall.ENOENT} {
		c := fakeConntrack{replyErr: errno}
		b, _ := c.exchange(make([]byte, 12))
		for _, seq := range []uint32{0, 1} {
			got, err := conntrackSource(b, seq, netip.Addr{})
			if got.IsValid() || err == nil || errors.Is(err, errno) != (seq == 0) {
				t.Fatalf("errno %v, seq %d: %v, %v", errno, seq, got, err)
			}
		}
	}
}

func TestConntrackCapabilities(t *testing.T) {
	nat := netip.MustParseAddrPort("10.70.7.2:49153")
	dst := netip.MustParseAddrPort("203.0.113.20:443")
	for _, tc := range []struct {
		name     string
		openErr  error
		replyErr syscall.Errno
		want     Availability
	}{
		{"protocol missing", syscall.EPROTONOSUPPORT, 0, Unsupported},
		{"GET unsupported", nil, syscall.EOPNOTSUPP, Unsupported},
		{"GET protocol unavailable", nil, syscall.EPROTONOSUPPORT, Unsupported},
		{"GET denied", nil, syscall.EPERM, Denied},
		{"socket denied", syscall.EACCES, 0, Denied},
		{"entry expired", nil, syscall.ENOENT, Unknown},
		{"timeout", syscall.EAGAIN, 0, Unknown},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				d := fakeDiag()
				c := &fakeConntrack{openErr: tc.openErr, replyErr: tc.replyErr}
				d.ct = c
				if _, ok := d.ConntrackOriginalSource("icmp", nat, dst); ok || c.calls != 0 {
					t.Fatal("invalid request reached the kernel")
				}
				for range 4 {
					if got, ok := d.ConntrackOriginalSource("tcp", nat, dst); ok || got.IsValid() {
						t.Fatalf("invented source %v", got)
					}
				}
				if caps := d.Capabilities(); caps != (Capabilities{ConntrackGet: tc.want}) {
					t.Fatalf("caps %+v", caps)
				}
				if tc.want == Unknown {
					wantCalls := 4
					if tc.openErr == syscall.EAGAIN {
						wantCalls *= 2
					}
					if c.calls != wantCalls || len(d.log) != 0 {
						t.Fatalf("cached inconclusive error: %d calls, log %v", c.calls, d.log)
					}
				} else if c.calls != 1 || len(d.log) != 1 {
					t.Fatalf("retried a cached error: %d calls, log %v", c.calls, d.log)
				}
				time.Sleep(time.Minute)
				c.openErr, c.replyErr = nil, 0
				addr, ok := d.ConntrackOriginalSource("udp", nat, dst)
				if tc.want == Unsupported {
					if ok || c.calls != 1 {
						t.Fatal("a permanent failure expired")
					}
				} else if !ok || addr.String() != "192.168.1.10" || d.Capabilities().ConntrackGet != Available {
					t.Fatalf("no recovery: %v %+v", addr, d.Capabilities())
				}
				d.Close()
				d.Close()
				before := c.calls
				d.ConntrackOriginalSource("tcp", nat, dst)
				if c.calls != before || c.closes != 1 {
					t.Fatalf("closed socket reused or closed twice: %+v", c)
				}
			})
		})
	}
}
