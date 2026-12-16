package runtime

import (
	"slices"

	"sidegate/internal/domain"
)

// Identity is what a sent plan asked of the runtime, less its generation, so the controller can tell
// whether a newer plan asks anything more. It keeps no key, no password and no list: each slot's
// Allocation.Keys names its keys, a LAN slot's Ingress its password, which a change gives a fresh
// reference, and each rule's ListDigest its list, so none outlives the plan that carried it. A LAN slot's
// live bridge snapshot can change independently of its allocation and triggers a new pass.
// The zero Identity is no plan sent, which covers none.
type Identity struct {
	sent     bool
	slots    []slotIdentity
	servers  map[domain.ServerRef]bool // Every server, and whether the owner pasted it.
	removals []slotHead
	host     domain.HostScope
}

// slotHead is what the runtime reads of a slot: its ID, the intent revision a report names back, and its
// allocation as runtimeAllocation keeps it.
type slotHead struct {
	id         domain.SlotID
	version    domain.IntentRevision
	allocation domain.Allocation
}

type slotIdentity struct {
	slotHead
	bridges   []BridgeBinding
	operation domain.EventID
	routes    []routeIdentity // The default's, then each rule's in order.
	closeOps  []domain.EventID
}

type routeIdentity struct {
	rule      domain.RuleID
	list      string // The rule's ListDigest; the default's is "".
	selection domain.Selection
	passage   Passage
	closes    domain.EventID
}

// Identity is what p asks of the runtime.
func (p Plan) Identity() Identity {
	id := Identity{sent: true, servers: make(map[domain.ServerRef]bool, len(p.servers)), host: p.host}
	for ref := range p.servers {
		id.servers[ref] = p.pasted[ref]
	}
	for _, r := range p.removals {
		id.removals = append(id.removals, headOf(r))
	}
	for _, t := range p.slots {
		s := slotIdentity{slotHead: headOf(t.Slot), bridges: t.Bridges, operation: t.Operation, closeOps: slices.Clone(t.CloseOps)}
		s.routes = append(s.routes, routeIdentity{selection: t.Selection, passage: t.Passage, closes: t.CloseFlows})
		for _, r := range t.Rules {
			s.routes = append(s.routes, routeIdentity{rule: r.ID, list: r.ListDigest, selection: r.Selection, passage: r.Passage, closes: r.CloseFlows})
		}
		id.slots = append(id.slots, s)
	}
	return id
}

// Covers says the runtime, holding the plan sent, already holds everything next asks of it, so next
// needs no generation. Every slot, route, rule list, server, removal and the host's scope must match in
// order and in full. Closes are the one exception, and only one way: a close sent that next no longer
// names is one the runtime reported attempting, since the controller names each until then, so dropping
// it acknowledges spent work and asks nothing. A close next names that the plan sent didn't is new work.
func (sent Identity) Covers(next Plan) bool {
	if !sent.sent || sent.host != next.host || len(sent.servers) != len(next.servers) ||
		!slices.EqualFunc(sent.removals, next.removals, func(h slotHead, s domain.Slot) bool { return h == headOf(s) }) ||
		!slices.EqualFunc(sent.slots, next.slots, slotIdentity.covers) {
		return false
	}
	for ref := range next.servers {
		if pasted, have := sent.servers[ref]; !have || pasted != next.pasted[ref] {
			return false
		}
	}
	return true
}

func (s slotIdentity) covers(t SlotTarget) bool {
	if s.slotHead != headOf(t.Slot) || !slices.EqualFunc(s.bridges, t.Bridges, BridgeBinding.Equal) || s.operation != t.Operation || len(s.routes) != len(t.Rules)+1 ||
		!s.routes[0].covers(routeIdentity{selection: t.Selection, passage: t.Passage, closes: t.CloseFlows}) {
		return false
	}
	for i, r := range t.Rules {
		if !s.routes[i+1].covers(routeIdentity{rule: r.ID, list: r.ListDigest, selection: r.Selection, passage: r.Passage, closes: r.CloseFlows}) {
			return false
		}
	}
	return !slices.ContainsFunc(t.CloseOps, func(op domain.EventID) bool { return !slices.Contains(s.closeOps, op) })
}

func (r routeIdentity) covers(next routeIdentity) bool {
	return r.rule == next.rule && r.list == next.list && r.selection == next.selection && r.passage.equal(next.passage) &&
		(next.closes == "" || next.closes == r.closes)
}

// equal compares deadlines as instants, so a deadline read back from state.db after a restart matches
// the one made before it.
func (p Passage) equal(q Passage) bool {
	return p.kind == q.kind && p.from == q.from && p.until.Equal(q.until)
}

func headOf(s domain.Slot) slotHead {
	return slotHead{id: s.ID, version: s.Version, allocation: runtimeAllocation(s.Allocation)}
}

// runtimeAllocation is a without what the runtime never reads: UniFi's _id for the slot's client, and
// whether a pass last found a route to it. A plan that changes only those asks nothing new.
func runtimeAllocation(a domain.Allocation) domain.Allocation {
	a.NetworkID, a.Unrouted = "", false
	return a
}
