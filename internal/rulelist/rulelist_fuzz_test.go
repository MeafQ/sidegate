package rulelist

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"net/netip"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/klauspost/compress/zstd"
)

const fuzzDeadline = 5 * time.Second

var fuzzZstdEncPool = sync.Pool{
	New: func() any {
		enc, err := zstd.NewWriter(nil, zstd.WithEncoderConcurrency(1))
		if err != nil {
			panic(err)
		}
		return enc
	},
}

func fuzzEncodeZstd(src []byte) []byte {
	enc := fuzzZstdEncPool.Get().(*zstd.Encoder)
	defer fuzzZstdEncPool.Put(enc)
	return enc.EncodeAll(src, nil)
}

func assertParsedInvariants(t *testing.T, p Parsed) {
	t.Helper()
	total := len(p.Domains) + len(p.IPs)
	if total == 0 {
		t.Fatalf("returned empty Parsed without error: %+v", p)
	}
	if total > MaxEntries {
		t.Fatalf("entry count %d > MaxEntries (%d)", total, MaxEntries)
	}
	if p.Digest == "" {
		t.Fatalf("empty Digest on non-empty Parsed")
	}
	if !slices.IsSorted(p.Domains) {
		t.Fatalf("Domains not sorted")
	}
	if !slices.IsSorted(p.IPs) {
		t.Fatalf("IPs not sorted")
	}
	var prev string
	for i, d := range p.Domains {
		if i > 0 && d == prev {
			t.Fatalf("duplicate domain %q", d)
		}
		prev = d
		if !strings.HasPrefix(d, "domain:") && !strings.HasPrefix(d, "full:") {
			t.Fatalf("domain entry %q missing canonical prefix", d)
		}
		if !Canonical(d) {
			t.Fatalf("emitted domain %q fails Canonical", d)
		}
	}
	prev = ""
	for i, ip := range p.IPs {
		if i > 0 && ip == prev {
			t.Fatalf("duplicate IP %q", ip)
		}
		prev = ip
		if !Canonical(ip) {
			t.Fatalf("emitted IP %q fails Canonical", ip)
		}
		pre, err := netip.ParsePrefix(ip)
		if err != nil {
			t.Fatalf("emitted IP %q invalid prefix: %v", ip, err)
		}
		if !pre.Addr().Is4() {
			t.Fatalf("emitted IP %q is not IPv4", ip)
		}
		if pre != pre.Masked() {
			t.Fatalf("emitted IP %q is not masked (%s)", ip, pre.Masked())
		}
		if slices.ContainsFunc(unroutable, pre.Overlaps) {
			t.Fatalf("emitted IP %q overlaps unroutable range", ip)
		}
	}
}

func assertDeadlineHonored(t *testing.T, start time.Time) {
	t.Helper()
	if elapsed := time.Since(start); elapsed > fuzzDeadline+time.Second {
		t.Fatalf("operation took %v, exceeding %v deadline", elapsed, fuzzDeadline)
	}
}

func FuzzSRSInner(f *testing.F) {
	// Seed valid uncompressed SRS payloads covering default, domains, IPs, conditional, inverted, logical.
	seedRule1 := srsDefault(false, func(b *bytes.Buffer) {
		b.WriteByte(srsDomain)
		srsTrie(b, "legacy.example", "\r.legacy.example", "\nmodern.example", "\nyoutube", "only.example.net")
		srsRanges(b, srsIPCIDR, [2]string{"1.1.1.0", "1.1.2.255"}, [2]string{"10.0.0.0", "10.255.255.255"}, [2]string{"2001:db8::", "2001:db8::ffff"})
		srsStringItem(b, srsDomainKeyword, "kw1")
		srsStringItem(b, srsDomainRegex, "^re$")
	})
	seedRuleCond := srsDefault(false, func(b *bytes.Buffer) {
		b.WriteByte(srsDomain)
		srsTrie(b, "cond.example")
		b.WriteByte(srsPort)
		uvarint(b, 1)
		b.Write([]byte{1, 187})
	})
	seedRuleInv := srsDefault(true, func(b *bytes.Buffer) {
		b.WriteByte(srsDomain)
		srsTrie(b, "inv.example")
	})
	seedRuleLog := srsLogical(seedRule1, seedRuleCond)

	pack := func(rules ...[]byte) []byte {
		var raw bytes.Buffer
		uvarint(&raw, uint64(len(rules)))
		for _, r := range rules {
			raw.Write(r)
		}
		return raw.Bytes()
	}

	f.Add(pack(seedRule1), uint8(0))
	f.Add(pack(seedRule1, seedRuleCond, seedRuleInv, seedRuleLog), uint8(2))
	f.Add(pack(srsDefault(false, func(b *bytes.Buffer) {
		b.WriteByte(srsAdGuardDomain)
		srsTrie(b, "ad.example")
		b.WriteByte(srsNetworkIsExpensive)
	})), uint8(1))
	f.Add([]byte{0}, uint8(0))
	f.Add([]byte{1, 0, srsItemFinal, 0}, uint8(2))

	f.Fuzz(func(t *testing.T, inner []byte, ver uint8) {
		if len(inner) > 256<<10 {
			return
		}
		z := zlibbed(inner)
		text := srsMagic + string([]byte{1 + ver%3}) + string(z)
		ctx, cancel := context.WithTimeout(context.Background(), fuzzDeadline)
		defer cancel()
		start := time.Now()
		p, err := parse(ctx, text, false)
		assertDeadlineHonored(t, start)
		if err == nil {
			assertParsedInvariants(t, p)
		}
	})
}

