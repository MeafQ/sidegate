package daemon

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"sidegate/internal/domain"
	"sidegate/internal/rulelist"
	gateway "sidegate/internal/runtime"
)

// on is a rule that sends the whole of list its way, named after it.
func on(list domain.MatchSourceID, exit domain.Exit) domain.RouteRule {
	return domain.RouteRule{ID: domain.RuleID("r-" + string(list)), Refs: []domain.SliceRef{{Source: list}}, Exit: exit}
}

// onRefs is a rule of id that sends refs its way.
func onRefs(id domain.RuleID, exit domain.Exit, refs ...domain.SliceRef) domain.RouteRule {
	return domain.RouteRule{ID: id, Refs: refs, Exit: exit}
}

// split puts slot on route sr-<slot> of rules, with exit its default, or straight on exit with none.
func (r *rig) split(slot domain.SlotID, exit domain.Exit, rules ...domain.RouteRule) error {
	r.t.Helper()
	ctx := context.Background()
	row, stored := r.c.state.slots[slot]
	live := stored && !row.Deleting
	targetExit := exit
	if len(rules) > 0 {
		sid := domain.RouteID("sr-" + string(slot))
		if err := r.saveRoute(sid, string(slot), exit, nil, rules...); err != nil {
			return err
		}
		targetExit = domain.RouteExit(sid)
		if live && row.Slot.Intent.Exit() == targetExit {
			return nil
		}
	}
	if live {
		_, err := r.c.accept(ctx, r.c.now(), EditSlot{ID: slot, Expected: row.Slot.Version, Edit: SetSlotExit(targetExit, 0)})
		return err
	}
	intent, err := domain.NewIntent(string(slot), targetExit, nil)
	if err != nil {
		r.t.Fatal(err)
	}
	_, err = r.c.accept(ctx, r.c.now(), PutSlot{ID: slot, Intent: intent})
	return err
}

func (r *rig) putSplit(slot domain.SlotID, exit domain.Exit, rules ...domain.RouteRule) {
	r.t.Helper()
	if err := r.split(slot, exit, rules...); err != nil {
		r.t.Fatal(err)
	}
}

// saveRoute stores route id against its stored revision, with the reads the handler made for it.
func (r *rig) saveRoute(id domain.RouteID, name string, def domain.Exit, reads map[domain.MatchSourceID]rulelist.SourceRead, rules ...domain.RouteRule) error {
	r.t.Helper()
	cmd := PutRoute{ID: id, Name: name, Default: def, Rules: rules, Reads: reads}
	if existing, ok := r.c.world.routes[id]; ok {
		cmd.Expected = domain.IntentRevision(existing.Revision)
	}
	_, err := r.c.accept(context.Background(), r.c.now(), cmd)
	return err
}

// on is what one of a slot's routes is on.
func (r *rig) on(slot domain.SlotID, list domain.MatchSourceID) string {
	rule := domain.RuleID("")
	if list != "" {
		rule = on(list, domain.Exit{}).ID
	}
	return describe(r.c.state.slots[slot].route(rule).Selection)
}

func (r *rig) wantOn(slot domain.SlotID, want map[domain.MatchSourceID]string) {
	r.t.Helper()
	for list, on := range want {
		if got := r.on(slot, list); got != on {
			r.t.Fatalf("%s's %q route is on %s, want %s", slot, list, got, on)
		}
	}
}

func (r *rig) wantPending(routes ...domain.RouteKey) {
	r.t.Helper()
	if len(r.c.state.pending) != len(routes) {
		r.t.Fatalf("pending %v, want %v", r.c.state.pending, routes)
	}
	for _, route := range routes {
		if _, owed := r.c.state.pending[route]; !owed {
			r.t.Fatalf("pending %v, want %v", r.c.state.pending, routes)
		}
	}
}

// newTV is one slot, tv, that sends the list streaming to the group of source us, community to the group
// of source eu, and everything else to the WAN, all of it shown.
func newTV(t *testing.T) *rig {
	t.Helper()
	r := newRig(t, t.TempDir())
	r.seed(lineage(t, "u1", "us", "US", "198.51.100.10"), lineage(t, "u2", "us", "US", "198.51.100.11"), lineage(t, "e1", "eu", "DE", "198.51.100.20"))
	r.c.evidence.epoch = "e1"
	r.paste("streaming", "video.example\nfull:cdn.example.net")
	r.paste("community", "news.example\n203.0.113.0/24")
	r.putSplit("tv", domain.DirectExit(), on("streaming", domain.GroupExit(sourceGroup("us"))), on("community", domain.GroupExit(sourceGroup("eu"))))
	r.frame(domain.WANUp, r.probe("u1", domain.Succeeded, 10), r.probe("u2", domain.Succeeded, 20), r.probe("e1", domain.Succeeded, 30))
	r.wantOn("tv", map[domain.MatchSourceID]string{"": "direct", "streaming": "u1", "community": "e1"})
	r.runtimeReport("tv")
	r.wantPending()
	r.clock = r.clock.Add(6 * time.Minute)
	r.settle()
	return r
}

var (
	streaming = domain.RouteKey{Slot: "tv", Rule: "r-streaming"}
	community = domain.RouteKey{Slot: "tv", Rule: "r-community"}
)

func (r *rig) ruleTarget(slot domain.SlotID, rule domain.RuleID) gateway.RuleTarget {
	r.t.Helper()
	for _, t := range r.targetOf(slot).Rules {
		if t.ID == rule {
			return t
		}
	}
	r.t.Fatalf("no target for %s's rule %s", slot, rule)
	return gateway.RuleTarget{}
}

func (r *rig) ruleView(slot domain.SlotID, rule domain.RuleID) SlotRuleView {
	r.t.Helper()
	for _, v := range r.slotViewOf(slot).Rules {
		if v.ID == rule {
			return v
		}
	}
	r.t.Fatalf("no view of %s's rule %s", slot, rule)
	return SlotRuleView{}
}

