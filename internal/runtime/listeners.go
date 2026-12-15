package runtime

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"net/netip"
	"slices"
	"strings"
	"syscall"

	"sidegate/internal/domain"
	"sidegate/internal/ingress"
)

// A LAN slot's gate is a listener of this process on the slot's Ingress, whose every session dials the
// slot's route in the core over a socket of its own in the core's directory. The core holds no public
// listener. The gate needs no kernel plumbing, so a pass opens it once the core's guards read back and
// the core reads back serving the slot as planned, and it binds outside the gate lock: a close that
// comes between the bind and the install voids the install.

// listenerPrefix begins a LAN slot's gate name, as gateName gives it.
const listenerPrefix = "lan"

func listenerGate(gate string) bool { return strings.HasPrefix(gate, listenerPrefix) }

// The codes a LAN slot reports while its listener can't bind. Each costs that slot alone.
const (
	ErrorCodePortBusy       = "port_busy"
	ErrorCodeInterfaceDown  = "interface_down"
	ErrorCodeListenerFailed = "listener_failed"
)

// bindCode names why a bind failed.
func bindCode(err error) string {
	switch {
	case errors.Is(err, syscall.EADDRINUSE):
		return ErrorCodePortBusy
	case errors.Is(err, ingress.ErrInterfaceDown):
		return ErrorCodeInterfaceDown
	}
	return ErrorCodeListenerFailed
}

// socketListener is a bound LAN listener. Close ends it and every session it holds; Alive says it still
// accepts; Flows is each session it holds now.
type socketListener interface {
	Close() error
	CloseClient(netip.Addr) int
	CloseSessions() int
	Alive() bool
	Flows() []ingress.Flow
}

// listening is a LAN gate's listener and what it was bound for: its slot, and its Ingress, which names
// its password by reference alone.
type listening struct {
	slot    domain.SlotID
	ingress domain.Ingress
	l       socketListener
}

type ListenerBridgeStatus struct {
	Bridge    string
	Addresses []netip.Addr
	Ready     bool
	ErrorCode string
}

type lanListener interface {
	socketListener
	Sync([]ingress.BridgeConfig) []ingress.BridgeStatus
	Status() []ingress.BridgeStatus
}

type listenFunc func(domain.Ingress, []ingress.BridgeConfig, domain.Secret, domain.SlotID) (lanListener, error)

func bindsListeners(sockets string, events *ingress.FlowEvents) listenFunc {
	return func(in domain.Ingress, bridges []ingress.BridgeConfig, password domain.Secret, slot domain.SlotID) (lanListener, error) {
		l, _, err := events.Open(slot, in, bridges, password, listenerDial(sockets, slot))
		if err != nil {
			return nil, err
		}
		return l, nil
	}
}

func (g *gates) lan(gate string) lanListener {
	g.mu.Lock()
	defer g.mu.Unlock()
	l, _ := g.listeners[gate].l.(lanListener)
	return l
}

// A partially bound gate serves traffic. Only a total outage belongs on the slot.
func (w *Worker) listenerStatus(t SlotTarget) ([]ListenerBridgeStatus, bool, string) {
	var out []ListenerBridgeStatus
	code := w.unbound[t.Slot.ID]
	if l := w.gates.lan(gateName(t.Slot.Allocation)); l != nil {
		anyBound := false
		for _, s := range l.Status() {
			row := ListenerBridgeStatus{Bridge: s.Bridge, Addresses: s.Addresses, Ready: s.Bound}
			if s.Bound {
				anyBound = true
			} else {
				row.ErrorCode = bindCode(s.Err)
				if code == "" {
					code = row.ErrorCode
				}
			}
			out = append(out, row)
		}
		if anyBound {
			return out, true, ""
		}
	} else {
		for _, b := range t.Bridges {
			out = append(out, ListenerBridgeStatus{Bridge: b.Bridge, Addresses: slices.Clone(b.Addresses), ErrorCode: code})
		}
	}
	return out, false, code
}

// holds says gate holds a listener, accepting or not.
func (g *gates) holds(gate string) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	_, held := g.listeners[gate]
	return held
}

// listening reports a gate with at least one working child socket.
func (g *gates) listening(gate string) bool {
	l := g.lan(gate)
	return l != nil && slices.ContainsFunc(l.Status(), func(s ingress.BridgeStatus) bool { return s.Bound })
}

