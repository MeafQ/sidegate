package daemon

import (
	"context"
	"slices"
	"testing"
	"time"

	"sidegate/internal/domain"
)

var everyReason = []domain.Reason{domain.FailureMove, domain.ImprovementMove, domain.SlownessMove, domain.InitialSelection, domain.UDPMove, domain.ServerLeftFeed}

// weekRig checks the forced moves a controller holds against state.db, read afresh, at every step.
type weekRig struct {
	*rig
	moves  int
	owners []domain.Owner
}

// wantWeek has the controller hold exactly what state.db does of the week, and says how many reads that took.
func (w *weekRig) wantWeek() (reads int) {
	w.t.Helper()
	at := w.c.servedAt
	held := w.c.servedWeek(w.clock)
	if !w.c.servedAt.Equal(at) {
		reads = 1
	}
	fresh, err := usageSince(context.Background(), w.c.store.writer, w.clock.Add(-weekLength), w.clock)
	if err != nil {
		w.t.Fatal(err)
	}
	within := func(all []time.Time) []time.Time {
		all = slices.DeleteFunc(slices.Clone(all), func(at time.Time) bool { return at.Before(w.clock.Add(-weekLength)) })
		slices.SortFunc(all, time.Time.Compare)
		return all
	}
	for _, o := range w.owners {
		if a, b := within(held[o]), within(fresh.moves[o]); !slices.Equal(a, b) || held.in7d(o, w.clock) != len(b) {
			w.t.Fatalf("at %s %s holds %v and counts %d, and state.db has %v", w.clock, o, a, held.in7d(o, w.clock), b)
		}
	}
	for o := range fresh.moves {
		if !slices.Contains(w.owners, o) {
			w.t.Fatalf("state.db has moves of %s", o)
		}
	}
	return reads
}

// move makes one switch of an owner and then applies it, as a turn and the readback after it do.
func (w *weekRig) move(o domain.Owner, reason domain.Reason, from domain.Selection) {
	w.t.Helper()
	e := w.c.newSwitch(w.clock, o, nil, from, domain.Serving(ref("b")), reason, nil, time.Time{}).Switch
	w.land(e)
	w.wantWeek()
	w.clock = w.clock.Add(1234567 * time.Nanosecond) // state.db keeps milliseconds.
	at := w.clock
	e.AppliedAt = &at
	w.land(e)
	w.moves++
}

func (w *weekRig) land(e domain.Switch) {
	w.t.Helper()
	if err := w.c.landOrHold(context.Background(), transaction{Switches: []domain.Switch{e}}); err != nil {
		w.t.Fatal(err)
	}
}

func (w *weekRig) count(o domain.Owner) int { return w.c.servedWeek(w.clock).in7d(o, w.clock) }

func newWeekRig(t *testing.T) *weekRig {
	return &weekRig{rig: newRig(t, t.TempDir()), owners: []domain.Owner{domain.GroupOwner("g"), domain.GroupOwner("h"), domain.SourceOwner("s"), domain.AllOwner()}}
}

// The forced moves a controller adds up as it commits them are state.db's at every moment of two weeks:
// each owner's own, of the forced reasons alone, off a server alone, and none past 7 days. One read does.
func TestTheWeekOfForcedMovesIsStateDBs(t *testing.T) {
	t.Parallel()
	w := newWeekRig(t)
	w.wantWeek()
	reads, most := 0, 0
	for i := range 14 * 24 / 2 {
		from := domain.Serving(ref("a"))
		if i%7 == 0 {
			from = domain.Closed(domain.Unselected)
		}
		w.move(w.owners[i%len(w.owners)], everyReason[(i/len(w.owners))%len(everyReason)], from)
		reads += w.wantWeek()
		w.clock = w.clock.Add(2 * time.Hour)
		reads += w.wantWeek()
		most = max(most, w.count(w.owners[1]))
	}
	if reads != 0 {
		t.Errorf("state.db was read %d times after the first", reads)
	}
	if most < 5 || most > w.moves/len(w.owners)/2 {
		t.Errorf("an owner counted %d moves at most, of %d made, so this proves little", most, w.moves)
	}
	w.clock = w.clock.Add(weekLength)
	reads += w.wantWeek()
	for _, o := range w.owners {
		if n := w.count(o); n != 0 || reads != 0 {
			t.Errorf("%s counts %d moves a quiet week later, after %d reads", o, n, reads)
		}
	}
}

