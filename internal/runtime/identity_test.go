package runtime

import (
	"crypto/sha256"
	"testing"
	"time"

	"sidegate/internal/domain"
)

// planParts is what identityPlan builds a plan of, for a case to change one part.
type planParts struct {
	slots    []SlotTarget
	servers  map[domain.ServerRef]domain.Server
	pasted   map[domain.ServerRef]bool
	removals []domain.Slot
	host     domain.HostScope
}

// identityParts is slot1 on a, bridged until a deadline and owing a close, with a rule moving onto b
// from a and a rule going Direct, beside servers a, b and a pasted c, a slot being removed, and a host
// scope.
func identityParts(t *testing.T) planParts {
	a, b, c := testRef("a"), testRef("b"), testRef("c")
	until := time.Date(2026, 12, 12, 10, 0, 0, 123_456_789, time.UTC)
	target := ruledTarget(domain.Serving(a), BridgeUntil(until),
		RuleTarget{ID: "r1", ListDigest: digestOf("aa"), Domains: []string{"domain:one.example"}, Selection: domain.Serving(b), Passage: MoveFrom(a, until)},
		ruleOn("r2", "bb", domain.Direct()))
	target.Slot.Version, target.Operation, target.CloseFlows, target.CloseOps = 3, "op1", "x", []domain.EventID{"rules1"}
	return planParts{
		slots: []SlotTarget{target},
		servers: map[domain.ServerRef]domain.Server{
			a: testServer(t, vlessHop(t, "root", "198.51.100.1", "")),
			b: testServer(t, vlessHop(t, "root", "198.51.100.2", "")),
			c: testServer(t, vlessHop(t, "root", "198.51.100.3", "")),
		},
		pasted:   map[domain.ServerRef]bool{c: true},
		removals: []domain.Slot{workerSlot("gone", 3)},
		host:     domain.HostScope{Protect: true},
	}
}

func identityPlan(t *testing.T, generation uint64, change func(*planParts)) Plan {
	t.Helper()
	parts := identityParts(t)
	if change != nil {
		change(&parts)
	}
	plan, err := NewPlan(generation, parts.slots, parts.servers, parts.removals)
	if err != nil {
		t.Fatal(err)
	}
	return plan.WithPasted(parts.pasted).WithHost(parts.host)
}

