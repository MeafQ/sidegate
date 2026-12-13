package daemon

import (
	"context"
	"fmt"
	"slices"
	"testing"
	"time"

	"sidegate/internal/domain"
	gateway "sidegate/internal/runtime"
)

// manyServers is n servers, s000 on, at their place's Ping.
func manyServers(n int, ping func(i int) int) map[string]int {
	pings := map[string]int{}
	for i := range n {
		pings[fmt.Sprintf("s%03d", i)] = ping(i)
	}
	return pings
}

// planned is the servers the runtime plan holds now.
func (r *rig) planned() []domain.ServerRef {
	r.t.Helper()
	return r.desired().Servers()
}

// largePool is a slot on a group of n servers, none of them probed.
func largePool(t *testing.T, n int) *rig {
	t.Helper()
	r := newRig(t, t.TempDir())
	var rows []domain.Lineage
	for i := range n {
		rows = append(rows, lineage(t, fmt.Sprintf("s%03d", i), "good", "DE", fmt.Sprintf("s%03d.example", i)))
	}
	r.seed(rows...)
	r.c.evidence.epoch = "e1"
	r.putSlot("eu", elected(t, "good"))
	r.frame(domain.WANUp)
	return r
}

// 350 new servers behind one slot. At every moment the plan holds the window and what is pinned beside
// it, the server the slot is on among them. Every server is measured once within four minutes, though
// some are dead and some never say anything, and the plan changes a batch at a time.
func TestALargePoolIsDiscoveredThroughABoundedWindow(t *testing.T) {
	t.Parallel()
	const n = 350
	l := freshTimeline(t, manyServers(n, func(i int) int { return 60 + i%40 }))
	for i := range n {
		id := domain.LineageID(fmt.Sprintf("s%03d", i))
		switch {
		case l.r.server("eu") == id:
		case i%5 == 4:
			l.set(id, silent(0))
		case i%50 == 7:
			l.set(id, func(domain.ProbePurpose) reply { return reply{took: probeTimeout} })
		}
	}
	mute := func(i int) bool {
		return i%50 == 7 && i%5 != 4 && l.r.c.evidence.book.records[domain.LineageID(fmt.Sprintf("s%03d", i))].Checked.IsZero()
	}
	if got := len(l.r.c.world.probes); got != n {
		t.Fatalf("%d servers may be used, want all %d", got, n)
	}
	l.stride = 200 * time.Millisecond
	last, turned, changes, peak := l.r.c.state.runtimeGeneration, l.r.c.window.turned, 0, 0
	l.onStep = func() {
		servers := l.r.planned()
		peak = max(peak, len(servers))
		if current, serving := l.r.c.state.slots["eu"].Selection.Server(); serving && !slices.Contains(servers, current) {
			t.Fatalf("the plan dropped %s, which the slot is on", current.Lineage)
		}
		if sent := l.r.c.state.runtimeGeneration; sent != last {
			last, changes = sent, changes+1
		}
		if at := l.r.c.window.turned; !at.Equal(turned) {
			if gap := at.Sub(turned); gap < rotateEvery {
				t.Errorf("a batch took the last one's place after %s", gap)
			}
			turned = at
		}
	}
	unprobed := func() (out []domain.LineageID) {
		for i := range n {
			if id := domain.LineageID(fmt.Sprintf("s%03d", i)); !mute(i) && l.r.c.evidence.book.records[id].Checked.IsZero() {
				out = append(out, id)
			}
		}
		return out
	}
	took := l.runUntil(4*time.Minute, "a result from every server", func() bool { return len(unprobed()) == 0 })
	t.Logf("calculated: %d servers probed %s after the first 25 s, %d plan changes, %d servers in the plan at most", n, took, changes, peak)
	if limit := maxProbeRoutes + 1 + compareRivals + 1 + udpRivalChecks; peak > limit {
		t.Errorf("%d servers in the plan, past %d", peak, limit)
	}
	if limit := int(took/rotateEvery) + 4; changes > limit {
		t.Errorf("the plan changed %d times in %s, past %d", changes, took, limit)
	}
	for i := range n {
		if id := domain.LineageID(fmt.Sprintf("s%03d", i)); mute(i) && l.count["check"][id] == 0 {
			t.Errorf("%s, which never says anything, was never asked", id)
		}
	}
}

