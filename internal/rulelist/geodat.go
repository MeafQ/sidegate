package rulelist

import (
	"bufio"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/netip"
	"slices"
	"strings"

	"sidegate/internal/domain"
)

// Xray's geosite.dat and geoip.dat: a GeoSiteList or GeoIPList, each field 1 of it one tagged list.
// GeoSite is { string country_code = 1; repeated Domain domain = 2; ... } with Domain { Type type = 1;
// string value = 2; ... }, and GeoIP is { string country_code = 1; repeated CIDR cidr = 2; bool
// inverse_match = 3; ... } with CIDR { bytes ip = 1; uint32 prefix = 2; }. See xray-core
// common/geodata and app/router/config.proto.
const (
	// MaxBundleBytes bounds one bundle as fetched and as decoded. A bundle streams, so the lists it
	// holds but nobody picked are read past and never kept.
	MaxBundleBytes = 32 << 20
	// MaxGeoTags bounds the tagged lists one bundle holds, each counted however many share its name.
	MaxGeoTags = 4096
	// MaxTag bounds a tag's name.
	MaxTag = 64

	maxGeoEntry = 16 << 20 // One tagged list.
	maxGeoItem  = 64 << 10 // One Domain or CIDR, larger than any a name or address needs.

	geoPlain, geoRegex, geoRootDomain, geoFull = 0, 1, 2, 3 // Domain.Type.

	wireVarint, wireLen = 0, 2

	maxField = 1<<29 - 1 // The largest field number protobuf has.
)

// fieldTag says tag names a field protobuf can: numbers 1 to maxField.
func fieldTag(tag uint64) bool { return tag>>3 >= 1 && tag>>3 <= maxField }

var (
	ErrMissingTag  = errors.New("A picked tag isn't in the bundle")
	ErrTooManyTags = errors.New("Too many tags")
)

// MissingTagError names the picked tags a bundle lacks.
type MissingTagError struct{ Tags []string }

func (e MissingTagError) Error() string        { return "Not in the bundle: " + strings.Join(e.Tags, ", ") }
func (e MissingTagError) Is(target error) bool { return target == ErrMissingTag }

// Format is what a URL holds: one list, or a bundle of tagged lists of domains or of IPs.
type Format string

const (
	FormatSingle  Format = "single"
	FormatGeoSite Format = "geosite"
	FormatGeoIP   Format = "geoip"
)

// TagInfo is one tagged list of a bundle: the entries it would give and those it skips, counted item by
// item before repeats fold.
type TagInfo = domain.TagInfo

// Bundle is what a bundle holds, its tags in order of name.
type Bundle struct {
	Format Format
	Tags   []TagInfo
}

// TagKey is the name a tag is matched and stored by. Xray matches tags by upper case, and a valid tag
// is ASCII, so lower case matches the same ones.
func TagKey(name string) string { return strings.ToLower(strings.TrimSpace(name)) }

// ValidTag says name, as TagKey gives it, is a tag a bundle may hold: letters, digits and "-_.!".
func ValidTag(name string) bool {
	if name == "" || len(name) > MaxTag {
		return false
	}
	for _, c := range []byte(name) {
		if !(c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '-' || c == '_' || c == '.' || c == '!') {
			return false
		}
	}
	return true
}

// IsGeoDat says head, the start of a body and all of it when whole, begins a bundle: tagged lists one
// after another, the first named first, each and every item of them framed to the byte as protobuf, and
// the last ending where the body does when it is whole. Text never frames so: its bytes as tags and
// lengths soon name a wire type there is none of, or a length past where its list ends. A whole body
// framed so but ending inside a list is a bundle cut short where it holds a control byte, which no
// text list does, and text otherwise.
func IsGeoDat(head []byte, whole bool) bool {
	if len(head) == 0 {
		return false
	}
	all := head
	for first := true; len(head) > 0; first = false {
		if head[0] != 1<<3|wireLen {
			return false
		}
		list, rest, cut, ok := framed(head[1:])
		if !ok || first && !namedFirst(list, cut) || !fieldsFrame(list, cut, true) {
			return false
		}
		if cut && whole {
			return slices.ContainsFunc(all, control)
		}
		head = rest
	}
	return true
}

