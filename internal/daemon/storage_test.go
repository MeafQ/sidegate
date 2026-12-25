package daemon

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"sidegate/internal/catalogue"
	"sidegate/internal/domain"
	"sidegate/internal/fetch"
	gateway "sidegate/internal/runtime"
	"sidegate/internal/unifi"
)

// refuseWrites has state.db refuse every write, as a disk remounted read-only does, until allowed.
func (r *rig) refuseWrites(on bool) {
	r.t.Helper()
	r.broken = true
	mustExec(r.t, r.c.store.writer, fmt.Sprintf("PRAGMA query_only=%d", boolInt(on)))
}

// refuseMoves has state.db find no room for a move, as a full disk that still takes smaller writes does,
// until allowed.
func (r *rig) refuseMoves(on bool) {
	r.t.Helper()
	r.broken = true
	pages := 1 << 20
	if on {
		mustExec(r.t, r.c.store.writer, `CREATE TRIGGER no_room BEFORE INSERT ON switch_events BEGIN INSERT INTO secrets VALUES('room', zeroblob(1048576)); END`)
		if err := r.c.store.writer.QueryRow("PRAGMA page_count").Scan(&pages); err != nil {
			r.t.Fatal(err)
		}
	}
	mustExec(r.t, r.c.store.writer, fmt.Sprintf("PRAGMA max_page_count=%d", pages))
	if !on {
		mustExec(r.t, r.c.store.writer, "DROP TRIGGER no_room")
	}
}

// wantStored fails unless memory holds what a start on state.db would.
func (r *rig) wantStored() {
	r.t.Helper()
	stored, world, err := r.c.store.recover(context.Background(), r.clock, r.c.timings)
	if err != nil {
		r.t.Fatal(err)
	}
	if stored.revision != r.c.state.revision || stored.catalogueRevision != r.c.state.catalogueRevision {
		r.t.Errorf("revisions %d/%d in memory, %d/%d stored", r.c.state.revision, r.c.state.catalogueRevision, stored.revision, stored.catalogueRevision)
	}
	if a, b := len(world.catalogue.All()), len(r.c.world.catalogue.All()); a != b {
		r.t.Errorf("%d servers in memory, %d stored", b, a)
	}
	if len(stored.slots) != len(r.c.state.slots) || len(stored.owners) != len(r.c.state.owners) || !maps.Equal(stored.retired, r.c.state.retired) {
		r.t.Errorf("%d slots, %d owners and %v retired in memory, %d, %d and %v stored", len(r.c.state.slots), len(r.c.state.owners), r.c.state.retired, len(stored.slots), len(stored.owners), stored.retired)
	}
	for id, row := range r.c.state.slots {
		was := stored.slots[id]
		if row.routeState != was.routeState || !maps.Equal(row.Rules, was.Rules) || row.Slot.Version != was.Slot.Version || row.Slot.Allocation.NetworkID != was.Slot.Allocation.NetworkID {
			r.t.Errorf("slot %s is %+v in memory, %+v stored", id, row, was)
		}
	}
	for o, m := range r.c.state.owners {
		if !sameDurable(m, stored.owners[o]) {
			r.t.Errorf("owner %s is %+v in memory, %+v stored", o, m, stored.owners[o])
		}
	}
	if !maps.EqualFunc(stored.pending, r.c.state.pending, func(a, b domain.Switch) bool { return a.ID == b.ID && (a.AppliedAt == nil) == (b.AppliedAt == nil) }) {
		r.t.Errorf("pending %v in memory, %v stored", r.c.state.pending, stored.pending)
	}
}

func (r *rig) wantFault(kind StorageFault) {
	r.t.Helper()
	switch shown := r.app.Snapshot().StorageFault; {
	case kind == "" && (shown != nil || r.c.fault != nil):
		r.t.Fatalf("the view shows storage fault %+v", shown)
	case kind != "" && (shown == nil || shown.Kind != kind || shown.Since.IsZero()):
		r.t.Fatalf("the view shows storage fault %+v, want %s", shown, kind)
	}
}

