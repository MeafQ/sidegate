package daemon

import (
	"context"
	"net/http"
	"testing"
	"time"

	"sidegate/internal/domain"
)

// newPreferRigOn is slot "eu" opened on first before the others answered, then the others checked at
// their pings, so it serves a server that isn't the best.
func newPreferRigOn(t *testing.T, o preferOwner, first string, pings map[string]int) *preferRig {
	t.Helper()
	r := &preferRig{rig: newRig(t, t.TempDir()), o: o}
	for _, id := range []string{"a", "b", "c"} {
		r.seed(lineage(t, id, "good", "DE", "198.51.100."+id))
	}
	r.c.evidence.epoch = "e1"
	r.putSlot("eu", exitIntent(t, "EU", o.exit))
	r.frame(domain.WANUp, r.check(first, domain.Succeeded, pings[first]))
	r.clock = r.clock.Add(r.c.timings.SettleFor)
	r.frame(domain.WANUp)
	if got := r.server("eu"); string(got) != first {
		t.Fatalf("opened on %v, want %s", got, first)
	}
	r.reportApplied("eu")
	var others []domain.Signal
	for _, id := range []string{"a", "b", "c"} {
		if id != first {
			others = append(others, r.check(id, domain.Succeeded, pings[id]))
		}
	}
	r.frame(domain.WANUp, others...)
	r.clock = r.clock.Add(6 * time.Minute)
	r.frame(domain.WANUp)
	return r
}

// pressed leaves the owner holding id from now as a press on it does, stored as a press stores it.
func (r *preferRig) pressed(id domain.LineageID) preference {
	r.t.Helper()
	m := r.memory("eu")
	p := preference{Server: id, hold: hold{At: r.clock, For: pinFor}}
	m.Hand.at = heldPick{server: id, hold: p.hold}
	if err := r.c.store.commit(context.Background(), transaction{Owners: map[domain.Owner]policyMemory{r.o.owner: m}}); err != nil {
		r.t.Fatal(err)
	}
	r.setMemory("eu", m)
	return p
}

func (r *rig) preferred() *preference { return storedHold(r.memory("eu").Hand) }

// compareRound answers the comparison round that is open, or runs the next one, each participant
// answering at its ping.
func (r *rig) compareRound(pings map[domain.LineageID]int) {
	r.t.Helper()
	if c := r.memory("eu").Campaign; c == nil || c.Path != improvePath {
		if r.memory("eu").CompareAt.IsZero() {
			r.frame(domain.WANUp)
		}
		if at := r.memory("eu").CompareAt; at.After(r.clock) {
			r.clock = at
		}
		r.frame(domain.WANUp)
	}
	c := r.memory("eu").Campaign
	if c == nil || c.Path != improvePath {
		r.t.Fatalf("no comparison round began: %+v", c)
	}
	var answers []domain.Signal
	for _, ref := range append([]domain.ServerRef{c.Incumbent}, c.Rivals...) {
		ping := time.Duration(pings[ref.Lineage]) * time.Millisecond
		answers = append(answers, domain.Signal{Stamp: domain.Stamp{Epoch: r.c.evidence.epoch, At: r.clock}, Server: ref, Kind: domain.ActiveProbe,
			Verdict: domain.Succeeded, Purpose: domain.Confirmation, Target: c.Target, Campaign: c.ID, Round: c.Round, Ping: &ping, NewConn: &ping})
	}
	r.frame(domain.WANUp, answers...)
}

// failoverRound answers the failure round that is due: the incumbent fails, and each rival passes when
// passes says so.
func (r *rig) failoverRound(passes map[domain.LineageID]bool) {
	r.t.Helper()
	c := r.memory("eu").Campaign
	if c == nil || c.Path != failurePath {
		r.t.Fatalf("no failure round is due: %+v", c)
	}
	var answers []domain.Signal
	for _, ref := range append([]domain.ServerRef{c.Incumbent}, c.Rivals...) {
		s := domain.Signal{Stamp: domain.Stamp{Epoch: r.c.evidence.epoch, At: r.clock}, Server: ref, Kind: domain.ActiveProbe, Verdict: domain.Failed,
			Purpose: domain.Confirmation, Target: "t1", Campaign: c.ID, Round: c.Round}
		if passes[ref.Lineage] {
			ping := 10 * time.Millisecond
			s.Verdict, s.Ping, s.NewConn = domain.Succeeded, &ping, &ping
		}
		answers = append(answers, s)
	}
	r.frame(domain.WANUp, answers...)
	r.clock = r.clock.Add(r.c.timings.FailureSpacing)
}

