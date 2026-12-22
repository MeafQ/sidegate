package runtime

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"sidegate/internal/domain"
)

// digestOf is a list digest that begins with two hex digits of a test's choosing.
func digestOf(head string) string { return head + strings.Repeat("0", 64-len(head)) }

// ruleOn is a rule with a list of one domain and one address.
func ruleOn(id domain.RuleID, head string, sel domain.Selection) RuleTarget {
	return RuleTarget{ID: id, ListDigest: digestOf(head), Domains: []string{"domain:" + string(id) + ".example"}, IPs: []string{"1.1.1.1/32"}, Selection: sel}
}

// ruledTarget is slot1 on a default with rules before it.
func ruledTarget(def domain.Selection, passage Passage, rules ...RuleTarget) SlotTarget {
	t := workerTarget(workerSlot("slot1", 1), def, passage)
	t.Rules = rules
	return t
}

// on is a slotShown of slot1's default and its rules.
func on(def domain.Selection, rules map[domain.RuleID]domain.Selection) slotShown {
	shown := slotShown{routes: map[domain.RuleID]domain.Selection{"": def}}
	maps.Copy(shown.routes, rules)
	return shown
}

var (
	keySlot = domain.RouteKey{Slot: "slot1"}
	down    = domain.Closed(domain.ConfirmedDead)
	dropped = domain.DownBlocked(domain.ConfirmedDead)
)

func keyOf(rule domain.RuleID) domain.RouteKey { return domain.RouteKey{Slot: "slot1", Rule: rule} }

// The core's rules for a slot are its lists in the owner's order, a list's domains apart from its
// addresses since the core ANDs the two, and then its default. Each matches the slot's inbounds whichever
// way its TCP listens.
func TestASlotsRulesComeInOrderBeforeItsDefault(t *testing.T) {
	a, b := testRef("srvA"), testRef("srvB")
	want := corePlan{Slots: []coreSlot{{ID: "slot1", Port: 12341, Selection: domain.Direct(), Rules: []coreRule{
		{ID: "zeta", Digest: digestOf("aabbccdd"), Domains: []string{"domain:a.example", "full:b.example"}, IPs: []string{"1.1.1.0/24"}, Selection: domain.Serving(a)},
		{ID: "alpha", Digest: digestOf("11223344"), IPs: []string{"8.8.8.8/32"}, Selection: domain.DownBlocked(domain.ConfirmedDead)},
		{ID: "mid", Digest: digestOf("55667788"), Domains: []string{"domain:ru"}, Selection: domain.Serving(b)},
	}}}}
	var routing struct {
		DomainStrategy string
		Rules          []struct {
			RuleTag, BalancerTag string
			InboundTag           []string
			Domain, IP           []string
		}
		Balancers []struct {
			Tag      string
			Selector []string
		}
	}
	if err := json.Unmarshal(marshal(renderRouting(want)), &routing); err != nil {
		t.Fatal(err)
	}
	var rules []string
	for _, r := range routing.Rules {
		if !slices.Equal(r.InboundTag, []string{"s.slot1.tcp", "s.slot1.tcp.s", "s.slot1.udp", "s.slot1.l.tcp", "s.slot1.l.tcp.s", "s.slot1.l.udp"}) {
			t.Errorf("%s matches %v", r.RuleTag, r.InboundTag)
		}
		rules = append(rules, fmt.Sprintf("%s %v %v -> %s", r.RuleTag, r.Domain, r.IP, r.BalancerTag))
	}
	if want := []string{
		"r.slot1.zeta.d.aabbccdd00000000000000000000000000000000000000000000000000000000 [" + siteRef(digestOf("aabbccdd")) + "] [] -> b.slot1.zeta",
		"r.slot1.zeta.i.aabbccdd00000000000000000000000000000000000000000000000000000000 [] [" + ipRef(digestOf("aabbccdd")) + "] -> b.slot1.zeta",
		"r.slot1.alpha.i.1122334400000000000000000000000000000000000000000000000000000000 [] [" + ipRef(digestOf("11223344")) + "] -> b.slot1.alpha",
		"r.slot1.mid.d.5566778800000000000000000000000000000000000000000000000000000000 [" + siteRef(digestOf("55667788")) + "] [] -> b.slot1.mid",
		"b.slot1 [] [] -> b.slot1",
	}; !slices.Equal(rules, want) {
		t.Errorf("rules\n%s\nwant\n%s", strings.Join(rules, "\n"), strings.Join(want, "\n"))
	}
	selectors := map[string][]string{}
	for _, b := range routing.Balancers {
		selectors[b.Tag] = b.Selector
	}
	if want := map[string][]string{"b.slot1": {directTag}, "b.slot1.zeta": {outboundTag(a)}, "b.slot1.alpha": {blockTag}, "b.slot1.mid": {outboundTag(b)}}; !maps.EqualFunc(selectors, want, slices.Equal) {
		t.Errorf("selectors %v", selectors)
	}
	if routing.DomainStrategy != "AsIs" {
		t.Errorf("domain strategy %q: a rule must never resolve a name", routing.DomainStrategy)
	}
	var tags []string
	for _, r := range want.rules() {
		tags = append(tags, r.RuleTag)
	}
	if len(tags) != len(rules) || slices.ContainsFunc(rules, func(r string) bool { return !slices.Contains(tags, strings.Fields(r)[0]) }) {
		t.Errorf("readback is compared against %v", tags)
	}
	if got := want.installed(); len(got) != 2 {
		t.Errorf("installs %v, want each server a route resolves to", got)
	}
}