func TestASplitSlotSendsEachListItsOwnWay(t *testing.T) {
	r := newTV(t)
	target := r.targetOf("tv")
	if target.Selection != domain.Direct() || len(target.Rules) != 2 {
		t.Fatalf("target %+v", target)
	}
	for i, want := range []struct {
		id      domain.RuleID
		server  string
		domains []string
		ips     []string
	}{{streaming.Rule, "u1", []string{"domain:video.example", "full:cdn.example.net"}, nil}, {community.Rule, "e1", []string{"domain:news.example"}, []string{"203.0.113.0/24"}}} {
		got := target.Rules[i]
		if got.ID != want.id || got.Selection != domain.Serving(r.ref(want.server)) || !slices.Equal(got.Domains, want.domains) || !slices.Equal(got.IPs, want.ips) {
			t.Errorf("rule %d: %+v", i, got)
		}
	}
	r.c.publish(r.clock)
	v := r.ruleView("tv", streaming.Rule)
	if v.Status != "serving" || v.Server == nil || *v.Server != "u1" || v.AppliedServer == nil || *v.AppliedServer != "u1" || v.Pending || v.EntriesPending || v.Applied.Kind != "up" {
		t.Errorf("view %+v", v)
	}
	group := r.app.Snapshot().Groups[slices.IndexFunc(r.app.Snapshot().Groups, func(g GroupView) bool { return g.ID == sourceGroup("us") })]
	if len(group.UsedBy) != 1 || group.UsedBy[0].Kind != "route" || group.UsedBy[0].Route != "sr-tv" || group.UsedBy[0].Rule == nil || *group.UsedBy[0].Rule != streaming.Rule {
		t.Errorf("the group is used by %+v", group.UsedBy)
	}
	p, _ := r.c.observation()
	if !p.Serving[r.ref("u1")] || !p.Serving[r.ref("e1")] {
		t.Errorf("observed serving %v", p.Serving)
	}
}

// A restart reads back the rules in order, what each carries, the move each owes and the lists.
func TestASplitSlotSurvivesARestart(t *testing.T) {
	r := newTV(t)
	r.putSplit("tv", domain.BlockExit(), on("community", domain.GroupExit(sourceGroup("eu"))), on("streaming", domain.ServerExit("u2")))
	r.settle()
	r.answerElections() // u2 last passed minutes ago, so it is asked again before the move.
	before, op := r.targetOf("tv"), r.c.state.slots["tv"].RoutingOp
	r.wantPending(defaultOf("tv"), streaming)
	r = r.reopened()
	r.wantPending(defaultOf("tv"), streaming)
	after := r.targetOf("tv")
	if fmt.Sprint(before) != fmt.Sprint(after) {
		t.Errorf("planned\n%+v\nand after a restart\n%+v", before, after)
	}
	if r.c.state.slots["tv"].RoutingOp != op {
		t.Errorf("the routing operation went from %q to %q", op, r.c.state.slots["tv"].RoutingOp)
	}
	if list, slice := r.c.state.lists["community"], r.c.state.slices[domain.SliceRef{Source: "community"}]; list.Name != "community" || !slices.Equal(slice.Entries.IPs, []string{"203.0.113.0/24"}) {
		t.Errorf("list %+v, %+v", list, slice)
	}
}

// fail takes the server a rule is on down in two failed rounds that nothing passes.
func (r *rig) failAlone(id string) {
	r.t.Helper()
	r.frame(domain.WANUp, r.probe(id, domain.Failed, 0))
	for range 2 {
		r.answerRounds(id)
	}
}

// A rule whose server fails moves as a group's slot does, beside routes that don't.
func TestARulesFailoverMovesNoOtherRoute(t *testing.T) {
	r := newTV(t)
	r.failAlone("u1")
	r.wantOn("tv", map[domain.MatchSourceID]string{"": "direct", "streaming": "u2", "community": "e1"})
	r.wantPending(streaming)
	target := r.ruleTarget("tv", streaming.Rule)
	if prior, until, held := target.Passage.Allows(target.Selection); !held || prior != r.ref("u1") || !until.Equal(r.clock.Add(30*time.Second)) {
		t.Errorf("the passage holds %v until %v, %t", prior, until, held)
	}
	if target.CloseFlows != r.c.state.pending[streaming].ID || r.targetOf("tv").CloseFlows != "" {
		t.Errorf("closes under %q beside the default's %q", target.CloseFlows, r.targetOf("tv").CloseFlows)
	}
	owner := r.switches()[0].Owner
	if owner.Kind != "group" || !slices.Equal(r.switches()[0].Slots, []domain.SlotID{"tv"}) {
		t.Errorf("moved by %+v", r.switches()[0])
	}
	r.runtimeReport("tv")
	r.wantPending()
	if got := r.ruleTarget("tv", streaming.Rule).CloseFlows; got != "" {
		t.Errorf("a close reported attempted is still named: %s", got)
	}
}