func FuzzSRSRaw(f *testing.F) {
	okRule := srsDefault(false, func(b *bytes.Buffer) {
		b.WriteByte(srsDomain)
		srsTrie(b, "\nexample.com")
	})
	validV3 := srsFile(3, okRule)
	f.Add([]byte(validV3[4:]))
	f.Add([]byte("not zlib"))
	f.Add([]byte{0x78, 0x9c, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01})
	f.Add([]byte{})

	f.Fuzz(func(t *testing.T, data []byte) {
		if len(data) > 256<<10 {
			return
		}
		ctx, cancel := context.WithTimeout(context.Background(), fuzzDeadline)
		defer cancel()
		start := time.Now()
		p, err := decodeSRS(ctx, "SRS\x03"+string(data))
		assertDeadlineHonored(t, start)
		if err == nil {
			assertParsedInvariants(t, p)
		}
		// Versions 1-3 via parse, and confirm versions 4-5 always fail closed.
		for _, v := range []byte{1, 4, 5} {
			s := "SRS" + string([]byte{v}) + string(data)
			ctx2, cancel2 := context.WithTimeout(context.Background(), fuzzDeadline)
			start2 := time.Now()
			p2, err2 := parse(ctx2, s, false)
			cancel2()
			assertDeadlineHonored(t, start2)
			if v >= 4 {
				if err2 == nil {
					t.Fatalf("SRS version %d parsed without error: %+v", v, p2)
				}
				if !errors.Is(err2, ErrBinaryFormat) && !errors.Is(err2, ErrTooLarge) {
					t.Fatalf("SRS version %d returned unexpected error %v (want ErrBinaryFormat/ErrTooLarge)", v, err2)
				}
			} else if err2 == nil {
				assertParsedInvariants(t, p2)
			}
		}
	})
}

func FuzzMRSInner(f *testing.F) {
	// Valid domain MRS inner payload.
	domBuf := mrsHeader(mrsDomain, 3)
	domTrie := louds([]string{"example.com", "+.example.com", "*.wild.example", "only.example.net"})
	for _, words := range [][]uint64{domTrie.leaves, domTrie.labelBitmap} {
		u64(domBuf, uint64(len(words)))
		_ = binary.Write(domBuf, binary.BigEndian, words)
	}
	u64(domBuf, uint64(len(domTrie.labels)))
	domBuf.Write(domTrie.labels)

	// Valid IP-CIDR MRS inner payload.
	ipBuf := mrsHeader(mrsIPCIDR, 3)
	u64(ipBuf, 3)
	for _, rr := range [][2]string{
		{"1.1.1.0", "1.1.2.255"},
		{"10.0.0.0", "10.0.0.255"},
		{"::ffff:8.8.8.8", "::ffff:8.8.8.8"},
	} {
		for _, a := range rr {
			addr := netip.MustParseAddr(a).As16()
			ipBuf.Write(addr[:])
		}
	}

	f.Add(domBuf.Bytes())
	f.Add(ipBuf.Bytes())
	f.Add([]byte("MRS\x01\x00"))
	f.Add([]byte("MRS\x01\x01"))
	f.Add([]byte{})

	f.Fuzz(func(t *testing.T, inner []byte) {
		if len(inner) > 256<<10 {
			return
		}
		z := fuzzEncodeZstd(inner)
		ctx, cancel := context.WithTimeout(context.Background(), fuzzDeadline)
		defer cancel()
		start := time.Now()
		p, err := decodeMRS(ctx, string(z))
		assertDeadlineHonored(t, start)
		if err == nil {
			assertParsedInvariants(t, p)
		}
	})
}

