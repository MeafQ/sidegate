package rulelist

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net/netip"
	"runtime"
	"slices"
	"strings"
	"testing"
)

// The protobuf a bundle is written in, as Xray's generators write it: each message's fields in order.

func pbTag(field, wireType int) []byte { return binary.AppendUvarint(nil, uint64(field<<3|wireType)) }

func pbLen(field int, v []byte) []byte {
	b := append(pbTag(field, wireLen), binary.AppendUvarint(nil, uint64(len(v)))...)
	return append(b, v...)
}

func pbVar(field int, v uint64) []byte {
	return append(pbTag(field, wireVarint), binary.AppendUvarint(nil, v)...)
}

type site struct {
	kind  uint64
	value string
}

// geoSite is one GeoSiteList entry.
func geoSite(code string, domains ...site) []byte {
	entry := pbLen(1, []byte(code))
	for _, d := range domains {
		var dom []byte
		if d.kind != geoPlain { // proto3 leaves the zero type out.
			dom = pbVar(1, d.kind)
		}
		dom = append(dom, pbLen(2, []byte(d.value))...)
		dom = append(dom, pbLen(3, pbLen(1, []byte("ads")))...) // An attribute, which matching ignores.
		entry = append(entry, pbLen(2, dom)...)
	}
	return pbLen(1, entry)
}

// geoIP is one GeoIPList entry.
func geoIP(code string, inverse bool, cidrs ...string) []byte {
	entry := pbLen(1, []byte(code))
	for _, c := range cidrs {
		p := netip.MustParsePrefix(c)
		cidr := pbLen(1, p.Addr().AsSlice())
		if p.Bits() != 0 {
			cidr = append(cidr, pbVar(2, uint64(p.Bits()))...)
		}
		entry = append(entry, pbLen(2, cidr)...)
	}
	if inverse {
		entry = append(entry, pbVar(3, 1)...)
	}
	return pbLen(1, entry)
}

func bundleOf(entries ...[]byte) []byte { return slices.Concat(entries...) }

func sites() []byte {
	return bundleOf(
		geoSite("YOUTUBE",
			site{geoRootDomain, "youtube.com"}, site{geoFull, "www.YouTube.com"}, site{geoRootDomain, "youtube"},
			site{geoPlain, "youtube"}, site{geoRegex, `^yt\d+\.com$`}, site{geoFull, "localhost"}),
		geoSite("google", site{geoRootDomain, "google.com"}, site{geoRootDomain, "youtube.com"}),
		geoSite("XBOX", site{geoRootDomain, "xbox"}, site{geoRootDomain, "xboxlive.com"}),
	)
}

func ips() []byte {
	return bundleOf(
		geoIP("CN", false, "1.0.0.0/24", "10.0.0.0/8", "192.168.0.0/15", "2001:db8::/32"),
		geoIP("INVERTED", true, "8.8.8.0/24", "9.9.9.0/24"),
		geoIP("telegram", false, "91.108.4.0/22"),
	)
}

// parseGeoDat reads the tags pick names from a bundle into one list, through collectGeoDat as a lone
// list is read.
func parseGeoDat(ctx context.Context, r io.Reader, pick []string) (Parsed, error) {
	c := newCollector(ctx)
	_, missing, broken, err := collectGeoDat(ctx, r, map[int][]string{0: pick}, map[int]*collector{0: c}, nil)
	if err != nil {
		return Parsed{}, err
	}
	return listOf(c, pick, missing, broken[0])
}

// listOf is what one list of a pass through collectGeoDat reads: its refusal, else a MissingTagError
// naming the tags of pick the bundle lacks, else its entries.
func listOf(c *collector, pick, missing []string, broken error) (Parsed, error) {
	if broken != nil {
		return Parsed{}, broken
	}
	var lacks []string
	for _, name := range missing {
		if slices.ContainsFunc(pick, func(p string) bool { return TagKey(p) == name }) {
			lacks = append(lacks, name)
		}
	}
	if len(lacks) > 0 {
		return Parsed{}, MissingTagError{Tags: lacks}
	}
	return c.finish()
}

