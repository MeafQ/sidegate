package daemon

import (
	"context"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"sidegate/internal/domain"
	gateway "sidegate/internal/runtime"
	"sidegate/internal/unifi"
)

func (r *rig) slotViewOf(id domain.SlotID) SlotView {
	r.t.Helper()
	r.c.publish(r.clock)
	for _, s := range r.app.Snapshot().Slots {
		if s.ID == id {
			return s
		}
	}
	r.t.Fatalf("no slot %s in the view", id)
	return SlotView{}
}

func TestDirectAndBlockTakeASlotOffItsServerAtOnce(t *testing.T) {
	for name, tc := range map[string]struct {
		exit   domain.Exit
		target func(domain.Selection) bool
	}{
		"Direct": {domain.DirectExit(), domain.Selection.IsDirect},
		"Block":  {domain.BlockExit(), domain.Selection.IsBlocked},
	} {
		t.Run(name, func(t *testing.T) {
			r := newRig(t, t.TempDir())
			electA(t, r)
			r.reportApplied("eu")
			r.setExit("eu", tc.exit)
			r.settle()
			if got := r.targetOf("eu"); !tc.target(got.Selection) || got.Passage != (gateway.Passage{}) {
				t.Fatalf("target %+v", got)
			}
			if !tc.target(r.c.state.slots["eu"].Selection) {
				t.Fatalf("the slot stayed on %s", describe(r.c.state.slots["eu"].Selection))
			}
			if r.targetOf("eu").CloseFlows == "" {
				t.Error("leaving the server for the WAN or the drop left its connections open")
			}
			view := r.slotViewOf("eu")
			if view.Status != tc.exit.Kind() || view.DownReason != nil || view.Server != nil {
				t.Fatalf("view %+v", view)
			}
			r.reportApplied("eu")
			r.setExit("eu", domain.GroupExit(sourceGroup("good")))
			r.frame(domain.WANUp, r.probe("a", domain.Succeeded, 10), r.probe("b", domain.Succeeded, 20))
			if got := r.targetOf("eu").Selection; got != domain.Serving(r.ref("a")) {
				t.Fatalf("back on the group the target is %+v", got)
			}
			events := r.switches()
			if events[0].Reason != "exitChanged" || events[1].Reason != "exitChanged" {
				t.Errorf("events %+v %+v, want two Exit changes", events[0], events[1])
			}
		})
	}
}

// A renamed slot writes no row: only a move does.
func TestARenameOfADirectSlotLogsNothing(t *testing.T) {
	r := newRig(t, t.TempDir())
	electA(t, r)
	r.setExit("eu", domain.DirectExit())
	r.settle()
	r.reportApplied("eu")
	before := len(r.switches())
	row := r.c.state.slots["eu"]
	if _, err := r.c.accept(context.Background(), r.c.now(), EditSlot{ID: "eu", Expected: row.Slot.Version, Edit: RenameSlot("Renamed")}); err != nil {
		t.Fatal(err)
	}
	r.settle()
	if after := len(r.switches()); after != before {
		t.Fatalf("%d events, were %d", after, before)
	}
}

// A gate opens only for a client UniFi has. Direct is no way round that.
func TestDirectOpensNoGateWithoutAClient(t *testing.T) {
	r := newRig(t, t.TempDir())
	electA(t, r)
	r.setExit("eu", domain.DirectExit())
	r.settle()
	r.app.control.key.syncer = &recordingSyncer{routes: map[domain.SlotID][]unifi.Route{}}
	r.settle()
	got := r.targetOf("eu").Selection
	if reason, down := got.Down(); !down || reason != domain.PlumbingUnavailable {
		t.Fatalf("target %+v", got)
	}
}

func TestBlockSurvivesARestart(t *testing.T) {
	dir := t.TempDir()
	r := newRig(t, dir)
	electA(t, r)
	r.setExit("eu", domain.BlockExit())
	r.settle()
	r.reportApplied("eu")
	r.settle()
	want := r.desired()
	events := len(r.switches())
	r.close()

	r2 := newRig(t, dir)
	if !r2.c.state.slots["eu"].Slot.Intent.Exit().Block() {
		t.Fatal("Block wasn't durable")
	}
	r2.settle()
	if !r2.targetOf("eu").Selection.IsBlocked() {
		t.Fatalf("after a restart the target is %+v", r2.targetOf("eu").Selection)
	}
	if got := r2.desired(); !samePlan(got, want) {
		t.Fatalf("plan changed across a restart:\n%+v\nwant\n%+v", got.Slots(), want.Slots())
	}
	if after := len(r2.switches()); after != events {
		t.Fatalf("%d events after a restart, were %d", after, events)
	}
}

