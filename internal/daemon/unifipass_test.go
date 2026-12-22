package daemon

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"sidegate/internal/domain"
	gateway "sidegate/internal/runtime"
	"sidegate/internal/unifi"
)

// passClock is the clock runClients waits on in a test: it says on armed how long each wait runClients
// starts is, and a send on fire ends the one it is in.
type passClock struct {
	armed chan time.Duration
	fire  chan time.Time
}

func (c *passClock) after(d time.Duration) <-chan time.Time {
	c.armed <- d
	return c.fire
}

// passRig is a controller wired to a real runClients that waits on pace.
type passRig struct {
	*rig
	pace *passClock
	out  chan clientReport
	ctx  context.Context
}

func newPassRig(t *testing.T, syncer unifi.Syncer) *passRig {
	t.Helper()
	r := newRig(t, t.TempDir())
	r.seed(lineage(t, "a", "s", "DE", "a.example"))
	r.app.control.key.syncer = syncer
	r.c.publish(r.clock)
	p := &passRig{rig: r, pace: &passClock{armed: make(chan time.Duration, 8), fire: make(chan time.Time)}, out: make(chan clientReport, 1)}
	r.c.clientReports = p.out
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	p.ctx = ctx
	go runClients(ctx, r.c.clientGoals, r.c.clientRefresh, p.out, p.pace.after)
	r.c.sendWants()
	return p
}

// next waits for runClients' pass to end, which it does by arming its next wait, applies the report it
// sent, if any, as the controller does, and says whether it sent one and how long that wait is.
func (p *passRig) next() (reported bool, wait time.Duration) {
	p.t.Helper()
	wait = <-p.pace.armed
	select {
	case report := <-p.out:
		if report.From == p.c.key.syncer {
			if err := p.c.applyClients(p.ctx, report); err != nil {
				p.t.Fatal(err)
			}
		}
		return !report.Quiet, wait
	default:
		return false, wait
	}
}

// page sends one write as the page does, with the UniFi pass it asks for run at once.
func (p *passRig) page(method, path, key string, headers map[string]string, body string) pageAnswer {
	p.t.Helper()
	rec, done := p.requestWith(method, path, key, headers, body)
	for {
		select {
		case e := <-p.app.commands:
			if err := p.c.take(p.ctx, e); err != nil {
				p.t.Fatal(err)
			}
		case report := <-p.out:
			if err := p.c.applyClients(p.ctx, report); err != nil {
				p.t.Fatal(err)
			}
		case wait := <-p.pace.armed:
			if wait < clientRetryAfter {
				p.wake()
			}
		case <-done:
			return rec.answer()
		}
	}
}

// wake ends the wait runClients is in, as its timer would.
func (p *passRig) wake() { p.pace.fire <- time.Time{} }

func (p *passRig) expect(what string, reported bool, wait time.Duration, trouble *UniFiTrouble) {
	p.t.Helper()
	gotReported, gotWait := p.next()
	got, want := troubleName(p.app.Snapshot().UniFiTrouble), troubleName(trouble)
	if gotReported != reported || gotWait != wait || got != want {
		p.t.Errorf("%s: reported %t, next pass in %s, trouble %s; want reported %t, next in %s, trouble %s", what, gotReported, gotWait, got, reported, wait, want)
	}
}

func troubleName(trouble *UniFiTrouble) UniFiTrouble {
	if trouble == nil {
		return "none"
	}
	return *trouble
}

func (s *recordingSyncer) failWith(err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.fail = err
}

func (s *recordingSyncer) asked() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.passes)
}

// A removed key ends the passes, and answers a page check waiting on one at once.
func TestARemovedKeyEndsThePasses(t *testing.T) {
	s := &recordingSyncer{}
	p := newPassRig(t, s)
	p.expect("the first pass", true, clientPassEvery, nil)
	checked := make(chan error, 1)
	go func() { checked <- p.c.refreshClients(p.ctx, s) }()
	if delay := <-p.pace.armed; delay <= 0 || delay > 2*time.Second {
		t.Fatal(delay)
	}
	asked := s.asked()
	if _, err := p.take(DeleteUniFiKey{}); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-checked:
		if err == nil {
			t.Error("the check says UniFi was read")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the check still waits for a pass")
	}
	p.expect("the key gone", false, clientPassEvery, new(unifiNoKey))
	p.wake()
	p.expect("a minute later", false, clientPassEvery, new(unifiNoKey))
	if got := s.asked(); got != asked {
		t.Errorf("UniFi was asked %d times more with the removed key", got-asked)
	}
}