// A disk that takes no write costs the daemon its changes, never a failover: a route leaves each server that
// dies as it always does, and state.db has the moves whole once it takes writes again.
func TestAServerThatDiesDuringAStorageFaultIsReplaced(t *testing.T) {
	for kind, refuse := range map[StorageFault]func(*rig, bool){storageReadOnly: (*rig).refuseWrites, storageFull: (*rig).refuseMoves} {
		t.Run(string(kind), func(t *testing.T) {
			ctx := context.Background()
			r := newRig(t, t.TempDir())
			electA(t, r)
			r.seed(lineage(t, "c", "good", "DE", "198.51.100.30"))
			r.settle()
			first := r.write(http.MethodPut, "api/slots/eu", "before", at(r.c.state.slots["eu"].Slot.Version), `{"kind":"rename","name":"Home"}`)
			if first.status != http.StatusOK {
				t.Fatalf("the edit before the fault answered %d %s", first.status, first.body)
			}
			refuse(r, true)
			moved := func(from, to string) {
				t.Helper()
				r.failAlone(from)
				r.wantFault(kind)
				if got := r.server("eu"); got != domain.LineageID(to) {
					t.Fatalf("%s died and the slot is on %v, want %s", from, got, to)
				}
				r.wantPending(defaultOf("eu"))
				select {
				case plan := <-r.c.goals:
					target := plan.Slots()[0]
					prior, until, held := target.Passage.Allows(target.Selection)
					if target.Selection != domain.Serving(r.ref(to)) || !held || prior != r.ref(from) || !until.Equal(r.clock.Add(r.c.timings.Handover)) {
						t.Errorf("the runtime was sent %+v, held on %v until %v", target.Selection, prior, until)
					}
				default:
					t.Error("the runtime was sent no plan")
				}
			}

			// The failover's own commit is the first the disk refuses. Its readback counts all the same, so the
			// next move gets a handover of its own.
			moved("a", "b")
			landed := r.clock
			r.reportApplied("eu")
			r.wantPending()
			if m := r.memory("eu"); !m.KeepOut["a"].Equal(landed.Add(keepOutFor)) || r.slotViewOf("eu").Pending {
				t.Errorf("once b serves, a is kept out until %v and the slot shows pending=%t", m.KeepOut["a"], r.slotViewOf("eu").Pending)
			}
			r.clock = r.clock.Add(time.Minute)
			moved("b", "c")

			// Whatever else the daemon would write waits, and stops nothing.
			if err := r.c.applyRefresh(ctx, catalogue.Refresh{Basis: catalogue.Basis{Source: "good", Revision: 1}}); err != nil {
				t.Error(err)
			}
			r.c.lastTrim, r.c.recordsAt, r.c.store.owes = time.Time{}, r.clock.Add(-2*recordFlushEvery), vacuumOwed
			r.settle()
			r.c.store.owes = nothingOwed

			// A change is refused by the storage's name, and so is one refused for what it asks, whose answer
			// can't be stored for its resend. A replay needs no write, and is answered.
			version := at(r.c.state.slots["eu"].Slot.Version)
			wantReason(t, "a change", answerOfPage(r.write(http.MethodPut, "api/slots/eu", "during", version, `{"kind":"rename","name":"Away"}`)), http.StatusServiceUnavailable, RefusedStorage)
			if again := r.write(http.MethodPut, "api/slots/eu", "before", at(r.c.state.slots["eu"].Slot.Version-1), `{"kind":"rename","name":"Home"}`); again.status != http.StatusOK || again.body != first.body {
				t.Errorf("a replay answered %d %s, want %s", again.status, again.body, first.body)
			}
			wantReason(t, "a malformed change", answerOfPage(r.write(http.MethodPut, "api/slots/eu", "bad", version, `{"kind":"nonsense"}`)), http.StatusServiceUnavailable, RefusedStorage)
			if got := len(r.switches()); got != 1 {
				t.Errorf("state.db has %d switches during the fault, want the election alone", got)
			}

			// Still refused at the next try, and over at the one after the disk is back.
			r.clock = r.clock.Add(storageRetryEvery)
			r.settle()
			r.wantFault(kind)
			refuse(r, false)
			r.settle()
			r.wantFault(kind)
			page := r.app.feed.join()
			r.clock = r.clock.Add(storageRetryEvery)
			r.settle()
			r.wantFault("")
			r.wantStored()
			r.wantPending(defaultOf("eu"))
			if events := r.switches(); len(events) != 3 || events[0].Reason != "failureMove" || events[0].AppliedAt != nil ||
				events[1].Reason != "failureMove" || events[1].AppliedAt == nil || !events[1].AppliedAt.Equal(landed) {
				t.Errorf("the fault's switches are stored as %+v", events)
			}
			told := false
			for len(page) > 0 {
				told = (<-page).Kind == "switch" || told
			}
			if !told {
				t.Error("the page wasn't told of switches it can read only now")
			}
			if a := r.write(http.MethodPut, "api/slots/eu", "during", version, `{"kind":"rename","name":"Away"}`); a.status != http.StatusOK {
				t.Errorf("a resend once the disk is back answered %d %s", a.status, a.body)
			}

			r = r.reopened()
			if got := r.server("eu"); got != "c" {
				t.Errorf("a start after the fault is on %v, want c", got)
			}
			for _, id := range []domain.LineageID{"a", "b"} {
				if got := len(r.record(id).Outages); got != 1 {
					t.Errorf("%s has %d outages after a restart, want the one its move confirmed", id, got)
				}
			}
			r.reportApplied("eu")
			r.wantPending()
			r.wantStored()
		})
	}
}