func TestNoPlanSentCoversNone(t *testing.T) {
	empty, err := NewPlan(1, nil, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if (Identity{}).Covers(empty) {
		t.Fatal("with nothing sent, the first plan went unsent")
	}
	if !empty.Identity().Covers(empty) {
		t.Fatal("an empty plan sent didn't cover itself")
	}
}

// A plan asks something new when anything the runtime reads of it changes: every server by its full ref
// and whether it was pasted, each route in order with its list, selection and passage, each slot's
// operation, revision and allocation, the removals and the host's scope. What it doesn't read, and a
// close it has spent, ask nothing.
func TestAPlanIsNewWhenItAsksTheRuntimeAnythingNew(t *testing.T) {
	sent := identityPlan(t, 1, nil).Identity()
	slot := func(p *planParts) *SlotTarget { return &p.slots[0] }
	cases := []struct {
		name   string
		change func(*planParts)
		news   bool
	}{
		{"nothing", func(*planParts) {}, false},
		{"its list's contents under the same digest, which names them", func(p *planParts) { slot(p).Rules[0].Domains = []string{"domain:other.example"} }, false},
		{"the deadline in another zone", func(p *planParts) {
			slot(p).Passage = BridgeUntil(time.Date(2026, 12, 12, 13, 0, 0, 123_456_789, time.FixedZone("MSK", 3*3600)))
		}, false},
		{"UniFi's network ID and a pass's read of its route", func(p *planParts) {
			slot(p).Slot.Allocation.NetworkID, slot(p).Slot.Allocation.Unrouted = "net1", true
			p.removals[0].Allocation.NetworkID = "net2"
		}, false},
		{"the default's spent close dropped", func(p *planParts) { slot(p).CloseFlows = "" }, false},
		{"the rules' spent close dropped", func(p *planParts) { slot(p).CloseOps = nil }, false},

		{"a server's digest under the same lineage", func(p *planParts) {
			c := testRef("c")
			delete(p.servers, c)
			p.servers[domain.ServerRef{Lineage: c.Lineage, Digest: sha256.Sum256([]byte("c2"))}] = testServer(t, vlessHop(t, "root", "198.51.100.3", ""))
		}, true},
		{"a server added", func(p *planParts) { p.servers[testRef("d")] = testServer(t, vlessHop(t, "root", "198.51.100.4", "")) }, true},
		{"a server dropped", func(p *planParts) { delete(p.servers, testRef("c")) }, true},
		{"a server no longer pasted", func(p *planParts) { p.pasted = nil }, true},
		{"the rules reordered", func(p *planParts) { r := slot(p).Rules; r[0], r[1] = r[1], r[0] }, true},
		{"a rule's list", func(p *planParts) { slot(p).Rules[1].ListDigest = digestOf("cc") }, true},
		{"a rule's ID", func(p *planParts) { slot(p).Rules[1].ID = "r3" }, true},
		{"a rule's selection", func(p *planParts) { slot(p).Rules[1].Selection = domain.Blocked() }, true},
		{"a rule added", func(p *planParts) { slot(p).Rules = append(slot(p).Rules, ruleOn("r3", "cc", domain.Direct())) }, true},
		{"a deadline a nanosecond on", func(p *planParts) {
			until := time.Date(2026, 12, 12, 10, 0, 0, 123_456_790, time.UTC)
			slot(p).Passage = BridgeUntil(until)
		}, true},
		{"a move's prior", func(p *planParts) {
			slot(p).Rules[0].Passage = MoveFrom(testRef("c"), time.Date(2026, 12, 12, 10, 0, 0, 123_456_789, time.UTC))
		}, true},
		{"a passage ended", func(p *planParts) { slot(p).Passage = Passage{} }, true},
		{"the operation", func(p *planParts) { slot(p).Operation = "op2" }, true},
		{"the intent revision", func(p *planParts) { slot(p).Slot.Version++ }, true},
		{"the allocation", func(p *planParts) { slot(p).Slot.Allocation.TPROXYPort++ }, true},
		{"a slot's keys", func(p *planParts) { slot(p).Slot.Allocation.Keys.ClientPublic = "other" }, true},
		{"a removal added", func(p *planParts) { p.removals = append(p.removals, workerSlot("gone2", 4)) }, true},
		{"a removal's allocation", func(p *planParts) { p.removals[0].Allocation.Ordinal = 5 }, true},
		{"the host's scope", func(p *planParts) { p.host.Drive = true }, true},
		{"the default's close replaced", func(p *planParts) { slot(p).CloseFlows = "y" }, true},
		{"a rule's close added", func(p *planParts) { slot(p).Rules[1].CloseFlows = "z" }, true},
		{"the rules' close replaced", func(p *planParts) { slot(p).CloseOps = []domain.EventID{"rules2"} }, true},
		{"the rules' close added to", func(p *planParts) { slot(p).CloseOps = append(slot(p).CloseOps, "rules2") }, true},
	}
	for _, c := range cases {
		next := identityPlan(t, 2, c.change)
		if news := !sent.Covers(next); news != c.news {
			t.Errorf("%s: new %t, want %t", c.name, news, c.news)
		}
	}
}

// Dropping a spent close asks the runtime nothing, so the plan it holds still names the close. A
// plan sent after that names no close, and a close named again is then new work.
func TestASpentCloseIsAcknowledgedOnlyOnce(t *testing.T) {
	owing := identityPlan(t, 1, nil)
	spent := identityPlan(t, 2, func(p *planParts) { p.slots[0].CloseFlows = "" })
	if !owing.Identity().Covers(spent) {
		t.Fatal("dropping a spent close took a generation")
	}
	if spent.Identity().Covers(owing) {
		t.Fatal("a close the runtime wasn't sent went unsent")
	}
}