// The moment a key is removed or replaced, nothing more reaches UniFi with it, though the pass under way has
// deletes left to make.
func TestAPassEndsWithItsKey(t *testing.T) {
	next := &recordingSyncer{}
	for name, change := range map[string]Command{"removed": DeleteUniFiKey{}, "replaced": PutUniFiKey{Key: domain.NewSecret("next"), Syncer: next}} {
		t.Run(name, func(t *testing.T) {
			var clients []map[string]any
			for _, slot := range []string{"one", "two"} {
				clients = append(clients, map[string]any{"_id": "net-" + slot, "name": slot, "purpose": "vpn-client", "vpn_type": "wireguard-client",
					"wireguard_client_mode": "manual", "wireguard_client_peer_ip": "127.0.0.1", "wireguard_client_configuration_filename": "sidegate-" + slot + ".conf"})
			}
			deletes, answer := make(chan string, 2), make(chan struct{})
			server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch {
				case r.Method == http.MethodDelete:
					deletes <- r.URL.Path
					<-answer // The first is unanswered when the key ends.
					io.WriteString(w, `{"meta":{"rc":"ok"},"data":[]}`)
				case strings.HasPrefix(r.URL.Path, "/v2/"):
					io.WriteString(w, "[]")
				case strings.HasSuffix(r.URL.Path, "/rest/networkconf"):
					json.NewEncoder(w).Encode(map[string]any{"meta": map[string]string{"rc": "ok"}, "data": clients})
				default:
					io.WriteString(w, `{"meta":{"rc":"ok"},"data":[]}`)
				}
			}))
			t.Cleanup(server.Close)
			client, err := unifi.New(unifi.Config{BaseURL: server.URL, Site: "default", APIKey: domain.NewSecret("the-key")})
			if err != nil {
				t.Fatal(err)
			}
			p := newPassRig(t, client)
			p.expect("the first pass", true, clientPassEvery, nil)
			p.c.state.retired[retiredSlot("one")], p.c.state.retired[retiredSlot("two")] = 1, 1
			p.settle()
			<-deletes
			if _, err := p.take(change); err != nil {
				t.Fatal(err)
			}
			close(answer)
			if wait := <-p.pace.armed; wait != clientPassEvery {
				t.Errorf("the next pass is in %s", wait)
			}
			for len(p.out) > 0 {
				if report := <-p.out; report.From != next {
					t.Errorf("a pass whose key had ended reported %+v", report)
				}
			}
			if left := len(deletes); left != 0 {
				t.Errorf("UniFi was sent %d more deletes with the key", left)
			}
		})
	}
}

// A goal waiting for the actor when its key ends asks UniFi nothing, and the goal that replaces it brings
// what changed since together with the key in use.
func TestAGoalEndsWithItsKey(t *testing.T) {
	r := newRig(t, t.TempDir())
	r.seed(lineage(t, "a", "s", "DE", "a.example"))
	s := &recordingSyncer{}
	r.c.key.syncer = s
	r.putSlot("eu", poolIntent(t, "EU"))
	r.settle()
	waiting := <-r.c.clientGoals
	if waiting.syncer != s || len(waiting.wants) != 1 {
		t.Fatalf("the goal with the key: %+v", waiting)
	}
	if _, err := r.take(DeleteUniFiKey{}); err != nil {
		t.Fatal(err)
	}
	if _, err := r.take(DeleteSlot{ID: "eu"}); err != nil {
		t.Fatal(err)
	}
	if goal := <-r.c.clientGoals; goal.syncer != nil || len(goal.wants) != 0 || !slices.Equal(goal.gone, []domain.SlotID{"eu"}) {
		t.Errorf("the goal with the key removed and the slot deleted: %+v", goal)
	}

	goals, refresh := make(chan clientGoal, 1), make(chan struct{}, 1)
	goals <- waiting
	refresh <- struct{}{}
	pace := &passClock{armed: make(chan time.Duration, 8), fire: make(chan time.Time)}
	ctx, stop := context.WithCancel(t.Context())
	done := make(chan error, 1)
	go func() { done <- runClients(ctx, goals, refresh, make(chan clientReport), pace.after) }()
	for range 2 {
		<-pace.armed
		pace.fire <- time.Time{}
	}
	stop()
	if <-done; s.asked() != 0 {
		t.Errorf("UniFi was asked %d times with a removed key", s.asked())
	}
}

