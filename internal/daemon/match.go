package daemon

import (
	"maps"
	"net/http"
	"slices"

	"sidegate/internal/domain"
	"sidegate/internal/rulelist"
)

// MatchInputDTO is schema.ts's MatchInput: a destination, and a route's rules as an editor holds them.
type MatchInputDTO struct {
	Query string         `json:"query"`
	Draft *MatchDraftDTO `json:"draft,omitempty"`
}

type MatchDraftDTO struct {
	Rules []MatchDraftRuleDTO `json:"rules"`
}

// MatchDraftRuleDTO is a rule of a draft: its entries as typed, and what it refers to.
type MatchDraftRuleDTO struct {
	ID     domain.RuleID `json:"id,omitempty"`
	Inline []string      `json:"inline"`
	Refs   []SliceRefDTO `json:"refs"`
}

// MatchResponse is schema.ts's MatchResponse: what a destination is, every stored slice that matches it,
// and what each saved route, and a draft's rules, do with it.
type MatchResponse struct {
	Kind          rulelist.DestinationKind `json:"kind"`
	Normalized    string                   `json:"normalized"`
	MatchedSlices []SliceRefDTO            `json:"matchedSlices"`
	Routes        []RouteMatchView         `json:"routes"`
	Draft         *DraftMatchView          `json:"draft,omitempty"`
}

// RuleVerdict is how a route's rules, in the core's order, take a destination: each rule's domains and
// then its IPs, the first to match winning. Winner is the rule that takes it, null for the Default.
// Shadowed are the later rules that match it too. EarlierOtherKind are the rules before the winner, or
// every rule with none, that hold entries of the other kind: IPs for a domain, which can take a
// connection by the address it went to first, and domains for an address, which can take one sniffed by
// its name first.
type RuleVerdict struct {
	Winner           *int              `json:"winner"`
	Shadowed         []int             `json:"shadowed"`
	EarlierOtherKind []int             `json:"earlierOtherKind"`
	MatchedRefs      []MatchedRefDTO   `json:"matchedRefs"`
	MatchedInline    []MatchedEntryDTO `json:"matchedInline"`
}

type RouteMatchView struct {
	Route domain.RouteID `json:"route"`
	RuleVerdict
}

// DraftMatchView is a draft's verdict, the refs it names that hold nothing stored to match, and the
// entries it holds that are none.
type DraftMatchView struct {
	RuleVerdict
	UnloadedRefs []MatchedRefDTO `json:"unloadedRefs"`
	Faults       []EntryFaultDTO `json:"faults"`
}

type MatchedRefDTO struct {
	RuleIndex int                  `json:"ruleIndex"`
	Source    domain.MatchSourceID `json:"source"`
	Slice     string               `json:"slice"`
}

type MatchedEntryDTO struct {
	RuleIndex int    `json:"ruleIndex"`
	Entry     string `json:"entry"`
}

type EntryFaultDTO struct {
	RuleIndex  int    `json:"ruleIndex"`
	EntryIndex int    `json:"entryIndex"`
	Entry      string `json:"entry"`
	Fault      string `json:"fault"`
}

// match answers what a destination matches, from what was last published. It stores nothing and reads
// no URL.
func (w *web) match(_ *http.Request, body []byte) (any, *Answer) {
	var dto MatchInputDTO
	if refused := decode(body, &dto); refused != nil {
		return nil, refused
	}
	dest, fault := rulelist.ParseDestination(dto.Query)
	switch fault {
	case rulelist.IPv6:
		return nil, invalid(RefusedIPv6Destination, "IPv6 is not supported.")
	case rulelist.Private:
		return nil, invalid(RefusedPrivateDestination, "Private IP addresses aren't matched by lists.")
	case 0:
	default:
		return nil, invalid(RefusedBadDestination, "Enter a domain or IPv4 address.")
	}
	if dto.Draft != nil {
		if dto.Draft.Rules == nil || len(dto.Draft.Rules) > domain.MaxRules {
			return nil, invalid(RefusedMalformed, "A draft's rules is a list of at most 32.")
		}
		for _, rr := range dto.Draft.Rules {
			if len(rr.Inline) > domain.MaxInline || len(rr.Refs) > domain.MaxRefs {
				return nil, invalid(RefusedMalformed, "A draft rule takes at most 64 entries and 64 lists.")
			}
		}
	}
	pub := w.app.published.Load()
	return matchOf(dest, dto.Draft, pub.lists, pub.slices, pub.world.routes), nil
}