func TestABundleOfSitesSaysWhatEachTagHolds(t *testing.T) {
	got, err := InspectGeoDat(context.Background(), bytes.NewReader(sites()))
	if err != nil {
		t.Fatal(err)
	}
	want := Bundle{Format: FormatGeoSite, Tags: []TagInfo{
		{Name: "google", Domains: 2},
		{Name: "xbox", Domains: 2},
		{Name: "youtube", Domains: 3, Skipped: skips(0, 2, 1)}, // A keyword, a pattern, and an exact name with no dot.
	}}
	if got.Format != want.Format || !slices.Equal(got.Tags, want.Tags) {
		t.Errorf("inspected %+v, want %+v", got, want)
	}
}

func TestPickedSitesAreOneList(t *testing.T) {
	got, err := parseGeoDat(context.Background(), bytes.NewReader(sites()), []string{"YouTube", " xbox "})
	if err != nil {
		t.Fatal(err)
	}
	wantDomains := []string{"domain:xbox", "domain:xboxlive.com", "domain:youtube", "domain:youtube.com", "full:www.youtube.com"}
	if !slices.Equal(got.Domains, wantDomains) || len(got.IPs) != 0 || got.Skipped != skips(0, 2, 1) || got.Digest == "" {
		t.Errorf("picked %+v", got)
	}
	both, err := parseGeoDat(context.Background(), bytes.NewReader(sites()), []string{"google", "youtube"})
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Contains(both.Domains, "domain:google.com") || slices.Index(both.Domains, "domain:youtube.com") < 0 || len(both.Domains) != 4 {
		t.Errorf("a name two tags hold is there once: %v", both.Domains)
	}
}

func TestAPickedTagTheBundleLacksFailsIt(t *testing.T) {
	_, err := parseGeoDat(context.Background(), bytes.NewReader(sites()), []string{"youtube", "Nope", "zed"})
	missing, ok := errors.AsType[MissingTagError](err)
	if !errors.Is(err, ErrMissingTag) || !ok || !slices.Equal(missing.Tags, []string{"nope", "zed"}) {
		t.Errorf("a missing tag: %v", err)
	}
}

func TestABundleOfIPsTakesPublicIPv4Alone(t *testing.T) {
	got, err := InspectGeoDat(context.Background(), bytes.NewReader(ips()))
	if err != nil {
		t.Fatal(err)
	}
	want := []TagInfo{
		{Name: "cn", IPs: 2, Skipped: skips(1, 0, 2)}, // 1.0.0.0/24 and 192.169.0.0/16; 10/8, the private half of 192.168/15, and IPv6.
		{Name: "inverted", Skipped: skips(0, 0, 2)},
		{Name: "telegram", IPs: 1},
	}
	if got.Format != FormatGeoIP || !slices.Equal(got.Tags, want) {
		t.Errorf("inspected %+v", got)
	}
	picked, err := parseGeoDat(context.Background(), bytes.NewReader(ips()), []string{"cn", "inverted", "telegram"})
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(picked.IPs, []string{"1.0.0.0/24", "192.169.0.0/16", "91.108.4.0/22"}) || len(picked.Domains) != 0 || picked.Skipped != skips(1, 0, 4) {
		t.Errorf("picked %+v", picked)
	}
	if _, err := parseGeoDat(context.Background(), bytes.NewReader(ips()), []string{"inverted"}); !errors.Is(err, ErrNoEntries) {
		t.Errorf("an inverted list alone: %v, want no entries: it is never routed inverted", err)
	}
}

// zeros is n zero bytes, never held.
func zeros(n int64) io.Reader { return io.LimitReader(zeroReader{}, n) }

type zeroReader struct{}

func (zeroReader) Read(b []byte) (int, error) {
	clear(b)
	return len(b), nil
}

