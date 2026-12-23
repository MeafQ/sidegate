// Package smartdns serves bridge-specific DNS policies and a shared, reversible
// pool of synthetic IPv4 addresses. Relay admission uses the receiving bridge's
// current matcher, independent of where the address was issued.
package smartdns

import (
	"fmt"
	"strings"
	"sync"
	"weak"

	"sidegate/internal/domain"
)

const MaxRules = domain.MaxRules

type Action uint8

const (
	ActionDirect Action = iota
	ActionProxy
	ActionBlock
)

type Rule struct {
	ID      domain.RuleID
	Action  Action
	Domains []string // full: and domain: entries from rulelist.
	Mirror  bool     // Preserve a Direct domain ahead of later IP claims.
}

type Match struct {
	RuleID    domain.RuleID
	RuleIndex uint8
	Action    Action
	Mirror    bool
}

// Matcher is immutable. Only the winning index for each key survives compilation.
type Matcher struct {
	exact, suffix map[string]uint8
	rules         []Match
	first         uint8 // The earliest rule that holds a domain, MaxRules with none.
}

// Compile preserves route order, including the positions of IP-only rules.
func Compile(rules []Rule) (*Matcher, error) {
	if len(rules) > MaxRules {
		return nil, domain.ErrTooManyRules
	}
	m := &Matcher{exact: make(map[string]uint8), suffix: make(map[string]uint8), first: MaxRules}
	for i, r := range rules {
		if r.Action > ActionBlock {
			return nil, fmt.Errorf("smartdns: invalid action for rule %q", r.ID)
		}
		m.rules = append(m.rules, Match{r.ID, uint8(i), r.Action, r.Mirror})
		if len(r.Domains) > 0 {
			m.first = min(m.first, uint8(i))
		}
		for _, entry := range r.Domains {
			kind, name, _ := strings.Cut(entry, ":")
			name = canonical(name)
			if name == "" || (kind != "full" && kind != "domain") {
				return nil, fmt.Errorf("smartdns: invalid domain entry %q", entry)
			}
			table := m.suffix
			if kind == "full" {
				table = m.exact
			}
			if _, found := table[name]; !found {
				table[name] = uint8(i)
			}
		}
	}
	return m, nil
}

func canonical(name string) string {
	return strings.ToLower(strings.TrimSuffix(name, "."))
}

// Match takes one lookup per label plus one exact lookup, regardless of list size.
// A more specific match cannot override an earlier rule.
func (m *Matcher) Match(qname string) (Match, bool) {
	if m == nil {
		return Match{}, false
	}
	name := canonical(qname)
	best, ok := m.exact[name]
	if !ok {
		best = MaxRules
	}
	for end := len(name); end > 0 && best != 0; {
		dot := strings.LastIndexByte(name[:end], '.')
		if i, found := m.suffix[name[dot+1:]]; found && i < best {
			best = i
		}
		end = dot
	}
	if best == MaxRules {
		return Match{}, false
	}
	return m.rules[best], true
}

// MatcherCache shares live matchers across bridges without keeping obsolete
// route revisions and their lists alive. The zero value is ready for use.
type MatcherCache struct {
	mu      sync.Mutex
	entries map[string]weak.Pointer[Matcher]
}

// Compile's key must identify the ordered route revision and its ruleset digests.
func (c *MatcherCache) Compile(key string, rules []Rule) (*Matcher, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if m := c.entries[key].Value(); m != nil {
		return m, nil
	}
	m, err := Compile(rules)
	if err != nil {
		return nil, err
	}
	if c.entries == nil {
		c.entries = make(map[string]weak.Pointer[Matcher])
	}
	for k, ref := range c.entries {
		if ref.Value() == nil {
			delete(c.entries, k)
		}
	}
	c.entries[key] = weak.Make(m)
	return m, nil
}
