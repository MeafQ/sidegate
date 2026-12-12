package remote_test

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"encoding/base64"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"

	"sidegate/internal/noise"
	"sidegate/internal/relay"
	"sidegate/internal/remote"
	"sidegate/internal/remote/remotetest"
)

const gatewayID = "0123456789abcdef0123456789abcdef"

var secret = []byte(strings.Repeat("k", 32))

// fakeHost pairs whoever proves a token, answers requests with handler, and fans out what emit sends.
type fakeHost struct {
	mu sync.Mutex
	// unpairing has each pairing unpaired the moment it is stored, as an unpair racing it would.
	unpairing bool
	devices   map[[32]byte]string
	names     map[string]string
	hellos    int
	handler   http.Handler
	subs      map[chan []byte]struct{}
	statuses  []remote.Status
}

func newFakeHost(h http.Handler) *fakeHost {
	return &fakeHost{devices: map[[32]byte]string{}, names: map[string]string{}, handler: h, subs: map[chan []byte]struct{}{}}
}

func (h *fakeHost) Device(pub [32]byte) (string, bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	id, ok := h.devices[pub]
	return id, ok
}

func (h *fakeHost) Pair(_ context.Context, pub [32]byte, name string, _ remote.Token) (string, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if _, taken := h.devices[pub]; taken {
		return "", errors.New("paired already")
	}
	id := "dev-" + name
	h.names[id] = name
	if !h.unpairing {
		h.devices[pub] = id
	}
	return id, nil
}

func (h *fakeHost) Hello(_ context.Context, id string, pub [32]byte) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.hellos++
	if h.devices[pub] != id {
		return errors.New("unpaired")
	}
	return nil
}

func (h *fakeHost) unpair(id string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for pub, d := range h.devices {
		if d == id {
			delete(h.devices, pub)
		}
	}
}

func (h *fakeHost) ServeHTTP(w http.ResponseWriter, r *http.Request) { h.handler.ServeHTTP(w, r) }

func (h *fakeHost) Events(ctx context.Context) <-chan []byte {
	ch := make(chan []byte, 8)
	h.mu.Lock()
	h.subs[ch] = struct{}{}
	h.mu.Unlock()
	context.AfterFunc(ctx, func() {
		h.mu.Lock()
		delete(h.subs, ch)
		h.mu.Unlock()
	})
	return ch
}

func (h *fakeHost) subscribers() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.subs)
}

func (h *fakeHost) emit(e []byte) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for ch := range h.subs {
		ch <- e
	}
}

// dropped says a status after the first connected one said disconnected.
func (h *fakeHost) dropped() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	connected := false
	for _, s := range h.statuses {
		if s.Connected {
			connected = true
		} else if connected {
			return true
		}
	}
	return false
}

func (h *fakeHost) Status(s remote.Status) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.statuses = append(h.statuses, s)
}

// rig is a real relay, an engine on it, and the gateway's key.
type rig struct {
	t      *testing.T
	relay  *httptest.Server
	engine *remote.Engine
	host   *fakeHost
	tokens *remote.Tokens
	key    *ecdh.PrivateKey
	cfg    remote.Config
	stop   func()
}

