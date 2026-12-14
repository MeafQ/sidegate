package runtime

import (
	"context"
	"errors"
	"net/netip"
	"path/filepath"
	"slices"
	"sync"
	"syscall"
	"testing"
	"time"

	"sidegate/internal/domain"
	"sidegate/internal/ingress"
	"sidegate/internal/netdiag"
)

type closeCall struct {
	pid          int
	mark         uint32
	peer, client netip.Addr
}

type testFlowDiag struct {
	blocked bool
	err     error
	calls   []closeCall
}

func (d *testFlowDiag) ProbeTCPDestroy() bool { return !d.blocked }

func (d *testFlowDiag) CloseFlows(ctx context.Context, pid int, mark uint32) (int, error) {
	d.calls = append(d.calls, closeCall{pid: pid, mark: mark})
	if d.err != nil {
		return 0, d.err
	}
	return 4, ctx.Err()
}

func (d *testFlowDiag) CloseClientFlows(ctx context.Context, pid int, mark uint32, peer, client netip.Addr) (int, int, error) {
	d.calls = append(d.calls, closeCall{pid, mark, peer, client})
	if d.err != nil {
		return 0, 0, d.err
	}
	return 1, 2, ctx.Err()
}

func TestManualCloseWhileRecording(t *testing.T) {
	r := newCoreRig(t)
	w := r.w
	d := &testFlowDiag{}
	w.diag = d
	w.lockPath = filepath.Join(shortDir(t), "runtime.lock")
	q := &RecordingQueue{Events: make(chan RecordingEvent, 4)}
	if _, err := w.SetRecording(t.Context(), "capture", "slot1", q); err != nil {
		t.Fatal(err)
	}
	spec := w.recording.desired.Load()
	ctx, cancel := context.WithCancel(t.Context())
	goals := make(chan Plan, 1)
	reports := make(chan Report, 8)
	done := make(chan error, 1)
	go func() { done <- w.Run(ctx, goals, reports, nil) }()
	stop := sync.OnceFunc(func() {
		cancel()
		if err := <-done; err != nil {
			t.Error(err)
		}
	})
	defer stop()
	goals <- *r.plan(1, Passage{}, Passage{})
awaitServing:
	for {
		select {
		case got := <-reports:
			if got.Error != "" {
				t.Fatal(got.Error)
			}
			if got.Generation == 1 && r.slot(got, "slot1").Phase == Ready {
				break awaitServing
			}
		case <-time.After(5 * time.Second):
			t.Fatal("no serving report")
		}
	}
	client := netip.MustParseAddr("192.168.1.20")
	got, err := w.CloseSlotFlows(ctx, "slot1", client)
	if want := (CloseFlowsReport{TCPSupported: true, TCPClosed: 1, TCPSkipped: 2}); err != nil || got != want {
		t.Fatalf("client: %+v %v", got, err)
	}
	got, err = w.CloseSlotFlows(ctx, "slot1", netip.Addr{})
	if want := (CloseFlowsReport{TCPSupported: true, TCPClosed: 4, UDPReset: true}); err != nil || got != want {
		t.Fatalf("whole: %+v %v", got, err)
	}
	mark := flowMark(r.slots[0].Allocation)
	if !slices.Equal(d.calls, []closeCall{{r.pid("e1"), mark, netip.MustParseAddr("10.200.0.2"), client}, {pid: r.pid("e1"), mark: mark}}) {
		t.Fatalf("targets: %+v", d.calls)
	}
	if w.recording.desired.Load() != spec || w.CoreEpoch() != "e1" {
		t.Fatal("recording interrupted")
	}
	recordingClient(t, spec.Socket)("capture", "slot1", tlsRecording)
	select {
	case event := <-q.Events:
		if event.Slot != "slot1" {
			t.Fatal(event)
		}
	case <-time.After(time.Second):
		t.Fatal("missing recording event after close")
	}
	stop()
	if len(w.flowsClosed) != 0 || len(r.destroyed) != 0 || r.calls["RemoveInbound"] != 2 || !slices.Contains(r.inbounds(), "s.slot1.tcp.s") || !slices.Contains(r.inbounds(), "s.slot1.udp") {
		t.Fatalf("ops=%v route destroys=%v inbound removals=%d inbounds=%v", w.flowsClosed, r.destroyed, r.calls["RemoveInbound"], r.inbounds())
	}
}

