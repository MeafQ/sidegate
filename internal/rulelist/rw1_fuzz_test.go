package rulelist

// RW1 probe for Wave 2 claim W05: does the "lists" actor's parser have a panic trigger of its own,
// independent of the Clash YAML one (C30)? These fuzz the bodies the lists actor decodes, wrapped the
// way a served file is: a .srs's zlib body, a .mrs's zstd body, plain text and JSON, and a geosite
// bundle. The seeds alone run as part of a plain go test.

import (
	"bytes"
	"context"
	"encoding/binary"
	"testing"
)

func rw1MRSBody(keys ...string) []byte {
	b := mrsHeader(mrsDomain, len(keys))
	t := louds(keys)
	for _, words := range [][]uint64{t.leaves, t.labelBitmap} {
		u64(b, uint64(len(words)))
		binary.Write(b, binary.BigEndian, words)
	}
	u64(b, uint64(len(t.labels)))
	b.Write(t.labels)
	return b.Bytes()
}

func FuzzRW1CompiledRuleSets(f *testing.F) {
	f.Add(byte(0), rw1MRSBody("example.com", "a.example.org"))
	var srs bytes.Buffer
	uvarint(&srs, 1)
	srs.Write(srsDefault(false, func(b *bytes.Buffer) { srsStringItem(b, 2, "example.com") }))
	f.Add(byte(1), srs.Bytes())
	f.Add(byte(2), srs.Bytes())
	f.Fuzz(func(t *testing.T, kind byte, body []byte) {
		if len(body) > 4096 {
			return
		}
		var text string
		if kind%2 == 0 {
			text = zstdded(body)
		} else {
			text = "SRS" + string([]byte{1 + kind%3}) + string(zlibbed(body))
		}
		_, _ = parse(context.Background(), text, false)
	})
}

func FuzzRW1TextAndJSON(f *testing.F) {
	f.Add("0.0.0.0 a.example b.example\nDOMAIN-SUFFIX,c.example\n")
	f.Add(`{"version":2,"rules":[{"domain_suffix":["a.example"],"ip_cidr":["1.2.3.0/24"]}]}`)
	f.Add(`{"Name":"p","BlockSites":["geosite:x"],"DirectIp":["1.1.1.1"]}`)
	f.Add("payload:\n  - '+.a.example'\n  - 'IP-CIDR,1.1.1.0/24'\n")
	f.Fuzz(func(t *testing.T, text string) {
		if len(text) > 4096 {
			return
		}
		_, _ = parse(context.Background(), text, false)
		_, _ = servedProfile(text)
	})
}

func FuzzRW1GeoDat(f *testing.F) {
	f.Add([]byte{0x0a, 0x0c, 0x0a, 0x02, 't', '1', 0x12, 0x06, 0x08, 0x02, 0x12, 0x02, 'a', 'b'})
	f.Fuzz(func(t *testing.T, body []byte) {
		if len(body) > 4096 {
			return
		}
		_, _ = InspectGeoDat(context.Background(), bytes.NewReader(body))
		_, _ = ParseGeoDat(context.Background(), bytes.NewReader(body), []string{"t1", "T1"})
	})
}
