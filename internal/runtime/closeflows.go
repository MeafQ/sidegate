package runtime

import (
	"context"
	"errors"
	"net/netip"
	"syscall"
	"time"

	"sidegate/internal/domain"
	"sidegate/internal/netdiag"
)

// CloseFlowsReport describes one manual close. A skipped TCP socket could
// not be attributed to a client. A known different client is out of scope.
type CloseFlowsReport struct {
	TCPClosed    int
	TCPSkipped   int
	TCPSupported bool
	UDPReset     bool
	LANClosed    int
}

var ErrInvalidClientTarget = errors.New("gateway traffic has no LAN client")

type flowDiagnostics interface {
	ProbeTCPDestroy() bool
	CloseFlows(context.Context, int, uint32) (int, error)
	CloseClientFlows(context.Context, int, uint32, netip.Addr, netip.Addr) (int, int, error)
}

// TCPDestroyAvailable reports whether transparent TCP closes can be attempted.
// LAN sessions are local and independent of this capability.
func (w *Worker) TCPDestroyAvailable() bool {
	return w.diag != nil && w.diag.ProbeTCPDestroy()
}

type closeRequest struct {
	ctx      context.Context
	slot     domain.SlotID
	clientIP netip.Addr
	reply    chan closeResult
}

type closeResult struct {
	report CloseFlowsReport
	err    error
}

// CloseSlotFlows runs once between passes. The deadline covers waiting for
// the actor too. An abandoned request can never queue a later close.
func (w *Worker) CloseSlotFlows(ctx context.Context, slot domain.SlotID, clientIP netip.Addr) (CloseFlowsReport, error) {
	if slot == domain.HostSlotID && clientIP.IsValid() {
		return CloseFlowsReport{}, ErrInvalidClientTarget
	}
	if err := ctx.Err(); err != nil {
		return CloseFlowsReport{}, err
	}
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	if w.gates.newest() == nil {
		return CloseFlowsReport{TCPSupported: w.TCPDestroyAvailable()}, ctx.Err()
	}
	reply := make(chan closeResult, 1)
	select {
	case w.closeRequests <- closeRequest{ctx, slot, clientIP, reply}:
	case <-ctx.Done():
		return CloseFlowsReport{}, ctx.Err()
	}
	select {
	case result := <-reply:
		return result.report, result.err
	case <-ctx.Done():
		return CloseFlowsReport{}, ctx.Err()
	}
}

// Only the actor touches corePass. Manual closes never consume or create
// route-change operations and leave the recording hooks and rules in place.
func (w *Worker) closeSlotFlows(ctx context.Context, slot domain.SlotID, clientIP netip.Addr) (CloseFlowsReport, error) {
	var report CloseFlowsReport
	if err := ctx.Err(); err != nil {
		return report, err
	}
	plan := w.gates.newest()
	target, found := plan.target(slot)
	a := target.Slot.Allocation
	if a.IsHost() && clientIP.IsValid() {
		return report, ErrInvalidClientTarget
	}
	if a.IsListener() {
		report.TCPSupported = true
		w.gates.mu.Lock()
		l := w.gates.listeners[gateName(a)]
		w.gates.mu.Unlock()
		if target.closed() || l.slot != slot || l.l == nil || !l.l.Alive() {
			return report, nil
		}
		if err := ctx.Err(); err != nil {
			return report, err
		}
		if clientIP.IsValid() {
			report.LANClosed = l.l.CloseClient(clientIP.Unmap())
		} else {
			report.LANClosed = l.l.CloseSessions()
		}
		return report, nil
	}

	report.TCPSupported = w.TCPDestroyAvailable()
	if clientIP.IsValid() && !report.TCPSupported {
		return report, nil
	}
	top := w.currentTopology()
	mark := flowMark(a)
	if !found || target.closed() || top.CorePID <= 0 || top.Slots[mark] != slot || top.Generation != plan.generation {
		return report, nil
	}
	c := w.corePass()
	epoch, err := c.start(ctx)
	if err != nil {
		return report, err
	}
	if epoch == "" || epoch != top.Epoch || plan != w.gates.newest() {
		return report, nil
	}

	var udpErr error
	if !clientIP.IsValid() {
		in := coreSlot{ID: slot, Port: a.TPROXYPort, Mark: mark}
		udpErr = c.relisten(ctx, in, &epoch)
		report.UDPReset = udpErr == nil
		// Recheck the written inbound on the next pass, including a
		// removal whose add was interrupted by cancellation.
		w.nudge()
	}
	if !report.TCPSupported {
		return report, udpErr
	}
	if clientIP.IsValid() {
		// The peer uses the second host of the allocated /30. The
		// tunnel can differ from the ordinal when networks overlap.
		peer := a.Tunnel.Addr().Next().Next()
		if !peer.Is4() || !a.Tunnel.Contains(peer) {
			return report, errors.New("invalid tunnel peer")
		}
		report.TCPClosed, report.TCPSkipped, err = w.diag.CloseClientFlows(ctx, top.CorePID, mark, peer, clientIP)
	} else {
		report.TCPClosed, err = w.diag.CloseFlows(ctx, top.CorePID, mark)
	}
	if errors.Is(err, netdiag.ErrUnsupported) || errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.EACCES) {
		report.TCPSupported = false
		err = nil
	}
	return report, errors.Join(udpErr, err)
}