// A move counts to the millisecond it turns 7 days old.
func TestAForcedMoveLeavesTheWeekAtSevenDays(t *testing.T) {
	w := newWeekRig(t)
	w.wantWeek()
	w.move(w.owners[0], domain.FailureMove, domain.Serving(ref("a")))
	applied := w.clock.Truncate(time.Millisecond)
	for _, c := range []struct {
		after time.Duration
		want  int
	}{{0, 1}, {weekLength, 1}, {weekLength + time.Millisecond, 0}} {
		w.clock = applied.Add(c.after)
		w.wantWeek()
		if got := w.count(w.owners[0]); got != c.want {
			t.Errorf("%s after it applied it counts %d, want %d", c.after, got, c.want)
		}
	}
}

// What state.db holds changes beside a commit when a daemon starts, a fault ends, a short retention trims
// it, or the clock steps back, and the controller holds the same after each.
func TestTheWeekOfForcedMovesFollowsStateDB(t *testing.T) {
	w := newWeekRig(t)
	g := w.owners[0]
	fail := func() { w.t.Helper(); w.move(g, domain.FailureMove, domain.Serving(ref("a"))) }
	want := func(when string, n int) {
		t.Helper()
		w.wantWeek()
		if got := w.count(g); got != n {
			t.Fatalf("%s it counts %d, want %d", when, got, n)
		}
	}
	// Moves before the first read of a start are found by it, once.
	fail()
	want("after a move", 1)
	w.clock = w.clock.Add(36 * time.Hour)
	fail()
	want("after two", 2)

	dir, at := w.dir, w.clock
	w.close()
	w.rig = newRigAt(t, dir, at)
	want("after a restart", 2)
	fail()
	want("after a move since the restart", 3)

	// A fault keeps moves from state.db until it ends.
	w.refuseMoves(true)
	fail()
	if w.c.fault == nil {
		t.Fatal("no fault")
	}
	want("in a fault", 3)
	w.refuseMoves(false)
	w.clock = w.clock.Add(storageRetryEvery)
	w.c.lastTrim = w.clock // A trim would have the week read again too.
	w.settle()
	if w.c.fault != nil {
		t.Fatal("the fault stayed")
	}
	want("after the fault", 4)

	// One day of retention takes the first move and keeps those of the last.
	w.c.state.settings.AnalyticsRetentionDays, w.c.lastTrim = 1, time.Time{}
	w.settle()
	want("after a trim", 3)

	// A clock far ahead comes back, to a week the last read didn't cover. What moved meanwhile is dated past
	// now, and counts then and once its day comes.
	present := w.clock
	w.clock = present.Add(30 * 24 * time.Hour)
	w.c.servedAt = time.Time{}
	want("a month ahead", 0)
	fail()
	want("after a move there", 1)
	ahead := w.clock
	w.clock = present
	want("back", 4)
	fail()
	want("after a move since", 5)
	w.clock = ahead
	want("a month on", 1)
}

// A failover counts for its group on the page once a slot shows it, and no longer once a week has gone.
func TestThePageCountsAGroupsForcedMove(t *testing.T) {
	r := newRig(t, t.TempDir())
	electA(t, r)
	shown := func() int {
		r.c.publish(r.clock)
		g, ok := r.app.Snapshot().groupByID(sourceGroup("good"))
		if !ok {
			t.Fatal("no group")
		}
		return g.Moves7d
	}
	failOverToB(t, r)
	if n := shown(); n != 0 {
		t.Errorf("%d moves before the slot shows it", n)
	}
	r.reportApplied("eu")
	if n := shown(); n != 1 {
		t.Errorf("%d moves, want the failover's", n)
	}
	r.clock = r.clock.Add(weekLength + time.Millisecond)
	if n := shown(); n != 0 {
		t.Errorf("%d moves a week later", n)
	}
}
