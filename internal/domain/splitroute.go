package domain

import (
	"errors"
	"fmt"
	"slices"
	"strings"
)

type SplitRouteID string
type SplitRouteRevision uint64

// ErrNestedSplitRoute refuses a split route whose rule or default Exit points at another split route.
var ErrNestedSplitRoute = errors.New("a split route can't point at another split route")

// SplitRoute is a named, reusable split-routing policy: ordered rules matched first-match-first,
// falling back to Default for unmatched traffic. Any number of slots may take it as their Exit.
type SplitRoute struct {
	ID       SplitRouteID
	Revision SplitRouteRevision
	Name     string
	Default  Exit
	Rules    []SlotRule
}

// NewSplitRoute validates and builds a SplitRoute. Only non-split Exits are admitted inside a split
// route's rules and default, so nesting is unrepresentable.
func NewSplitRoute(id SplitRouteID, revision SplitRouteRevision, name string, def Exit, rules []SlotRule) (SplitRoute, error) {
	switch {
	case strings.TrimSpace(name) == "":
		return SplitRoute{}, ErrNoName
	case !def.valid():
		return SplitRoute{}, errExit
	case def.IsSplit():
		return SplitRoute{}, ErrNestedSplitRoute
	case len(rules) > MaxRules:
		return SplitRoute{}, ErrTooManyRules
	}
	ids, lists := map[RuleID]bool{}, map[RuleListID]bool{}
	for _, r := range rules {
		switch {
		case !ValidID(string(r.ID)) || ids[r.ID]:
			return SplitRoute{}, fmt.Errorf("rule %q is malformed or repeated", r.ID)
		case r.List == "":
			return SplitRoute{}, fmt.Errorf("rule %s names no rule list", r.ID)
		case lists[r.List]:
			return SplitRoute{}, ErrDuplicateRuleList
		case !r.Exit.valid():
			return SplitRoute{}, errExit
		case r.Exit.IsSplit():
			return SplitRoute{}, ErrNestedSplitRoute
		}
		ids[r.ID], lists[r.List] = true, true
	}
	return SplitRoute{ID: id, Revision: revision, Name: strings.TrimSpace(name), Default: def, Rules: slices.Clone(rules)}, nil
}