// closeListener takes gate's listener out of the gates, if it holds one, and counts the close either
// way, so no opening that bound before it installs after it. The listener's Close, which ends every
// session it holds but can wait on their handlers, is release's, once mu is let go. mu is held.
func (g *gates) closeListener(gate string) bool {
	if g.lapses == nil {
		g.lapses = map[string]uint64{}
	}
	g.lapses[gate]++
	l, held := g.listeners[gate]
	if held {
		delete(g.listeners, gate)
		g.detached = append(g.detached, l.l)
	}
	return held
}

// release closes every listener closeListener took out, with mu let go. Each caller that can close one
// releases before it returns, so none outlives the close that took it out by more than that caller.
func (g *gates) release() error {
	g.mu.Lock()
	detached := g.detached
	g.detached = nil
	g.mu.Unlock()
	var errs []error
	for _, l := range detached {
		errs = append(errs, l.Close())
	}
	return errors.Join(errs...)
}

// retainListeners closes every listener the newest plan doesn't hold as it was bound: one whose slot the
// plan no longer has at that gate, or has on another Ingress or password. It returns the gates it closed.
// mu is held.
func (g *gates) retainListeners() []string {
	var closed []string
	for _, gate := range slices.Sorted(maps.Keys(g.listeners)) {
		// A Smart DNS relay shares activity accounting. Its teardown waits for DNS fail-open.
		if g.listeners[gate].ingress.Kind == domain.IngressSmartDNS {
			continue
		}
		if g.plan == nil || !g.plan.binds(gate, g.listeners[gate]) {
			g.closeListener(gate)
			closed = append(closed, gate)
		}
	}
	return closed
}

// sameListenerConfig says a and b can share one live Listener via Sync without
// closing healthy bridges: only the selected bridge list differs.
func sameListenerConfig(a, b domain.Ingress) bool {
	a.Interfaces, b.Interfaces = "", ""
	return a == b
}

// binds says the plan holds l's slot at gate, on the listener configuration l was bound for.
func (p Plan) binds(gate string, l listening) bool {
	t, ok := p.target(l.slot)
	return ok && gateName(t.Slot.Allocation) == gate && sameListenerConfig(t.Slot.Allocation.Ingress, l.ingress)
}

func (g *gates) updateIngress(gate string, in domain.Ingress) {
	g.mu.Lock()
	if l, held := g.listeners[gate]; held {
		l.ingress = in
		g.listeners[gate] = l
	}
	g.mu.Unlock()
}

// retain is a pass's retainListeners.
func (g *gates) retain() ([]string, error) {
	g.mu.Lock()
	closed := g.retainListeners()
	g.mu.Unlock()
	return closed, g.release()
}

// reserve is a listener opening's first step: how many closes gate has had, which its install must still
// find.
func (g *gates) reserve(gate string) uint64 {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.lapses[gate]
}

// install is a listener opening's last step, once bound: it keeps l at its slot's gate only while planned
// is the newest plan and lets the slot be up on shown, no close came since reserve gave lapse, and the
// gate holds none. Else it says why, and the opening closes l.
func (g *gates) install(planned *Plan, shown slotShown, lapse uint64, l listening) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	if err := g.refuses(planned, l.slot, shown); err != nil {
		return err
	}
	t, _ := planned.target(l.slot)
	gate := gateName(t.Slot.Allocation)
	if _, held := g.listeners[gate]; held || g.lapses[gate] != lapse {
		return fmt.Errorf("listener %s closed while it bound", gate)
	}
	if g.listeners == nil {
		g.listeners = map[string]listening{}
	}
	g.listeners[gate] = l
	return nil
}

// closeListeners ends every listener, as the Worker stops.
func (g *gates) closeListeners() {
	g.mu.Lock()
	for gate := range g.listeners {
		g.closeListener(gate)
	}
	g.mu.Unlock()
	_ = g.release()
}

// keepListeners closes, before repair, every listener the pass may not keep: one the newest plan doesn't
// hold as it was bound, and a LAN slot's whose gate keep refuses.
func (w *Worker) keepListeners(plan Plan, keep func(SlotTarget) bool) ([]string, []error) {
	var steps []string
	var errs []error
	closed, err := w.gates.retain()
	errs = append(errs, err)
	for _, gate := range closed {
		steps = append(steps, "listener down "+gate)
	}
	for _, t := range plan.slots {
		if a := t.Slot.Allocation; a.IsListener() && w.gates.holds(gateName(a)) && !keep(t) {
			changed, err := w.gates.close(gateName(a))
			errs = append(errs, err)
			if changed {
				steps = append(steps, "listener down "+gateName(a))
			}
		}
	}
	return steps, errs
}

