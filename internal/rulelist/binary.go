package rulelist

import (
	"context"
	"encoding/binary"
	"errors"
	"io"
	"math/bits"
	"net/netip"
	"strings"

	"github.com/klauspost/compress/zstd"

	"sidegate/internal/domain"
)

// maxDecodedBinary bounds what one compiled rule-set decompresses to, whatever its compressed size, so a
// bomb can't hold the gateway's memory.
const maxDecodedBinary = 32 << 20

// maxKeys bounds the distinct domain keys one rule-set may store before folding. A list within
// MaxEntries holds at most three keys per entry: x, the names below it, and its one-level wildcard. A
// key repeated counts once.
const maxKeys = 3 * MaxEntries

// maxKeyBytes bounds the bytes of the names one rule-set stores: a suffix stores its name twice, exact
// and as the names below it, so no more than two text lists as long as one may be. A trie's keys share
// their prefixes, so it would otherwise spell out far more than it decodes to.
const maxKeyBytes = 2 * MaxRemoteBytes

// maxDepth bounds a trie path: the longest name and a two-byte marker.
const maxDepth = maxDomain + 2

// maxLogicalDepth bounds how deeply a sing-box logical rule nests.
const maxLogicalDepth = 8

// parseBinary reads a compiled rule-set: sing-box .srs or Mihomo .mrs, until ctx is done. Any other
// binary, and a rule-set its reader can't follow, is ErrBinaryFormat.
func parseBinary(ctx context.Context, text string) (Parsed, error) {
	switch {
	case isSRS(text):
		return decodeSRS(ctx, text)
	case strings.HasPrefix(text, zstdMagic):
		return decodeMRS(ctx, text)
	}
	return Parsed{}, ErrBinaryFormat
}

// compiledHead says head, the start of a body, begins a compiled rule-set, whose decoding is heavy.
func compiledHead(head []byte) bool {
	return strings.HasPrefix(string(head), srsMagic) || strings.HasPrefix(string(head), zstdMagic)
}

// readCapped reads all of r, refusing more than maxDecodedBinary as ErrTooLarge and a corrupt stream as
// ErrBinaryFormat, and stopping once ctx is done. Too much read wins over a fault met with it, and a
// zstd frame that declares more than the cap is too large too, though its decoder refuses it before
// reading any.
func readCapped(ctx context.Context, r io.Reader) ([]byte, error) {
	b, err := io.ReadAll(io.LimitReader(ctxReader{ctx: ctx, r: r}, maxDecodedBinary+1))
	switch {
	case len(b) > maxDecodedBinary, errors.Is(err, zstd.ErrDecoderSizeExceeded):
		return nil, ErrTooLarge
	case ctx.Err() != nil:
		return nil, ctx.Err()
	case err != nil:
		return nil, ErrBinaryFormat
	}
	return b, nil
}

// ctxReader fails once ctx is done.
type ctxReader struct {
	ctx context.Context
	r   io.Reader
}

func (c ctxReader) Read(b []byte) (int, error) {
	if err := c.ctx.Err(); err != nil {
		return 0, err
	}
	return c.r.Read(b)
}

// collector gathers a compiled rule-set's or a bundle's entries. Domains wait for the end, where a name
// stored both exact and as the names below it folds into one suffix before anything counts against
// MaxEntries. It stops once ctx is done.
type collector struct {
	suffixes, below, exact map[string]bool
	ips                    map[string]bool
	keys                   int
	skipped                domain.Skipped
	bytes                  int // Of the names stored.
	ctx                    context.Context
	ticks                  int
	shared                 *inflight // What the collectors of one read hold together, or nil for one alone.
}

func newCollector(ctx context.Context) *collector {
	return &collector{suffixes: map[string]bool{}, below: map[string]bool{}, exact: map[string]bool{}, ips: map[string]bool{}, ctx: ctx}
}

// sharing counts what c holds against what every collector of its read holds together.
func (c *collector) sharing(f *inflight) *collector {
	c.shared = f
	return c
}

// MaxHeld bounds the keys and prefixes every collector of one read holds together, so lists that pick
// one bundle's tags many times over hold no more while it is read than one list as long as it may be.
const MaxHeld = maxKeys

// ErrOverBudget is a read whose lists together hold more than MaxHeld: more than the routing has room
// for, whatever they would fold into.
var ErrOverBudget = errors.New("The lists together would hold more than the gateway has room for")

// inflight is what the collectors of one read hold together. A nil one counts nothing.
type inflight struct{ held int }

func (f *inflight) hold(n int) error {
	if f == nil {
		return nil
	}
	if f.held += n; f.held > MaxHeld {
		return ErrOverBudget
	}
	return nil
}

func (f *inflight) release(n int) {
	if f != nil {
		f.held -= n
	}
}

// tick is ctx's error, looked at once in a while.
func (c *collector) tick() error {
	if c.ticks++; c.ticks&(1<<12-1) == 0 {
		return c.ctx.Err()
	}
	return nil
}

