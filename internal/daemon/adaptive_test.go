package daemon

import (
	"slices"
	"testing"
	"time"

	"sidegate/internal/domain"
	"sidegate/internal/policy"
	gateway "sidegate/internal/runtime"
)

// beatOn is a heartbeat of id on target, age before t0, whose new connection took ms.
func (w *scene) beatOn(id string, target domain.TargetID, age time.Duration, ms int) *scene {
	d := time.Duration(ms) * time.Millisecond
	s := w.hear(domain.Signal{Stamp: domain.Stamp{At: t0.Add(-age)}, Server: ref(id), Kind: domain.ActiveProbe, Verdict: domain.Succeeded,
		Purpose: domain.Heartbeat, Target: target, NewConn: &d})
	w.server(ref(id)).active.push(s)
	w.book.hear([]domain.Signal{s}, w.wan.LastDown)
	return w
}

// A far target is slow for every heartbeat on it, so a heartbeat is judged only against the earlier ones
// on its own target.
func TestASlowBeatIsJudgedOnItsOwnTarget(t *testing.T) {
	tm := defaultTimings()
	everyone := poolOf(lin("a"), lin("b"))
	memory := policyMemory{Selection: serving("a")}
	near := func(w *scene) *scene {
		for i := 10; i > 6; i-- {
			w.beatOn("a", "near", time.Duration(i)*10*time.Second, 300)
		}
		return w
	}
	t.Run("two heartbeats on a far target, as slow as it always is, start nothing", func(t *testing.T) {
		w := near(newScene(domain.WANUp).healthy("b", 20))
		for i := 6; i > 0; i-- {
			w.beatOn("a", "far", time.Duration(i)*10*time.Second, 1500)
		}
		wantQuiet(t, decide(t0, groupSlot(t), everyone, memory, w.evidence, tm))
	})
	t.Run("no earlier heartbeat on its target, or too few heartbeats overall, judges nothing", func(t *testing.T) {
		w := near(newScene(domain.WANUp).healthy("b", 20))
		w.beatOn("a", "far", 20*time.Second, 1500).beatOn("a", "far", 10*time.Second, 1500)
		// Neither beat of the pair has an earlier heartbeat on far before the pair, so nothing starts.
		wantQuiet(t, decide(t0, groupSlot(t), everyone, memory, w.evidence, tm))

		short := newScene(domain.WANUp).healthy("b", 20).
			beatOn("a", "near", 40*time.Second, 300).beatOn("a", "far", 30*time.Second, 300).
			beatOn("a", "near", 20*time.Second, 1500).beatOn("a", "far", 10*time.Second, 1500)
		// Only two earlier heartbeats overall (< beatMinSamples), so nothing starts.
		wantQuiet(t, decide(t0, groupSlot(t), everyone, memory, short.evidence, tm))
	})
	t.Run("two in a row, each slow on its own target, start rounds", func(t *testing.T) {
		w := near(newScene(domain.WANUp).healthy("b", 20))
		for i := 6; i > 2; i-- {
			w.beatOn("a", "far", time.Duration(i)*10*time.Second, 400)
		}
		w.beatOn("a", "near", 20*time.Second, 1500).beatOn("a", "far", 10*time.Second, 1500)
		d := decide(t0, groupSlot(t), everyone, memory, w.evidence, tm)
		if c := d.Memory.Campaign; c == nil || c.Cause != slowHeartbeat {
			t.Fatalf("campaign %+v", c)
		}
	})
}

