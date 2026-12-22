package rulelist

import (
	"context"
	"net/netip"
	"strings"

	"github.com/klauspost/compress/zstd"
)

// Mihomo's compiled rule-set: a zstd stream of "MRS\x01", a behavior byte, a big-endian int64 rule
// count, an int64-length extra block, and the behavior's set. See mihomo rules/provider/mrs_reader.go.
const (
	zstdMagic = "\x28\xb5\x2f\xfd"
	mrsMagic  = "MRS\x01"

	mrsDomain = 0
	mrsIPCIDR = 1

	// mrsMaxWindow bounds the zstd window: Mihomo writes rule-sets with the default, far below it.
	mrsMaxWindow = 8 << 20
)

func decodeMRS(ctx context.Context, text string) (Parsed, error) {
	zr, err := zstd.NewReader(strings.NewReader(text), zstd.WithDecoderConcurrency(1), zstd.WithDecoderLowmem(true),
		zstd.WithDecoderMaxWindow(mrsMaxWindow), zstd.WithDecoderMaxMemory(maxDecodedBinary))
	if err != nil {
		return Parsed{}, ErrBinaryFormat
	}
	defer zr.Close()
	raw, err := readCapped(ctx, zr)
	if err != nil {
		return Parsed{}, err
	}
	w := &wire{b: raw}
	if string(w.take(uint64(len(mrsMagic)))) != mrsMagic {
		return Parsed{}, ErrBinaryFormat
	}
	behavior := w.byte()
	w.u64() // The rule count, which the set itself bounds.
	w.take(w.u64())
	if w.byte() != 1 || w.err != nil {
		return Parsed{}, ErrBinaryFormat
	}
	c := newCollector(ctx)
	switch behavior {
	case mrsDomain:
		t := trie{leaves: w.words(w.u64()), labelBitmap: w.words(w.u64()), labels: w.take(w.u64())}
		if w.err != nil {
			return Parsed{}, w.err
		}
		if err := t.keys(c.mrsKey); err != nil {
			return Parsed{}, err
		}
	case mrsIPCIDR:
		for n := w.u64(); n > 0 && w.err == nil; n-- {
			if rr := w.take(32); rr != nil {
				from, to := netip.AddrFrom16([16]byte(rr[:16])), netip.AddrFrom16([16]byte(rr[16:]))
				if err := c.ipRange(from.Unmap(), to.Unmap()); err != nil {
					return Parsed{}, err
				}
			}
		}
	default:
		return Parsed{}, ErrBinaryFormat
	}
	if w.err != nil {
		return Parsed{}, w.err
	}
	return c.finish()
}

// mrsKey reads one key of Mihomo's domain set: "+.x" for the names below x, which Mihomo stores beside
// x for a "+.x" rule; "*.x" for one label below x, which no entry stands for; or x alone. The names below
// x make a suffix only beside x itself.
func (c *collector) mrsKey(key string) error {
	if strings.HasPrefix(key, "*.") {
		return c.unmatched(Pattern)
	}
	for _, below := range []string{"+.", "."} {
		if name, ok := strings.CutPrefix(key, below); ok {
			return c.under(name)
		}
	}
	return c.full(key)
}