// openListeners sets each LAN slot's listener as open decides after repair: closed where it may not be
// up, and bound through confirm where it may and isn't. A bind that fails costs its slot alone, which
// reports why until a bind lands or its gate is no longer to open; only a failure it can't name is a
// problem of the pass.
func (w *Worker) openListeners(ctx context.Context, planned *Plan, open func(SlotTarget) bool, confirm confirmFunc) ([]string, []error) {
	var steps []string
	var errs []error
	lan := map[domain.SlotID]bool{}
	for _, t := range planned.slots {
		a := t.Slot.Allocation
		if !a.IsListener() {
			continue
		}
		id, gate := t.Slot.ID, gateName(a)
		lan[id] = true
		if !open(t) {
			delete(w.unbound, id)
			changed, err := w.gates.close(gate)
			errs = append(errs, err)
			if changed {
				steps = append(steps, "listener down "+gate)
			}
			continue
		}
		if l := w.gates.lan(gate); l != nil {
			if planned == w.gates.newest() {
				l.Sync(bridgeConfigs(t.Bridges))
				w.gates.updateIngress(gate, t.Slot.Allocation.Ingress)
			}
			delete(w.unbound, id)
			continue
		}
		code, err := w.openListener(ctx, planned, t, confirm)
		switch {
		case code != "":
			w.unbound[id] = code
			if code == ErrorCodeListenerFailed {
				errs = append(errs, err)
			}
		case err != nil:
			errs = append(errs, err)
		default:
			delete(w.unbound, id)
			if w.gates.listening(gate) {
				steps = append(steps, fmt.Sprintf("listener up %s slot=%s", gate, id))
			}
		}
	}
	maps.DeleteFunc(w.unbound, func(id domain.SlotID, _ string) bool { return !lan[id] })
	return steps, errs
}

// openListener opens t's listener for planned: it confirms the core still serves the slot as planned,
// binds outside the gate lock, and installs the listener only if nothing closed the gate meanwhile. A
// bind that fails returns its code with its error.
func (w *Worker) openListener(ctx context.Context, planned *Plan, t SlotTarget, confirm confirmFunc) (string, error) {
	id, in := t.Slot.ID, t.Slot.Allocation.Ingress
	gate := gateName(t.Slot.Allocation)
	lapse := w.gates.reserve(gate)
	shown, err := confirm(ctx, id)
	if err != nil {
		return "", err
	}
	l, err := w.gates.listen(in, bridgeConfigs(t.Bridges), t.Password, id)
	if err != nil {
		return bindCode(err), fmt.Errorf("listener %s of %s: %w", gate, id, err)
	}
	if err := w.gates.install(planned, shown, lapse, listening{slot: id, ingress: in, l: l}); err != nil {
		return "", errors.Join(err, l.Close())
	}
	w.backoff.gated(id, w.gates.listening(gate))
	return "", nil
}

// closeSessions is closeFlows' turn at LAN slot id, whose gate is gate: its operations that land, on the
// claim shown says stands and on its listener's holding none, end every session the listener holds by
// closing it. One it doesn't hold has no session, so its operations are spent with nothing to close.
func (w *Worker) closeSessions(id domain.SlotID, gate string, shown bool, landed func(shown, ended bool) []domain.EventID,
	steps []string, errs []error) ([]string, []error) {
	held := w.gates.holds(gate)
	ops := w.dueCloses(id, landed(shown, !held))
	if len(ops) == 0 {
		return steps, errs
	}
	var names []string
	for _, op := range ops {
		names = append(names, string(op))
	}
	named := strings.Join(names, ",")
	var err error
	if held {
		_, err = w.gates.close(gate)
		steps = append(steps, fmt.Sprintf("closed sessions slot=%s op=%s listener=%s", id, named, gate))
	}
	w.triedClose(id, ops, err == nil, err == nil)
	if err != nil {
		errs = append(errs, fmt.Errorf("close sessions of %s for %s: %w", id, named, err))
	}
	return steps, errs
}