// One slow heartbeat only brings the next one forward, on the next target. The second in a row starts
// rounds, and one that isn't slow lets the first go.
func TestOneSlowBeatPullsTheNextOneForward(t *testing.T) {
	tm := defaultTimings()
	everyone := poolOf(lin("a"), lin("b"))
	memory := policyMemory{Selection: serving("a")}
	base := func() *scene {
		w := newScene(domain.WANUp).healthy("b", 20)
		for i := 10; i > 2; i-- {
			w.beatOn("a", "t1", time.Duration(i)*10*time.Second, 300)
		}
		return w
	}
	beatOf := func(d decision, w *scene) time.Duration {
		e := evaluation{now: t0, who: groupSlot(t), pool: everyone, memory: d.Memory, ev: w.evidence, t: tm}
		s := schedule{Beats: map[domain.ServerRef]time.Duration{}, Checks: map[domain.ServerRef]time.Time{}}
		serveBeat(&e, &s)
		return s.Beats[ref("a")]
	}
	w := base().beatOn("a", "t1", 2*time.Second, 1500)
	d := decide(t0, groupSlot(t), everyone, memory, w.evidence, tm)
	wantQuiet(t, d)
	if got := beatOf(d, w); got != heartbeatSuspect {
		t.Fatalf("after one slow heartbeat the next comes in %s, want %s", got, heartbeatSuspect)
	}
	t.Run("with the WAN down it doesn't hurry the heartbeat", func(t *testing.T) {
		w := base().beatOn("a", "t1", 2*time.Second, 1500)
		d := decide(t0, groupSlot(t), everyone, memory, w.evidence, tm)
		w.wan = policy.WAN{State: domain.WANDown, At: t0}
		if got := beatOf(d, w); got == heartbeatSuspect {
			t.Fatalf("with the WAN down the next heartbeat comes in %s", got)
		}
	})
	t.Run("a second slow one starts rounds", func(t *testing.T) {
		w := base().beatOn("a", "t1", 2*time.Second, 1500).beatOn("a", "t1", time.Second, 1500)
		if c := decide(t0, groupSlot(t), everyone, memory, w.evidence, tm).Memory.Campaign; c == nil || c.Cause != slowHeartbeat {
			t.Fatalf("campaign %+v", c)
		}
	})
	t.Run("one that isn't slow lets it go", func(t *testing.T) {
		w := base().beatOn("a", "t1", 2*time.Second, 1500).beatOn("a", "t1", time.Second, 310)
		d := decide(t0, groupSlot(t), everyone, memory, w.evidence, tm)
		wantQuiet(t, d)
		if got := beatOf(d, w); got != policy.ServingHeartbeat {
			t.Fatalf("heartbeat every %s, want %s", got, policy.ServingHeartbeat)
		}
	})
	t.Run("slow, fine, slow starts nothing", func(t *testing.T) {
		w := base().beatOn("a", "t1", 3*time.Second, 1500).beatOn("a", "t1", 2*time.Second, 310).beatOn("a", "t1", time.Second, 1500)
		wantQuiet(t, decide(t0, groupSlot(t), everyone, memory, w.evidence, tm))
	})
	t.Run("its quiet period and a full line keep the heartbeat where it was", func(t *testing.T) {
		m := memory
		m.SlowQuietUntil = t0.Add(time.Minute)
		if got := beatOf(decide(t0, groupSlot(t), everyone, m, w.evidence, tm), w); got != policy.ServingHeartbeat {
			t.Fatalf("quiet: heartbeat every %s", got)
		}
		w.lineBusyUntil = t0.Add(lineBusyLatch)
		defer func() { w.lineBusyUntil = time.Time{} }()
		if got := beatOf(decide(t0, groupSlot(t), everyone, memory, w.evidence, tm), w); got != policy.ServingHeartbeat {
			t.Fatalf("full line: heartbeat every %s", got)
		}
	})
}

// A PassiveQuiet set past slowQuietMax stays as it is: the doubling never cuts it down to slowQuietMax.
func TestALongPassiveQuietIsNeverShortened(t *testing.T) {
	for clean := range slowQuietDoublings + 2 {
		if got := slowQuiet(time.Hour, clean); got != time.Hour {
			t.Fatalf("%d clean: quiet %s, want %s", clean, got, time.Hour)
		}
	}
	if got := slowQuiet(2*time.Minute, 4); got != slowQuietMax {
		t.Fatalf("the default base doubled to %s, want %s", got, slowQuietMax)
	}
}

