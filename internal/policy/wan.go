package policy

import (
	"time"

	"sidegate/internal/domain"
)

const (
	// ServingHeartbeat is the nominal interval between probes on a serving server.
	ServingHeartbeat = time.Minute
	// ProxyProof is how long a successful proxy request proves connectivity even if baselines fail.
	ProxyProof   = 5 * time.Second
	blockedProof = 2 * ServingHeartbeat
)

// WAN is what the signal loop believes of the WAN. The loop alone moves it, and each frame hands
// the controller a copy, so the two read one belief. It is unknown only until the first baseline or
// Proxied success, and never again after.
type WAN struct {
	State       domain.WANState
	At          time.Time // When it was last read.
	LastDown    time.Time // When it last read down.
	DownUntil   time.Time // When it last stopped reading down.
	UpSince     time.Time // When it last began reading up.
	lastProxy   time.Time // When a proxied success last proved it.
	lastBlocked time.Time // When a proxied success last proved it while the baselines were blocked.
	missed      bool      // The last baseline failed with it reading up, which one more failure confirms.
}

// Observe records a state observed at the given time and reports a transition.
func (w *WAN) Observe(state domain.WANState, at, now time.Time) bool {
	if w.State == domain.WANDown && state != domain.WANDown {
		w.DownUntil = now
	}
	if w.State != domain.WANUp && state == domain.WANUp {
		w.UpSince = now
	}
	if state == domain.WANDown {
		w.LastDown = at
	}
	changed := state != w.State
	w.State, w.At = state, at
	return changed
}

// Baseline folds in a finished baseline. A proxied success this recent proves the WAN even if every
// baseline target is blocked, so a censored baseline can't freeze switching forever. Once blocked says
// the baselines have been silent past the baseline timeout, a proxied success that came while they
// already were vouches for blockedProof, so the passive triggers, checks and record credit that
// wait on the WAN go on between heartbeats. One that came before they went silent doesn't: an outage
// silences both at once. One failure with the WAN reading up waits for the retry, so a blip starts
// nothing new to wait for it.
func (w *WAN) Baseline(ok bool, now time.Time, blocked bool) bool {
	proven := ok || !w.lastProxy.IsZero() && now.Sub(w.lastProxy) < ProxyProof || blocked && !w.lastBlocked.IsZero() && now.Sub(w.lastBlocked) < blockedProof
	state := domain.WANDown
	if proven || w.State == domain.WANUp && !w.missed {
		state = domain.WANUp
	}
	w.missed = !proven && state == domain.WANUp
	return w.Observe(state, now, now)
}

// Proxied takes a probe that succeeded at at for proof the WAN is up. blocked says the baselines were
// blocked when it was heard.
func (w *WAN) Proxied(at, now time.Time, blocked bool) {
	w.lastProxy = at
	if blocked {
		w.lastBlocked = at
	}
	w.Observe(domain.WANUp, at, now)
}

// Up says the WAN is known up. Unknown is not up: nothing it would excuse can be judged yet.
func (w WAN) Up() bool { return w.State == domain.WANUp }

// UpWithin says it read up no longer than ttl before now.
func (w WAN) UpWithin(now time.Time, ttl time.Duration) bool {
	return w.Up() && now.Sub(w.At) <= ttl
}

// UpThroughout says it read up at every moment since start.
func (w WAN) UpThroughout(start time.Time) bool {
	return w.Up() && !w.UpSince.After(start)
}

// DownSince says it read down at some moment since start.
func (w WAN) DownSince(start time.Time) bool {
	return w.State == domain.WANDown || w.DownUntil.After(start)
}