// Only a slot with a rule holding a domain sniffs, only on TCP, and only to route: where the connection
// goes stays what it was addressed to. A slot whose rules hold only addresses matches without it.
func TestOnlyASlotWithDomainRulesSniffs(t *testing.T) {
	rule := coreRule{ID: "r1", Digest: digestOf("aa"), Domains: []string{"domain:a.example"}, Selection: domain.Blocked()}
	ips := coreRule{ID: "r2", Digest: digestOf("bb"), IPs: []string{"1.1.1.0/24"}, Selection: domain.Blocked()}
	want := corePlan{Slots: []coreSlot{{ID: "plain", Port: 12341, Selection: domain.Direct()},
		{ID: "ruled", Port: 12342, Selection: domain.Direct(), Rules: []coreRule{ips, rule}},
		{ID: "ips", Port: 12343, Selection: domain.Direct(), Rules: []coreRule{ips}}}}
	sniffing := map[string]any{}
	for _, in := range renderInbounds(want, testSockets) {
		sniffing[in["tag"].(string)] = in["sniffing"]
	}
	for _, tag := range []string{"s.plain.tcp", "s.plain.udp", "s.ruled.udp", "s.ips.tcp", "s.ips.udp", probeTag} {
		if s, ok := sniffing[tag]; !ok || s != nil {
			t.Errorf("%s: rendered %v, sniffing %v", tag, ok, s)
		}
	}
	if got := string(marshal(sniffing["s.ruled.tcp.s"])); got != `{"destOverride":["http","tls"],"enabled":true,"routeOnly":true}` {
		t.Errorf("sniffing %s", got)
	}
	if len(sniffing) != 7 {
		t.Errorf("inbounds %v", slices.Collect(maps.Keys(sniffing)))
	}
	for _, s := range want.Slots {
		if s.sniffs() != (s.ID == "ruled") || s.shown(nil).mode != s.mode() {
			t.Errorf("%s: sniffs %v, shown sniffing %v", s.ID, s.sniffs(), s.shown(nil).mode)
		}
	}
}

// A route whose server the core can't be given is dropped in the core, so what it matches never falls
// through to a later route, and its slot stays open for the others.
func TestARouteWithNothingToServeOnIsDroppedAndItsSlotStays(t *testing.T) {
	judged, waiting, bad := testRef("judged"), testRef("waiting"), testRef("bad")
	servers := map[domain.ServerRef]domain.Server{}
	for i, ref := range []domain.ServerRef{judged, waiting, bad} {
		servers[ref] = testServer(t, vlessHop(t, "root", fmt.Sprintf("198.51.100.%d", i+1), ""))
	}
	verdicts := book(map[domain.ServerRef]verdict{judged: {state: verdictAccepted}, bad: {state: verdictRefused}})
	now := backoffStart
	ahead := now.Add(30 * time.Second)
	for _, c := range []struct {
		name    string
		sel     domain.Selection
		passage Passage
		want    domain.Selection
	}{
		{"a judged server", domain.Serving(judged), Passage{}, domain.Serving(judged)},
		{"Direct", domain.Direct(), Passage{}, domain.Direct()},
		{"Block", domain.Blocked(), Passage{}, domain.Blocked()},
		{"an unjudged server", domain.Serving(waiting), Passage{}, domain.DownBlocked(domain.Unselected)},
		{"a refused server", domain.Serving(bad), Passage{}, domain.DownBlocked(domain.ServerRefused)},
		{"an unjudged server with a live prior", domain.Serving(waiting), MoveFrom(judged, ahead), domain.Serving(judged)},
		{"a refused server with a live prior", domain.Serving(bad), MoveFrom(judged, ahead), domain.Serving(judged)},
		{"an unjudged server past its prior's deadline", domain.Serving(waiting), MoveFrom(judged, now), domain.DownBlocked(domain.Unselected)},
		{"a bridge", domain.Serving(judged), BridgeUntil(ahead), domain.Serving(judged)},
		{"a lapsed bridge", domain.Serving(judged), BridgeUntil(now), domain.DownBlocked(domain.NoUsableServer)},
		{"no decision yet", domain.Closed(domain.Unselected), Passage{}, domain.DownBlocked(domain.Unselected)},
		{"left Direct with nothing ready", domain.Closed(domain.NoExit), Passage{}, domain.DownBlocked(domain.NoExit)},
		{"a dead server", down, Passage{}, dropped},
		{"a dead server, its prior live", down, MoveFrom(judged, ahead), dropped},
	} {
		t.Run(c.name, func(t *testing.T) {
			rule := ruleOn("r1", "aa", c.sel)
			rule.Passage = c.passage
			asRule := (&Worker{}).corePlan(Plan{slots: []SlotTarget{ruledTarget(domain.Direct(), Passage{}, rule)}, servers: servers}, now, verdicts)
			if len(asRule.Slots) != 1 || asRule.Slots[0].Rules[0].Selection != c.want || !asRule.Slots[0].Selection.IsDirect() {
				t.Fatalf("as a rule: %+v", asRule.Slots)
			}
			asDefault := (&Worker{}).corePlan(Plan{slots: []SlotTarget{ruledTarget(c.sel, c.passage, ruleOn("r1", "aa", domain.Direct()))}, servers: servers}, now, verdicts)
			if len(asDefault.Slots) != 1 || asDefault.Slots[0].Selection != c.want {
				t.Fatalf("as the default: %+v", asDefault.Slots)
			}
			alone := (&Worker{}).corePlan(Plan{slots: []SlotTarget{workerTarget(workerSlot("slot1", 1), c.sel, c.passage)}, servers: servers}, now, verdicts)
			if open := len(alone.Slots) == 1; open == c.want.IsDownBlocked() {
				t.Errorf("with no rules: %+v", alone.Slots)
			}
			for _, cp := range []corePlan{asRule, asDefault} {
				if _, err := render(cp, testSockets); err != nil {
					t.Errorf("its config: %v", err)
				}
			}
		})
	}
}