// Removing the key leaves the daemon as a start with none finds it: it shows nothing UniFi last said, and
// holds no save to it.
func TestARemovedKeyForgetsWhatUniFiSaid(t *testing.T) {
	r := newRig(t, t.TempDir())
	r.seed(lineage(t, "a", "s", "DE", "a.example"))
	lan := []LANView{{Name: "br0", Address: "192.168.1.1", Prefix: "192.168.1.0/24"}}
	r.c.lans = lan
	r.putSlot("eu", poolIntent(t, "EU"))
	passFound(t, r, r.c.key.syncer, unifi.Inventory{Owned: []unifi.Owned{{NetworkID: "net-eu", Slot: "eu", Name: "EU", Routes: toEU()}},
		Foreign: []unifi.ForeignClient{{ID: "f1", Name: "Office", Enabled: true}}, TakenNames: []string{"Kids VLAN"}, LANNetworks: map[string]string{"192.168.1.0/24": "Home"}})
	shown := func(view View) string {
		text, err := json.Marshal([]any{view.UniFi, view.UniFiTrouble, view.VPNClients, view.Host.Interfaces, view.Slots[0].Unifi})
		if err != nil {
			t.Fatal(err)
		}
		return string(text)
	}
	rename := func() error { return r.edit("eu", RenameSlot("Kids VLAN")) }
	if said := shown(r.app.Snapshot()); !strings.Contains(said, "Office") || !strings.Contains(said, "Home") || !strings.Contains(said, "To EU") || rename() == nil {
		t.Fatalf("with the key the page is told %s, and a name UniFi holds is free: this proved nothing", said)
	}
	if _, err := r.take(DeleteUniFiKey{}); err != nil {
		t.Fatal(err)
	}
	got := shown(r.app.Snapshot())
	if err := rename(); err != nil {
		t.Errorf("a name UniFi held is still refused: %v", err)
	}
	again := r.reopened()
	again.c.key.syncer, again.c.lans = nil, lan
	again.c.publish(again.clock)
	if want := strings.Replace(shown(again.app.Snapshot()), "Kids VLAN", "EU", 1); got != want {
		t.Errorf("after the removal the page is told\n%s\nand after a start with no key\n%s", got, want)
	}
}

var (
	timedOut   = &unifi.Error{Kind: unifi.Unavailable, Op: "list networks", Reason: "timed out"}
	refusedKey = &unifi.Error{Kind: unifi.Unauthorized, Op: "list networks", Status: 401}
)

// busyUniFi is a UniFi that keeps the VPN Clients it is sent and doesn't answer the first read after
// its first create, as UniFi did on the gateway while busy with the client the daemon had just made.
type busyUniFi struct {
	*httptest.Server
	t        *testing.T
	mu       sync.Mutex
	networks []map[string]any
	busy     bool // The next read is the first after the first create.
	timedOut bool
}

func newBusyUniFi(t *testing.T) *busyUniFi {
	t.Helper()
	b := &busyUniFi{t: t}
	b.Server = httptest.NewTLSServer(http.HandlerFunc(b.serve))
	t.Cleanup(b.Close)
	return b
}