// A slow heartbeat's campaign that finds nothing slow quiets slow heartbeats for longer each time in a
// row: 2, 4, 8, 16, then 32 minutes and no longer. One that found a round slow or failed, or any move,
// starts it over.
func TestCleanSlowCampaignsDoubleTheirQuiet(t *testing.T) {
	tm := defaultTimings()
	everyone := poolOf(lin("a"), lin("b"))
	w := newScene(domain.WANUp)
	e := evaluation{now: t0, who: groupSlot(t), pool: everyone, memory: policyMemory{Selection: serving("a")}, ev: w.evidence, t: tm}
	clean := campaign{Path: failurePath, Cause: slowHeartbeat}
	var got []time.Duration
	for range 7 {
		e.memory = e.end(clean).Memory
		got = append(got, e.memory.SlowQuietUntil.Sub(t0))
	}
	want := []time.Duration{2 * time.Minute, 4 * time.Minute, 8 * time.Minute, 16 * time.Minute, 32 * time.Minute, 32 * time.Minute, 32 * time.Minute}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("quiets %v, want %v", got, want)
		}
	}
	slow := clean
	slow.Slow = 1
	if m := e.end(slow).Memory; m.SlowClean != 0 || m.SlowQuietUntil.Sub(t0) != tm.QuietAfter {
		t.Fatalf("after a slow round: clean %d, quiet %s", m.SlowClean, m.SlowQuietUntil.Sub(t0))
	}
	failed := campaign{Path: failurePath, Cause: failedProbe, Failed: 1}
	if m := e.end(failed).Memory; m.SlowClean != 0 {
		t.Fatalf("a failure campaign with a failed round left %d clean", m.SlowClean)
	}
	passive := campaign{Path: failurePath, Cause: passiveSuspicion}
	if m := e.end(passive).Memory; m.SlowClean != e.memory.SlowClean {
		t.Fatalf("a passive suspicion's clean campaign changed the count to %d", m.SlowClean)
	}
	if m := e.propose(serving("b"), domain.ImprovementMove, nil).Memory; m.SlowClean != 0 {
		t.Fatalf("a move left %d clean", m.SlowClean)
	}
	if m := e.memory.choiceChanged(); m.SlowClean != 0 {
		t.Fatalf("a new Exit left %d clean", m.SlowClean)
	}
}

// Most rivals losing packets in the same round says the line is losing them, so the round is no slowness
// and a campaign only slowness backs ends with nothing moved. One far, chained or lossy rival alone never
// says so, and a rival's slow new connection is distance, not loss. A failed incumbent still moves.
func TestALossyRivalShowsTheLineNotTheServer(t *testing.T) {
	failure := policy.CompareLatency
	sig := func(v domain.Verdict, ping, spread, newConn *time.Duration) domain.Signal {
		return domain.Signal{Verdict: v, Ping: ping, PingSpread: spread, NewConn: newConn}
	}
	up, down := domain.Succeeded, domain.Failed
	slowIncumbent := sig(up, ms(400), ms(250), ms(2000))
	clean, lossy, far := sig(up, ms(60), ms(5), ms(200)), sig(up, ms(70), ms(300), ms(1500)), sig(up, ms(260), ms(4), ms(1250))
	for name, c := range map[string]struct {
		rivals []domain.Signal
		noisy  bool
	}{
		"a clean rival beats it":                       {[]domain.Signal{clean}, false},
		"a far or chained rival beside a clean one":    {[]domain.Signal{clean, far}, false},
		"a far rival alone isn't loss":                 {[]domain.Signal{far}, false},
		"one lossy rival of two":                       {[]domain.Signal{clean, lossy}, false},
		"one chronically lossy rival of three":         {[]domain.Signal{clean, clean, lossy}, false},
		"a rival with slow new connections, no spread": {[]domain.Signal{clean, sig(up, ms(70), ms(5), ms(1500))}, false},
		"a failed rival says nothing of the line":      {[]domain.Signal{clean, sig(down, nil, ms(300), ms(5000))}, false},
		"the incumbent's own loss isn't the rival's":   {[]domain.Signal{sig(up, ms(60), ms(5), ms(700))}, false},
		"the only passing rival is lossy":              {[]domain.Signal{lossy}, true},
		"both passing rivals are lossy":                {[]domain.Signal{lossy, lossy}, true},
		"two of three passing rivals are lossy":        {[]domain.Signal{clean, lossy, lossy}, true},
		"the only passing rival of two is lossy":       {[]domain.Signal{lossy, sig(down, nil, nil, nil)}, true},
	} {
		t.Run(name, func(t *testing.T) {
			r := failure.Judge(slowIncumbent, c.rivals)
			if r.Noisy != c.noisy || r.Slow == c.noisy {
				t.Fatalf("noisy %t slow %t beat %v, want noisy %t", r.Noisy, r.Slow, r.Beat, c.noisy)
			}
			if c.noisy && slices.Contains(r.Beat, true) {
				t.Fatalf("beat %v in a noisy round", r.Beat)
			}
		})
	}
	t.Run("a failed incumbent loses whatever the rivals show", func(t *testing.T) {
		r := failure.Judge(sig(down, nil, nil, nil), []domain.Signal{sig(up, ms(60), ms(300), ms(2000)), sig(up, ms(60), ms(300), ms(2000))})
		if !r.Failed || r.Noisy || !r.Beat[0] || !r.Beat[1] {
			t.Fatalf("%+v", r)
		}
	})

	tm := defaultTimings()
	everyone := poolOf(lin("a"), lin("b"), lin("c"))
	memory := policyMemory{Selection: serving("a")}
	slowBeats := func() *scene {
		w := newScene(domain.WANUp).healthy("b", 20).healthy("c", 20)
		for i := 4; i > 0; i-- {
			w.probe("a", time.Duration(i+1)*10*time.Second, domain.Succeeded, 300)
		}
		return w.probe("a", 2*time.Second, domain.Succeeded, 1530).probe("a", time.Second, domain.Succeeded, 1530)
	}
	t.Run("the campaign ends at the noisy round with nothing moved", func(t *testing.T) {
		rounds := 0
		d := runCampaign(t, groupSlot(t), everyone, memory, slowBeats(), tm, func(c *campaign, w *scene) {
			rounds++
			for id, s := range map[string]domain.Signal{"a": slowIncumbent, "b": sig(up, ms(60), ms(160), ms(200)), "c": sig(up, ms(70), ms(200), ms(250))} {
				s.Stamp, s.Server, s.Kind, s.Purpose, s.Campaign, s.Round = domain.Stamp{At: t0}, ref(id), domain.ActiveProbe, domain.Confirmation, c.ID, c.Round
				s = w.hear(s)
				w.server(ref(id)).active.push(s)
				w.server(ref(id)).rounds.push(s)
			}
		})
		wantQuiet(t, d)
		if rounds != 1 || d.Memory.SlowClean != 1 {
			t.Fatalf("%d rounds, %d clean", rounds, d.Memory.SlowClean)
		}
	})
	t.Run("a failure still moves beside noisy rivals", func(t *testing.T) {
		w := newScene(domain.WANUp).healthy("b", 20).healthy("c", 20).probe("a", time.Second, domain.Failed, 0)
		d := runCampaign(t, groupSlot(t), everyone, memory, w, tm, func(c *campaign, w *scene) {
			w.round(c, "a", domain.Failed, 0)
			for id, s := range map[string]domain.Signal{"b": sig(up, ms(60), ms(160), ms(200)), "c": sig(up, ms(70), ms(200), ms(250))} {
				s.Stamp, s.Server, s.Kind, s.Purpose, s.Campaign, s.Round = domain.Stamp{At: t0}, ref(id), domain.ActiveProbe, domain.Confirmation, c.ID, c.Round
				s = w.hear(s)
				w.server(ref(id)).active.push(s)
				w.server(ref(id)).rounds.push(s)
			}
		})
		if d.Switch == nil || d.Switch.Reason != domain.FailureMove {
			t.Fatalf("switch %+v", d.Switch)
		}
	})
}