func (r *rig) lastReason() string {
	r.t.Helper()
	events, err := r.app.Switches(context.Background())
	if err != nil || len(events) == 0 {
		r.t.Fatalf("no switch: %v", err)
	}
	return events[0].Reason
}

var slowB = map[string]int{"a": 10, "b": 40, "c": 50}

// b, held, answers at 100 while a answers at 70: 30% and 30 ms faster, which wins without the hold.
var aBeatsB = map[domain.LineageID]int{"a": 70, "b": 100, "c": 100}

// a answers at 20 while b, held, answers at 400: severely slower, which wins without the hold.
var aCrushesB = map[domain.LineageID]int{"a": 20, "b": 400, "c": 1000}

func TestARivalTwentyPercentFasterLosesToAFreshPreference(t *testing.T) {
	eachOwner(t, func(t *testing.T, o preferOwner) {
		r := newPreferRigOn(t, o, "b", slowB)
		r.pressed("b")
		for range compareWins + 1 {
			r.compareRound(aBeatsB)
		}
		if got := r.server("eu"); got != "b" {
			t.Fatalf("moved to %s off a fresh preference", got)
		}
		if r.memory("eu").Streaks["a"] != 0 {
			t.Errorf("a won rounds against a fresh preference: %v", r.memory("eu").Streaks)
		}
	})
}

func TestARivalStillLosesToAHoldNearItsEnd(t *testing.T) {
	eachOwner(t, func(t *testing.T, o preferOwner) {
		r := newPreferRigOn(t, o, "b", slowB)
		r.pressed("b")
		r.clock = r.clock.Add(20 * time.Hour)
		for range compareWins + 1 {
			r.compareRound(aBeatsB)
		}
		if got := r.server("eu"); got != "b" {
			t.Fatalf("moved to %s off a hold 20 hours old", got)
		}
	})
}

func TestTheSameRivalWinsOnceTheHoldEnds(t *testing.T) {
	eachOwner(t, func(t *testing.T, o preferOwner) {
		r := newPreferRigOn(t, o, "b", slowB)
		r.pressed("b")
		for range compareWins - 1 {
			r.compareRound(aBeatsB)
		}
		r.clock = r.clock.Add(pinFor)
		r.compareRound(aBeatsB)
		if got := r.server("eu"); got != "b" {
			t.Fatalf("moved to %s on the first round after the hold: rounds it held count toward no streak", got)
		}
		for range compareWins - 1 {
			r.compareRound(aBeatsB)
		}
		if got := r.server("eu"); got != "a" {
			t.Fatalf("serving %s, want a once the hold ended", got)
		}
		if got := r.lastReason(); got != "improvementMove" {
			t.Errorf("the move reads %s", got)
		}
		if p := r.preferred(); p != nil {
			t.Errorf("the move off b kept its preference %+v", p)
		}
	})
}

func TestASeverelySlowerHeldServerKeepsItsHold(t *testing.T) {
	eachOwner(t, func(t *testing.T, o preferOwner) {
		r := newPreferRigOn(t, o, "b", map[string]int{"a": 20, "b": 1000, "c": 1000})
		r.pressed("b")
		for range compareWins + climbWins {
			r.compareRound(aCrushesB)
		}
		if got := r.server("eu"); got != "b" {
			t.Fatalf("serving %s, want b: a rival however much faster doesn't move a held server", got)
		}
		if s := r.memory("eu").Streaks; len(s) != 0 {
			t.Errorf("rivals won rounds against a held server: %v", s)
		}
		wantPreferred(t, r.rig, "b")
	})
}