// A rule that goes down while its slot carries on has 30 s for the core to drop it with the gate open,
// and it lands on the drop alone: a gate that is closed for another reason lands nothing.
func TestADownRuleLandsOnTheDropWithItsGateOpen(t *testing.T) {
	r := newTV(t)
	r.failAlone("e1")
	r.wantOn("tv", map[domain.MatchSourceID]string{"": "direct", "streaming": "u1", "community": "down:confirmedDead"})
	target := r.ruleTarget("tv", community.Rule)
	prior, until, _ := target.Passage.Allows(target.Selection)
	if prior != r.ref("e1") || !until.Equal(r.clock.Add(30*time.Second)) {
		t.Fatalf("the passage holds %v until %v", prior, until)
	}
	if target.CloseFlows == "" {
		t.Error("a rule that went down owes no close")
	}
	// Every plan of the move keeps its deadline, across a restart too.
	r.clock = r.clock.Add(10 * time.Second)
	r = r.reopened()
	if _, again, _ := r.ruleTarget("tv", community.Rule).Passage.Allows(target.Selection); !again.Equal(until) {
		t.Fatalf("a later plan moved the deadline from %v to %v", until, again)
	}
	report := appliedReport(r.targetOf("tv"))
	for _, c := range []struct {
		name  string
		phase gateway.Phase
		on    domain.Selection
		lands bool
	}{
		{"a closed gate", gateway.Closed, domain.Selection{}, false},
		{"an unknown gate", gateway.Unknown, domain.DownBlocked(domain.ConfirmedDead), false},
		{"still on the server", gateway.Ready, domain.Serving(r.ref("e1")), false},
		{"the owner's Block", gateway.Ready, domain.Blocked(), false},
		{"the drop", gateway.Ready, domain.DownBlocked(domain.Unselected), true},
	} {
		s := report
		s.Phase = c.phase
		s.Rules = map[domain.RuleID]domain.Selection{streaming.Rule: report.Rules[streaming.Rule], community.Rule: c.on}
		if err := r.c.applyReport(context.Background(), gateway.Report{Generation: r.c.state.runtimeGeneration, Slots: []gateway.SlotReport{s}}); err != nil {
			t.Fatal(err)
		}
		if _, pending := r.c.state.pending[community]; pending == c.lands {
			t.Fatalf("%s: landed %t, want %t", c.name, !pending, c.lands)
		}
	}
	if got := r.ruleTarget("tv", community.Rule).Passage; got != (gateway.Passage{}) {
		t.Errorf("a landed drop still has a passage: %+v", got)
	}
	v := r.ruleView("tv", community.Rule)
	if v.Status != "failed" || v.DownReason == nil || *v.DownReason != "noUsableServer" && *v.DownReason != "confirmedDead" || v.AppliedServer != nil || v.Applied.Kind != "down" {
		t.Errorf("view %+v", v)
	}
}

// A rule leaving Direct for a pool with nothing ready goes down from no server. The default route going
// down beside rules does as a rule does, and once no route is left the plan closes the slot and a closed
// gate lands the rest.
func TestARouteGoesDownFromWhatItLeaves(t *testing.T) {
	r := newTV(t)
	r.seed(lineage(t, "c1", "cold", "NL", "198.51.100.30"))
	r.putSplit("tv", domain.GroupExit(sourceGroup("cold")), on("streaming", domain.GroupExit(sourceGroup("us"))), on("community", domain.DirectExit()))
	r.settle()
	r.runtimeReport("tv")
	r.wantOn("tv", map[domain.MatchSourceID]string{"": "down:noExit", "community": "direct"})
	r.wantPending()
	r.putSplit("tv", domain.GroupExit(sourceGroup("cold")), on("streaming", domain.GroupExit(sourceGroup("us"))), on("community", domain.GroupExit(sourceGroup("cold"))))
	r.settle()
	r.wantOn("tv", map[domain.MatchSourceID]string{"": "down:noExit", "streaming": "u1", "community": "down:noExit"})
	if got, want := r.ruleTarget("tv", community.Rule).Passage, gateway.MoveFrom(domain.ServerRef{}, r.clock.Add(30*time.Second)); got != want {
		t.Errorf("leaving Direct passes as %+v, want %+v", got, want)
	}
	r.runtimeReport("tv")
	r.wantPending()
	r.putSplit("tv", domain.GroupExit(sourceGroup("cold")), on("streaming", domain.GroupExit(sourceGroup("cold"))), on("community", domain.GroupExit(sourceGroup("cold"))))
	r.frame(domain.WANUp)
	r.clock = r.clock.Add(31 * time.Second)
	r.frame(domain.WANUp, r.probe("c1", domain.Failed, 0))
	if got := r.on("tv", "streaming"); !strings.HasPrefix(got, "down:") {
		t.Fatalf("streaming is on %s", got)
	}
	if !r.c.closes(r.c.state.slots["tv"]) {
		t.Fatal("a slot with every route down stays open")
	}
	if got := appliedReport(r.targetOf("tv")).Phase; got != gateway.Closed {
		t.Fatalf("phase %v", got)
	}
	r.runtimeReport("tv")
	r.wantPending()
}

// A slot with no rules goes down as it always has: its gate closes at once.
func TestASlotWithNoRulesGoesDownWithNoPassage(t *testing.T) {
	r := newRig(t, t.TempDir())
	electA(t, r)
	r.frame(domain.WANUp, r.probe("a", domain.Failed, 0), r.probe("b", domain.Failed, 0))
	for range 4 {
		r.answerRounds("a", "b")
	}
	target := r.targetOf("eu")
	if _, down := target.Selection.Down(); !down || target.Passage != (gateway.Passage{}) {
		t.Fatalf("target %+v", target)
	}
	if p := r.c.state.pending[defaultOf("eu")]; !p.AllowUntil.IsZero() {
		t.Errorf("allowed until %v", p.AllowUntil)
	}
}

// A report of a plan whose moves have since been superseded lands none of the slot's.
func TestAReportOfASupersededPlanLandsNoRoute(t *testing.T) {
	r := newTV(t)
	r.failAlone("u1")
	stale := appliedReport(r.targetOf("tv"))
	r.putSplit("tv", domain.BlockExit(), on("streaming", domain.GroupExit(sourceGroup("us"))), on("community", domain.GroupExit(sourceGroup("eu"))))
	r.settle()
	if err := r.c.applyReport(context.Background(), gateway.Report{Slots: []gateway.SlotReport{stale}}); err != nil {
		t.Fatal(err)
	}
	r.wantPending(defaultOf("tv"), streaming)
	if got := r.c.state.slots["tv"].route(streaming.Rule).LastServed; got != r.ref("u2") {
		t.Errorf("last served %v, want what the report showed", got)
	}
	r.runtimeReport("tv")
	r.wantPending()
}