func newRig(t *testing.T, h http.Handler, exits func() []remote.Exit, relayURL func(*httptest.Server) string) *rig {
	t.Helper()
	srv, err := relay.New(relay.Config{Secret: secret, MinVersion: "v0.4.0", Assets: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(srv)
	key, err := noise.GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	r := &rig{t: t, relay: server, host: newFakeHost(h), tokens: &remote.Tokens{}, key: key}
	r.engine = remote.New(remote.Options{Host: r.host, Tokens: r.tokens, Exits: exits, AllowLoopback: true})
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		r.engine.Run(ctx)
	}()
	r.stop = func() {
		cancel()
		<-done
		srv.Shutdown(context.Background())
		server.Close()
	}
	t.Cleanup(r.stop)
	target := server.URL
	if relayURL != nil {
		target = relayURL(server)
	}
	r.cfg = remote.Config{Enabled: true, RelayURL: target, GatewayID: gatewayID, GatewayTag: relay.GatewayTag(secret, gatewayID), Key: key}
	r.engine.Configure(r.cfg)
	r.waitFor("connected", func(s remote.Status) bool { return s.Connected })
	return r
}

func (r *rig) waitFor(what string, ok func(remote.Status) bool) remote.Status {
	r.t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for {
		s := r.engine.Status()
		if ok(s) {
			return s
		}
		if time.Now().After(deadline) {
			r.t.Fatalf("never %s: %+v", what, s)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func (r *rig) gateway() remotetest.Gateway {
	pub := r.key.PublicKey().Bytes()
	return remotetest.Gateway{RelayURL: r.relay.URL, ID: gatewayID, ClTag: relay.ClientTag(secret, gatewayID), Pubkey: pub}
}

// link is a pairing link for a token, as the daemon writes one.
func (r *rig) link(tok remote.Token) remotetest.Link {
	b64 := base64.RawURLEncoding.EncodeToString
	return remotetest.Link{RelayURL: r.relay.URL, GatewayID: gatewayID, Pubkey: b64(r.key.PublicKey().Bytes()), ClTag: relay.ClientTag(secret, gatewayID),
		TokenID: b64(tok.ID[:]), Token: b64(tok.Secret[:])}
}

func ctxFor(t *testing.T) context.Context {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	t.Cleanup(cancel)
	return ctx
}

func newKey(t *testing.T) *ecdh.PrivateKey {
	k, err := noise.GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	return k
}

func echo() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id, _ := remote.DeviceOf(r.Context())
		w.Header().Set("X-Device", id)
		w.Header().Set("X-Csrf", r.Header.Get("X-Sidegate-Csrf"))
		w.Header().Set("X-Proof", r.Header.Get("X-Sidegate-Proof"))
		w.WriteHeader(http.StatusCreated)
		body := new(bytes.Buffer)
		body.ReadFrom(r.Body)
		w.Write([]byte(r.Method + " " + r.URL.RequestURI() + " " + body.String()))
	})
}

// A token pairs one browser, once: the pairing is stored only once its first message proves the token,
// and the browser then connects as the device it paired as. A key never paired is kicked.
func TestPairingThenReconnecting(t *testing.T) {
	r := newRig(t, echo(), nil, nil)
	ctx := ctxFor(t)
	tok, err := r.tokens.Issue(false, "")
	if err != nil {
		t.Fatal(err)
	}
	key := newKey(t)
	c, err := remotetest.Pair(ctx, r.link(tok), key, "Laptop", remotetest.Options{})
	if err != nil {
		t.Fatal(err)
	}
	if c.DeviceID() != "dev-Laptop" || c.Version() != "dev" {
		t.Errorf("paired as %q on %q", c.DeviceID(), c.Version())
	}
	r.waitFor("online", func(s remote.Status) bool { return len(s.Online) == 1 && s.Online[0] == "dev-Laptop" })
	resp, err := c.Do(ctx, http.MethodPost, "/api/thing?x=1", map[string]string{"X-Sidegate-Csrf": "tok", "X-Sidegate-Proof": "forged", "Content-Type": "application/json"}, []byte(`{"a":1}`))
	if err != nil {
		t.Fatal(err)
	}
	if resp.Status != http.StatusCreated || string(resp.Body) != `POST /api/thing?x=1 {"a":1}` || resp.Header["X-Device"] != "dev-Laptop" || resp.Header["X-Csrf"] != "tok" || resp.Header["X-Proof"] != "" {
		t.Errorf("answered %+v %s", resp, resp.Body)
	}
	c.Close()

	if _, err := remotetest.Pair(ctx, r.link(tok), newKey(t), "Again", remotetest.Options{}); err == nil {
		t.Error("a token paired twice")
	}
	again, err := remotetest.Connect(ctx, r.gateway(), key, remotetest.Options{})
	if err != nil {
		t.Fatal(err)
	}
	if again.DeviceID() != "dev-Laptop" {
		t.Errorf("reconnected as %q", again.DeviceID())
	}
	again.Close()
	if _, err := remotetest.Connect(ctx, r.gateway(), newKey(t), remotetest.Options{}); err == nil {
		t.Error("a key never paired connected")
	}

	// A wrong token proves nothing, and stores nothing.
	other, _ := r.tokens.Issue(false, "")
	forged := other
	forged.Secret[0] ^= 1
	if _, err := remotetest.Pair(ctx, r.link(forged), newKey(t), "Forged", remotetest.Options{}); err == nil {
		t.Error("a wrong token paired")
	}
	r.host.mu.Lock()
	paired := len(r.host.devices)
	r.host.mu.Unlock()
	if paired != 1 {
		t.Errorf("%d devices stored", paired)
	}
	if _, live := r.tokens.Peek(other.ID); !live {
		t.Error("a failed proof used the token up")
	}
}

// An answer larger than the window comes in MaxChunk pieces, no more than the credit the browser granted.
func TestALargeAnswerWaitsForCredit(t *testing.T) {
	big := bytes.Repeat([]byte("0123456789abcdef"), 3<<20/16)
	r := newRig(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.Write(big) }), nil, nil)
	ctx := ctxFor(t)
	tok, _ := r.tokens.Issue(false, "")
	c, err := remotetest.Pair(ctx, r.link(tok), newKey(t), "Phone", remotetest.Options{ManualCredit: true})
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	req, err := c.Start(ctx, http.MethodGet, "/api/big", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for req.Arrived() < remote.InitialCredit && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	time.Sleep(200 * time.Millisecond)
	if n := req.Arrived(); n != remote.InitialCredit {
		t.Fatalf("%d chunks arrived on the first %d credits", n, remote.InitialCredit)
	}
	granting, granted := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(granted)
		tick := time.NewTicker(10 * time.Millisecond)
		defer tick.Stop()
		for {
			select {
			case <-granting:
				return
			case <-tick.C:
				c.Credit(remote.MaxCredit)
			}
		}
	}()
	resp, err := req.Wait(ctx)
	close(granting)
	<-granted
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(resp.Body, big) || resp.Status != http.StatusOK {
		t.Errorf("%d bytes, status %d", len(resp.Body), resp.Status)
	}
	if want := (len(big) + remote.MaxChunk - 1) / remote.MaxChunk; resp.Chunks < want {
		t.Errorf("%d chunks, want at least %d", resp.Chunks, want)
	}
}