func TestAClearResumesComparisonWithEmptyStreaks(t *testing.T) {
	eachOwner(t, func(t *testing.T, o preferOwner) {
		r := newPreferRigOn(t, o, "b", slowB)
		p := r.pressed("b")
		for range compareWins {
			r.compareRound(aBeatsB)
		}
		before := len(r.switches())
		if a := r.clear("b", p.endsAt(), "clear"); a.status != http.StatusOK {
			t.Fatalf("Clear answered %d %s", a.status, a.body)
		}
		if got := r.server("eu"); got != "b" || len(r.switches()) != before {
			t.Fatalf("Clear moved eu to %s", got)
		}
		for range compareWins - 1 {
			r.compareRound(aBeatsB)
		}
		if got := r.server("eu"); got != "b" {
			t.Fatalf("moved to %s before a won %d rounds of its own after the Clear", got, compareWins)
		}
		r.compareRound(aBeatsB)
		if got := r.server("eu"); got != "a" || r.lastReason() != "improvementMove" {
			t.Errorf("serving %s after %s, want a by improvement once the Clear let it win", got, r.lastReason())
		}
	})
}

// A press on the server in use moves nothing, yet holds it as any press does, so the rounds a rival won
// before it count for nothing once the hold is cleared.
func TestAPressOnTheServerInUseStartsTheRivalsStreaksOver(t *testing.T) {
	eachOwner(t, func(t *testing.T, o preferOwner) {
		r := newPreferRigOn(t, o, "b", slowB)
		for range compareWins - 1 {
			r.compareRound(aBeatsB)
		}
		if got := r.memory("eu").Streaks["a"]; got != compareWins-1 || r.server("eu") != "b" {
			t.Fatalf("a won %d rounds serving %s before the press, want %d on b", got, r.server("eu"), compareWins-1)
		}
		r.passes("b", 100)
		if got := r.server("eu"); got != "b" {
			t.Fatalf("the press on b moved eu to %s", got)
		}
		if s := r.memory("eu").Streaks; len(s) != 0 {
			t.Fatalf("the press on b left streaks %v", s)
		}
		p := r.preferred()
		if p == nil || p.Server != "b" {
			t.Fatalf("the press holds %+v, want b", p)
		}
		if a := r.clear("b", p.endsAt(), "clear"); a.status != http.StatusOK {
			t.Fatalf("Clear answered %d %s", a.status, a.body)
		}
		r.compareRound(aBeatsB)
		if got := r.server("eu"); got != "b" {
			t.Fatalf("moved to %s on the first round after the Clear, on wins from before the press", got)
		}
		if got := r.memory("eu").Streaks["a"]; got != 1 {
			t.Fatalf("a's streak is %d after one round since the Clear, want 1", got)
		}
		for range compareWins - 2 {
			r.compareRound(aBeatsB)
		}
		if got := r.server("eu"); got != "b" {
			t.Fatalf("moved to %s before a won %d rounds of its own after the Clear", got, compareWins)
		}
		r.compareRound(aBeatsB)
		if got := r.server("eu"); got != "a" || r.lastReason() != "improvementMove" {
			t.Errorf("serving %s after %s, want a by improvement once it won a full streak", got, r.lastReason())
		}
	})
}

func TestARevisionOfThePreferredServerKeepsItsPreference(t *testing.T) {
	eachOwner(t, func(t *testing.T, o preferOwner) {
		r := newPreferRigOn(t, o, "b", slowB)
		was := r.pressed("b")
		rotated, _ := r.c.world.catalogue.Lookup("b")
		rotated.Ref.Digest[5] = 0xee
		r.storeLineages(transaction{Lineages: []domain.Lineage{rotated}})
		r.settle()
		if got, _ := r.c.state.slots["eu"].Selection.Server(); got != rotated.Ref {
			t.Fatalf("serving %+v, want b's new revision", got)
		}
		if got := r.lastReason(); got != "revisionChanged" {
			t.Fatalf("the move reads %s", got)
		}
		if p := r.preferred(); p == nil || *p != was {
			t.Errorf("a new revision of b left the preference %+v, want %+v", p, was)
		}
	})
}

func TestAFailoverOffThePreferredServerIsAServerFailedMove(t *testing.T) {
	eachOwner(t, func(t *testing.T, o preferOwner) {
		r := newPreferRigOn(t, o, "b", slowB)
		r.pressed("b")
		r.frame(domain.WANUp, r.probe("b", domain.Failed, 0))
		for range failureRounds {
			r.failoverRound(map[domain.LineageID]bool{"a": true, "c": true})
		}
		if got := r.server("eu"); got != "a" {
			t.Fatalf("serving %s after b failed, want a", got)
		}
		if got := r.lastReason(); got != "failureMove" {
			t.Errorf("the failover reads %s", got)
		}
		if p := r.preferred(); p != nil {
			t.Errorf("a failover off b kept its preference %+v", p)
		}
		for range recoverPasses {
			r.clock = r.clock.Add(recoverSpacing)
			r.frame(domain.WANUp, r.check("a", domain.Succeeded, 10), r.check("b", domain.Succeeded, 40), r.check("c", domain.Succeeded, 50))
		}
		if got := r.server("eu"); got != "a" {
			t.Errorf("serving %s once b recovered, want a: the hold doesn't come back", got)
		}
		if p := r.preferred(); p != nil {
			t.Errorf("b's recovery brought back its preference %+v", p)
		}
	})
}

