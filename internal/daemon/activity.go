package daemon

import (
	"cmp"
	"context"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"sidegate/internal/domain"
	gateway "sidegate/internal/runtime"
)

// ActivityView is a sample of open flows. No entry survives in the daemon after
// the last concurrent reader leaves. Total counts destinations before the cap.
type ActivityView struct {
	TCPAvailable bool           `json:"tcpAvailable"`
	Total        int            `json:"total"`
	Items        []ActivityItem `json:"items"`
}

type ActivityItem struct {
	Slot        domain.SlotID `json:"slot"`
	Network     string        `json:"network"`
	Destination string        `json:"destination"`
	Flows       int           `json:"flows"`
	Up          *uint64       `json:"up"`
	Down        *uint64       `json:"down"`
}

const maxActivityItems = 256

// Adjacent polls share neither a history nor identifiers for individual sockets.
// Concurrent tabs share one kernel read, with at most one started per second.
type activityReader struct {
	mu      sync.Mutex
	next    time.Time
	current *activityRead
}

type activityRead struct {
	done  chan struct{}
	flows []gateway.Flow
	tcp   bool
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
	a.next = time.Now().Add(time.Second)
	a.mu.Unlock()
	bounded, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
	defer cancel()
	read.flows, read.tcp = sample(bounded)
	return read
}

func (w *web) activity(r *http.Request) (any, *Answer) {
	slot := domain.SlotID(r.URL.Query().Get("slot"))
	view := w.app.Snapshot()
	if slot != "" && !slices.ContainsFunc(view.Slots, func(s SlotView) bool { return s.ID == slot }) {
		return nil, badQuery("Unknown connection.")
	}
	if w.app.worker == nil {
		return ActivityView{Items: []ActivityItem{}}, nil
	}
	sample := w.activityReads.read(r.Context(), w.app.worker.Activity)
	if sample == nil || r.Context().Err() != nil {
		return nil, unavailable()
	}
	return sample.view(w.app.Snapshot().Slots, slot), nil
}

// Sum only known counters. A partial sum would silently understate the traffic.
func addCount(a, b *uint64) *uint64 {
	if a == nil || b == nil {
		return nil
	}
	n := *a + *b
	return &n
}

func (r *activityRead) view(slots []SlotView, filter domain.SlotID) ActivityView {
	visible := make(map[domain.SlotID]bool, len(slots))
	for _, slot := range slots {
		if filter == "" || filter == slot.ID {
			visible[slot.ID] = true
		}
	}
	type key struct {
		slot                 domain.SlotID
		network, destination string
	}
	byKey := map[key]int{}
	out := ActivityView{TCPAvailable: r.tcp, Items: []ActivityItem{}}
	for _, f := range r.flows {
		if !visible[f.Slot] {
			continue
		}
		k := key{f.Slot, f.Network, f.Destination}
		if i, ok := byKey[k]; ok {
			row := &out.Items[i]
			row.Flows++
			row.Up = addCount(row.Up, f.Up)
			row.Down = addCount(row.Down, f.Down)
		} else {
			byKey[k] = len(out.Items)
			out.Items = append(out.Items, ActivityItem{f.Slot, f.Network, f.Destination, 1, f.Up, f.Down})
		}
	}
	// Keep the busiest rows when the gateway has many open connections.
	bytes := func(a ActivityItem) uint64 {
		var n uint64
		if a.Up != nil {
			n += *a.Up
		}
		if a.Down != nil {
			n += *a.Down
		}
		return n
	}
	slices.SortFunc(out.Items, func(a, b ActivityItem) int {
		return cmp.Or(cmp.Compare(bytes(b), bytes(a)), cmp.Compare(a.Slot, b.Slot), strings.Compare(a.Destination, b.Destination), strings.Compare(a.Network, b.Network))
	})
	out.Total = len(out.Items)
	out.Items = out.Items[:min(out.Total, maxActivityItems)]
	return out
}
