package daemon

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"sidegate/internal/catalogue"
	"sidegate/internal/domain"
	"sidegate/internal/rulelist"
	gateway "sidegate/internal/runtime"
)

// pastedList is a pasted list's input, as its handler parses it.
func pastedList(t *testing.T, name, text string) RuleListInput {
	t.Helper()
	parsed, err := rulelist.Parse(text, true)
	if err != nil {
		t.Fatal(err)
	}
	return RuleListInput{Name: name, Manual: &RuleListManualInput{Text: text, Parsed: &parsed}}
}

func (r *rig) putList(id domain.RuleListID, input RuleListInput) {
	r.t.Helper()
	cmd := PutRuleList{ID: id, Input: input}
	if list, stored := r.c.state.lists[id]; stored {
		cmd.Expected = domain.IntentRevision(list.Revision)
	}
	if _, err := r.c.accept(context.Background(), cmd); err != nil {
		r.t.Fatal(err)
	}
}

// paste makes a pasted list of each name, which is its id too, or pastes over it.
func (r *rig) paste(id domain.RuleListID, text string) {
	r.t.Helper()
	r.putList(id, pastedList(r.t, string(id), text))
}

func on(list domain.RuleListID, exit domain.Exit) domain.SlotRule {
	return domain.SlotRule{ID: domain.RuleID("r-" + string(list)), List: list, Exit: exit}
}

func (r *rig) split(slot domain.SlotID, exit domain.Exit, rules ...domain.SlotRule) error {
	r.t.Helper()
	ctx := context.Background()
	row, stored := r.c.state.slots[slot]
	live := stored && !row.Deleting
	targetExit := exit
	if len(rules) > 0 {
		sid := domain.SplitRouteID("sr-" + string(slot))
		cmd := PutSplitRoute{ID: sid, Name: string(slot), Default: exit, Rules: rules}
		if existing, ok := r.c.world.splits[sid]; ok {
			cmd.Expected = domain.IntentRevision(existing.Revision)
		}
		if _, err := r.c.accept(ctx, cmd); err != nil {
			return err
		}
		targetExit = domain.SplitExit(sid)
		if live && row.Slot.Intent.Exit() == targetExit {
			return nil
		}
	}
	intent, err := domain.NewIntent(string(slot), targetExit)
	if err != nil {
		r.t.Fatal(err)
	}
	cmd := PutSlot{ID: slot, Intent: intent}
	if live {
		cmd.Expected = row.Slot.Version
	}
	_, err = r.c.accept(ctx, cmd)
	return err
}

func (r *rig) putSplit(slot domain.SlotID, exit domain.Exit, rules ...domain.SlotRule) {
	r.t.Helper()
	if err := r.split(slot, exit, rules...); err != nil {
		r.t.Fatal(err)
	}
}

// on is what one of a slot's routes is on.
func (r *rig) on(slot domain.SlotID, list domain.RuleListID) string {
	rule := domain.RuleID("")
	if list != "" {
		rule = on(list, domain.Exit{}).ID
	}
	return describe(r.c.state.slots[slot].route(rule).Selection)
}