// padded is an entry named code whose resource hash, a field matching never reads, is n bytes.
func padded(code string, n int64) io.Reader {
	head := pbTag(1, wireLen)
	inner := pbLen(1, []byte(code))
	pad := append(pbTag(3, wireLen), binary.AppendUvarint(nil, uint64(n))...)
	head = binary.AppendUvarint(head, uint64(len(inner)+len(pad))+uint64(n))
	return io.MultiReader(bytes.NewReader(head), bytes.NewReader(inner), bytes.NewReader(pad), zeros(n))
}

func TestABundleIsBoundedWhole(t *testing.T) {
	big := io.MultiReader(bytes.NewReader(sites()), padded("a", 15<<20), padded("b", 15<<20), padded("c", 15<<20))
	if _, err := parseGeoDat(context.Background(), big, []string{"youtube"}); !errors.Is(err, ErrTooLarge) {
		t.Errorf("a 45 MiB bundle: %v", err)
	}
	if _, err := InspectGeoDat(context.Background(), padded("huge", 17<<20)); !errors.Is(err, ErrTooLarge) {
		t.Errorf("a 17 MiB tag: %v", err)
	}
}

// A tag nobody picked is read past, not kept: picking a small tag beside 30 MiB of others allocates
// little more than the read buffer.
func TestUnpickedTagsAreNeverHeld(t *testing.T) {
	var items []byte
	for i := range 1 << 15 {
		items = append(items, pbLen(2, slices.Concat(pbVar(1, geoFull), pbLen(2, fmt.Appendf(nil, "host-%06d.example.com", i))))...)
	}
	entry := pbLen(1, slices.Concat(pbLen(1, []byte("big")), items))
	var parts []io.Reader
	for range 30 << 20 / len(entry) {
		parts = append(parts, bytes.NewReader(entry))
	}
	parts = append(parts, bytes.NewReader(sites()))
	var before, after runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&before)
	got, err := parseGeoDat(context.Background(), io.MultiReader(parts...), []string{"xbox"})
	runtime.ReadMemStats(&after)
	if err != nil || len(got.Domains) != 2 {
		t.Fatalf("picked %+v, %v", got, err)
	}
	if grew := after.TotalAlloc - before.TotalAlloc; grew > 2<<20 {
		t.Errorf("reading past %d bytes of unpicked tags allocated %d", len(parts)*len(entry), grew)
	}
}

func TestAMalformedBundleIsRefused(t *testing.T) {
	var many []byte
	for i := range MaxGeoTags + 1 {
		many = append(many, geoSite(fmt.Sprintf("t%d", i), site{geoRootDomain, "a.example"})...)
	}
	whole := sites()
	for name, c := range map[string]struct {
		body []byte
		want error
	}{
		"too many tags":         {many, ErrTooManyTags},
		"cut short":             {whole[:len(whole)-3], ErrBinaryFormat},
		"sites and IPs":         {bundleOf(sites(), ips()), ErrBinaryFormat},
		"items before a name":   {pbLen(1, pbLen(2, pbLen(2, []byte("a.example")))), ErrBinaryFormat},
		"a group wire type":     {append(pbTag(1, 3), 0), ErrBinaryFormat},
		"a length past its end": {pbLen(1, append(pbLen(1, []byte("x")), 0x12, 0x7f)), ErrBinaryFormat},
	} {
		if _, err := InspectGeoDat(context.Background(), bytes.NewReader(c.body)); !errors.Is(err, c.want) {
			t.Errorf("%s: %v, want %v", name, err, c.want)
		}
	}
}

// pickedBeside is a bundle whose tag "picked" holds 25 names, then a tag nobody picks holding item.
func pickedBeside(item []byte) []byte {
	var names []site
	for i := range 25 {
		names = append(names, site{geoRootDomain, fmt.Sprintf("d%02d.example", i)})
	}
	return bundleOf(geoSite("picked", names...), pbLen(1, slices.Concat(pbLen(1, []byte("junk")), pbLen(2, item))))
}

