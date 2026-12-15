package smartdns

import (
	"cmp"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"iter"
	"math"
	"math/bits"
	"net/netip"
	"slices"
	"sort"
	"sync"
	"weak"

	"sidegate/internal/domain"
)

// MaxCompiledIPSetEntries bounds the kernel set after splitting around Direct holes.
const MaxCompiledIPSetEntries = 524_288

var ErrIPSetTooLarge = errors.New("smartdns: compiled IPv4 set too large")

type IPRule struct {
	ID     domain.RuleID
	Action Action
	CIDRs  []string // IPv4 prefixes from rulelist, including /32 for single addresses.
}

type IPMatch struct {
	RuleIndex int
	RuleID    domain.RuleID
	Action    Action
}

// IPMatcher is immutable. Each disjoint span points to its winning route rule.
type IPMatcher struct {
	spans      []ipSpan
	rules      []IPMatch
	candidates []netip.Prefix
	digest     string
}

type ipInterval struct{ lo, hi uint32 } // Inclusive, in network order.

type ipSpan struct {
	ipInterval
	rule uint8
}

// Keep in sync with rulelist.unroutable and runtime.privateIPv4. Even a
// catch-all rule must leave these destinations to the gateway.
var directIPv4 = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),
	netip.MustParsePrefix("10.0.0.0/8"),
	netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("127.0.0.0/8"),
	netip.MustParsePrefix("169.254.0.0/16"),
	netip.MustParsePrefix("172.16.0.0/12"),
	netip.MustParsePrefix("192.168.0.0/16"),
	ReservedPrefix,
	netip.MustParsePrefix("224.0.0.0/4"),
	netip.MustParsePrefix("240.0.0.0/4"),
}

func ipv4Number(addr netip.Addr) uint32 {
	b := addr.As4()
	return binary.BigEndian.Uint32(b[:])
}

func interval(p netip.Prefix) ipInterval {
	lo := ipv4Number(p.Masked().Addr())
	return ipInterval{lo, lo | (^uint32(0) >> p.Bits())}
}

func exclusions(exclude []netip.Prefix) ([]ipInterval, error) {
	claimed := make([]ipInterval, 0, len(directIPv4)+len(exclude))
	for _, p := range directIPv4 {
		claimed = append(claimed, interval(p))
	}
	for _, p := range exclude {
		if !p.IsValid() || !p.Addr().Is4() {
			return nil, fmt.Errorf("smartdns: invalid IPv4 exclusion %q", p)
		}
		claimed = append(claimed, interval(p))
	}
	return coalesce(claimed), nil
}

// CompileIP applies the first matching rule, with gateway addresses and
// private networks claimed as Direct before any route rule.
func CompileIP(rules []IPRule, def Action, exclude []netip.Prefix) (*IPMatcher, error) {
	claimed, err := exclusions(exclude)
	if err != nil {
		return nil, err
	}
	return compileIP(rules, def, claimed)
}

func compileIP(rules []IPRule, def Action, claimed []ipInterval) (*IPMatcher, error) {
	if len(rules) > MaxRules {
		return nil, domain.ErrTooManyRules
	}
	if def > ActionBlock {
		return nil, fmt.Errorf("smartdns: invalid default action %d", def)
	}
	m := &IPMatcher{rules: make([]IPMatch, len(rules)+1)}
	for i, r := range rules {
		if r.Action > ActionBlock {
			return nil, fmt.Errorf("smartdns: invalid action for rule %q", r.ID)
		}
		if len(r.CIDRs) == 0 {
			continue
		}
		ranges := make([]ipInterval, len(r.CIDRs))
		for j, cidr := range r.CIDRs {
			p, err := netip.ParsePrefix(cidr)
			if err != nil || !p.Addr().Is4() {
				return nil, fmt.Errorf("smartdns: invalid IPv4 prefix %q for rule %q", cidr, r.ID)
			}
			ranges[j] = interval(p)
		}
		ranges = coalesce(ranges)
		if r.Action != ActionDirect {
			m.rules[i] = IPMatch{i, r.ID, r.Action}
			m.addUnclaimed(uint8(i), ranges, claimed)
		}
		// Union with the whole rule is identical to union with its unclaimed part.
		if def != ActionDirect || i+1 < len(rules) {
			claimed = mergeClaims(claimed, ranges)
		}
	}
	if def != ActionDirect {
		i := len(rules)
		m.rules[i] = IPMatch{RuleIndex: i, Action: def}
		m.addUnclaimed(uint8(i), []ipInterval{{0, math.MaxUint32}}, claimed)
	}
	if m.Empty() {
		return &IPMatcher{}, nil
	}
	// Each rule was coalesced before subtraction, so adjacent spans here
	// necessarily belong to different rules.
	slices.SortFunc(m.spans, func(a, b ipSpan) int { return cmp.Compare(a.lo, b.lo) })
	if err := m.compileCandidates(); err != nil {
		return nil, err
	}
	return m, nil
}

func appendInterval(out []ipInterval, r ipInterval) []ipInterval {
	if n := len(out); n > 0 && uint64(r.lo) <= uint64(out[n-1].hi)+1 {
		out[n-1].hi = max(out[n-1].hi, r.hi)
		return out
	}
	return append(out, r)
}

func coalesce(ranges []ipInterval) []ipInterval {
	slices.SortFunc(ranges, func(a, b ipInterval) int { return cmp.Compare(a.lo, b.lo) })
	out := ranges[:0]
	for _, r := range ranges {
		out = appendInterval(out, r)
	}
	return out
}

