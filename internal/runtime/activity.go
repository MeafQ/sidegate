package runtime

import (
	"context"
	"fmt"
	"maps"
	"strconv"

	"sidegate/internal/domain"
	"sidegate/internal/ingress"
	"sidegate/internal/netdiag"
)

// Flow is one live flow of a slot as it stands now: its network, "tcp" or "udp", and the destination it
// was sent to as ip:port or, a LAN proxy's, as the host:port its client asked for. Up is what the client
// sent and Down what it was sent; either is nil where the kernel doesn't say.
type Flow struct {
	MeterID     uint64 `json:"-"` // LAN upstream only, for session-relative recorder counters.
	Identity    string `json:"-"` // Private input to the activity group's continuity token.
	Slot        domain.SlotID
	Network     string
	Destination string
	Up, Down    *uint64
}

// activityReads is what Activity reads the kernel with. Tests replace it.
type activityReads struct {
	dump  func(ctx context.Context, families []uint8) ([]netdiag.TCPSocket, error)
	owned func(pid int) (map[uint32]bool, error)
}

var kernelActivity = activityReads{dump: netdiag.DumpLiveTCP, owned: netdiag.CoreSockets}

// Activity samples open listener sessions and the core's accepted TCP sockets.
// tcpAvailable is false if the kernel read failed or any slot could not be
// identified. Keep independently attributable flows even during a transition.
func (w *Worker) Activity(ctx context.Context) (flows []Flow, tcpAvailable bool) {
	flows = w.gates.flows()
	core, ok := w.acceptedFlows(ctx)
	return append(flows, core...), ok
}

// acceptedFlows is the core's accepted TCP sockets of each slot the published topology maps a mark to.
// A socket is a slot's only if the core's process holds it and it carries that slot's flowMark, which
// the core's outbounds never do; a listener's own socket isn't established, so the dump leaves it out.
// Its local address is where TPROXY says it was sent. Only that end is shown.
func (w *Worker) acceptedFlows(ctx context.Context) ([]Flow, bool) {
	before := w.topology.Load()
	if before == nil || before.CorePID <= 0 || ctx.Err() != nil {
		return nil, false
	}
	reads := w.activity
	owned, err := reads.owned(before.CorePID)
	if err != nil || ctx.Err() != nil {
		return nil, false
	}
	sockets, err := reads.dump(ctx, []uint8{netdiag.AFInet, netdiag.AFInet6})
	if err != nil || ctx.Err() != nil {
		return nil, false
	}
	if after := w.topology.Load(); after == nil || !sameSlots(*before, *after) {
		return nil, false
	}
	var flows []Flow
	complete := true
	for _, s := range sockets {
		if !owned[s.Inode] {
			continue
		}
		delete(owned, s.Inode) // Each inode contributes at most once per sample.
		if !s.Marked {
			return nil, false // The kernel holds back marks from this reader, so no socket names its slot.
		}
		slot, ok := before.Slots[s.Mark]
		local := s.Local.Addr()
		if !ok && s.Mark > tproxyMark && s.Mark <= hostFlowMark {
			// An inbound may still have open sockets during a change, before
			// readback can confirm which slot now owns the mark.
			complete = false
		}
		if !ok || !local.IsValid() || local.IsLoopback() || local.IsUnspecified() {
			continue
		}
		identity := fmt.Sprintf("tcp:%s:%d:%x", before.Epoch, s.Inode, s.Cookie)
		if s.Cookie == [8]byte{} {
			identity += fmt.Sprintf(":%s:%s", s.Local, s.Remote)
		}
		flows = append(flows, Flow{
			Identity: identity, Slot: slot, Network: "tcp", Destination: s.Local.String(),
			Up: s.BytesReceived, Down: s.BytesAcked,
		})
	}
	return flows, complete
}

// sameSlots says a and b attribute a socket alike: one core start, one process, one mark per slot.
func sameSlots(a, b Topology) bool {
	return a.Epoch == b.Epoch && a.CorePID == b.CorePID && maps.Equal(a.Slots, b.Slots)
}

// flows is every LAN listener's sessions, each by its slot. The listeners are copied under mu and asked
// outside it.
func (g *gates) flows() []Flow {
	g.mu.Lock()
	held := make([]listening, 0, len(g.listeners))
	for _, l := range g.listeners {
		held = append(held, l)
	}
	g.mu.Unlock()
	var out []Flow
	for _, l := range held {
		for _, f := range l.l.Flows() {
			out = append(out, lanFlow(l.slot, f))
		}
	}
	return out
}

func lanFlow(slot domain.SlotID, f ingress.Flow) Flow {
	up, down := f.Up, f.Down
	return Flow{
		MeterID:  f.ID,
		Identity: "lan:" + string(slot) + ":" + strconv.FormatUint(f.ID, 10),
		Slot:     slot, Network: f.Network, Destination: f.Destination, Up: &up, Down: &down,
	}
}
