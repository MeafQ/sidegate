package daemon

import (
	"cmp"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"net/http"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"sidegate/internal/domain"
	gateway "sidegate/internal/runtime"
	"sidegate/internal/smartdns"
)

const (
	recordHeader           = "X-Sidegate-Record"
	recordingLimit         = 4096
	recordingBaselineLimit = 1 << 16 // Match the socket bound in netdiag.
	recordingDuration      = 10 * time.Minute
	recordingHeartbeat     = 30 * time.Second
	recordingRetention     = time.Minute
	clientNamesEvery       = 30 * time.Second
	// Allow a webhook to lead several meter opens by up to the receiver's
	// read timeout. Later opens may be a different hostname on the same IP.
	lanDecisionWindow = 2 * time.Second
)

type RecordingView struct {
	State               string          `json:"state"`
	Generation          string          `json:"generation"`
	Scope               domain.SlotID   `json:"scope"`
	StartedAt           *time.Time      `json:"startedAt"`
	StoppedAt           *time.Time      `json:"stoppedAt"`
	ExpiresAt           *time.Time      `json:"expiresAt"`
	TCPAvailable        bool            `json:"tcpAvailable"`
	TCPDestroyAvailable bool            `json:"tcpDestroyAvailable"`
	Interrupted         bool            `json:"interrupted"`
	Capped              bool            `json:"capped"`
	Expired             bool            `json:"expired"`
	Dropped             uint64          `json:"dropped"`
	Limit               int             `json:"limit"`
	Items               []RecordingItem `json:"items"`
}

type RecordingItem struct {
	// ID stays the row's whatever name it learns, and is no other row's while the daemon runs.
	ID                  uint64          `json:"id,string"`
	Slot                domain.SlotID   `json:"slot"`
	ClientIP            string          `json:"clientIP"`
	ClientName          string          `json:"clientName"`
	Network             string          `json:"network"`
	Destination         string          `json:"destination"`
	OriginalDestination string          `json:"originalDestination"`
	ByAddress           bool            `json:"byAddress"` // The relay picked the exit before it knew the name in Destination.
	Protocol            string          `json:"protocol"`
	LastRoute           *domain.RouteID `json:"lastRoute"`
	LastRule            *domain.RuleID  `json:"lastRule"`
	LastExit            *RecordingExit  `json:"lastExit"`
	FirstSeenAt         time.Time       `json:"firstSeenAt"`
	LastSeenAt          time.Time       `json:"lastSeenAt"`
	Hits                uint64          `json:"hits"`
	OpenFlows           *int            `json:"openFlows"`
	Up                  *uint64         `json:"up"`
	Down                *uint64         `json:"down"`
}

type RecordingExit struct {
	Kind   string           `json:"kind"`
	Server domain.LineageID `json:"server,omitempty"`
}

func recordingExit(tag string) *RecordingExit {
	switch tag {
	case "direct.2000":
		return &RecordingExit{Kind: "direct"}
	case "block":
		return &RecordingExit{Kind: "block"}
	}
	if root, ok := strings.CutPrefix(tag, "o."); ok {
		if id, digest, ok := strings.Cut(root, "."); ok && id != "" && digest != "" && !strings.Contains(digest, ".") {
			return &RecordingExit{Kind: "server", Server: domain.LineageID(id)}
		}
	}
	return nil
}

type recordingWorker interface {
	TCPDestroyAvailable() bool
	CloseSlotFlows(context.Context, domain.SlotID, netip.Addr) (gateway.CloseFlowsReport, error)
	SetRecording(context.Context, string, domain.SlotID, *gateway.RecordingQueue) (string, error)
	StopRecording(context.Context) error
	CoreEpoch() string
	Activity(context.Context) ([]gateway.Flow, bool)
}

// The App owns one session across handlers. Only control operations, reads
// and background updates take mu. Traffic event callbacks never take it.
type trafficRecorder struct {
	mu          sync.Mutex
	dns         atomic.Pointer[smartDNSRecordSink]
	worker      recordingWorker
	clientNames func(context.Context) (map[netip.Addr]string, error)
	session     *recordingSession
	lastRow     uint64
}

type smartDNSRecordSink struct {
	scope domain.SlotID
	queue *gateway.RecordingQueue
}