// A request the browser cancels ends its handler's context. Past MaxInFlight, a request is refused.
func TestCancellingARequestEndsItsHandler(t *testing.T) {
	started, ended := make(chan struct{}, 32), make(chan struct{}, 32)
	release := make(chan struct{})
	r := newRig(t, http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		started <- struct{}{}
		select {
		case <-req.Context().Done():
			ended <- struct{}{}
		case <-release:
		}
	}), nil, nil)
	ctx := ctxFor(t)
	tok, _ := r.tokens.Issue(false, "")
	c, err := remotetest.Pair(ctx, r.link(tok), newKey(t), "Tablet", remotetest.Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	req, err := c.Start(ctx, http.MethodGet, "/api/slow", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	<-started
	if err := req.Cancel(); err != nil {
		t.Fatal(err)
	}
	select {
	case <-ended:
	case <-time.After(5 * time.Second):
		t.Fatal("the cancelled request's handler never ended")
	}

	var held []*remotetest.Request
	for range remote.MaxInFlight {
		r, err := c.Start(ctx, http.MethodGet, "/api/slow", nil, nil)
		if err != nil {
			t.Fatal(err)
		}
		held = append(held, r)
	}
	for range remote.MaxInFlight {
		<-started
	}
	over, err := c.Do(ctx, http.MethodGet, "/api/slow", nil, nil)
	if err != nil || over.Status != http.StatusTooManyRequests {
		t.Errorf("a request past the limit: %+v %v", over, err)
	}
	close(release)
	for _, r := range held {
		if resp, err := r.Wait(ctx); err != nil || resp.Status != http.StatusOK {
			t.Errorf("a held request: %+v %v", resp, err)
		}
	}
}

// A body past MaxRequestBody is refused without reaching the API.
func TestARequestBodyIsBounded(t *testing.T) {
	var reached atomic.Int32
	r := newRig(t, http.HandlerFunc(func(http.ResponseWriter, *http.Request) { reached.Add(1) }), nil, nil)
	ctx := ctxFor(t)
	tok, _ := r.tokens.Issue(false, "")
	c, err := remotetest.Pair(ctx, r.link(tok), newKey(t), "Big", remotetest.Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	resp, err := c.Do(ctx, http.MethodPut, "/api/x", nil, make([]byte, remote.MaxRequestBody+1))
	if err != nil || resp.Status != http.StatusRequestEntityTooLarge {
		t.Errorf("a body past the bound: %+v %v", resp.Status, err)
	}
	if ok, err := c.Do(ctx, http.MethodGet, "/api/x", nil, nil); err != nil || ok.Status != http.StatusOK {
		t.Errorf("the next request: %+v %v", ok.Status, err)
	}
	if reached.Load() != 1 {
		t.Errorf("the API was reached %d times", reached.Load())
	}
}

// Events come only while the browser subscribes, and unsubscribing ends the host's stream.
func TestEventsFollowTheSubscription(t *testing.T) {
	r := newRig(t, echo(), nil, nil)
	ctx := ctxFor(t)
	tok, _ := r.tokens.Issue(false, "")
	c, err := remotetest.Pair(ctx, r.link(tok), newKey(t), "Watcher", remotetest.Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	if err := c.Subscribe(true); err != nil {
		t.Fatal(err)
	}
	waitUntil(t, "subscribed", func() bool { return r.host.subscribers() == 1 })
	r.host.emit([]byte(`{"kind":"slot"}`))
	select {
	case e := <-c.Events():
		if string(e) != `{"kind":"slot"}` {
			t.Errorf("event %s", e)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no event")
	}
	if err := c.Subscribe(false); err != nil {
		t.Fatal(err)
	}
	waitUntil(t, "unsubscribed", func() bool { return r.host.subscribers() == 0 })
}

func waitUntil(t *testing.T, what string, ok func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for !ok() {
		if time.Now().After(deadline) {
			t.Fatalf("never %s", what)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// rawClient joins the gateway's room and says nothing.
func rawClient(t *testing.T, r *rig) *websocket.Conn {
	t.Helper()
	ctx := ctxFor(t)
	target := r.relay.URL + "/ws/client?" + url.Values{"id": {gatewayID}, "tag": {relay.ClientTag(secret, gatewayID)}}.Encode()
	ws, _, err := websocket.Dial(ctx, target, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ws.CloseNow() })
	return ws
}

// closedWith reads ws until it closes, and says its code.
func closedWith(ws *websocket.Conn, within time.Duration) websocket.StatusCode {
	ctx, cancel := context.WithTimeout(context.Background(), within)
	defer cancel()
	for {
		if _, _, err := ws.Read(ctx); err != nil {
			return websocket.CloseStatus(err)
		}
	}
}

// A browser that doesn't confirm in time is kicked.
func TestASilentBrowserIsKicked(t *testing.T) {
	defer remote.SetTimings(300*time.Millisecond, time.Hour)()
	r := newRig(t, echo(), nil, nil)
	if code := closedWith(rawClient(t, r), 5*time.Second); code != relay.CloseKicked {
		t.Errorf("a silent browser closed with %d", code)
	}
}

// A browser past the bound on unconfirmed sessions is kicked at once.
func TestHalfOpenSessionsAreBounded(t *testing.T) {
	r := newRig(t, echo(), nil, nil)
	for range remote.MaxUnconfirmed {
		rawClient(t, r)
	}
	time.Sleep(300 * time.Millisecond)
	if code := closedWith(rawClient(t, r), 5*time.Second); code != relay.CloseKicked {
		t.Errorf("a browser past the bound closed with %d", code)
	}
}

// Kick ends a device's session at once.
func TestKickEndsADevicesSession(t *testing.T) {
	r := newRig(t, echo(), nil, nil)
	ctx := ctxFor(t)
	tok, _ := r.tokens.Issue(false, "")
	c, err := remotetest.Pair(ctx, r.link(tok), newKey(t), "Gone", remotetest.Options{})
	if err != nil {
		t.Fatal(err)
	}
	r.host.unpair(c.DeviceID())
	r.engine.Kick(c.DeviceID())
	select {
	case <-c.Done():
		if code := c.CloseStatus(); code != relay.CloseKicked {
			t.Errorf("closed with %d", code)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the kicked session is still open")
	}
	r.waitFor("offline", func(s remote.Status) bool { return len(s.Online) == 0 })
}

// exitTo is an exit that reaches the relay on this host whatever it is asked for, counting its dials.
func exitTo(server *httptest.Server, id string, dials *atomic.Int32) remote.Exit {
	addr := server.Listener.Addr().String()
	return remote.Exit{ID: id, Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
		dials.Add(1)
		var d net.Dialer
		return d.DialContext(ctx, network, addr)
	}}
}

// A relay the direct WAN can't reach is reached through an exit, and a socket through an exit that is
// replaced moves to the new one.
func TestTheRelayIsReachedThroughAnExitAndFollowsItsRotation(t *testing.T) {
	defer remote.SetTimings(15*time.Second, 50*time.Millisecond)()
	var mu sync.Mutex
	var exits []remote.Exit
	var first, second atomic.Int32
	current := func() []remote.Exit {
		mu.Lock()
		defer mu.Unlock()
		return exits
	}
	var server *httptest.Server
	r := newRig(t, echo(), current, func(s *httptest.Server) string {
		server = s
		mu.Lock()
		exits = []remote.Exit{exitTo(s, "first", &first)}
		mu.Unlock()
		_, port, _ := net.SplitHostPort(s.Listener.Addr().String())
		return "http://relay.invalid:" + port // No resolver answers for .invalid, so the direct WAN fails.
	})
	if s := r.engine.Status(); s.Via != remote.ViaExit || first.Load() != 1 {
		t.Fatalf("connected %+v after %d dials through the exit", s, first.Load())
	}
	mu.Lock()
	exits = []remote.Exit{exitTo(server, "second", &second)}
	mu.Unlock()
	waitUntil(t, "through the new exit", func() bool { return second.Load() == 1 && r.engine.Status().Connected })
	if first.Load() != 1 {
		t.Errorf("the replaced exit was dialled %d times", first.Load())
	}
	if !r.host.dropped() {
		t.Error("the status never said disconnected while the socket moved")
	}
	ctx := ctxFor(t)
	tok, _ := r.tokens.Issue(false, "")
	c, err := remotetest.Pair(ctx, r.link(tok), newKey(t), "Via", remotetest.Options{})
	if err != nil {
		t.Fatal(err)
	}
	c.Close()
}

// A relay that refuses the gateway's tag on the direct WAN is asked through an exit too, and its refusal
// there is its answer.
func TestARelayRefusalIsHeardThroughAnExit(t *testing.T) {
	var dials atomic.Int32
	var server *httptest.Server
	r := newRig(t, echo(), func() []remote.Exit {
		if server == nil {
			return nil
		}
		return []remote.Exit{exitTo(server, "x", &dials)}
	}, func(s *httptest.Server) string { server = s; return s.URL })
	wrong := r.cfg
	wrong.GatewayTag = relay.GatewayTag([]byte(strings.Repeat("w", 32)), gatewayID)
	r.engine.Configure(wrong)
	s := r.waitFor("refused", func(s remote.Status) bool { return strings.Contains(s.Error, "403") })
	if s.Connected || dials.Load() == 0 {
		t.Errorf("%+v after %d exit dials", s, dials.Load())
	}
	r.engine.Configure(remote.Config{})
	r.waitFor("off", func(s remote.Status) bool { return !s.Connected && s.Error == "" })
}

// A relay the direct WAN reaches answering what may be its edge's, overloaded or filtered, is reached
// through an exit.
func TestAFailingDirectWANFallsBackToAnExit(t *testing.T) {
	for _, status := range []int{http.StatusServiceUnavailable, http.StatusTooManyRequests, http.StatusForbidden} {
		t.Run(fmt.Sprint(status), func(t *testing.T) {
			edge := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(status) }))
			t.Cleanup(edge.Close)
			var dials atomic.Int32
			var server *httptest.Server
			r := newRig(t, echo(), func() []remote.Exit { return []remote.Exit{exitTo(server, "x", &dials)} },
				func(s *httptest.Server) string { server = s; return edge.URL })
			if s := r.engine.Status(); s.Via != remote.ViaExit || dials.Load() != 1 {
				t.Errorf("connected %+v after %d exit dials", s, dials.Load())
			}
		})
	}
}

// fakeRelay takes the gateway's socket and reads it, answering its pings only when pong says to.
type fakeRelay struct {
	*httptest.Server
	accepts, pings, binary atomic.Int32
}

func newFakeRelay(t *testing.T, pong bool) *fakeRelay {
	f := &fakeRelay{}
	f.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer ws.CloseNow()
		f.accepts.Add(1)
		for {
			typ, data, err := ws.Read(context.Background())
			if err != nil {
				return
			}
			switch {
			case typ == websocket.MessageBinary:
				f.binary.Add(1)
			case string(data) == "ping":
				f.pings.Add(1)
				if pong {
					ws.Write(context.Background(), websocket.MessageText, []byte("pong"))
				}
			}
		}
	}))
	t.Cleanup(f.Close)
	return f
}