// malformedItems are items framed wrong, each in a way protobuf forbids, some too large to hold.
func malformedItems() map[string][]byte {
	big := bytes.Repeat([]byte("a"), maxGeoItem+1)
	return map[string][]byte{
		"field 0":                     {0x00, 0x00},
		"field 0, too large to hold":  make([]byte, maxGeoItem+1),
		"a field past the last":       slices.Concat(binary.AppendUvarint(nil, (maxField+1)<<3|wireVarint), []byte{0}),
		"too large, a field past it":  slices.Concat(pbLen(2, big), binary.AppendUvarint(nil, (maxField+1)<<3|wireVarint), []byte{0}),
		"too large, a group":          slices.Concat(pbLen(2, big), pbTag(4, 3)),
		"too large, a site and an IP": slices.Concat(pbLen(1, big), pbLen(2, []byte("a.example"))),
		"too large, cut short inside": slices.Concat(pbLen(2, big), pbTag(2, wireLen), []byte{9, 'x'}),
	}
}

// Every item of a bundle is framed as protobuf frames it, whoever picks its tag, however large it is:
// one framed wrong fails the bundle, while one framed right but too large to hold is read past.
func TestAMalformedItemNobodyPickedFailsTheBundle(t *testing.T) {
	for name, item := range malformedItems() {
		if got, err := parseGeoDat(context.Background(), bytes.NewReader(pickedBeside(item)), []string{"picked"}); !errors.Is(err, ErrBinaryFormat) {
			t.Errorf("%s: picked %d names, %v", name, len(got.Domains), err)
		}
		if _, err := InspectGeoDat(context.Background(), bytes.NewReader(pickedBeside(item))); !errors.Is(err, ErrBinaryFormat) {
			t.Errorf("%s: inspected, %v", name, err)
		}
	}
	huge := pbLen(2, bytes.Repeat([]byte("a"), maxGeoItem+1))
	got, err := parseGeoDat(context.Background(), bytes.NewReader(pickedBeside(huge)), []string{"picked"})
	if err != nil || len(got.Domains) != 25 {
		t.Errorf("an item too large to hold: picked %d names, %v", len(got.Domains), err)
	}
	bundle, err := InspectGeoDat(context.Background(), bytes.NewReader(pickedBeside(huge)))
	if err != nil || !slices.Contains(bundle.Tags, TagInfo{Name: "junk", Skipped: skips(0, 0, 1)}) {
		t.Errorf("an item too large to hold inspects as %+v, %v", bundle, err)
	}
}

func TestABundleIsKnownByItsStart(t *testing.T) {
	for name, c := range map[string]struct {
		head string
		want bool
	}{
		"sites":                       {string(sites()), true},
		"ips":                         {string(ips()), true},
		"text":                        {"example.com\n1.1.1.1\n", false},
		"blank lines":                 {"\n\nexample.com\n", false},
		"a newline then a short line": {"\n\x05\nab\n", false},
		"srs":                         {"SRS\x03", false},
		"empty":                       {"", false},
		"a bundle cut short":          {string(sites()[:len(sites())-3]), true}, // Read and refused as one.
	} {
		if got := IsGeoDat([]byte(c.head), true); got != c.want {
			t.Errorf("%s: %t", name, got)
		}
	}
	// The start of a body longer than it may end inside a list, wherever its bytes are cut.
	big := repeatedTag("category-ads", slices.Concat(pbVar(1, geoRootDomain), pbLen(2, []byte("ads.example.com"))), 100)
	for n := 1; n <= headBytes; n++ {
		if !IsGeoDat(big[:n], false) {
			t.Fatalf("a bundle's first %d bytes aren't known as one", n)
		}
	}
	long := strings.Repeat("example.com\n", 100)
	if IsGeoDat([]byte(long[:headBytes]), false) {
		t.Error("a long text list's start is read as a bundle")
	}
	// A pasted bundle is a binary no text reader takes.
	if _, err := Parse(string(sites()), false); !errors.Is(err, ErrBinaryFormat) {
		t.Errorf("a bundle as one list: %v", err)
	}
}