// DNS and IP handlers report blocks synchronously. Use the generation's bounded
// queue and coalesced wakeup even while the recorder holds mu to read the kernel.
func (r *trafficRecorder) smartDNSBlock(ev smartdns.BlockEvent) {
	sink := r.dns.Load()
	if sink == nil || sink.scope != "" && sink.scope != ev.Slot {
		return
	}
	network := cmp.Or(ev.Network, "dns")
	protocol := ev.Protocol
	if network == "dns" {
		protocol = "dns"
	}
	q := sink.queue
	select {
	case q.Events <- gateway.RecordingEvent{Slot: ev.Slot, ClientIP: ev.ClientIP.Unmap().WithZone("").String(), Network: network,
		Destination: ev.Domain, OriginalDestination: ev.OriginalDestination, Protocol: protocol, Refused: true,
		Route: ev.RouteID, Rule: ev.RuleID, OutboundTag: "block", At: ev.At}:
		select {
		case q.Ready <- struct{}{}:
		default:
		}
	default:
		q.Dropped.Add(1)
	}
}

type recordingSession struct {
	RecordingView
	owner             [sha256.Size]byte
	keepUntil         time.Time
	epoch             string
	queue             *gateway.RecordingQueue
	done              chan struct{}
	lastRow           *uint64 // The recorder's: the ID of the last row made.
	rows              map[recordingKey]*recordingRow
	meters            map[uint64]recordingMeter
	lanNames          map[lanKey]map[*recordingRow]struct{} // Rows by the destination the core saw.
	pendingLAN        map[lanKey][]gateway.RecordingEvent   // Recent decisions by original address, the last of each rule.
	ignored           map[string]struct{}
	baselineUncertain bool
	lastSample        time.Time
	names             map[string]string
	nextNames         time.Time
	cancelNames       context.CancelFunc
}

type recordingKey struct {
	slot                           domain.SlotID
	clientIP, network, destination string
	address                        string // For a name a Network connection asked for by address.
	late                           bool   // It said the name only once its exit was picked, so another rule can hold for it.
}

// Neither a LAN routing webhook nor a transparent socket sample identifies
// the originating device.
type lanKey struct {
	slot                 domain.SlotID
	network, destination string
}

type recordingRow struct {
	RecordingItem
	decision  time.Time
	undecided time.Time      // Newest LAN meter open still waiting for a webhook.
	active    int            // Live LAN meters. OpenFlows is only the last sample.
	observed  bool           // A relay supplied the name and protocol independently of the route.
	dialed    *domain.RuleID // The newest meter's. Names behind one address can be on different rules.
}

type recordingMeter struct {
	row      *recordingRow
	opened   time.Time
	up, down uint64 // Held separately until the name is known and the flow closes.
	absent   bool   // Reclaim a missed close after two samples without this meter.
}

func recordOwner(req *http.Request) ([sha256.Size]byte, bool) {
	token := req.Header.Get(recordHeader)
	if len(req.Header.Values(recordHeader)) != 1 || len(token) < 16 || len(token) > 128 || strings.IndexFunc(token, func(r rune) bool { return r < 33 || r > 126 }) >= 0 {
		return [sha256.Size]byte{}, false
	}
	return sha256.Sum256([]byte(token)), true
}

func (s *recordingSession) owns(owner [sha256.Size]byte) bool {
	return subtle.ConstantTimeCompare(s.owner[:], owner[:]) == 1
}

func emptyRecording(state string) RecordingView {
	return RecordingView{State: state, Limit: recordingLimit, Items: []RecordingItem{}}
}

// TCP destroy permission can change independently of the session, even
// while the rows are frozen. Keep it out of the saved snapshot.
func (r *trafficRecorder) view(v RecordingView) RecordingView {
	v.TCPDestroyAvailable = r.worker != nil && r.worker.TCPDestroyAvailable()
	return v
}

func recordingBusy() *Answer {
	return webRefusal(http.StatusConflict, string(KindConflict), RefusedBusy, "Another recording is in use.")
}