// What ends every flow of a slot: a change of what its rules match, by a route's write, its entries, or a
// pasted list's. An Exit's change ends them under its own switch, and a rename, a list's rename and a
// remote list's refresh end none.
func TestWhatChangesARoutingOperation(t *testing.T) {
	us, eu := domain.GroupExit(sourceGroup("us")), domain.GroupExit(sourceGroup("eu"))
	r := newTV(t)
	r.paste("third", "third.example")
	r.single("remote", "Remote", "https://lists.example/a", "remote.example")
	if op := r.c.state.slots["tv"].RoutingOp; op != "" {
		t.Fatalf("a new slot owes %q", op)
	}
	for _, step := range []struct {
		name  string
		do    func()
		bumps bool
	}{
		{"add", func() {
			r.putSplit("tv", domain.DirectExit(), on("streaming", us), on("community", eu), on("remote", domain.BlockExit()))
		}, true},
		{"an Exit", func() {
			r.putSplit("tv", domain.DirectExit(), on("streaming", us), on("community", domain.BlockExit()), on("remote", domain.BlockExit()))
		}, false},
		{"the default Exit", func() {
			r.putSplit("tv", domain.BlockExit(), on("streaming", us), on("community", domain.BlockExit()), on("remote", domain.BlockExit()))
		}, false},
		{"reorder", func() {
			r.putSplit("tv", domain.BlockExit(), on("community", domain.BlockExit()), on("streaming", us), on("remote", domain.BlockExit()))
		}, true},
		{"a remote refresh", func() { r.applyRead("remote", r.singleRead("remote.example\nmore.example")) }, false},
		{"a remote list's rename", func() {
			r.putList("remote", PutList{Name: "Renamed", Feed: &ListFeedInput{RefreshEvery: time.Hour}})
		}, false},
		{"a pasted edit", func() { r.paste("streaming", "video.example\nother.example") }, true},
		{"a pasted edit that says the same", func() { r.paste("streaming", "# same\nother.example\nvideo.example") }, false},
		{"an edit of a list no rule matches", func() { r.paste("third", "third.example\nfourth.example") }, false},
		{"a list swap", func() {
			swapped := on("streaming", us)
			swapped.Refs = []domain.SliceRef{{Source: "third"}}
			r.putSplit("tv", domain.BlockExit(), on("community", domain.BlockExit()), swapped, on("remote", domain.BlockExit()))
		}, true},
		{"an entry of its own", func() {
			own := on("remote", domain.BlockExit())
			own.Inline = []string{"full:own.example"}
			r.putSplit("tv", domain.BlockExit(), on("community", domain.BlockExit()), on("third", us), own)
		}, true},
		{"a rule that says the same in other parts", func() {
			r.putSplit("tv", domain.BlockExit(), on("community", domain.BlockExit()), on("third", us),
				domain.RouteRule{ID: "r-remote", Refs: []domain.SliceRef{{Source: "remote"}}, Inline: []string{"full:own.example"}, Exit: domain.DirectExit()})
		}, false},
		{"remove", func() { r.putSplit("tv", domain.BlockExit(), on("community", domain.BlockExit())) }, true},
		{"remove the last", func() { r.putSplit("tv", domain.BlockExit()) }, true},
	} {
		was := r.c.state.slots["tv"].RoutingOp
		step.do()
		r.settle()
		op := r.c.state.slots["tv"].RoutingOp
		if (op != was) != step.bumps {
			t.Fatalf("%s: the operation went from %q to %q, want a change %t", step.name, was, op, step.bumps)
		}
		if got := r.targetOf("tv").CloseOps; step.bumps && !slices.Equal(got, []domain.EventID{op}) {
			t.Fatalf("%s: the plan closes under %v, want %s", step.name, got, op)
		}
		r.runtimeReport("tv")
		if got := r.targetOf("tv").CloseOps; len(got) != 0 {
			t.Fatalf("%s: a close reported attempted is still named: %v", step.name, got)
		}
	}
}

// A routing change is named until a report shows it attempted, restart or not, and a fresh Worker's
// empty report acknowledges nothing.
func TestARoutingChangeIsNamedUntilItIsAttempted(t *testing.T) {
	r := newTV(t)
	r.paste("streaming", "video.example\nother.example")
	op := r.c.state.slots["tv"].RoutingOp
	unattempted := func() {
		t.Helper()
		s := appliedReport(r.targetOf("tv"))
		s.FlowsClosed = nil
		if err := r.c.applyReport(context.Background(), gateway.Report{Slots: []gateway.SlotReport{s}}); err != nil {
			t.Fatal(err)
		}
		if got := r.targetOf("tv").CloseOps; !slices.Equal(got, []domain.EventID{op}) {
			t.Fatalf("the plan closes under %v, want %s", got, op)
		}
	}
	unattempted()
	r = r.reopened()
	unattempted()
	r.runtimeReport("tv")
	unnamed := func() {
		t.Helper()
		if got := r.targetOf("tv").CloseOps; len(got) != 0 {
			t.Fatalf("the plan still closes under %v", got)
		}
	}
	unnamed()
	r = r.reopened()
	unnamed()
}

// doesn't.
func TestARuleSaysItsListIsPending(t *testing.T) {
	r := newTV(t)
	before := appliedReport(r.targetOf("tv"))
	show := func(s gateway.SlotReport) bool {
		t.Helper()
		if err := r.c.applyReport(context.Background(), gateway.Report{Slots: []gateway.SlotReport{s}}); err != nil {
			t.Fatal(err)
		}
		r.c.publish(r.clock)
		return r.ruleView("tv", streaming.Rule).EntriesPending
	}
	r.paste("streaming", "video.example\nother.example")
	if !show(before) || r.ruleView("tv", community.Rule).EntriesPending {
		t.Error("the core holds the old entries, and the rule that changed alone should say so")
	}
	if show(gateway.SlotReport{Slot: "tv", Phase: gateway.Unknown}) {
		t.Error("a read that showed no rule reads as an old list")
	}
	if show(appliedReport(r.targetOf("tv"))) {
		t.Error("the core holds the new entries")
	}
}

