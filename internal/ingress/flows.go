package ingress

import (
	"cmp"
	"errors"
	"net"
	"slices"
	"sync/atomic"
)

// Flow is one live upstream connection of a listener, as dialed through the core.
type Flow struct {
	Network     string // "tcp" or "udp".
	Destination string // The host:port given to Dial.
	Up          uint64 // Bytes written towards the upstream: a UDP flow's datagram payloads.
	Down        uint64 // Bytes read back from the upstream.
}

// meter counts an upstream connection's bytes. It is what the listener tracks,
// so a flow is listed from track until release or Close.
type meter struct {
	net.Conn
	network, destination string
	up, down             atomic.Uint64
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

// CloseWrite half-closes the upstream when its connection can; otherwise it fails as a missing CloseWrite would.
func (m *meter) CloseWrite() error {
	if cw, ok := m.Conn.(closeWriter); ok {
		return cw.CloseWrite()
	}
	return errors.ErrUnsupported
}

// Flows lists the listener's live upstream connections, ordered by network and
// destination. It keeps no history: a connection leaves the list once released,
// and a closed listener has none.
func (l *Listener) Flows() []Flow {
	l.mu.Lock()
	out := make([]Flow, 0, len(l.open))
	for c := range l.open {
		if m, ok := c.(*meter); ok {
			out = append(out, Flow{Network: m.network, Destination: m.destination, Up: m.up.Load(), Down: m.down.Load()})
		}
	}
	l.mu.Unlock()
	slices.SortFunc(out, func(a, b Flow) int {
		return cmp.Or(cmp.Compare(a.Network, b.Network), cmp.Compare(a.Destination, b.Destination))
	})
	return out
}