// control is a byte no text list holds: a C0 control other than tab and line ends, or DEL.
func control(c byte) bool { return c < ' ' && c != '\t' && c != '\n' && c != '\r' || c == 0x7f }

// framed splits b at the end of the length-delimited value it begins with: the value, what follows it,
// and whether b ends before the value does. ok is false for a length past 64 bits.
func framed(b []byte) (value, rest []byte, cut, ok bool) {
	n, k := binary.Uvarint(b)
	switch {
	case k == 0:
		return nil, nil, true, true
	case k < 0:
		return nil, nil, false, false
	}
	b = b[k:]
	if n > uint64(len(b)) {
		return b, nil, true, true
	}
	return b[:n], b[n:], false, true
}

// namedFirst says a tagged list, cut short where cut says, begins with a tag's name.
func namedFirst(list []byte, cut bool) bool {
	if len(list) == 0 {
		return cut
	}
	if list[0] != 1<<3|wireLen {
		return false
	}
	n, k := binary.Uvarint(list[1:])
	switch {
	case k == 0:
		return cut
	case k < 0 || n == 0 || n > MaxTag:
		return false
	}
	name := list[1+k:]
	if n > uint64(len(name)) {
		return cut && (len(name) == 0 || ValidTag(strings.ToLower(string(name))))
	}
	return ValidTag(strings.ToLower(string(name[:n])))
}

// fieldsFrame says b, a message cut short where cut says, is fields framed to its end. A tagged list's
// items, its field 2, are messages framed so too.
func fieldsFrame(b []byte, cut, items bool) bool {
	for len(b) > 0 {
		tag, k := binary.Uvarint(b)
		switch {
		case k == 0:
			return cut
		case k < 0 || !fieldTag(tag):
			return false
		}
		b = b[k:]
		switch tag & 7 {
		case wireVarint:
			_, k := binary.Uvarint(b)
			switch {
			case k == 0:
				return cut
			case k < 0:
				return false
			}
			b = b[k:]
		case 1, 5:
			width := 8
			if tag&7 == 5 {
				width = 4
			}
			if len(b) < width {
				return cut
			}
			b = b[width:]
		case wireLen:
			value, rest, valueCut, ok := framed(b)
			switch {
			case !ok, valueCut && !cut:
				return false
			case items && tag == 2<<3|wireLen && !fieldsFrame(value, valueCut, false):
				return false
			case valueCut:
				return true
			}
			b = rest
		default:
			return false
		}
	}
	return true
}

// InspectGeoDat reads a bundle once and says what each of its tags holds. A bundle with no item to
// say whether it holds domains or IPs holds nothing to pick: ErrNoEntries.
func InspectGeoDat(ctx context.Context, r io.Reader) (Bundle, error) {
	counts := map[string]*TagInfo{}
	format, _, _, err := collectGeoDat[string](ctx, r, nil, nil, counts)
	if err != nil {
		return Bundle{}, err
	}
	if format == "" {
		return Bundle{}, ErrNoEntries
	}
	out := Bundle{Format: format, Tags: catalogOf(counts)}
	if err := ctx.Err(); err != nil { // Ended while the tags were sorted.
		return Bundle{}, err
	}
	return out, nil
}

// catalogOf is counts in order of name.
func catalogOf(counts map[string]*TagInfo) []TagInfo {
	out := make([]TagInfo, 0, len(counts))
	for _, name := range slices.Sorted(maps.Keys(counts)) {
		out = append(out, *counts[name])
	}
	return out
}