func (w *web) startRecording(req *http.Request, body []byte) (any, *Answer) {
	owner, ok := recordOwner(req)
	var dto map[string]*domain.SlotID
	if !ok || decode(body, &dto) != nil || dto == nil || len(dto) > 1 || len(dto) == 1 && dto["slot"] == nil {
		return nil, malformed()
	}
	var scope domain.SlotID
	if id := dto["slot"]; id != nil {
		scope = *id
		if scope != "" && !slices.ContainsFunc(w.app.Snapshot().Slots, func(s SlotView) bool { return s.ID == scope }) {
			return nil, badQuery("Unknown connection.")
		}
	}
	r := &w.app.recordings
	r.mu.Lock()
	defer r.mu.Unlock()
	now := time.Now().UTC()
	r.advance(now)
	if s := r.session; s != nil {
		if !s.owns(owner) || s.State == "recording" {
			return nil, recordingBusy()
		}
		r.wipe()
	}
	if r.worker == nil {
		return nil, unavailable()
	}
	s := &recordingSession{RecordingView: emptyRecording("recording"), owner: owner, done: make(chan struct{}), lastRow: &r.lastRow}
	s.Scope, s.StartedAt, s.ExpiresAt = scope, &now, ptrTo(now.Add(recordingDuration))
	r.refreshNames(s, now)
	if err := r.arm(req.Context(), s); err != nil {
		s.forgetNames()
		return nil, unavailable()
	}
	r.session = s
	s.keepUntil = time.Now().Add(recordingHeartbeat)
	go r.monitor(s.done, s.queue.Ready)
	r.advance(time.Now().UTC())
	return r.view(s.snapshot()), nil
}

func (r *trafficRecorder) arm(ctx context.Context, s *recordingSession) error {
	q := &gateway.RecordingQueue{Events: make(chan gateway.RecordingEvent, recordingLimit), Ready: make(chan struct{}, 1)}
	gen := rand.Text()
	epoch, err := r.worker.SetRecording(ctx, gen, s.Scope, q)
	if err != nil {
		r.dns.Store(nil)
		return err
	}
	r.dns.Store(&smartDNSRecordSink{scope: s.Scope, queue: q})
	s.Generation, s.queue = gen, q
	if s.epoch == "" {
		s.epoch = epoch
	}
	s.lanNames = make(map[lanKey]map[*recordingRow]struct{})
	s.pendingLAN = make(map[lanKey][]gateway.RecordingEvent)
	s.rows = make(map[recordingKey]*recordingRow)
	s.meters = make(map[uint64]recordingMeter)
	s.Dropped = 0
	// Start and Clear both need a fresh sample after the new hooks land.
	s.baseline(sampleActivity(r.worker))
	return nil
}

func (w *web) recording(req *http.Request) (any, *Answer) {
	r := &w.app.recordings
	owner, valid := recordOwner(req)
	r.mu.Lock()
	defer r.mu.Unlock()
	now := time.Now().UTC()
	r.advance(now)
	s := r.session
	if s == nil {
		return r.view(emptyRecording("idle")), nil
	}
	if !valid || !s.owns(owner) {
		return r.view(emptyRecording("busy")), nil
	}
	if s.State == "stopped" {
		s.keepUntil = now.Add(recordingRetention)
		return r.view(s.snapshot()), nil
	}
	s.keepUntil = now.Add(recordingHeartbeat)
	r.refreshNames(s, now)
	gen := s.Generation
	// Let events drain and other tabs read busy during the bounded kernel read.
	r.mu.Unlock()
	sample := w.activityReads.read(req.Context(), r.worker.Activity)
	r.mu.Lock()
	if sample == nil || req.Context().Err() != nil {
		return nil, unavailable()
	}
	if r.session != s {
		return r.view(emptyRecording("idle")), nil
	}
	if gen == s.Generation && s.State == "recording" {
		r.advance(time.Now().UTC())
		if s.State == "recording" && r.session == s && !sample.sampledAt.Before(s.lastSample) {
			s.reconcile(sample)
		}
	}
	return r.view(s.snapshot()), nil
}

func (w *web) stopRecording(req *http.Request, body []byte) (any, *Answer) {
	return w.changeRecording(req, body, false)
}

func (w *web) clearRecording(req *http.Request, body []byte) (any, *Answer) {
	return w.changeRecording(req, body, true)
}