func matchOf(dest rulelist.Destination, draft *MatchDraftDTO, lists map[domain.MatchSourceID]listState, all map[domain.SliceRef]domain.Slice, routes map[domain.RouteID]domain.Route) MatchResponse {
	out := MatchResponse{Kind: dest.Kind, Normalized: dest.Name, MatchedSlices: []SliceRefDTO{}, Routes: []RouteMatchView{}}
	refs := slices.SortedFunc(maps.Keys(all), compareSliceRefs)
	for _, ref := range refs {
		if s := all[ref].Entries; dest.MatchedBy(s.Domains, s.IPs) {
			out.MatchedSlices = append(out.MatchedSlices, SliceRefDTO{Source: ref.Source, Slice: ref.Slice})
		}
	}
	for _, id := range slices.Sorted(maps.Keys(routes)) {
		out.Routes = append(out.Routes, RouteMatchView{Route: id, RuleVerdict: verdictOf(dest, routes[id].Rules, lists, all)})
	}
	if draft == nil {
		return out
	}
	d := &DraftMatchView{UnloadedRefs: []MatchedRefDTO{}, Faults: []EntryFaultDTO{}}
	rules := make([]domain.RouteRule, 0, len(draft.Rules))
	for i, rr := range draft.Rules {
		rule := domain.RouteRule{ID: rr.ID}
		for j, raw := range rr.Inline {
			at, fault := rulelist.ParseEntry(raw)
			if fault != 0 {
				d.Faults = append(d.Faults, EntryFaultDTO{RuleIndex: i, EntryIndex: j, Entry: raw, Fault: faultNames[fault]})
				continue
			}
			rule.Inline = append(rule.Inline, at)
		}
		for _, r := range rr.Refs {
			ref := domain.SliceRef{Source: r.Source, Slice: r.Slice}
			rule.Refs = append(rule.Refs, ref)
			l, known := lists[ref.Source]
			stored := slices.ContainsFunc(expand(lists, ref), func(r domain.SliceRef) bool { _, ok := all[r]; return ok })
			if !known || !validSlice(l, ref.Slice) || !stored {
				d.UnloadedRefs = append(d.UnloadedRefs, MatchedRefDTO{RuleIndex: i, Source: ref.Source, Slice: ref.Slice})
			}
		}
		rules = append(rules, rule)
	}
	d.RuleVerdict = verdictOf(dest, rules, lists, all)
	out.Draft = d
	return out
}

// verdictOf is how rules take dest, matching what is stored of each.
func verdictOf(dest rulelist.Destination, rules []domain.RouteRule, lists map[domain.MatchSourceID]listState, all map[domain.SliceRef]domain.Slice) RuleVerdict {
	v := RuleVerdict{Shadowed: []int{}, EarlierOtherKind: []int{}, MatchedRefs: []MatchedRefDTO{}, MatchedInline: []MatchedEntryDTO{}}
	for i, rule := range rules {
		matched, otherKind := false, false
		for _, entry := range rule.Inline {
			set := rulelist.Entries([]string{entry})
			if dest.MatchedBy(set.Domains, set.IPs) {
				matched = true
				v.MatchedInline = append(v.MatchedInline, MatchedEntryDTO{RuleIndex: i, Entry: entry})
			}
			otherKind = otherKind || holdsOther(dest, set)
		}
		for _, ref := range rule.Refs {
			hit := false
			for _, r := range expand(lists, ref) {
				s, ok := all[r]
				if !ok {
					continue
				}
				hit = hit || dest.MatchedBy(s.Entries.Domains, s.Entries.IPs)
				otherKind = otherKind || holdsOther(dest, s.Entries)
			}
			if hit {
				matched = true
				v.MatchedRefs = append(v.MatchedRefs, MatchedRefDTO{RuleIndex: i, Source: ref.Source, Slice: ref.Slice})
			}
		}
		switch {
		case matched && v.Winner == nil:
			v.Winner = &i
		case matched:
			v.Shadowed = append(v.Shadowed, i)
		}
		if otherKind && v.Winner == nil {
			v.EarlierOtherKind = append(v.EarlierOtherKind, i)
		}
	}
	return v
}

// holdsOther says set holds entries of the other kind than dest is.
func holdsOther(dest rulelist.Destination, set domain.EntrySet) bool {
	if dest.Kind == rulelist.DestinationDomain {
		return len(set.IPs) > 0
	}
	return len(set.Domains) > 0
}