// More servers than the window holds never say anything, and they come first in the order. They give
// their places up, so the rest are discovered beside them.
func TestServersThatNeverAnswerStrandNobody(t *testing.T) {
	t.Parallel()
	const n = 350
	l := freshTimeline(t, manyServers(n, func(i int) int { return 60 + i%40 }))
	mute := map[domain.LineageID]bool{}
	for i := 0; len(mute) < maxProbeRoutes+12; i++ {
		id := domain.LineageID(fmt.Sprintf("s%03d", i))
		if l.r.record(id).Checked.IsZero() {
			mute[id] = true
			l.set(id, func(domain.ProbePurpose) reply { return reply{took: killedFails} })
		}
	}
	l.stride = 200 * time.Millisecond
	took := l.runUntil(12*time.Minute, "a result from every server that answers", func() bool {
		for i := range n {
			if id := domain.LineageID(fmt.Sprintf("s%03d", i)); !mute[id] && l.r.record(id).Checked.IsZero() {
				return false
			}
		}
		return true
	})
	t.Logf("calculated: discovered beside %d silent servers in %s", len(mute), took)
	for id := range mute {
		if l.count["check"][id] == 0 {
			t.Errorf("%s was never asked", id)
		}
	}
}

// Up to maxProbeRoutes servers, every one is mounted and probed as it was before there was a window, and
// a failure of any keeps it so.
func TestASmallPoolIsMountedWhole(t *testing.T) {
	r := largePool(t, maxProbeRoutes)
	for _, step := range []func(){func() {}, func() {
		r.frame(domain.WANUp, r.probe("s000", domain.Succeeded, 10), r.probe("s047", domain.Failed, 0))
	}, func() {
		r.clock = r.clock.Add(time.Hour)
		r.settle()
	}} {
		step()
		if got := len(r.planned()); got != maxProbeRoutes {
			t.Fatalf("%d of %d servers are in the plan", got, maxProbeRoutes)
		}
	}
	p, _ := r.c.observation()
	if len(p.Sources) != maxProbeRoutes {
		t.Fatalf("%d of %d servers may be probed", len(p.Sources), maxProbeRoutes)
	}
}

// What a slot is on, moves from or is moving to, what a campaign measures, what a Test or a probe holds
// and what the core last showed are in the plan at once and stay, wherever they rank in the pool.
func TestAServerThePlanNeedsIsAlwaysMounted(t *testing.T) {
	t.Parallel()
	r := largePool(t, 350)
	r.frame(domain.WANUp, r.probe("s000", domain.Succeeded, 10))
	r.clock = r.clock.Add(electExpiry)
	r.settle()
	if r.server("eu") != "s000" {
		t.Fatalf("serving %s", r.server("eu"))
	}
	r.reportApplied("eu")
	want := func(what string, ids ...string) {
		t.Helper()
		servers := r.planned()
		for _, id := range ids {
			if !slices.Contains(servers, r.ref(id)) {
				t.Errorf("%s: %s is not in the plan", what, id)
			}
		}
		if len(servers) > maxProbeRoutes+16 {
			t.Errorf("%s: %d servers in the plan", what, len(servers))
		}
	}
	later := func(what string, ids ...string) {
		t.Helper()
		want(what, ids...)
		for range 20 {
			r.clock = r.clock.Add(rotateEvery)
			r.wan.Observe(domain.WANUp, r.clock, r.clock)
			r.c.evidence.wan = r.wan
			r.settle()
			want(what+", later", ids...)
		}
	}
	later("the serving server", "s000")

	r.c.ingest(signalFrame{WAN: r.wan, Tests: []domain.ServerRef{r.ref("s340")}, Probing: []domain.ServerRef{r.ref("s341")}})
	r.settle()
	later("a Test and a probe in flight", "s000", "s340", "s341")
	r.c.ingest(signalFrame{WAN: r.wan})
	r.settle()
	for range 20 {
		r.clock = r.clock.Add(recheckRotate)
		r.frame(domain.WANUp)
	}
	if servers := r.planned(); slices.Contains(servers, r.ref("s340")) || slices.Contains(servers, r.ref("s341")) {
		t.Error("a Test and a probe that ended hold their places for good")
	}

	outside := func(n int) (ids []string) {
		servers := r.planned()
		for i := 0; len(ids) < n; i++ {
			if id := fmt.Sprintf("s%03d", i); !slices.Contains(servers, r.ref(id)) {
				ids = append(ids, id)
			}
		}
		return ids
	}
	m, rivals := r.memory("eu"), outside(2)
	m.Campaign = &campaign{ID: "c/1", Path: failurePath, Epoch: "e1", Incumbent: r.ref("s000"), Rivals: []domain.ServerRef{r.ref(rivals[0]), r.ref(rivals[1])}, Wins: make([]tally, 2), Round: 1, Due: r.clock}
	r.setMemory("eu", m)
	r.c.turnWindow()
	want("a campaign", "s000", rivals[0], rivals[1])
	m.Campaign = nil
	r.setMemory("eu", m)

	shown := outside(1)[0]
	r.c.last.Slots = []gateway.SlotReport{{Slot: "eu", Applied: domain.Serving(r.ref(shown))}}
	r.c.turnWindow()
	want("what the core last showed", shown)
	r.c.last.Slots = nil

	picked := outside(1)[0]
	r.c.evidence.book.put(domain.LineageID(picked), introduced(r.clock, 20), true)
	r.mustEdit("eu", SetSlotExit(domain.ServerExit(domain.LineageID(picked)), 0))
	r.settle()
	r.answerElections() // Its pass is a day old, so it is asked again before the move.
	if target := r.targetOf("eu"); target.Selection != domain.Serving(r.ref(picked)) {
		t.Fatalf("the switch put the slot on %s", describe(target.Selection))
	}
	want("a move and the server it leaves", picked, "s000")
}