func (r *rig) wantOn(slot domain.SlotID, want map[domain.RuleListID]string) {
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
	r.wantOn("tv", map[domain.RuleListID]string{"": "direct", "streaming": "u1", "community": "e1"})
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
	if v.List != "streaming" || v.Status != "serving" || v.Server == nil || *v.Server != "u1" || v.AppliedServer == nil || *v.AppliedServer != "u1" || v.Pending || v.ListPending || v.Applied.Kind != "up" {
		t.Errorf("view %+v", v)
	}
	group := r.app.Snapshot().Groups[slices.IndexFunc(r.app.Snapshot().Groups, func(g GroupView) bool { return g.ID == sourceGroup("us") })]
	if len(group.UsedBy) != 1 || group.UsedBy[0].Kind != "split" || group.UsedBy[0].Split != "sr-tv" || group.UsedBy[0].Rule == nil || *group.UsedBy[0].Rule != streaming.Rule {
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
	if list := r.c.state.lists["community"]; list.Name != "community" || !slices.Equal(list.Snapshot.IPs, []string{"203.0.113.0/24"}) {
		t.Errorf("list %+v", list)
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
	r.wantOn("tv", map[domain.RuleListID]string{"": "direct", "streaming": "u2", "community": "e1"})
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
	r.wantOn("tv", map[domain.RuleListID]string{"": "direct", "streaming": "u1", "community": "down:confirmedDead"})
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
	r.wantOn("tv", map[domain.RuleListID]string{"": "down:noExit", "community": "direct"})
	r.wantPending()
	r.putSplit("tv", domain.GroupExit(sourceGroup("cold")), on("streaming", domain.GroupExit(sourceGroup("us"))), on("community", domain.GroupExit(sourceGroup("cold"))))
	r.settle()
	r.wantOn("tv", map[domain.RuleListID]string{"": "down:noExit", "streaming": "u1", "community": "down:noExit"})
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

// What ends every flow of a slot: a change of what its rules match, by a slot's write or a pasted list's.
// An Exit's change ends them under its own switch, and a rename, a list's rename and a remote list's
// refresh end none.
func TestWhatChangesARoutingOperation(t *testing.T) {
	us, eu := domain.GroupExit(sourceGroup("us")), domain.GroupExit(sourceGroup("eu"))
	r := newTV(t)
	r.paste("third", "third.example")
	r.putList("remote", RuleListInput{Name: "Remote", Remote: &RuleListRemoteInput{URL: domain.NewSecret("https://lists.example/a"), RefreshEvery: time.Hour}})
	r.refreshList("remote", "remote.example")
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
		{"a remote refresh", func() { r.refreshList("remote", "remote.example\nmore.example") }, false},
		{"a remote list's rename", func() {
			r.putList("remote", RuleListInput{Name: "Renamed", Remote: &RuleListRemoteInput{RefreshEvery: time.Hour}})
		}, false},
		{"a pasted edit", func() { r.paste("streaming", "video.example\nother.example") }, true},
		{"a pasted edit that says the same", func() { r.paste("streaming", "# same\nother.example\nvideo.example") }, false},
		{"an edit of a list no rule matches", func() { r.paste("third", "third.example\nfourth.example") }, false},
		{"a list swap", func() {
			swapped := on("streaming", us)
			swapped.List = "third"
			r.putSplit("tv", domain.BlockExit(), on("community", domain.BlockExit()), swapped, on("remote", domain.BlockExit()))
		}, true},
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

// refreshList plays a fetch of a list that answers text.
func (r *rig) refreshList(id domain.RuleListID, text string) {
	r.t.Helper()
	snapshot, err := rulelist.Parse(text, false)
	if err != nil {
		r.t.Fatal(err)
	}
	r.applyList(rulelist.Refresh{Outcome: catalogue.Updated, Snapshot: snapshot, Next: domain.RuleListFetchState{ETag: "v" + text, CheckedAt: r.clock, UpdatedAt: r.clock}}, id)
}

func (r *rig) applyList(refresh rulelist.Refresh, id domain.RuleListID) {
	r.t.Helper()
	refresh.Basis = rulelist.Basis{List: id, Revision: r.c.state.lists[id].Revision}
	if err := r.c.applyListRefreshes(context.Background(), []rulelist.Refresh{refresh}); err != nil {
		r.t.Fatal(err)
	}
}

// While the core still holds a list as it was, its rules say so. A read that says nothing of them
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
		return r.ruleView("tv", streaming.Rule).ListPending
	}
	r.paste("streaming", "video.example\nother.example")
	if !show(before) || r.ruleView("tv", community.Rule).ListPending {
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
	r.wantOn("tv", map[domain.RuleListID]string{"streaming": "e1", "community": "u1"})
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
	if _, err := r.c.accept(context.Background(), DeleteSlot{ID: "tv"}); err != nil {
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
	if _, err := r.c.accept(context.Background(), DeleteSlot{ID: "tv"}); err != nil {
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
	for _, table := range []string{"slots", "pending", "slot_rules", "rule_routes", "rule_pending"} {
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
	if _, err := r.c.accept(context.Background(), DeleteSlot{ID: "tv"}); err != nil {
		t.Fatal(err)
	}
	r.settle()
	r.putSplit("tv", domain.DirectExit(), on("streaming", domain.GroupExit(sourceGroup("us"))))
	if n := countRows(t, r, `SELECT count(*) FROM landings WHERE slot='tv' AND rule='r-community' AND event IS NULL`); n != 1 {
		t.Errorf("the rule of the slot before ended %d times, want once", n)
	}
	r.settle()
	r.runtimeReport("tv")
	r.wantOn("tv", map[domain.RuleListID]string{"": "direct", "streaming": "u2"})
}

// A slot deleted while its split route changes or goes ends, at teardown, the routes it carried, and no
// route of its outlives it in what a server served.
func TestADeletedSlotEndsTheRoutesItCarried(t *testing.T) {
	for name, change := range map[string]func(t *testing.T, r *rig){
		"edited": func(t *testing.T, r *rig) {
			sr := r.c.world.splits["sr-tv"]
			cmd := PutSplitRoute{ID: sr.ID, Expected: domain.IntentRevision(sr.Revision), Name: sr.Name, Default: domain.DirectExit(),
				Rules: []domain.SlotRule{on("streaming", domain.GroupExit(sourceGroup("us")))}}
			if _, err := r.c.accept(context.Background(), cmd); err != nil {
				t.Fatal(err)
			}
		},
		"deleted": func(t *testing.T, r *rig) {
			if _, err := r.c.accept(context.Background(), DeleteSplitRoute{ID: "sr-tv"}); err != nil {
				t.Fatal(err)
			}
		},
	} {
		t.Run(name, func(t *testing.T) {
			r := newTV(t)
			if _, err := r.c.accept(context.Background(), DeleteSlot{ID: "tv"}); err != nil {
				t.Fatal(err)
			}
			r.settle()
			change(t, r)
			r.settle()
			r = r.reopened()
			if got, want := r.c.state.slots["tv"].keys(r.c.world.splits), []domain.RouteKey{{Slot: "tv"}, community, streaming}; !slices.Equal(got, want) {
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
	for table, id := range map[string]domain.LineageID{"slot_rules": "u2", "rule_routes": "e1"} {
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
	r.wantOn("tv", map[domain.RuleListID]string{"streaming": "u1"})
	for _, id := range []string{"u1", "u2", "e1"} {
		if _, routed := r.c.world.routes[r.ref(id)]; !routed {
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
	r.wantOn("tv", map[domain.RuleListID]string{"streaming": "e1"})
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
	if got := r.c.world.sourceDeletion("us").usedBy; !slices.Equal(got, []Reference{{Split: "sr-tv", Rule: streaming.Rule}}) {
		t.Errorf("the source with the last servers is kept by %v", got)
	}
	if got := r.c.world.sourceDeletion("eu").usedBy; len(got) != 0 {
		t.Errorf("a source with none All servers would use is kept by %v", got)
	}
	_, err := r.c.accept(context.Background(), DeleteSource{ID: "us"})
	if refusal := r.wantRefused(err, KindReferenced, RefusedInUse); !strings.Contains(refusal.Message, "tv (streaming)") {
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
	r.putList("unread", RuleListInput{Name: "Unread", Remote: &RuleListRemoteInput{URL: domain.NewSecret("https://lists.example/b"), RefreshEvery: time.Hour}})
	for _, c := range []struct {
		name   string
		rules  []domain.SlotRule
		reason Reason
	}{
		{"a list that isn't there", []domain.SlotRule{on("nowhere", us)}, RefusedRuleListGone},
		{"a list never read", []domain.SlotRule{on("unread", us)}, RefusedRuleListEmpty},
		{"a group that isn't there", []domain.SlotRule{on("streaming", domain.GroupExit("gone"))}, RefusedGroupGone},
		{"a source that isn't there", []domain.SlotRule{on("streaming", domain.SourceExit("gone"))}, RefusedSourceGone},
		{"a server that isn't there", []domain.SlotRule{on("streaming", domain.ServerExit("gone"))}, RefusedServerGone},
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

// All servers names its preference while a rule's box draws that server, though no default route does.
func TestAPreferenceShowsThroughARule(t *testing.T) {
	r := newTV(t)
	r.putSplit("tv", domain.DirectExit(), on("streaming", domain.AllExit()))
	r.settle()
	r.runtimeReport("tv")
	r.c.evidence.epoch = "e1"
	a := r.send("POST", "api/built-ins/all/preferred/e1", "press", r.test(domain.Succeeded, 25))
	if a.status != 200 {
		t.Fatalf("the press answered %d %s", a.status, a.body)
	}
	r.wantOn("tv", map[domain.RuleListID]string{"": "direct", "streaming": "e1"})
	preferred := func() *PreferredDTO {
		r.c.publish(r.clock)
		return r.app.Snapshot().BuiltIns[0].Preferred
	}
	m := r.c.state.owners[domain.AllOwner()]
	m.Hand = handPick{at: heldPick{server: "e1", hold: hold{At: r.clock}}}
	r.c.state.owners[domain.AllOwner()] = m
	if p := preferred(); p != nil {
		t.Errorf("before the rule shows it the view prefers %+v", p)
	}
	r.runtimeReport("tv")
	p := preferred()
	if p == nil || p.Server != "e1" {
		t.Fatalf("the view prefers %+v", p)
	}
	if a := r.send("DELETE", "api/built-ins/all/preferred/e1?endsAt="+p.EndsAt.Format(time.RFC3339Nano), "clear", nil); a.status != 200 {
		t.Fatalf("the clear answered %d %s", a.status, a.body)
	}
	if p := preferred(); p != nil {
		t.Errorf("after a clear the view prefers %+v", p)
	}
	if e := r.switches()[0]; e.Reason != "preferred" || e.Owner.Kind != "builtin" {
		t.Errorf("the press moved as %+v", e)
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
	r.wantOn("tv", map[domain.RuleListID]string{"": "direct", "streaming": "down:noUsableServer", "community": "e1"})
	r.runtimeReport("tv")
	r.wantPending()
}

// Two slots sharing one split route update together on edits, keep flows open on rename, survive
// non-destructive switching away and back, and guard referenced rule lists and groups even while idle.
func TestSharedSplitRouteAcrossTwoSlots(t *testing.T) {
	ctx := context.Background()
	r := newTV(t)
	r.putSlot("phone", exitIntent(t, "Phone", domain.SplitExit("sr-tv")))
	r.settle()
	r.wantOn("phone", map[domain.RuleListID]string{"": "direct", "streaming": "u1", "community": "e1"})
	r.runtimeReport("phone")
	r.wantPending()

	// Rename only: zero routingOp bump on either slot.
	tvOp, phoneOp := r.c.state.slots["tv"].RoutingOp, r.c.state.slots["phone"].RoutingOp
	sr := r.c.world.splits["sr-tv"]
	if _, err := r.c.accept(ctx, PutSplitRoute{ID: sr.ID, Expected: domain.IntentRevision(sr.Revision), Name: "Home split", Default: sr.Default, Rules: sr.Rules}); err != nil {
		t.Fatal(err)
	}
	if r.c.state.slots["tv"].RoutingOp != tvOp || r.c.state.slots["phone"].RoutingOp != phoneOp {
		t.Fatalf("rename bumped routingOp: tv %q->%q phone %q->%q", tvOp, r.c.state.slots["tv"].RoutingOp, phoneOp, r.c.state.slots["phone"].RoutingOp)
	}

	// Edit rules: both slots drop community and bump RoutingOp together.
	sr = r.c.world.splits["sr-tv"]
	if _, err := r.c.accept(ctx, PutSplitRoute{ID: sr.ID, Expected: domain.IntentRevision(sr.Revision), Name: "Home split", Default: domain.BlockExit(), Rules: []domain.SlotRule{on("streaming", domain.GroupExit(sourceGroup("us")))}}); err != nil {
		t.Fatal(err)
	}
	r.settle()
	r.wantOn("tv", map[domain.RuleListID]string{"": "block", "streaming": "u1"})
	r.wantOn("phone", map[domain.RuleListID]string{"": "block", "streaming": "u1"})
	if r.c.state.slots["tv"].RoutingOp == tvOp || r.c.state.slots["phone"].RoutingOp == phoneOp {
		t.Fatal("rule edit failed to bump RoutingOp on both slots")
	}

	// Deleting split route while in use is refused.
	_, err := r.c.accept(ctx, DeleteSplitRoute{ID: sr.ID})
	r.wantRefused(err, KindReferenced, RefusedInUse)

	// Switch both slots away to Direct: split route survives intact and still guards its rule list & group.
	for _, id := range []domain.SlotID{"tv", "phone"} {
		row := r.c.state.slots[id]
		if _, err := r.c.accept(ctx, PutSlot{ID: id, Expected: row.Slot.Version, Intent: exitIntent(t, row.Slot.Intent.Name(), domain.DirectExit())}); err != nil {
			t.Fatal(err)
		}
	}
	_, err = r.c.accept(ctx, DeleteRuleList{ID: "streaming"})
	r.wantRefused(err, KindReferenced, RefusedInUse)
	_, err = r.c.accept(ctx, DeleteGroup{ID: sourceGroup("us")})
	r.wantRefused(err, KindReferenced, RefusedInUse)

	// Switch tv back onto the saved split route: rules come right back.
	row := r.c.state.slots["tv"]
	if _, err := r.c.accept(ctx, PutSlot{ID: "tv", Expected: row.Slot.Version, Intent: exitIntent(t, row.Slot.Intent.Name(), domain.SplitExit("sr-tv"))}); err != nil {
		t.Fatal(err)
	}
	r.wanReads(domain.WANUp)
	r.settle()
	r.wantOn("tv", map[domain.RuleListID]string{"": "block", "streaming": "u1"})
}

// A legacy state.db with rows in slot_rules migrates them cleanly into split_routes on open.
func TestLegacySlotRulesMigrateToSplitRoutes(t *testing.T) {
	r := newRig(t, t.TempDir())
	r.seed(lineage(t, "u1", "us", "US", "198.51.100.10"))
	r.paste("streaming", "video.example")
	r.putSlot("tv", exitIntent(t, "Apple TV", domain.DirectExit()))
	// Simulate an older release that stored per-slot rules directly in slot_rules.
	exit, _ := encodeExit(domain.GroupExit(sourceGroup("us")))
	mustExec(t, r.c.store.writer, `INSERT INTO slot_rules VALUES('tv', 0, 'r-streaming', 'streaming', ?)`, exit)

	r = r.reopened()
	sid, ok := r.c.state.slots["tv"].Slot.Intent.Exit().Split()
	if !ok {
		t.Fatalf("slot tv exit = %+v, want split", r.c.state.slots["tv"].Slot.Intent.Exit())
	}
	sr, exists := r.c.world.splits[sid]
	if !exists || sr.Name != "Apple TV" || !sr.Default.Direct() || len(sr.Rules) != 1 || sr.Rules[0].List != "streaming" {
		t.Fatalf("migrated split route = %+v (exists=%v)", sr, exists)
	}
	if n := countRows(t, r, `SELECT count(*) FROM slot_rules`); n != 0 {
		t.Errorf("slot_rules still holds %d rows after migration", n)
	}
}

// A boot interrupted while migrating slot_rules leaves the legacy rows as they were, and one that
// finishes migrates them once: a slot the owner changes afterwards keeps the change on every later open.
func TestLegacySlotRulesMigrateOnce(t *testing.T) {
	ctx := context.Background()
	r := newRig(t, t.TempDir())
	r.seed(lineage(t, "u1", "us", "US", "198.51.100.10"))
	r.paste("streaming", "video.example")
	r.putSlot("tv", exitIntent(t, "Apple TV", domain.DirectExit()))
	exit, _ := encodeExit(domain.GroupExit(sourceGroup("us")))
	mustExec(t, r.c.store.writer, `INSERT INTO slot_rules VALUES('tv', 0, 'r-streaming', 'streaming', ?)`, exit)
	mustExec(t, r.c.store.writer, `CREATE TRIGGER interrupt BEFORE DELETE ON slot_rules BEGIN SELECT RAISE(ABORT, 'interrupted'); END`)
	r.close()

	st, q, err := openStore(ctx, r.dir)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.recover(ctx, r.clock, defaultTimings()); err == nil {
		t.Fatal("a migration whose cleanup failed opened")
	}
	for query, want := range map[string]int{
		`SELECT count(*) FROM split_routes`:                      0,
		`SELECT count(*) FROM slot_rules`:                        1,
		`SELECT count(*) FROM slots WHERE intent LIKE '%split%'`: 0,
	} {
		var n int
		if err := st.writer.QueryRowContext(ctx, query).Scan(&n); err != nil {
			t.Fatal(err)
		}
		if n != want {
			t.Errorf("%s = %d after an interrupted migration, want %d", query, n, want)
		}
	}
	mustExec(t, st.writer, `DROP TRIGGER interrupt`)
	st.close()
	q.close()

	r = newRigAt(t, r.dir, r.clock)
	row := r.c.state.slots["tv"]
	if !row.Slot.Intent.Exit().IsSplit() {
		t.Fatalf("slot tv exit = %+v, want split", row.Slot.Intent.Exit())
	}
	if _, err := r.c.accept(ctx, PutSlot{ID: "tv", Expected: row.Slot.Version, Intent: exitIntent(t, "Apple TV", domain.BlockExit())}); err != nil {
		t.Fatal(err)
	}
	r.settle()
	r = r.reopened()
	if exit := r.c.state.slots["tv"].Slot.Intent.Exit(); !exit.Block() {
		t.Errorf("slot tv exit = %+v after reopening, want the Block the owner chose", exit)
	}
	if n := countRows(t, r, `SELECT count(*) FROM split_routes`); n != 1 {
		t.Errorf("%d split routes, want the one migration made", n)
	}
}
