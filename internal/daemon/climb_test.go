package daemon

import (
	"fmt"
	"slices"
	"testing"
	"time"

	"sidegate/internal/domain"
	gateway "sidegate/internal/runtime"
)

// outpaced starts the timeline on a, the faster on record, and then makes a's record and answers say aMs
// and b's bMs.
func outpaced(t *testing.T, aMs, bMs int) *timeline {
	t.Helper()
	l := newTimeline(t, map[string]int{"a": 10, "b": 20})
	if l.r.server("eu") != "a" {
		t.Fatalf("serving %s, want a", l.r.server("eu"))
	}
	for id, ms := range map[string]int{"a": aMs, "b": bMs} {
		l.r.c.evidence.book.put(domain.LineageID(id), introduced(l.now(), ms), true)
		l.set(domain.LineageID(id), healthy(ms))
	}
	l.stride = time.Second
	return l
}

// 300 new servers behind one slot, the first the slot could be put on all at 350 ms. One of the last is
// at 35 ms. The slot is on it minutes later, discovery included.
func TestASlotClimbsOffABadFirstPickInMinutes(t *testing.T) {
	t.Parallel()
	l := freshTimeline(t, manyServers(300, func(i int) int {
		if i == 270 {
			return 35
		}
		return 350
	}))
	l.stride = 200 * time.Millisecond
	took := l.runUntil(8*time.Minute, "a move to the fast server", func() bool { return l.moved() && l.r.server("eu") == "s270" })
	t.Logf("calculated: on the 35 ms server %s after the first 25 s", took)
	if l.moves[len(l.moves)-1].reason != "improvementMove" {
		t.Fatalf("moved for %s", l.moves[len(l.moves)-1].reason)
	}
}

// A ready server at a tenth of the current one's price takes the group in two rounds a minute apart.
func TestAServerThatOutpacesTheCurrentOneTakesTwoRounds(t *testing.T) {
	t.Parallel()
	l := outpaced(t, 350, 35)
	took := l.runUntil(3*time.Minute, "a move", l.moved)
	if got := l.comparisons(); got != climbWins {
		t.Fatalf("moved after %d comparisons, want %d", got, climbWins)
	}
	t.Logf("calculated: moved after %s", took)
	l.moves = nil
	before := l.comparisons()
	l.run(25 * time.Minute)
	if got := l.comparisons() - before; got > 1 || l.moved() {
		t.Fatalf("%d comparisons in 25 min on the fast server, moves %+v", got, l.moves)
	}
}

// Short of outpacing, by ratio or by gap, a faster server is compared every half hour and takes three
// wins, and one that isn't a fifth faster never moves the group.
func TestAServerThatDoesNotOutpaceKeepsTheSteadyHysteresis(t *testing.T) {
	t.Parallel()
	for _, c := range []struct {
		name  string
		a, b  int
		moves bool
	}{
		{"80 ms against 65", 80, 65, false},
		{"a third faster and 120 ms", 360, 240, true},
		{"half and 60 ms", 120, 60, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			l := outpaced(t, c.a, c.b)
			l.run(2 * compareEvery)
			if l.moved() || l.comparisons() != 2 {
				t.Fatalf("in an hour %d comparisons and moves %+v, want 2 and none", l.comparisons(), l.moves)
			}
			l.run(compareEvery + time.Minute)
			if l.moved() != c.moves {
				t.Fatalf("moved %v after three rounds, want %v", l.moved(), c.moves)
			}
		})
	}
}

// The line between the two is half the price and 80 ms, both. A current server the owner picked by hand
// isn't climbed off while its hold lasts, nor one kept out climbed to.
func TestWhatOutpaces(t *testing.T) {
	at := siteOf(probeTarget{URL: "http://t1.example/"})
	ev := newEvidence("t1", map[domain.TargetID]site{"t1": at})
	measured := func(ms int) record {
		r := record{FirstSeen: t0.Add(-72 * time.Hour), Last: t0, Checked: t0, Seen: decayed{At: t0, Value: 1e9}}
		r.Samples = []sample{{At: t0, Site: at, Ping: time.Duration(ms) * time.Millisecond}}
		return r
	}
	for _, c := range []struct {
		mine, theirs int
		want         bool
	}{{350, 35, true}, {160, 80, true}, {160, 81, false}, {159, 79, true}, {158, 79, false}, {400, 201, false}, {400, 200, true}, {80, 10, false}} {
		ev.book.records["a"], ev.book.records["b"] = measured(c.mine), measured(c.theirs)
		e := evaluation{now: t0, who: groupSlot(t), pool: poolOf(lin("a"), lin("b")), ev: ev, t: defaultTimings()}
		if got := e.outpaces("b", "a"); got != c.want {
			t.Errorf("%d ms over %d: %v, want %v", c.theirs, c.mine, got, c.want)
		}
		if !c.want {
			continue
		}
		if !e.climbs(ref("a")) || e.climbs(ref("b")) {
			t.Errorf("%d ms over %d: climbs off a %v, off b %v", c.theirs, c.mine, e.climbs(ref("a")), e.climbs(ref("b")))
		}
		e.memory.Hand = handPick{at: heldPick{server: "a", hold: hold{At: t0, For: pinFor}}}
		if e.climbs(ref("a")) {
			t.Error("climbs off a server the owner picked by hand")
		}
		e.memory.Hand, e.memory.KeepOut = handPick{}, map[domain.LineageID]time.Time{"b": t0.Add(time.Minute)}
		if e.climbs(ref("a")) {
			t.Error("climbs to a server kept out")
		}
		e.memory.KeepOut, ev.lineBusy = nil, true
		if e.climbs(ref("a")) {
			t.Error("climbs on a full line")
		}
		ev.lineBusy = false
	}
}