func (c *collector) key() error {
	if c.keys++; c.keys >= maxKeys {
		return ErrTooManyEntries
	}
	if err := c.shared.hold(1); err != nil {
		return err
	}
	return c.tick()
}

// store adds name to set, counting it as a key only the first time. A name that is no host name is
// never stored, as no entry stands for it.
func (c *collector) store(set map[string]bool, name string) error {
	name = ascii(name)
	switch {
	case set[name]:
		return c.tick()
	case !hostname(name):
		return c.unmatched(Invalid)
	}
	if c.bytes += len(name); c.bytes > maxKeyBytes {
		return ErrTooLarge
	}
	set[name] = true
	return c.key()
}

// suffix is name and every name below it.
func (c *collector) suffix(name string) error { return c.store(c.suffixes, name) }

// under is every name below name but not name itself. It stands as a suffix only beside name exact.
func (c *collector) under(name string) error { return c.store(c.below, name) }

func (c *collector) full(name string) error { return c.store(c.exact, name) }

// unmatched is a key no entry stands for without matching more than it does.
func (c *collector) unmatched(fault Fault) error {
	skip(&c.skipped, fault)
	return c.key()
}

// ipRange adds the least IPv4 prefixes that cover the public addresses from through to, each as a line
// would be. A range with unroutable addresses in it is skipped once, whatever of it is public still
// counting; an IPv6 or malformed range is skipped.
func (c *collector) ipRange(from, to netip.Addr) error {
	if !from.Is4() || !to.Is4() || to.Less(from) {
		fault := Invalid
		if from.Is6() && to.Is6() {
			fault = IPv6
		}
		skip(&c.skipped, fault)
		return c.tick()
	}
	prefixes, trimmed := publicCover(uint64(ipv4(from)), uint64(ipv4(to)))
	if trimmed {
		skip(&c.skipped, Private)
	}
	for _, p := range prefixes {
		if err := c.prefix(p); err != nil {
			return err
		}
	}
	return c.tick()
}

// prefix adds one public IPv4 prefix.
func (c *collector) prefix(p netip.Prefix) error {
	if key := p.String(); !c.ips[key] {
		c.ips[key] = true
		if len(c.ips) > MaxEntries {
			return ErrTooManyEntries
		}
		if err := c.shared.hold(1); err != nil {
			return err
		}
	}
	return c.tick()
}

// publicCover is the least IPv4 prefixes covering the public addresses lo through hi, and whether
// unroutable ones were taken out.
func publicCover(lo, hi uint64) (prefixes []netip.Prefix, trimmed bool) {
	public, trimmed := routable(lo, hi)
	for _, r := range public {
		prefixes = append(prefixes, coverRange(addr4(r[0]), addr4(r[1]))...)
	}
	return prefixes, trimmed
}

// routable is lo through hi less every unroutable range, and whether that took anything out.
func routable(lo, hi uint64) (public [][2]uint64, trimmed bool) {
	for _, p := range unroutable { // In order, and apart.
		first := uint64(ipv4(p.Addr()))
		last := first + 1<<(32-p.Bits()) - 1
		if last < lo || first > hi {
			continue
		}
		trimmed = true
		if first > lo {
			public = append(public, [2]uint64{lo, first - 1})
		}
		if last >= hi {
			return public, trimmed
		}
		lo = last + 1
	}
	return append(public, [2]uint64{lo, hi}), trimmed
}

// finish folds and checks the domains. A suffix is any DNS name, a single label too, since its syntax
// says it is one; so is a name stored exact beside the names below it. An exact name alone needs a dot,
// as a pasted one does. The names below one not stored exact have no entry that leaves the name out.
// Every name stored is a host name. The entries are counted before any of them is written out.
func (c *collector) finish() (Parsed, error) {
	for name := range c.below {
		switch {
		case c.exact[name]:
			c.suffixes[name] = true
		case !c.suffixes[name]:
			skip(&c.skipped, Invalid)
		}
	}
	for name := range c.exact {
		switch {
		case c.suffixes[name]:
			delete(c.exact, name)
		case !strings.Contains(name, "."):
			delete(c.exact, name)
			skip(&c.skipped, Invalid)
		}
	}
	if len(c.suffixes)+len(c.exact)+len(c.ips) > MaxEntries {
		return Parsed{}, ErrTooManyEntries
	}
	domains := make(map[string]bool, len(c.suffixes)+len(c.exact))
	for name := range c.suffixes {
		domains["domain:"+name] = true
	}
	for name := range c.exact {
		domains["full:"+name] = true
	}
	p, err := finish(domains, c.ips, c.skipped)
	if err != nil {
		return Parsed{}, err
	}
	if err := c.ctx.Err(); err != nil { // Looked at once the entries are sorted and hashed, as that takes time too.
		return Parsed{}, err
	}
	return p, nil
}

