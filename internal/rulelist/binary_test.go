package rulelist

import (
	"bytes"
	"compress/zlib"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"net/http"
	"net/netip"
	"slices"
	"strings"
	"testing"

	"github.com/klauspost/compress/zstd"

	"sidegate/internal/domain"
	"sidegate/internal/fetch"
)

// louds encodes keys as the succinct set sing-box and Mihomo both store, each key reversed as theirs
// are: nodes breadth-first, a 0 per edge and a 1 per node in the bitmap, the edges' labels in order.
func louds(keys []string) trie {
	type node struct {
		children map[byte]*node
		leaf     bool
	}
	root := &node{children: map[byte]*node{}}
	for _, k := range keys {
		n := root
		for i := len(k) - 1; i >= 0; i-- {
			next, ok := n.children[k[i]]
			if !ok {
				next = &node{children: map[byte]*node{}}
				n.children[k[i]] = next
			}
			n = next
		}
		n.leaf = true
	}
	var t trie
	bit := 0
	set := func(bm *[]uint64, i int) {
		for len(*bm) <= i>>6 {
			*bm = append(*bm, 0)
		}
		(*bm)[i>>6] |= 1 << uint(i&63)
	}
	grow := func(bm *[]uint64, i int) {
		for len(*bm) <= i>>6 {
			*bm = append(*bm, 0)
		}
	}
	queue := []*node{root}
	for id := 0; id < len(queue); id++ {
		n := queue[id]
		if n.leaf {
			set(&t.leaves, id)
		}
		labels := make([]byte, 0, len(n.children))
		for c := range n.children {
			labels = append(labels, c)
		}
		slices.Sort(labels)
		for _, c := range labels {
			grow(&t.labelBitmap, bit)
			bit++
			t.labels = append(t.labels, c)
			queue = append(queue, n.children[c])
		}
		set(&t.labelBitmap, bit)
		bit++
	}
	grow(&t.leaves, len(queue))
	return t
}

func uvarint(b *bytes.Buffer, v uint64) { b.Write(binary.AppendUvarint(nil, v)) }

func u64(b *bytes.Buffer, v uint64) { binary.Write(b, binary.BigEndian, v) }

// srsTrie writes a domain item's succinct set as sing-box does.
func srsTrie(b *bytes.Buffer, keys ...string) {
	t := louds(keys)
	b.WriteByte(0)
	for _, words := range [][]uint64{t.leaves, t.labelBitmap} {
		uvarint(b, uint64(len(words)))
		binary.Write(b, binary.BigEndian, words)
	}
	uvarint(b, uint64(len(t.labels)))
	b.Write(t.labels)
}

func srsStringItem(b *bytes.Buffer, item byte, values ...string) {
	b.WriteByte(item)
	uvarint(b, uint64(len(values)))
	for _, v := range values {
		uvarint(b, uint64(len(v)))
		b.WriteString(v)
	}
}

func srsRanges(b *bytes.Buffer, item byte, ranges ...[2]string) {
	b.WriteByte(item)
	b.WriteByte(1)
	u64(b, uint64(len(ranges)))
	for _, rr := range ranges {
		for _, a := range rr {
			addr := netip.MustParseAddr(a).AsSlice()
			uvarint(b, uint64(len(addr)))
			b.Write(addr)
		}
	}
}

// srsDefault is a default rule of the items write writes.
func srsDefault(invert bool, write func(*bytes.Buffer)) []byte {
	var b bytes.Buffer
	b.WriteByte(0)
	write(&b)
	b.WriteByte(srsItemFinal)
	b.WriteByte(map[bool]byte{false: 0, true: 1}[invert])
	return b.Bytes()
}

func srsLogical(rules ...[]byte) []byte {
	var b bytes.Buffer
	b.WriteByte(1)
	b.WriteByte(0)
	uvarint(&b, uint64(len(rules)))
	for _, r := range rules {
		b.Write(r)
	}
	b.WriteByte(0)
	return b.Bytes()
}

func zlibbed(raw []byte) []byte {
	var z bytes.Buffer
	w := zlib.NewWriter(&z)
	w.Write(raw)
	w.Close()
	return z.Bytes()
}