// A preferred server ten times slower than another stays at the half-hour pace.
func TestAPickByHandIsNotClimbedOff(t *testing.T) {
	t.Parallel()
	l := outpaced(t, 350, 35)
	m := l.r.memory("eu")
	m.Hand = handPick{at: heldPick{server: "a", hold: hold{At: l.now(), For: pinFor}}}
	l.r.setMemory("eu", m)
	l.run(25 * time.Minute)
	if got := l.comparisons(); got > 1 {
		t.Fatalf("%d comparisons in 25 min off a server picked by hand", got)
	}
}

// Every owner there can be climbs at once, each on servers of its own. They share the comparison budget, and
// all of them arrive.
func TestSeveralOwnersClimbAtOnce(t *testing.T) {
	t.Parallel()
	const owners = domain.MaxSlots
	pings := map[string]int{}
	groups := map[domain.SlotID][]domain.LineageID{}
	for i := range owners {
		slot := domain.SlotID(fmt.Sprintf("o%d", i))
		if i == 0 {
			slot = "eu"
		}
		for j := range 3 {
			id := fmt.Sprintf("%s-%d", slot, j)
			pings[id] = 20 + j
			groups[slot] = append(groups[slot], domain.LineageID(id))
		}
	}
	l := newTimeline(t, pings)
	l.slots(groups)
	l.stride = time.Second
	for _, members := range groups {
		for j, id := range members {
			ms := 350
			if j == 2 {
				ms = 35
			}
			l.r.c.evidence.book.put(id, introduced(l.now(), ms), true)
			l.set(id, healthy(ms))
		}
	}
	took := l.runUntil(15*time.Minute, "every slot on its fast server", func() bool {
		for slot, members := range groups {
			if l.r.server(slot) != members[2] {
				return false
			}
		}
		return true
	})
	t.Logf("calculated: %d owners climbed in %s", owners, took)
}

// explored is the rival of each comparison of a ten-server group beyond the next two by score.
func explored(l *timeline) (out []domain.LineageID) {
	for _, q := range l.rounds {
		if q.Path == improvePath && len(q.Rivals) > compareRivals {
			out = append(out, q.Rivals[compareRivals].Lineage)
		}
	}
	return out
}

// Each comparison of a group of eight or more measures one server below the next two as well, the one
// measured longest ago, so they all come round in turn. One that fails is its ladder's.
func TestAComparisonExploresTheServersBelowTheNextTwoInTurn(t *testing.T) {
	t.Parallel()
	l := newTimeline(t, manyServers(10, func(i int) int { return 40 + i }))
	l.stride = time.Second
	l.failedOnce("s009")
	l.set("s009", killed())
	l.run(6*compareEvery + time.Minute)
	got := explored(l)
	if len(got) != 6 || !slices.Equal(slices.Sorted(slices.Values(got)), []domain.LineageID{"s003", "s004", "s005", "s006", "s007", "s008"}) {
		t.Fatalf("six comparisons explored %v, want s003 to s008 once each", got)
	}
	if l.moved() {
		t.Fatalf("moved %+v", l.moves)
	}
}

// A server far down the order becomes the fastest. Its record still says it is slow, so it ranks where it
// did, and it stays in the comparisons it wins until its third takes the group.
func TestAServerThatBecameFasterIsFoundAndTakesTheGroup(t *testing.T) {
	t.Parallel()
	l := newTimeline(t, manyServers(10, func(i int) int { return 70 + i }))
	l.stride = time.Second
	l.set("s008", healthy(30))
	l.runUntil(10*compareEvery, "a move", l.moved)
	if to, _ := l.moves[0].to.Server(); to.Lineage != "s008" || l.moves[0].reason != "improvementMove" {
		t.Fatalf("moved to %s for %s", to.Lineage, l.moves[0].reason)
	}
	got := explored(l)
	if n := len(got); n < compareWins || !slices.Equal(got[n-compareWins:], []domain.LineageID{"s008", "s008", "s008"}) {
		t.Fatalf("explored %v, want s008 three times running at the end", got)
	}
}

// A group under eight compares with its next two alone.
func TestASmallGroupExploresNothing(t *testing.T) {
	t.Parallel()
	l := newTimeline(t, manyServers(exploreFrom-1, func(i int) int { return 40 + i }))
	l.stride = time.Second
	l.run(3 * compareEvery)
	if got := explored(l); len(got) > 0 {
		t.Fatalf("explored %v", got)
	}
}