// Both inputs are already sorted and disjoint within themselves.
func mergeClaims(a, b []ipInterval) []ipInterval {
	out := make([]ipInterval, 0, len(a)+len(b))
	for len(a) > 0 || len(b) > 0 {
		if len(a) == 0 || len(b) > 0 && b[0].lo < a[0].lo {
			a, b = b, a
		}
		out = appendInterval(out, a[0])
		a = a[1:]
	}
	return out
}

// Sweep both lists once. A claim covering the end of a range may also
// cover the start of the next one, so keep it until we pass its end.
func (m *IPMatcher) addUnclaimed(rule uint8, ranges, claimed []ipInterval) {
	m.spans = slices.Grow(m.spans, len(ranges))
nextRange:
	for _, r := range ranges {
		for len(claimed) > 0 && claimed[0].lo <= r.hi {
			c := claimed[0]
			if c.lo > r.lo {
				m.spans = append(m.spans, ipSpan{ipInterval{r.lo, c.lo - 1}, rule})
			}
			if c.hi >= r.hi {
				continue nextRange
			}
			r.lo = max(r.lo, c.hi+1)
			claimed = claimed[1:]
		}
		m.spans = append(m.spans, ipSpan{r, rule})
	}
}

// Match returns only Proxy and Block winners. Direct and unlisted addresses miss.
func (m *IPMatcher) Match(addr netip.Addr) (IPMatch, bool) {
	addr = addr.Unmap()
	if m == nil || !addr.Is4() {
		return IPMatch{}, false
	}
	ip := ipv4Number(addr)
	i := sort.Search(len(m.spans), func(i int) bool { return m.spans[i].hi >= ip })
	if i == len(m.spans) || m.spans[i].lo > ip {
		return IPMatch{}, false
	}
	return m.rules[m.spans[i].rule], true
}

func (m *IPMatcher) Empty() bool { return m == nil || len(m.spans) == 0 }

// CandidateCIDRs returns the minimal hash:net cover shared across bridges.
// Callers must treat the returned slice as read-only.
func (m *IPMatcher) CandidateCIDRs() []netip.Prefix {
	if m == nil {
		return nil
	}
	return m.candidates
}

// CandidateDigest is the first 12 hex digits of SHA-256 over the ordered
// candidate prefixes, one per line with a trailing newline.
func (m *IPMatcher) CandidateDigest() string {
	if m.Empty() {
		sum := sha256.Sum256(nil)
		return hex.EncodeToString(sum[:6])
	}
	return m.digest
}

func (m *IPMatcher) compileCandidates() error {
	// Count before allocating so an over-budget cover never needs storage.
	prefixes := candidatePrefixes(m.spans)
	n := 0
	for range prefixes {
		n++
		if n > MaxCompiledIPSetEntries {
			return ErrIPSetTooLarge
		}
	}
	m.candidates = make([]netip.Prefix, 0, n)
	h := sha256.New()
	var buf [len("255.255.255.255/32\n")]byte
	for p := range prefixes {
		m.candidates = append(m.candidates, p)
		h.Write(append(p.AppendTo(buf[:0]), '\n'))
	}
	m.digest = hex.EncodeToString(h.Sum(nil)[:6])
	return nil
}

// Join abutting spans across rule and action boundaries, then take the largest
// aligned block fitting each remaining range. A /0 advances lo past MaxUint32.
func candidatePrefixes(all []ipSpan) iter.Seq[netip.Prefix] {
	return func(yield func(netip.Prefix) bool) {
		spans := all
		for len(spans) > 0 {
			lo, hi := uint64(spans[0].lo), uint64(spans[0].hi)
			spans = spans[1:]
			for len(spans) > 0 && uint64(spans[0].lo) == hi+1 {
				hi = uint64(spans[0].hi)
				spans = spans[1:]
			}
			for lo <= hi {
				size := min(bits.TrailingZeros64(lo), bits.Len64(hi-lo+1)-1)
				var addr [4]byte
				binary.BigEndian.PutUint32(addr[:], uint32(lo))
				if !yield(netip.PrefixFrom(netip.AddrFrom4(addr), 32-size)) {
					return
				}
				lo += 1 << size
			}
		}
	}
}

// IPMatcherCache shares live matchers and their kernel sets across bridges.
// The zero value is ready for use.
type IPMatcherCache struct {
	mu      sync.Mutex
	entries map[ipMatcherKey]weak.Pointer[IPMatcher]
}

type ipMatcherKey struct {
	revision, exclusions string
	def                  Action
	count                int
}

// Compile's key must identify the ordered route revision and ruleset digests.
// Include the effective exclusions separately so gateway address changes take
// effect even when the route is unchanged.
func (c *IPMatcherCache) Compile(key string, rules []IPRule, def Action, exclude []netip.Prefix) (*IPMatcher, error) {
	claimed, err := exclusions(exclude)
	if err != nil {
		return nil, err
	}
	buf := make([]byte, 0, len(claimed)*8)
	for _, r := range claimed {
		buf = binary.BigEndian.AppendUint32(buf, r.lo)
		buf = binary.BigEndian.AppendUint32(buf, r.hi)
	}
	k := ipMatcherKey{key, string(buf), def, len(rules)}

	c.mu.Lock()
	defer c.mu.Unlock()
	if m := c.entries[k].Value(); m != nil {
		return m, nil
	}
	m, err := compileIP(rules, def, claimed)
	if err != nil {
		return nil, err
	}
	if c.entries == nil {
		c.entries = make(map[ipMatcherKey]weak.Pointer[IPMatcher])
	}
	for k, ref := range c.entries {
		if ref.Value() == nil {
			delete(c.entries, k)
		}
	}
	c.entries[k] = weak.Make(m)
	return m, nil
}