// Routes of one owner move in one switch, whichever slots they are on, and each lands by itself. A route
// that joins an owner takes its selection in a switch of its own.
func TestRoutesOfOneOwnerMoveTogether(t *testing.T) {
	r := newTV(t)
	r.putSlot("plain", exitIntent(t, "Plain", domain.GroupExit(sourceGroup("us"))))
	r.putSplit("tv", domain.GroupExit(sourceGroup("us")), on("streaming", domain.GroupExit(sourceGroup("us"))), on("community", domain.GroupExit(sourceGroup("eu"))))
	r.settle()
	r.runtimeReport("plain")
	r.runtimeReport("tv")
	r.wantPending()
	r.failAlone("u1")
	id := r.c.state.pending[streaming].ID
	r.wantPending(defaultOf("plain"), defaultOf("tv"), streaming)
	for route, p := range r.c.state.pending {
		if p.ID != id {
			t.Errorf("%v moves under %s, not %s", route, p.ID, id)
		}
	}
	if got := r.switches()[0].Slots; !slices.Equal(got, []domain.SlotID{"plain", "tv"}) {
		t.Errorf("the switch names %v", got)
	}
	// The core has moved the rule and not yet the default.
	s := appliedReport(r.targetOf("tv"))
	s.Applied = domain.Serving(r.ref("u1"))
	if err := r.c.applyReport(context.Background(), gateway.Report{Slots: []gateway.SlotReport{s}}); err != nil {
		t.Fatal(err)
	}
	r.wantPending(defaultOf("plain"), defaultOf("tv"))
	r.runtimeReport("tv")
	r.runtimeReport("plain")
	r.wantPending()
	if n := countRows(t, r, `SELECT count(*) FROM landings WHERE event=?`, string(id)); n != 3 {
		t.Errorf("%d landings, want one a route", n)
	}
}

// One write that swaps two routes' Exits keeps both owners, and one that takes a route off an owner keeps
// the owner's memory for the route that had it alone, or drops it.
func TestASlotWriteRehomesEveryRouteAtOnce(t *testing.T) {
	us, eu := domain.GroupExit(sourceGroup("us")), domain.GroupExit(sourceGroup("eu"))
	owners := func(r *rig) []string {
		var out []string
		for o := range r.c.state.owners {
			out = append(out, o.String())
		}
		slices.Sort(out)
		return out
	}
	want := func(r *rig, want ...string) {
		t.Helper()
		if got := owners(r); !slices.Equal(got, want) {
			t.Fatalf("owners %v, want %v", got, want)
		}
		r2, _, err := r.c.store.recover(context.Background(), r.clock, r.c.timings)
		if err != nil {
			t.Fatal(err)
		}
		if len(r2.owners) != len(want) {
			t.Fatalf("stored owners %v, want %v", r2.owners, want)
		}
	}
	r := newTV(t)
	want(r, "group/all-eu", "group/all-us", "slot/tv")
	memory := r.c.state.owners[domain.GroupOwner(sourceGroup("us"))]
	memory.KeepOut = map[domain.LineageID]time.Time{"u2": r.clock.Add(time.Hour)}
	r.c.state.owners[domain.GroupOwner(sourceGroup("us"))] = memory
	r.putSplit("tv", domain.DirectExit(), on("streaming", eu), on("community", us))
	r.settle()
	want(r, "group/all-eu", "group/all-us", "slot/tv")
	r.wantOn("tv", map[domain.MatchSourceID]string{"streaming": "e1", "community": "u1"})
	if r.c.state.owners[domain.GroupOwner(sourceGroup("us"))].KeepOut["u2"].IsZero() {
		t.Error("a group a route of the slot still follows lost its memory")
	}
	r.putSplit("tv", us, on("streaming", domain.AllExit()), on("community", domain.ServerExit("e1")))
	r.settle()
	want(r, "builtin/all", "group/all-us", "rule/tv/r-community")
	r.putSplit("tv", domain.ServerExit("u2"), on("streaming", domain.AllExit()))
	r.settle()
	want(r, "builtin/all", "slot/tv")
	if r.c.state.owners[domain.SlotOwner("tv")].KeepOut["u2"].IsZero() {
		t.Error("the default route's own owner didn't inherit the group's memory when it was its last")
	}
	if _, err := r.c.accept(context.Background(), r.c.now(), DeleteSlot{ID: "tv"}); err != nil {
		t.Fatal(err)
	}
	want(r)
}

