package runtime

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"sidegate/internal/domain"
	"sidegate/internal/ingress"
	"sidegate/internal/netdiag"
)

// RecordingSpec belongs only to the live routing table.
type RecordingSpec struct {
	Socket, Generation string
	Scope              domain.SlotID
}

func (s *RecordingSpec) includes(slot domain.SlotID) bool {
	return s.Scope == "" || s.Scope == slot
}

func (p corePlan) recordsSlots() bool {
	return p.Recording != nil && slices.ContainsFunc(p.Slots, func(s coreSlot) bool { return p.Recording.includes(s.ID) })
}

// RecordingEvent is a route decision, or a LAN meter event when MeterID
// is nonzero. LAN decisions supply routing details for the same meter hits.
type RecordingEvent struct {
	Route                                                         domain.RouteID
	Slot                                                          domain.SlotID
	ClientIP, Network, Destination, OriginalDestination, Protocol string
	Rule                                                          domain.RuleID
	OutboundTag                                                   string
	At                                                            time.Time
	LAN                                                           bool
	Asked                                                         string         // As ingress.FlowEvent's.
	Dialed                                                        *domain.RuleID // The rule a meter's listener dialed for, nil where the core chooses.
	Refused                                                       bool           // A Smart DNS listener blocked it, so no meter or webhook follows.
	MeterID                                                       uint64
	Closed                                                        bool
	Up, Down                                                      uint64
}

// RecordingQueue belongs to a single generation. Neither an HTTP handler nor
// an ingress relay waits for the reader, even while it samples the kernel.
type RecordingQueue struct {
	Events  chan RecordingEvent
	Ready   chan struct{} // Coalesce wakeups while the consumer drains a batch.
	Dropped atomic.Uint64
}

func (q *RecordingQueue) offer(e RecordingEvent) {
	select {
	case q.Events <- e:
		select {
		case q.Ready <- struct{}{}:
		default:
		}
	default:
		q.Dropped.Add(1)
	}
}

type recordingTarget struct {
	spec  *RecordingSpec
	queue *RecordingQueue
}

type recordingControl struct {
	lookup  func(string, netip.AddrPort, netip.AddrPort) (netip.Addr, bool)
	lan     ingress.FlowEvents
	desired atomic.Pointer[RecordingSpec]
	target  atomic.Pointer[recordingTarget]

	mu       sync.Mutex
	server   *http.Server
	listener net.Listener
	pending  chan struct{}
	stopped  bool
	attached domain.CoreEpoch
}

// CoreEpoch is the last published start of the core, empty while none runs.
func (w *Worker) CoreEpoch() string { return string(w.currentTopology().Epoch) }

// SetRecording starts or rotates a capture. One receiver stays available for
// old webhook deliveries while adrules replaces the generation.
func (w *Worker) SetRecording(ctx context.Context, gen string, scope domain.SlotID, queue *RecordingQueue) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	r := &w.recording
	r.mu.Lock()
	if r.stopped || r.pending != nil || gen == "" || queue == nil {
		r.mu.Unlock()
		return "", errors.New("recording unavailable")
	}
	path := filepath.Join(filepath.Dir(w.lockPath), "record.sock")
	if r.server == nil {
		if err := r.listen(path); err != nil {
			r.mu.Unlock()
			return "", err
		}
	}
	spec := &RecordingSpec{Socket: path, Generation: gen, Scope: scope}
	r.target.Store(&recordingTarget{spec, queue})
	r.lan.SetSink(scope, func(e ingress.FlowEvent) {
		queue.offer(RecordingEvent{Slot: e.Slot, ClientIP: e.ClientIP, Network: e.Network, Destination: e.Destination, At: e.At,
			OriginalDestination: e.OriginalDestination, Protocol: e.Protocol, Asked: e.Asked, Dialed: e.Rule,
			LAN: true, MeterID: e.ID, Closed: e.Closed, Up: e.Up, Down: e.Down})
	})
	done := w.requestRecording(spec)
	r.mu.Unlock()
	if err := r.wait(ctx, done); err != nil {
		r.mu.Lock()
		if r.desired.Load() == spec {
			r.discard()
			w.requestRecording(nil)
		}
		r.mu.Unlock()
		return "", err
	}
	if r.desired.Load() != spec {
		return "", context.Canceled
	}
	return w.CoreEpoch(), nil
}