// ParseGeoDat reads the tags pick names from a bundle into one list. A tag the bundle lacks fails it as
// a MissingTagError. Keywords, regular expressions, IPv6, and inverted lists are skipped and counted.
func ParseGeoDat(ctx context.Context, r io.Reader, pick []string) (Parsed, error) {
	want := map[string]bool{}
	for _, name := range pick {
		want[TagKey(name)] = false
	}
	c := newCollector(ctx)
	if _, err := walkGeoDat(ctx, r, func(name string) geoVisitor {
		if _, picked := want[name]; !picked {
			return skipTag{}
		}
		want[name] = true
		return &tagCollector{c: c, prefixes: map[netip.Prefix]bool{}}
	}); err != nil {
		return Parsed{}, err
	}
	var missing []string
	for name, found := range want {
		if !found {
			missing = append(missing, name)
		}
	}
	if len(missing) > 0 {
		slices.Sort(missing)
		return Parsed{}, MissingTagError{Tags: missing}
	}
	return c.finish()
}

// collectGeoDat reads, in one pass through a bundle, the tags each list picks of it into that list's
// collector, counting every tag into counts when it is given, and says the bundle's format, the picked
// tags it lacks, and each list that failed apart from the rest: a collector that refuses an item takes
// no more, and the pass goes on for the others. A tag two lists pick is read once into both. A bundle
// framed wrong anywhere, a context that ended, or collectors past what they may hold together fail the
// whole pass.
func collectGeoDat[K comparable](ctx context.Context, r io.Reader, picks map[K][]string, into map[K]*collector, counts map[string]*TagInfo) (Format, []string, map[K]error, error) {
	takers := map[string][]K{}
	for list, tags := range picks {
		for _, tag := range tags {
			if key := TagKey(tag); !slices.Contains(takers[key], list) {
				takers[key] = append(takers[key], list)
			}
		}
	}
	found := map[string]bool{}
	broken := map[K]error{}
	format, err := walkGeoDat(ctx, r, func(name string) geoVisitor {
		var each fanout
		if counts != nil {
			info := counts[name]
			if info == nil {
				info = &TagInfo{Name: name}
				counts[name] = info
			}
			each = append(each, &tagCounter{info: info})
		}
		lists := takers[name]
		if len(lists) > 0 {
			found[name] = true
		}
		for _, list := range lists {
			if broken[list] == nil {
				each = append(each, isolated[K]{v: &tagCollector{c: into[list], prefixes: map[netip.Prefix]bool{}}, list: list, broken: broken})
			}
		}
		switch len(each) {
		case 0:
			return skipTag{}
		case 1:
			return each[0]
		}
		return each
	})
	if err != nil {
		return "", nil, nil, err
	}
	var missing []string
	for name := range takers {
		if !found[name] {
			missing = append(missing, name)
		}
	}
	slices.Sort(missing)
	return format, missing, broken, nil
}

// isolated hands a tagged list's items to one list until that list fails, which it then records for
// the list alone. What no one list caused, a context that ended or the whole pass past its bound, still
// fails the pass.
type isolated[K comparable] struct {
	v      geoVisitor
	list   K
	broken map[K]error
}

func (i isolated[K]) site(kind uint64, value []byte) error {
	if i.broken[i.list] != nil {
		return nil
	}
	return i.keep(i.v.site(kind, value))
}

func (i isolated[K]) ip(addr []byte, bits uint64, ok bool) error {
	if i.broken[i.list] != nil {
		return nil
	}
	return i.keep(i.v.ip(addr, bits, ok))
}

func (i isolated[K]) end(inverse bool) error {
	if i.broken[i.list] != nil {
		return nil
	}
	return i.keep(i.v.end(inverse))
}

func (i isolated[K]) keep(err error) error {
	if err == nil || errors.Is(err, ErrOverBudget) || errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return err
	}
	i.broken[i.list] = err
	return nil
}

// fanout hands one tagged list's items to each list that picks it.
type fanout []geoVisitor