func srsFile(version byte, rules ...[]byte) string {
	var raw bytes.Buffer
	uvarint(&raw, uint64(len(rules)))
	for _, r := range rules {
		raw.Write(r)
	}
	return "SRS" + string([]byte{version}) + string(zlibbed(raw.Bytes()))
}

func zstdded(raw []byte) string {
	enc, err := zstd.NewWriter(nil)
	if err != nil {
		panic(err)
	}
	defer enc.Close()
	return string(enc.EncodeAll(raw, nil))
}

func mrsHeader(behavior byte, count int) *bytes.Buffer {
	var b bytes.Buffer
	b.WriteString(mrsMagic)
	b.WriteByte(behavior)
	u64(&b, uint64(count))
	u64(&b, 0)
	b.WriteByte(1)
	return &b
}

func mrsDomains(keys ...string) string {
	b := mrsHeader(mrsDomain, len(keys))
	t := louds(keys)
	for _, words := range [][]uint64{t.leaves, t.labelBitmap} {
		u64(b, uint64(len(words)))
		binary.Write(b, binary.BigEndian, words)
	}
	u64(b, uint64(len(t.labels)))
	b.Write(t.labels)
	return zstdded(b.Bytes())
}

func mrsIPs(ranges ...[2]string) string {
	b := mrsHeader(mrsIPCIDR, len(ranges))
	u64(b, uint64(len(ranges)))
	for _, rr := range ranges {
		for _, a := range rr {
			addr := netip.MustParseAddr(a).As16()
			b.Write(addr[:])
		}
	}
	return zstdded(b.Bytes())
}

// skips is what a list skipped, by why.
func skips(ipv6, pattern, invalid int) domain.Skipped {
	return domain.Skipped{IPv6: ipv6, Pattern: pattern, Invalid: invalid}
}

func wantParsed(t *testing.T, name, text string, domains, ips []string, skipped domain.Skipped) {
	t.Helper()
	p, err := Parse(text, false)
	if err != nil || !slices.Equal(p.Domains, domains) || !slices.Equal(p.IPs, ips) || p.Skipped != skipped {
		t.Errorf("%s: %+v, %v; want domains %q, IPs %q, %+v skipped", name, p, err, domains, ips, skipped)
	}
	if _, err := Parse(text, true); !errors.Is(err, ErrBinaryFormat) {
		t.Errorf("%s pasted: %v, want ErrBinaryFormat", name, err)
	}
}

func TestTheTrieWalkReadsBackEveryKey(t *testing.T) {
	keys := []string{"a", "ab", "abc", "b", "\nexample.com", "\r.example.com", "example.com", "x.y.z"}
	var got []string
	if err := louds(keys).keys(func(k string) error { got = append(got, k); return nil }); err != nil {
		t.Fatal(err)
	}
	slices.Sort(got)
	want := slices.Sorted(slices.Values(keys))
	if !slices.Equal(got, want) {
		t.Errorf("walked %q, want %q", got, want)
	}
}

func TestAMalformedTrieIsRefused(t *testing.T) {
	good := louds([]string{"example.com", "other.example"})
	for name, tr := range map[string]trie{
		"no terminator": {labelBitmap: []uint64{0}, labels: []byte("abcdefgh")},
		"short labels":  {leaves: good.leaves, labelBitmap: good.labelBitmap, labels: good.labels[:3]},
		"no labels":     {labelBitmap: []uint64{0b10}},
	} {
		if err := tr.keys(func(string) error { return nil }); !errors.Is(err, ErrBinaryFormat) {
			t.Errorf("%s: %v, want ErrBinaryFormat", name, err)
		}
	}
	deep := strings.Repeat("a", maxDepth+1)
	if err := louds([]string{deep}).keys(func(string) error { return nil }); !errors.Is(err, ErrBinaryFormat) {
		t.Errorf("a key past the depth cap: %v", err)
	}
}