// A source Exit is a group of what the source keeps: its slots follow one server, and the source
// can't go while a slot uses it.
func TestASourceExitIsAGroupOfWhatItKeeps(t *testing.T) {
	r := newRig(t, t.TempDir())
	electA(t, r)
	r.putSlot("two", exitIntent(t, "Two", domain.SourceExit("good")))
	r.setExit("eu", domain.SourceExit("good"))
	r.settle()
	r.frame(domain.WANUp, r.probe("a", domain.Succeeded, 10), r.probe("b", domain.Succeeded, 20))
	o, _ := r.ownerOf("two")
	if want := domain.SourceOwner("good"); o != want || r.server("two") != r.server("eu") || r.server("eu") == "" {
		t.Fatalf("owner %v, servers %s and %s", o, r.server("eu"), r.server("two"))
	}
	r.c.publish(r.clock)
	if used := r.app.Snapshot().Sources[0].UsedBy; len(used) != 2 {
		t.Errorf("usedBy %v", used)
	}
	_, err := r.c.accept(context.Background(), r.c.now(), DeleteSource{ID: "good"})
	r.wantRefused(err, KindReferenced, RefusedInUse)
}

func TestAnExitThatWouldOnlyCloseIsRefused(t *testing.T) {
	r := newRig(t, t.TempDir())
	electA(t, r)
	r.putGroup("empty", "Empty", ruleMembers(t, rule{Countries: []string{"SE"}}))
	for name, refused := range map[string]struct {
		exit   domain.Exit
		reason Reason
	}{"an empty group": {domain.GroupExit("empty"), RefusedGroupEmpty}, "a missing source": {domain.SourceExit("nobody"), RefusedSourceGone}} {
		_, err := r.c.accept(context.Background(), r.c.now(), PutSlot{ID: "new", Intent: exitIntent(t, "New", refused.exit)})
		if r.wantRefused(err, KindValidation, refused.reason) == nil {
			t.Errorf("%s was admitted", name)
		}
	}
}

func TestTheOwnerTurnsAClientBackOnAndRecreatesOne(t *testing.T) {
	r := newRig(t, t.TempDir())
	electA(t, r)
	ctx := context.Background()
	off := false
	r.c.clientsKnown = true
	r.c.owned["eu"] = unifi.Owned{NetworkID: r.c.state.slots["eu"].Slot.Allocation.NetworkID, Slot: "eu", Enabled: &off}
	_, err := r.c.accept(ctx, r.c.now(), RecreateClient{ID: "eu"})
	r.wantRefused(err, KindValidation, RefusedClientExists)
	if _, err := r.c.accept(ctx, r.c.now(), EnableClient{ID: "eu"}); err != nil {
		t.Fatal(err)
	}
	if want, err := r.c.wantOf(r.c.state.slots["eu"]); err != nil || !want.Enable {
		t.Error("the next pass won't turn the client on")
	}

	row := r.c.state.slots["eu"]
	row.Slot.Allocation.NetworkID = "n-gone"
	r.c.state.slots["eu"] = row
	delete(r.c.owned, "eu")
	if got := r.slotViewOf("eu").Unifi.Client; got != "deleted" {
		t.Fatalf("client %s", got)
	}
	_, err = r.c.accept(ctx, r.c.now(), EnableClient{ID: "eu"})
	r.wantRefused(err, KindValidation, RefusedNotDisabled)
	if _, err := r.c.accept(ctx, r.c.now(), RecreateClient{ID: "eu"}); err != nil {
		t.Fatal(err)
	}
	if id := r.c.state.slots["eu"].Slot.Allocation.NetworkID; id != "" {
		t.Errorf("the slot still wants client %s", id)
	}
	_, err = r.c.accept(ctx, r.c.now(), EnableClient{ID: "nobody"})
	r.wantRefused(err, KindNotFound, RefusedSlotGone)
}