func (f fanout) site(kind uint64, value []byte) error {
	for _, v := range f {
		if err := v.site(kind, value); err != nil {
			return err
		}
	}
	return nil
}

func (f fanout) ip(addr []byte, bits uint64, ok bool) error {
	for _, v := range f {
		if err := v.ip(addr, bits, ok); err != nil {
			return err
		}
	}
	return nil
}

func (f fanout) end(inverse bool) error {
	for _, v := range f {
		if err := v.end(inverse); err != nil {
			return err
		}
	}
	return nil
}

// geoVisitor takes one tagged list's items as they are read. inverse comes last, since a GeoIP holds
// it after its ranges. Every item of every list is read and checked, whoever takes it, so a bundle
// framed wrong in a list nobody picked fails too, and its format is known though no picked tag is in it.
type geoVisitor interface {
	site(kind uint64, value []byte) error // value is the reader's, kept by none.
	ip(addr []byte, bits uint64, ok bool) error
	end(inverse bool) error
}

type skipTag struct{}

func (skipTag) site(uint64, []byte) error     { return nil }
func (skipTag) ip([]byte, uint64, bool) error { return nil }
func (skipTag) end(bool) error                { return nil }

// tagCounter counts a tagged list's items as a list made of them would take them. Every CIDR of an
// inverted list is one skipped, as tagCollector skips it.
type tagCounter struct {
	info                    *TagInfo
	cidrs, prefixes, failed int // The CIDRs read, their public prefixes, and those IPv6, malformed or trimmed.
}

func (t *tagCounter) site(kind uint64, value []byte) error {
	name := strings.ToLower(string(value))
	switch {
	case kind == geoRootDomain && hostname(name), kind == geoFull && dottedHost(name):
		t.info.Domains++
	default:
		t.info.Skipped++
	}
	return nil
}

func (t *tagCounter) ip(addr []byte, bits uint64, ok bool) error {
	t.cidrs++
	prefixes, ok := cidrPrefixes(addr, bits, ok)
	if !ok {
		t.failed++
	}
	t.prefixes += len(prefixes)
	return nil
}

func (t *tagCounter) end(inverse bool) error {
	if inverse {
		t.info.Skipped += t.cidrs
	} else {
		t.info.IPs += t.prefixes
		t.info.Skipped += t.failed
	}
	return nil
}

// tagCollector adds a picked list's items to c. Its prefixes wait for the end, each once, where an
// inverted list's are skipped: it matches every address but them, which no entry stands for. Past
// MaxEntries of them it keeps none, since the list is then too long unless it turns out inverted.
type tagCollector struct {
	c             *collector
	prefixes      map[netip.Prefix]bool
	over          bool
	cidrs, failed int // As tagCounter counts them.
}

// site stores a name only where it may become an entry, so the names c holds stay within a small
// multiple of the entries they fold into, however often a bundle repeats them.
func (t *tagCollector) site(kind uint64, value []byte) error {
	name := strings.ToLower(string(value))
	switch {
	case kind == geoRootDomain && hostname(name):
		return t.c.suffix(name)
	case kind == geoFull && hostname(name):
		return t.c.full(name)
	}
	t.c.skipped++ // Plain is a keyword, Regex a pattern, and anything else no name.
	return t.c.tick()
}

func (t *tagCollector) ip(addr []byte, bits uint64, ok bool) error {
	t.cidrs++
	prefixes, ok := cidrPrefixes(addr, bits, ok)
	if !ok {
		t.failed++
	}
	for _, p := range prefixes {
		if t.over || t.prefixes[p] {
			continue
		}
		t.prefixes[p] = true
		if len(t.prefixes) > MaxEntries {
			t.c.shared.release(len(t.prefixes) - 1)
			t.over, t.prefixes = true, nil
			break
		}
		if err := t.c.shared.hold(1); err != nil {
			return err
		}
	}
	return t.c.tick()
}