func (w *web) changeRecording(req *http.Request, body []byte, clear bool) (any, *Answer) {
	owner, ok := recordOwner(req)
	var dto struct {
		Generation string `json:"generation"`
	}
	if !ok || decode(body, &dto) != nil || dto.Generation == "" {
		return nil, malformed()
	}
	r := &w.app.recordings
	r.mu.Lock()
	defer r.mu.Unlock()
	r.advance(time.Now().UTC())
	s := r.session
	if s != nil && !s.owns(owner) {
		return nil, recordingBusy()
	}
	if s == nil || s.Generation != dto.Generation {
		return nil, webRefusal(http.StatusConflict, string(KindConflict), RefusedStale, "The recording has changed.")
	}
	switch {
	case !clear:
		r.freeze()
		s.keepUntil = time.Now().Add(recordingRetention)
	case s.State == "stopped":
		r.wipe()
		return r.view(emptyRecording("idle")), nil
	default:
		// The replacement has its own queue. An old generation's in-flight
		// callback can never repopulate the cleared rows.
		close(s.done)
		if err := r.arm(req.Context(), s); err != nil {
			s.forgetNames()
			r.session = nil
			_ = r.worker.StopRecording(context.Background())
			return nil, unavailable()
		}
		s.done = make(chan struct{})
		go r.monitor(s.done, s.queue.Ready)
	}
	return r.view(s.snapshot()), nil
}

// endRecording wipes the owner's session, running or frozen. It is one request
// and takes no generation, since a page on its way out hears no answer.
func (w *web) endRecording(req *http.Request, _ []byte) (any, *Answer) {
	owner, ok := recordOwner(req)
	if !ok {
		return nil, malformed()
	}
	r := &w.app.recordings
	r.mu.Lock()
	defer r.mu.Unlock()
	r.advance(time.Now().UTC())
	if s := r.session; s != nil {
		if !s.owns(owner) {
			return nil, recordingBusy()
		}
		r.wipe()
	}
	return r.view(emptyRecording("idle")), nil
}

// The monitor runs only while a session exists. Its wakeup channel carries
// no data, so a frozen session can release the queue and all meter identities.
func (r *trafficRecorder) monitor(done, ready <-chan struct{}) {
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	for {
		select {
		case <-done:
			return
		case <-ready:
		case <-tick.C:
		}
		r.mu.Lock()
		if r.session == nil || r.session.done != done {
			r.mu.Unlock()
			return
		}
		r.advance(time.Now().UTC())
		r.mu.Unlock()
	}
}

func (r *trafficRecorder) advance(now time.Time) {
	s := r.session
	if s == nil {
		return
	}
	if !now.Before(s.keepUntil) {
		r.wipe()
		return
	}
	if s.State == "stopped" {
		return
	}
	epoch := r.worker.CoreEpoch()
	if s.epoch == "" {
		s.epoch = epoch
	}
	s.Interrupted = s.epoch != epoch
	if !s.Interrupted {
		s.drain()
	}
	s.Expired = !s.Capped && !s.Interrupted && !now.Before(*s.ExpiresAt)
	if s.Capped || s.Interrupted || s.Expired {
		r.freeze()
	}
}

func (r *trafficRecorder) freeze() {
	r.dns.Store(nil)
	s := r.session
	if s.State == "stopped" {
		return
	}
	err := r.worker.StopRecording(context.Background())
	// A new core's sample and route decisions cannot describe the old one.
	if s.epoch != "" && s.epoch != r.worker.CoreEpoch() {
		s.Interrupted = true
	}
	if !s.Interrupted {
		s.drain()
		s.reconcile(sampleActivity(r.worker))
	}
	s.Interrupted = s.Interrupted || err != nil
	s.State = "stopped"
	now := time.Now().UTC()
	s.StoppedAt = &now
	s.keepUntil = now.Add(recordingRetention)
	s.RecordingView = s.snapshot()
	s.forgetNames()
	s.rows, s.meters, s.queue, s.lanNames = nil, nil, nil, nil
	s.pendingLAN, s.ignored = nil, nil
}

func (r *trafficRecorder) wipe() {
	r.dns.Store(nil)
	s := r.session
	s.forgetNames()
	close(s.done)
	r.session = nil
	if s.State == "recording" {
		_ = r.worker.StopRecording(context.Background())
	}
}

func (r *trafficRecorder) close() {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.session != nil {
		r.wipe()
	}
}