// repeatedTag is one tagged list named code whose items are item n times, built without holding n
// copies of the list.
func repeatedTag(code string, item []byte, n int) []byte {
	inner := slices.Concat(pbLen(1, []byte(code)), bytes.Repeat(pbLen(2, item), n))
	return pbLen(1, inner)
}

func cidrItem(p string) []byte {
	pre := netip.MustParsePrefix(p)
	return slices.Concat(pbLen(1, pre.Addr().AsSlice()), pbVar(2, uint64(pre.Bits())))
}

// MaxEntries counts what a bundle's picked tags give once repeats fold, not the items they repeat.
func TestRepeatsInABundleFoldBeforeTheCap(t *testing.T) {
	cidrs := repeatedTag("dup", cidrItem("1.1.1.0/24"), MaxEntries+1)
	got, err := parseGeoDat(context.Background(), bytes.NewReader(cidrs), []string{"dup"})
	if err != nil || !slices.Equal(got.IPs, []string{"1.1.1.0/24"}) {
		t.Errorf("%d copies of one CIDR: %v, %v", MaxEntries+1, got.IPs, err)
	}
	domain := slices.Concat(pbVar(1, geoRootDomain), pbLen(2, []byte("example.com")))
	names := repeatedTag("dup", domain, 3*MaxEntries+1)
	got, err = parseGeoDat(context.Background(), bytes.NewReader(names), []string{"dup"})
	if err != nil || !slices.Equal(got.Domains, []string{"domain:example.com"}) {
		t.Errorf("%d copies of one domain: %v, %v", 3*MaxEntries+1, got.Domains, err)
	}

	// Past MaxEntries distinct prefixes a tag is too long, unless it is inverted and gives none.
	var distinct []byte
	for i := range MaxEntries + 1 {
		distinct = append(distinct, pbLen(2, cidrItem(netip.AddrFrom4([4]byte{11, byte(i >> 16), byte(i >> 8), byte(i)}).String()+"/32"))...)
	}
	many := pbLen(1, slices.Concat(pbLen(1, []byte("many")), distinct))
	if _, err := parseGeoDat(context.Background(), bytes.NewReader(many), []string{"many"}); !errors.Is(err, ErrTooManyEntries) {
		t.Errorf("%d distinct CIDRs: %v", MaxEntries+1, err)
	}
	inverted := bundleOf(pbLen(1, slices.Concat(pbLen(1, []byte("many")), distinct, pbVar(3, 1))), geoIP("telegram", false, "91.108.4.0/22"))
	got, err = parseGeoDat(context.Background(), bytes.NewReader(inverted), []string{"many", "telegram"})
	if err != nil || !slices.Equal(got.IPs, []string{"91.108.4.0/22"}) || got.Skipped != skips(0, 0, MaxEntries+1) {
		t.Errorf("%d distinct CIDRs inverted: %v, skipped %+v, %v", MaxEntries+1, got.IPs, got.Skipped, err)
	}
}

// An inverted tag skips each of its CIDRs once, inspected or picked.
func TestAnInvertedTagSkipsAlikeInspectedOrPicked(t *testing.T) {
	body := bundleOf(geoIP("inv", true, "0.0.0.0/0", "1.1.1.0/24", "10.0.0.0/8", "2001:db8::/32"), geoIP("telegram", false, "91.108.4.0/22"))
	inspected, err := InspectGeoDat(context.Background(), bytes.NewReader(body))
	if err != nil || inspected.Tags[0] != (TagInfo{Name: "inv", Skipped: skips(0, 0, 4)}) {
		t.Fatalf("inspected %+v, %v", inspected, err)
	}
	picked, err := parseGeoDat(context.Background(), bytes.NewReader(body), []string{"inv", "telegram"})
	if err != nil || picked.Skipped != inspected.Tags[0].Skipped {
		t.Errorf("picked skipped %+v, inspected %+v, %v", picked.Skipped, inspected.Tags[0].Skipped, err)
	}
}