func TestASlotIsOutOfTheCoreOnlyWhenNothingOfItCarries(t *testing.T) {
	serving := domain.Serving(testRef("srv"))
	servers := map[domain.ServerRef]domain.Server{testRef("srv"): testServer(t, vlessHop(t, "root", "198.51.100.1", ""))}
	for _, c := range []struct {
		name   string
		target SlotTarget
		open   bool
	}{
		{"every route down", ruledTarget(down, Passage{}, ruleOn("r1", "aa", down), ruleOn("r2", "bb", domain.Closed(domain.NoUsableServer))), false},
		{"the default down, a rule on Block", ruledTarget(down, Passage{}, ruleOn("r1", "aa", domain.Blocked())), true},
		{"the default down, a rule serving", ruledTarget(down, Passage{}, ruleOn("r1", "aa", down), ruleOn("r2", "bb", serving)), true},
		{"every rule down, the default serving", ruledTarget(serving, Passage{}, ruleOn("r1", "aa", down)), true},
		{"no UniFi client, a rule serving", ruledTarget(domain.Closed(domain.PlumbingUnavailable), Passage{}, ruleOn("r1", "aa", serving)), false},
		{"being deleted, a rule serving", ruledTarget(domain.Closed(domain.Deleting), Passage{}, ruleOn("r1", "aa", serving)), false},
	} {
		plan := Plan{slots: []SlotTarget{c.target}, servers: servers}
		cp := (&Worker{}).corePlan(plan, backoffStart, nil)
		if (len(cp.Slots) == 1) != c.open {
			t.Errorf("%s: core slots %+v", c.name, cp.Slots)
		}
		if closing := len(plan.closing(backoffStart, nil)) == 1; closing == c.open {
			t.Errorf("%s: intake closes it %v", c.name, closing)
		}
	}
}

func TestNewPlanAdmitsRules(t *testing.T) {
	a, b := testRef("srvA"), testRef("srvB")
	servers := map[domain.ServerRef]domain.Server{a: testServer(t, vlessHop(t, "root", "198.51.100.1", ""))}
	at := backoffStart
	with := func(change func(*RuleTarget)) RuleTarget {
		r := ruleOn("r1", "aa", domain.Serving(a))
		change(&r)
		return r
	}
	passing := func(sel domain.Selection, p Passage) RuleTarget {
		return with(func(r *RuleTarget) { r.Selection, r.Passage = sel, p })
	}
	for _, c := range []struct {
		name   string
		target SlotTarget
		ok     bool
	}{
		{"a rule", ruledTarget(domain.Direct(), Passage{}, with(func(*RuleTarget) {})), true},
		{"domains alone", ruledTarget(domain.Direct(), Passage{}, with(func(r *RuleTarget) { r.IPs = nil })), true},
		{"addresses alone", ruledTarget(domain.Direct(), Passage{}, with(func(r *RuleTarget) { r.Domains = nil })), true},
		{"a move between servers", ruledTarget(domain.Direct(), Passage{}, passing(domain.Serving(a), MoveFrom(b, at))), true},
		{"a down rule leaving a server", ruledTarget(domain.Direct(), Passage{}, passing(down, MoveFrom(b, at))), true},
		{"a down rule leaving Direct", ruledTarget(domain.Direct(), Passage{}, passing(down, MoveFrom(domain.ServerRef{}, at))), true},
		{"a down default beside a rule", ruledTarget(down, MoveFrom(b, at), with(func(*RuleTarget) {})), true},
		{"a rule already dropped", ruledTarget(domain.Direct(), Passage{}, passing(dropped, MoveFrom(b, at))), true},

		{"no list", ruledTarget(domain.Direct(), Passage{}, with(func(r *RuleTarget) { r.Domains, r.IPs = nil, nil })), false},
		{"no digest", ruledTarget(domain.Direct(), Passage{}, with(func(r *RuleTarget) { r.ListDigest = "" })), false},
		{"a short digest", ruledTarget(domain.Direct(), Passage{}, with(func(r *RuleTarget) { r.ListDigest = "aabbccdd" })), false},
		{"a malformed ID", ruledTarget(domain.Direct(), Passage{}, with(func(r *RuleTarget) { r.ID = "a.b" })), false},
		{"no ID", ruledTarget(domain.Direct(), Passage{}, with(func(r *RuleTarget) { r.ID = "" })), false},
		{"one ID twice", ruledTarget(domain.Direct(), Passage{}, with(func(*RuleTarget) {}), with(func(*RuleTarget) {})), false},
		{"a server the plan lacks", ruledTarget(domain.Direct(), Passage{}, passing(domain.Serving(b), Passage{})), false},
		{"a down rule with no deadline", ruledTarget(domain.Direct(), Passage{}, passing(down, MoveFrom(b, time.Time{}))), false},
		{"a bridge on a down rule", ruledTarget(domain.Direct(), Passage{}, passing(down, BridgeUntil(at))), false},
		{"a move on Direct", ruledTarget(domain.Direct(), Passage{}, passing(domain.Direct(), MoveFrom(b, at))), false},
		{"a move from its own server", ruledTarget(domain.Direct(), Passage{}, passing(domain.Serving(a), MoveFrom(a, at))), false},
		{"a move to a server from no server", ruledTarget(domain.Direct(), Passage{}, passing(domain.Serving(a), MoveFrom(domain.ServerRef{}, at))), false},
	} {
		if _, err := NewPlan(1, []SlotTarget{c.target}, servers, nil); (err == nil) != c.ok {
			t.Errorf("%s: %v", c.name, err)
		}
	}
	rules := []RuleTarget{ruleOn("r1", "aa", domain.Serving(a))}
	p, err := NewPlan(1, []SlotTarget{ruledTarget(domain.Direct(), Passage{}, rules...)}, servers, nil)
	if err != nil {
		t.Fatal(err)
	}
	p.slots[0].Rules[0].Selection = domain.Blocked()
	rules[0].ID = "changed"
	if p.slots[0].Rules[0].ID != "r1" {
		t.Error("the caller's rules are the plan's")
	}
}