// A Test of a server outside the window waits for the route the plan then gives it, and runs on it.
func TestATestOfAServerOutsideTheWindowGetsItsRoute(t *testing.T) {
	r := largePool(t, 350)
	outside := r.ref("s349")
	if slices.Contains(r.planned(), outside) {
		t.Fatal("s349 is in the first window, so this proves nothing")
	}
	b := newRoundBench(t)
	reply := make(chan domain.Signal, 1)
	b.s.manual(b.ctx, &b.wg, manualProbe{Server: outside, Reply: reply}, make(chan testAnswer, 1))
	out := make(chan signalFrame, 1)
	b.s.emit(out, nil)
	r.c.ingest(<-out)
	r.settle()
	if !slices.Contains(r.planned(), outside) {
		t.Fatal("a server a Test waits on is not in the plan")
	}
	if p, _ := r.c.observation(); p.Sources[outside] == "" {
		t.Fatal("a server a Test waits on may not be probed")
	}
}

// A frame names the servers a probe is in flight to, so none loses its route before it answers.
func TestAFrameNamesTheServersBeingProbed(t *testing.T) {
	b := newRoundBench(t)
	p := b.plan()
	p.Checks = map[domain.ServerRef]time.Time{ref("a"): t0}
	b.s.wan.State = domain.WANUp
	b.s.adopt(b.ctx, p)
	b.s.schedule(b.ctx, &b.wg, b.results, b.rounds)
	b.dialed("a")
	out := make(chan signalFrame, 1)
	b.s.emit(out, nil)
	if got := (<-out).Probing; !slices.Equal(got, []domain.ServerRef{ref("a")}) {
		t.Fatalf("a frame names %v in flight, want a", got)
	}
}

// Only mounted servers are asked for a heartbeat or a check, whether the owner looks or serves.
func TestNothingOutsideTheWindowIsAskedForAProbe(t *testing.T) {
	r := largePool(t, 350)
	check := func(what string) {
		t.Helper()
		p, _ := r.c.observation()
		servers := r.planned()
		if len(p.Checks) == 0 || len(p.Sources) != len(servers) {
			t.Fatalf("%s: %d checks, and %d of %d servers may be probed", what, len(p.Checks), len(p.Sources), len(servers))
		}
		for ref := range p.Checks {
			if !slices.Contains(servers, ref) {
				t.Errorf("%s: %s is asked for a check and isn't mounted", what, ref.Lineage)
			}
		}
		for ref := range p.Beats {
			if !slices.Contains(servers, ref) {
				t.Errorf("%s: %s is asked for a heartbeat and isn't mounted", what, ref.Lineage)
			}
		}
	}
	check("looking")
	r.frame(domain.WANUp, r.probe("s000", domain.Succeeded, 10))
	r.clock = r.clock.Add(electExpiry)
	r.settle()
	if r.server("eu") == "" {
		t.Fatal("never elected")
	}
	check("serving")
}