// An Enable answered 202 is the owner's until a pass shows the client on: a restart before that pass
// still asks, and one after it doesn't.
func TestATurnOnOutlivesARestartBeforeThePassThatDoesIt(t *testing.T) {
	r := newRig(t, t.TempDir())
	electA(t, r)
	off := false
	r.c.clientsKnown = true
	id := r.c.state.slots["eu"].Slot.Allocation.NetworkID
	r.c.owned["eu"] = unifi.Owned{NetworkID: id, Slot: "eu", Enabled: &off}
	if _, err := r.c.accept(context.Background(), r.c.now(), EnableClient{ID: "eu"}); err != nil {
		t.Fatal(err)
	}
	r.close()

	again := newRigAt(t, r.dir, r.clock.Add(time.Second))
	if want, err := again.c.wantOf(again.c.state.slots["eu"]); err != nil || !want.Enable {
		t.Fatalf("after a restart before any pass, the next pass won't turn the client on: %v", err)
	}
	on := true
	report := clientReport{From: again.c.key.syncer, Report: unifi.Report{Inventory: unifi.Inventory{Owned: []unifi.Owned{{NetworkID: id, Slot: "eu", Enabled: &on}}}}}
	if err := again.c.applyClients(context.Background(), report); err != nil {
		t.Fatal(err)
	}
	again.close()

	third := newRigAt(t, r.dir, r.clock.Add(2*time.Second))
	if want, err := third.c.wantOf(third.c.state.slots["eu"]); err != nil || want.Enable {
		t.Errorf("a pass showed the client on, and a restart still asks to turn it on: %v", err)
	}
}

// appliedReport is what the runtime reads back for a slot on its target, with every close it owes
// attempted: a closed gate when every route is down, and otherwise an open one whose core carries each
// route, and drops a down one.
func appliedReport(target gateway.SlotTarget) gateway.SlotReport {
	report := gateway.SlotReport{Slot: target.Slot.ID, Intent: target.Slot.Version, Operation: target.Operation, Phase: gateway.Closed, FlowsClosed: slices.Clone(target.CloseOps)}
	type route struct {
		rule      domain.RuleID
		selection domain.Selection
		closes    domain.EventID
	}
	routes := []route{{"", target.Selection, target.CloseFlows}}
	for _, rule := range target.Rules {
		routes = append(routes, route{rule.ID, rule.Selection, rule.CloseFlows})
	}
	for _, r := range routes {
		if _, down := r.selection.Down(); !down {
			report.Phase = gateway.Ready
		}
		if r.closes != "" {
			report.FlowsClosed = append(report.FlowsClosed, r.closes)
		}
	}
	if report.Phase == gateway.Closed {
		return report
	}
	report.Rules, report.AppliedDigests = map[domain.RuleID]domain.Selection{}, map[domain.RuleID]string{}
	for _, r := range routes {
		if reason, down := r.selection.Down(); down {
			r.selection = domain.DownBlocked(reason)
		}
		if r.rule == "" {
			report.Applied = r.selection
		} else {
			report.Rules[r.rule] = r.selection
		}
	}
	for _, rule := range target.Rules {
		report.AppliedDigests[rule.ID] = rule.ListDigest
	}
	return report
}

// runtimeReport is appliedReport of a slot's target, handed to the controller.
func (r *rig) runtimeReport(slot domain.SlotID) {
	r.t.Helper()
	report := appliedReport(r.targetOf(slot))
	if err := r.c.applyReport(context.Background(), gateway.Report{Generation: r.c.state.runtimeGeneration, Slots: []gateway.SlotReport{report}}); err != nil {
		r.t.Fatal(err)
	}
}

func TestReadbackOnTheWANOrTheDropLandsTheMove(t *testing.T) {
	for _, exit := range []domain.Exit{domain.DirectExit(), domain.BlockExit()} {
		t.Run(exit.Kind(), func(t *testing.T) {
			r := newRig(t, t.TempDir())
			electA(t, r)
			r.setExit("eu", exit)
			r.settle()
			r.runtimeReport("eu")
			if r.slotViewOf("eu").Pending || r.switches()[0].AppliedAt == nil {
				t.Fatalf("readback on %s left the move pending: %+v", exit.Kind(), r.switches()[0])
			}
		})
	}
}

