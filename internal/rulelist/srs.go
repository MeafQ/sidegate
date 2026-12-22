package rulelist

import (
	"compress/zlib"
	"context"
	"net/netip"
	"strings"
)

// sing-box's compiled rule-set: "SRS", a version byte, then a zlib stream of a uvarint rule count and
// the rules. See sing-box common/srs/binary.go.
const (
	srsMagic      = "SRS"
	srsMinVersion = 1
	srsMaxVersion = 3
)

// The rule item types a default rule is written as, each followed by its value, until srsItemFinal.
const (
	srsQueryType            = 0
	srsNetwork              = 1
	srsDomain               = 2
	srsDomainKeyword        = 3
	srsDomainRegex          = 4
	srsSourceIPCIDR         = 5
	srsIPCIDR               = 6
	srsSourcePort           = 7
	srsSourcePortRange      = 8
	srsPort                 = 9
	srsPortRange            = 10
	srsProcessName          = 11
	srsProcessPath          = 12
	srsPackageName          = 13
	srsWIFISSID             = 14
	srsWIFIBSSID            = 15
	srsAdGuardDomain        = 16
	srsProcessPathRegex     = 17
	srsNetworkType          = 18
	srsNetworkIsExpensive   = 19
	srsNetworkIsConstrained = 20
	srsItemFinal            = 0xFF
)

// The labels sing-box's domain matcher marks a suffix with, ahead of its name before the key is
// reversed: rootLabel for "x", which matches x and below it, and prefixLabel for ".x", below it only.
// sing-box 1.9 wrote a suffix "x" as x exact beside ".x". See sing common/domain/matcher.go.
const (
	srsRootLabel   = '\n'
	srsPrefixLabel = '\r'
)

func isSRS(text string) bool {
	return len(text) > len(srsMagic) && strings.HasPrefix(text, srsMagic) && text[3] >= srsMinVersion && text[3] <= srsMaxVersion
}

// srsRule is one decoded default rule's alternatives, before it is known whether the rule may stand
// for them. Each item type sets one field, as sing-box reads it, so a later item of a type replaces the
// earlier one and a rule holds at most one of each.
type srsRule struct {
	domains          *trie
	ipSet            *wire // The IP set as read, to decode only once the rule is known to stand.
	keywords, regexs int   // Alternatives no entry stands for: domain_keyword and domain_regex,
	adGuard          bool  // and adguard_domain.
	conditional      bool  // An item that is no alternative, so dropping it would broaden the rule.
}

func (r srsRule) patterns() int {
	n := r.keywords + r.regexs
	if r.adGuard {
		n++
	}
	return n
}

func decodeSRS(ctx context.Context, text string) (Parsed, error) {
	zr, err := zlib.NewReader(strings.NewReader(text[len(srsMagic)+1:]))
	if err != nil {
		return Parsed{}, ErrBinaryFormat
	}
	defer zr.Close()
	raw, err := readCapped(ctx, zr)
	if err != nil {
		return Parsed{}, err
	}
	w := &wire{b: raw}
	c := newCollector(ctx)
	for n := w.uvarint(); n > 0 && w.err == nil; n-- {
		if err := c.tick(); err != nil {
			return Parsed{}, err
		}
		r, ok := w.srsRule(0)
		if w.err != nil {
			break
		}
		if !ok || r.conditional {
			skip(&c.skipped, Conditional)
			continue
		}
		c.skipped.Pattern += r.patterns()
		if r.domains != nil {
			if err := r.domains.keys(c.srsKey); err != nil {
				return Parsed{}, err
			}
		}
		if r.ipSet != nil {
			if err := r.ipSet.srsRanges(c.ipRange); err != nil {
				return Parsed{}, err
			}
		}
	}
	if w.err != nil {
		return Parsed{}, ErrBinaryFormat
	}
	return c.finish()
}

// srsKey reads one key of a domain matcher: x and below it behind rootLabel, the names below x behind
// prefixLabel and a dot, or else an exact name. prefixLabel without the dot ends any name, which no entry
// stands for.
func (c *collector) srsKey(key string) error {
	switch {
	case key != "" && key[0] == srsRootLabel:
		return c.suffix(key[1:])
	case key != "" && key[0] == srsPrefixLabel:
		name, ok := strings.CutPrefix(key[1:], ".")
		if !ok {
			return c.unmatched(Pattern)
		}
		return c.under(name)
	}
	return c.full(key)
}