// A failover's rivals are mounted before anything fails: the servers a campaign would ask, at the top of
// the pool's order wherever their IDs put them.
func TestTheNextServersHoldTheirPlaces(t *testing.T) {
	r := largePool(t, 350)
	for i := range 350 {
		r.c.evidence.book.put(domain.LineageID(fmt.Sprintf("s%03d", i)), introduced(r.clock, 400-i), true)
	}
	for range 3 {
		r.clock = r.clock.Add(rotateEvery)
		r.settle()
	}
	r.answerElections() // Every pass is a day old, so the move waits for an election.
	if r.server("eu") != "s349" {
		t.Fatalf("serving %s, want the fastest", r.server("eu"))
	}
	servers := r.planned()
	for i := 349 - seatRoutes; i <= 349; i++ {
		if !slices.Contains(servers, r.ref(fmt.Sprintf("s%03d", i))) {
			t.Errorf("s%03d, one of the next %d, has no place", i, seatRoutes)
		}
	}
}

// Nothing new is due, so the window holds still: no probe's answer and no passing of time changes what
// the core is asked to run until a check comes due.
func TestAWindowWithNothingDueHoldsStill(t *testing.T) {
	t.Parallel()
	r := largePool(t, 350)
	for i := range 350 {
		rec := introduced(r.clock, 60+i%40)
		rec.Checked, rec.Last = r.clock, r.clock
		r.c.evidence.book.put(domain.LineageID(fmt.Sprintf("s%03d", i)), rec, true)
	}
	for range 5 {
		r.clock = r.clock.Add(recheckRotate)
		r.frame(domain.WANUp)
	}
	if r.server("eu") == "" {
		t.Fatal("never elected")
	}
	r.reportApplied("eu")
	r.settle()
	generation := r.c.state.runtimeGeneration
	for i := range 60 {
		r.clock = r.clock.Add(10 * time.Second)
		r.frame(domain.WANUp, r.probe(string(r.server("eu")), domain.Succeeded, 50+i%9))
		if r.c.state.runtimeGeneration != generation {
			t.Fatalf("the plan changed %s in, with no check due", time.Duration(i+1)*10*time.Second)
		}
	}
}

// Every server of a closed slot's pool is dead but one with no place. The sweep reaches it through the
// window.
func TestASweepReachesEveryServerOfALargePool(t *testing.T) {
	t.Parallel()
	l := freshTimeline(t, manyServers(200, func(int) int { return 60 }))
	l.stride = 500 * time.Millisecond
	l.run(5 * time.Minute)
	for i := range 200 {
		id := domain.LineageID(fmt.Sprintf("s%03d", i))
		if l.r.record(id).Checked.IsZero() {
			t.Fatalf("%s is still to be discovered", id)
		}
		l.set(id, killed())
	}
	l.runUntil(10*time.Minute, "closure", l.closed)
	l.runUntil(15*time.Minute, "a failure of every server", func() bool {
		for i := range 200 {
			if l.standing(domain.LineageID(fmt.Sprintf("s%03d", i))) != failing {
				return false
			}
		}
		return true
	})
	l.moves = nil
	var alive domain.LineageID
	for i := 0; alive == ""; i++ {
		id := domain.LineageID(fmt.Sprintf("s%03d", i))
		if _, mounted := l.r.c.window.mounted[l.r.ref(string(id))]; !mounted {
			alive = id
		}
	}
	l.set(alive, healthy(60))
	took := l.runUntil(15*time.Minute, "a move to the one that answers", func() bool { return l.r.server("eu") == alive })
	t.Logf("calculated: the sweep found it after %s", took)
}

// A slot put on another large pool has servers of it mounted at once, though a batch took its places a
// moment ago.
func TestAnotherPoolIsMountedAtOnce(t *testing.T) {
	r := newRig(t, t.TempDir())
	var rows []domain.Lineage
	for i := range 4 * maxProbeRoutes { // Each pool alone fills the window.
		source := []string{"first", "second"}[i%2]
		rows = append(rows, lineage(t, fmt.Sprintf("%s%03d", source, i), source, "DE", fmt.Sprintf("s%03d.example", i)))
	}
	r.seed(rows...)
	r.c.evidence.epoch = "e1"
	r.putSlot("eu", exitIntent(t, "EU", domain.SourceExit("first")))
	r.frame(domain.WANUp)
	turned := r.c.window.turned
	r.clock = r.clock.Add(time.Second)
	r.putSlot("us", exitIntent(t, "US", domain.SourceExit("second")))
	r.frame(domain.WANUp)
	held := map[domain.SourceID]int{}
	for _, ref := range r.planned() {
		l, _ := r.c.world.catalogue.Lookup(ref.Lineage)
		held[l.Source]++
	}
	if turned.IsZero() || held["second"] < watchClosed || held["first"] < watchClosed || len(r.planned()) > maxProbeRoutes {
		t.Fatalf("mounted by pool: %v", held)
	}
}