// Whatever a bad hour brings, a daemon whose disk keeps failing moves as one whose disk never does, and has the
// same in state.db once each fault ends.
func TestAStorageFaultChangesNoMove(t *testing.T) {
	t.Parallel()
	type hour struct {
		moves    []move
		switches []SwitchEvent
		landings []landing
		outages  map[domain.LineageID][]episode
	}
	play := func(broken bool) hour {
		l := newTimeline(t, fourServers)
		l.warm()
		for _, breakIt := range []func(int) behaviour{func(int) behaviour { return killed() }, slowed, func(int) behaviour { return silent(0) }} {
			l.r.refuseWrites(broken)
			before, current := len(l.moves), l.heartbeatJustBeat()
			ping := fourServers[string(current.Lineage)]
			l.set(current.Lineage, breakIt(ping))
			l.runUntil(failover, "move", func() bool { return len(l.moves) > before })
			l.run(10 * time.Minute)
			l.set(current.Lineage, healthy(ping))
			l.run(10 * time.Minute)
			if (l.r.c.fault != nil) != broken {
				t.Fatalf("broken=%t, and the fault is %+v", broken, l.r.c.fault)
			}
			l.r.refuseWrites(false)
			l.run(storageRetryEvery + evaluateEvery)
			l.r.wantFault("")
			l.r.wantStored()
		}
		landings, err := landingsSince(context.Background(), l.r.c.store.writer, t0)
		if err != nil {
			t.Fatal(err)
		}
		out := hour{l.moves, l.r.switches(), landings, map[domain.LineageID][]episode{}}
		for i := range out.switches {
			out.switches[i].ID = "" // Random to each process.
		}
		for _, landed := range out.landings {
			landed.Move.ID = ""
		}
		l.restart()
		for id, r := range l.r.c.state.records {
			out.outages[id] = r.Outages
		}
		return out
	}
	want := play(false)
	if len(want.moves) < 3 || len(want.landings) < 4 {
		t.Fatalf("a bad hour made %d moves and %d landings, so this test proves little", len(want.moves), len(want.landings))
	}
	if got := play(true); !reflect.DeepEqual(got, want) {
		t.Errorf("with faults:\n%+v\nwant\n%+v", got, want)
	}
}

// A rule can owe a move made since its last landing, and state.db has to name that one.
func TestARulesMovesDuringAStorageFaultAreStoredAsTheyStand(t *testing.T) {
	r := newTV(t)
	r.refuseWrites(true)
	r.failAlone("u1")
	r.wantOn("tv", map[domain.MatchSourceID]string{"": "direct", "streaming": "u2", "community": "e1"})
	r.runtimeReport("tv")
	r.wantPending()
	r.clock = r.clock.Add(time.Minute)
	r.failAlone("u2")
	r.wantPending(streaming)
	on := r.on("tv", "streaming")
	if on == "u2" {
		t.Fatal("the rule didn't leave u2, so this test proves nothing")
	}
	r.refuseWrites(false)
	r.clock = r.clock.Add(storageRetryEvery)
	r.settle()
	r.wantFault("")
	r.wantStored()
	r = r.reopened()
	r.wantPending(streaming)
	r.wantOn("tv", map[domain.MatchSourceID]string{"": "direct", "streaming": on, "community": "e1"})
}