// Two routes of one slot on one server count once, whichever lands, and each route's service ends by
// itself: with its rule, or with its slot.
func TestServiceIsCountedByRoute(t *testing.T) {
	r := newTV(t)
	start := t0
	r.putSplit("tv", domain.DirectExit(), on("streaming", domain.GroupExit(sourceGroup("us"))), on("community", domain.GroupExit(sourceGroup("us"))))
	r.settle()
	r.runtimeReport("tv")
	joined := r.clock
	if got, want := servedSeconds(t, r, "e1"), joined.Sub(start).Seconds(); got != want {
		t.Errorf("e1 served %g s, want %g", got, want)
	}
	r.clock = r.clock.Add(time.Minute)
	r.putSplit("tv", domain.DirectExit(), on("community", domain.GroupExit(sourceGroup("us"))))
	r.settle()
	r.runtimeReport("tv")
	if n := countRows(t, r, `SELECT count(*) FROM landings WHERE slot='tv' AND rule='r-streaming' AND event IS NULL`); n != 1 {
		t.Errorf("the removed rule ends %d times, want once", n)
	}
	r.clock = r.clock.Add(time.Minute)
	r = r.reopened()
	if got, want := servedSeconds(t, r, "u1"), r.clock.Sub(start).Seconds(); got != want {
		t.Errorf("u1 served %g s, want %g by the one route still on it", got, want)
	}
	if _, err := r.c.accept(context.Background(), r.c.now(), DeleteSlot{ID: "tv"}); err != nil {
		t.Fatal(err)
	}
	r.settle()
	if err := r.c.applyReport(context.Background(), gateway.Report{Deleted: []domain.SlotID{"tv"}}); err != nil {
		t.Fatal(err)
	}
	end := r.clock
	r.clock = r.clock.Add(time.Hour)
	if got, want := servedSeconds(t, r, "u1"), end.Sub(start).Seconds(); got != want {
		t.Errorf("after the slot went u1 served %g s, want %g", got, want)
	}
	for _, table := range []string{"slots", "pending", "rule_routes", "rule_pending"} {
		if n := countRows(t, r, `SELECT count(*) FROM `+table); n != 0 {
			t.Errorf("%d rows left in %s", n, table)
		}
	}
	if err := r.c.store.trimEvents(context.Background(), end.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	if err := r.c.store.trimEvents(context.Background(), end.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	if n := countRows(t, r, `SELECT count(*) FROM landings`); n != 0 {
		t.Errorf("%d landings outlive a slot past retention", n)
	}
}

// A rule removed while it owes a move takes the move with it, and a slot made again over its deletion
// ends what its rules served.
func TestARemovedRuleOwesNothing(t *testing.T) {
	r := newTV(t)
	r.failAlone("u1")
	r.wantPending(streaming)
	r.putSplit("tv", domain.DirectExit(), on("community", domain.GroupExit(sourceGroup("eu"))))
	r.settle()
	r.wantPending()
	if n := countRows(t, r, `SELECT count(*) FROM rule_pending`); n != 0 {
		t.Errorf("%d moves stay owed in state.db", n)
	}
	if _, err := r.c.accept(context.Background(), r.c.now(), DeleteSlot{ID: "tv"}); err != nil {
		t.Fatal(err)
	}
	r.settle()
	r.putSplit("tv", domain.DirectExit(), on("streaming", domain.GroupExit(sourceGroup("us"))))
	if n := countRows(t, r, `SELECT count(*) FROM landings WHERE slot='tv' AND rule='r-community' AND event IS NULL`); n != 1 {
		t.Errorf("the rule of the slot before ended %d times, want once", n)
	}
	r.settle()
	r.runtimeReport("tv")
	r.wantOn("tv", map[domain.MatchSourceID]string{"": "direct", "streaming": "u2"})
}

// A slot deleted while its split route changes or goes ends, at teardown, the routes it carried, and no
// route of its outlives it in what a server served.
func TestADeletedSlotEndsTheRoutesItCarried(t *testing.T) {
	for name, change := range map[string]func(t *testing.T, r *rig){
		"edited": func(t *testing.T, r *rig) {
			if err := r.saveRoute("sr-tv", "tv", domain.DirectExit(), nil, on("streaming", domain.GroupExit(sourceGroup("us")))); err != nil {
				t.Fatal(err)
			}
		},
		"deleted": func(t *testing.T, r *rig) {
			if _, err := r.c.accept(context.Background(), r.c.now(), DeleteRoute{ID: "sr-tv"}); err != nil {
				t.Fatal(err)
			}
		},
	} {
		t.Run(name, func(t *testing.T) {
			r := newTV(t)
			if _, err := r.c.accept(context.Background(), r.c.now(), DeleteSlot{ID: "tv"}); err != nil {
				t.Fatal(err)
			}
			r.settle()
			change(t, r)
			r.settle()
			r = r.reopened()
			if got, want := r.c.state.slots["tv"].keys(r.c.world.routes), []domain.RouteKey{{Slot: "tv"}, community, streaming}; !slices.Equal(got, want) {
				t.Fatalf("the deleted slot has routes %v, want %v", got, want)
			}
			if err := r.c.applyReport(context.Background(), gateway.Report{Deleted: []domain.SlotID{"tv"}}); err != nil {
				t.Fatal(err)
			}
			for _, rule := range []domain.RuleID{"", community.Rule, streaming.Rule} {
				if n := countRows(t, r, `SELECT count(*) FROM landings WHERE slot='tv' AND rule=? AND event IS NULL`, string(rule)); n != 1 {
					t.Errorf("route %q ended %d times, want once", rule, n)
				}
			}
			served := servedSeconds(t, r, "e1")
			r.clock = r.clock.Add(time.Hour)
			if got := servedSeconds(t, r, "e1"); got != served {
				t.Errorf("e1 served %g s an hour after the slot went, want %g", got, served)
			}
		})
	}
}

// A trim keeps what each route was on before the cut, and a move a rule still owes.
func TestATrimKeepsEachRoutesLastLanding(t *testing.T) {
	r := newTV(t)
	r.failAlone("e1")
	owed := r.c.state.pending[community].ID
	r.clock = r.clock.Add(20 * 24 * time.Hour)
	for range 2 {
		if err := r.c.store.trimEvents(context.Background(), r.clock); err != nil {
			t.Fatal(err)
		}
	}
	for _, rule := range []domain.RuleID{"", streaming.Rule, community.Rule} {
		if n := countRows(t, r, `SELECT count(*) FROM landings WHERE slot='tv' AND rule=?`, string(rule)); n != 1 {
			t.Errorf("rule %q keeps %d landings, want its last", rule, n)
		}
	}
	if n := countRows(t, r, `SELECT count(*) FROM switch_events WHERE id=?`, string(owed)); n != 1 {
		t.Error("a move a rule still owes went with its retention")
	}
	r = r.reopened()
	r.wantPending(community)
}

// A server only a rule names, by its Exit or by what it carries, is never collected.
func TestARulesServerIsNamed(t *testing.T) {
	r := newTV(t)
	for table, id := range map[string]domain.LineageID{"split_routes": "u2", "rule_routes": "e1"} {
		r.putSplit("tv", domain.DirectExit(), on("streaming", domain.ServerExit("u2")), on("community", domain.GroupExit(sourceGroup("eu"))))
		mustExec(t, r.c.store.writer, `DELETE FROM switch_events`)
		mustExec(t, r.c.store.writer, `DELETE FROM owners`)
		named, err := r.c.store.named(context.Background(), []domain.LineageID{id, "nobody"})
		if err != nil || !named[id] || named["nobody"] {
			t.Errorf("%s names %v, %v, want %s", table, named, err, id)
		}
	}
}

// Every server any source keeps is All servers', which a group or a source would be of its own: it
// elects, fails over across sources, and its probe routes are every one's.
func TestAllServersServesFromEverySource(t *testing.T) {
	r := newTV(t)
	r.putSplit("tv", domain.DirectExit(), on("streaming", domain.AllExit()))
	r.settle()
	r.runtimeReport("tv")
	r.wantOn("tv", map[domain.MatchSourceID]string{"streaming": "u1"})
	for _, id := range []string{"u1", "u2", "e1"} {
		if _, routed := r.c.world.probes[r.ref(id)]; !routed {
			t.Errorf("%s has no probe route", id)
		}
	}
	view := r.app.Snapshot().BuiltIns
	if len(view) != 1 || view[0].ID != "all" || view[0].Name != "All servers" || !slices.Equal(view[0].Resolved, []domain.LineageID{"e1", "u1", "u2"}) || len(view[0].Order) != 3 || view[0].FirstChoice == nil {
		t.Errorf("built-ins %+v", view)
	}
	r.frame(domain.WANUp, r.probe("u1", domain.Failed, 0), r.probe("u2", domain.Failed, 0))
	for range 2 {
		r.answerRounds("u1", "u2")
	}
	r.wantOn("tv", map[domain.MatchSourceID]string{"streaming": "e1"})
	e := r.switches()[0]
	if e.Owner != (OwnerDTO{Kind: "builtin", BuiltIn: "all"}) || e.Intent != domain.IntentRevision(r.c.world.catalogue.Revision()) {
		t.Errorf("moved by %+v at %d", e.Owner, e.Intent)
	}
}

// A source whose servers are the last All servers has can't go while a route takes it. One that isn't,
// and any source once All servers has none, can.
func TestASourceKeepsTheLastOfAllServers(t *testing.T) {
	r := newTV(t)
	r.putSplit("tv", domain.DirectExit(), on("streaming", domain.AllExit()))
	r.settle()
	if got := r.c.world.sourceDeletion("eu").usedBy; len(got) != 0 {
		t.Errorf("one source of two is kept by %v", got)
	}
	r.c.setWorld(r.c.world.with(worldChange{refused: map[domain.ServerRef]bool{r.ref("e1"): true}}))
	if got := r.c.world.sourceDeletion("us").usedBy; !slices.Equal(got, []Reference{{Route: "sr-tv", Rule: streaming.Rule}}) {
		t.Errorf("the source with the last servers is kept by %v", got)
	}
	if got := r.c.world.sourceDeletion("eu").usedBy; len(got) != 0 {
		t.Errorf("a source with none All servers would use is kept by %v", got)
	}
	_, err := r.c.accept(context.Background(), r.c.now(), DeleteSource{ID: "us"})
	if refusal := r.wantRefused(err, KindReferenced, RefusedInUse); !strings.Contains(refusal.Message, "tv (rule 1)") {
		t.Errorf("refused as %q", refusal.Message)
	}
	r.c.setWorld(r.c.world.with(worldChange{refused: map[domain.ServerRef]bool{r.ref("e1"): true, r.ref("u1"): true, r.ref("u2"): true}}))
	if got := r.c.world.sourceDeletion("us").usedBy; len(got) != 0 {
		t.Errorf("an All servers with none keeps a source: %v", got)
	}
	r.wantRefused(r.split("other", domain.AllExit()), KindValidation, RefusedBuiltInEmpty)
}

// A route of its own names itself in its switches, and a rule's goes with the slot's version.
func TestARulesOwnSwitchNamesTheRule(t *testing.T) {
	r := newTV(t)
	r.putSplit("tv", domain.DirectExit(), on("streaming", domain.BlockExit()), on("community", domain.GroupExit(sourceGroup("eu"))))
	r.settle()
	e := r.switches()[0]
	if e.Owner != (OwnerDTO{Kind: "rule", Slot: "tv", Rule: streaming.Rule}) || e.Intent != r.c.state.slots["tv"].Slot.Version || e.Reason != "exitChanged" {
		t.Errorf("switch %+v", e)
	}
	if got := r.ruleTarget("tv", streaming.Rule).CloseFlows; got != e.ID {
		t.Errorf("the rule closes under %q, want its switch %q", got, e.ID)
	}
}

func TestWhatASlotsRulesAreRefusedFor(t *testing.T) {
	us := domain.GroupExit(sourceGroup("us"))
	r := newTV(t)
	if err := r.makeFeed("roscom", "Roscom", "https://profiles.example/r.json", r.profileRead(map[domain.ProfileBucket]string{domain.BlockSites: "blocked.example", domain.ProxySites: "proxied.example"})); err != nil {
		t.Fatal(err)
	}
	removed := domain.SliceRef{Source: "roscom", Slice: "block:domains"}
	frozen := r.c.state.slices[removed]
	frozen.Failure = string(rulelist.FailMissingUpstream)
	r.c.state.slices[removed] = frozen
	for _, c := range []struct {
		name   string
		rules  []domain.RouteRule
		reason Reason
	}{
		{"a list that isn't there", []domain.RouteRule{on("nowhere", us)}, RefusedListGone},
		{"a cell its profile removed", []domain.RouteRule{onRefs("r-x", us, removed)}, RefusedBucketRemoved},
		{"a cell its profile never held", []domain.RouteRule{onRefs("r-x", us, domain.SliceRef{Source: "roscom", Slice: "direct:ips"})}, RefusedSliceEmpty},
		{"a slice no profile holds", []domain.RouteRule{onRefs("r-x", us, domain.SliceRef{Source: "roscom", Slice: "proxy:hosts"})}, RefusedBadSelection},
		{"a profile's action, not one of its cells", []domain.RouteRule{onRefs("r-x", us, domain.SliceRef{Source: "roscom", Slice: "proxy"})}, RefusedBadSelection},
		{"one list twice", []domain.RouteRule{on("streaming", us), onRefs("r-y", us, domain.SliceRef{Source: "streaming"})}, RefusedRepeatedRef},
		{"a rule of nothing", []domain.RouteRule{onRefs("r-x", us)}, RefusedRuleEmpty},
		{"a group that isn't there", []domain.RouteRule{on("streaming", domain.GroupExit("gone"))}, RefusedGroupGone},
		{"a source that isn't there", []domain.RouteRule{on("streaming", domain.SourceExit("gone"))}, RefusedSourceGone},
		{"a server that isn't there", []domain.RouteRule{on("streaming", domain.ServerExit("gone"))}, RefusedServerGone},
	} {
		t.Run(c.name, func(t *testing.T) {
			r.t = t
			r.wantRefused(r.split("new", domain.DirectExit(), c.rules...), KindValidation, c.reason)
			r.wantRefused(r.split("tv", domain.DirectExit(), c.rules...), KindValidation, c.reason)
		})
	}
	if got := r.on("tv", "streaming"); got != "u1" {
		t.Errorf("a refused write moved the rule to %s", got)
	}
}

// A rule pointed at an Exit with nothing ready stays on the server it had until its deadline, which the
// plan bridges and the view names, and goes down after it. The default route's is its own.
func TestARuleLeavesItsServerByItsOwnDeadline(t *testing.T) {
	r := newTV(t)
	r.seed(lineage(t, "c1", "cold", "NL", "198.51.100.30"))
	r.putSplit("tv", domain.DirectExit(), on("streaming", domain.GroupExit(sourceGroup("cold"))), on("community", domain.GroupExit(sourceGroup("eu"))))
	r.settle()
	by := r.clock.Add(30 * time.Second)
	if got := r.ruleTarget("tv", streaming.Rule).Passage; got != gateway.BridgeUntil(by) {
		t.Fatalf("the passage is %+v", got)
	}
	r.c.publish(r.clock)
	if v := r.ruleView("tv", streaming.Rule); v.LeavingBy == nil || !v.LeavingBy.Equal(by) || r.slotViewOf("tv").LeavingBy != nil || r.ruleView("tv", community.Rule).LeavingBy != nil {
		t.Errorf("view %+v", v)
	}
	r.clock = by
	r.wanReads(domain.WANUp)
	r.settle()
	r.wantOn("tv", map[domain.MatchSourceID]string{"": "direct", "streaming": "down:noUsableServer", "community": "e1"})
	r.runtimeReport("tv")
	r.wantPending()
}

// Two slots sharing one route update together on edits, keep flows open on rename, survive
// non-destructive switching away and back, and guard referenced lists and groups even while idle.
func TestSharedRouteAcrossTwoSlots(t *testing.T) {
	ctx := context.Background()
	r := newTV(t)
	r.putSlot("phone", exitIntent(t, "Phone", domain.RouteExit("sr-tv")))
	r.settle()
	r.wantOn("phone", map[domain.MatchSourceID]string{"": "direct", "streaming": "u1", "community": "e1"})
	r.runtimeReport("phone")
	r.wantPending()

	// Rename only: zero routingOp bump on either slot.
	tvOp, phoneOp := r.c.state.slots["tv"].RoutingOp, r.c.state.slots["phone"].RoutingOp
	sr := r.c.world.routes["sr-tv"]
	if err := r.saveRoute(sr.ID, "Home split", sr.Default, nil, sr.Rules...); err != nil {
		t.Fatal(err)
	}
	if r.c.state.slots["tv"].RoutingOp != tvOp || r.c.state.slots["phone"].RoutingOp != phoneOp {
		t.Fatalf("rename bumped routingOp: tv %q->%q phone %q->%q", tvOp, r.c.state.slots["tv"].RoutingOp, phoneOp, r.c.state.slots["phone"].RoutingOp)
	}

	// Edit rules: both slots drop community and bump RoutingOp together.
	if err := r.saveRoute(sr.ID, "Home split", domain.BlockExit(), nil, on("streaming", domain.GroupExit(sourceGroup("us")))); err != nil {
		t.Fatal(err)
	}
	r.settle()
	r.wantOn("tv", map[domain.MatchSourceID]string{"": "block", "streaming": "u1"})
	r.wantOn("phone", map[domain.MatchSourceID]string{"": "block", "streaming": "u1"})
	if r.c.state.slots["tv"].RoutingOp == tvOp || r.c.state.slots["phone"].RoutingOp == phoneOp {
		t.Fatal("rule edit failed to bump RoutingOp on both slots")
	}

	// Deleting split route while in use is refused.
	_, err := r.c.accept(ctx, r.c.now(), DeleteRoute{ID: sr.ID})
	r.wantRefused(err, KindReferenced, RefusedInUse)

	// Switch both slots away to Direct: split route survives intact and still guards its rule list & group.
	for _, id := range []domain.SlotID{"tv", "phone"} {
		row := r.c.state.slots[id]
		if _, err := r.c.accept(ctx, r.c.now(), EditSlot{ID: id, Expected: row.Slot.Version, Edit: SetSlotExit(domain.DirectExit(), 0)}); err != nil {
			t.Fatal(err)
		}
	}
	_, err = r.c.accept(ctx, r.c.now(), DeleteList{ID: "streaming"})
	r.wantRefused(err, KindReferenced, RefusedInUse)
	_, err = r.c.accept(ctx, r.c.now(), DeleteGroup{ID: sourceGroup("us")})
	r.wantRefused(err, KindReferenced, RefusedInUse)

	// Switch tv back onto the saved split route: rules come right back.
	row := r.c.state.slots["tv"]
	if _, err := r.c.accept(ctx, r.c.now(), EditSlot{ID: "tv", Expected: row.Slot.Version, Edit: SetSlotExit(domain.RouteExit("sr-tv"), 0)}); err != nil {
		t.Fatal(err)
	}
	r.wanReads(domain.WANUp)
	r.settle()
	r.answerElections() // Its passes are minutes old, so the group asks them again first.
	r.wantOn("tv", map[domain.MatchSourceID]string{"": "block", "streaming": "u1"})
}