// Each route has its own deadline. One past it on what it had to leave closes the whole slot, unless the
// core drops that route, and the earliest one is when a pass comes.
func TestEachRoutesDeadlineClosesItsSlot(t *testing.T) {
	prior, next := testRef("prior"), testRef("next")
	until := backoffStart.Add(30 * time.Second)
	before, past := until.Add(-time.Second), until.Add(time.Second)
	rule := func(sel domain.Selection, p Passage) SlotTarget {
		r := ruleOn("r1", "aa", sel)
		r.Passage = p
		return ruledTarget(domain.Direct(), Passage{}, r, ruleOn("r2", "bb", domain.Serving(next)))
	}
	shown := func(sel domain.Selection) slotShown {
		return on(domain.Direct(), map[domain.RuleID]domain.Selection{"r1": sel, "r2": domain.Serving(next)})
	}
	move, bridge, leave, leaveWAN := rule(domain.Serving(next), MoveFrom(prior, until)), rule(domain.Serving(prior), BridgeUntil(until)),
		rule(down, MoveFrom(prior, until)), rule(down, MoveFrom(domain.ServerRef{}, until))
	for _, c := range []struct {
		name   string
		target SlotTarget
		shown  slotShown
		at     time.Time
		up     bool
	}{
		{"a move before its deadline", move, shown(domain.Serving(prior)), before, true},
		{"a move past it, on its prior", move, shown(domain.Serving(prior)), past, false},
		{"a move past it, unclaimed", move, unclaimed, past, false},
		{"a move past it, landed", move, shown(domain.Serving(next)), past, true},
		{"a move past it, dropped", move, shown(domain.DownBlocked(domain.Unselected)), past, true},
		{"a bridge before its deadline", bridge, shown(domain.Serving(prior)), before, true},
		{"a bridge past it", bridge, shown(domain.Serving(prior)), past, false},
		{"a bridge past it, dropped", bridge, shown(domain.DownBlocked(domain.NoUsableServer)), past, true},
		{"a closure before its deadline, still on its server", leave, shown(domain.Serving(prior)), before, true},
		{"a closure past it, still on its server", leave, shown(domain.Serving(prior)), past, false},
		{"a closure past it, unclaimed", leave, unclaimed, past, false},
		{"a closure past it, dropped", leave, shown(dropped), past, true},
		{"a closure past it, dropped for another reason", leave, shown(domain.DownBlocked(domain.Unselected)), past, true},
		{"a closure past it, on the owner's Block", leave, shown(domain.Blocked()), past, false},
		{"a closure of Direct before its deadline", leaveWAN, shown(domain.Direct()), before, true},
		{"a closure of Direct past it, still on the WAN", leaveWAN, shown(domain.Direct()), past, false},
		{"a down route with no deadline", rule(down, Passage{}), unclaimed, past, true},
	} {
		if got := c.target.mayBeUp(c.at, c.shown); got != c.up {
			t.Errorf("%s: may be up %v", c.name, got)
		}
		closing := (Plan{slots: []SlotTarget{c.target}}).closing(c.at, map[domain.SlotID]slotShown{"slot1": c.shown})
		if (len(closing) == 0) != c.up {
			t.Errorf("%s: intake closes %v", c.name, closing)
		}
	}

	early, late := ruleOn("r1", "aa", down), ruleOn("r2", "bb", domain.Serving(next))
	early.Passage, late.Passage = MoveFrom(prior, until), MoveFrom(prior, until.Add(time.Minute))
	plan := Plan{slots: []SlotTarget{ruledTarget(domain.Serving(next), MoveFrom(prior, until.Add(time.Hour)), late, early)}}
	for _, c := range []struct{ now, next time.Time }{{before, until}, {past, until.Add(time.Minute)}, {until.Add(2 * time.Minute), until.Add(time.Hour)}} {
		if next, ok := plan.nextDeadline(c.now); !ok || !next.Equal(c.next) {
			t.Errorf("next deadline %v, %v, want %v", next, ok, c.next)
		}
	}
	if !plan.slots[0].moving(until.Add(2*time.Minute)) || plan.slots[0].moving(until.Add(2*time.Hour)) {
		t.Error("a slot moves while any route of it does")
	}
}