// coverRange is the least list of IPv4 prefixes whose union is from through to, both IPv4 and in order.
func coverRange(from, to netip.Addr) []netip.Prefix {
	lo, hi := uint64(ipv4(from)), uint64(ipv4(to))
	var out []netip.Prefix
	for lo <= hi {
		size := 32
		if lo != 0 {
			size = bits.TrailingZeros64(lo)
		}
		for lo+(1<<size)-1 > hi {
			size--
		}
		out = append(out, netip.PrefixFrom(addr4(lo), 32-size))
		lo += 1 << size
	}
	return out
}

func ipv4(a netip.Addr) uint32 {
	b := a.As4()
	return binary.BigEndian.Uint32(b[:])
}

func addr4(v uint64) netip.Addr {
	var a [4]byte
	binary.BigEndian.PutUint32(a[:], uint32(v))
	return netip.AddrFrom4(a)
}

// wire reads a decompressed rule-set. Every length is checked against what is left before anything is
// allocated for it.
type wire struct {
	b   []byte
	err error
}

// fail marks the rule-set as one this reader can't follow.
func (w *wire) fail() {
	if w.err == nil {
		w.err = ErrBinaryFormat
	}
}

func (w *wire) byte() byte {
	if w.err != nil || len(w.b) < 1 {
		w.fail()
		return 0
	}
	c := w.b[0]
	w.b = w.b[1:]
	return c
}

func (w *wire) take(n uint64) []byte {
	if w.err != nil || n > uint64(len(w.b)) {
		w.fail()
		return nil
	}
	out := w.b[:n:n]
	w.b = w.b[n:]
	return out
}

func (w *wire) uvarint() uint64 {
	if w.err != nil {
		return 0
	}
	v, n := binary.Uvarint(w.b)
	if n <= 0 {
		w.fail()
		return 0
	}
	w.b = w.b[n:]
	return v
}

func (w *wire) u64() uint64 {
	b := w.take(8)
	if b == nil {
		return 0
	}
	return binary.BigEndian.Uint64(b)
}

// words reads n big-endian uint64s.
func (w *wire) words(n uint64) []uint64 {
	if n > uint64(len(w.b))/8 {
		w.fail()
		return nil
	}
	b := w.take(n * 8)
	out := make([]uint64, n)
	for i := range out {
		out[i] = binary.BigEndian.Uint64(b[i*8:])
	}
	return out
}

// trie is the LOUDS-encoded succinct set both sing-box and Mihomo store domains in, each key reversed.
// Nodes are numbered in breadth-first order from the root, 0. labelBitmap holds, node by node, a 0 for
// each edge and a 1 to end the node; the k-th 0 overall is the edge into node k+1, labelled labels[k].
// leaves marks the nodes a key ends at.
type trie struct {
	leaves, labelBitmap []uint64
	labels              []byte
}

func bitAt(bm []uint64, i int) bool {
	return i >= 0 && i>>6 < len(bm) && bm[i>>6]&(1<<uint(i&63)) != 0
}

// keys calls f with each stored key, back in reading order, until f fails. A malformed trie is
// ErrBinaryFormat: every edge leads to a later node, so the walk visits each node at most once.
func (t trie) keys(f func(string) error) error {
	ranks := make([]int, len(t.labelBitmap)+1) // ranks[w] is the ones before word w.
	for w, word := range t.labelBitmap {
		ranks[w+1] = ranks[w] + bits.OnesCount64(word)
	}
	// start is where node's edges begin in labelBitmap: just past the node-th one, counting from 1.
	start := func(node int) (int, bool) {
		if node == 0 {
			return 0, true
		}
		if node > ranks[len(ranks)-1] {
			return 0, false
		}
		lo, hi := 0, len(t.labelBitmap)
		for lo < hi { // The first word whose ones reach node.
			mid := (lo + hi) / 2
			if ranks[mid+1] < node {
				lo = mid + 1
			} else {
				hi = mid
			}
		}
		word := t.labelBitmap[lo]
		for range node - ranks[lo] - 1 {
			word &= word - 1
		}
		return lo<<6 + bits.TrailingZeros64(word) + 1, true
	}
	path := make([]byte, 0, maxDepth)
	var walk func(node, at int) error
	walk = func(node, at int) error {
		if bitAt(t.leaves, node) {
			key := make([]byte, len(path))
			for i, c := range path {
				key[len(path)-1-i] = c
			}
			if err := f(string(key)); err != nil {
				return err
			}
		}
		for ; !bitAt(t.labelBitmap, at); at++ {
			edge := at - node
			if at>>6 >= len(t.labelBitmap) || edge < 0 || edge >= len(t.labels) || len(path) >= maxDepth {
				return ErrBinaryFormat
			}
			child := edge + 1
			from, ok := start(child)
			if !ok || child <= node {
				return ErrBinaryFormat
			}
			path = append(path, t.labels[edge])
			if err := walk(child, from); err != nil {
				return err
			}
			path = path[:len(path)-1]
		}
		return nil
	}
	if len(t.labelBitmap) == 0 {
		return nil
	}
	return walk(0, 0)
}