// endCancel cancels its context as the stream ends, once every byte was handed over.
type endCancel struct {
	r      io.Reader
	cancel context.CancelFunc
}

func (e endCancel) Read(b []byte) (int, error) {
	n, err := e.r.Read(b)
	if err == io.EOF {
		e.cancel()
	}
	return n, err
}

// A decoding whose context ends fails with it, however far it got: never a result.
func TestADecodingStopsWithItsContext(t *testing.T) {
	big := repeatedTag("dup", cidrItem("1.1.1.0/24"), MaxEntries)
	for name, c := range map[string]struct {
		body []byte
		pick string
	}{"small": {sites(), "xbox"}, "large": {big, "dup"}} {
		body := c.body
		ctx, cancel := context.WithCancel(context.Background())
		if _, err := parseGeoDat(ctx, endCancel{bytes.NewReader(body), cancel}, []string{c.pick}); !errors.Is(err, context.Canceled) {
			t.Errorf("%s: picked as it was cancelled: %v", name, err)
		}
		ctx, cancel = context.WithCancel(context.Background())
		if _, err := InspectGeoDat(ctx, endCancel{bytes.NewReader(body), cancel}); !errors.Is(err, context.Canceled) {
			t.Errorf("%s: inspected as it was cancelled: %v", name, err)
		}
	}
	cancelled, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := parseGeoDat(cancelled, bytes.NewReader(big), []string{"dup"}); !errors.Is(err, context.Canceled) {
		t.Errorf("a bundle picked once cancelled: %v", err)
	}
	for name, text := range map[string]string{
		"srs": srsFile(3, srsDefault(false, func(b *bytes.Buffer) { b.WriteByte(srsDomain); srsTrie(b, "\nremote.example") })),
		"mrs": mrsDomains("remote.example", "+.remote.example"),
	} {
		if _, err := parse(cancelled, text, false); !errors.Is(err, context.Canceled) {
			t.Errorf("%s once cancelled: %v", name, err)
		}
		if _, err := parse(context.Background(), text, false); err != nil {
			t.Errorf("%s: %v", name, err)
		}
	}
	f := NewFetcher(t.TempDir(), nil)
	if _, _, err := f.single(cancelled, bufio.NewReader(strings.NewReader("example.com\n"))); !errors.Is(err, context.Canceled) {
		t.Errorf("a text list once cancelled: %v", err)
	}
}

func TestABundleWithTooManyListsOfOneNameIsRefused(t *testing.T) {
	one := geoSite("same", site{geoRootDomain, "a.example"})
	if _, err := InspectGeoDat(context.Background(), bytes.NewReader(bytes.Repeat(one, MaxGeoTags+1))); !errors.Is(err, ErrTooManyTags) {
		t.Errorf("%d lists of one name: %v", MaxGeoTags+1, err)
	}
	if _, err := InspectGeoDat(context.Background(), bytes.NewReader(bytes.Repeat(one, MaxGeoTags))); err != nil {
		t.Errorf("%d lists of one name: %v", MaxGeoTags, err)
	}
}

// A varint past 64 bits is malformed, never zero.
func TestAnOverflowingVarintIsRefused(t *testing.T) {
	overflow := append([]byte{1<<3 | wireLen}, append(bytes.Repeat([]byte{0x80}, 9), 0x02)...)
	if _, err := parseGeoDat(context.Background(), bytes.NewReader(bundleOf(sites(), overflow)), []string{"xbox"}); !errors.Is(err, ErrBinaryFormat) {
		t.Errorf("a length past 64 bits: %v", err)
	}
	inner := pbLen(1, slices.Concat(pbLen(1, []byte("x")), []byte{3<<3 | wireVarint}, bytes.Repeat([]byte{0xff}, 9), []byte{0x7f}))
	if _, err := InspectGeoDat(context.Background(), bytes.NewReader(inner)); !errors.Is(err, ErrBinaryFormat) {
		t.Errorf("a value past 64 bits: %v", err)
	}
	max := pbLen(1, slices.Concat(pbLen(1, []byte("x")), []byte{3<<3 | wireVarint}, bytes.Repeat([]byte{0xff}, 9), []byte{0x01}))
	if got, err := InspectGeoDat(context.Background(), bytes.NewReader(max)); err != nil || got.Format != FormatGeoIP {
		t.Errorf("the largest varint: %+v, %v", got, err)
	}
}

