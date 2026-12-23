package ingress

import (
	"cmp"
	"net"
	"slices"
	"sync/atomic"
	"time"

	"sidegate/internal/domain"
)

// Flow is one live upstream connection of a listener, as dialed through the core.
type Flow struct {
	ID          uint64 `json:"-"` // Unique for the lifetime of this upstream connection.
	ClientIP    string // The LAN peer, empty when unknown.
	Network     string // "tcp" or "udp".
	Destination string // The host:port given to Dial.
	Up          uint64 // Bytes written towards the upstream: a UDP flow's datagram payloads.
	Down        uint64 // Bytes read back from the upstream.
}

// FlowEvent reports an open, a name observed after it (OriginalDestination set), or a close.
// Name events keep the meter ID and never change the upstream dial target. A name the
// exit was picked by comes with the open instead, in Asked. The terminal event follows
// both directions of I/O, even on a forced shutdown.
type FlowEvent struct {
	Flow
	Slot                          domain.SlotID
	OriginalDestination, Protocol string
	Asked                         string         // The host:port a client asked for at Destination, an address, known before the dial.
	Rule                          *domain.RuleID // The rule the listener dialed for, nil where the core chooses.
	At                            time.Time
	Closed                        bool
}

// FlowEvents is shared by a worker's listeners, including ones bound while a
// recording is in progress. A sink must return promptly and can run concurrently.
// So must OnDrop, set before the first listener opens: it hears of each thing a
// limit dropped, in the plural.
type FlowEvents struct {
	sink   atomic.Pointer[flowSink]
	OnDrop func(slot domain.SlotID, what string)
}

func (l *Listener) dropped(what string) {
	if l.events.OnDrop != nil {
		l.events.OnDrop(l.slot, what)
	}
}

type flowSink struct {
	scope      domain.SlotID
	send       func(FlowEvent)
	generation uint64
}

var nextSinkID atomic.Uint64

func (e *FlowEvents) SetSink(scope domain.SlotID, sink func(FlowEvent)) {
	if sink == nil {
		e.sink.Store(nil)
	} else {
		e.sink.Store(&flowSink{scope, sink, nextSinkID.Add(1)})
	}
}

var nextMeterID atomic.Uint64

// meter counts an upstream connection's bytes. It is what the listener tracks,
// so a flow is listed from track until release or Close.
type meter struct {
	net.Conn
	id                             uint64 // Assigned on first observation under the listener lock.
	clientIP, network, destination string
	asked, protocol                string // As FlowEvent's Asked and Protocol.
	rule                           *domain.RuleID
	up, down                       atomic.Uint64
	observe                        *uploadObserver // Owned solely by the Smart DNS upload loop.
}

func (m *meter) Read(p []byte) (int, error) {
	n, err := m.Conn.Read(p)
	m.down.Add(uint64(n))
	return n, err
}

func (m *meter) Write(p []byte) (int, error) {
	n, err := m.Conn.Write(p)
	m.up.Add(uint64(n))
	return n, err
}

// snapshot runs under the listener lock. Without a reader or a sink even
// assigning the meter an identity costs nothing.
func (m *meter) snapshot() Flow {
	if m.id == 0 {
		m.id = nextMeterID.Add(1)
	}
	return Flow{ID: m.id, ClientIP: m.clientIP, Network: m.network, Destination: m.destination, Up: m.up.Load(), Down: m.down.Load()}
}

// Flows lists the listener's live upstream connections, ordered by network and
// destination. It keeps no history: a connection leaves the list once released,
// and a closed listener has none.
func (l *Listener) Flows() []Flow {
	l.mu.Lock()
	out := make([]Flow, 0, len(l.open))
	for c := range l.open {
		if m, ok := c.(*meter); ok {
			out = append(out, m.snapshot())
		}
	}
	l.mu.Unlock()
	slices.SortFunc(out, func(a, b Flow) int {
		return cmp.Or(cmp.Compare(a.Network, b.Network), cmp.Compare(a.Destination, b.Destination))
	})
	return out
}