// StopRecording keeps answering until the rewrite drains Xray's old webhooks.
// If the bounded wait expires, only a discard handler remains until a later
// pass confirms detachment. No captured data stays reachable through it.
func (w *Worker) StopRecording(ctx context.Context) error {
	r := &w.recording
	r.mu.Lock()
	if r.server == nil {
		r.mu.Unlock()
		return nil
	}
	done := r.pending
	if r.desired.Load() != nil {
		done = w.requestRecording(nil)
	}
	r.mu.Unlock()
	if err := r.wait(ctx, done); err != nil {
		r.mu.Lock()
		if r.pending == done {
			r.discard()
		}
		r.mu.Unlock()
		return err
	}
	return nil
}

// mu is held. Before the first plan there is nothing to rewrite. The first
// serving pass will include the current request, even when adopting a core.
func (w *Worker) requestRecording(spec *RecordingSpec) chan struct{} {
	r := &w.recording
	r.desired.Store(spec)
	if r.pending != nil {
		close(r.pending) // A Stop overtook a still-pending attach.
	}
	done := make(chan struct{})
	r.pending = done
	if w.gates.newest() == nil {
		r.complete()
	}
	w.nudge()
	return done
}

func (r *recordingControl) wait(ctx context.Context, done chan struct{}) error {
	bounded, cancel := context.WithTimeout(ctx, commandTimeout+2*time.Second)
	defer cancel()
	select {
	case <-done:
		r.mu.Lock()
		defer r.mu.Unlock()
		if r.stopped {
			return net.ErrClosed
		}
		return nil
	case <-bounded.Done():
		return bounded.Err()
	}
}

// ListRule cannot show webhooks. In addition to the normal rulesKey change,
// cover first adoption, a new epoch and an earlier unanswered rewrite.
func (r *recordingControl) rewrite(cp corePlan, epoch domain.CoreEpoch) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(cp.Slots) > 0 && (r.pending != nil || cp.recordsSlots() && r.attached != epoch)
}

func (r *recordingControl) reconciled(cp corePlan, core coreObservation, steps []string) {
	if core.readErr != nil || core.state.changing() || core.unfit {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.desired.Load() != cp.Recording || r.server == nil {
		return
	}
	switch {
	case !core.Running && core.state.stopped() || len(cp.Slots) == 0 && len(slotRules(core.rules)) == 0:
		r.attached = ""
	case slices.Contains(steps, routingStep):
		r.attached = core.Epoch
	case !cp.recordsSlots() && (slices.Contains(steps, coreStartStep) || slices.Contains(steps, coreRestartStep)):
		r.attached = ""
	default:
		return
	}
	r.complete()
}

func (r *recordingControl) discard() {
	r.lan.SetSink("", nil)
	r.target.Store(nil)
}

func (r *recordingControl) complete() {
	if r.desired.Load() == nil && r.server != nil {
		r.discard()
		r.server.Close()
		r.listener.Close()
		r.server, r.listener = nil, nil
		r.attached = ""
	}
	if r.pending != nil {
		close(r.pending)
		r.pending = nil
	}
}

func (r *recordingControl) shutdown() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.stopped = true
	r.desired.Store(nil)
	r.complete()
}

func (r *recordingControl) listen(path string) error {
	// The runtime owns this private directory. A killed daemon can leave
	// its Unix socket behind. Never unlink a non-socket at this path.
	if f, err := os.Lstat(path); err == nil && f.Mode()&os.ModeSocket != 0 {
		if err := os.Remove(path); err != nil {
			return err
		}
	}
	l, err := net.Listen("unix", path)
	if err != nil {
		return err
	}
	if err := os.Chmod(path, 0600); err != nil {
		l.Close()
		return err
	}
	r.listener = l
	r.server = &http.Server{Handler: http.HandlerFunc(r.receive), ReadTimeout: 2 * time.Second, IdleTimeout: 10 * time.Second,
		MaxHeaderBytes: 4096, ErrorLog: log.New(io.Discard, "", 0)}
	go r.server.Serve(l)
	return nil
}

