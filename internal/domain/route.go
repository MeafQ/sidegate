package domain

import (
	"errors"
	"fmt"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"
)

type RouteID string
type RouteRevision uint64

// MaxNameLength is the most characters a connection, route or ruleset name takes. MaxRules is the most rules one
// route takes. A rule matches at most MaxInline entries of its own, in MaxInlineBytes, and at most
// MaxRefs slices of lists.
const (
	MaxNameLength  = 48
	MaxRules       = 32
	MaxInline      = 64
	MaxInlineBytes = 4 << 10
	MaxRefs        = 64
)

var (
	// ErrNoName, ErrNameTooLong and ErrNameControl refuse a name, as CheckName says.
	ErrNoName      = errors.New("a name can't be blank")
	ErrNameTooLong = fmt.Errorf("a name is at most %d characters", MaxNameLength)
	ErrNameControl = errors.New("a name can't hold a control character")
	// ErrNestedRoute refuses a route whose rule or default Exit points at another route.
	ErrNestedRoute   = errors.New("a route can't point at another route")
	ErrTooManyRules  = fmt.Errorf("a route takes at most %d rules", MaxRules)
	ErrEmptyRule     = errors.New("a rule matches at least one entry or list")
	ErrTooManyInline = fmt.Errorf("a rule holds at most %d entries of its own, in %d bytes", MaxInline, MaxInlineBytes)
	ErrRepeatedEntry = errors.New("a rule holds each entry of its own once")
	ErrTooManyRefs   = fmt.Errorf("a rule matches at most %d lists", MaxRefs)
	ErrRepeatedRef   = errors.New("a route matches each list once")
)

// CheckName returns the name an owner gives a connection, a route or a ruleset as it is kept, without
// the blanks around it. It is for new names: a stored connection's may be longer, since earlier
// releases took any.
func CheckName(name string) (string, error) {
	name = strings.TrimSpace(name)
	switch {
	case name == "":
		return "", ErrNoName
	case utf8.RuneCountInString(name) > MaxNameLength:
		return "", ErrNameTooLong
	case strings.ContainsFunc(name, unicode.IsControl):
		return "", ErrNameControl
	}
	return name, nil
}

// SliceRef names one slice of a list: the whole of a pasted list or a single feed (Slice ""), a tag of a
// .dat bundle, or one cell of a routing profile ("proxy:domains").
type SliceRef struct {
	Source MatchSourceID
	Slice  string
}

// RouteRule sends what it matches to an Exit of its own: its entries, and the slices it refers to. Its
// ID outlives its edits and moves. Inline entries are in the core's syntax, as rulelist writes them.
type RouteRule struct {
	ID     RuleID
	Inline []string
	Refs   []SliceRef
	Exit   Exit
}

// Route is a named, reusable split-routing policy: ordered rules matched first-match-first, falling
// back to Default for unmatched traffic. Any number of slots may take it as their Exit.
type Route struct {
	ID       RouteID
	Revision RouteRevision
	Name     string
	Default  Exit
	Rules    []RouteRule
}

// RuleError is a refusal of one of a route's rules, by its index from 0.
type RuleError struct {
	Index int
	Err   error
}

func (e RuleError) Error() string { return fmt.Sprintf("rule %d: %v", e.Index+1, e.Err) }
func (e RuleError) Unwrap() error { return e.Err }

// NewRoute validates and builds a Route. Only leaf Exits are admitted inside a route's rules and
// default, so nesting is unrepresentable. Each ref is matched once per route, and a profile's action
// never beside one of its own cells.
func NewRoute(id RouteID, revision RouteRevision, name string, def Exit, rules []RouteRule) (Route, error) {
	trimmed := strings.TrimSpace(name)
	switch {
	case trimmed == "":
		return Route{}, ErrNoName
	case utf8.RuneCountInString(trimmed) > MaxNameLength:
		return Route{}, ErrNameTooLong
	case !def.valid():
		return Route{}, errExit
	case def.IsRoute():
		return Route{}, ErrNestedRoute
	case len(rules) > MaxRules:
		return Route{}, ErrTooManyRules
	}
	ids, refs := map[RuleID]bool{}, map[SliceRef]bool{}
	out := make([]RouteRule, 0, len(rules))
	for i, r := range rules {
		fail := func(err error) (Route, error) { return Route{}, RuleError{Index: i, Err: err} }
		bytes := 0
		for _, e := range r.Inline {
			bytes += len(e) + 1
		}
		switch {
		case !ValidID(string(r.ID)) || ids[r.ID]:
			return fail(fmt.Errorf("rule %q is malformed or repeated", r.ID))
		case len(r.Inline)+len(r.Refs) == 0:
			return fail(ErrEmptyRule)
		case len(r.Inline) > MaxInline || bytes > MaxInlineBytes:
			return fail(ErrTooManyInline)
		case slices.Contains(r.Inline, "") || len(slices.Compact(slices.Sorted(slices.Values(r.Inline)))) != len(r.Inline):
			return fail(ErrRepeatedEntry)
		case len(r.Refs) > MaxRefs:
			return fail(ErrTooManyRefs)
		case !r.Exit.valid():
			return fail(errExit)
		case r.Exit.IsRoute():
			return fail(ErrNestedRoute)
		}
		for _, ref := range r.Refs {
			if ref.Source == "" || refs[ref] {
				return fail(ErrRepeatedRef)
			}
			refs[ref] = true
		}
		ids[r.ID] = true
		out = append(out, RouteRule{ID: r.ID, Inline: slices.Clone(r.Inline), Refs: slices.Clone(r.Refs), Exit: r.Exit})
	}
	return Route{ID: id, Revision: revision, Name: strings.TrimSpace(name), Default: def, Rules: out}, nil
}

// Refs is every slice the route's rules refer to.
func (r Route) Refs() []SliceRef {
	var out []SliceRef
	for _, rule := range r.Rules {
		out = append(out, rule.Refs...)
	}
	return out
}

func (rule RouteRule) smartDNSKinds(lists map[SliceRef]Slice) (domains, ips bool) {
	for _, entry := range rule.Inline {
		if strings.HasPrefix(entry, "domain:") || strings.HasPrefix(entry, "full:") {
			domains = true
		} else {
			ips = true
		}
	}
	for _, ref := range rule.Refs {
		set := lists[ref].Entries
		domains = domains || len(set.Domains) > 0
		ips = ips || len(set.IPs) > 0
	}
	return domains, ips
}

// SmartDNSKinds reports whether Network routing needs DNS and IPv4 interception.
// Direct IP exceptions alone leave a Direct default unchanged.
func (r Route) SmartDNSKinds(lists map[SliceRef]Slice) (dnsEnabled, ipEnabled bool) {
	ipEnabled = !r.Default.Direct()
	for _, rule := range r.Rules {
		domains, ips := rule.smartDNSKinds(lists)
		dnsEnabled = dnsEnabled || domains
		ipEnabled = ipEnabled || ips && !rule.Exit.Direct()
		if dnsEnabled && ipEnabled {
			break
		}
	}
	return dnsEnabled, ipEnabled
}