func (t *tagCollector) end(inverse bool) error {
	t.c.shared.release(len(t.prefixes)) // Each moves to c, which holds it again once.
	if inverse {
		t.c.skipped += t.cidrs
		return nil
	}
	t.c.skipped += t.failed
	if t.over {
		return ErrTooManyEntries
	}
	for p := range t.prefixes {
		if err := t.c.prefix(p); err != nil {
			return err
		}
	}
	return nil
}

// cidrPrefixes is the least public IPv4 prefixes covering a CIDR, and false for one IPv6, malformed,
// or with unroutable addresses in it, whatever of it is public still counting.
func cidrPrefixes(addr []byte, bits uint64, ok bool) ([]netip.Prefix, bool) {
	if !ok || len(addr) != 4 || bits > 32 {
		return nil, false
	}
	p := netip.PrefixFrom(netip.AddrFrom4([4]byte(addr)), int(bits)).Masked()
	lo := uint64(ipv4(p.Addr()))
	prefixes, trimmed := publicCover(lo, lo+1<<(32-bits)-1)
	return prefixes, !trimmed
}

// walkGeoDat reads a bundle from r, handing each tagged list's items to what visit returns for its
// name. A tagged list names itself before its items, as every protobuf encoder writes it, and the
// bundle is one format throughout. It stops once ctx is done.
func walkGeoDat(ctx context.Context, r io.Reader, visit func(name string) geoVisitor) (Format, error) {
	p := &pbReader{r: bufio.NewReaderSize(&capped{r: r, left: MaxBundleBytes}, 64<<10), ctx: ctx}
	var format Format
	lists := 0
	for {
		if err := p.tick(); err != nil {
			return "", err
		}
		tag, err := p.uvarint()
		if errors.Is(err, io.EOF) { // Only between fields: a varint cut short is ErrBinaryFormat.
			if err := ctx.Err(); err != nil {
				return "", err
			}
			return format, nil
		}
		if err != nil {
			return "", err
		}
		if !fieldTag(tag) {
			return "", ErrBinaryFormat
		}
		n, err := p.length(tag, 1<<62)
		if err != nil {
			return "", err
		}
		if tag != 1<<3|wireLen {
			if err := p.skipField(tag, n); err != nil {
				return "", err
			}
			continue
		}
		if n > maxGeoEntry {
			return "", ErrTooLarge
		}
		if lists++; lists > MaxGeoTags {
			return "", ErrTooManyTags
		}
		if err := p.entry(p.n+int64(n), &format, visit); err != nil {
			return "", err
		}
	}
}

// entry reads one GeoSite or GeoIP, ending at end.
func (p *pbReader) entry(end int64, format *Format, visit func(string) geoVisitor) error {
	var v geoVisitor
	inverse := false
	for p.n < end {
		if err := p.tick(); err != nil {
			return err
		}
		tag, err := p.uvarint()
		if err != nil {
			return truncated(err)
		}
		if !fieldTag(tag) {
			return ErrBinaryFormat
		}
		n, err := p.length(tag, uint64(end-p.n))
		if err != nil {
			return err
		}
		switch {
		case tag == 1<<3|wireLen && v == nil:
			raw, err := p.take(n, MaxTag)
			if err != nil {
				return err
			}
			name := TagKey(string(raw))
			if !ValidTag(name) {
				v = skipTag{}
				continue
			}
			v = visit(name)
		case tag == 2<<3|wireLen && v == nil:
			return ErrBinaryFormat // Items before the name.
		case tag == 2<<3|wireLen:
			if err := p.item(n, format, v); err != nil {
				return err
			}
		case tag == 3<<3|wireVarint:
			if err := settle(format, FormatGeoIP); err != nil {
				return err
			}
			inverse = n != 0
		default:
			if tag == 3<<3|wireLen {
				if err := settle(format, FormatGeoSite); err != nil {
					return err
				}
			}
			if err := p.skipField(tag, n); err != nil {
				return err
			}
		}
	}
	if p.n != end {
		return ErrBinaryFormat
	}
	if v == nil {
		return nil // A list with no name, which nobody can pick.
	}
	return v.end(inverse)
}