// On a clean line a comparison wins by the 20% and 20 ms margins alone. Where both servers' reused
// requests spread, the raw Ping gap, in measured time like the spreads, must also be more than both
// spreads together, whatever the records' factors make of the gain.
func TestAComparisonWinMustClearTheRoundsJitter(t *testing.T) {
	w := newScene(domain.WANUp).healthy("a", 100).healthy("b", 60)
	e := evaluation{now: t0, who: groupSlot(t), pool: poolOf(lin("a"), lin("b")), memory: policyMemory{Selection: serving("a")}, ev: w.evidence, t: defaultTimings()}
	sig := func(id string, ping int, spread *time.Duration) domain.Signal {
		return domain.Signal{Server: ref(id), Verdict: domain.Succeeded, Ping: ms(ping), PingSpread: spread}
	}
	gap := 40 * time.Millisecond // The raw Ping gap between 100 and 60.
	half := func(d time.Duration) *time.Duration { d /= 2; return &d }
	for _, c := range []struct {
		name             string
		incumbent, rival domain.Signal
		wins             bool
	}{
		{"a clean line, 40 ms better", sig("a", 100, nil), sig("b", 60, nil), true},
		{"steady requests, a gain past both spreads", sig("a", 100, half(gap-2*time.Millisecond)), sig("b", 60, half(gap-2*time.Millisecond)), true},
		{"a gain within both spreads", sig("a", 100, half(gap+2*time.Millisecond)), sig("b", 60, half(gap+2*time.Millisecond)), false},
		{"a gain of exactly both spreads", sig("a", 100, half(gap)), sig("b", 60, half(gap)), false},
		{"one spread unknown keeps the margins alone", sig("a", 100, ms(80)), sig("b", 60, nil), true},
		{"the margins still hold on a steady line", sig("a", 100, ms(1)), sig("b", 95, ms(1)), false},
	} {
		if got := e.wins(c.incumbent, c.rival); got != c.wins {
			t.Errorf("%s: wins %t, want %t", c.name, got, c.wins)
		}
	}
	// A worse record for a weighs its Ping up past the spreads, but the raw gap is still within them.
	rec := w.book.records["a"]
	for range 20 {
		rec.Incidents = append(rec.Incidents, t0.Add(-time.Hour))
	}
	w.book.records["a"] = rec
	if mine, theirs := factor(rec, t0)*100, factor(w.book.records["b"], t0)*60; time.Duration((mine-theirs)*float64(time.Millisecond)) <= gap+2*time.Millisecond {
		t.Fatalf("a's weighted gain %.1f ms over b's doesn't clear the spreads", mine-theirs)
	}
	if e.wins(sig("a", 100, half(gap+2*time.Millisecond)), sig("b", 60, half(gap+2*time.Millisecond))) {
		t.Error("a weighted gain cleared spreads the raw gap didn't")
	}
}

