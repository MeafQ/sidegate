package runtime

import (
	"context"
	"fmt"
	"net"
	"path/filepath"
	"regexp"
	"slices"
	"testing"
	"time"

	"sidegate/internal/smartdns"
)

func TestTheLogSaysWhatWasDroppedOnceAMinute(t *testing.T) {
	var d drops
	now := time.Unix(100, 0)
	expect := func(want ...string) {
		t.Helper()
		if got := d.lines(now); !slices.Equal(got, want) {
			t.Errorf("at %s it says %q, want %q", now.UTC().Format(time.TimeOnly), got, want)
		}
	}
	expect()
	for range 3 {
		d.add("b", "DNS queries")
	}
	d.add("a", "TCP connections")
	d.add("a", "DNS queries")
	expect("dropped 1 DNS queries slot=a", "dropped 1 TCP connections slot=a", "dropped 3 DNS queries slot=b")
	d.add("b", "DNS queries")
	now = now.Add(dropsEvery - time.Second)
	expect()
	d.add("b", "DNS queries")
	now = now.Add(time.Second)
	expect("dropped 2 DNS queries slot=b")
	now = now.Add(dropsEvery)
	expect()
}

func TestAWorkerHearsWhatItsLimitsDrop(t *testing.T) {
	w, _ := smartTestWorker(t, lanPlan(t, 1, []SlotTarget{smartTarget(t, "")}))
	w.recording.lan.OnDrop("lan", "TCP connections")
	if got := w.drops.lines(time.Now()); !slices.Equal(got, []string{"dropped 1 TCP connections slot=lan"}) {
		t.Errorf("of its listeners it says %q", got)
	}
	l, err := w.dns.server.Listen("lo", 0, false)
	if err != nil {
		t.Fatal(err)
	}
	w.dns.server.SetPolicy(smartdns.Endpoint{Bridge: "lo", Port: l.Port()}, smartdns.Policy{Slot: "net"})
	for range 50 { // One client gets a third of 128.
		c, err := net.Dial("tcp4", fmt.Sprintf("127.0.0.1:%d", l.Port()))
		if err != nil {
			t.Fatal(err)
		}
		defer c.Close()
	}
	want := regexp.MustCompile(`^dropped \d DNS connections slot=net$`)
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(time.Millisecond) {
		if got := w.drops.lines(time.Now().Add(dropsEvery)); len(got) == 1 && want.MatchString(got[0]) {
			break
		} else if len(got) > 0 || time.Now().After(deadline) {
			t.Fatalf("of its DNS it says %q", got)
		}
	}
}

func TestAReportSaysWhatWasDropped(t *testing.T) {
	r := newCoreRig(t)
	r.w.lockPath = filepath.Join(shortDir(t), "runtime.lock")
	r.w.drops.add("slot1", "TCP connections")
	ctx, cancel := context.WithCancel(t.Context())
	goals, reports, done := make(chan Plan, 1), make(chan Report, 8), make(chan error, 1)
	go func() { done <- r.w.Run(ctx, goals, reports, nil) }()
	defer func() { cancel(); <-done }()
	goals <- *r.plan(1, Passage{}, Passage{})
	select {
	case got := <-reports:
		if !slices.Equal(got.Dropped, []string{"dropped 1 TCP connections slot=slot1"}) {
			t.Errorf("the first report says %q", got.Dropped)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no report")
	}
}