func TestAClosureEndsThePreferenceThoughLastServedStays(t *testing.T) {
	eachOwner(t, func(t *testing.T, o preferOwner) {
		r := newPreferRigOn(t, o, "b", slowB)
		r.pressed("b")
		r.frame(domain.WANUp, r.probe("b", domain.Failed, 0))
		for range failureRounds {
			r.failoverRound(nil)
		}
		m := r.memory("eu")
		if reason, down := m.Selection.Down(); !down || reason != domain.ConfirmedDead {
			t.Fatalf("selection %+v, want closed", m.Selection)
		}
		if p := storedHold(m.Hand); p != nil {
			t.Errorf("a closure kept the preference %+v", p)
		}
		if m.LastServed.Lineage != "b" {
			t.Errorf("last served %s, want b", m.LastServed.Lineage)
		}
		r.reportApplied("eu")
		r.clock = r.clock.Add(r.c.timings.RecoverBackoffMax)
		for range recoverPasses {
			r.clock = r.clock.Add(recoverSpacing)
			r.frame(domain.WANUp, r.check("a", domain.Succeeded, 10), r.check("b", domain.Succeeded, 40), r.check("c", domain.Succeeded, 50))
		}
		if got := r.server("eu"); got != "a" {
			t.Errorf("reopened on %s, want a, the best with no hold", got)
		}
	})
}

// eu leaves for the other kind of owner on the same servers, which nothing follows yet.
func otherOwner(o preferOwner) domain.Exit {
	if _, ok := o.owner.Group(); ok {
		return domain.SourceExit("good")
	}
	return domain.GroupExit(sourceGroup("good"))
}

func TestTheLastSlotLeavingCarriesNoPreferenceToItsNewExit(t *testing.T) {
	eachOwner(t, func(t *testing.T, o preferOwner) {
		r := newPreferRigOn(t, o, "b", slowB)
		held := r.pressed("b")
		m := r.memory("eu")
		m.Hand.at = queuedPick{move: r.ref("b"), hold: held.hold}
		r.setMemory("eu", m)
		r.setExit("eu", otherOwner(o))
		r.settle()
		if got := r.server("eu"); got != "b" {
			t.Fatalf("serving %s after the Exit changed, want b", got)
		}
		if m := r.memory("eu"); pickState(m.Hand) != "none" {
			t.Errorf("the new Exit took the pick %+v", m.Hand)
		}
	})
}

func TestTheLastSlotLeavingCarriesNoLastWordToItsNewExit(t *testing.T) {
	eachOwner(t, func(t *testing.T, o preferOwner) {
		r := newPreferRig(t, o)
		there := &preferRig{rig: r.rig, o: preferOwners[0]}
		if there.o == o {
			there.o = preferOwners[1]
		}
		a := there.press("c", "there", func(ref domain.ServerRef) domain.Signal {
			sig := there.test(domain.Succeeded, 30)(ref)
			r.clock = r.clock.Add(time.Second)
			r.passes("b", 20)
			r.reportApplied("eu")
			r.setExit("eu", there.o.exit)
			r.settle()
			return sig
		})
		if a.status != http.StatusOK {
			t.Fatalf("a press on %s begun before a press on %s answered %d %s", there.o.name, o.name, a.status, a.body)
		}
		if got := r.server("eu"); got != "c" {
			t.Errorf("serving %s, want c", got)
		}
	})
}

func TestAPreferenceStaysWithTheSlotsThatRemain(t *testing.T) {
	eachOwner(t, func(t *testing.T, o preferOwner) {
		r := newPreferRigOn(t, o, "b", slowB)
		r.putSlot("home", exitIntent(t, "Home", o.exit))
		r.settle()
		was := r.pressed("b")
		r.setExit("home", otherOwner(o))
		r.settle()
		if p := r.preferred(); p == nil || *p != was {
			t.Errorf("eu's owner prefers %+v after home left, want %+v", p, was)
		}
		home, _ := ownerOf(r.c.state.slots["home"])
		if p := storedHold(r.c.state.owners[home].Hand); p != nil {
			t.Errorf("home took the preference %+v to its new Exit", p)
		}
	})
}