// A full line stays full for lineBusyLatch after its last sample past lineGuard, so one quiet sample in
// the middle of a round can't clear it.
func TestAFullLineIsLatched(t *testing.T) {
	s := testLoop(t)
	at := t0
	var up uint64
	sample := func(bitsPerSecond uint64) bool {
		at = at.Add(5 * time.Second)
		up += bitsPerSecond / 8 * 5
		u, d := up, uint64(0)
		s.counted(gateway.Telemetry{Signals: []domain.Signal{{Stamp: domain.Stamp{At: at}, Server: ref("a"), Kind: domain.OutboundCounters, Up: &u, Down: &d}}})
		return at.Before(s.lineBusyUntil())
	}
	sample(0)
	sample(0)
	if busy := sample(2 * lineGuard); !busy {
		t.Fatal("a sample past lineGuard left the line free")
	}
	for i, want := range []bool{true, true, false} { // 5 s, 10 s, 15 s after the last full sample.
		if busy := sample(0); busy != want {
			t.Fatalf("quiet sample %d: busy %t, want %t", i+1, busy, want)
		}
	}
	sample(2 * lineGuard)
	if !sample(0) || !sample(2*lineGuard) || !sample(0) || !sample(0) || sample(0) {
		t.Fatal("the latch didn't run from the last full sample")
	}
	// Telemetry stops right after a full sample: the latch still runs out on the evaluation's clock.
	sample(2 * lineGuard)
	ev := newEvidence("", nil)
	ev.ingest(signalFrame{LineBusyUntil: s.lineBusyUntil()})
	e := evaluation{now: at, ev: ev, t: defaultTimings()}
	if !e.lineBusy() {
		t.Fatal("the line read free right after a full sample")
	}
	if e.now = at.Add(lineBusyLatch); e.lineBusy() {
		t.Fatal("the line stayed full past the latch with no telemetry to clear it")
	}
}

// A comparison due while the line is full waits for it to clear rather than begin a round it would void.
func TestAComparisonWaitsForAFullLine(t *testing.T) {
	tm := defaultTimings()
	everyone := poolOf(lin("a"), lin("b"), lin("c"))
	w := newScene(domain.WANUp).healthy("a", 100).healthy("b", 60).healthy("c", 80)
	memory := policyMemory{Selection: serving("a"), CompareAt: t0.Add(-time.Second), ComparedAt: t0.Add(-time.Hour)}
	w.lineBusyUntil = t0.Add(lineBusyLatch)
	d := decide(t0, groupSlot(t), everyone, memory, w.evidence, tm)
	if d.Memory.Campaign != nil || !d.Memory.CompareAt.Equal(memory.CompareAt) {
		t.Fatalf("on a full line: campaign %+v, next comparison %s", d.Memory.Campaign, d.Memory.CompareAt)
	}
	w.lineBusyUntil = time.Time{}
	d = decide(t0.Add(time.Second), groupSlot(t), everyone, d.Memory, w.evidence, tm)
	if c := d.Memory.Campaign; c == nil || c.Path != improvePath {
		t.Fatalf("once the line cleared: campaign %+v", c)
	}
}