func FuzzMRSRaw(f *testing.F) {
	validDom := mrsDomains("example.com", "+.example.com")
	validIP := mrsIPs([2]string{"1.1.1.1", "1.1.1.1"})
	f.Add([]byte(validDom[len(zstdMagic):]))
	f.Add([]byte(validIP[len(zstdMagic):]))
	f.Add([]byte("junk"))
	f.Add([]byte{})

	f.Fuzz(func(t *testing.T, data []byte) {
		if len(data) > 256<<10 {
			return
		}
		raw := zstdMagic + string(data)
		ctx, cancel := context.WithTimeout(context.Background(), fuzzDeadline)
		defer cancel()
		start := time.Now()
		p, err := decodeMRS(ctx, raw)
		assertDeadlineHonored(t, start)
		if err == nil {
			assertParsedInvariants(t, p)
		}
	})
}

func bytesToWords(b []byte) []uint64 {
	n := len(b) / 8
	if n == 0 {
		return nil
	}
	out := make([]uint64, n)
	for i := range n {
		out[i] = binary.BigEndian.Uint64(b[i*8:])
	}
	return out
}

func wordsToBytes(w []uint64) []byte {
	out := make([]byte, len(w)*8)
	for i, v := range w {
		binary.BigEndian.PutUint64(out[i*8:], v)
	}
	return out
}

func FuzzTrieKeys(f *testing.F) {
	t1 := louds([]string{"a", "ab", "abc", "\nexample.com", "\r.example.com", "example.com"})
	f.Add(wordsToBytes(t1.leaves), wordsToBytes(t1.labelBitmap), t1.labels)
	t2 := louds([]string{"+.test.example", "test.example", "*.wild.example"})
	f.Add(wordsToBytes(t2.leaves), wordsToBytes(t2.labelBitmap), t2.labels)
	f.Add([]byte{}, []byte{0, 0, 0, 0, 0, 0, 0, 0}, []byte("abcd"))
	f.Add([]byte{0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff}, []byte{0, 0, 0, 0, 0, 0, 0, 0x02}, []byte{'a'})

	f.Fuzz(func(t *testing.T, leaves, bitmap, labels []byte) {
		if len(leaves) > 64<<10 || len(bitmap) > 64<<10 || len(labels) > 64<<10 {
			return
		}
		tr := trie{
			leaves:      bytesToWords(leaves),
			labelBitmap: bytesToWords(bitmap),
			labels:      labels,
		}
		start := time.Now()
		visited := 0
		err := tr.keys(func(k string) error {
			visited++
			if len(k) > maxDepth {
				t.Fatalf("emitted key len %d > maxDepth (%d)", len(k), maxDepth)
			}
			if visited > len(labels)+2 {
				t.Fatalf("visited %d keys > labels+2 (%d): cycle or non-tree blowup", visited, len(labels)+2)
			}
			return nil
		})
		_ = err
		assertDeadlineHonored(t, start)
	})
}

func FuzzGeoDat(f *testing.F) {
	f.Add(sites(), "youtube")
	f.Add(sites(), "missing")
	f.Add(ips(), "cn")
	f.Add(ips(), "inverted")
	f.Add(bundleOf(geoIP("inv", true, "0.0.0.0/0", "1.1.1.0/24")), "inv")
	f.Add(pbLen(1, pbLen(1, []byte("empty"))), "empty")
	f.Add([]byte("example.com\n1.1.1.1\n"), "example")
	f.Add([]byte{}, "")

	f.Fuzz(func(t *testing.T, data []byte, tag string) {
		if len(data) > 256<<10 {
			return
		}
		_ = IsGeoDat(data[:min(len(data), headBytes)], len(data) <= headBytes)

		ctx1, cancel1 := context.WithTimeout(context.Background(), fuzzDeadline)
		start1 := time.Now()
		_, _ = InspectGeoDat(ctx1, bytes.NewReader(data))
		cancel1()
		assertDeadlineHonored(t, start1)

		ctx2, cancel2 := context.WithTimeout(context.Background(), fuzzDeadline)
		start2 := time.Now()
		p, err := ParseGeoDat(ctx2, bytes.NewReader(data), []string{tag})
		cancel2()
		assertDeadlineHonored(t, start2)
		if err == nil {
			assertParsedInvariants(t, p)
		}
	})
}

