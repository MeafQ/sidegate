package daemon

import (
	"context"
	"fmt"
	"net/http/httptest"
	"testing"
	"testing/synctest"
	"time"

	gateway "sidegate/internal/runtime"
)

func TestActivityGroupsOnlyVisibleFlowsAndFiltersBeforeLimiting(t *testing.T) {
	slots := []SlotView{{ID: "a"}, {ID: "b"}}
	n := uint64(23)
	f := gateway.Flow{Slot: "b", Network: "tcp", Destination: "example.org:443", Up: &n, Down: &n}
	sample := activityRead{flows: []gateway.Flow{f, f}, tcp: true}
	sample.flows[1].Down = nil
	f.Network = "udp"
	sample.flows = append(sample.flows, f)
	f.Slot = "deleted"
	sample.flows = append(sample.flows, f)
	for i := range maxActivityItems {
		sample.flows = append(sample.flows, gateway.Flow{Slot: "a", Network: "tcp", Destination: fmt.Sprintf("example.org:%d", i+1), Up: &n, Down: &n})
	}
	all := sample.view(slots, "")
	if !all.TCPAvailable || all.Total != maxActivityItems+2 || len(all.Items) != maxActivityItems || all.Items[0].Slot != "a" || all.Items[0].Destination != "example.org:1" {
		t.Fatalf("wrong cap or tie order: %d, %v", all.Total, all.Items[0])
	}
	got := sample.view(slots, "b")
	if got.Total != 2 || len(got.Items) != 2 || got.Items[0].Network != "tcp" || got.Items[0].Flows != 2 || *got.Items[0].Up != 46 || got.Items[0].Down != nil || got.Items[1].Network != "udp" || n != 23 {
		t.Fatalf("filter or counters: %+v", got)
	}
}

func TestActivityReadersShareOnlyAnInFlightSample(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var r activityReader
		calls := 0
		sample := func(ctx context.Context) ([]gateway.Flow, bool) {
			calls++
			time.Sleep(time.Millisecond)
			return nil, ctx.Err() == nil
		}
		ch := make(chan *activityRead, 2)
		start := time.Now()
		for range 2 {
			go func() { ch <- r.read(t.Context(), sample) }()
		}
		first := <-ch
		if first != <-ch || !first.tcp || calls != 1 || r.current != nil {
			t.Fatal("did not release one shared sample")
		}
		if r.read(t.Context(), sample) == first || calls != 2 || time.Since(start) < time.Second {
			t.Fatal("reused or unbounded sample")
		}
	})
}

func TestActivityIsNotCachedAndRejectsUnknownSlots(t *testing.T) {
	h, _ := newPageDaemon(t)
	for path, want := range map[string]int{"api/activity": 200, "api/activity?slot=missing": 400} {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest("GET", DefaultBasePath+path, nil))
		if w.Code != want || w.Header().Get("Cache-Control") != "no-store" {
			t.Errorf("%s: %d, %v", path, w.Code, w.Header())
		}
	}
}
