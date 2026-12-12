package daemon

import (
	"cmp"
	"maps"
	"slices"

	"sidegate/internal/domain"
)

// owner names who decides for a route: the group, the source or All servers its Exit names, or else the
// route itself.
func (u exitUse) owner() domain.Owner {
	if id, ok := u.Exit.Group(); ok {
		return domain.GroupOwner(id)
	}
	if id, ok := u.Exit.Source(); ok {
		return domain.SourceOwner(id)
	}
	if u.Exit.All() {
		return domain.AllOwner()
	}
	if u.Rule != "" {
		return domain.RuleOwner(u.Slot, u.Rule)
	}
	return domain.SlotOwner(u.Slot)
}

// following is one owner and every route that follows it, which all take its Exit.
type following struct {
	owner  domain.Owner
	routes []domain.RouteKey
	exit   domain.Exit
}

// followings lists the owners of live routes and the mixed proxy, in key order.
func followings(rows map[domain.SlotID]slotRow, routes map[domain.RouteID]domain.Route, mixedGroup domain.GroupID) []following {
	byOwner := map[domain.Owner]*following{}
	if mixedGroup != "" {
		o := domain.GroupOwner(mixedGroup)
		byOwner[o] = &following{owner: o, exit: domain.GroupExit(mixedGroup)}
	}
	for _, use := range usesOf(rows, routes) {
		o := use.owner()
		f, ok := byOwner[o]
		if !ok {
			f = &following{owner: o, exit: use.Exit}
			byOwner[o] = f
		}
		f.routes = append(f.routes, use.route())
	}
	out := make([]following, 0, len(byOwner))
	for _, f := range byOwner {
		out = append(out, *f)
	}
	slices.SortFunc(out, func(a, b following) int { return cmp.Compare(a.owner.String(), b.owner.String()) })
	return out
}

// slotsOf is the slots of routes, sorted and each once.
func slotsOf(routes []domain.RouteKey) []domain.SlotID {
	var slots []domain.SlotID
	for _, r := range routes {
		slots = append(slots, r.Slot)
	}
	slices.Sort(slots)
	return slices.Compact(slots)
}

// routeOf is a stored route's state.
func (s *durableState) routeOf(route domain.RouteKey) routeState {
	return s.slots[route.Slot].route(route.Rule)
}

// rehome keeps owners in step with one slot's next row, all of its routes at once.
func (c *controller) rehome(s *stage, before, after slotRow, existed bool) {
	beforeRows := c.state.slots
	if !existed {
		beforeRows = maps.Clone(c.state.slots)
		delete(beforeRows, after.Slot.ID)
	} else {
		beforeRows = maps.Clone(c.state.slots)
		beforeRows[after.Slot.ID] = before
	}
	afterRows := maps.Clone(c.state.slots)
	afterRows[after.Slot.ID] = after
	c.rehomeRows(s, beforeRows, afterRows, c.world.routes, c.world.routes, []domain.SlotID{after.Slot.ID})
}

// rehomeRows keeps owners in step with a transition from (beforeRows, beforeRoutes) to (afterRows,
// afterRoutes) across the listed slots. An owner a route now follows starts from the route when nothing
// follows that owner yet: with the whole memory of the owner it left, when nothing follows that one any
// more, or else with its selection and any deadline it was leaving by or move it hasn't shown, so an
// edit never renews the one or drops the other. An owner left with no routes goes.
func (c *controller) rehomeRows(s *stage, beforeRows, afterRows map[domain.SlotID]slotRow, beforeRoutes, afterRoutes map[domain.RouteID]domain.Route, changed []domain.SlotID) {
	was := map[domain.RouteKey]exitUse{}
	var wasList []exitUse
	for _, id := range changed {
		if b, ok := beforeRows[id]; ok {
			for _, use := range b.uses(beforeRoutes) {
				was[use.route()] = use
				wasList = append(wasList, use)
			}
		}
	}
	followed := map[domain.Owner]bool{}
	for _, f := range followings(afterRows, afterRoutes, c.world.mixedGroup) {
		followed[f.owner] = true
	}
	inherited := map[domain.Owner]bool{}
	for _, id := range changed {
		after := afterRows[id]
		for _, use := range after.uses(afterRoutes) {
			old, had := was[use.route()]
			from, to := old.owner(), use.owner()
			left := policyMemory{}
			if had {
				left = c.state.owners[from]
			}
			_, stands := c.state.owners[to]
			_, begun := s.tx.Owners[to]
			switch {
			case had && from == to:
				if old.Exit != use.Exit && !begun {
					c.stageOwner(s, to, left.choiceChanged())
				}
			case stands || begun:
			case had && !followed[from] && !inherited[from]:
				inherited[from] = true
				c.stageOwner(s, to, left.choiceChanged())
			default:
				c.stageOwner(s, to, c.newOwner(after.route(use.Rule), left))
			}
		}
	}
	for _, use := range wasList {
		from := use.owner()
		if followed[from] || slices.Contains(s.tx.DeletedOwners, from) {
			continue
		}
		s.tx.DeletedOwners = append(s.tx.DeletedOwners, from)
		s.then(func() { delete(c.state.owners, from) })
	}
}

// newOwner is an owner's memory as its first route finds it, but for a deletion's closure, which is no
// choice of any owner's. A route on the selection of the owner it left takes that owner's LastServed
// too, since a route that lags behind a move another one showed still reads the server before it.
// Each life of an owner gets its own range of campaign IDs, because a round's results outlive the
// memory that asked for them.
func (c *controller) newOwner(route routeState, left policyMemory) policyMemory {
	c.lives++
	m := policyMemory{LastServed: route.LastServed, Campaigns: c.lives << 16}
	if reason, down := route.Selection.Down(); !down || reason != domain.Deleting {
		m.Selection = route.Selection
	}
	if left.Selection == route.Selection {
		m.LeaveBy, m.Unshown, m.LastServed = left.LeaveBy, left.Unshown, left.LastServed
	}
	return m
}

func (c *controller) stageOwner(s *stage, o domain.Owner, m policyMemory) {
	if s.tx.Owners == nil {
		s.tx.Owners = map[domain.Owner]policyMemory{}
	}
	s.tx.Owners[o] = m
	s.then(func() { c.state.owners[o] = m })
}

func joinReason(from domain.Selection) domain.Reason {
	if reason, down := from.Down(); down && reason == domain.Unselected {
		return domain.InitialSelection
	}
	return domain.ExitChanged
}