// A socket no browser uses keeps alive on text pings alone, and stays up while they are answered.
func TestAnIdleSocketSendsOnlyTextPings(t *testing.T) {
	t.Cleanup(remote.SetPings(20*time.Millisecond, 200*time.Millisecond))
	f := newFakeRelay(t, true)
	r := newRig(t, echo(), nil, func(*httptest.Server) string { return f.URL })
	waitUntil(t, "pinged", func() bool { return f.pings.Load() >= 10 })
	if s := r.engine.Status(); !s.Connected || s.Via != remote.ViaDirect || f.accepts.Load() != 1 || f.binary.Load() != 0 {
		t.Errorf("%+v after %d sockets and %d binary frames", s, f.accepts.Load(), f.binary.Load())
	}
}

// A direct socket that stops answering pings moves through an exit, and the direct WAN goes last while it
// cools.
func TestAStalledDirectWANCoolsForAnExit(t *testing.T) {
	t.Cleanup(remote.SetPings(30*time.Millisecond, 100*time.Millisecond))
	f := newFakeRelay(t, false)
	var dials atomic.Int32
	var mu sync.Mutex
	var server *httptest.Server
	r := newRig(t, echo(), func() []remote.Exit {
		mu.Lock()
		defer mu.Unlock()
		return []remote.Exit{exitTo(server, "x", &dials)}
	}, func(s *httptest.Server) string {
		mu.Lock()
		server = s
		mu.Unlock()
		return f.URL
	})
	if s := r.engine.Status(); s.Via != remote.ViaDirect {
		t.Fatalf("connected %+v", s)
	}
	r.waitFor("through the exit", func(s remote.Status) bool { return s.Connected && s.Via == remote.ViaExit })
	// A new configuration dials again: through the exit first, the direct WAN untried.
	moved := r.cfg
	moved.RelayURL = f.URL + "/"
	r.engine.Configure(moved)
	waitUntil(t, "dialled again", func() bool { return dials.Load() == 2 && r.engine.Status().Connected })
	if s := r.engine.Status(); s.Via != remote.ViaExit || f.accepts.Load() != 1 {
		t.Errorf("%+v after %d direct sockets", s, f.accepts.Load())
	}
}