// A route that flaps for as long as the disk stays bad costs neither the memory nor the write that ends the
// fault more than its cap, and what goes leaves state.db whole: where each route is, the move each still
// owes, and no server credited with time it didn't serve.
func TestAProlongedFaultHoldsABoundedHistory(t *testing.T) {
	t.Parallel()
	r := newTV(t)
	r.seed(lineage(t, "e2", "eu", "DE", "198.51.100.21"))
	r.frame(domain.WANUp, r.probe("u1", domain.Succeeded, 10), r.probe("u2", domain.Succeeded, 20), r.probe("e1", domain.Succeeded, 30), r.probe("e2", domain.Succeeded, 40))
	r.refuseWrites(true)
	began := r.clock
	r.failAlone("e1") // The one move of a route the flapping buries.
	r.wantPending(community)
	buried := r.c.state.pending[community].ID
	r.runtimeReport("tv")
	r.wantFault(storageReadOnly)

	const moves = maxHeldHistory + 200
	for i := range moves {
		from, to := "u1", "u2"
		if i%2 == 1 {
			from, to = to, from
		}
		r.clock = r.clock.Add(keepOutFor)
		for range recoverPasses + 1 { // The one that failed recovers.
			r.clock = r.clock.Add(recoverSpacing)
			r.frame(domain.WANUp, r.probe(to, domain.Succeeded, 20), r.probe(from, domain.Succeeded, 20), r.probe("e2", domain.Succeeded, 20))
		}
		r.failAlone(from)
		r.wantOn("tv", map[domain.MatchSourceID]string{"streaming": to, "community": "e2"})
		r.wantPending(streaming)
		if s, l := len(r.c.held.Switches), len(r.c.held.Landings); s > maxHeldHistory+4 || l > maxHeldHistory+4 {
			t.Fatalf("after %d moves the fault holds %d and %d landings", i+1, s, l)
		}
		if i < moves-1 {
			r.runtimeReport("tv")
		}
	}
	last := r.c.state.pending[streaming].ID
	if tx := r.c.owed(); len(tx.Switches) < maxHeldHistory || len(tx.Landings) < maxHeldHistory {
		t.Fatalf("the fault holds %d moves and %d landings, too few to prove a cap", len(tx.Switches), len(tx.Landings))
	}

	r.refuseWrites(false)
	r.clock = r.clock.Add(storageRetryEvery)
	r.settle()
	r.wantFault("")
	r.wantStored()
	if n := len(r.c.held.Switches) + len(r.c.held.Landings); n != 0 {
		t.Errorf("the fault ended and still holds %d", n)
	}
	landings, err := landingsSince(context.Background(), r.c.store.writer, began)
	if err != nil {
		t.Fatal(err)
	}
	var kept, ends int
	for _, l := range landings {
		switch {
		case l.At.Before(began):
		case l.Move == nil:
			ends++
			if gap := l.At.Sub(began); l.route() != streaming || gap > 2*keepOutFor {
				t.Errorf("%v ends %s after the fault began, want streaming with its first move", l.route(), gap)
			}
		case l.route() == community && l.Move.ID != buried:
			t.Errorf("community landed %s, want %s", l.Move.ID, buried)
		default:
			kept++
		}
	}
	if ends != 1 || kept < maxHeldHistory || kept > maxHeldHistory+4 {
		t.Errorf("state.db has %d landings and %d ends of the fault's", kept, ends)
	}
	r = r.reopened()
	r.wantStored()
	r.wantPending(streaming)
	if got := r.c.state.pending[streaming].ID; got != last {
		t.Errorf("a restart owes %s, want the newest move, %s", got, last)
	}
}

// A restart before the disk is back knows nothing of the fault's moves, and makes them again.
func TestARestartDuringAStorageFaultIsBackOnTheLastCommit(t *testing.T) {
	r := newRig(t, t.TempDir())
	electA(t, r)
	r.settle()
	r.refuseWrites(true)
	r.failAlone("a")
	r.reportApplied("eu")
	if got := r.server("eu"); got != "b" {
		t.Fatalf("the slot is on %v, want b", got)
	}
	r = r.reopened()
	r.wantFault("")
	r.wantPending()
	r.wantStored()
	if got := r.server("eu"); got != "a" || len(r.switches()) != 1 || len(r.record("a").Outages) != 0 {
		t.Fatalf("a start during the fault is on %v with switches %+v", got, r.switches())
	}
	r.c.evidence.epoch = "e1"
	r.failAlone("a")
	if got := r.server("eu"); got != "b" {
		t.Errorf("a restarted daemon left the slot on %v", got)
	}
	r.wantStored()
}