// A slot's opening isn't refused early for a route that can read back dropped, and is for a slot the plan
// closes.
func TestAnOpeningIsRefusedEarlyOnlyWhereNoReadCouldLetItLand(t *testing.T) {
	prior, next := testRef("prior"), testRef("next")
	past := time.Now().Add(-time.Second)
	r := ruleOn("r1", "aa", domain.Serving(prior))
	r.Passage = BridgeUntil(past)
	for _, c := range []struct {
		name    string
		target  SlotTarget
		refused bool
	}{
		{"a rule's lapsed bridge", ruledTarget(domain.Serving(next), Passage{}, r), false},
		{"a lapsed bridge with no rules", workerTarget(workerSlot("slot1", 1), domain.Serving(next), BridgeUntil(past)), true},
		{"every route down", ruledTarget(down, Passage{}, ruleOn("r1", "aa", down)), true},
	} {
		plan := &Plan{slots: []SlotTarget{c.target}}
		if err := (&gates{plan: plan}).stale(plan, "slot1"); (err != nil) != c.refused {
			t.Errorf("%s: %v", c.name, err)
		}
	}
}

// Every route must be on what it may be. A rule the core doesn't have yet routes nothing, so only the
// pass that plans it takes it for installed, and the drop is always a fit place for a slot with rules.
func TestEveryRouteMustBeOnWhatIsInstalled(t *testing.T) {
	prior, next, other := testRef("prior"), testRef("next"), testRef("other")
	before := backoffStart
	r1 := ruleOn("r1", "aa", domain.Serving(next))
	r1.Passage = MoveFrom(prior, before.Add(time.Second))
	closing := ruleOn("r1", "aa", down)
	closing.Passage = MoveFrom(prior, before.Add(time.Second))
	moving := ruledTarget(domain.Direct(), Passage{}, r1)
	leaving := ruledTarget(domain.Direct(), Passage{}, closing)
	core := func(rule []string) coreObservation {
		serving := map[domain.RouteKey][]string{keySlot: {directTag}}
		if rule != nil {
			serving[keyOf("r1")] = rule
		}
		return coreObservation{Serving: serving}
	}
	for _, c := range []struct {
		name    string
		target  SlotTarget
		rule    []string
		routine bool
		want    bool
	}{
		{"on its selection", moving, []string{outboundTag(next)}, false, true},
		{"on its prior", moving, []string{outboundTag(prior)}, false, true},
		{"on another server", moving, []string{outboundTag(other)}, false, false},
		{"on the drop", moving, []string{blockTag}, false, true},
		{"on no live outbound", moving, []string{}, true, false},
		{"not in the core, newly planned", moving, nil, true, true},
		{"not in the core, planned before", moving, nil, false, false},
		{"a closure still on its server", leaving, []string{outboundTag(prior)}, false, true},
		{"a closure dropped", leaving, []string{blockTag}, false, true},
		{"a closure on another server", leaving, []string{outboundTag(other)}, false, false},
	} {
		if got := onInstalled(c.target, core(c.rule), before, c.routine); got != c.want {
			t.Errorf("%s: installed %v", c.name, got)
		}
	}
}

// An answer about one route says nothing of another, and one about any route of a slot counts against
// the whole slot.
func TestAnAnswerRulesOutTheRouteItIsOf(t *testing.T) {
	a, b := testRef("srvA"), testRef("srvB")
	s := coreSlot{ID: "slot1", Selection: domain.Serving(a), Rules: []coreRule{
		{ID: "r1", Digest: digestOf("aabbccdd"), Domains: []string{"domain:a.example"}, IPs: []string{"1.1.1.1/32"}, Selection: domain.Serving(b)},
		{ID: "r2", Digest: digestOf("11223344"), Domains: []string{"domain:b.example"}, Selection: dropped}}}
	shown := s.shown(s.lists())
	rules := func(tags ...string) ruleList {
		var l ruleList
		for _, tag := range tags {
			l = append(l, routeRule{RuleTag: tag})
		}
		return l
	}
	d1, i1, d2, def := "r.slot1.r1.d.aabbccdd00000000000000000000000000000000000000000000000000000000", "r.slot1.r1.i.aabbccdd00000000000000000000000000000000000000000000000000000000", "r.slot1.r2.d.1122334400000000000000000000000000000000000000000000000000000000", "b.slot1"
	for _, c := range []struct {
		name string
		a    answer
		out  bool
	}{
		{"its balancer", balancerAnswer{route: keyOf("r1"), override: outboundTag(b), found: true}, false},
		{"its balancer elsewhere", balancerAnswer{route: keyOf("r1"), override: outboundTag(a), found: true}, true},
		{"its balancer gone", balancerAnswer{route: keyOf("r1")}, true},
		{"the dropped rule's balancer", balancerAnswer{route: keyOf("r2"), override: blockTag, found: true}, false},
		{"the dropped rule's balancer on a server", balancerAnswer{route: keyOf("r2"), override: outboundTag(b), found: true}, true},
		{"the default's balancer", balancerAnswer{route: keySlot, override: outboundTag(a), found: true}, false},
		{"a rule it doesn't show", balancerAnswer{route: keyOf("r9"), override: directTag, found: true}, false},
		{"another slot's rule", balancerAnswer{route: domain.RouteKey{Slot: "slot2", Rule: "r1"}, override: directTag, found: true}, false},
		{"the default's route", routeAnswer{route: keySlot, tag: outboundTag(a), matched: true}, false},
		{"the default's route on a rule's server", routeAnswer{route: keySlot, tag: outboundTag(b), matched: true}, true},
		{"every server live", outboundList{blockTag, outboundTag(a), outboundTag(b)}, false},
		{"a rule's server gone", outboundList{blockTag, outboundTag(a)}, true},
		{"its listeners", inboundList{"s.slot1.tcp.s", "s.slot1.udp", "s.slot2.tcp", probeTag}, false},
		{"its TCP not sniffing", inboundList{"s.slot1.tcp", "s.slot1.udp"}, true},
		{"its TCP both ways", inboundList{"s.slot1.tcp", "s.slot1.tcp.s", "s.slot1.udp"}, true},
		{"its rules", rules(d1, i1, d2, def), false},
		{"its rules among others", rules("b.slot2", d1, i1, "r.slot2.r1.d.0000000000000000000000000000000000000000000000000000000000000000", d2, def, "p.srv"), false},
		{"its rules in another order", rules(d2, d1, i1, def), true},
		{"a rule gone", rules(d1, i1, def), true},
		{"a rule's addresses gone", rules(d1, d2, def), true},
		{"a rule more", rules(d1, i1, d2, "r.slot1.r3.d.aabbccdd00000000000000000000000000000000000000000000000000000000", def), true},
		{"another list", rules("r.slot1.r1.d.ffffffff00000000000000000000000000000000000000000000000000000000", i1, d2, def), true},
		{"its default gone", rules(d1, i1, d2), true},
		{"its default first", rules(def, d1, i1, d2), true},
		{"a rule on an outbound", append(rules(i1, d2, def), routeRule{RuleTag: d1, Outbound: directTag}), true},
	} {
		if got := c.a.rulesOut("slot1", shown); got != c.out {
			t.Errorf("%s: rules it out %v", c.name, got)
		}
	}
}