// One token raced by many browsers pairs exactly one of them.
func TestOneTokenPairsOneOfManyRacingBrowsers(t *testing.T) {
	r := newRig(t, echo(), nil, nil)
	ctx := ctxFor(t)
	tok, _ := r.tokens.Issue(false, "")
	const racers = 8
	keys := make([]*ecdh.PrivateKey, racers)
	for i := range keys {
		keys[i] = newKey(t)
	}
	var won atomic.Int32
	var wg sync.WaitGroup
	for i, key := range keys {
		wg.Go(func() {
			if c, err := remotetest.Pair(ctx, r.link(tok), key, fmt.Sprint("Racer", i), remotetest.Options{}); err == nil {
				won.Add(1)
				c.Close()
			}
		})
	}
	wg.Wait()
	r.host.mu.Lock()
	paired := len(r.host.devices)
	r.host.mu.Unlock()
	if won.Load() != 1 || paired != 1 {
		t.Errorf("%d browsers paired, %d devices stored", won.Load(), paired)
	}
}

// A pairing whose device is unpaired while it is stored, before its session knows its device, is ended:
// the Kick that missed it is made up for.
func TestAPairingUnpairedAsItLandsIsKicked(t *testing.T) {
	r := newRig(t, echo(), nil, nil)
	r.host.mu.Lock()
	r.host.unpairing = true
	r.host.mu.Unlock()
	tok, _ := r.tokens.Issue(false, "")
	if c, err := remotetest.Pair(ctxFor(t), r.link(tok), newKey(t), "Raced", remotetest.Options{}); err == nil {
		c.Close()
		t.Error("a pairing unpaired as it landed was confirmed")
	}
}