// A slot with no VPN Client yet has a closed gate, which isn't Direct.
func TestAClosedGateDoesNotLandAMoveToDirect(t *testing.T) {
	r := newRig(t, t.TempDir())
	electA(t, r)
	r.app.control.key.syncer = &recordingSyncer{routes: map[domain.SlotID][]unifi.Route{}}
	row := r.c.state.slots["eu"]
	row.Slot.Allocation.NetworkID = ""
	r.c.state.slots["eu"] = row
	r.setExit("eu", domain.DirectExit())
	r.settle()
	r.runtimeReport("eu")
	if !r.slotViewOf("eu").Pending || r.switches()[0].AppliedAt != nil {
		t.Fatalf("a closed gate landed the move to Direct: %+v", r.switches()[0])
	}
}

func TestASourceSwitchCarriesTheSourcesRevision(t *testing.T) {
	r := newRig(t, t.TempDir())
	electA(t, r)
	r.setExit("eu", domain.DirectExit())
	r.settle()
	r.reportApplied("eu")
	r.setExit("eu", domain.SourceExit("good"))
	r.frame(domain.WANUp, r.probe("a", domain.Succeeded, 10), r.probe("b", domain.Succeeded, 20))
	event := r.switches()[0]
	if want := domain.IntentRevision(r.c.state.sources["good"].Revision); event.Owner.Kind != "source" || event.Intent != want {
		t.Fatalf("event %+v, want the source's revision %d", event, want)
	}
}

// Off a server, a slot is nobody's to probe, serves no server, and leaving by choice is no forced move.
func TestAnOffSlotIsNotProbedNorServingNorForcedOff(t *testing.T) {
	for _, exit := range []domain.Exit{domain.DirectExit(), domain.BlockExit()} {
		t.Run(exit.Kind(), func(t *testing.T) {
			r := newRig(t, t.TempDir())
			electA(t, r)
			r.setExit("eu", exit)
			r.settle()
			r.runtimeReport("eu")
			left := r.clock
			r.clock = r.clock.Add(time.Hour)
			if obs, _ := r.c.observation(); len(obs.Serving) != 0 || len(obs.Beats) != 0 || len(obs.Rounds) != 0 {
				t.Errorf("an off slot is still probed: %+v", obs)
			}
			served, err := usageSince(context.Background(), r.c.store.writer, t0, r.clock)
			if err != nil {
				t.Fatal(err)
			}
			for _, i := range served.servers["a"] {
				if i.to.After(left) {
					t.Errorf("time off a server counted as served: %+v", i)
				}
			}
			counts, err := r.app.Queries.state.events(context.Background(), t0, r.clock, time.Minute)
			if err != nil {
				t.Fatal(err)
			}
			if len(counts.ForcedSwitchAways) != 0 {
				t.Errorf("an Exit change counted as forced: %+v", counts.ForcedSwitchAways)
			}
			if r.slotViewOf("eu").Pending {
				t.Error("the move off stayed pending")
			}
		})
	}
}

// seedFeed stores lineages of a feed, beside the pasted ones seed makes.
func (r *rig) seedFeed(lineages ...domain.Lineage) {
	r.t.Helper()
	feed := domain.Source{ID: "feed", Revision: 1, Name: "Feed", Origin: domain.RemoteOrigin(domain.Remote{Location: "l"})}
	r.c.state.sources[feed.ID] = feed
	r.storeLineages(transaction{Sources: []domain.Source{feed}, Lineages: lineages})
}

// runs says the core holds a probe route to each server, and the records say when each last passed,
// zero for never.
func (r *rig) runs(passed map[domain.LineageID]time.Time) {
	r.c.last.Topology.Probes = nil
	for id, at := range passed {
		r.c.last.Topology.Probes = append(r.c.last.Topology.Probes, gateway.ProbeRoute{Server: r.ref(string(id))})
		r.c.evidence.book.records[id] = record{Last: at}
	}
}

func (r *rig) fetchExits() []domain.LineageID {
	var out []domain.LineageID
	for _, ref := range r.c.exits.refs {
		out = append(out, ref.Lineage)
	}
	return out
}

