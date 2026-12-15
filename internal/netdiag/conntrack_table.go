package netdiag

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"net/netip"
	"syscall"
)

// ConntrackTuple is one direction of a tracked flow. Protocols without
// transport ports have zero SrcPort and DstPort.
type ConntrackTuple struct {
	SrcIP, DstIP     netip.Addr
	SrcPort, DstPort uint16
	Proto            uint8
}

type ConntrackEntry struct {
	ID          uint32
	Family      uint8
	Orig, Reply ConntrackTuple
}

// ConntrackMatcher must restrict deletion to authorized clients, the intended
// DNS destination and port, and the obsolete reply mapping. It may see a flow
// more than once across retries and verification.
type ConntrackMatcher func(ConntrackEntry) bool

const (
	ctDelete = ctNew | 2 // IPCTNL_MSG_CT_DELETE

	ctaOrig  = 1
	ctaReply = 2
	ctaID    = 12
	ctaZone  = 18

	nlmRequest = 1
	nlmMulti   = 2
	nlmAck     = 4
	nlmDump    = 0x300
)

type conntrackIO interface {
	send([]byte) error
	recv([]byte) (int, error)
	close()
}

type conntrackTable struct {
	conntrackIO
	seq uint32
	buf [64 << 10]byte
}

// A read retains entries. A cleanup retains only the selected wire tuples,
// copied before reusing the receive buffer. Nothing is deleted until DONE.
type conntrackDump struct {
	entries []ConntrackEntry
	deletes [][]byte
}

func (c *conntrackTable) dump(ctx context.Context, family uint8, match ConntrackMatcher) (conntrackDump, error) {
	if family != AFInet && family != AFInet6 {
		return conntrackDump{}, fmt.Errorf("conntrack: unknown family %d", family)
	}
	req := make([]byte, 20)
	binary.NativeEndian.PutUint32(req, uint32(len(req)))
	binary.NativeEndian.PutUint16(req[4:], ctGet)
	binary.NativeEndian.PutUint16(req[6:], nlmRequest|nlmDump)
	req[16] = family
	return c.request(ctx, req, match)
}

func (c *conntrackTable) delete(ctx context.Context, family uint8, match ConntrackMatcher) (int, error) {
	if match == nil {
		return 0, errors.New("conntrack: deletion requires a matcher")
	}
	deleted := 0
	for range 2 { // One verification pass for flows created during the first.
		dump, err := c.dump(ctx, family, match)
		if err != nil {
			return deleted, err
		}
		for _, req := range dump.deletes {
			_, err := c.request(ctx, req, nil)
			switch {
			case err == nil:
				deleted++
			case errors.Is(err, syscall.ENOENT):
				// Expired, or the tuple now belongs to a different ID.
			default:
				return deleted, err
			}
		}
	}
	return deleted, nil
}

// Restart interrupted dumps on a fresh descriptor. A lost delete ACK can
// only retry the same tuple and observed ID. Each attempt gets a new sequence.
func (c *conntrackTable) request(ctx context.Context, req []byte, match ConntrackMatcher) (conntrackDump, error) {
	var err error
	for range 3 {
		if err := ctx.Err(); err != nil {
			return conntrackDump{}, err
		}
		c.seq++
		binary.NativeEndian.PutUint32(req[8:], c.seq)
		var dump conntrackDump
		dump, err = c.exchange(ctx, req, match)
		if err == nil {
			return dump, nil
		}
		if !errors.Is(err, syscall.EINTR) && !errors.Is(err, syscall.ENOBUFS) && !errors.Is(err, syscall.EAGAIN) {
			break
		}
		c.close()
	}
	return conntrackDump{}, err
}

func (c *conntrackTable) exchange(ctx context.Context, req []byte, match ConntrackMatcher) (conntrackDump, error) {
	var dump conntrackDump
	if err := c.send(req); err != nil {
		return conntrackDump{}, err
	}
	for {
		n, err := c.recv(c.buf[:])
		if err != nil {
			return conntrackDump{}, err
		}
		if err := ctx.Err(); err != nil {
			return conntrackDump{}, err
		}
		done, err := dump.parse(c.buf[:n], req, match)
		if err != nil {
			return conntrackDump{}, err
		}
		if done {
			return dump, nil
		}
	}
}