// item reads one Domain or CIDR, which say which they are by their fields: only a CIDR has bytes as
// field 1, and only a Domain a varint there or bytes as field 2. Its bytes are the reader's to reuse
// once v has them, so v keeps none of them. One too large to hold is framed as well, field by field
// as it streams past, and counted as skipped.
func (p *pbReader) item(n uint64, format *Format, v geoVisitor) error {
	if n > maxGeoItem {
		if err := p.bigItem(n, format); err != nil {
			return err
		}
		return v.ip(nil, 0, false) // Counted as skipped, whichever it was.
	}
	raw, err := p.scratch(n)
	if err != nil {
		return err
	}
	w := wire{b: raw}
	var kind, bits uint64
	var value, addr []byte
	site, cidr := false, false
	for len(w.b) > 0 && w.err == nil {
		switch tag := w.uvarint(); tag {
		case 1<<3 | wireVarint:
			kind, site = w.uvarint(), true
		case 2<<3 | wireLen:
			value, site = w.take(w.uvarint()), true
		case 1<<3 | wireLen:
			addr, cidr = w.take(w.uvarint()), true
		case 2<<3 | wireVarint:
			bits = w.uvarint()
		default:
			w.skipField(tag)
		}
	}
	switch {
	case w.err != nil || site && cidr:
		return ErrBinaryFormat
	case site:
		if err := settle(format, FormatGeoSite); err != nil {
			return err
		}
		return v.site(kind, value)
	case cidr:
		if err := settle(format, FormatGeoIP); err != nil {
			return err
		}
		return v.ip(addr, bits, true)
	}
	return v.ip(nil, 0, false) // Empty: no name and no address.
}

// bigItem reads past an item of n bytes, larger than maxGeoItem, keeping none of it: its fields frame
// to its end, and it is a Domain or a CIDR, of the bundle's format, as item has it.
func (p *pbReader) bigItem(n uint64, format *Format) error {
	end := p.n + int64(n)
	site, cidr := false, false
	for p.n < end {
		if err := p.tick(); err != nil {
			return err
		}
		tag, err := p.uvarint()
		if err != nil {
			return truncated(err)
		}
		if !fieldTag(tag) || p.n > end {
			return ErrBinaryFormat
		}
		m, err := p.length(tag, uint64(end-p.n))
		if err != nil {
			return err
		}
		switch tag {
		case 1<<3 | wireVarint, 2<<3 | wireLen:
			site = true
		case 1<<3 | wireLen:
			cidr = true
		}
		if err := p.skipField(tag, m); err != nil {
			return err
		}
	}
	switch {
	case p.n != end || site && cidr:
		return ErrBinaryFormat
	case site:
		return settle(format, FormatGeoSite)
	case cidr:
		return settle(format, FormatGeoIP)
	}
	return nil
}

// settle fixes the bundle's format, or fails a bundle of both.
func settle(format *Format, seen Format) error {
	if *format != "" && *format != seen {
		return ErrBinaryFormat
	}
	*format = seen
	return nil
}

// pbReader reads protobuf fields from a stream, counting what it read. Nothing it skips is kept.
type pbReader struct {
	r     *bufio.Reader
	n     int64 // Bytes read.
	ctx   context.Context
	ticks int
	buf   []byte // One item at a time.
}

// tick is ctx's error, looked at once in a while.
func (p *pbReader) tick() error {
	if p.ticks++; p.ticks&(1<<12-1) == 0 {
		return p.ctx.Err()
	}
	return nil
}