// A fetch falls back through servers that work, the core runs, and stand off the LAN: a feed's, which
// the core dials under the feed guard, or a pasted one only when every hop is a public IP literal.
func TestFetchExitsAreWorkingServersOffTheLAN(t *testing.T) {
	r := newRig(t, t.TempDir())
	r.seedFeed(lineage(t, "fa", "feed", "DE", "fa.example"), lineage(t, "fb", "feed", "DE", "192.168.1.20"),
		lineage(t, "fr", "feed", "DE", "fr.example"), lineage(t, "ff", "feed", "DE", "ff.example"), lineage(t, "fu", "feed", "DE", "fu.example"))
	r.seed(lineage(t, "pn", "own", "DE", "vpn.example"), lineage(t, "pl", "own", "DE", "192.168.1.10"),
		lineage(t, "pp", "own", "DE", "8.8.4.4"), lineage(t, "p6", "own", "DE", "fd00::1"))
	now := r.clock
	r.runs(map[domain.LineageID]time.Time{"fa": now.Add(-time.Hour), "fb": now.Add(-2 * time.Hour), "fr": now, "ff": now, "fu": {},
		"pn": now, "pl": now, "pp": now.Add(-time.Minute), "p6": now})
	r.c.world.refused = map[domain.ServerRef]bool{r.ref("fr"): true}
	r.c.evidence.book.records["ff"] = record{Last: now, Failures: 1}
	r.c.pickExits(now)
	if got := r.fetchExits(); !slices.Equal(got, []domain.LineageID{"pp", "fa"}) {
		t.Fatalf("exits %v, want the fresh pass and the newest of another source", got)
	}
	if n := len(r.c.exits.exits()); n != 2 {
		t.Fatalf("%d exits", n)
	}

	// Nothing holds a place: a server a slot is on comes first, then a fresh pass of another source.
	r.c.evidence.book.records["fb"] = record{Last: now.Add(time.Minute)}
	r.c.last.Slots = []gateway.SlotReport{{Slot: "eu", Applied: domain.Serving(r.ref("fb"))}}
	r.c.pickExits(now)
	if got := r.fetchExits(); !slices.Equal(got, []domain.LineageID{"fb", "pp"}) {
		t.Fatalf("exits %v, want the applied fb and the fresh pp", got)
	}
	// One that fails goes, and with one source left the newest pass follows the applied one.
	r.seedFeed(lineage(t, "fn", "feed", "DE", "fn.example"))
	r.c.last.Topology.Probes = append(r.c.last.Topology.Probes, gateway.ProbeRoute{Server: r.ref("fn")})
	r.c.evidence.book.records["fn"] = record{Last: now.Add(time.Hour)}
	r.c.evidence.book.records["pp"] = record{Last: now, Failures: 1}
	r.c.pickExits(now)
	if got := r.fetchExits(); !slices.Equal(got, []domain.LineageID{"fb", "fn"}) {
		t.Fatalf("exits %v, want the applied fb and the newest fn", got)
	}
	// A core that holds no route leaves none.
	r.c.last.Topology.Probes = nil
	r.c.pickExits(now)
	if got := r.fetchExits(); len(got) != 0 || len(r.c.exits.exits()) != 0 {
		t.Fatalf("exits %v with no route", got)
	}
}

