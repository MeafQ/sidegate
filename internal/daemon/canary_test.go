package daemon

import (
	"maps"
	"slices"
	"testing"
	"time"

	"sidegate/internal/domain"
)

// A down fate's ladder steps 1, 2, 4, 8 and then 15 minutes on, each from the fate's newest result.
func TestADownFatesCanariesClimbTheirLadder(t *testing.T) {
	since := t0
	b := belief{state: fateDown, since: since, asked: since}
	for i, want := range []time.Duration{time.Minute, 2 * time.Minute, 4 * time.Minute, 8 * time.Minute, 15 * time.Minute, 15 * time.Minute, 15 * time.Minute} {
		step, due := canaryDue(b)
		if step != i || due.Sub(b.asked) != want {
			t.Fatalf("step %d: on step %d, due %s after the last result, want %s", i, step, due.Sub(b.asked), want)
		}
		b.asked = due // The step's canaries failed when due.
	}
}

// canaryScene is five members of source s failing beside the server the slot is on, from another
// source, with s down since t0. d and e began failing only once it was down; a, then d, passed last.
func canaryScene(t *testing.T) (*scene, pool, fate) {
	t.Helper()
	w := newScene(domain.WANUp).healthy("x", 50)
	members := []domain.Lineage{fromSource("x", "other")}
	for _, id := range []string{"a", "b", "c", "d", "e"} {
		members = append(members, fromSource(id, "s"))
		w.book.records[domain.LineageID(id)] = record{FirstSeen: t0.Add(-72 * time.Hour), Last: t0.Add(time.Minute), Failures: 3, Retries: 2, SteppedAt: t0.Add(time.Minute)}
		w.book.failing[domain.LineageID(id)] = t0.Add(-time.Minute)
	}
	w.book.failing["d"], w.book.failing["e"] = t0.Add(time.Second), t0.Add(2*time.Second)
	w.book.passed["a"], w.book.passed["b"], w.book.passed["c"] = t0.Add(-time.Minute), t0.Add(-3*time.Minute), t0.Add(-2*time.Minute)
	w.book.passed["d"], w.book.passed["e"] = t0.Add(-time.Hour), t0.Add(-2*time.Hour)
	s := fate{bySource, "s"}
	w.fates = map[fate]belief{s: {state: fateDown, since: t0, asked: t0}}
	return w, poolOf(members...), s
}

// checked is the members of s the plan checks at now, and when.
func checked(t *testing.T, w *scene, p pool, now time.Time) map[domain.LineageID]time.Time {
	t.Helper()
	plan := planProbes([]evaluation{{now: now, who: groupSlot(t), pool: p, memory: policyMemory{Selection: serving("x")}, ev: w.evidence, t: defaultTimings()}})
	out := map[domain.LineageID]time.Time{}
	for ref, due := range plan.Checks {
		if ref.Lineage != "x" {
			out[ref.Lineage] = due
		}
	}
	return out
}

// Failing members of a down fate climb no ladder of their own: two canaries speak for them, those that
// began failing only once it was down first, then the newest pass, turning to the next two at each step.
func TestADownFatesCanariesTakeTurns(t *testing.T) {
	w, p, s := canaryScene(t)
	now := t0.Add(30 * time.Second)
	for _, c := range []struct {
		asked time.Duration
		want  []domain.LineageID
		due   time.Duration
	}{
		{0, []domain.LineageID{"d", "e"}, time.Minute},
		{time.Minute, []domain.LineageID{"a", "c"}, 3 * time.Minute},
		{3 * time.Minute, []domain.LineageID{"b", "d"}, 7 * time.Minute},
	} {
		b := w.fates[s]
		b.asked = t0.Add(c.asked)
		w.fates[s] = b
		got := checked(t, w, p, now)
		if ids := slices.Sorted(maps.Keys(got)); !slices.Equal(ids, c.want) {
			t.Fatalf("asked %s: canaries %v, want %v", c.asked, ids, c.want)
		}
		for id, due := range got {
			if !due.Equal(t0.Add(c.due)) {
				t.Errorf("asked %s: %s due %s, want %s", c.asked, id, due.Sub(t0), c.due)
			}
		}
	}

	// A refresh that brought a new account asks at once, until a canary answers after it.
	b := w.fates[s]
	b.asked = t0.Add(3 * time.Minute)
	w.fates[s] = b
	w.refreshed = map[domain.SourceID]time.Time{"s": t0.Add(5 * time.Minute)}
	for id, due := range checked(t, w, p, now) {
		if !due.IsZero() {
			t.Errorf("after a refresh %s is due %s, want at once", id, due.Sub(t0))
		}
	}
	b.asked = t0.Add(6 * time.Minute)
	w.fates[s] = b
	for id, due := range checked(t, w, p, now) {
		if due.IsZero() {
			t.Errorf("%s is still due at once after a canary answered after the refresh", id)
		}
	}

	// Once the fate is clear, each member climbs its own ladder again.
	w.fates[s] = belief{state: fateClear}
	got := checked(t, w, p, now)
	if len(got) != 5 {
		t.Fatalf("with the fate clear, checks %v, want every member's own", got)
	}
	for id, due := range got {
		if want, _ := retryDue(w.book.records[id]); !due.Equal(want) {
			t.Errorf("%s due %s, want its ladder's %s", id, due.Sub(t0), want.Sub(t0))
		}
	}
}

