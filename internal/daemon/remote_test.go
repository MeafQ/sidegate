package daemon

import (
	"context"
	"crypto/ecdh"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"sidegate/internal/noise"
	"sidegate/internal/relay"
	"sidegate/internal/remote"
	"sidegate/internal/remote/remotetest"
)

var relaySecret = strings.Repeat("r", 32)

// remoteDaemon is the page daemon with remote access on a real relay, its controller on a clock a test
// moves, and its remote engine running.
type remoteDaemon struct {
	h      *pageDaemon
	page   *httptest.Server
	relay  *httptest.Server
	offset atomic.Int64
}

func newRemoteDaemon(t *testing.T) *remoteDaemon {
	t.Helper()
	d := &remoteDaemon{h: &pageDaemon{t: t, dist: t.TempDir(), base: DefaultBasePath, localRelay: true}}
	d.h.reset()
	d.page = httptest.NewServer(d.h)
	srv, err := relay.New(relay.Config{Secret: []byte(relaySecret), MinVersion: "v0.1.0", Assets: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	d.relay = httptest.NewServer(srv)
	h := d.h
	h.mu.Lock()
	h.stop()
	h.app.control.now = func() time.Time { return time.Now().Add(time.Duration(d.offset.Load())) }
	h.stop = h.start(h.app)
	app := h.app
	h.mu.Unlock()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		app.remote.Run(ctx)
	}()
	t.Cleanup(func() {
		cancel()
		<-done
		srv.Shutdown(context.Background())
		d.relay.Close()
		d.page.CloseClientConnections()
		d.page.Close()
		h.mu.Lock()
		defer h.mu.Unlock()
		h.stop()
		h.app.Close()
	})
	return d
}

func (d *remoteDaemon) app() *App {
	app, _ := d.h.current()
	return app
}

// remoteView reads api/remote locally.
func (d *remoteDaemon) remoteView(t *testing.T) RemoteView {
	t.Helper()
	got := read(t, d.page.URL, "api/remote")
	var v RemoteView
	if got.status != http.StatusOK || json.Unmarshal([]byte(got.body), &v) != nil {
		t.Fatalf("api/remote: %+v", got)
	}
	return v
}

func (d *remoteDaemon) waitView(t *testing.T, what string, ok func(RemoteView) bool) RemoteView {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for {
		v := d.remoteView(t)
		if ok(v) {
			return v
		}
		if time.Now().After(deadline) {
			t.Fatalf("api/remote never %s: %+v", what, v)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// pairLink asks for a pairing link locally.
func (d *remoteDaemon) pairLink(t *testing.T, allowSecrets bool) remotetest.Link {
	t.Helper()
	body, _ := json.Marshal(map[string]bool{"allowSecrets": allowSecrets})
	got := mutate(t, d.page.URL, http.MethodPost, "api/remote/pair", "", nil, string(body))
	return linkOf(t, got.status, got.body)
}

func linkOf(t *testing.T, status int, body string) remotetest.Link {
	t.Helper()
	var p PairView
	if status != http.StatusOK || json.Unmarshal([]byte(body), &p) != nil {
		t.Fatalf("pair: %d %s", status, body)
	}
	if strings.Contains(p.PairURL, "?") || !strings.Contains(p.PairURL, "/#pair=") {
		t.Errorf("the pairing link %s carries its pairing outside the fragment", p.PairURL)
	}
	l, err := remotetest.ParseLink(p.PairURL)
	if err != nil {
		t.Fatal(err)
	}
	if l.TokenID != p.TokenID || l.Token != p.Token || l.ClTag != p.ClTag || l.Pubkey != p.NoisePubkey || l.GatewayID != p.GatewayID {
		t.Errorf("the link %+v differs from its answer %+v", l, p)
	}
	return l
}

func deviceKey(t *testing.T) *ecdh.PrivateKey {
	t.Helper()
	k, err := noise.GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	return k
}

// call sends one API request through the tunnel, as the remote app does, with the session's CSRF token.
func call(t *testing.T, c *remotetest.Client, method, path, body string) remotetest.Response {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	header := map[string]string{"X-Sidegate-Csrf": "token-1", "Idempotency-Key": strings.ReplaceAll(t.Name(), "/", "-") + method + path + body}
	if body != "" {
		header["Content-Type"] = "application/json"
	}
	resp, err := c.Do(ctx, method, path, header, []byte(body))
	if err != nil {
		t.Fatalf("%s %s: %v", method, path, err)
	}
	return resp
}

func reasonOf(t *testing.T, resp remotetest.Response) Reason {
	t.Helper()
	var e errorBody
	json.Unmarshal(resp.Body, &e)
	return e.Reason
}

func waitClosed(t *testing.T, c *remotetest.Client) {
	t.Helper()
	select {
	case <-c.Done():
		if code := c.CloseStatus(); code != relay.CloseKicked {
			t.Errorf("%s closed with %d, want kicked", c.DeviceID(), code)
		}
	case <-time.After(5 * time.Second):
		t.Errorf("%s is still connected", c.DeviceID())
	}
}

// Remote access end to end, on the real daemon and a real relay: turned on from the gateway's own page,
// paired by link, served the shared API under the CSRF token api/session gives, kept from what only the
// gateway's own page does and from secrets until allowed, given events in its own frames, and every
// session of a device and of those it paired ended the moment it is unpaired.
func TestRemoteAccessEndToEnd(t *testing.T) {
	d := newRemoteDaemon(t)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	put := func(body string) answer {
		return mutate(t, d.page.URL, http.MethodPut, "api/remote", "put-"+body, nil, body)
	}

	// The first time, the relay's secret is required, and it is never stored.
	if got := put(`{"enabled":true,"relayUrl":"` + d.relay.URL + `"}`); got.status != http.StatusUnprocessableEntity || !strings.Contains(got.body, string(RefusedRelaySecret)) {
		t.Fatalf("turned on with no secret: %+v", got)
	}
	if got := put(`{"enabled":true,"relayUrl":"https://user@relay.example/x?y"}`); got.status != http.StatusUnprocessableEntity || !strings.Contains(got.body, string(RefusedRelayURL)) {
		t.Errorf("a relay URL with a login, path and query: %+v", got)
	}
	on := put(`{"enabled":true,"relayUrl":"` + d.relay.URL + `/","relaySecret":"` + relaySecret + `"}`)
	if on.status != http.StatusOK || strings.Contains(on.body, relaySecret) {
		t.Fatalf("turned on: %+v", on)
	}
	v := d.waitView(t, "connected", func(v RemoteView) bool { return v.Connected })
	if !v.Enabled || !relay.ValidGatewayID(v.GatewayID) || len(v.GatewayID) != 32 || v.RelayURL != d.relay.URL || !v.HasRelayAuth || v.Via != remote.ViaDirect || v.NoisePubkey == "" || v.ThisDeviceID != "" {
		t.Errorf("api/remote: %+v", v)
	}
	app := d.app()
	var stored int
	if err := app.Queries.state.reader.QueryRow(`SELECT count(*) FROM secrets WHERE value LIKE ?`, "%"+relaySecret+"%").Scan(&stored); err != nil || stored != 0 {
		t.Errorf("state.db holds the relay secret in %d rows: %v", stored, err)
	}
	settings := read(t, d.page.URL, "api/settings")
	if strings.Contains(settings.body, "remote") || strings.Contains(settings.body, v.GatewayID) {
		t.Errorf("api/settings shows remote access: %s", settings.body)
	}

	// Pairing: a link from the gateway's own page pairs one browser, not allowed secrets.
	keyA := deviceKey(t)
	a, err := remotetest.Pair(ctx, d.pairLink(t, false), keyA, "Laptop", remotetest.Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	if a.DeviceID() == "" {
		t.Fatal("paired with no device id")
	}
	session := call(t, a, http.MethodGet, "/api/session", "")
	var s Session
	if session.Status != http.StatusOK || json.Unmarshal(session.Body, &s) != nil || s.CSRF != "token-1" {
		t.Fatalf("api/session through the tunnel: %d %s", session.Status, session.Body)
	}
	var seen RemoteView
	if got := call(t, a, http.MethodGet, "/api/remote", ""); got.Status != http.StatusOK || json.Unmarshal(got.Body, &seen) != nil || seen.ThisDeviceID != a.DeviceID() {
		t.Fatalf("api/remote through the tunnel: %d %s", got.Status, got.Body)
	}
	if len(seen.Devices) != 1 || seen.Devices[0].PairedBy != nil || seen.Devices[0].AllowSecrets || seen.Devices[0].Name != "Laptop" {
		t.Errorf("devices: %+v", seen.Devices)
	}
	if got := call(t, a, http.MethodGet, "/api/state", ""); got.Status != http.StatusOK {
		t.Errorf("api/state through the tunnel: %d", got.Status)
	}

	// What only the gateway's own page does, and secrets, are refused; so is the SSE stream.
	for _, c := range []struct {
		method, path, body string
		status             int
		reason             Reason
	}{
		{http.MethodPut, "/api/remote", `{"enabled":false,"relayUrl":""}`, http.StatusForbidden, RefusedLocalOnly},
		{http.MethodPatch, "/api/remote/devices/" + a.DeviceID(), `{"allowSecrets":true}`, http.StatusForbidden, RefusedLocalOnly},
		{http.MethodPut, "/api/unifi/key", `{"key":"k"}`, http.StatusForbidden, RefusedSecretDenied},
		{http.MethodGet, "/api/sources/aurora/url", "", http.StatusForbidden, RefusedSecretDenied},
		{http.MethodGet, "/api/sources/aurora/text", "", http.StatusForbidden, RefusedSecretDenied},
		{http.MethodGet, "/api/sources/aurora/servers/x/text", "", http.StatusForbidden, RefusedSecretDenied},
		{http.MethodGet, "/api/lists/x/url", "", http.StatusForbidden, RefusedSecretDenied},
		{http.MethodPost, "/api/remote/pair", `{"allowSecrets":true}`, http.StatusForbidden, RefusedSecretDenied},
		{http.MethodGet, "/api/events", "", http.StatusBadRequest, RefusedRemoteEvents},
	} {
		if got := call(t, a, c.method, c.path, c.body); got.Status != c.status || reasonOf(t, got) != c.reason {
			t.Errorf("%s %s through the tunnel: %d %s", c.method, c.path, got.Status, got.Body)
		} else if keyed := c.method != http.MethodGet && c.path != "/api/remote/pair"; keyed && c.status == http.StatusForbidden && got.Header[RevisionHeader] == "" {
			// A keyed write reads a refusal with no revision as no answer, and retries it until it times out. Pairing is unkeyed.
			t.Errorf("%s %s refused %s with no %s: %v", c.method, c.path, c.reason, RevisionHeader, got.Header)
		}
	}
	// A device the tunnel names but the gateway no longer knows is refused the same way.
	stray := httptest.NewRecorder()
	(*app.remoteAPI.Load()).ServeHTTP(stray, httptest.NewRequest(http.MethodPost, "/api/slots", strings.NewReader("{}")))
	if stray.Code != http.StatusForbidden || !strings.Contains(stray.Body.String(), string(RefusedDeviceGone)) || stray.Header().Get(RevisionHeader) == "" {
		t.Errorf("a gone device's write: %d %v %s", stray.Code, stray.Header(), stray.Body)
	}
	if got, err := a.Do(ctx, http.MethodPatch, "/api/remote/devices/"+a.DeviceID(), map[string]string{"Content-Type": "application/json", "Idempotency-Key": "no-token"}, []byte(`{"name":"Forged"}`)); err != nil || got.Status != http.StatusForbidden || reasonOf(t, got) != RefusedToken {
		t.Errorf("a write through the tunnel without the CSRF token: %+v %v", got, err)
	}
	if got := call(t, a, http.MethodPatch, "/api/remote/devices/"+a.DeviceID(), `{"name":"Work laptop"}`); got.Status != http.StatusOK || !strings.Contains(string(got.Body), "Work laptop") {
		t.Errorf("a rename through the tunnel: %d %s", got.Status, got.Body)
	}

	// A paired device's own link pairs another, which it paired.
	link := call(t, a, http.MethodPost, "/api/remote/pair", `{"allowSecrets":false}`)
	b, err := remotetest.Pair(ctx, linkOf(t, link.Status, string(link.Body)), deviceKey(t), "Phone", remotetest.Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	v = d.waitView(t, "both online", func(v RemoteView) bool { return len(v.Devices) == 2 && v.Devices[0].Online && v.Devices[1].Online })
	if by := v.Devices[1].PairedBy; by == nil || *by != a.DeviceID() {
		t.Errorf("the second device paired by %v, want %s", by, a.DeviceID())
	}

	// Allowing secrets takes effect on the next request of the live session.
	if got := mutate(t, d.page.URL, http.MethodPatch, "api/remote/devices/"+a.DeviceID(), "allow", nil, `{"allowSecrets":true}`); got.status != http.StatusOK {
		t.Fatalf("allowing secrets: %+v", got)
	}
	if got := call(t, a, http.MethodGet, "/api/sources/aurora/url", ""); got.Status != http.StatusOK || !strings.Contains(string(got.Body), "url") {
		t.Errorf("a secret read once allowed: %d %s", got.Status, got.Body)
	}
	if got := call(t, b, http.MethodGet, "/api/sources/aurora/url", ""); got.Status != http.StatusForbidden {
		t.Errorf("a device not allowed secrets read one: %d", got.Status)
	}

	// Events come in the tunnel's own frames.
	if err := b.Subscribe(true); err != nil {
		t.Fatal(err)
	}
	time.Sleep(100 * time.Millisecond)
	if got := mutate(t, d.page.URL, http.MethodPatch, "api/remote/devices/"+b.DeviceID(), "rename-b", nil, `{"name":"Old phone"}`); got.status != http.StatusOK {
		t.Fatalf("a rename: %+v", got)
	}
	for heard := false; !heard; {
		select {
		case e := <-b.Events():
			var change ChangeEvent
			if json.Unmarshal(e, &change) != nil {
				t.Fatalf("event %s", e)
			}
			heard = change.Kind == "remote"
		case <-time.After(5 * time.Second):
			t.Fatal("no remote event through the tunnel")
		}
	}

	// Unpairing the first device unpairs the one it paired, and ends both sessions at once.
	gone := mutate(t, d.page.URL, http.MethodDelete, "api/remote/devices/"+a.DeviceID(), "unpair", nil, "")
	var deleted struct {
		Deleted []string `json:"deleted"`
	}
	if gone.status != http.StatusOK || json.Unmarshal([]byte(gone.body), &deleted) != nil || !slices.Equal(deleted.Deleted, []string{a.DeviceID(), b.DeviceID()}) {
		t.Errorf("unpaired: %+v", gone)
	}
	waitClosed(t, a)
	waitClosed(t, b)
	var left int
	if err := app.Queries.state.reader.QueryRow(`SELECT count(*) FROM remote_devices`).Scan(&left); err != nil || left != 0 {
		t.Errorf("%d devices stored after unpairing: %v", left, err)
	}
	if _, err := remotetest.Connect(ctx, remotetest.Gateway{RelayURL: d.relay.URL, ID: v.GatewayID, ClTag: relay.ClientTag([]byte(relaySecret), v.GatewayID), Pubkey: noisePub(t, v)}, keyA, remotetest.Options{}); err == nil {
		t.Error("an unpaired device connected again")
	}

	// Off, a link isn't made, and the gateway leaves the relay; its id and key are kept for when it's back.
	if got := put(`{"enabled":false,"relayUrl":""}`); got.status != http.StatusOK {
		t.Fatalf("turned off: %+v", got)
	}
	off := d.waitView(t, "disconnected", func(v RemoteView) bool { return !v.Connected })
	if off.GatewayID != v.GatewayID || off.NoisePubkey != v.NoisePubkey || off.RelayURL != v.RelayURL || !off.HasRelayAuth {
		t.Errorf("turned off: %+v", off)
	}
	if got := mutate(t, d.page.URL, http.MethodPost, "api/remote/pair", "", nil, `{}`); got.status != http.StatusConflict {
		t.Errorf("a link while off: %+v", got)
	}
}

func noisePub(t *testing.T, v RemoteView) []byte {
	t.Helper()
	l := remotetest.Link{Pubkey: v.NoisePubkey}
	g, err := l.Gateway()
	if err != nil {
		t.Fatal(err)
	}
	return g.Pubkey
}

// A session touches its device's seen_at once a day, not on every connect.
func TestARemoteSessionTouchesSeenAtDaily(t *testing.T) {
	d := newRemoteDaemon(t)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if got := mutate(t, d.page.URL, http.MethodPut, "api/remote", "on", nil, `{"enabled":true,"relayUrl":"`+d.relay.URL+`","relaySecret":"`+relaySecret+`"}`); got.status != http.StatusOK {
		t.Fatalf("turned on: %+v", got)
	}
	v := d.waitView(t, "connected", func(v RemoteView) bool { return v.Connected })
	key := deviceKey(t)
	c, err := remotetest.Pair(ctx, d.pairLink(t, false), key, "Desk", remotetest.Options{})
	if err != nil {
		t.Fatal(err)
	}
	c.Close()
	seenAt := func() time.Time {
		return d.app().remoteState.Load().devices[c.DeviceID()].SeenAt
	}
	paired := seenAt()
	g := remotetest.Gateway{RelayURL: d.relay.URL, ID: v.GatewayID, ClTag: relay.ClientTag([]byte(relaySecret), v.GatewayID), Pubkey: noisePub(t, v)}
	connect := func() {
		t.Helper()
		again, err := remotetest.Connect(ctx, g, key, remotetest.Options{})
		if err != nil {
			t.Fatal(err)
		}
		again.Close()
	}
	d.offset.Store(int64(time.Hour))
	connect()
	if got := seenAt(); !got.Equal(paired) {
		t.Errorf("an hour on, seen_at moved from %v to %v", paired, got)
	}
	d.offset.Store(int64(25 * time.Hour))
	connect()
	if got := seenAt(); !got.After(paired.Add(24 * time.Hour)) {
		t.Errorf("a day on, seen_at is %v, paired %v", got, paired)
	}
	var stored int64
	if err := d.app().Queries.state.reader.QueryRow(`SELECT seen_at FROM remote_devices WHERE id=?`, c.DeviceID()).Scan(&stored); err != nil || stored != seenAt().UnixMilli() {
		t.Errorf("state.db holds seen_at %v: %v", time.UnixMilli(stored), err)
	}
}

// A pairing link that allows secrets pairs nothing once the device that made it is no longer allowed them:
// the downgrade revokes its open links, and one that outlived it, as one racing it would, is refused as
// it lands. No device is stored either time.
func TestARemoteSecretsLinkDiesWithItsIssuersSecrets(t *testing.T) {
	d := newRemoteDaemon(t)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if got := mutate(t, d.page.URL, http.MethodPut, "api/remote", "on", nil, `{"enabled":true,"relayUrl":"`+d.relay.URL+`","relaySecret":"`+relaySecret+`"}`); got.status != http.StatusOK {
		t.Fatalf("turned on: %+v", got)
	}
	v := d.waitView(t, "connected", func(v RemoteView) bool { return v.Connected })
	a, err := remotetest.Pair(ctx, d.pairLink(t, true), deviceKey(t), "Trusted", remotetest.Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	issued := call(t, a, http.MethodPost, "/api/remote/pair", `{"allowSecrets":true}`)
	link := linkOf(t, issued.Status, string(issued.Body))
	if got := mutate(t, d.page.URL, http.MethodPatch, "api/remote/devices/"+a.DeviceID(), "downgrade", nil, `{"allowSecrets":false}`); got.status != http.StatusOK {
		t.Fatalf("taking secrets away: %+v", got)
	}
	var id [remote.TokenIDSize]byte
	raw, _ := base64.RawURLEncoding.DecodeString(link.TokenID)
	copy(id[:], raw)
	if _, live := d.app().pairings.Peek(id); live {
		t.Error("taking a device's secrets away left its link that allows them open")
	}
	if b, err := remotetest.Pair(ctx, link, deviceKey(t), "Heir", remotetest.Options{}); err == nil {
		defer b.Close()
		t.Errorf("a link of a device whose secrets were taken paired %s; its secret read: %d", b.DeviceID(), call(t, b, http.MethodGet, "/api/sources/aurora/url", "").Status)
	}

	tok, err := d.app().pairings.Issue(true, a.DeviceID())
	if err != nil {
		t.Fatal(err)
	}
	b64 := base64.RawURLEncoding.EncodeToString
	outlived := remotetest.Link{RelayURL: d.relay.URL, GatewayID: v.GatewayID, Pubkey: v.NoisePubkey, ClTag: relay.ClientTag([]byte(relaySecret), v.GatewayID),
		TokenID: b64(tok.ID[:]), Token: b64(tok.Secret[:])}
	if b, err := remotetest.Pair(ctx, outlived, deviceKey(t), "Heir", remotetest.Options{}); err == nil {
		defer b.Close()
		t.Errorf("a link that outlived its device's secrets paired %s", b.DeviceID())
	}
	var stored int
	if err := d.app().Queries.state.reader.QueryRow(`SELECT count(*) FROM remote_devices`).Scan(&stored); err != nil || stored != 1 {
		t.Errorf("%d devices stored: %v", stored, err)
	}
}