func TestARangeIsCoveredByItsLeastPrefixes(t *testing.T) {
	for _, c := range []struct {
		from, to string
		want     []string
	}{
		{"8.8.8.8", "8.8.8.8", []string{"8.8.8.8/32"}},
		{"1.1.1.0", "1.1.2.255", []string{"1.1.1.0/24", "1.1.2.0/24"}},
		{"9.9.9.1", "9.9.9.6", []string{"9.9.9.1/32", "9.9.9.2/31", "9.9.9.4/31", "9.9.9.6/32"}},
		{"0.0.0.0", "255.255.255.255", []string{"0.0.0.0/0"}},
		{"255.255.255.254", "255.255.255.255", []string{"255.255.255.254/31"}},
	} {
		var got []string
		for _, p := range coverRange(netip.MustParseAddr(c.from), netip.MustParseAddr(c.to)) {
			got = append(got, p.String())
		}
		if !slices.Equal(got, c.want) {
			t.Errorf("%s-%s: %v, want %v", c.from, c.to, got, c.want)
		}
	}
}

func TestASingBoxRuleSetIsRead(t *testing.T) {
	for _, version := range []byte{1, 2, 3} {
		text := srsFile(version,
			srsDefault(false, func(b *bytes.Buffer) {
				b.WriteByte(srsDomain)
				// sing-box 1.9's legacy suffix is the name and "\r." before it; 1.10's is "\n" before it.
				srsTrie(b, "legacy.example", "\r.legacy.example", "\nmodern.example", "\nyoutube", "\r.xbox", "only.example.net", "\nbad_label.example", "single")
				srsRanges(b, srsIPCIDR, [2]string{"1.1.1.0", "1.1.2.255"}, [2]string{"9.9.9.1", "9.9.9.6"},
					[2]string{"10.0.0.0", "10.255.255.255"}, [2]string{"2001:db8::", "2001:db8::ffff"})
				srsStringItem(b, srsDomainKeyword, "kw1", "kw2")
				srsStringItem(b, srsDomainRegex, "^re$")
			}),
		)
		wantParsed(t, fmt.Sprintf("v%d", version), text,
			[]string{"domain:legacy.example", "domain:modern.example", "domain:youtube", "full:only.example.net"},
			[]string{"1.1.1.0/24", "1.1.2.0/24", "9.9.9.1/32", "9.9.9.2/31", "9.9.9.4/31", "9.9.9.6/32"},
			// The IPv6 range; keywords and regex; the private range, the bad suffix, the names below xbox
			// without xbox, the dotless exact name.
			skips(1, 3, 4))
	}
}

// A rule whose other items are conditions, or that is inverted or logical, is skipped whole: its
// domains and IPs match only under what no entry carries.
func TestASingBoxConditionalRuleIsNeverBroadened(t *testing.T) {
	cond := func(b *bytes.Buffer) {
		b.WriteByte(srsDomain)
		srsTrie(b, "cond.example")
		srsRanges(b, srsIPCIDR, [2]string{"9.9.9.0", "9.9.9.255"})
	}
	ok := srsDefault(false, func(b *bytes.Buffer) { b.WriteByte(srsDomain); srsTrie(b, "ok.example") })
	for name, rule := range map[string][]byte{
		"inverted": srsDefault(true, cond),
		"port": srsDefault(false, func(b *bytes.Buffer) {
			cond(b)
			b.WriteByte(srsPort)
			uvarint(b, 1)
			b.Write([]byte{1, 187})
		}),
		"query type": srsDefault(false, func(b *bytes.Buffer) {
			b.WriteByte(srsQueryType)
			uvarint(b, 1)
			b.Write([]byte{0, 1})
			cond(b)
		}),
		"network":        srsDefault(false, func(b *bytes.Buffer) { cond(b); srsStringItem(b, srsNetwork, "udp") }),
		"process name":   srsDefault(false, func(b *bytes.Buffer) { cond(b); srsStringItem(b, srsProcessName, "curl") }),
		"port range":     srsDefault(false, func(b *bytes.Buffer) { cond(b); srsStringItem(b, srsPortRange, "1000:2000") }),
		"wifi ssid":      srsDefault(false, func(b *bytes.Buffer) { cond(b); srsStringItem(b, srsWIFISSID, "home") }),
		"source ip cidr": srsDefault(false, func(b *bytes.Buffer) { cond(b); srsRanges(b, srsSourceIPCIDR, [2]string{"1.2.3.0", "1.2.3.255"}) }),
		"network type": srsDefault(false, func(b *bytes.Buffer) {
			cond(b)
			b.WriteByte(srsNetworkType)
			uvarint(b, 1)
			b.WriteByte(1)
		}),
		"expensive network": srsDefault(false, func(b *bytes.Buffer) { cond(b); b.WriteByte(srsNetworkIsExpensive) }),
		"logical":           srsLogical(srsDefault(false, cond), srsDefault(false, func(b *bytes.Buffer) { srsStringItem(b, srsProcessName, "curl") })),
		"nested logical":    srsLogical(srsLogical(srsDefault(false, cond))),
	} {
		wantParsed(t, name, srsFile(3, ok, rule), []string{"full:ok.example"}, nil, skips(0, 0, 1))
	}
}