// A comparison's rival from outside the window is measured: the round waits for its route, and goes on
// without it if none comes.
func TestAComparisonWaitsForTheRouteOfTheRivalItExplores(t *testing.T) {
	b := newRoundBench(t)
	q := improveRound("c", "a", "b")
	q.Rivals = append(q.Rivals, ref("outside"))
	if b.s.adopt(b.ctx, b.plan(q)); len(b.s.admit(improvePath, b.now)) != 0 {
		t.Fatal("the round began with a rival whose route hasn't come")
	}
	p := b.plan(q)
	p.Topology.Probes = append(p.Topology.Probes, gateway.ProbeRoute{Server: ref("outside"), Epoch: "e1"})
	b.s.adopt(b.ctx, p)
	if jobs := b.s.admit(improvePath, b.now.Add(time.Second)); len(jobs) != 1 || !slices.Contains(jobs[0].servers, ref("outside")) {
		t.Fatalf("once it has its route: %+v", jobs)
	}

	late := newRoundBench(t)
	late.s.adopt(late.ctx, late.plan(q))
	if len(late.s.admit(improvePath, q.Due.Add(rivalRouteWait))) != 1 {
		t.Fatal("a route that never comes held the comparison")
	}
}

// First checks go at their own rate, and checks of servers already probed at the calm one, whatever the
// other is spending.
func TestFirstChecksAreFastAndLaterOnesCalm(t *testing.T) {
	started := func(budget probeBudget, first func(i int) bool) (firsts, laters int) {
		b := newRoundBench(t)
		p := b.plan()
		p.Budget, p.Checks, p.Discovery = budget, map[domain.ServerRef]time.Time{}, map[domain.ServerRef]bool{}
		p.Topology.Probes = nil
		for i := range 350 {
			server := ref(fmt.Sprintf("s%03d", i))
			p.Topology.Probes = append(p.Topology.Probes, gateway.ProbeRoute{Server: server, Epoch: "e1"})
			p.Checks[server] = t0.Add(-time.Minute)
			if first(i) {
				p.Discovery[server] = true
			}
		}
		b.s.wan.State = domain.WANUp
		b.s.adopt(b.ctx, p)
		b.s.attempts.tokens, b.s.discoveries.tokens = 0, 0
		for now := t0; now.Before(t0.Add(time.Minute)); now = now.Add(100 * time.Millisecond) {
			b.s.inFlight = 0
			for {
				server, ok := b.s.pickCheck(now)
				if !ok {
					break
				}
				b.s.inFlight++
				if p.Discovery[server] {
					firsts++
				} else {
					laters++
				}
			}
		}
		return firsts, laters
	}
	near := func(got, want int) bool { return got >= want-1 && got <= want }
	if firsts, laters := started(budget, func(i int) bool { return i%2 == 0 }); !near(firsts, budget.DiscoveryPerMinute) || !near(laters, budget.AttemptsPerMinute) {
		t.Errorf("in a minute %d first checks and %d later ones, want %d and %d", firsts, laters, budget.DiscoveryPerMinute, budget.AttemptsPerMinute)
	}
	if firsts, laters := started(budget, func(int) bool { return false }); firsts != 0 || !near(laters, budget.AttemptsPerMinute) {
		t.Errorf("with every server probed, %d first checks and %d later ones, want 0 and %d", firsts, laters, budget.AttemptsPerMinute)
	}
	unset := budget
	unset.DiscoveryPerMinute = 0
	if firsts, _ := started(unset, func(int) bool { return true }); !near(firsts, budget.AttemptsPerMinute) {
		t.Errorf("with no rate of their own, %d first checks, want %d", firsts, budget.AttemptsPerMinute)
	}
}

// First checks leave workers to the rest, and a UDP check finds one.
func TestFirstChecksLeaveWorkersFree(t *testing.T) {
	b := newRoundBench(t)
	p := b.plan()
	p.Checks, p.Discovery = map[domain.ServerRef]time.Time{}, map[domain.ServerRef]bool{}
	for _, r := range p.Topology.Probes {
		p.Checks[r.Server], p.Discovery[r.Server] = t0.Add(-time.Minute), true
	}
	b.s.wan.State = domain.WANUp
	b.s.adopt(b.ctx, p)
	b.s.inFlight = p.Budget.Parallel - discoverySpare
	if got, ok := b.s.pickCheck(b.now); ok {
		t.Fatalf("a first check took %v the workers left free", got)
	}
}

// The plan says which checks are a server's first: until a full probe has answered, and not after.
func TestThePlanSaysWhichChecksAreFirst(t *testing.T) {
	r := usedAndUnused(t)
	check := r.probe("a", domain.Succeeded, 30)
	check.Purpose = domain.Check
	r.frame(domain.WANUp, check, r.probe("b", domain.Succeeded, 30))
	p, _ := r.c.observation()
	if p.Discovery[r.ref("a")] || !p.Discovery[r.ref("b")] || !p.Discovery[r.ref("c")] {
		t.Fatalf("first checks %v, want b's, which has had a heartbeat alone, and c's", p.Discovery)
	}
}