// srsRule reads one rule. ok is false for a rule that can only be skipped whole: a logical rule, or an
// inverted one, since no entry stands for either.
func (w *wire) srsRule(depth int) (r srsRule, ok bool) {
	switch w.byte() {
	case 0:
		r = w.srsDefault()
		return r, w.byte() == 0
	case 1:
		if depth >= maxLogicalDepth {
			w.fail()
			return r, false
		}
		w.byte() // AND or OR.
		for n := w.uvarint(); n > 0 && w.err == nil; n-- {
			w.srsRule(depth + 1)
		}
		w.byte() // Invert.
		return r, false
	}
	w.fail()
	return r, false
}

// srsDefault reads a default rule's items up to srsItemFinal. An item type this reader doesn't know has
// a length it can't skip, so it fails the rule-set.
func (w *wire) srsDefault() srsRule {
	var r srsRule
	for w.err == nil {
		switch item := w.byte(); item {
		case srsItemFinal:
			return r
		case srsDomain:
			t := w.srsTrie()
			r.domains = &t
		case srsDomainKeyword:
			r.keywords = w.srsStrings()
		case srsDomainRegex:
			r.regexs = w.srsStrings()
		case srsAdGuardDomain:
			w.srsTrie()
			r.adGuard = true
		case srsIPCIDR:
			set := w.srsIPSet()
			r.ipSet = &set
		case srsSourceIPCIDR:
			w.srsIPSet()
			r.conditional = true
		case srsQueryType, srsSourcePort, srsPort:
			w.uint16s()
			r.conditional = true
		case srsNetworkType:
			w.take(w.uvarint())
			r.conditional = true
		case srsNetwork, srsSourcePortRange, srsPortRange, srsProcessName, srsProcessPath, srsPackageName, srsWIFISSID, srsWIFIBSSID, srsProcessPathRegex:
			w.srsStrings()
			r.conditional = true
		case srsNetworkIsExpensive, srsNetworkIsConstrained:
			r.conditional = true
		default:
			w.fail()
		}
	}
	return r
}

// uint16s skips a uvarint count of big-endian uint16s.
func (w *wire) uint16s() {
	if n := w.uvarint(); n > uint64(len(w.b))/2 {
		w.fail()
	} else {
		w.take(n * 2)
	}
}

// srsStrings skips a uvarint count of uvarint-length strings and says how many there were.
func (w *wire) srsStrings() int {
	n := w.uvarint()
	if n > uint64(len(w.b)) {
		w.fail()
		return 0
	}
	for i := uint64(0); i < n && w.err == nil; i++ {
		w.take(w.uvarint())
	}
	return int(n)
}

// srsTrie reads a domain matcher's succinct set: a version byte, 0, then uvarint-counted leaves and
// label bitmap words and labels.
func (w *wire) srsTrie() trie {
	if w.byte() != 0 {
		w.fail()
		return trie{}
	}
	var t trie
	t.leaves = w.words(w.uvarint())
	t.labelBitmap = w.words(w.uvarint())
	t.labels = w.take(w.uvarint())
	return t
}

// srsIPSet reads past an IP set, version 1, and gives back its ranges to decode with srsRanges once
// the rule is known to stand.
func (w *wire) srsIPSet() wire {
	if w.byte() != 1 {
		w.fail()
		return wire{}
	}
	set := *w
	w.srsRanges(nil)
	set.b = set.b[:len(set.b)-len(w.b)]
	return set
}

// srsRanges reads an IP set's uint64 count, then each range as two uvarint-length addresses, calling f
// with each when f is not nil.
func (w *wire) srsRanges(f func(from, to netip.Addr) error) error {
	for n := w.u64(); n > 0 && w.err == nil; n-- {
		var rr [2]netip.Addr
		for j := range rr {
			a, ok := netip.AddrFromSlice(w.take(w.uvarint()))
			if !ok {
				w.fail()
				return w.err
			}
			rr[j] = a.Unmap()
		}
		if f != nil {
			if err := f(rr[0], rr[1]); err != nil {
				return err
			}
		}
	}
	return w.err
}