func TestAMalformedSingBoxRuleSetIsRefused(t *testing.T) {
	ok := srsDefault(false, func(b *bytes.Buffer) { b.WriteByte(srsDomain); srsTrie(b, "ok.example") })
	whole := srsFile(3, ok)
	deep := ok
	for range maxLogicalDepth + 1 {
		deep = srsLogical(deep)
	}
	for name, text := range map[string]string{
		"not zlib":              "SRS\x03not zlib at all",
		"truncated stream":      whole[:len(whole)-6],
		"version 4":             "SRS\x04" + whole[4:],
		"an unknown item":       srsFile(3, srsDefault(false, func(b *bytes.Buffer) { b.WriteByte(0x42) })),
		"an unknown rule":       srsFile(3, []byte{7}),
		"rules missing":         "SRS\x03" + string(zlibbed([]byte{3, 0, srsItemFinal, 0})),
		"a trie version":        srsFile(3, srsDefault(false, func(b *bytes.Buffer) { b.WriteByte(srsDomain); b.WriteByte(1) })),
		"an ip set version":     srsFile(3, srsDefault(false, func(b *bytes.Buffer) { b.WriteByte(srsIPCIDR); b.WriteByte(2) })),
		"a huge length":         srsFile(3, srsDefault(false, func(b *bytes.Buffer) { b.WriteByte(srsDomain); b.WriteByte(0); uvarint(b, 1<<60) })),
		"a wrapping port count": srsFile(3, srsDefault(false, func(b *bytes.Buffer) { b.WriteByte(srsPort); uvarint(b, 1<<63) })),
		"a bad address":         "SRS\x03" + string(zlibbed([]byte{1, 0, srsIPCIDR, 1, 0, 0, 0, 0, 0, 0, 0, 1, 3, 1, 2, 3, 3, 1, 2, 3, srsItemFinal, 0})),
		"nested too deep":       srsFile(3, deep),
	} {
		if _, err := Parse(text, false); !errors.Is(err, ErrBinaryFormat) {
			t.Errorf("%s: %v, want ErrBinaryFormat", name, err)
		}
	}
}

func TestAMihomoDomainSetFoldsEachNameAndItsSuffix(t *testing.T) {
	wantParsed(t, "domains", mrsDomains("example.com", "+.example.com", "youtube", "+.youtube", "+.below.example", "*.wild.example",
		"only.example.net", "bad_key.example", "+.123", "single"),
		[]string{"domain:example.com", "domain:youtube", "full:only.example.net"}, nil, skips(0, 1, 4))
}