// A slot's rules hold its planned lists or the ones last verified on the exits planned. Nothing else
// passes for them, so a list this Worker never verified, or verified on another exit, owes a rewrite.
func TestOnlyThePlannedListsOrTheLastVerifiedOnesPass(t *testing.T) {
	slot := func(head1, head2 string) coreSlot {
		return coreSlot{ID: "slot1", Rules: []coreRule{
			{ID: "r1", Digest: digestOf(head1), Domains: []string{"domain:a.example"}, IPs: []string{"1.1.1.1/32"}},
			{ID: "r2", Digest: digestOf(head2), Domains: []string{"domain:b.example"}}}}
	}
	was, now := slot("aaaaaaaa", "bbbbbbbb"), slot("cccccccc", "dddddddd")
	now.Rules[0].IPs = nil // Its newer list has no addresses, so one rule fewer.
	inCore := func(s coreSlot) []routeRule { return s.shown(s.lists()).rules("slot1") }
	swapped := slot("cccccccc", "dddddddd")
	slices.Reverse(swapped.Rules)
	verified := was.shown(was.lists())
	elsewhere := was.shown(was.lists())
	elsewhere.routes = maps.Clone(elsewhere.routes)
	elsewhere.routes["r2"] = domain.Direct()
	for _, c := range []struct {
		name     string
		own      []routeRule
		verified slotShown
		digests  map[domain.RuleID]string
	}{
		{"the planned lists", inCore(now), slotShown{}, map[domain.RuleID]string{"r1": digestOf("cccccccc"), "r2": digestOf("dddddddd")}},
		{"the last verified", inCore(was), verified, map[domain.RuleID]string{"r1": digestOf("aaaaaaaa"), "r2": digestOf("bbbbbbbb")}},
		{"the last verified, unremembered", inCore(was), slotShown{}, nil},
		{"the last verified, on another exit", inCore(was), elsewhere, nil},
		{"some other list", inCore(slot("eeeeeeee", "bbbbbbbb")), verified, nil},
		{"the planned lists out of order", inCore(swapped), verified, nil},
		{"no rule but the default", inCore(coreSlot{ID: "slot1"}), verified, nil},
		{"nothing", nil, verified, nil},
	} {
		lists, held := now.held(c.own, c.verified)
		if held != (c.digests != nil) {
			t.Errorf("%s: held %v", c.name, held)
		}
		if held && !maps.Equal((slotShown{lists: lists}).digests(), c.digests) {
			t.Errorf("%s: lists %+v", c.name, lists)
		}
	}
}