// A down fate's members that aren't failing are its canaries first, newest pass first: one pass of any
// of them clears a fate down for a few of many at once. The failing ones follow on the ladder's next step.
func TestADownFatesCanariesTakeItsWorkingMembersFirst(t *testing.T) {
	w, p, s := canaryScene(t)
	for id, passed := range map[string]time.Duration{"f": -10 * time.Minute, "g": -5 * time.Minute} {
		l := fromSource(id, "s")
		p.members = append(p.members, l)
		w.book.records[l.ID] = record{FirstSeen: t0.Add(-72 * time.Hour), Last: t0.Add(passed), Checked: t0.Add(passed), Seen: decayed{At: t0, Value: 3}}
		w.book.passed[l.ID] = t0.Add(passed)
	}
	for _, id := range []domain.LineageID{"f", "g"} {
		if w.book.records[id].standing() == failing {
			t.Fatalf("%s stands failing", id)
		}
	}
	now := t0.Add(30 * time.Second)
	got := checked(t, w, p, now)
	for _, id := range []domain.LineageID{"f", "g"} {
		if due, ok := got[id]; !ok || due.After(t0.Add(time.Minute)) {
			t.Errorf("working %s due %v (checked %v), want by the ladder's first step", id, due.Sub(t0), ok)
		}
	}
	for _, id := range []domain.LineageID{"a", "b", "c", "d", "e"} {
		if _, ok := got[id]; ok {
			t.Errorf("failing %s is a canary while working members are left", id)
		}
	}
	b := w.fates[s]
	b.asked = t0.Add(time.Minute)
	w.fates[s] = b
	got = checked(t, w, p, now)
	for _, id := range []domain.LineageID{"d", "e"} {
		if due, ok := got[id]; !ok || !due.Equal(t0.Add(3*time.Minute)) {
			t.Errorf("on the next step failing %s due %v (checked %v), want after the working ones", id, due.Sub(t0), ok)
		}
	}
}

// A closed slot's heartbeats back off: each sweep period in a row that passes with no member passing
// doubles both periods, up to sweepBackoffMax. A pass, the WAN coming back, or a new pool starts them
// over, and an owner that stops looking forgets it.
func TestAFruitlessSweepBacksOff(t *testing.T) {
	w := newScene(domain.WANUp)
	w.wan.UpSince = t0.Add(-time.Hour)
	p := poolOf(lin("a"), lin("b"))
	e := evaluation{now: t0, who: groupSlot(t), pool: p, memory: policyMemory{Selection: domain.Closed(domain.ConfirmedDead)}, ev: w.evidence, t: defaultTimings()}
	at := func(d time.Duration) {
		e.now = t0.Add(d)
		e.sweepClock()
	}
	at(0)
	if !e.memory.SweepFrom.Equal(t0) {
		t.Fatalf("sweep from %v", e.memory.SweepFrom)
	}
	for _, c := range []struct {
		after         time.Duration
		closed, sweep time.Duration
	}{
		{19 * time.Second, heartbeatClosed, heartbeatSweep},
		{20 * time.Second, 2 * heartbeatClosed, 2 * heartbeatSweep},
		{60 * time.Second, 4 * heartbeatClosed, 4 * heartbeatSweep},
		{140 * time.Second, 8 * heartbeatClosed, 8 * heartbeatSweep},
		{300 * time.Second, 16 * heartbeatClosed, 16 * heartbeatSweep},
		{620 * time.Second, 32 * heartbeatClosed, sweepBackoffMax},
		{2540 * time.Second, sweepBackoffMax, sweepBackoffMax},
		{time.Hour, sweepBackoffMax, sweepBackoffMax},
		{10 * time.Hour, sweepBackoffMax, sweepBackoffMax},
	} {
		at(c.after)
		if got, got2 := e.closedEvery(), e.sweepEvery(); got != c.closed || got2 != c.sweep {
			t.Errorf("%s in: every %s and %s, want %s and %s", c.after, got, got2, c.closed, c.sweep)
		}
	}
	if s := planProbes([]evaluation{e}); s.Beats[ref("a")] != sweepBackoffMax {
		t.Errorf("the plan beats a every %s", s.Beats[ref("a")])
	}

	w.book.passed["b"] = t0.Add(10*time.Hour - 30*time.Second)
	at(10 * time.Hour)
	if got := e.sweepEvery(); got != 2*heartbeatSweep {
		t.Errorf("30 s after a pass the sweep is every %s", got)
	}
	w.wan.UpSince = t0.Add(10*time.Hour + time.Minute)
	at(10*time.Hour + time.Minute)
	if !e.memory.SweepFrom.Equal(t0.Add(10*time.Hour + time.Minute)) {
		t.Errorf("the WAN coming back left the sweep from %v", e.memory.SweepFrom.Sub(t0))
	}
	at(11 * time.Hour)
	e.pool = poolOf(lin("a"), lin("b"), lin("c"))
	at(11*time.Hour + time.Second)
	if !e.memory.SweepFrom.Equal(t0.Add(11*time.Hour + time.Second)) {
		t.Errorf("a new pool left the sweep from %v", e.memory.SweepFrom.Sub(t0))
	}
	e.memory.Selection = serving("a")
	at(12 * time.Hour)
	if !e.memory.SweepFrom.IsZero() || e.memory.SweepPool != 0 {
		t.Errorf("an owner no longer looking keeps its sweep from %v", e.memory.SweepFrom)
	}
}

