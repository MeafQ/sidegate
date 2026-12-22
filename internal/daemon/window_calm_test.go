package daemon

import (
	"testing"
	"time"
)

// Calm checks turn the window in a batch: once half its free places are free, or once the oldest has
// waited calmWait. A quick waiter never counts toward it.
func TestCalmChecksTurnTheWindowInABatch(t *testing.T) {
	if maxProbeRoutes != 128 {
		t.Fatalf("the window holds %d", maxProbeRoutes)
	}
	now := t0
	half := maxProbeRoutes / 2
	calm := func(waited time.Duration) waiter { return waiter{calm: true, since: now.Add(-waited)} }
	quick := waiter{since: now.Add(-time.Hour)}
	for _, c := range []struct {
		name    string
		waiting []waiter
		free    int
		want    bool
	}{
		{"nothing waits", nil, maxProbeRoutes, false},
		{"only a quick one, long waiting", []waiter{quick}, 1, false},
		{"a few places free, fresh", []waiter{calm(time.Minute), calm(0)}, half - 1, false},
		{"half the places free", []waiter{calm(0)}, half, true},
		{"a few places free, the oldest waited calmWait", []waiter{calm(0), calm(calmWait)}, 1, true},
		{"just short of calmWait", []waiter{calm(calmWait - time.Second)}, 1, false},
		{"no place free", []waiter{calm(time.Hour)}, 0, false},
		{"due at once, one place free", []waiter{{calm: true}}, 1, true},
		{"due at once beside a fresh one", []waiter{calm(time.Minute), {calm: true}}, 1, true},
		{"due at once, no place free", []waiter{{calm: true}}, 0, false},
	} {
		if got := calmRoom(c.waiting, c.free, half, now); got != c.want {
			t.Errorf("%s: room %v, want %v", c.name, got, c.want)
		}
	}
}