// An exit a fetch got no answer through gives its place to one that is clear and is asked again at a
// suspect's pace until it answers, and an exit no slot serves gets a heartbeat of its own. One replaced
// keeps its route for exitDrainGrace, so a download through it finishes there.
func TestAnExitThatGaveNoAnswerIsAskedAndReplaced(t *testing.T) {
	r := newRig(t, t.TempDir())
	r.seedFeed(lineage(t, "fa", "feed", "DE", "fa.example"), lineage(t, "fb", "feed", "DE", "fb.example"))
	r.seed(lineage(t, "pp", "own", "DE", "8.8.4.4"))
	now := r.clock
	r.runs(map[domain.LineageID]time.Time{"fa": now, "fb": now.Add(-30 * time.Second), "pp": now.Add(-time.Minute)})
	r.c.pickExits(now)
	if got := r.fetchExits(); !slices.Equal(got, []domain.LineageID{"fa", "pp"}) {
		t.Fatalf("exits %v, want the newest and another source", got)
	}
	beats := func() map[domain.ServerRef]time.Duration {
		p, _ := r.c.observation()
		return p.Beats
	}
	if b := beats(); b[r.ref("fa")] != heartbeatExit || b[r.ref("pp")] != heartbeatExit {
		t.Fatalf("beats %v, want each idle exit every %s", b, heartbeatExit)
	}

	r.c.exits.exits()[0].Unanswered()
	r.clock = now.Add(time.Second)
	r.c.pickExits(r.clock)
	if got := r.fetchExits(); !slices.Equal(got, []domain.LineageID{"pp", "fb"}) {
		t.Fatalf("exits %v, want fa replaced by fb, and the held pp first", got)
	}
	if b := beats(); b[r.ref("fa")] != heartbeatSuspect || b[r.ref("fb")] != heartbeatExit {
		t.Fatalf("beats %v, want fa asked every %s", b, heartbeatSuspect)
	}
	if !r.c.pinnedRoutes()[r.ref("fa")] {
		t.Fatal("the exit replaced lost its route at once")
	}

	r.c.evidence.book.records["fa"] = record{Last: r.clock.Add(time.Second)}
	r.clock = r.clock.Add(exitDrainGrace)
	r.c.pickExits(r.clock)
	if got := r.fetchExits(); !slices.Equal(got, []domain.LineageID{"fa", "pp"}) {
		t.Fatalf("exits %v, want fa back once it answered", got)
	}
	r.c.evidence.book.records["fa"] = record{Last: r.clock, Failures: 1}
	r.c.pickExits(r.clock)
	r.clock = r.clock.Add(exitDrainGrace)
	r.c.pickExits(r.clock)
	if got := r.fetchExits(); slices.Contains(got, "fa") || r.c.pinnedRoutes()[r.ref("fa")] {
		t.Fatalf("exits %v, and fa pinned %v, past its drain", got, r.c.pinnedRoutes()[r.ref("fa")])
	}
}

// The fetch exits keep their routes past the window, so a long download isn't cut by a turn of it.
func TestFetchExitsArePinnedPastTheWindow(t *testing.T) {
	r := largePool(t, maxProbeRoutes+20)
	planned := r.planned()
	var outside domain.ServerRef
	for i := range maxProbeRoutes + 20 {
		if ref := r.ref(fmt.Sprintf("s%03d", i)); !slices.Contains(planned, ref) {
			outside = ref
			break
		}
	}
	if outside == (domain.ServerRef{}) {
		t.Fatal("the window holds every server")
	}
	r.c.exits.publish([]gateway.ProbeRoute{{Server: outside}}, r.clock)
	if !r.c.pinnedRoutes()[outside] {
		t.Fatal("the exit isn't pinned")
	}
	r.c.turnWindow()
	if !slices.Contains(r.planned(), outside) {
		t.Fatal("the plan dropped the exit's route")
	}
}

// exits.json holds the exits for the update job, and a missing or broken one is no exit.
func TestExitsJSONHandsTheExitsToAnotherProcess(t *testing.T) {
	runDir := shortDir(t)
	refs := []domain.ServerRef{{Lineage: "a", Digest: domain.Digest{1, 2}}, {Lineage: "b", Digest: domain.Digest{3}}}
	e := newFetchExits(runDir)
	e.publish([]gateway.ProbeRoute{{Server: refs[0]}, {Server: refs[1]}}, t0)
	if got := readExits(runDir); !slices.Equal(got, refs) {
		t.Fatalf("read back %v", got)
	}
	if info, err := os.Stat(filepath.Join(runDir, exitsFile)); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("exits.json: %v %v", info, err)
	}

	// The update job dials through the core's probe socket, handing it the name.
	asked := make(chan string, 1)
	if err := os.MkdirAll(filepath.Join(runDir, "core"), 0o700); err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("unix", filepath.Join(runDir, "core", "probe.sock"))
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		buf := make([]byte, 256)
		n, _ := conn.Read(buf)
		asked <- string(buf[:n])
	}()
	exits := diskExits(runDir)()
	if len(exits) != 2 {
		t.Fatalf("%d exits", len(exits))
	}
	conn, err := exits[0].Dial(context.Background(), "tcp", "releases.example.com:443")
	if err != nil {
		t.Fatal(err)
	}
	conn.Close()
	if header := <-asked; !strings.Contains(header, "releases.example.com") {
		t.Fatalf("the core was asked %q", header)
	}

	e.publish(nil, t0)
	if got, err := os.ReadFile(filepath.Join(runDir, exitsFile)); err != nil || strings.TrimSpace(string(got)) != "[]" {
		t.Fatalf("no exits wrote %q, %v", got, err)
	}
	for name, text := range map[string]string{"garbage": "{", "a short digest": `[{"lineage":"a","digest":"0102"}]`,
		"no lineage": `[{"lineage":"","digest":"` + strings.Repeat("00", 32) + `"}]`, "not hex": `[{"lineage":"a","digest":"` + strings.Repeat("zz", 32) + `"}]`,
		"three": `[{"lineage":"a","digest":"` + strings.Repeat("00", 32) + `"},{"lineage":"b","digest":"` + strings.Repeat("00", 32) + `"},{"lineage":"c","digest":"` + strings.Repeat("00", 32) + `"}]`} {
		if err := os.WriteFile(filepath.Join(runDir, exitsFile), []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
		if got := diskExits(runDir)(); got != nil {
			t.Errorf("%s: %d dials", name, len(got))
		}
	}
	if got := diskExits(filepath.Join(runDir, "missing"))(); got != nil || jobExits(filepath.Join(runDir, "no-data"))() != nil {
		t.Error("a missing exits.json has exits")
	}
}