// Xray's domain: matches a name and every name below it, so it stands only for a name stored both exact
// and with the names below it. The names below one alone, or one label below it, would match the name
// itself as well, so each is skipped.
func TestABinaryWildcardOrBelowOnlyNameIsNeverBroadened(t *testing.T) {
	// Each list holds z.example too, so none is empty.
	srs := func(keys ...string) string {
		return srsFile(3, srsDefault(false, func(b *bytes.Buffer) { b.WriteByte(srsDomain); srsTrie(b, append(keys, "z.example")...) }))
	}
	mrs := func(keys ...string) string { return mrsDomains(append(keys, "z.example")...) }
	for _, c := range []struct {
		name, text string
		domains    []string
		skipped    domain.Skipped
	}{
		{"mrs one label below", mrs("*.wild.example"), nil, skips(0, 1, 0)},
		{"mrs below only", mrs("+.wild.example"), nil, skips(0, 0, 1)},
		{"mrs bare dot below only", mrs(".wild.example"), nil, skips(0, 0, 1)},
		{"mrs one label below beside the name", mrs("wild.example", "*.wild.example"), []string{"full:wild.example"}, skips(0, 1, 0)},
		{"mrs name and below", mrs("wild.example", "+.wild.example"), []string{"domain:wild.example"}, skips(0, 0, 0)},
		{"mrs exact only", mrs("exact.example"), []string{"full:exact.example"}, skips(0, 0, 0)},
		{"srs below only", srs("\r.wild.example"), nil, skips(0, 0, 1)},
		{"srs name and below", srs("wild.example", "\r.wild.example"), []string{"domain:wild.example"}, skips(0, 0, 0)},
		{"srs suffix and below", srs("\nwild.example", "\r.wild.example"), []string{"domain:wild.example"}, skips(0, 0, 0)},
		{"srs suffix", srs("\nwild.example"), []string{"domain:wild.example"}, skips(0, 0, 0)},
		{"srs any ending", srs("\rwild.example"), nil, skips(0, 1, 0)},
		{"srs exact only", srs("exact.example"), []string{"full:exact.example"}, skips(0, 0, 0)},
	} {
		wantParsed(t, c.name, c.text, append(c.domains, "full:z.example"), nil, c.skipped)
	}
}

// sing-box reads each item type of a default rule into one field, so a later item of a type replaces the
// earlier one, and only the last of each is kept.
func TestARepeatedSingBoxItemReplacesTheEarlierOne(t *testing.T) {
	text := srsFile(3, srsDefault(false, func(b *bytes.Buffer) {
		b.WriteByte(srsDomain)
		srsTrie(b, "first.example", "\nfirst-suffix.example")
		srsRanges(b, srsIPCIDR, [2]string{"1.1.1.0", "1.1.1.255"})
		srsStringItem(b, srsDomainKeyword, "kw1", "kw2", "kw3")
		b.WriteByte(srsDomain)
		srsTrie(b, "second.example")
		srsRanges(b, srsIPCIDR, [2]string{"9.9.9.9", "9.9.9.9"})
		srsStringItem(b, srsDomainKeyword, "kw4")
	}))
	wantParsed(t, "repeated", text, []string{"full:second.example"}, []string{"9.9.9.9/32"}, skips(0, 1, 0))

	zr, err := zlib.NewReader(strings.NewReader(text[4:]))
	if err != nil {
		t.Fatal(err)
	}
	raw, err := readCapped(context.Background(), zr)
	if err != nil {
		t.Fatal(err)
	}
	w := &wire{b: raw}
	w.uvarint()
	r, ok := w.srsRule(0)
	if !ok || w.err != nil || r.domains == nil || r.ipSet == nil || r.keywords != 1 {
		t.Fatalf("read %+v, %v, %v", r, ok, w.err)
	}
	var keys []string
	if err := r.domains.keys(func(k string) error { keys = append(keys, k); return nil }); err != nil || !slices.Equal(keys, []string{"second.example"}) {
		t.Errorf("the rule kept keys %q, %v; want only the last item's", keys, err)
	}
}

