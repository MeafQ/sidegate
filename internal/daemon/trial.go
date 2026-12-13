package daemon

import (
	"slices"
	"time"

	"sidegate/internal/domain"
)

// pageSnapshot projects the published deadline onto the gateway's clock at read time. An old
// publication or a wall-clock correction mustn't move the countdown after reopening the page.
func (a *App) pageSnapshot() View {
	v := a.Snapshot()
	for i, slot := range v.Slots {
		if slot.Revert == nil || !slot.Revert.Trial {
			continue
		}
		r := *slot.Revert
		v.GeneratedAt = a.control.now()
		r.At = v.GeneratedAt.Add(max(0, r.trialEnds-a.control.mono())).UTC()
		v.Slots = slices.Clone(v.Slots)
		v.Slots[i].Revert = &r
		break // Only UniFi OS can be on trial.
	}
	return v
}

// trialHold is how long a trial of the Gateway services exit's Exit runs before it returns.
const trialHold = 5 * time.Minute

// trialClock times the trial this daemon started on its monotonic clock: the intent it started, and the
// reading of mono it ends at. A trial intent it didn't start, one a daemon before it stored, is due at once.
type trialClock struct {
	intent domain.SlotIntent
	ends   time.Duration
}

// monotonic reads time since the process started on the monotonic clock, so no change of the wall clock
// moves it.
func monotonic() func() time.Duration {
	start := time.Now()
	return func() time.Duration { return time.Since(start) }
}

// revertDue says a timed switch has fallen due at now: an ordinary one by its wall-clock At, and a trial
// by the clock that started it.
func (c *controller) revertDue(intent domain.SlotIntent, r domain.Revert, now time.Time) bool {
	if !r.Trial {
		return !now.Before(r.At)
	}
	return c.trial.intent != intent || c.mono() >= c.trial.ends
}

// trialConflict refuses an edit a trial can't take: a trial on top of a timed switch, a trial of the
// Exit the slot is on, and any other change of the Exit while a trial runs, which ends only by a keep or
// a return now.
func trialConflict(e SlotEdit, current domain.SlotIntent) error {
	_, armed := current.Revert()
	switch {
	case e.kind == editTry && current.Trial():
		return refuse(KindConflict, RefusedTrialConflict, "A trial is running: keep it or revert it first.")
	case e.kind == editTry && armed:
		return refuse(KindConflict, RefusedTrialConflict, "A timed switch is running: keep it or revert it first.")
	case e.kind == editTry && e.exit == current.Exit():
		return refuse(KindConflict, RefusedTrialConflict, "The Gateway services exit is on that Exit already.")
	case e.kind == editSetExit && current.Trial():
		return refuse(KindConflict, RefusedTrialConflict, "A trial is running: keep it or revert it first.")
	}
	return nil
}

// startTrial times a trial the stage commits from mono's reading now, once it commits.
func (c *controller) startTrial(s *stage, intent domain.SlotIntent) {
	clock := trialClock{intent: intent, ends: c.mono() + trialHold}
	s.then(func() { c.trial = clock })
}
