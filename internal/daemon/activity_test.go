package daemon

import (
	"context"
	"testing"
	"testing/synctest"
	"time"

	gateway "sidegate/internal/runtime"
)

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
		first, joined := <-ch, <-ch
		if first != joined || !first.tcp || calls != 1 || r.current != nil {
			t.Fatal("did not release one shared sample")
		}
		at := first.sampledAt
		if at.IsZero() || at != start.UTC() || joined.sampledAt != at {
			t.Fatalf("readers did not share the UTC sample start %v", at)
		}
		next := r.read(t.Context(), sample)
		if next == first || calls != 2 || next.sampledAt.Sub(at) < time.Second {
			t.Fatal("reused or unbounded sample")
		}
	})
}