// uvarint reads a varint. One longer than ten bytes, or whose tenth holds more than a uint64's last
// bit, is ErrBinaryFormat.
func (p *pbReader) uvarint() (uint64, error) {
	var v uint64
	for i := 0; i < 10; i++ {
		c, err := p.r.ReadByte()
		if err != nil {
			if i > 0 && errors.Is(err, io.EOF) {
				return 0, ErrBinaryFormat
			}
			return 0, readError(err)
		}
		p.n++
		if i == 9 && c > 1 {
			return 0, ErrBinaryFormat
		}
		v |= uint64(c&0x7f) << (7 * i)
		if c < 0x80 {
			return v, nil
		}
	}
	return 0, ErrBinaryFormat
}

// length is a field's value as a length-delimited one has it, or its varint, checked against left.
// Fixed-width fields are their width.
func (p *pbReader) length(tag uint64, left uint64) (uint64, error) {
	var n uint64
	switch tag & 7 {
	case wireVarint:
		v, err := p.uvarint()
		return v, truncated(err)
	case wireLen:
		v, err := p.uvarint()
		if err != nil {
			return 0, truncated(err)
		}
		n = v
	case 1:
		n = 8
	case 5:
		n = 4
	default:
		return 0, ErrBinaryFormat
	}
	if n > left {
		return 0, ErrBinaryFormat
	}
	return n, nil
}

// skipField reads past a field whose length gave n. A varint was read whole already.
func (p *pbReader) skipField(tag, n uint64) error {
	if tag&7 == wireVarint {
		return nil
	}
	return p.skip(n)
}

func (p *pbReader) skip(n uint64) error {
	got, err := p.r.Discard(int(n))
	p.n += int64(got)
	if err != nil {
		return truncated(readError(err))
	}
	return nil
}

// scratch reads n bytes, at most maxGeoItem, into the buffer the last call gave.
func (p *pbReader) scratch(n uint64) ([]byte, error) {
	if n > maxGeoItem {
		return nil, ErrBinaryFormat
	}
	if uint64(cap(p.buf)) < n {
		p.buf = make([]byte, n, max(n, 256))
	}
	b := p.buf[:n]
	got, err := io.ReadFull(p.r, b)
	p.n += int64(got)
	if err != nil {
		return nil, truncated(readError(err))
	}
	return b, nil
}

func (p *pbReader) take(n uint64, limit int) ([]byte, error) {
	if n > uint64(limit) {
		return nil, ErrBinaryFormat
	}
	b := make([]byte, n)
	got, err := io.ReadFull(p.r, b)
	p.n += int64(got)
	if err != nil {
		return nil, truncated(readError(err))
	}
	return b, nil
}

// readError keeps what the stream failed with, so a fetch can name it; a bundle that ends early is
// one this reader can't follow.
func readError(err error) error {
	if errors.Is(err, io.EOF) || errors.Is(err, ErrTooLarge) || errors.Is(err, ErrBinaryFormat) ||
		errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return err
	}
	return fmt.Errorf("reading the bundle: %w", err)
}

// truncated is a field cut short.
func truncated(err error) error {
	if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
		return ErrBinaryFormat
	}
	return err
}

// capped fails a stream past left bytes with ErrTooLarge instead of truncating it.
type capped struct {
	r    io.Reader
	left int64
}

func (c *capped) Read(b []byte) (int, error) {
	if int64(len(b)) > c.left+1 {
		b = b[:c.left+1]
	}
	n, err := c.r.Read(b)
	if c.left -= int64(n); c.left < 0 {
		return n, ErrTooLarge
	}
	return n, err
}

// skipField reads past a field of a message held whole. A tag no field can have fails it.
func (w *wire) skipField(tag uint64) {
	if !fieldTag(tag) {
		w.fail()
		return
	}
	switch tag & 7 {
	case wireVarint:
		w.uvarint()
	case wireLen:
		w.take(w.uvarint())
	case 1:
		w.take(8)
	case 5:
		w.take(4)
	default:
		w.fail()
	}
}