// A slot whose removal the runtime ends during a fault is gone from state.db after it, with its keys.
func TestASlotRemovedDuringAStorageFaultIsGoneAfterIt(t *testing.T) {
	r := newRig(t, t.TempDir())
	electA(t, r)
	if _, err := r.c.accept(context.Background(), r.c.now(), DeleteSlot{ID: "eu"}); err != nil {
		t.Fatal(err)
	}
	r.settle()
	r.refuseWrites(true)
	removed := r.clock
	if err := r.c.applyReport(context.Background(), gateway.Report{Deleted: []domain.SlotID{"eu"}}); err != nil {
		t.Fatal(err)
	}
	r.wantFault(storageReadOnly)
	if _, held := r.c.state.slots["eu"]; held {
		t.Error("the slot outlived its removal")
	}
	r.refuseWrites(false)
	r.clock = r.clock.Add(storageRetryEvery)
	r.settle()
	r.wantFault("")
	r.wantStored()
	for _, table := range []string{"slots", "pending", "owners", "secrets"} {
		if n := countRows(t, r, `SELECT count(*) FROM `+table); n != 0 {
			t.Errorf("%s holds %d rows of a slot that is gone", table, n)
		}
	}
	if r.c.store.owes != nothingOwed {
		t.Errorf("the file still owes %s for the keys", r.c.store.owes)
	}
	r.clock = r.clock.Add(time.Hour)
	if got, want := servedSeconds(t, r, "a"), removed.Sub(t0).Seconds(); got != want {
		t.Errorf("a served %g s, want the %g until the removal", got, want)
	}
}

// The daemon's own loop, with the page reading and writing and the runtime reading back beside it.
func TestTheRunningDaemonFailsOverDuringAStorageFault(t *testing.T) {
	r := newRig(t, t.TempDir())
	electA(t, r)
	r.settle()
	if a := r.write(http.MethodPut, "api/slots/eu", "before", at(r.c.state.slots["eu"].Slot.Version), `{"kind":"rename","name":"Home"}`); a.status != http.StatusOK {
		t.Fatalf("the edit before the fault answered %d %s", a.status, a.body)
	}
	version, failed, passed := r.c.state.slots["eu"].Slot.Version, r.probe("a", domain.Failed, 0), r.probe("b", domain.Succeeded, 20)
	r.wan.Observe(domain.WANUp, r.clock, r.clock)
	r.refuseWrites(true)
	var late atomic.Int64
	start := r.clock
	r.c.now = func() time.Time { return start.Add(time.Duration(late.Load())) }

	ctx, cancel := context.WithCancel(context.Background())
	frames, reports, ended := make(chan signalFrame), make(chan gateway.Report, 1), make(chan error, 1)
	var actors sync.WaitGroup
	defer actors.Wait()
	defer cancel()
	actors.Go(func() { ended <- r.c.run(ctx, r.app.commands, nil, nil, frames, reports) })
	actors.Go(func() {
		for ctx.Err() == nil {
			r.app.Snapshot()
			if _, err := r.app.Switches(ctx); err != nil && ctx.Err() == nil {
				t.Error(err)
			}
		}
	})
	hear := func(signals ...domain.Signal) {
		t.Helper()
		select {
		case frames <- signalFrame{Signals: signals, WAN: r.wan}: // Every frame is a turn.
		case err := <-ended:
			t.Fatalf("the daemon ended: %v", err)
		}
	}
	// until plays the signal loop and the runtime until the view is as asked.
	until := func(what string, ok func(View) bool) {
		t.Helper()
		for limit := time.Now().Add(30 * time.Second); !ok(r.app.Snapshot()); {
			if time.Now().After(limit) {
				t.Fatalf("no %s: %+v", what, r.app.Snapshot().Slots)
			}
			select {
			case p := <-r.c.plans:
				for _, q := range p.Rounds {
					a, b := failed, passed
					a.Campaign, a.Round, b.Campaign, b.Round = q.Campaign, q.Round, q.Campaign, q.Round
					hear(a, b)
				}
			case plan := <-r.c.goals:
				reports <- gateway.Report{Generation: plan.Generation(), Topology: gateway.Topology{Epoch: "e1"}, Slots: []gateway.SlotReport{appliedReport(plan.Slots()[0])}}
			default:
				hear()
			}
		}
	}
	served := func(v View) bool { s := v.Slots[0]; return s.Server != nil && *s.Server == "b" && !s.Pending }

	hear(failed)
	until("failover", func(v View) bool { return served(v) && v.StorageFault != nil })
	rec, done := r.requestWith(http.MethodPut, "api/slots/eu", "during", at(version), `{"kind":"rename","name":"Away"}`)
	<-done
	wantReason(t, "a change", answerOfPage(rec.answer()), http.StatusServiceUnavailable, RefusedStorage)
	r.refuseWrites(false)
	late.Store(int64(storageRetryEvery))
	until("end of the fault", func(v View) bool { return v.StorageFault == nil })
	cancel()
	actors.Wait()
	r.clock = r.c.now()
	r.wantStored()
	if r = r.reopened(); r.server("eu") != "b" {
		t.Errorf("a start after the fault is on %v, want b", r.server("eu"))
	}
}