// A compiled IP set merges ranges that touch across unroutable space, so the unroutable part comes out
// before the range is covered: the public prefixes on either side stay.
func TestARangeAcrossUnroutableSpaceKeepsItsPublicPrefixes(t *testing.T) {
	for _, c := range []struct {
		name, from, to string
		ips            []string
		skipped        domain.Skipped
	}{
		{"around 10/8", "8.0.0.0", "11.255.255.255", []string{"11.0.0.0/8", "8.0.0.0/7"}, skips(0, 0, 1)},
		{"inside 10/8", "10.1.0.0", "10.2.255.255", nil, skips(0, 0, 1)},
		{"exactly 10/8", "10.0.0.0", "10.255.255.255", nil, skips(0, 0, 1)},
		{"exactly 198.18/15", "198.18.0.0", "198.19.255.255", nil, skips(0, 0, 1)},
		{"around 198.18/15", "198.17.255.255", "198.20.0.0", []string{"198.17.255.255/32", "198.20.0.0/32"}, skips(0, 0, 1)},
		{"from 172.16/12 to 192.168/16", "172.16.0.0", "192.168.255.255",
			[]string{"172.128.0.0/9", "172.32.0.0/11", "172.64.0.0/10", "173.0.0.0/8", "174.0.0.0/7", "176.0.0.0/4", "192.0.0.0/9", "192.128.0.0/11",
				"192.160.0.0/13"}, skips(0, 0, 1)},
		{"public only", "2.0.0.0", "2.255.255.255", []string{"2.0.0.0/8"}, skips(0, 0, 0)},
	} {
		// Each set holds 1.1.1.1 too, so none is empty.
		wantParsed(t, c.name, mrsIPs([2]string{"1.1.1.1", "1.1.1.1"}, [2]string{c.from, c.to}), nil, append([]string{"1.1.1.1/32"}, c.ips...), c.skipped)
	}

	p, err := Parse(mrsIPs([2]string{"0.0.0.0", "255.255.255.255"}), false)
	if err != nil || p.Skipped != skips(0, 0, 1) {
		t.Fatalf("the whole space: %+v, %v", p, err)
	}
	var covered uint64
	for _, s := range p.IPs {
		pre := netip.MustParsePrefix(s)
		if slices.ContainsFunc(unroutable, pre.Overlaps) {
			t.Errorf("the whole space kept %s, which is unroutable", s)
		}
		covered += 1 << (32 - pre.Bits())
	}
	var private uint64
	for _, u := range unroutable {
		private += 1 << (32 - u.Bits())
	}
	if covered != 1<<32-private {
		t.Errorf("the whole space covers %d addresses, want %d: everything public", covered, uint64(1<<32)-private)
	}
	for _, want := range []string{"1.0.0.0/8", "8.0.0.0/7", "11.0.0.0/8", "208.0.0.0/4"} {
		if !slices.Contains(p.IPs, want) {
			t.Errorf("the whole space lost %s", want)
		}
	}
}

func TestAMihomoIPSetIsRead(t *testing.T) {
	wantParsed(t, "ipcidr", mrsIPs([2]string{"1.1.1.0", "1.1.2.255"}, [2]string{"::ffff:8.8.8.8", "::ffff:8.8.8.8"},
		[2]string{"192.168.0.0", "192.168.255.255"}, [2]string{"2001:db8::", "2001:db8::ffff"}, [2]string{"9.9.9.9", "9.9.9.1"}),
		nil, []string{"1.1.1.0/24", "1.1.2.0/24", "8.8.8.8/32"}, skips(1, 0, 2))
}

func TestAMalformedMihomoRuleSetIsRefused(t *testing.T) {
	ips := func(b *bytes.Buffer) string { return zstdded(b.Bytes()) }
	classical := mrsHeader(2, 0)
	badMagic := mrsHeader(mrsDomain, 0)
	badMagic.Bytes()[3] = 2
	short := mrsHeader(mrsIPCIDR, 2)
	u64(short, 2)
	short.Write(make([]byte, 40))
	huge := mrsHeader(mrsDomain, 1)
	u64(huge, 1<<40)
	whole := mrsDomains("example.com")
	for name, text := range map[string]string{
		"not zstd":            "\x28\xb5\x2f\xfdjunk",
		"truncated":           whole[:len(whole)-4],
		"a classical set":     ips(classical),
		"an MRS version":      ips(badMagic),
		"a short range":       ips(short),
		"a huge length":       ips(huge),
		"no magic":            zstdded([]byte("payload:\n- example.com\n")),
		"a malformed trie":    zstdded(append(mrsHeader(mrsDomain, 1).Bytes(), 0, 0, 0, 0, 0, 0, 0, 0)),
		"a negative extra":    zstdded([]byte("MRS\x01\x00\x00\x00\x00\x00\x00\x00\x00\x01\xff\xff\xff\xff\xff\xff\xff\xff")),
		"a later set version": zstdded(append(bytes.TrimSuffix(mrsHeader(mrsDomain, 0).Bytes(), []byte{1}), 2)),
	} {
		if _, err := Parse(text, false); !errors.Is(err, ErrBinaryFormat) {
			t.Errorf("%s: %v, want ErrBinaryFormat", name, err)
		}
	}
}