// What the core said of a server stands once the window has left it, and is asked again only of a core
// that isn't the one that said so.
func TestARefusalOutlivesItsPlaceInTheWindow(t *testing.T) {
	ctx := context.Background()
	r := largePool(t, 350)
	if !slices.Contains(r.planned(), r.ref("s040")) {
		t.Fatal("s040 is not in the first window, so this proves nothing")
	}
	core := gateway.CoreVersions{Release: "1", Running: "1"}
	report := func(refused ...gateway.RefusedServer) {
		t.Helper()
		if err := r.c.applyReport(ctx, gateway.Report{Generation: r.c.state.runtimeGeneration, Topology: gateway.Topology{Epoch: "e1"}, Refused: refused, Core: core}); err != nil {
			t.Fatal(err)
		}
		r.settle()
	}
	report(gateway.RefusedServer{Server: r.ref("s040"), Reason: "unknown cipher"})
	for range 3 {
		if slices.Contains(r.planned(), r.ref("s040")) {
			t.Fatal("a refused server holds a place in the window")
		}
		r.clock = r.clock.Add(recheckRotate)
		report()
		if r.c.world.supported("s040") {
			t.Fatal("a report about other servers forgot what the core refused")
		}
	}
	core.Release = "2"
	report()
	if !r.c.world.supported("s040") {
		t.Fatal("another core was never asked about what the last one refused")
	}
	for range 40 {
		r.clock = r.clock.Add(recheckRotate)
		report()
		if slices.Contains(r.planned(), r.ref("s040")) {
			return
		}
	}
	t.Fatal("a server the core may run now never came back to the window")
}

// A serving owner's seats hold its failure's first rivals, then the best of each source and wire
// together they leave, which a widened round asks next, then the rest by rank, so a widened round finds
// its rivals routed however far down the rank they sit.
func TestTheSeatsHoldEveryCornerAWidenedRoundAsks(t *testing.T) {
	var members []domain.Lineage
	for i := range 20 {
		members = append(members, fromSource(fmt.Sprintf("a%02d", i), "A"))
	}
	members = append(members, fromSource("b1", "B"), fromSource("c1", "C"))
	e := evaluation{now: t0, who: groupSlot(t), pool: poolOf(members...), memory: policyMemory{Selection: serving("a00")}, ev: newScene(domain.WANUp).evidence, t: defaultTimings()}
	got := seats([]evaluation{e})
	if want := []domain.ServerRef{ref("a01"), ref("a02"), ref("b1"), ref("c1"), ref("a03")}; !slices.Equal(got[:len(want)], want) {
		t.Fatalf("seats %v, want the first round's rivals, then c1's corner, then the rest", got)
	}
}

// An election's ballot is pinned, so it is asked at once rather than at a batch's turn, and nothing the
// core refused is pinned: not a ballot's server, not a fetch exit, not one draining.
func TestAnElectionsBallotIsPinnedAndARefusedServerNever(t *testing.T) {
	r := newRig(t, t.TempDir())
	r.seed(lineage(t, "a", "own", "DE", "a.example"), lineage(t, "b", "own", "DE", "b.example"), lineage(t, "x", "own", "DE", "x.example"),
		lineage(t, "y", "own", "DE", "y.example"))
	r.c.state.owners[domain.GroupOwner("g")] = policyMemory{Selection: domain.Closed(domain.NoUsableServer),
		Election: &election{Since: r.clock, Ballot: []domain.ServerRef{r.ref("a"), r.ref("b")}}}
	r.c.exits.publish([]gateway.ProbeRoute{{Server: r.ref("x")}}, r.clock)
	r.c.exits.publish([]gateway.ProbeRoute{{Server: r.ref("y")}}, r.clock)
	r.c.world.refused = map[domain.ServerRef]bool{r.ref("b"): true, r.ref("x"): true}
	pinned := r.c.pinnedRoutes()
	if !pinned[r.ref("a")] || !pinned[r.ref("y")] {
		t.Fatalf("pinned %v, want the ballot's a and the exit y", pinned)
	}
	if pinned[r.ref("b")] || pinned[r.ref("x")] {
		t.Fatalf("pinned %v holds a refused server", pinned)
	}
}