// A bundle of names alone says neither domains nor IPs: it holds nothing to pick.
func TestABundleOfEmptyTagsHoldsNothing(t *testing.T) {
	empty := bundleOf(pbLen(1, pbLen(1, []byte("CN"))), pbLen(1, pbLen(1, []byte("US"))))
	if !IsGeoDat(empty, true) {
		t.Fatal("a bundle of names isn't known as one")
	}
	if got, err := InspectGeoDat(context.Background(), bytes.NewReader(empty)); !errors.Is(err, ErrNoEntries) || got.Format != "" || got.Tags != nil {
		t.Errorf("inspected %+v, %v", got, err)
	}
}

// dottedEmpty is a bundle of one tag named by 32 dotted bytes and holding nothing: 0x0a 0x22 0x0a 0x20
// and the name, no byte of it a control a text list lacks.
var dottedEmpty = pbLen(1, pbLen(1, []byte("a.b.c.d.e.f.g.h.i.j.k.l.m.n.o.pq")))

// A bundle of empty tags frames to the byte, whatever its bytes spell as text, and holds nothing to
// pick: never a list of one name.
func TestAnEmptyTagIsABundleHowEverItsNameReads(t *testing.T) {
	if !bytes.HasPrefix(dottedEmpty, []byte("\n\"\n a.b.")) || len(dottedEmpty) != 36 {
		t.Fatalf("dotted empty tag is %q", dottedEmpty)
	}
	for name, body := range map[string][]byte{
		"a 32-byte dotted name": dottedEmpty,
		"a short name":          pbLen(1, pbLen(1, []byte("cn"))),
	} {
		if !IsGeoDat(body, true) {
			t.Errorf("%s isn't known as a bundle", name)
		}
		if got, err := InspectGeoDat(context.Background(), bytes.NewReader(body)); !errors.Is(err, ErrNoEntries) {
			t.Errorf("%s inspected: %+v, %v", name, got, err)
		}
		if got, err := Parse(string(body), false); !errors.Is(err, ErrBinaryFormat) {
			t.Errorf("%s as one list: %+v, %v", name, got, err)
		}
	}
	// One byte more or less than the name and the framing doesn't hold: that is text.
	for _, text := range []string{string(dottedEmpty) + "\n", string(dottedEmpty[:len(dottedEmpty)-1])} {
		if IsGeoDat([]byte(text), true) {
			t.Errorf("%q is read as a bundle", text)
		}
	}
}

// A bundle as Xray's generators write it is known as one, though it holds no NUL.
func TestANULFreeBundleIsABundle(t *testing.T) {
	nulFree := bundleOf(geoIP("telegram", false, "91.108.4.1/32", "149.154.167.1/32"), geoIP("one", false, "1.1.1.1/32"))
	for name, body := range map[string][]byte{"geosite": sites(), "geoip": nulFree} {
		if bytes.IndexByte(body, 0) >= 0 {
			t.Fatalf("%s holds a NUL", name)
		}
		if !IsGeoDat(body, true) || !isBinary(string(body)) {
			t.Errorf("%s isn't known as a bundle", name)
		}
	}
}