// A refusal is one only once a resend is sure to get it. A delete refused for its routes on a disk that can't
// store the refusal is the storage's to answer, and its key decides afresh once the disk is back.
func TestARefusalTheDiskCannotStoreIsNotGiven(t *testing.T) {
	s := &recordingSyncer{routes: map[domain.SlotID][]unifi.Route{}}
	p := newPassRig(t, s)
	p.putSlot("eu", poolIntent(t, "EU"))
	p.settle()
	route := func(routes ...unifi.Route) {
		s.mu.Lock()
		defer s.mu.Unlock()
		s.routes["eu"] = routes
	}
	del := func(key string) answer {
		return answerOfPage(p.page(http.MethodDelete, "api/slots/eu", key, at(p.c.state.slots["eu"].Slot.Version), ""))
	}
	route(unifi.Route{ID: "r", Name: "To EU", Kind: unifi.TrafficRoute, Enabled: true})
	wantReason(t, "a routed delete", del("stored"), http.StatusConflict, RefusedRouted)

	p.refuseWrites(true)
	wantReason(t, "a routed delete on a disk that takes no write", del("lost"), http.StatusServiceUnavailable, RefusedStorage)
	wantReason(t, "a routed delete already refused", del("stored"), http.StatusConflict, RefusedRouted)
	p.refuseWrites(false)
	p.clock = p.clock.Add(storageRetryEvery)
	p.settle()
	p.wantFault("")
	route()
	if a := del("lost"); a.status != http.StatusOK || !p.c.state.slots["eu"].Deleting {
		t.Errorf("a resend with no route left answered %d %s", a.status, a.body)
	}
}

// While the disk takes no write, a write that would act outside the daemon first acts on nothing, and a Test,
// which changes nothing, still answers.
func TestAStorageFaultStopsAWriteBeforeWhatItDoesOutside(t *testing.T) {
	fault := func(r *rig) {
		t.Helper()
		r.refuseWrites(true)
		wantReason(t, "the first write", answerOfPage(r.write(http.MethodPut, "api/groups/first", "first", creates, `{"name":"First","members":null,"ticked":[]}`)), http.StatusServiceUnavailable, RefusedStorage)
		r.settle()
		r.wantFault(storageReadOnly)
	}
	p := &provider{answers: []func(catalogue.Request) catalogue.Refresh{readFails(t, fetch.FailNetwork, time.Now())}}
	r := replacementRig(t, p)
	fault(r)
	wantReason(t, "a replacement", answerOfPage(r.putAcme("url", remoteInput(t, "Acme", newURL, "", ""))), http.StatusServiceUnavailable, RefusedStorage)
	if p.reads() != 0 {
		t.Errorf("a replacement no write can keep was read %d times", p.reads())
	}

	r, fake := gatewayRig(t)
	fault(r)
	wantReason(t, "Gateway services", answerOfPage(r.write(http.MethodPut, "api/slots/gateway", "on", creates, onBody)), http.StatusServiceUnavailable, RefusedStorage)
	if onDisk(r.app.dropIn) || len(fake.calls) != 0 {
		t.Errorf("Gateway services no write can keep asked systemd for %v", fake.calls)
	}

	go func() {
		m := <-r.app.manual
		m.Reply <- domain.Signal{Server: m.Server, Verdict: domain.Succeeded}
	}()
	if a := r.write(http.MethodPost, "api/servers/a/probe", "test", nil, ""); a.status != http.StatusOK {
		t.Errorf("a Test answered %d %s", a.status, a.body)
	}
}

func answerOfPage(a pageAnswer) answer { return answer{status: a.status, body: a.body} }

// A command whose own commit landed is answered, and the move it asks for goes ahead, though the disk refused
// that one.
func TestACommandsMoveOutlivesAFaultOfItsOwn(t *testing.T) {
	r := newRig(t, t.TempDir())
	electA(t, r)
	r.settle()
	mustExec(t, r.c.store.writer, `CREATE TRIGGER fail_move BEFORE INSERT ON switch_events BEGIN SELECT RAISE(ABORT,'the move fails'); END`)
	a := r.write(http.MethodPut, "api/slots/eu", "edit", at(r.c.state.slots["eu"].Slot.Version), `{"kind":"setExit","exit":{"kind":"direct"},"duration":"always"}`)
	if a.status != http.StatusOK || a.revision != fmt.Sprint(r.c.state.revision) {
		t.Fatalf("the edit answered %d at %s: %s", a.status, a.revision, a.body)
	}
	if a.view.Revision != r.c.state.revision || a.view.Slots[0].Exit.Kind != "direct" {
		t.Errorf("the view at the answer: revision %d, %+v", a.view.Revision, a.view.Slots[0].Exit)
	}
	r.wantFault(storageFailing)
	if got := r.targetOf("eu").Selection; !got.IsDirect() {
		t.Errorf("the runtime is asked for %v, want the exit the command chose", got)
	}
	mustExec(t, r.c.store.writer, `DROP TRIGGER fail_move`)
	r.clock = r.clock.Add(storageRetryEvery)
	r.settle()
	r.wantStored()
	r.wantPending(defaultOf("eu"))
}