// What a rewrite writes is the rules by their lists. What each route is on, and how a slot listens, is
// part of the slot alone.
func TestARulesKeyIsItsListsInOrder(t *testing.T) {
	slot := func(rules ...coreRule) corePlan {
		return corePlan{Slots: []coreSlot{{ID: "slot1", Selection: domain.Direct(), Rules: rules}}}
	}
	rule := func(id domain.RuleID, head string, sel domain.Selection) coreRule {
		return coreRule{ID: id, Digest: digestOf(head), Domains: []string{"domain:a.example"}, Selection: sel}
	}
	base := slot(rule("r1", "aa", domain.Direct()), rule("r2", "bb", domain.Blocked()))
	moved := slot(rule("r1", "aa", domain.Serving(testRef("srv"))), rule("r2", "bb", domain.Blocked()))
	if rulesKey(base) != rulesKey(moved) || fullKey(base) == fullKey(moved) {
		t.Error("a move must be a new plan and no new rules")
	}
	for name, other := range map[string]corePlan{
		"a list":      slot(rule("r1", "ab", domain.Direct()), rule("r2", "bb", domain.Blocked())),
		"the order":   slot(rule("r2", "bb", domain.Blocked()), rule("r1", "aa", domain.Direct())),
		"a rule more": slot(rule("r1", "aa", domain.Direct()), rule("r2", "bb", domain.Blocked()), rule("r3", "cc", domain.Direct())),
		"a rule less": slot(rule("r1", "aa", domain.Direct())),
		"none":        slot(),
	} {
		if rulesKey(base) == rulesKey(other) || fullKey(base) == fullKey(other) {
			t.Errorf("%s changed and the rules' key didn't", name)
		}
	}
}

// A config is rendered once for what it is rendered from.
func TestAnUnchangedPlanRendersItsConfigOnce(t *testing.T) {
	x := &xray{}
	want := labCorePlan(t)
	first, err := x.config(want)
	if err != nil {
		t.Fatal(err)
	}
	if again, _ := x.config(labCorePlan(t)); &again.config[0] != &first.config[0] {
		t.Error("the same plan was rendered again")
	}
	path := filepath.Join(t.TempDir(), "xray.json")
	if first.in(path) {
		t.Error("a missing file holds the config")
	}
	if err := writeAtomic(path, first.config); err != nil || !first.in(path) {
		t.Errorf("the file written doesn't hold the config: %v", err)
	}
	for name, change := range map[string]func(*corePlan){
		"a selection":     func(p *corePlan) { p.Slots[0].Selection = domain.Direct() },
		"a port":          func(p *corePlan) { p.Slots[0].Port++ },
		"a mark":          func(p *corePlan) { p.Slots[0].Mark++ },
		"a probe":         func(p *corePlan) { p.Probes = p.Probes[:1] },
		"a drain":         func(p *corePlan) { p.Probes, p.Draining = p.Probes[:0], p.Probes[:1] },
		"a server's mark": func(p *corePlan) { p.Marks = map[domain.ServerRef]uint32{p.Probes[0]: serverMark(1, true)} },
		"a list": func(p *corePlan) {
			p.Slots[0].Rules = []coreRule{{ID: "r1", Digest: digestOf("aa"), Domains: []string{"domain:a.example"}}}
		},
	} {
		x := &xray{sockets: testSockets}
		x.config(labCorePlan(t))
		changed := labCorePlan(t)
		change(&changed)
		got, err := x.config(changed)
		if fresh := must(render(changed, testSockets)); err != nil || string(got.config) != string(fresh) {
			t.Errorf("%s changed and the config is the last one: %v", name, err)
		}
		if got.in(path) {
			t.Errorf("the file with the old config holds the one where %s changed", name)
		}
	}
}

// provide writes content-addressed .dat files once per digest, and pruneGeo removes unreferenced ones.
func TestProvideWritesAndPrunesContentAddressedFiles(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "geo")
	x := &xray{geoDir: dir}
	d1, d2 := digestOf("aabbccdd"), digestOf("11223344")
	plan1 := corePlan{Slots: []coreSlot{
		{ID: "slot1", Rules: []coreRule{{ID: "r1", Digest: d1, Domains: []string{"domain:a.example", "full:b.example"}, IPs: []string{"1.1.1.0/24"}}}},
		{ID: "slot2", Rules: []coreRule{{ID: "r1", Digest: d1, Domains: []string{"domain:a.example", "full:b.example"}, IPs: []string{"1.1.1.0/24"}}}},
	}}
	if _, err := x.provide(plan1, nil); err != nil {
		t.Fatal(err)
	}
	names := func() []string {
		t.Helper()
		entries, err := os.ReadDir(dir)
		if err != nil {
			t.Fatal(err)
		}
		var out []string
		for _, e := range entries {
			out = append(out, e.Name())
		}
		slices.Sort(out)
		return out
	}
	want1 := []string{ipDat(d1), siteDat(d1)}
	slices.Sort(want1)
	if got := names(); !slices.Equal(got, want1) {
		t.Fatalf("after first sync: %v, want %v", got, want1)
	}
	plan2 := corePlan{Slots: []coreSlot{
		{ID: "slot1", Rules: []coreRule{{ID: "r1", Digest: d2, Domains: []string{"domain:c.example"}}}},
	}}
	if _, err := x.provide(plan2, nil); err != nil {
		t.Fatal(err)
	}
	if len(names()) != 3 {
		t.Fatalf("before prune both digests should exist: %v", names())
	}
	x.pruneGeo(plan2)
	if got := names(); !slices.Equal(got, []string{siteDat(d2)}) {
		t.Fatalf("after prune: %v, want [%s]", got, siteDat(d2))
	}
	x.pruneGeo(corePlan{})
	if got := names(); len(got) != 0 {
		t.Fatalf("after empty prune: %v", got)
	}
}

