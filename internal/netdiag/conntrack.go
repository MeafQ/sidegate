package netdiag

import (
	"encoding/binary"
	"errors"
	"net/netip"
	"syscall"
)

type conntrackSocket interface {
	exchange([]byte) ([]byte, error)
	close()
}

// Close releases the lazy conntrack socket after the last recording.
func (d *Diag) Close() {
	d.ctMu.Lock()
	defer d.ctMu.Unlock()
	if d.ct != nil {
		d.ct.close()
		d.ct = nil
	}
}

// ConntrackOriginalSource identifies the IPv4 sender before SNAT, if known.
// Never queue webhooks behind an outstanding lookup.
func (d *Diag) ConntrackOriginalSource(network string, natSrc, dst netip.AddrPort) (netip.Addr, bool) {
	if !d.ctMu.TryLock() {
		return netip.Addr{}, false
	}
	defer d.ctMu.Unlock()
	if d.ct == nil || d.blocked(conntrackGet) != nil {
		return netip.Addr{}, false
	}
	d.seq++
	req, ok := conntrackRequest(network, natSrc, dst, d.seq)
	if !ok {
		return netip.Addr{}, false
	}
	b, err := d.ct.exchange(req[:])
	if errors.Is(err, syscall.EAGAIN) || errors.Is(err, syscall.EINTR) {
		// One bounded retry on a fresh descriptor. A negative GET reply
		// (including a normal miss) is never issued twice.
		b, err = d.ct.exchange(req[:])
	}
	if err != nil {
		d.record(conntrackGet, err)
		return netip.Addr{}, false
	}
	addr, err := conntrackSource(b, d.seq, natSrc.Addr())
	d.record(conntrackGet, err)
	return addr, addr.IsValid()
}

// The netlink header and attribute headers use native byte order. Only the
// addresses and ports in the tuple use network byte order.
const (
	ctNew     = 1 << 8 // NFNL_SUBSYS_CTNETLINK, IPCTNL_MSG_CT_NEW
	ctGet     = ctNew | 1
	nlaNested = 1 << 15
)

// conntrackRequest asks for a single entry by its reply tuple. On the return
// path the remote endpoint sends to the address and port assigned by SNAT.
func conntrackRequest(network string, natSrc, dst netip.AddrPort, seq uint32) (b [72]byte, ok bool) {
	if !natSrc.Addr().Is4() || !dst.Addr().Is4() || natSrc.Port() == 0 || dst.Port() == 0 {
		return b, false
	}
	var proto byte
	switch network {
	case "tcp":
		proto = 6
	case "udp":
		proto = 17
	default:
		return b, false
	}
	order := binary.NativeEndian
	order.PutUint32(b[:], uint32(len(b)))
	order.PutUint16(b[4:], ctGet)
	order.PutUint16(b[6:], 1) // NLM_F_REQUEST
	order.PutUint32(b[8:], seq)
	b[16] = AFInet // nfgenmsg, version and resource ID zero.

	// Length includes the attribute header but excludes its alignment padding.
	attr := func(off int, length, kind uint16) {
		order.PutUint16(b[off:], length)
		order.PutUint16(b[off+2:], kind)
	}
	attr(20, 52, nlaNested|2) // CTA_TUPLE_REPLY
	attr(24, 20, nlaNested|1) // CTA_TUPLE_IP
	attr(28, 8, 1)            // CTA_IP_V4_SRC
	copy(b[32:], dst.Addr().AsSlice())
	attr(36, 8, 2) // CTA_IP_V4_DST
	copy(b[40:], natSrc.Addr().AsSlice())
	attr(44, 28, nlaNested|2) // CTA_TUPLE_PROTO
	attr(48, 5, 1)            // CTA_PROTO_NUM
	b[52] = proto
	attr(56, 6, 2) // CTA_PROTO_SRC_PORT
	binary.BigEndian.PutUint16(b[60:], dst.Port())
	attr(64, 6, 3) // CTA_PROTO_DST_PORT
	binary.BigEndian.PutUint16(b[68:], natSrc.Port())
	return b, true
}

// A successful GET returns one CT_NEW, even for an entry without SNAT.
// Only an error addressed to this request says anything about the operation.
func conntrackSource(b []byte, seq uint32, natSrc netip.Addr) (netip.Addr, error) {
	order := binary.NativeEndian
	if len(b) < 20 || order.Uint32(b) != uint32(len(b)) || order.Uint32(b[8:]) != seq {
		return netip.Addr{}, errors.New("conntrack: invalid reply")
	}
	if order.Uint16(b[4:]) == nlmsgError {
		if err := netlinkError(b[16:]); err != nil {
			return netip.Addr{}, err
		}
	}
	if order.Uint16(b[4:]) != ctNew || b[16] != AFInet || b[17] != 0 {
		return netip.Addr{}, errors.New("conntrack: unexpected reply")
	}
	tuple := conntrackAttr(b[20:], 1) // CTA_TUPLE_ORIG
	ip := conntrackAttr(tuple, 1)     // CTA_TUPLE_IP
	src := conntrackAttr(ip, 1)       // CTA_IP_V4_SRC
	if len(src) != 4 {
		return netip.Addr{}, errors.New("conntrack: missing IPv4 source")
	}
	addr := netip.AddrFrom4([4]byte(src))
	if addr == natSrc || addr.IsLoopback() || addr.IsUnspecified() {
		return netip.Addr{}, nil
	}
	return addr, nil
}

func conntrackAttr(b []byte, kind uint16) []byte {
	value, _ := checkedConntrackAttr(b, kind)
	return value
}

// An optional attribute can be absent. A duplicate or malformed attribute
// must never silently select the default conntrack zone.
func checkedConntrackAttr(b []byte, kind uint16) ([]byte, bool) {
	var found []byte
	for len(b) > 0 {
		if len(b) < 4 {
			return nil, false
		}
		n := int(binary.NativeEndian.Uint16(b))
		padded := (n + 3) &^ 3
		if n < 4 || padded > len(b) {
			return nil, false
		}
		// The two high bits are flags, not part of the attribute number.
		if binary.NativeEndian.Uint16(b[2:])&0x3fff == kind {
			if found != nil {
				return nil, false
			}
			found = b[4:n]
		}
		b = b[padded:]
	}
	return found, true
}