func (r *recordingControl) receive(w http.ResponseWriter, req *http.Request) {
	data, err := io.ReadAll(http.MaxBytesReader(w, req.Body, 16<<10))
	w.WriteHeader(http.StatusNoContent)
	target := r.target.Load()
	if err != nil || target == nil || req.Method != http.MethodPost || req.URL.Path != "/event" || req.Header.Get("X-Gen") != target.spec.Generation {
		return
	}
	slot := domain.SlotID(req.Header.Get("X-Slot"))
	if slot == "" || !target.spec.includes(slot) {
		return
	}
	var ev struct {
		InboundName, OriginalTarget                                                  *string
		InboundTag, Network, Source, Destination, RouteTarget, Protocol, OutboundTag string
		TS                                                                           json.RawMessage
	}
	if json.Unmarshal(data, &ev) != nil || ev.InboundName == nil || ev.OriginalTarget == nil || (ev.Network != "tcp" && ev.Network != "udp") {
		return // TestRoute leaves both pointers nil.
	}
	original := targetAddress(*ev.OriginalTarget)
	dst := original
	if dst == "" {
		dst = targetAddress(ev.Destination)
	}
	if dst == "" {
		return
	}
	inbound := strings.TrimSuffix(ev.InboundTag, sniffed)
	event := RecordingEvent{Slot: slot, Network: ev.Network, Destination: dst, Protocol: ev.Protocol,
		Route: domain.RouteID(req.Header.Get("X-Route")), Rule: domain.RuleID(req.Header.Get("X-Rule")), OutboundTag: ev.OutboundTag, At: routeTime(ev.TS),
		LAN: inbound == socketTag(slot, ev.Network)}
	route := targetAddress(ev.RouteTarget)
	originalHost, _, _ := net.SplitHostPort(dst)
	if host, _, err := net.SplitHostPort(route); err == nil && !strings.EqualFold(host, originalHost) {
		if _, err := netip.ParseAddr(host); err != nil {
			event.Destination, event.OriginalDestination = route, dst
		}
	}
	if slot != domain.HostSlotID && inbound == inboundTag(slot, ev.Network) {
		srcAP, srcErr := netip.ParseAddrPort(targetAddress(ev.Source))
		dstAP, dstErr := netip.ParseAddrPort(original)
		if srcErr == nil && dstErr == nil && srcAP.Addr().Is4() && dstAP.Addr().Is4() {
			// WriteHeader alone can stay buffered until the handler returns.
			// Release Xray before asking the kernel about this connection.
			_ = http.NewResponseController(w).Flush()
			lookup := r.lookup
			if lookup == nil {
				lookup = netdiag.ConntrackOriginalSource
			}
			if ip, ok := lookup(ev.Network, srcAP, dstAP); ok {
				event.ClientIP = ip.String()
			}
		}
	}
	target.queue.offer(event)
}

func targetAddress(target string) string {
	dst := strings.TrimPrefix(strings.TrimPrefix(target, "tcp:"), "udp:")
	host, port, err := net.SplitHostPort(dst)
	if err != nil || len(host) == 0 || len(host) > 255 || strings.ContainsAny(host, "/?#@ \t\r\n") {
		return ""
	}
	if n, err := strconv.ParseUint(port, 10, 16); err != nil || n == 0 {
		return ""
	}
	return dst
}

func routeTime(ts json.RawMessage) time.Time {
	var at time.Time
	if json.Unmarshal(ts, &at) == nil && !at.IsZero() {
		return at.UTC()
	}
	if n, err := strconv.ParseInt(string(ts), 10, 64); err == nil && n > 0 {
		switch {
		case n < 1e11:
			return time.Unix(n, 0).UTC()
		case n < 1e14:
			return time.UnixMilli(n).UTC()
		case n < 1e17:
			return time.UnixMicro(n).UTC()
		default:
			return time.Unix(0, n).UTC()
		}
	}
	return time.Now().UTC()
}
