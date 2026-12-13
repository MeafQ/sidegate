package policy

import (
	"testing"
	"time"

	"sidegate/internal/domain"
)

func TestWANNeedsEvidenceAndDropsAfterTwoMisses(t *testing.T) {
	var w WAN
	at := time.Time{}.Add(time.Second)
	if w.Up() || !w.Baseline(false, at, false) || w.State != domain.WANDown {
		t.Fatalf("first failure without a proxied success: %+v", w)
	}
	now := at.Add(time.Second)
	w.Proxied(now, now, false)
	if !w.UpThroughout(now) || !w.DownSince(at) || w.DownSince(now) {
		t.Fatalf("wrong WAN recovery interval: %+v", w)
	}
	now = now.Add(ProxyProof)
	if w.Baseline(false, now, false) || !w.Up() {
		t.Fatal("one miss dropped the WAN")
	}
	if !w.Baseline(false, now.Add(time.Second), false) || w.Up() {
		t.Fatal("two misses left the WAN up")
	}
}

// With the baselines blocked, a proxied success heard while they were vouches for the WAN for two
// heartbeats; one heard before they went silent vouches only ProxyProof, as an outage silences both.
func TestABlockedBaselineLeansOnProxiedSuccessForTwoHeartbeats(t *testing.T) {
	at := time.Unix(1000, 0)
	var w WAN
	w.Proxied(at, at, true)
	for _, c := range []struct {
		after time.Duration
		up    bool
	}{
		{30 * time.Second, true},
		{blockedProof - time.Second, true},
		{blockedProof, true}, // The one miss with the WAN up waits for the retry.
		{blockedProof + time.Second, false},
	} {
		w.Baseline(false, at.Add(c.after), true)
		if w.Up() != c.up {
			t.Fatalf("%v after a blocked-time success: up %v, want %v", c.after, w.Up(), c.up)
		}
	}

	var early WAN
	early.Proxied(at, at, false) // Heard while the baselines still answered.
	early.Baseline(false, at.Add(ProxyProof-time.Second), true)
	if !early.Up() {
		t.Fatal("a success within ProxyProof didn't prove the WAN")
	}
	early.Baseline(false, at.Add(time.Minute), true)
	early.Baseline(false, at.Add(time.Minute+2*time.Second), true)
	if early.Up() {
		t.Fatal("a success from before the baselines went silent vouched for a minute")
	}

	// Not blocked: the vouch doesn't apply even to a success heard while they were.
	var answering WAN
	answering.Proxied(at, at, true)
	answering.Baseline(false, at.Add(30*time.Second), false)
	answering.Baseline(false, at.Add(31*time.Second), false)
	if answering.Up() {
		t.Fatal("the blocked vouch held with the baselines answering")
	}
}