// A refresh that brings a source new servers or credentials marks it refreshed, which asks a down
// fate's canaries at once. One that brings what it had doesn't.
func TestARefreshWithNewCredentialsAsksTheCanaries(t *testing.T) {
	r := newRig(t, t.TempDir())
	remoteSource(t, r, "acme")
	doc := parsedAcme(t, acmeText(t))
	refreshed(t, r.c, "acme", doc, r.clock)
	first, ok := r.c.evidence.refreshed["acme"]
	if !ok {
		t.Fatal("the first servers didn't mark the source refreshed")
	}
	r.clock = r.clock.Add(time.Hour)
	refreshed(t, r.c, "acme", doc, r.clock)
	if got := r.c.evidence.refreshed["acme"]; !got.Equal(first) {
		t.Fatalf("the same servers marked the source refreshed at %v", got)
	}
	r.clock = r.clock.Add(time.Hour)
	refreshed(t, r.c, "acme", parsedAcme(t, rotated(acmeText(t))), r.clock)
	if got := r.c.evidence.refreshed["acme"]; !got.After(first) {
		t.Fatalf("new credentials left the source refreshed at %v", got)
	}
}

// Only a quota that gives the account more to run on renews it: bytes spent from one refresh to the next
// are ordinary use and ask no canary.
func TestOnlyARenewedQuotaAsksTheCanaries(t *testing.T) {
	gb := func(n uint64) *uint64 { n <<= 30; return &n }
	at := func(d time.Duration) *time.Time { x := t0.Add(d); return &x }
	base := domain.Quota{Upload: gb(1), Download: gb(5), Limit: gb(100), Expires: at(24 * time.Hour), Refills: at(48 * time.Hour)}
	with := func(change func(*domain.Quota)) domain.Quota { q := base; change(&q); return q }
	for _, c := range []struct {
		name string
		next domain.Quota
		want bool
	}{
		{"unchanged", base, false},
		{"bytes drift up", with(func(q *domain.Quota) { q.Upload, q.Download = gb(2), gb(7) }), false},
		{"an expiry moved earlier", with(func(q *domain.Quota) { q.Expires = at(time.Hour) }), false},
		{"a smaller limit", with(func(q *domain.Quota) { q.Limit = gb(50) }), false},
		{"an expiry moved later", with(func(q *domain.Quota) { q.Expires = at(30 * 24 * time.Hour) }), true},
		{"a larger limit", with(func(q *domain.Quota) { q.Limit = gb(200) }), true},
		{"a new refill", with(func(q *domain.Quota) { q.Refills = at(72 * time.Hour) }), true},
	} {
		if got := renewedQuota(base, c.next); got != c.want {
			t.Errorf("%s: renewed %t, want %t", c.name, got, c.want)
		}
	}
	spent := with(func(q *domain.Quota) { q.Upload, q.Download = gb(60), gb(40) })
	if !renewedQuota(spent, base) {
		t.Error("spent bytes no longer spent didn't renew the account")
	}
	if renewedQuota(base, spent) {
		t.Error("bytes running out renewed the account")
	}
}