// An operation lands on what it owes: a route's on that route, and the rules' own on the whole slot with
// its newest lists. Those that land together are one close.
func TestOperationsThatLandTogetherAreOneClose(t *testing.T) {
	srv, next := domain.Serving(testRef("srv")), domain.Serving(testRef("next"))
	r1, r2 := ruleOn("r1", "aa", next), ruleOn("r2", "bb", down)
	r1.CloseFlows, r2.CloseFlows = "move1", "dead2"
	target := ruledTarget(srv, Passage{}, r1, r2)
	target.CloseFlows, target.CloseOps = "move0", []domain.EventID{"rules"}
	s := coreSlot{ID: "slot1", Selection: srv, Rules: []coreRule{{ID: "r1", Digest: r1.ListDigest, Domains: r1.Domains}, {ID: "r2", Digest: r2.ListDigest, Domains: r2.Domains}}}
	stale := coreSlot{ID: "slot1", Rules: []coreRule{{ID: "r1", Digest: digestOf("ee"), Domains: r1.Domains}, s.Rules[1]}}
	shown := func(lists []shownList, one domain.Selection) slotShown {
		seen := on(srv, map[domain.RuleID]domain.Selection{"r1": one, "r2": dropped})
		seen.lists, seen.mode = lists, listenMode{sniffs: true}
		return seen
	}
	w, log := closeRig(t)
	plan := Plan{slots: []SlotTarget{target}}
	cp := corePlan{Slots: []coreSlot{s}}
	step := func(seen slotShown) []string {
		t.Helper()
		core := coreObservation{Running: true, PID: 7, Applied: map[domain.SlotID]slotShown{"slot1": seen}}
		steps, errs := w.closeFlows(context.Background(), viewOn(w, core), plan, cp, upLinks(1))
		if len(errs) > 0 {
			t.Fatal(errs)
		}
		return steps
	}
	// r1 is on its prior and the lists lag: the default's and r2's land, the others wait.
	if got := step(shown(stale.lists(), domain.Serving(testRef("prior")))); len(got) != 1 || !strings.Contains(got[0], "op=move0,dead2 ") {
		t.Fatalf("first close %v", got)
	}
	if got := log(); len(got) != 3 {
		t.Fatalf("one close of two operations did %v", got)
	}
	if got := step(shown(stale.lists(), next)); len(got) != 1 || !strings.Contains(got[0], "op=move1 ") {
		t.Fatalf("second close %v", got)
	}
	if got := step(shown(stale.lists(), next)); len(got) != 0 {
		t.Fatalf("closed again on lists that lag: %v", got)
	}
	if got := step(shown(s.lists(), next)); len(got) != 1 || !strings.Contains(got[0], "op=rules ") {
		t.Fatalf("third close %v", got)
	}
	if got := step(shown(s.lists(), next)); len(got) != 0 || len(log()) != 9 {
		t.Fatalf("closed again %v, did %v", got, log())
	}
}

// A slot that closes whole ends what each down route owes and what its rules do, once its link is down.
func TestAClosedSlotLandsItsDownRoutesOperations(t *testing.T) {
	r1 := ruleOn("r1", "aa", down)
	r1.CloseFlows = "dead1"
	target := ruledTarget(down, Passage{}, r1)
	target.CloseFlows, target.CloseOps = "dead0", []domain.EventID{"rules"}
	w, _ := closeRig(t)
	plan := Plan{slots: []SlotTarget{target}}
	core := coreObservation{Running: true, PID: 7}
	if steps, _ := w.closeFlows(context.Background(), viewOn(w, core), plan, corePlan{}, upLinks(1)); len(steps) != 0 {
		t.Fatalf("closed with the gate up: %v", steps)
	}
	steps, _ := w.closeFlows(context.Background(), viewOn(w, core), plan, corePlan{}, upLinks())
	if len(steps) != 1 || !strings.Contains(steps[0], "op=dead0,dead1,rules ") {
		t.Fatalf("steps %v", steps)
	}
	serving := ruledTarget(down, Passage{}, ruleOn("r1", "aa", domain.Direct()))
	serving.CloseFlows = "dead0"
	fresh, _ := closeRig(t)
	if steps, _ := fresh.closeFlows(context.Background(), viewOn(fresh, core), Plan{slots: []SlotTarget{serving}}, corePlan{}, upLinks()); len(steps) != 0 {
		t.Errorf("a down route of a slot that isn't closed landed on a link that is down: %v", steps)
	}
}

// Two lists whose digests share a prefix have rules of their own in the core, so a core holding one's
// rules never reads back as holding the other's.
func TestARuleTagHoldsTheWholeDigest(t *testing.T) {
	one, other := digestOf("aabbccdd"), "aabbccdd"+strings.Repeat("f", 56)
	plan := coreSlot{ID: "slot1", Rules: []coreRule{{ID: "r1", Digest: other, Domains: []string{"domain:a.example"}}}}
	held := coreSlot{ID: "slot1", Rules: []coreRule{{ID: "r1", Digest: one, Domains: []string{"domain:a.example"}}}}
	if ruleTag("slot1", plan.Rules[0], "d") == ruleTag("slot1", held.Rules[0], "d") {
		t.Fatal("two digests that share a prefix name one rule")
	}
	var own []routeRule
	for _, l := range held.lists() {
		for _, tag := range l.tags {
			own = append(own, routeRule{RuleTag: tag})
		}
	}
	own = append(own, unclaimed.rules("slot1")...)
	if _, ok := held.held(own, slotShown{}); !ok {
		t.Fatal("a core holding a list's own rules doesn't read back as holding it")
	}
	if _, ok := plan.held(own, slotShown{}); ok {
		t.Error("a core holding one list's rules reads back as holding another whose digest shares their prefix")
	}
}