func TestAPreferenceEndsAtTwentyFourHoursWithoutARestart(t *testing.T) {
	eachOwner(t, func(t *testing.T, o preferOwner) {
		r := newPreferRigOn(t, o, "b", slowB)
		r.pressed("b")
		r.clock = r.clock.Add(pinFor - time.Second)
		r.frame(domain.WANUp)
		if r.preferred() == nil {
			t.Fatal("the preference ended before its day was over")
		}
		r.clock = r.clock.Add(time.Second)
		r.frame(domain.WANUp)
		if p := r.preferred(); p != nil {
			t.Fatalf("the preference outlived its day: %+v", p)
		}
		r.close()
		again := newRigAt(t, r.dir, r.clock)
		if p := storedHold(again.c.state.owners[o.owner].Hand); p != nil {
			t.Errorf("the end wasn't stored: a restart prefers %+v", p)
		}
	})
}

func TestARestartResumesThePreferenceWhereItWas(t *testing.T) {
	eachOwner(t, func(t *testing.T, o preferOwner) {
		r := newPreferRigOn(t, o, "b", slowB)
		was := r.pressed("b")
		r.close()
		again := newRigAt(t, r.dir, r.clock.Add(time.Hour))
		if p := storedHold(again.c.state.owners[o.owner].Hand); p == nil || p.Server != was.Server || !p.At.Equal(was.At) {
			t.Errorf("a restart prefers %+v, want %+v", p, was)
		}
	})
}

func TestAPreferenceThatExpiredWhileDownIsGone(t *testing.T) {
	eachOwner(t, func(t *testing.T, o preferOwner) {
		r := newPreferRigOn(t, o, "b", slowB)
		r.pressed("b")
		r.close()
		again := newRigAt(t, r.dir, r.clock.Add(pinFor+time.Hour))
		if p := storedHold(again.c.state.owners[o.owner].Hand); p != nil {
			t.Errorf("a preference whose day ran out while the daemon was down loaded: %+v", p)
		}
	})
}

func TestAPreferenceFromTheFutureIsClampedOnLoad(t *testing.T) {
	eachOwner(t, func(t *testing.T, o preferOwner) {
		r := newPreferRigOn(t, o, "b", slowB)
		r.pressed("b")
		r.close()
		back := r.clock.Add(-time.Hour)
		again := newRigAt(t, r.dir, back)
		if p := storedHold(again.c.state.owners[o.owner].Hand); p == nil || !p.At.Equal(back) {
			t.Errorf("a clock gone back an hour loads the preference %+v, want it begun now", p)
		}
	})
}

// A restart that clamped a hold from a clock gone back stores it so, held or still queued with its move,
// and a second restart once the clock is right again ends it no later than the first restart said.
func TestAClampedHoldStaysClampedAcrossASecondRestart(t *testing.T) {
	eachOwner(t, func(t *testing.T, o preferOwner) {
		for _, queued := range []bool{false, true} {
			r := newPreferRigOn(t, o, "b", slowB)
			if queued {
				m := r.memory("eu")
				m.Hand.at = queuedPick{move: r.ref("b"), hold: hold{At: r.clock, For: pinFor}}
				if err := r.c.store.commit(context.Background(), transaction{Owners: map[domain.Owner]policyMemory{o.owner: m}}); err != nil {
					t.Fatal(err)
				}
			} else {
				r.pressed("b")
			}
			r.close()
			back := r.clock.Add(-time.Hour)
			first := newRigAt(t, r.dir, back)
			first.close()
			again := newRigAt(t, r.dir, r.clock)
			h := again.c.state.owners[o.owner].Hand
			if p := storedHold(h); p == nil || p.Server != "b" || !p.At.Equal(back) {
				t.Errorf("queued %v: the second restart prefers %+v, want b begun at the first restart's %v", queued, p, back)
			}
			if want := map[bool]string{false: "held", true: "queued"}[queued]; pickState(h) != want {
				t.Errorf("queued %v: the second restart finds the pick %s, want %s", queued, pickState(h), want)
			}
			again.close()
		}
	})
}

