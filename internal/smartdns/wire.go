package smartdns

import (
	"encoding/binary"
	"net/netip"

	"golang.org/x/net/dns/dnsmessage"
)

const (
	negativeTTL = 60
	directTTL   = 300
)

type query struct {
	header   dnsmessage.Header
	question dnsmessage.Question
	opt      *dnsmessage.Resource
}

func parseQuery(wire []byte) (query, bool) {
	var p dnsmessage.Parser
	h, err := p.Start(wire)
	if err != nil || h.Response || binary.BigEndian.Uint16(wire[4:]) != 1 {
		return query{}, false
	}
	question, err := p.Question()
	if err != nil || p.SkipAllQuestions() != nil || p.SkipAllAnswers() != nil || p.SkipAllAuthorities() != nil {
		return query{}, false
	}
	q := query{header: h, question: question}
	for {
		hdr, err := p.AdditionalHeader()
		if err == dnsmessage.ErrSectionDone {
			return q, true
		}
		if err != nil || p.SkipAdditional() != nil {
			return query{}, false
		}
		if hdr.Type == dnsmessage.TypeOPT {
			// Advertise the negotiated size and DO flag. Request options like
			// padding and client subnet aren't response options to echo.
			var opt dnsmessage.ResourceHeader
			opt.SetEDNS0(max(512, int(hdr.Class)), 0, hdr.DNSSECAllowed())
			q.opt = &dnsmessage.Resource{Header: opt, Body: &dnsmessage.OPTResource{}}
		}
	}
}

func (q query) response(code dnsmessage.RCode) dnsmessage.Message {
	m := dnsmessage.Message{
		Header: dnsmessage.Header{
			ID: q.header.ID, Response: true, RCode: code,
			RecursionDesired: q.header.RecursionDesired, RecursionAvailable: true,
			CheckingDisabled: q.header.CheckingDisabled,
		},
		Questions: []dnsmessage.Question{q.question},
	}
	if q.opt != nil {
		m.Additionals = []dnsmessage.Resource{*q.opt}
	}
	return m
}

func (q query) failure() []byte {
	m := q.response(dnsmessage.RCodeServerFailure)
	wire, _ := m.Pack()
	return wire
}

func (q query) address(addr netip.Addr, ttl uint32) []byte {
	m := q.response(dnsmessage.RCodeSuccess)
	r := dnsmessage.Resource{Header: dnsmessage.ResourceHeader{Name: q.question.Name, Class: dnsmessage.ClassINET, TTL: ttl}}
	if addr.Is4() {
		r.Body = &dnsmessage.AResource{A: addr.As4()}
	} else {
		r.Body = &dnsmessage.AAAAResource{AAAA: addr.As16()}
	}
	m.Answers = []dnsmessage.Resource{r}
	wire, _ := m.Pack()
	return wire
}

func (q query) negative(code dnsmessage.RCode) []byte {
	m := q.response(code)
	// RFC 2308: a cache uses the lesser of the SOA TTL and MINIMUM.
	m.Authorities = []dnsmessage.Resource{{
		Header: dnsmessage.ResourceHeader{Name: q.question.Name, Class: dnsmessage.ClassINET, TTL: negativeTTL},
		Body: &dnsmessage.SOAResource{
			NS:     dnsmessage.MustNewName("ns.sidegate.internal."),
			MBox:   dnsmessage.MustNewName("hostmaster.sidegate.internal."),
			Serial: 1, Refresh: 60, Retry: 60, Expire: 300, MinTTL: negativeTTL,
		},
	}}
	wire, _ := m.Pack()
	return wire
}

// capTTLs touches only the TTL in each RR header. In particular, RRSIG's
// Original TTL in RDATA and every offset targeted by compression stay intact.
func capTTLs(wire []byte, id uint16) bool {
	if len(wire) < 12 || binary.BigEndian.Uint16(wire) != id || wire[2]&0x80 == 0 {
		return false
	}
	questions := int(binary.BigEndian.Uint16(wire[4:]))
	records := int(binary.BigEndian.Uint16(wire[6:])) + int(binary.BigEndian.Uint16(wire[8:]))
	rest := wire[12:]
	for range questions {
		rest = afterName(rest)
		if len(rest) < 4 {
			return false
		}
		rest = rest[4:]
	}
	for range records {
		rest = afterName(rest)
		if len(rest) < 10 {
			return false
		}
		size := 10 + int(binary.BigEndian.Uint16(rest[8:]))
		if size > len(rest) {
			return false
		}
		if dnsmessage.Type(binary.BigEndian.Uint16(rest)) != dnsmessage.TypeOPT && binary.BigEndian.Uint32(rest[4:]) > directTTL {
			binary.BigEndian.PutUint32(rest[4:], directTTL)
		}
		rest = rest[size:]
	}
	return true
}

// A compression pointer terminates the encoded name. We need its wire
// length only, so there is no need to follow pointers (including cycles).
func afterName(b []byte) []byte {
	for len(b) > 0 {
		n := int(b[0])
		switch {
		case n == 0:
			return b[1:]
		case n >= 0xc0 && len(b) >= 2:
			return b[2:]
		case n > 63 || len(b) <= n:
			return nil
		}
		b = b[n+1:]
	}
	return nil
}