func (b *busyUniFi) serve(w http.ResponseWriter, r *http.Request) {
	b.mu.Lock()
	defer b.mu.Unlock()
	listed := func(docs []map[string]any) {
		json.NewEncoder(w).Encode(map[string]any{"meta": map[string]string{"rc": "ok"}, "data": append([]map[string]any{}, docs...)})
	}
	switch {
	case r.Method == http.MethodPost && r.URL.Path == "/api/s/default/rest/networkconf":
		var doc map[string]any
		if err := json.NewDecoder(r.Body).Decode(&doc); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		doc["_id"] = fmt.Sprintf("net-%d", len(b.networks)+1)
		b.networks = append(b.networks, doc)
		b.busy = !b.timedOut
		listed([]map[string]any{doc})
	case r.Method != http.MethodGet:
		b.t.Errorf("UniFi was sent %s %s", r.Method, r.URL.Path)
		w.WriteHeader(http.StatusNotFound)
	case b.busy:
		b.busy, b.timedOut = false, true
		w.WriteHeader(http.StatusGatewayTimeout)
	case r.URL.Path == "/api/s/default/rest/networkconf":
		listed(b.networks)
	case r.URL.Path == "/api/s/default/rest/routing":
		listed(nil)
	case strings.HasPrefix(r.URL.Path, "/v2/api/site/default/"):
		io.WriteString(w, "[]")
	default:
		w.WriteHeader(http.StatusNotFound)
	}
}

// made is the _id of each client UniFi keeps, and whether a read after a create went unanswered.
func (b *busyUniFi) made() (ids []domain.NetworkID, timedOut bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	for _, n := range b.networks {
		ids = append(ids, domain.NetworkID(n["_id"].(string)))
	}
	return ids, b.timedOut
}

// One pass that times out after a create is UniFi busy with the daemon's own write, not UniFi gone: it
// shows nothing and runs again within seconds, and that pass binds the client the first one made.
func TestOneSilentPassAfterACreateShowsNothing(t *testing.T) {
	busy := newBusyUniFi(t)
	syncer, err := unifi.New(unifi.Config{BaseURL: busy.URL, Site: "default", APIKey: domain.NewSecret("the-key")})
	if err != nil {
		t.Fatal(err)
	}
	p := newPassRig(t, syncer)
	p.expect("the start's read", true, clientPassEvery, nil)
	p.putSlot("eu", poolIntent(t, "EU"))
	p.settle()
	p.expect("the pass that made the client and timed out", false, clientRetryAfter, nil)
	made, timedOut := busy.made()
	if len(made) != 1 || !timedOut {
		t.Fatalf("the pass made clients %v and timed out: %t; want one client and a timeout", made, timedOut)
	}
	p.wake()
	p.expect("its retry", true, clientPassEvery, nil)
	if id := p.c.state.slots["eu"].Slot.Allocation.NetworkID; id != made[0] {
		t.Errorf("the retry bound client %q, want %q", id, made[0])
	}
	if again, _ := busy.made(); len(again) != 1 {
		t.Errorf("UniFi holds clients %v after the retry, want the one the first pass made", again)
	}
}

// A UniFi that stays silent from the start is "Not answering" from its second pass, and the passes
// then go back to the minute. A pass that works ends it.
func TestUniFisSilenceShowsFromTheSecondPassInARow(t *testing.T) {
	s := &recordingSyncer{routes: map[domain.SlotID][]unifi.Route{}, fail: timedOut}
	p := newPassRig(t, s)
	p.expect("the start's read", false, clientRetryAfter, nil)
	if p.app.Snapshot().VPNClients.Known {
		t.Error("a read UniFi didn't answer made the board known")
	}
	p.wake()
	p.expect("the second silent pass", true, clientPassEvery, new(unifiNotAnswering))
	p.wake()
	p.expect("the third", true, clientPassEvery, new(unifiNotAnswering))
	s.failWith(nil)
	p.wake()
	p.expect("a pass UniFi answered", true, clientPassEvery, nil)
	if !p.app.Snapshot().VPNClients.Known {
		t.Error("the answered pass left the board unknown")
	}
	if asked := s.asked(); asked != 4 {
		t.Errorf("UniFi was asked %d times in four passes", asked)
	}
}