// A browser that floods requests and grants no credit has its refusals bounded: past MaxInFlight of them
// waiting, its session ends, and no goroutine is spent per request.
func TestARequestFloodWithoutCreditIsBounded(t *testing.T) {
	release := make(chan struct{})
	r := newRig(t, http.HandlerFunc(func(_ http.ResponseWriter, req *http.Request) {
		select {
		case <-req.Context().Done():
		case <-release:
		}
	}), nil, nil)
	defer close(release)
	ctx := ctxFor(t)
	tok, _ := r.tokens.Issue(false, "")
	c, err := remotetest.Pair(ctx, r.link(tok), newKey(t), "Flood", remotetest.Options{ManualCredit: true})
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	base := runtime.NumGoroutine()
	var peak, refusing atomic.Int64
	stop, stopped := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(stopped)
		for {
			if n := int64(runtime.NumGoroutine()); n > peak.Load() {
				peak.Store(n)
			}
			if _, n := remote.Held(r.engine); int64(n) > refusing.Load() {
				refusing.Store(int64(n))
			}
			select {
			case <-stop:
				return
			case <-time.After(time.Millisecond):
			}
		}
	}()
	sent := 0
	for range 600 {
		if _, err := c.Start(ctx, http.MethodGet, "/api/slow", nil, nil); err != nil {
			break
		}
		sent++
		time.Sleep(time.Millisecond) // Under the relay's own bound on what one client queues.
	}
	select {
	case <-c.Done():
		if code := c.CloseStatus(); code != relay.CloseKicked {
			t.Errorf("closed with %d", code)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("still open after %d requests", sent)
	}
	close(stop)
	<-stopped
	if grew := peak.Load() - int64(base); grew > 4*remote.MaxInFlight || refusing.Load() > remote.MaxInFlight {
		t.Errorf("%d goroutines more, %d refusals waiting, over %d requests", grew, refusing.Load(), sent)
	}
}

// A request's first chunk past MaxInFlight is refused and never held, however many come.
func TestFirstChunksPastTheLimitAreNotHeld(t *testing.T) {
	r := newRig(t, echo(), nil, nil)
	ctx := ctxFor(t)
	tok, _ := r.tokens.Issue(false, "")
	c, err := remotetest.Pair(ctx, r.link(tok), newKey(t), "Opener", remotetest.Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	for range remote.MaxInFlight {
		if _, err := c.Open(ctx, http.MethodPut, "/api/x"); err != nil {
			t.Fatal(err)
		}
	}
	for i := range 500 {
		req, err := c.Open(ctx, http.MethodPut, "/api/x")
		if err != nil {
			t.Fatal(err)
		}
		if resp, err := req.Wait(ctx); err != nil || resp.Status != http.StatusTooManyRequests {
			t.Fatalf("first chunk %d past the limit: %d %v", i, resp.Status, err)
		}
	}
	if reqs, _ := remote.Held(r.engine); reqs != remote.MaxInFlight {
		t.Errorf("%d requests held", reqs)
	}
	select {
	case <-c.Done():
		t.Errorf("the session ended: %v", c.Err())
	default:
	}
}