// shortDir is a directory whose path a unix socket under it fits in.
func shortDir(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("", "sg")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	return dir
}

// A write of exits.json that failed is tried again at the next settle, though the exits are the same.
func TestAFailedExitsJSONIsWrittenAgain(t *testing.T) {
	runDir := filepath.Join(shortDir(t), "later") // Not there yet, so the first write fails.
	refs := []domain.ServerRef{{Lineage: "a", Digest: domain.Digest{1}}}
	e := newFetchExits(runDir)
	e.publish([]gateway.ProbeRoute{{Server: refs[0]}}, t0)
	if got := readExits(runDir); got != nil || len(e.exits()) != 1 {
		t.Fatalf("read back %v, %d exits", got, len(e.exits()))
	}
	if err := os.MkdirAll(runDir, 0o700); err != nil {
		t.Fatal(err)
	}
	e.publish([]gateway.ProbeRoute{{Server: refs[0]}}, t0)
	if got := readExits(runDir); !slices.Equal(got, refs) {
		t.Fatalf("after the dir came back, read back %v", got)
	}
}

// A run starts with no exits: the exits.json the run before left is gone before the first settle.
func TestARunStartsWithNoExits(t *testing.T) {
	runDir := shortDir(t)
	if err := writeExits(runDir, []domain.ServerRef{{Lineage: "a", Digest: domain.Digest{1}}}); err != nil {
		t.Fatal(err)
	}
	newFetchExits(runDir)
	if _, err := os.Stat(filepath.Join(runDir, exitsFile)); !os.IsNotExist(err) {
		t.Fatalf("exits.json: %v", err)
	}
	if got := diskExits(runDir)(); got != nil {
		t.Fatalf("%d dials", len(got))
	}
}

// Exits taking turns at their probes never move a chosen exit, which keeps its place against peers of
// its own tier and gives it up once it goes stale while another is fresh.
func TestAChosenExitHoldsItsPlaceWithinItsTier(t *testing.T) {
	r := newRig(t, t.TempDir())
	r.seedFeed(lineage(t, "fa", "feed", "DE", "fa.example"), lineage(t, "fb", "feed", "DE", "fb.example"), lineage(t, "fc", "feed", "DE", "fc.example"))
	now := r.clock
	r.runs(map[domain.LineageID]time.Time{"fa": now.Add(-10 * time.Second), "fb": now.Add(-20 * time.Second), "fc": now.Add(-30 * time.Second)})
	r.c.pickExits(now)
	if got := r.fetchExits(); !slices.Equal(got, []domain.LineageID{"fa", "fb"}) {
		t.Fatalf("exits %v, want the two newest", got)
	}
	r.c.evidence.book.records["fc"] = record{Last: now.Add(5 * time.Second)}
	r.c.pickExits(now.Add(5 * time.Second))
	if got := r.fetchExits(); !slices.Equal(got, []domain.LineageID{"fa", "fb"}) {
		t.Fatalf("exits %v, want them held while fc's newer pass is no better tier", got)
	}
	later := now.Add(2 * time.Minute)
	r.c.pickExits(later)
	if got := r.fetchExits(); !slices.Equal(got, []domain.LineageID{"fc", "fa"}) {
		t.Fatalf("exits %v, want the fresh fc first and the held fa over fb among the stale", got)
	}
}