func TestACompiledBombIsTooLarge(t *testing.T) {
	zeros := make([]byte, maxDecodedBinary+1)
	if _, err := Parse("SRS\x03"+string(zlibbed(zeros)), false); !errors.Is(err, ErrTooLarge) {
		t.Errorf("srs: %v, want ErrTooLarge", err)
	}
	if _, err := Parse(zstdded(zeros), false); !errors.Is(err, ErrTooLarge) {
		t.Errorf("mrs: %v, want ErrTooLarge", err)
	}
	// A single-segment frame declares its whole size up front, which the decoder refuses before reading.
	enc, err := zstd.NewWriter(nil, zstd.WithSingleSegment(true))
	if err != nil {
		t.Fatal(err)
	}
	frame := enc.EncodeAll(zeros, nil)
	enc.Close()
	if _, err := Parse(string(frame), false); !errors.Is(err, ErrTooLarge) {
		t.Errorf("mrs single segment: %v, want ErrTooLarge", err)
	}
}

// MaxEntries counts what a list routes: a name and its suffix fold into one entry first, and a range
// counts as the prefixes it covers.
func TestTheBinaryCaps(t *testing.T) {
	pairs := func(n int) string {
		keys := make([]string, 0, 2*n)
		for i := range n {
			keys = append(keys, fmt.Sprintf("h%d.example", i), fmt.Sprintf("+.h%d.example", i))
		}
		return mrsDomains(keys...)
	}
	if p, err := Parse(pairs(MaxEntries), false); err != nil || len(p.Domains) != MaxEntries {
		t.Errorf("folded to the cap: %d, %v", len(p.Domains), err)
	}
	if _, err := Parse(pairs(MaxEntries+1), false); !errors.Is(err, ErrTooManyEntries) {
		t.Errorf("folded past the cap: %v", err)
	}
	// Each range a.b.0.1 through a.b.255.254 covers 30 prefixes.
	ranges := func(n int) string {
		var out [][2]string
		for i := range n {
			a, b := 11+i/256, i%256
			out = append(out, [2]string{fmt.Sprintf("%d.%d.0.1", a, b), fmt.Sprintf("%d.%d.255.254", a, b)})
		}
		return mrsIPs(out...)
	}
	if p, err := Parse(ranges(MaxEntries/30), false); err != nil || len(p.IPs) != MaxEntries/30*30 {
		t.Errorf("ranges under the cap: %d, %v", len(p.IPs), err)
	}
	if _, err := Parse(ranges(MaxEntries/30+1), false); !errors.Is(err, ErrTooManyEntries) {
		t.Errorf("ranges whose prefixes pass the cap: %v", err)
	}
}

func TestAFetchedCompiledRuleSetIsRead(t *testing.T) {
	for name, body := range map[string]string{
		"srs": srsFile(3, srsDefault(false, func(b *bytes.Buffer) { b.WriteByte(srsDomain); srsTrie(b, "\nremote.example") })),
		"mrs": mrsDomains("remote.example", "+.remote.example"),
	} {
		f, srv := served(t, func(w http.ResponseWriter, _ *http.Request) { w.Write([]byte(body)) })
		got := readSingle(f, srv.URL, domain.FeedFetch{})
		if got.Outcome != fetch.Updated || !slices.Equal(got.Single.Domains, []string{"domain:remote.example"}) {
			t.Errorf("%s: %+v", name, got)
		}
	}
	f, srv := served(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Write([]byte(zstdded(make([]byte, maxDecodedBinary+1))))
	})
	if got := readSingle(f, srv.URL, domain.FeedFetch{}); got.Next.Failure != string(fetch.FailTooLarge) {
		t.Errorf("a bomb: %+v", got.Next)
	}
}
