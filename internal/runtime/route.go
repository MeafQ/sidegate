package runtime

import (
	"maps"
	"slices"
	"time"

	"sidegate/internal/domain"
)

// RuleTarget is where one of a slot's rules sends the connections its list matches. Domains and IPs are
// the list's snapshot, which nothing changes once made, and ListDigest names it.
type RuleTarget struct {
	ID         domain.RuleID
	ListDigest string
	Domains    []string
	IPs        []string
	Selection  domain.Selection
	Passage    Passage
	CloseFlows domain.EventID // As SlotTarget.CloseFlows.
}

// route is one route of a slot: its default, whose rule is "", or one of its rules.
type route struct {
	rule      domain.RuleID
	selection domain.Selection
	passage   Passage
	closes    domain.EventID
}

// routes is the slot's default and then its rules in order.
func (t SlotTarget) routes() []route {
	routes := []route{{selection: t.Selection, passage: t.Passage, closes: t.CloseFlows}}
	for _, r := range t.Rules {
		routes = append(routes, route{rule: r.ID, selection: r.Selection, passage: r.Passage, closes: r.CloseFlows})
	}
	return routes
}

// closed says the slot carries nothing whatever its core does: it is going, it has no UniFi client, or
// every one of its routes is down.
func (t SlotTarget) closed() bool {
	if reason, down := t.Selection.Down(); down && (reason == domain.Deleting || reason == domain.PlumbingUnavailable) {
		return true
	}
	return !slices.ContainsFunc(t.routes(), func(r route) bool { return !r.down() })
}

// mayBeUp is the one test of whether this slot's link may be up at now, given what a claim showed.
func (t SlotTarget) mayBeUp(now time.Time, shown slotShown) bool {
	return !t.closed() && !slices.ContainsFunc(t.routes(), func(r route) bool { return r.forbids(now, shown.routes[r.rule]) })
}

// moving says a route of the slot is before its passage's deadline.
func (t SlotTarget) moving(now time.Time) bool {
	return slices.ContainsFunc(t.routes(), func(r route) bool { return r.moving(now) })
}

// reached is the furthest the slot's passages let a read show it: each route on its Selection, or in a
// slot with rules on the core's drop, which no deadline forbids.
func (t SlotTarget) reached() slotShown {
	shown := slotShown{routes: map[domain.RuleID]domain.Selection{}}
	for _, r := range t.routes() {
		shown.routes[r.rule] = r.selection
		if len(t.Rules) > 0 {
			shown.routes[r.rule] = domain.DownBlocked(domain.Unselected)
		}
	}
	return shown
}

// operations is every close the slot owes.
func (t SlotTarget) operations() []domain.EventID {
	ops := slices.Clone(t.CloseOps)
	for _, r := range t.routes() {
		if r.closes != "" {
			ops = append(ops, r.closes)
		}
	}
	return ops
}

// stage is where a route's passage stands at now, given what the last claim showed it applied on.
type stage uint8

const (
	settled  stage = iota // No passage, or a move a claim showed on its Selection past the deadline.
	moving                // Before the deadline: the core may serve the prior or the Selection.
	overdue               // Past the deadline, not shown on the Selection: closed until it is.
	bridging              // Before the deadline: the core stays on the Selection's server.
	lapsed                // A bridge past the deadline: no longer served.
)

func (r route) stage(now time.Time, shown domain.Selection) stage {
	p := r.passage
	switch before := now.Before(p.until); {
	case p.kind == noPassage:
		return settled
	case p.kind == bridgePassage && before:
		return bridging
	case p.kind == bridgePassage:
		return lapsed
	case before:
		return moving
	case r.landed(shown):
		return settled
	}
	return overdue
}

func (r route) down() bool {
	_, down := r.selection.Down()
	return down
}

// landed says shown is where the route goes. A down route goes to the core's drop.
func (r route) landed(shown domain.Selection) bool {
	return shown == r.selection || r.down() && shown.IsDownBlocked()
}