// Text whose first bytes spell a bundle's framing is still text.
func TestATextListIsNeverABundle(t *testing.T) {
	for _, text := range []string{
		"\n#\n" + strings.Repeat("-", 40) + "\nexample.com\n",
		"\n%\n#" + strings.Repeat("-", 35) + "\n\nexample.com\n",
		"\n#\n# ----- comment -----\nexample.com\n",
		"\n\n# -----\n# list\nexample.com\n",
		"# -----\n\t\r\nexample.com\n",
		"# ---\nexample.com\n",
		"\n# comment\nexample.com\n",
		"\n#\n-----\nexample.com\n",
	} {
		if IsGeoDat([]byte(text), true) || isBinary(text) {
			t.Errorf("%q is read as a bundle", text)
			continue
		}
		if got, err := Parse(text, false); err != nil || !slices.Equal(got.Domains, []string{"domain:example.com"}) {
			t.Errorf("%q: %+v, %v", text, got, err)
		}
	}
}

// cancelAt is a context done from its nth look on, counting from zero, or never when n is negative. It
// counts every look.
type cancelAt struct {
	context.Context
	n, looks int
}

func (c *cancelAt) Err() error {
	c.looks++
	if c.n >= 0 && c.looks > c.n {
		return context.Canceled
	}
	return nil
}

// A decoding whose context ends at any look fails with it, the last look too, which comes once the
// entries are sorted and hashed: never a result.
func TestADecodingCancelledAtItsLastLookFails(t *testing.T) {
	names := make([][]byte, 0, 90_000)
	for i := range 90_000 {
		names = append(names, pbLen(2, slices.Concat(pbVar(1, geoRootDomain), pbLen(2, fmt.Appendf(nil, "d%d.example.com", i)))))
	}
	big := pbLen(1, slices.Concat(pbLen(1, []byte("many")), slices.Concat(names...)))
	srs := srsFile(3, srsDefault(false, func(b *bytes.Buffer) { b.WriteByte(srsDomain); srsTrie(b, "\nremote.example") }))
	mrs := mrsDomains("remote.example", "+.remote.example")
	for name, decode := range map[string]func(context.Context) error{
		"picked": func(ctx context.Context) error {
			_, err := parseGeoDat(ctx, bytes.NewReader(big), []string{"many"})
			return err
		},
		"inspected": func(ctx context.Context) error {
			_, err := InspectGeoDat(ctx, bytes.NewReader(big))
			return err
		},
		"srs": func(ctx context.Context) error { _, err := parse(ctx, srs, false); return err },
		"mrs": func(ctx context.Context) error { _, err := parse(ctx, mrs, false); return err },
		"fetched text": func(ctx context.Context) error {
			_, _, err := NewFetcher(t.TempDir(), nil).single(ctx, bufio.NewReader(strings.NewReader("example.com\n")))
			return err
		},
		"fetched srs": func(ctx context.Context) error {
			_, _, err := NewFetcher(t.TempDir(), nil).single(ctx, bufio.NewReader(strings.NewReader(srs)))
			return err
		},
	} {
		dry := &cancelAt{Context: context.Background(), n: -1}
		if err := decode(dry); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		for n := range dry.looks {
			if err := decode(&cancelAt{Context: context.Background(), n: n}); !errors.Is(err, context.Canceled) {
				t.Errorf("%s done from look %d of %d: %v", name, n, dry.looks, err)
			}
		}
	}
}

// A compiled list's names past ASCII are the names a line's are, stored and counted alike.
func TestACompiledListsNamesAreMappedToPunycode(t *testing.T) {
	c := newCollector(t.Context())
	picked := &tagCollector{c: c}
	counted := &tagCounter{info: &TagInfo{}}
	for _, v := range []geoVisitor{picked, counted} {
		for _, name := range []string{"Пример.рф", "xn--e1afmkfd.xn--p1ai", "при_мер.рф"} {
			if err := v.site(geoRootDomain, []byte(name)); err != nil {
				t.Fatal(err)
			}
		}
	}
	got, err := c.finish()
	if err != nil || !slices.Equal(got.Domains, []string{"domain:xn--e1afmkfd.xn--p1ai"}) || got.Skipped != skips(0, 0, 1) {
		t.Errorf("collected %+v, %v", got, err)
	}
	if *counted.info != (TagInfo{Domains: 2, Skipped: skips(0, 0, 1)}) {
		t.Errorf("counted %+v", *counted.info)
	}
}