func TestManualCloseScopeAndCapability(t *testing.T) {
	client := netip.MustParseAddr("192.168.1.20")
	r := newCoreRig(t)
	w := r.w
	d := &testFlowDiag{}
	w.diag = d
	if got, err := w.CloseSlotFlows(t.Context(), "idle", client); err != nil || got != (CloseFlowsReport{TCPSupported: true}) {
		t.Fatalf("idle %+v %v", got, err)
	}
	a := domain.HostAllocation()
	host := SlotTarget{Slot: domain.Slot{ID: domain.HostSlotID, Allocation: a}, Selection: domain.Direct()}
	vpn := workerTarget(workerSlot("slot1", 1), domain.Direct(), Passage{})
	vpn.Slot.Allocation.Tunnel = netip.MustParsePrefix("10.70.89.0/30")
	plan := &Plan{slots: []SlotTarget{host, vpn}}
	w.gates.take(plan)
	r.setInbounds("s.gateway.tcp", "s.gateway.udp", "s.slot1.tcp", "s.slot1.udp")
	top := &Topology{Epoch: "e1", CorePID: r.pid("e1"), Slots: map[uint32]domain.SlotID{hostFlowMark: domain.HostSlotID}}
	w.topology.Store(top)
	if _, err := w.CloseSlotFlows(t.Context(), domain.HostSlotID, client); !errors.Is(err, ErrInvalidClientTarget) {
		t.Fatal(err)
	}
	if got, err := w.closeSlotFlows(t.Context(), "slot1", client); err != nil || got != (CloseFlowsReport{TCPSupported: true}) || len(d.calls) != 0 {
		t.Fatalf("unserved %+v %v", got, err)
	}
	if got, err := w.closeSlotFlows(t.Context(), domain.HostSlotID, netip.Addr{}); err != nil || got != (CloseFlowsReport{TCPClosed: 4, UDPReset: true, TCPSupported: true}) || !slices.Equal(d.calls, []closeCall{{pid: r.pid("e1"), mark: hostFlowMark}}) {
		t.Fatalf("host %+v %v calls=%v", got, err, d.calls)
	}
	mark := flowMark(vpn.Slot.Allocation)
	top.Slots[mark] = "slot1"
	if got, err := w.closeSlotFlows(t.Context(), "slot1", client); err != nil || got.TCPClosed != 1 || got.UDPReset || d.calls[1].peer.String() != "10.70.89.2" {
		t.Fatalf("peer %+v %v calls=%v", got, err, d.calls)
	}
	for _, failure := range []error{netdiag.ErrUnsupported, syscall.EACCES, syscall.EPERM} {
		d.err = failure
		if got, err := w.closeSlotFlows(t.Context(), "slot1", netip.Addr{}); err != nil || got != (CloseFlowsReport{UDPReset: true}) {
			t.Fatalf("unsupported %+v %v", got, err)
		}
	}
	d.blocked = true
	if got, err := w.closeSlotFlows(t.Context(), "slot1", netip.Addr{}); err != nil || got != (CloseFlowsReport{UDPReset: true}) || len(d.calls) != 5 || w.TCPDestroyAvailable() {
		t.Fatalf("cached %+v %v calls=%v", got, err, d.calls)
	}
	d.blocked = false
	d.err = context.DeadlineExceeded
	if _, err := w.closeSlotFlows(t.Context(), "slot1", client); !errors.Is(err, d.err) || len(d.calls) != 6 || len(w.flowsClosed) != 0 {
		t.Fatalf("retry %+v %v", d.calls, err)
	}
	r.setStart("e2")
	if got, err := w.closeSlotFlows(t.Context(), "slot1", netip.Addr{}); err != nil || got != (CloseFlowsReport{TCPSupported: true}) || len(d.calls) != 6 {
		t.Fatalf("stale epoch %+v %v", got, err)
	}
}

func TestManualCloseLAN(t *testing.T) {
	w, _ := closeRig(t)
	client := netip.MustParseAddr("192.168.1.20")
	slot := lanSlot("lan", 10, 1080, "")
	plan := &Plan{slots: []SlotTarget{lanTarget(slot, domain.Direct())}}
	w.gates.take(plan)
	one := ingress.Flow{ClientIP: client.String()}
	other := ingress.Flow{ClientIP: client.Next().String()}
	l := &fakeListener{sessions: []ingress.Flow{one, other, one}}
	w.gates.listeners = map[string]listening{gateName(slot.Allocation): {slot: slot.ID, ingress: slot.Allocation.Ingress, l: l}}
	closeLAN := func(ip netip.Addr, want int) {
		t.Helper()
		got, err := w.closeSlotFlows(t.Context(), slot.ID, ip)
		if err != nil || got != (CloseFlowsReport{TCPSupported: true, LANClosed: want}) || l.closed() != 0 {
			t.Fatalf("close %+v %v", got, err)
		}
	}
	closeLAN(client, 2)
	if !slices.Equal(l.Flows(), []ingress.Flow{other}) {
		t.Fatalf("survivor %+v", l.Flows())
	}
	closeLAN(netip.Addr{}, 1)
	w.gates.listeners = nil
	closeLAN(netip.Addr{}, 0)
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := w.CloseSlotFlows(ctx, slot.ID, client); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
}
