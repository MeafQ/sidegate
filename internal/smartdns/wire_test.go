package smartdns

import (
	"bytes"
	"encoding/binary"
	"testing"

	dns "golang.org/x/net/dns/dnsmessage"
)

func pack(t testing.TB, m dns.Message) []byte {
	t.Helper()
	wire, err := m.Pack()
	if err != nil {
		t.Fatal(err)
	}
	return wire
}

func unpack(t testing.TB, wire []byte) dns.Message {
	t.Helper()
	var m dns.Message
	if err := m.Unpack(wire); err != nil {
		t.Fatal(err)
	}
	return m
}

func request(name string, typ dns.Type) dns.Message {
	var opt dns.ResourceHeader
	opt.SetEDNS0(1232, 0, true)
	return dns.Message{
		Header:      dns.Header{ID: 1234, RecursionDesired: true, AuthenticData: true, CheckingDisabled: true},
		Questions:   []dns.Question{{Name: dns.MustNewName(name + "."), Type: typ, Class: dns.ClassINET}},
		Additionals: []dns.Resource{{Header: opt, Body: &dns.OPTResource{Options: []dns.Option{{Code: 65001, Data: []byte("opaque")}}}}},
	}
}

func TestWireTTLOnly(t *testing.T) {
	m := request("www.direct.example", dns.TypeA)
	m.Response = true
	owner := m.Questions[0].Name
	target := dns.MustNewName("cdn.proxy.example.")
	header := func(name dns.Name, ttl uint32) dns.ResourceHeader {
		return dns.ResourceHeader{Name: name, Class: dns.ClassINET, TTL: ttl}
	}
	sig := make([]byte, 40)
	binary.BigEndian.PutUint32(sig[4:], 86400) // RRSIG Original TTL
	m.Answers = []dns.Resource{
		{Header: header(owner, 7200), Body: &dns.CNAMEResource{CNAME: target}},
		{Header: header(target, 5), Body: &dns.AResource{A: [4]byte{203, 0, 113, 10}}},
		{Header: header(target, 86400), Body: &dns.UnknownResource{Type: 46, Data: sig}},
		{Header: header(target, 300), Body: &dns.UnknownResource{Type: 65000, Data: []byte{0xc0, 0x0c, 0xff, 0xff, 0xff, 0xff}}},
	}
	m.Authorities = []dns.Resource{
		{Header: header(dns.MustNewName("example."), 1<<32-1), Body: &dns.SOAResource{NS: owner, MBox: target, MinTTL: 9999}},
		m.Additionals[0], // OPT must be skipped even if found in a capped section.
	}
	m.Additionals = append(m.Additionals, dns.Resource{Header: header(owner, 14400), Body: &dns.AAAAResource{AAAA: [16]byte{1}}})
	wire := pack(t, m)
	if !bytes.Contains(wire, []byte{0xc0, 0x0c}) {
		t.Fatal("fixture lacks compression pointer")
	}
	m.Answers[0].Header.TTL = 300
	m.Answers[2].Header.TTL = 300
	m.Authorities[0].Header.TTL = 300
	want := pack(t, m)
	if !capTTLs(wire, m.ID) || !bytes.Equal(wire, want) {
		t.Fatalf("rewritten message\n%x\nwant\n%x", wire, want)
	}
	if !capTTLs(wire, m.ID) || !bytes.Equal(wire, want) {
		t.Error("second pass changed data")
	}
}

func TestWireBounds(t *testing.T) {
	m := request("short.example", dns.TypeTXT)
	m.Additionals = nil
	q := pack(t, m)
	m.Response = true
	m.Answers = []dns.Resource{{Header: dns.ResourceHeader{Name: m.Questions[0].Name, Class: dns.ClassINET, TTL: 900}, Body: &dns.TXTResource{TXT: []string{"answer"}}}}
	wire := pack(t, m)
	for i := range len(wire) {
		if capTTLs(bytes.Clone(wire[:i]), m.ID) {
			t.Fatalf("accepted %d of %d bytes", i, len(wire))
		}
	}
	if capTTLs(q, m.ID) || capTTLs(wire, m.ID+1) {
		t.Fatal("accepted a query or mismatched ID as a response")
	}
	for _, bad := range []byte{0x40, 0x80, 0xbf} {
		b := bytes.Clone(wire)
		b[12] = bad
		if capTTLs(b, m.ID) {
			t.Fatalf("accepted reserved label type %x", bad)
		}
	}
	for i := range len(q) {
		if _, ok := parseQuery(q[:i]); ok {
			t.Fatalf("accepted truncated question at %d", i)
		}
	}
	m.Questions = append(m.Questions, m.Questions[0])
	m.Response = false
	if _, ok := parseQuery(pack(t, m)); ok {
		t.Error("classified multi-question packet")
	}
	if _, ok := parseQuery(wire); ok {
		t.Error("classified a response")
	}
}

func FuzzWire(f *testing.F) {
	q := request("probe.example", dns.TypeA)
	f.Add(pack(f, q))
	q.Response = true
	f.Add(pack(f, q))
	f.Fuzz(func(t *testing.T, wire []byte) {
		if q, ok := parseQuery(wire); ok {
			unpack(t, q.negative(dns.RCodeNameError))
		}
		if len(wire) >= 2 {
			capTTLs(bytes.Clone(wire), binary.BigEndian.Uint16(wire))
		}
	})
}