// forbids says the route closes its slot at now: it is past its deadline on what it had to leave. One
// the core drops has left whatever it was on.
func (r route) forbids(now time.Time, shown domain.Selection) bool {
	st := r.stage(now, shown)
	return (st == overdue || st == lapsed) && !shown.IsDownBlocked()
}

func (r route) moving(now time.Time) bool {
	st := r.stage(now, domain.Selection{})
	return st == moving || st == bridging
}

// held is the server the passage still lets the core serve at now, a move's prior or a bridge's own.
func (r route) held(now time.Time) (domain.ServerRef, bool) {
	if !r.moving(now) {
		return domain.ServerRef{}, false
	}
	server, _, ok := r.passage.Allows(r.selection)
	return server, ok
}

// servers is every server the route would serve on at now.
func (r route) servers(now time.Time) []domain.ServerRef {
	server, serving := r.selection.Server()
	if !serving {
		return nil
	}
	if prior, held := r.held(now); held {
		return []domain.ServerRef{server, prior}
	}
	return []domain.ServerRef{server}
}

// resolve is what the core serves the route on at now: its Selection, its live prior while the core
// can't be given that, or else the drop, so nothing the route matches falls through to a later one. kept
// says the core can be given a server, and refused that it never can.
func (r route) resolve(now time.Time, kept, refused func(domain.ServerRef) bool) domain.Selection {
	if reason, down := r.selection.Down(); down {
		return domain.DownBlocked(reason)
	}
	server, serving := r.selection.Server()
	switch prior, held := r.held(now); {
	case !serving:
		return r.selection
	case r.stage(now, domain.Selection{}) == lapsed:
		return domain.DownBlocked(domain.NoUsableServer)
	case kept(server):
		return r.selection
	case held && kept(prior):
		return domain.Serving(prior)
	case refused(server):
		return domain.DownBlocked(domain.ServerRefused)
	}
	return domain.DownBlocked(domain.Unselected)
}

// slotShown is what a read showed of a slot the core serves as planned: what each route is on, the
// default under "", the lists its rules hold in order, and how it listens, mode being its listenMode:
// on its port or its sockets, sniffing or not. The zero slotShown is a slot no claim is read of, so a
// move past its deadline is then overdue.
type slotShown struct {
	routes map[domain.RuleID]domain.Selection
	lists  []shownList
	mode   listenMode
}

// shownList is the list one of a slot's rules holds in the core, by the tags of the core's rules for it.
type shownList struct {
	rule   domain.RuleID
	digest string
	tags   []string
}

var unclaimed slotShown

func (l shownList) equal(o shownList) bool {
	return l.rule == o.rule && l.digest == o.digest && slices.Equal(l.tags, o.tags)
}

// moved says a route planned on sel wasn't shown on the exit that takes.
func (s slotShown) moved(route domain.RuleID, sel domain.Selection) bool {
	on, served := s.routes[route]
	return !served || servedTag(on) != servedTag(sel)
}

func (s slotShown) equal(o slotShown) bool {
	return maps.Equal(s.routes, o.routes) && slices.EqualFunc(s.lists, o.lists, shownList.equal) && s.mode == o.mode
}

// holds says the slot's rules hold the lists t plans.
func (s slotShown) holds(t SlotTarget) bool {
	return slices.EqualFunc(s.lists, t.Rules, func(l shownList, r RuleTarget) bool { return l.rule == r.ID && l.digest == r.ListDigest })
}

// rules is the core's rules for slot, in order.
func (s slotShown) rules(slot domain.SlotID) []routeRule {
	var rules []routeRule
	for _, l := range s.lists {
		for _, tag := range l.tags {
			rules = append(rules, routeRule{RuleTag: tag})
		}
	}
	return append(rules, routeRule{RuleTag: balancerTag(domain.RouteKey{Slot: slot})})
}

// rulesOn is what each rule is on.
func (s slotShown) rulesOn() map[domain.RuleID]domain.Selection {
	on := maps.Clone(s.routes)
	delete(on, "")
	return on
}

// digests is the list each rule holds.
func (s slotShown) digests() map[domain.RuleID]string {
	held := map[domain.RuleID]string{}
	for _, l := range s.lists {
		held[l.rule] = l.digest
	}
	return held
}