func TestAFullDiskIsNamed(t *testing.T) {
	r := newRig(t, t.TempDir())
	electA(t, r)
	r.settle()
	var pages int
	if err := r.c.store.writer.QueryRow("PRAGMA page_count").Scan(&pages); err != nil {
		t.Fatal(err)
	}
	mustExec(t, r.c.store.writer, fmt.Sprintf("PRAGMA max_page_count=%d", pages))
	big := transaction{Secrets: map[domain.SecretRef]domain.Secret{"big": domain.NewSecret(string(make([]byte, 1<<20)))}}
	if landed, err := r.c.land(context.Background(), big); landed || err != nil {
		t.Fatalf("a write past the disk's room landed=%t: %v", landed, err)
	}
	r.broken = true
	r.settle()
	r.wantFault(storageFull)
}

// The write that ends a fault has to reach the disk, or a fault that kept nothing back would end on a disk
// that still takes no write.
func TestCatchingUpWritesTheDiskWithNothingOwed(t *testing.T) {
	r := newRig(t, t.TempDir())
	electA(t, r)
	r.settle()
	mustExec(t, r.c.store.writer, "PRAGMA wal_checkpoint(TRUNCATE)")
	size := func() int64 {
		info, err := os.Stat(StatePath(r.dir) + "-wal")
		if err != nil {
			t.Fatal(err)
		}
		return info.Size()
	}
	if err := r.c.store.commit(context.Background(), r.c.owed()); err != nil || size() != 0 {
		t.Fatalf("a commit of what state.db has took the WAL to %d bytes: %v", size(), err)
	}
	if err := r.c.store.catchUp(context.Background(), r.c.owed()); err != nil {
		t.Fatal(err)
	}
	if size() == 0 {
		t.Error("catching up left the WAL empty")
	}
	if v := schemaVersion(t, r.c.store.writer); v != stateSchemaVersion {
		t.Errorf("catching up left schema version %d", v)
	}
}

func TestStorageFaultsAreNamedByWhatTheDiskSays(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(lockPath(dir), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		err     error
		kind    StorageFault
		refused bool
	}{
		{&os.PathError{Op: "open", Path: "state.db", Err: syscall.ENOSPC}, storageFull, true},
		{fmt.Errorf("metrics.db: %w", syscall.EDQUOT), storageFull, true},
		{syscall.EIO, storageFailing, true},
		{errors.New("schema version 99, this build reads 28"), storageFailing, false},
	} {
		if got := storageFaultOf(dir, c.err); got != c.kind || diskRefused(c.err) != c.refused {
			t.Errorf("%v is %s, refused=%t, want %s, refused=%t", c.err, got, diskRefused(c.err), c.kind, c.refused)
		}
	}
	unprivileged(t)
	if err := os.Chmod(lockPath(dir), 0o400); err != nil {
		t.Fatal(err)
	}
	if got := storageFaultOf(dir, syscall.EIO); got != storageReadOnly {
		t.Errorf("an I/O error on a data dir that takes no write is %s", got)
	}
}

// unprivileged skips a test that takes a file's write permission away, which root doesn't need.
func unprivileged(t *testing.T) {
	t.Helper()
	if os.Geteuid() == 0 {
		t.Skip("root writes whatever a file's mode says")
	}
}

// freeze makes a directory and its files read-only, and returns what undoes it.
func freeze(t *testing.T, dir string) (thaw func()) {
	t.Helper()
	unprivileged(t)
	mode := func(file, directory os.FileMode) {
		files, err := filepath.Glob(filepath.Join(dir, "*"))
		if err != nil {
			t.Fatal(err)
		}
		os.Chmod(dir, 0o700)
		for _, f := range files {
			if err := os.Chmod(f, file); err != nil {
				t.Fatal(err)
			}
		}
		if err := os.Chmod(dir, directory); err != nil {
			t.Fatal(err)
		}
	}
	mode(0o400, 0o500)
	thaw = func() { mode(0o600, 0o700) }
	t.Cleanup(thaw)
	return thaw
}