// Start and owner polls schedule at most one read per interval. The read
// outlives the HTTP request, but cannot populate a stopped or new session.
func (r *trafficRecorder) refreshNames(s *recordingSession, now time.Time) {
	read := r.clientNames
	if read == nil || s.cancelNames != nil || now.Before(s.nextNames) {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	s.cancelNames = cancel
	s.nextNames = now.Add(clientNamesEvery)
	go func() {
		defer cancel()
		clients, err := read(ctx)
		var names map[string]string
		if err == nil && ctx.Err() == nil && len(clients) > 0 {
			names = make(map[string]string, len(clients))
			for ip, name := range clients {
				names[ip.Unmap().String()] = name
			}
		}
		r.mu.Lock()
		defer r.mu.Unlock()
		if r.session == s && s.State == "recording" {
			s.names, s.cancelNames = names, nil
		}
	}()
}

func (s *recordingSession) forgetNames() {
	if s.cancelNames != nil {
		s.cancelNames()
		s.cancelNames = nil
	}
	s.names = nil
}

// All pointer-valued fields are replaced on change. A returned view can
// therefore be marshaled after the session lock is released.
func (s *recordingSession) snapshot() RecordingView {
	v := s.RecordingView
	v.TCPAvailable = s.TCPAvailable && !s.baselineUncertain
	if s.rows == nil {
		return v
	}
	v.Dropped = s.queue.Dropped.Load()
	// A name may arrive after a sample. Keep live meters separate from
	// finalized hits so moving one cannot move a sibling's bytes or times.
	live := make(map[*recordingRow]*RecordingItem)
	v.Items = make([]RecordingItem, 0, len(s.rows))
	for _, row := range s.rows {
		item := row.RecordingItem
		if item.ClientIP != "" {
			item.ClientName = s.names[item.ClientIP]
		}
		v.Items = append(v.Items, item)
		if row.active > 0 {
			live[row] = &v.Items[len(v.Items)-1]
		}
	}
	for _, m := range s.meters {
		live[m.row].addMeter(m, m.opened)
	}
	slices.SortFunc(v.Items, func(a, b RecordingItem) int {
		return cmp.Or(b.LastSeenAt.Compare(a.LastSeenAt), cmp.Compare(a.Slot, b.Slot), cmp.Compare(a.Network, b.Network),
			cmp.Compare(a.Destination, b.Destination), cmp.Compare(a.ClientIP, b.ClientIP), cmp.Compare(a.OriginalDestination, b.OriginalDestination),
			cmp.Compare(a.ID, b.ID))
	})
	return v
}

// A snapshot counts open sockets. Only the event sources count new hits.
func sampleActivity(worker recordingWorker) *activityRead {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	sample := &activityRead{sampledAt: time.Now().UTC()}
	sample.flows, sample.tcp = worker.Activity(ctx)
	return sample
}

func (s *recordingSession) includes(slot domain.SlotID) bool {
	return s.Scope == "" || s.Scope == slot
}

func (s *recordingSession) row(k recordingKey) *recordingRow {
	row := s.rows[k]
	if row == nil {
		if s.Capped {
			return nil
		}
		*s.lastRow++
		row = &recordingRow{RecordingItem: RecordingItem{ID: *s.lastRow, Slot: k.slot, ClientIP: k.clientIP, Network: k.network, Destination: k.destination, OriginalDestination: k.address, ByAddress: k.late}}
		s.rows[k] = row
		s.Capped = len(s.rows) == recordingLimit
	}
	return row
}

func (item *RecordingItem) seen(first, last time.Time) {
	if item.FirstSeenAt.IsZero() || first.Before(item.FirstSeenAt) {
		item.FirstSeenAt = first
	}
	if last.After(item.LastSeenAt) {
		item.LastSeenAt = last
	}
}

func (item *RecordingItem) addMeter(m recordingMeter, end time.Time) {
	item.seen(m.opened, end)
	item.Hits++
	item.Up = ptrTo(*item.Up + m.up)
	item.Down = ptrTo(*item.Down + m.down)
}

func (s *recordingSession) drain() {
	// Bound one batch even if new connections arrive faster than we consume.
	for range len(s.queue.Events) {
		if s.Capped {
			return
		}
		s.event(<-s.queue.Events)
	}
}

func (s *recordingSession) event(e gateway.RecordingEvent) {
	if !s.includes(e.Slot) || s.Capped || e.Network == "dns" && e.OutboundTag != "block" {
		return
	}
	k := recordingKey{slot: e.Slot, clientIP: e.ClientIP, network: e.Network, destination: e.Destination}
	if e.MeterID != 0 {
		meter, found := s.meters[e.MeterID]
		switch {
		case e.Closed:
			if found {
				meter.count(e.Up, e.Down)
				meter.row.addMeter(meter, e.At)
				meter.row.active--
				delete(s.meters, e.MeterID)
			}
		case e.OriginalDestination != "":
			// Never synthesize an open after Clear or a lost queue event.
			if found {
				s.observeMeter(k, meter, e)
			}
		case !found:
			row := s.lanRow(k, e)
			row.active++
			s.meters[e.MeterID] = recordingMeter{row: row, opened: e.At}
		}
		return
	}
	if e.LAN {
		s.lanDecision(e)
		return
	}
	if e.Refused {
		k.address = e.OriginalDestination
	}
	row := s.row(k)
	row.seen(e.At, e.At)
	row.Hits++
	s.decision(row, e)
}

// Move only the reporting meter. Several clients (or several requests from
// one client) can share an IP and port while asking for different names.
// The core still reports its route and exit against the original address.
func (s *recordingSession) observeMeter(k recordingKey, m recordingMeter, e gateway.RecordingEvent) {
	raw := m.row
	if raw.observed || raw.Destination != e.OriginalDestination || raw.ClientIP != k.clientIP || raw.Slot != k.slot || raw.Network != k.network {
		return
	}
	address := lanKey{k.slot, k.network, raw.Destination}
	raw.active--
	gone := raw.active == 0 && raw.Hits == 0
	if gone {
		delete(s.lanNames[address], raw)
		delete(s.rows, recordingKey{slot: k.slot, clientIP: k.clientIP, network: k.network, destination: raw.Destination})
	}
	k.address, k.late = raw.Destination, true
	known := s.rows[k] != nil
	row := s.row(k)
	if !row.observed {
		row.observed = true
		if gone && !known {
			row.ID = raw.ID // The same row, under the name it learned.
		}
		row.Up, row.Down = new(uint64), new(uint64)
		s.indexLAN(address, row)
	}
	row.Protocol = e.Protocol
	row.dialed = e.Dialed
	if d, ok := s.pending(address, e.Dialed); ok && !d.At.Before(row.decision) && m.opened.Sub(d.At) <= lanDecisionWindow {
		s.decision(row, d)
	} else if !raw.decision.IsZero() && row.takes(raw.LastRule) && !raw.decision.Before(row.decision) && m.opened.Sub(raw.decision) <= lanDecisionWindow {
		row.decision, row.LastRoute, row.LastRule, row.LastExit = raw.decision, raw.LastRoute, raw.LastRule, raw.LastExit
	}
	if m.opened.After(row.decision) && m.opened.After(row.undecided) {
		row.undecided = m.opened
	}
	row.active++
	m.row = row
	s.meters[e.MeterID] = m
}

func (s *recordingSession) decision(row *recordingRow, e gateway.RecordingEvent) {
	if e.At.Before(row.decision) {
		return
	}
	row.decision = e.At
	row.undecided = time.Time{}
	if !row.observed {
		row.Protocol = e.Protocol
		row.OriginalDestination = e.OriginalDestination
	}
	row.LastRoute = nil
	if e.Route != "" {
		row.LastRoute = ptrTo(e.Route)
	}
	row.LastRule = nil
	if e.Rule != "" {
		row.LastRule = ptrTo(e.Rule)
	}
	row.LastExit = recordingExit(e.OutboundTag)
}

// A webhook can arrive just after a short flow closes. Once the last meter
// closes with a decision, a later peer's webhook cannot change that history.
func (row *recordingRow) acceptsLAN(at time.Time) bool {
	return row.active > 0 || !row.undecided.IsZero() && at.Sub(row.undecided).Abs() <= lanDecisionWindow
}

// takes says whether a decision by rule can be row's. A webhook names an address several of a
// Network's connections can share, each dialed for the rule of the name it asked for.
func (row *recordingRow) takes(rule *domain.RuleID) bool {
	return row.dialed == nil || *row.dialed == *cmp.Or(rule, new(domain.RuleID))
}

// pending is the last recent decision at k, by the rule dialed for unless the core chose it.
func (s *recordingSession) pending(k lanKey, dialed *domain.RuleID) (last gateway.RecordingEvent, ok bool) {
	for _, e := range s.pendingLAN[k] {
		if (dialed == nil || *dialed == e.Rule) && (!ok || e.At.After(last.At)) {
			last, ok = e, true
		}
	}
	return last, ok
}

// A LAN webhook has no peer or meter ID. Only meters create rows, count hits
// and set their activity times.
func (s *recordingSession) lanDecision(e gateway.RecordingEvent) {
	raw := lanKey{e.Slot, e.Network, cmp.Or(e.OriginalDestination, e.Destination)}
	named := lanKey{e.Slot, e.Network, e.Destination}
	recent := s.pendingLAN[raw]
	if i := slices.IndexFunc(recent, func(d gateway.RecordingEvent) bool { return d.Rule == e.Rule }); i < 0 {
		if recent != nil || len(s.pendingLAN) < recordingLimit {
			s.pendingLAN[raw] = append(recent, e)
		}
	} else if !e.At.Before(recent[i].At) {
		recent[i] = e
	}
	if raw != named {
		for row := range s.lanNames[raw] {
			if row.observed || !row.acceptsLAN(e.At) {
				continue
			}
			if !row.decision.IsZero() {
				s.decision(row, e)
				continue
			}
			delete(s.lanNames[raw], row)
			key := recordingKey{slot: raw.slot, clientIP: row.ClientIP, network: raw.network, destination: raw.destination}
			delete(s.rows, key)
			key.destination = named.destination
			if target := s.rows[key]; target != nil {
				s.countLAN(named, target)
				s.mergeLAN(target, row)
			} else {
				row.Destination = named.destination
				s.rows[key] = row
				s.indexLAN(named, row)
			}
		}
		if len(s.lanNames[raw]) == 0 {
			delete(s.lanNames, raw)
		}
	}
	for row := range s.lanNames[named] {
		if row.acceptsLAN(e.At) && row.takes(&e.Rule) {
			s.decision(row, e)
		}
	}
}

func (s *recordingSession) indexLAN(k lanKey, row *recordingRow) {
	if s.lanNames[k] == nil {
		s.lanNames[k] = make(map[*recordingRow]struct{})
	}
	s.lanNames[k][row] = struct{}{}
}

// countLAN gives row the byte counts of a LAN flow at k, which a hit alone makes none of.
func (s *recordingSession) countLAN(k lanKey, row *recordingRow) {
	if row.Up == nil {
		row.Up, row.Down = new(uint64), new(uint64)
		s.indexLAN(k, row)
	}
}

func (s *recordingSession) mergeLAN(target, raw *recordingRow) {
	if raw.undecided.After(target.undecided) {
		target.undecided = raw.undecided
	}
	target.active += raw.active
	target.Hits += raw.Hits
	target.Up = ptrTo(*target.Up + *raw.Up)
	target.Down = ptrTo(*target.Down + *raw.Down)
	if raw.OpenFlows != nil {
		open := *raw.OpenFlows
		if target.OpenFlows != nil {
			open += *target.OpenFlows
		}
		target.OpenFlows = ptrTo(open)
	}
	if raw.Hits > 0 {
		target.seen(raw.FirstSeenAt, raw.LastSeenAt)
	}
	for id, meter := range s.meters {
		if meter.row == raw {
			meter.row = target
			s.meters[id] = meter
		}
	}
}

// lanRow is the row a meter opens on. One that comes with the name its exit was picked by goes straight to
// that name's row, so it never stands for what else the client has open at the address.
func (s *recordingSession) lanRow(k recordingKey, open gateway.RecordingEvent) *recordingRow {
	at := open.At
	seen := lanKey{k.slot, k.network, k.destination}
	pending, found := s.pending(seen, open.Dialed)
	recent := found && at.Sub(pending.At).Abs() <= lanDecisionWindow
	if open.Asked != "" {
		k.address, k.destination = k.destination, open.Asked
	} else if recent {
		k.destination = pending.Destination
		seen.destination = k.destination
	}
	row := s.row(k)
	row.dialed = open.Dialed
	if open.Asked != "" {
		row.observed, row.Protocol = true, open.Protocol
	}
	s.countLAN(seen, row)
	// A leading webhook can decide this open. Reusing the last hit's
	// hostname must still leave room for a new decision after close.
	if recent && pending.At.After(row.decision) {
		s.decision(row, pending)
	} else if at.After(row.undecided) {
		row.undecided = at
	}
	return row
}

// An older in-flight sample cannot undo a newer read.
func (m *recordingMeter) count(up, down uint64) {
	m.up, m.down = max(m.up, up), max(m.down, down)
}

func (s *recordingSession) baseline(sample *activityRead) {
	// An open delivered by the new hooks belongs to this generation, even
	// when its meter is already visible by the time Activity returns.
	s.drain()
	s.baselineUncertain = !sample.tcp
	s.ignored = make(map[string]struct{})
	for _, f := range sample.flows {
		if !s.includes(f.Slot) || s.meters[f.MeterID].row != nil {
			continue
		}
		if len(s.ignored) == recordingBaselineLimit {
			s.baselineUncertain = true
			break
		}
		s.ignored[f.Identity] = struct{}{}
	}
	s.reconcile(sample)
}

func (s *recordingSession) reconcile(sample *activityRead) {
	s.lastSample = sample.sampledAt
	s.TCPAvailable = sample.tcp
	for k, recent := range s.pendingLAN {
		recent = slices.DeleteFunc(recent, func(e gateway.RecordingEvent) bool { return sample.sampledAt.Sub(e.At) > lanDecisionWindow })
		if len(recent) == 0 {
			delete(s.pendingLAN, k)
		} else {
			s.pendingLAN[k] = recent
		}
	}
	// The kernel sees the IP before sniffing. Attribute it only when one
	// recorded destination explains it. A shared IP cannot identify a host.
	byAddress := map[lanKey]*recordingRow{}
	ambiguous := map[*recordingRow]bool{}
	for _, row := range s.rows {
		if row.Up != nil || row.Network != "tcp" {
			continue
		}
		k := lanKey{row.Slot, row.Network, cmp.Or(row.OriginalDestination, row.Destination)}
		if prev := byAddress[k]; prev != nil {
			ambiguous[prev], ambiguous[row] = true, true
		}
		byAddress[k] = row
	}
	open := map[*recordingRow]int{}
	// Overflow can lose a terminal event. Keep the last known bytes and
	// retire absent meters without growing a history of their identities.
	var seen map[uint64]bool
	if s.queue.Dropped.Load() > 0 {
		seen = make(map[uint64]bool, len(s.meters))
	}
	// A failed TCP read cannot tell us which old sockets have closed.
	var remaining map[string]struct{}
	if sample.tcp && len(s.ignored) != 0 {
		remaining = make(map[string]struct{})
	}
	for _, f := range sample.flows {
		if !s.includes(f.Slot) {
			continue
		}
		// A meter open can reach the queue just after the baseline drain.
		if _, old := s.ignored[f.Identity]; old && s.meters[f.MeterID].row == nil {
			if remaining != nil {
				remaining[f.Identity] = struct{}{}
			}
			continue
		}
		if f.MeterID != 0 {
			if meter, ok := s.meters[f.MeterID]; ok {
				if seen != nil {
					seen[f.MeterID] = true
				}
				meter.count(*f.Up, *f.Down)
				s.meters[f.MeterID] = meter
				open[meter.row]++
			}
		} else if row := byAddress[lanKey{f.Slot, f.Network, f.Destination}]; row != nil {
			open[row]++
		}
	}
	if sample.tcp {
		s.ignored = remaining
	}
	if seen != nil {
		for id, m := range s.meters {
			if !seen[id] && m.absent {
				m.row.addMeter(m, m.opened)
				m.row.active--
				delete(s.meters, id)
				continue
			}
			m.absent = !seen[id]
			s.meters[id] = m
		}
	}
	for _, row := range s.rows {
		row.OpenFlows = nil
		if row.Up != nil || row.Network == "tcp" && sample.tcp && !s.baselineUncertain && !ambiguous[row] {
			row.OpenFlows = ptrTo(open[row])
		}
	}
}