// The dump and delete share a socket. Only an NLMSG_ERROR for this delete
// can acknowledge it, and only NLMSG_DONE can complete a dump.
func (d *conntrackDump) parse(b, req []byte, match ConntrackMatcher) (bool, error) {
	order := binary.NativeEndian
	deleting := order.Uint16(req[4:]) == ctDelete
	for {
		if len(b) < 16 || order.Uint32(b[8:]) != order.Uint32(req[8:]) {
			return false, errors.New("conntrack: invalid netlink header or sequence")
		}
		n := int(order.Uint32(b))
		padded := (n + 3) &^ 3
		if n < 16 || n > len(b) || padded > len(b) {
			return false, errors.New("conntrack: invalid netlink length")
		}
		kind, flags := order.Uint16(b[4:]), order.Uint16(b[6:])
		data := b[16:n]
		b = b[padded:]
		if flags&dumpInterrupted != 0 {
			return false, syscall.EINTR
		}
		switch {
		case kind == nlmsgOverrun:
			return false, syscall.ENOBUFS
		case kind == nlmsgError:
			if deleting && len(b) != 0 {
				return false, errors.New("conntrack: trailing data after delete ACK")
			}
			if err := netlinkError(data); err != nil || deleting {
				return deleting, err
			}
		case deleting:
			return false, errors.New("conntrack: expected delete ACK")
		case kind == nlmsgDone:
			if len(b) != 0 {
				return false, errors.New("conntrack: trailing data after dump")
			}
			if len(data) != 0 {
				return true, netlinkError(data)
			}
			return true, nil
		case kind == ctNew && flags&nlmMulti != 0:
			if err := d.add(data, req[16], match); err != nil {
				return false, err
			}
		default:
			return false, errors.New("conntrack: unexpected dump message")
		}
		if len(b) == 0 {
			return false, nil
		}
	}
}

func (d *conntrackDump) add(data []byte, family uint8, match ConntrackMatcher) error {
	if len(data) < 4 || data[0] != family || data[1] != 0 {
		return errors.New("conntrack: unexpected family or version")
	}
	attrs := data[4:]
	orig := conntrackAttr(attrs, ctaOrig)
	id := conntrackAttr(attrs, ctaID)
	zone, ok := checkedConntrackAttr(attrs, ctaZone)
	if !ok || len(id) != 4 || zone != nil && len(zone) != 2 {
		return errors.New("conntrack: invalid ID or zone")
	}
	e := ConntrackEntry{ID: binary.BigEndian.Uint32(id), Family: family}
	if e.Orig, ok = parseConntrackTuple(orig, family); !ok {
		return errors.New("conntrack: invalid original tuple")
	}
	if e.Reply, ok = parseConntrackTuple(conntrackAttr(attrs, ctaReply), family); !ok || e.Orig.Proto != e.Reply.Proto {
		return errors.New("conntrack: invalid reply tuple")
	}
	if match == nil {
		d.entries = append(d.entries, e)
	} else if match(e) {
		d.deletes = append(d.deletes, conntrackDeleteRequest(family, orig, id, zone))
	}
	return nil
}

func parseConntrackTuple(tuple []byte, family uint8) (ConntrackTuple, bool) {
	ip := conntrackAttr(tuple, 1)    // CTA_TUPLE_IP
	proto := conntrackAttr(tuple, 2) // CTA_TUPLE_PROTO
	src, size := uint16(1), 4        // CTA_IP_V4_SRC, CTA_IP_V4_DST
	if family == AFInet6 {
		src, size = 3, 16 // CTA_IP_V6_SRC, CTA_IP_V6_DST
	}
	from, to := conntrackAttr(ip, src), conntrackAttr(ip, src+1)
	num := conntrackAttr(proto, 1) // CTA_PROTO_NUM
	if len(from) != size || len(to) != size || len(num) != 1 {
		return ConntrackTuple{}, false
	}
	t := ConntrackTuple{Proto: num[0]}
	t.SrcIP, _ = netip.AddrFromSlice(from)
	t.DstIP, _ = netip.AddrFromSlice(to)
	sport, dport := conntrackAttr(proto, 2), conntrackAttr(proto, 3)
	if sport == nil && dport == nil && t.Proto != syscall.IPPROTO_TCP && t.Proto != syscall.IPPROTO_UDP {
		return t, true
	}
	if len(sport) != 2 || len(dport) != 2 {
		return ConntrackTuple{}, false
	}
	t.SrcPort, t.DstPort = binary.BigEndian.Uint16(sport), binary.BigEndian.Uint16(dport)
	return t, true
}

// Echo the validated original tuple in full, including protocol-specific
// fields and any directional zone. The ID is opaque on the wire.
func conntrackDeleteRequest(family uint8, orig, id, zone []byte) []byte {
	order := binary.NativeEndian
	b := make([]byte, 20, 20+4+len(orig)+8+8)
	order.PutUint16(b[4:], ctDelete)
	order.PutUint16(b[6:], nlmRequest|nlmAck)
	b[16] = family
	attr := func(kind uint16, value []byte) {
		b = order.AppendUint16(b, uint16(4+len(value)))
		b = order.AppendUint16(b, kind)
		b = append(b, value...)
		for len(b)%4 != 0 {
			b = append(b, 0)
		}
	}
	attr(nlaNested|ctaOrig, orig)
	attr(ctaID, id)
	if zone != nil {
		attr(ctaZone, zone)
	}
	order.PutUint32(b, uint32(len(b)))
	return b
}