// A refused key is shown at once, and a silent pass between two refusals leaves it shown.
func TestARefusedKeyStaysShownThroughOneSilentPass(t *testing.T) {
	s := &recordingSyncer{routes: map[domain.SlotID][]unifi.Route{}, fail: refusedKey}
	p := newPassRig(t, s)
	p.expect("a refusal", true, clientPassEvery, new(unifiKeyRefused))
	s.failWith(timedOut)
	p.wake()
	p.expect("a silent pass after it", false, clientRetryAfter, new(unifiKeyRefused))
	s.failWith(refusedKey)
	p.wake()
	p.expect("the next refusal", true, clientPassEvery, new(unifiKeyRefused))
	s.failWith(timedOut)
	p.wake()
	p.expect("a silent pass after that", false, clientRetryAfter, new(unifiKeyRefused))
	p.wake()
	p.expect("a second silent pass", true, clientPassEvery, new(unifiNotAnswering))
}

// A key saved while a silent pass waits for its retry passes at once, and its own first silent pass is
// one in a row: nothing of the old key's silence is shown.
func TestAKeySavedDuringARetryStartsItsOwnCount(t *testing.T) {
	old := &recordingSyncer{routes: map[domain.SlotID][]unifi.Route{}}
	p := newPassRig(t, old)
	p.expect("the old key's read", true, clientPassEvery, nil)
	old.failWith(timedOut)
	p.wake()
	p.expect("the old key's silent pass", false, clientRetryAfter, nil)
	saved := &recordingSyncer{routes: map[domain.SlotID][]unifi.Route{}, fail: timedOut}
	if _, err := p.take(PutUniFiKey{Key: domain.NewSecret("the-saved-key"), Syncer: saved}); err != nil {
		t.Fatal(err)
	}
	p.expect("the saved key's first pass, silent", false, clientRetryAfter, nil)
	if saved.asked() != 1 || old.asked() != 2 {
		t.Errorf("the saved key was asked %d times and the old one %d, want 1 and 2", saved.asked(), old.asked())
	}
	p.wake()
	p.expect("the saved key's second silent pass", true, clientPassEvery, new(unifiNotAnswering))
}

// With no VPN Client slot left, a start still deletes the client of one deleted before it. It leaves a client
// state.db doesn't know of, which may be a lost state.db's.
func TestAStartWithNoVPNClientsDeletesOnlyTheOnesItForgot(t *testing.T) {
	r := newRig(t, t.TempDir())
	r.putSlot("tv", exitIntent(t, "TV", domain.DirectExit()))
	if _, err := r.take(DeleteSlot{ID: "tv"}); err != nil {
		t.Fatal(err)
	}
	if err := r.c.applyReport(t.Context(), gateway.Report{Deleted: []domain.SlotID{"tv"}}); err != nil {
		t.Fatal(err)
	}
	r = r.reopened()
	r.settle()
	if goal := <-r.c.clientGoals; len(goal.wants) != 0 || !slices.Equal(goal.gone, []domain.SlotID{"tv"}) {
		t.Fatalf("wants %v, less the clients of %v", goal.wants, goal.gone)
	}
	inventory := unifi.Inventory{Owned: []unifi.Owned{{NetworkID: "net-1", Slot: "tv", Name: "TV"}, {NetworkID: "net-2", Slot: "office", Name: "Office"}}}
	if err := r.c.applyClients(t.Context(), clientReport{Report: unifi.Report{Inventory: inventory}}); err != nil {
		t.Fatal(err)
	}
	r.settle()
	if len(r.c.clientGoals) != 0 {
		t.Fatal("the same goal was sent twice")
	}
}

// New wants while a silent pass waits for its retry run that retry at once: one pass, which is the
// second in a row, and the minute after it.
func TestWantsDuringARetryRunItOnce(t *testing.T) {
	s := &recordingSyncer{routes: map[domain.SlotID][]unifi.Route{}, fail: timedOut}
	p := newPassRig(t, s)
	p.expect("the start's read", false, clientRetryAfter, nil)
	p.putSlot("eu", poolIntent(t, "EU"))
	p.settle()
	p.expect("the pass the wants started", true, clientPassEvery, new(unifiNotAnswering))
	if asked := s.asked(); asked != 2 {
		t.Errorf("UniFi was asked %d times, want the start's read and one pass", asked)
	}
	s.failWith(nil)
	p.wake()
	p.expect("the minute's pass", true, clientPassEvery, nil)
	if id := p.c.state.slots["eu"].Slot.Allocation.NetworkID; id != "net-eu" {
		t.Errorf("the pass that worked saved client %q", id)
	}
}
