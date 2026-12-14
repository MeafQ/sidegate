package daemon

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"net/netip"
	"slices"

	"sidegate/internal/domain"
	gateway "sidegate/internal/runtime"
)

// closesFlows says what each reason does to a slot's open connections. A move forced on the slot or
// asked for by the owner ends them, so apps reconnect on the path it left for. An optional move or a
// new credential for the same server lets them drain. Lab step closeflows proves each kind of row.
var closesFlows = map[domain.Reason]bool{
	domain.ExitChanged:    true,
	domain.FailureMove:    true,
	domain.SlownessMove:   true,
	domain.UDPMove:        true,
	domain.ServerLeftFeed: true,
	domain.RefusedByCore:  true,

	domain.ImprovementMove:  false,
	domain.InitialSelection: false,
	domain.Recovery:         false,
	domain.RevisionChanged:  false,
}

// switchCloses adds the one case a reason can't state: a closure leaves nowhere for a flow to go,
// whichever reason took the slot there.
func switchCloses(s domain.Switch) bool {
	_, down := s.To.Down()
	return down || closesFlows[s.Reason]
}

// closeOwed is the operation whose flows the route must still end, or "": its pending switch's when that
// switch ends flows, or else the one the route owes, until the runtime reports it attempted. The plan names
// it, and the Worker attempts each once in its life.
func closeOwed(r routeState, pending *domain.Switch) domain.EventID {
	owed := r.Owes
	if pending != nil && switchCloses(*pending) {
		owed = pending.ID
	}
	if owed == r.Closed {
		return ""
	}
	return owed
}

// switched is the route as switch e replaces pending. A switch that ends flows covers any close owed before
// it, and one that ends none keeps what is still owed, so a move that supersedes one owing a close still
// pays it.
func (r routeState) switched(pending *domain.Switch, e domain.Switch) routeState {
	owed := closeOwed(r, pending)
	r.Owes = ""
	if !switchCloses(e) {
		r.Owes = owed
	}
	return r
}

// acknowledged is the route once a report names flowsClosed as the closes its Worker attempted. Only
// the close owed is news: a fresh Worker names none, and its first report must not undo an attempt the
// route already holds.
func (r routeState) acknowledged(pending *domain.Switch, flowsClosed []domain.EventID) routeState {
	if owed := closeOwed(r, pending); owed != "" && slices.Contains(flowsClosed, owed) {
		r.Closed = owed
	}
	return r
}

// landed is the route as pending lands: a close not yet reported attempted stays owed.
func (r routeState) landed(pending domain.Switch) routeState {
	r.Owes = closeOwed(r, &pending)
	return r
}

// routingOwed is the closes of the slot's rules the plan names: its last change of them, until the runtime
// reports it attempted. A change covers one owed before it, since each ends every flow of the slot.
func (r slotRow) routingOwed() []domain.EventID {
	if r.RoutingOp == r.RoutingClosed {
		return nil
	}
	return []domain.EventID{r.RoutingOp}
}

// routingAcknowledged is the row once a report names flowsClosed, as acknowledged is of a route.
func (r slotRow) routingAcknowledged(flowsClosed []domain.EventID) slotRow {
	if r.RoutingOp != "" && slices.Contains(flowsClosed, r.RoutingOp) {
		r.RoutingClosed = r.RoutingOp
	}
	return r
}

// pendingOf is the switch the route's readback hasn't shown yet, or nil.
func (s *durableState) pendingOf(route domain.RouteKey) *domain.Switch {
	if p, ok := s.pending[route]; ok {
		return &p
	}
	return nil
}

type CloseFlowsView struct {
	TCPClosed    int  `json:"tcpClosed"`
	TCPSkipped   int  `json:"tcpSkipped"`
	TCPSupported bool `json:"tcpSupported"`
	UDPReset     bool `json:"udpReset"`
	LANClosed    int  `json:"lanClosed"`
}

// Only an empty object means the whole slot. Read the key explicitly so
// duplicate, misspelled or null client fields cannot change the target.
func closeTarget(body []byte) (netip.Addr, *Answer) {
	var zero netip.Addr
	d := json.NewDecoder(bytes.NewReader(body))
	if token, err := d.Token(); err != nil || token != json.Delim('{') || !json.Valid(body) {
		return zero, malformed()
	}
	if !d.More() {
		return zero, nil
	}
	key, err := d.Token()
	var text string
	if err != nil || key != "clientIP" || d.Decode(&text) != nil || text == "" || d.More() {
		return zero, malformed()
	}
	ip, err := netip.ParseAddr(text)
	if err != nil || !ip.Is4() || ip.IsUnspecified() || ip.IsLoopback() || ip.String() != text {
		return zero, badQuery("Use the client's IPv4 address.")
	}
	return ip, nil
}

// Closing live sessions has no durable command, receipt or recorder state.
func (w *web) closeFlows(req *http.Request, body []byte) (any, *Answer) {
	ip, refused := closeTarget(body)
	if refused != nil {
		return nil, refused
	}
	slot := domain.SlotID(req.PathValue("id"))
	if slot == hostSlotID && ip.IsValid() {
		return nil, badQuery("UniFi OS traffic has no LAN client.")
	}
	if !slices.ContainsFunc(w.app.Snapshot().Slots, func(v SlotView) bool { return v.ID == slot }) {
		return nil, webRefusal(http.StatusNotFound, string(KindNotFound), RefusedSlotGone, "That slot is gone.")
	}
	worker := w.app.recordings.worker
	if worker == nil {
		return nil, unavailable()
	}
	report, err := worker.CloseSlotFlows(req.Context(), slot, ip)
	if errors.Is(err, gateway.ErrInvalidClientTarget) {
		return nil, badQuery("UniFi OS traffic has no LAN client.")
	}
	if err != nil {
		return nil, unavailable()
	}
	return CloseFlowsView(report), nil
}