// A restart that found a hold's day over stores it gone, keeping a queued move, so no later restart on a
// clock gone back finds it again.
func TestAnEndedHoldStaysEndedAcrossASecondRestart(t *testing.T) {
	eachOwner(t, func(t *testing.T, o preferOwner) {
		r := newPreferRigOn(t, o, "b", slowB)
		m := r.memory("eu")
		m.Hand.at = queuedPick{move: r.ref("b"), hold: hold{At: r.clock, For: pinFor}}
		if err := r.c.store.commit(context.Background(), transaction{Owners: map[domain.Owner]policyMemory{o.owner: m}}); err != nil {
			t.Fatal(err)
		}
		r.close()
		first := newRigAt(t, r.dir, r.clock.Add(pinFor+time.Hour))
		first.close()
		again := newRigAt(t, r.dir, r.clock.Add(time.Hour))
		h := again.c.state.owners[o.owner].Hand
		if p := storedHold(h); p != nil {
			t.Errorf("the second restart, its clock gone back, found the ended hold %+v", p)
		}
		if move, ok := h.queued(); !ok || move != r.ref("b") {
			t.Errorf("the second restart lost the queued move: %+v", h)
		}
		again.close()
	})
}

func TestAReportPastAPreferencesEndRanksItWithoutItsTie(t *testing.T) {
	eachOwner(t, func(t *testing.T, o preferOwner) {
		r := newPreferRigOn(t, o, "b", map[string]int{"a": 10, "b": 10, "c": 50})
		r.prefers("b")
		wantOrder(t, r.order(), "b", "a", "c")
		r.clock = r.clock.Add(pinFor + time.Second)
		if a, b := r.priceOf("a"), r.priceOf("b"); a != b {
			t.Fatalf("a is priced %v and b %v, want a tie", a, b)
		}
		report := r.c.last
		report.Slots, report.Core.Running = nil, "another core"
		if err := r.c.applyReport(context.Background(), report); err != nil {
			t.Fatal(err)
		}
		order, first := r.published()
		wantOrder(t, order, "a", "b", "c")
		switch {
		case first == nil:
			t.Error("no first choice, want a")
		case *first != "a":
			t.Errorf("first choice %s, want a", *first)
		}
	})
}

// A row stores its hold's length beside its start, and loads as that hold while it lasts. A row stored
// before a hold had a length, a fading boost's with its size too, has none and returns the owner to auto.
func TestAStoredHoldLoadsForItsLengthAndALengthlessOneAsNone(t *testing.T) {
	eachOwner(t, func(t *testing.T, o preferOwner) {
		for _, c := range []struct {
			name   string
			began  time.Duration
			fields string
			holds  time.Duration // Zero is no hold.
		}{
			{"within its length", -time.Hour, `,"for":14400000000000`, 4 * time.Hour},
			{"past its length", -time.Hour - time.Minute, `,"for":3600000000000`, 0},
			{"with no length", -time.Hour, ``, 0},
			{"from the fading boost", -time.Hour, `,"size":12.5`, 0},
		} {
			t.Run(c.name, func(t *testing.T) {
				r := newPreferRigOn(t, o, "b", slowB)
				began := r.clock.Add(c.began)
				b := refToWire(r.ref("b"))
				row := `{"selection":{"server":{"l":"b","d":"` + b.Digest + `"}},"lastServed":{"l":"b","d":"` + b.Digest + `"},"leaveBy":"0001-01-01T00:00:00Z",` +
					`"preferred":{"server":"b","at":"` + began.Format(time.RFC3339Nano) + `"` + c.fields + `}}`
				if _, err := r.c.store.writer.ExecContext(context.Background(), `UPDATE owners SET memory = ? WHERE id = ?`, row, o.owner.String()); err != nil {
					t.Fatal(err)
				}
				r.close()
				again := newRigAt(t, r.dir, r.clock)
				p := storedHold(again.c.state.owners[o.owner].Hand)
				switch {
				case c.holds == 0 && p != nil:
					t.Errorf("the row loads as %+v, want no hold", p)
				case c.holds != 0 && (p == nil || p.Server != "b" || !p.At.Equal(began) || !p.endsAt().Equal(began.Add(c.holds))):
					t.Errorf("the row loads as %+v, want b held for %s from %s", p, c.holds, began)
				}
			})
		}
	})
}