// A start on a disk that takes no write serves the last commit, the WAL's included, from the run dir. It
// refuses every change but fails over, and ends once the disk is back and has its moves, so the next start
// goes on from them.
func TestAStartOnAReadOnlyDiskServesTheLastCommit(t *testing.T) {
	ctx := context.Background()
	r := newRig(t, t.TempDir())
	electA(t, r)
	r.settle()
	want := r.desired()

	// The daemon was killed: its last commits are in the WAL alone.
	dir := t.TempDir()
	for _, suffix := range []string{"", "-wal"} {
		if err := copyFile(StatePath(r.dir)+suffix, StatePath(dir)+suffix); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(lockPath(dir), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	thaw := freeze(t, dir)

	b := Bootstrap{DataDir: dir, RunDir: t.TempDir(), ClientDNS: testClientDNS,
		ProbeTargets: []TargetSpec{{URL: "http://target.example/"}}, BaselineTargets: []TargetSpec{{URL: "http://target.example/", Status: 204}}}
	app, err := Open(ctx, b)
	if err != nil {
		t.Fatal(err)
	}
	c := app.control
	c.goals, c.plans = make(chan gateway.Plan, 1), make(chan observationPlan, 1)
	if fault := app.Snapshot().StorageFault; fault == nil || fault.Kind != storageReadOnly {
		t.Fatalf("the first view shows storage fault %+v", fault)
	}
	if err := c.settle(ctx); err != nil {
		t.Fatal(err)
	}
	if got := <-c.goals; !samePlan(got, want) {
		t.Fatalf("the plan off a read-only disk:\n%+v\nwant\n%+v", got.Slots(), want.Slots())
	}
	var refusal *CommandError
	if _, err := c.accept(ctx, c.now(), PutSettings{RetentionDays: 7}); !asCommand(err, &refusal) || refusal.Reason != RefusedStorage {
		t.Errorf("a change was not refused by the storage: %v", err)
	}
	if other, err := Open(ctx, b); err == nil {
		other.Close()
		t.Error("a second daemon started on a read-only data dir")
	}

	// Its server dies.
	standby := &rig{t: t, dir: dir, c: c, app: app, clock: time.Now(), broken: true}
	c.now = func() time.Time { return standby.clock }
	c.evidence.epoch = "e1"
	standby.failAlone("a")
	standby.reportApplied("eu")
	if got := standby.server("eu"); got != "b" {
		t.Fatalf("a standby left the slot on %v", got)
	}
	standby.wantPending()

	// Still read-only at the next check, then back.
	for range 2 {
		standby.clock = standby.clock.Add(standbyCheckEvery)
		standby.settle()
	}
	thaw()
	standby.clock = standby.clock.Add(standbyCheckEvery)
	if err := c.settle(ctx); !errors.Is(err, errStorageBack) {
		t.Fatalf("with the disk back the turn ended %v", err)
	}
	if err := app.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(standbyDir(b.RunDir)); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("the copies outlived their daemon: %v", err)
	}
	app, err = Open(ctx, b)
	if err != nil {
		t.Fatal(err)
	}
	defer app.Close()
	view := app.Snapshot()
	if view.StorageFault != nil || app.standby || len(view.Slots) != 1 || view.Slots[0].Pending || view.Slots[0].Server == nil || *view.Slots[0].Server != "b" {
		t.Errorf("the start after shows %+v and %+v", view.StorageFault, view.Slots)
	}
	if events, err := app.Switches(ctx); err != nil || len(events) != 2 || events[0].Reason != "failureMove" || events[0].AppliedAt == nil {
		t.Errorf("the start after has switches %+v: %v", events, err)
	}
	if got := app.control.state.records["a"].Outages; len(got) != 1 {
		t.Errorf("the start after has outages %+v of a, want the one its move confirmed", got)
	}
}

// A file only a newer release reads stays fatal, whatever the disk does.
func TestAStandbyIsNotForAFileThisBuildCantRead(t *testing.T) {
	r := newRig(t, t.TempDir())
	mustExec(t, r.c.store.writer, fmt.Sprintf("PRAGMA user_version=%d", stateSchemaVersion+1))
	r.close()
	b := Bootstrap{DataDir: r.dir, RunDir: t.TempDir(),
		ProbeTargets: []TargetSpec{{URL: "http://target.example/"}}, BaselineTargets: []TargetSpec{{URL: "http://target.example/", Status: 204}}}
	if app, err := Open(context.Background(), b); err == nil {
		app.Close()
		t.Fatal("opened a newer release's file")
	}
	if _, err := os.Stat(standbyDir(b.RunDir)); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("a file this build can't read was copied: %v", err)
	}
}
