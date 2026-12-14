package daemon

import (
	"context"
	"sync"
	"time"

	gateway "sidegate/internal/runtime"
)

// Concurrent tabs share one kernel read, with at most one started per second.
type activityReader struct {
	mu      sync.Mutex
	next    time.Time
	current *activityRead
}

type activityRead struct {
	done      chan struct{}
	sampledAt time.Time
	flows     []gateway.Flow
	tcp       bool
}

func (a *activityReader) read(ctx context.Context, sample func(context.Context) ([]gateway.Flow, bool)) *activityRead {
	a.mu.Lock()
	if pending := a.current; pending != nil {
		a.mu.Unlock()
		select {
		case <-pending.done:
			return pending
		case <-ctx.Done():
			return nil
		}
	}
	read := &activityRead{done: make(chan struct{})}
	a.current = read
	delay := time.Until(a.next)
	a.mu.Unlock()
	defer func() {
		a.mu.Lock()
		a.current = nil
		close(read.done)
		a.mu.Unlock()
	}()
	// A tab closing must not cancel a sample another tab joined.
	if delay > 0 {
		time.Sleep(delay)
	}
	a.mu.Lock()
	start := time.Now()
	a.next = start.Add(time.Second)
	read.sampledAt = start.UTC()
	a.mu.Unlock()
	bounded, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
	defer cancel()
	read.flows, read.tcp = sample(bounded)
	return read
}