func FuzzParseText(f *testing.F) {
	seeds := []struct {
		text   string
		strict bool
	}{
		{"example.com\n1.1.1.1\n", true},
		{"example.com\n1.1.1.1\n", false},
		{"\xef\xbb\xbfpayload:\n  - '+.clash.example'\n  - 'DOMAIN,exact.example,DIRECT'\n  - 'IP-CIDR,8.8.8.0/24,no-resolve'\n", true},
		{"||adguard.example^\n0.0.0.0 ads.example\n127.0.0.1 localhost tracked.example\n", false},
		{`{"version":2,"rules":[{"domain":"one.example","domain_suffix":[".two.example"],"ip_cidr":["1.1.1.0/24"]}]}`, true},
		{`{"version":2,"rules":[{"domain":"one.example","port":443},{"invert":true,"domain":["skip.example"]}]}`, false},
		{`{"version":2,"rules":[{"domain":"a.example"}],"DirectSites":["b.example"]}`, false},
		{"happ://routing/onadd/eyJEaXJlY3RTaXRlcyI6WyJleGFtcGxlLmNvbSJdfQ==", false},
		{"SRS\x04invalid", false},
		{string(sites()), false},
		{"", false},
	}
	for _, s := range seeds {
		f.Add(s.text, s.strict)
	}
	f.Fuzz(func(t *testing.T, text string, strict bool) {
		if len(text) > 256<<10 {
			return
		}
		ctx, cancel := context.WithTimeout(context.Background(), fuzzDeadline)
		defer cancel()
		start := time.Now()
		p, err := parse(ctx, text, strict)
		assertDeadlineHonored(t, start)
		if err == nil {
			assertParsedInvariants(t, p)
		}
	})
}

func FuzzParseProfile(f *testing.F) {
	for _, path := range []string{
		"testdata/roscomvpn/happ_default.json",
		"testdata/roscomvpn/incy_default.json",
		"testdata/roscomvpn/happ_default.deeplink",
	} {
		if raw, err := os.ReadFile(path); err == nil {
			f.Add(string(raw))
		}
	}
	f.Add(`{"Name":"p","GlobalProxy":true,"RouteOrder":"direct-proxy-block","DirectSites":["geosite:cn","example.com","full:www.example.com"],"DirectIp":["geoip:cn","1.1.1.0/24","10.0.0.0/8"]}`)
	f.Add(`{"rules":[{"domain":"a.example"}],"DirectSites":["b.example"]}`)
	f.Add(`{"DirectSites":"not-an-array"}`)
	f.Add(`{"DirectSites":[]}`)
	f.Add(`{}`)
	f.Add(`incy://routing/onadd/invalid!!!`)

	f.Fuzz(func(t *testing.T, text string) {
		if len(text) > 128<<10 {
			return
		}
		start := time.Now()
		p1, err1 := ParseProfile(text)
		assertDeadlineHonored(t, start)
		if err1 == nil {
			if p1.Fingerprint == "" {
				t.Fatalf("ParseProfile succeeded with empty fingerprint")
			}
			for _, spec := range p1.Buckets {
				for _, tag := range spec.Tags {
					if !ValidTag(tag) || strings.HasPrefix(tag, "!") {
						t.Fatalf("ParseProfile emitted invalid tag %q", tag)
					}
				}
			}
		}

		start2 := time.Now()
		p2, err2 := servedProfile(text)
		assertDeadlineHonored(t, start2)
		if err2 == nil {
			if p2.Fingerprint == "" {
				t.Fatalf("servedProfile succeeded with empty fingerprint")
			}
			for _, spec := range p2.Buckets {
				for _, tag := range spec.Tags {
					if !ValidTag(tag) || strings.HasPrefix(tag, "!") {
						t.Fatalf("servedProfile emitted invalid tag %q", tag)
					}
				}
			}
		}
	})
}
