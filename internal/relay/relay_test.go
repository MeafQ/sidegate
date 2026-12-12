package relay

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

var testSecret = []byte("0123456789abcdef0123456789abcdef")

const gwID = "gateway-0001"

// newRelay starts a relay; each setup runs on it before it serves.
func newRelay(t *testing.T, cfg Config, setup ...func(*Server)) (*Server, *httptest.Server) {
	t.Helper()
	cfg.Secret = testSecret
	if cfg.MinVersion == "" {
		cfg.MinVersion = "v0.4.0"
	}
	s, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range setup {
		f(s)
	}
	ts := httptest.NewServer(s)
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := s.Shutdown(ctx); err != nil {
			t.Error("shutdown:", err)
		}
		ts.Close()
	})
	return s, ts
}

// unlimited moves the relay's clock an hour each time a limit is asked, so every bucket is full.
func unlimited(s *Server) {
	now := time.Unix(0, 0)
	s.limits.now = func() time.Time { now = now.Add(time.Hour); return now } // under limiter.mu
}

// frozen stops the relay's clock, so no bucket refills.
func frozen(s *Server) { s.limits.now = func() time.Time { return time.Unix(0, 0) } }

func wsURL(ts *httptest.Server, path string, q url.Values) string {
	return "ws" + strings.TrimPrefix(ts.URL, "http") + path + "?" + q.Encode()
}

func dial(t *testing.T, u string, header http.Header) (*websocket.Conn, int) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	c, resp, err := websocket.Dial(ctx, u, &websocket.DialOptions{HTTPHeader: header})
	if err != nil {
		if resp == nil {
			t.Fatal(err)
		}
		return nil, resp.StatusCode
	}
	c.SetReadLimit(MaxFrame)
	t.Cleanup(func() { c.CloseNow() })
	return c, http.StatusSwitchingProtocols
}

func dialGateway(t *testing.T, ts *httptest.Server, id, version string) *websocket.Conn {
	t.Helper()
	c, status := dial(t, wsURL(ts, "/ws/gateway", url.Values{"id": {id}, "version": {version}}),
		http.Header{"Authorization": {"Bearer " + GatewayTag(testSecret, id)}})
	if c == nil {
		t.Fatalf("gateway dial: %d", status)
	}
	return c
}

func dialClient(t *testing.T, ts *httptest.Server, id string) *websocket.Conn {
	t.Helper()
	c, status := dial(t, wsURL(ts, "/ws/client", url.Values{"id": {id}, "tag": {ClientTag(testSecret, id)}}), nil)
	if c == nil {
		t.Fatalf("client dial: %d", status)
	}
	return c
}

func read(t *testing.T, c *websocket.Conn) []byte {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	typ, data, err := c.Read(ctx)
	if err != nil {
		t.Fatal("read:", err)
	}
	if typ != websocket.MessageBinary {
		t.Fatalf("text frame %q", data)
	}
	return data
}

func write(t *testing.T, c *websocket.Conn, frame []byte) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := c.Write(ctx, websocket.MessageBinary, frame); err != nil {
		t.Fatal("write:", err)
	}
}

func expectClose(t *testing.T, c *websocket.Conn, code websocket.StatusCode, reason string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	for {
		_, data, err := c.Read(ctx)
		if err == nil {
			t.Logf("frame before close: %x", data)
			continue
		}
		var ce websocket.CloseError
		if !errors.As(err, &ce) || ce.Code != code || (reason != "" && ce.Reason != reason) {
			t.Fatalf("closed with %v, want %d %q", err, code, reason)
		}
		return
	}
}

// joined reads a PEER_JOINED and returns its connId.
func joined(t *testing.T, gw *websocket.Conn) uint32 {
	t.Helper()
	f := read(t, gw)
	id, _ := ConnID(f)
	if f[0] != FramePeerJoined || len(f) != HeaderSize || id == 0 {
		t.Fatalf("want PEER_JOINED, got %x", f)
	}
	return id
}

func expectFrame(t *testing.T, c *websocket.Conn, want []byte) {
	t.Helper()
	if got := read(t, c); !bytes.Equal(got, want) {
		t.Fatalf("frame %x, want %x", got, want)
	}
}

func TestTags(t *testing.T) {
	m := hmac.New(sha256.New, testSecret)
	m.Write([]byte("gw" + gwID))
	if GatewayTag(testSecret, gwID) != hex.EncodeToString(m.Sum(nil)) {
		t.Fatal("gwTag is hex(HMAC-SHA256(secret, \"gw\" || id))")
	}
	m = hmac.New(sha256.New, testSecret)
	m.Write([]byte("cl" + gwID))
	if ClientTag(testSecret, gwID) != hex.EncodeToString(m.Sum(nil)) {
		t.Fatal("clTag is hex(HMAC-SHA256(secret, \"cl\" || id))")
	}
	if GatewayTag(testSecret, gwID) == ClientTag(testSecret, gwID) {
		t.Fatal("tags are separated by kind")
	}
	for id, want := range map[string]bool{
		"abcdefgh": true, "A_b-C_d-0123": true, strings.Repeat("a", 64): true,
		"abcdefg": false, strings.Repeat("a", 65): false, "abcdefgh/": false, "abc defgh": false, "abcdéfgh": false, "": false,
	} {
		if ValidGatewayID(id) != want {
			t.Errorf("ValidGatewayID(%q) != %v", id, want)
		}
	}
	if _, err := New(Config{Secret: testSecret[:31], MinVersion: "v0.4.0"}); err == nil {
		t.Fatal("a short secret fails closed")
	}
}

func TestSocketAuth(t *testing.T) {
	s, ts := newRelay(t, Config{})
	gwTag, clTag := GatewayTag(testSecret, gwID), ClientTag(testSecret, gwID)
	gw := func(id, version string, h http.Header) int {
		_, status := dial(t, wsURL(ts, "/ws/gateway", url.Values{"id": {id}, "version": {version}}), h)
		return status
	}
	bearer := func(tag string) http.Header { return http.Header{"Authorization": {"Bearer " + tag}} }
	for name, c := range map[string]struct{ got, want int }{
		"gateway no tag":          {gw(gwID, "v0.4.0", nil), 401},
		"gateway basic auth":      {gw(gwID, "v0.4.0", http.Header{"Authorization": {"Basic " + gwTag}}), 401},
		"gateway wrong tag":       {gw(gwID, "v0.4.0", bearer(strings.Repeat("0", 64))), 403},
		"gateway client tag":      {gw(gwID, "v0.4.0", bearer(clTag)), 403},
		"gateway other id's tag":  {gw("gateway-0002", "v0.4.0", bearer(gwTag)), 403},
		"gateway bad id":          {gw("short", "v0.4.0", bearer(gwTag)), 400},
		"gateway bad version":     {gw(gwID, "0.4.0", bearer(gwTag)), 400},
		"gateway dev, no assets":  {gw(gwID, "dev", bearer(gwTag)), 400},
		"gateway version garbage": {gw(gwID, "v1.2.3-rc1", bearer(gwTag)), 400},
	} {
		if c.got != c.want {
			t.Errorf("%s: %d, want %d", name, c.got, c.want)
		}
	}
	cl := func(id, tag string) int {
		_, status := dial(t, wsURL(ts, "/ws/client", url.Values{"id": {id}, "tag": {tag}}), nil)
		return status
	}
	for name, c := range map[string]struct{ got, want int }{
		"client no tag":      {cl(gwID, ""), 401},
		"client wrong tag":   {cl(gwID, "zz"), 403},
		"client gateway tag": {cl(gwID, gwTag), 403},
		"client bad id":      {cl("bad id!!", clTag), 400},
	} {
		if c.got != c.want {
			t.Errorf("%s: %d, want %d", name, c.got, c.want)
		}
	}
	if n := len(s.hub.rooms); n != 0 {
		t.Fatalf("refused sockets made %d rooms", n)
	}
}

func presence(t *testing.T, ts *httptest.Server, body string) (int, []presenceAnswer) {
	t.Helper()
	resp, err := http.Post(ts.URL+"/presence", "application/json", strings.NewReader(body))
	return decodePresence(t, resp, err)
}

func decodePresence(t *testing.T, resp *http.Response, err error) (int, []presenceAnswer) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var out []presenceAnswer
	if resp.StatusCode == 200 {
		if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
			t.Fatal(err)
		}
	}
	return resp.StatusCode, out
}

func TestPresence(t *testing.T) {
	s, ts := newRelay(t, Config{})
	dialGateway(t, ts, gwID, "v0.4.1")
	waitFor(t, func() bool { on, _ := s.hub.presence(gwID); return on })
	q, _ := json.Marshal([]presenceQuery{
		{gwID, ClientTag(testSecret, gwID)},
		{"gateway-0002", ClientTag(testSecret, "gateway-0002")},
		{gwID, GatewayTag(testSecret, gwID)},
		{"bad", "x"},
	})
	status, got := presence(t, ts, string(q))
	want := []presenceAnswer{{ID: gwID, Online: true, Version: "v0.4.1"}, {ID: "gateway-0002"}, {ID: gwID}, {ID: "bad"}}
	if status != 200 || len(got) != len(want) {
		t.Fatalf("presence: %d %v", status, got)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("answer %d: %+v, want %+v", i, got[i], want[i])
		}
	}
	if n := len(s.hub.rooms); n != 1 {
		t.Fatalf("presence made rooms: %d", n)
	}
	many := make([]presenceQuery, MaxPresence+1)
	q, _ = json.Marshal(many)
	for name, body := range map[string]string{"over the cap": string(q), "not json": "{", "object": `{"id":"x"}`,
		"null": "null", "trailing": "[] []", "unknown field": `[{"id":"x","clTag":"y","z":1}]`, "wrong type": `[{"id":1}]`} {
		if status, _ := presence(t, ts, body); status != 400 {
			t.Errorf("%s: %d, want 400", name, status)
		}
	}
	if status, got := presence(t, ts, "[]"); status != 200 || len(got) != 0 {
		t.Errorf("empty query: %d %v", status, got)
	}
	big := "[" + strings.Repeat(" ", maxPresenceBody) + "]"
	if status, _ := presence(t, ts, big); status != http.StatusRequestEntityTooLarge {
		t.Errorf("over 16 KiB: %d, want 413", status)
	}
	// Streamed with no Content-Length, the cap still holds.
	resp, err := http.Post(ts.URL+"/presence", "application/json", io.MultiReader(strings.NewReader(big)))
	if status, _ := decodePresence(t, resp, err); status != http.StatusRequestEntityTooLarge {
		t.Errorf("over 16 KiB, chunked: %d, want 413", status)
	}
	for _, method := range []string{http.MethodGet, http.MethodPut, http.MethodDelete} {
		req, _ := http.NewRequest(method, ts.URL+"/presence", nil)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusMethodNotAllowed || resp.Header.Get("Allow") != "POST" {
			t.Errorf("%s /presence: %d Allow %q, want 405 Allow POST", method, resp.StatusCode, resp.Header.Get("Allow"))
		}
	}
}

// One gateway asked about too often must not blank the others in the same batch.
func TestPresenceRateLimitPerGateway(t *testing.T) {
	s, ts := newRelay(t, Config{}, frozen)
	const other = "gateway-0002"
	dialGateway(t, ts, other, "v0.4.2")
	waitFor(t, func() bool { on, _ := s.hub.presence(other); return on })
	hot := presenceQuery{gwID, ClientTag(testSecret, gwID)}
	burn := make([]presenceQuery, 30)
	for i := range burn {
		burn[i] = hot
	}
	q, _ := json.Marshal(burn)
	for range int(presenceRate.burst) / len(burn) {
		if status, _ := presence(t, ts, string(q)); status != 200 {
			t.Fatalf("within the burst: %d", status)
		}
	}
	q, _ = json.Marshal([]presenceQuery{hot, {other, ClientTag(testSecret, other)}, {"bad", "x"}})
	status, got := presence(t, ts, string(q))
	want := []presenceAnswer{{ID: gwID, RateLimited: true}, {ID: other, Online: true, Version: "v0.4.2"}, {ID: "bad"}}
	if status != 200 || len(got) != len(want) {
		t.Fatalf("mixed batch: %d %v", status, got)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("answer %d: %+v, want %+v", i, got[i], want[i])
		}
	}
	q, _ = json.Marshal([]presenceQuery{hot, {"bad", "x"}})
	if status, _ := presence(t, ts, string(q)); status != http.StatusTooManyRequests {
		t.Fatalf("every valid gateway limited: %d, want 429", status)
	}
}

func waitFor(t *testing.T, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatal("timed out")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestGatewayTakeover(t *testing.T) {
	_, ts := newRelay(t, Config{})
	gw1 := dialGateway(t, ts, gwID, "v0.4.0")
	c1, c2 := dialClient(t, ts, gwID), dialClient(t, ts, gwID)
	expectFrame(t, c1, GatewayUpFrame("v0.4.0"))
	expectFrame(t, c2, GatewayUpFrame("v0.4.0"))
	id1, id2 := joined(t, gw1), joined(t, gw1)

	gw2 := dialGateway(t, ts, gwID, "v0.5.0")
	expectClose(t, gw1, CloseReplaced, "replaced")
	expectFrame(t, c1, GatewayUpFrame("v0.5.0"))
	expectFrame(t, c2, GatewayUpFrame("v0.5.0"))
	got := map[uint32]bool{joined(t, gw2): true, joined(t, gw2): true}
	if !got[id1] || !got[id2] {
		t.Fatalf("new gateway joined %v, want %d and %d", got, id1, id2)
	}
	// The old gateway's end must not read as the gateway going down.
	write(t, gw2, DataFrame(id1, []byte("after")))
	expectFrame(t, c1, DataFrame(id1, []byte("after")))
	write(t, c2, DataFrame(0, []byte("up")))
	expectFrame(t, gw2, DataFrame(id2, []byte("up")))
}

func TestRouting(t *testing.T) {
	_, ts := newRelay(t, Config{})
	gw := dialGateway(t, ts, gwID, "v0.4.0")
	c1 := dialClient(t, ts, gwID)
	expectFrame(t, c1, GatewayUpFrame("v0.4.0"))
	id1 := joined(t, gw)
	c2 := dialClient(t, ts, gwID)
	expectFrame(t, c2, GatewayUpFrame("v0.4.0"))
	id2 := joined(t, gw)
	if id1 == id2 {
		t.Fatal("connIds are unique")
	}
	// A client's connId is the relay's, whatever the client wrote.
	write(t, c1, DataFrame(id2, []byte("spoof")))
	expectFrame(t, gw, DataFrame(id1, []byte("spoof")))
	write(t, c2, DataFrame(0, nil))
	expectFrame(t, gw, DataFrame(id2, nil))

	write(t, gw, DataFrame(id2, []byte("for two")))
	write(t, gw, DataFrame(9999, []byte("nobody")))
	write(t, gw, DataFrame(id1, []byte("for one")))
	expectFrame(t, c1, DataFrame(id1, []byte("for one")))
	expectFrame(t, c2, DataFrame(id2, []byte("for two")))

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := c1.Write(ctx, websocket.MessageText, []byte("ping")); err != nil {
		t.Fatal(err)
	}
	if typ, data, err := c1.Read(ctx); err != nil || typ != websocket.MessageText || string(data) != "pong" {
		t.Fatalf("ping: %v %q %v", typ, data, err)
	}

	write(t, c2, ConnFrame(FramePeerJoined, 1))
	expectClose(t, c2, websocket.StatusProtocolError, "")
	if f := read(t, gw); f[0] != FramePeerLeft || !bytes.Equal(f, ConnFrame(FramePeerLeft, id2)) {
		t.Fatalf("want PEER_LEFT(%d), got %x", id2, f)
	}
	c1.Write(ctx, websocket.MessageText, []byte("hello"))
	expectClose(t, c1, websocket.StatusUnsupportedData, "")
	expectFrame(t, gw, ConnFrame(FramePeerLeft, id1))

	write(t, gw, []byte{FrameGatewayUp, 'x'})
	expectClose(t, gw, websocket.StatusProtocolError, "")
}

func TestGatewayDownAndUp(t *testing.T) {
	_, ts := newRelay(t, Config{})
	c := dialClient(t, ts, gwID)
	expectFrame(t, c, []byte{FrameGatewayDown})
	write(t, c, DataFrame(0, []byte("dropped")))
	gw := dialGateway(t, ts, gwID, "v0.4.3")
	expectFrame(t, c, GatewayUpFrame("v0.4.3"))
	id := joined(t, gw)
	gw.Close(websocket.StatusNormalClosure, "")
	expectFrame(t, c, []byte{FrameGatewayDown})
	gw = dialGateway(t, ts, gwID, "v0.4.3")
	expectFrame(t, c, GatewayUpFrame("v0.4.3"))
	if got := joined(t, gw); got != id {
		t.Fatalf("rejoin connId %d, want %d", got, id)
	}
	c.Close(websocket.StatusNormalClosure, "")
	expectFrame(t, gw, ConnFrame(FramePeerLeft, id))
}

func TestKick(t *testing.T) {
	s, ts := newRelay(t, Config{})
	gw := dialGateway(t, ts, gwID, "v0.4.0")
	c1, c2 := dialClient(t, ts, gwID), dialClient(t, ts, gwID)
	id1, id2 := joined(t, gw), joined(t, gw)
	expectFrame(t, c1, GatewayUpFrame("v0.4.0"))
	expectFrame(t, c2, GatewayUpFrame("v0.4.0"))
	write(t, gw, ConnFrame(FrameKick, id1))
	expectClose(t, c1, CloseKicked, "kicked")
	expectFrame(t, gw, ConnFrame(FramePeerLeft, id1))
	write(t, gw, ConnFrame(FrameKick, id1)) // a second kick of a gone client is nothing
	write(t, gw, DataFrame(id2, []byte("still here")))
	expectFrame(t, c2, DataFrame(id2, []byte("still here")))
	c2.Close(websocket.StatusNormalClosure, "")
	expectFrame(t, gw, ConnFrame(FramePeerLeft, id2)) // and not a second PEER_LEFT for id1 first
	gw.Close(websocket.StatusNormalClosure, "")
	waitFor(t, func() bool {
		s.hub.mu.Lock()
		defer s.hub.mu.Unlock()
		return len(s.hub.rooms) == 0
	})
}

func TestShutdown(t *testing.T) {
	s, ts := newRelay(t, Config{})
	gw := dialGateway(t, ts, gwID, "v0.4.0")
	c := dialClient(t, ts, gwID)
	expectFrame(t, c, GatewayUpFrame("v0.4.0"))
	joined(t, gw)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- s.Shutdown(ctx) }()
	expectClose(t, c, websocket.StatusGoingAway, "")
	expectClose(t, gw, websocket.StatusGoingAway, "")
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if _, status := dial(t, wsURL(ts, "/ws/client", url.Values{"id": {gwID}, "tag": {ClientTag(testSecret, gwID)}}), nil); status != 101 {
		t.Fatalf("upgrade after shutdown: %d", status)
	}
}

func TestLimiter(t *testing.T) {
	l := newLimiter()
	now := time.Unix(0, 0)
	l.now = func() time.Time { return now }
	r := rate{burst: 3, every: time.Second}
	for range 3 {
		if !l.allow("a", r) {
			t.Fatal("within the burst")
		}
	}
	if l.allow("a", r) {
		t.Fatal("past the burst")
	}
	if !l.allow("b", r) {
		t.Fatal("keys are separate")
	}
	now = now.Add(time.Second)
	if !l.allow("a", r) || l.allow("a", r) {
		t.Fatal("one token a second")
	}
}

func TestRelayJSONAndLauncher(t *testing.T) {
	_, ts := newRelay(t, Config{MinVersion: "v0.4.2"})
	resp, err := http.Get(ts.URL + "/relay.json")
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != 200 || resp.Header.Get("Content-Type") != "application/json" || strings.TrimSpace(string(body)) != `{"minVersion":"v0.4.2","proto":1}` {
		t.Fatalf("relay.json: %d %q %s", resp.StatusCode, resp.Header.Get("Content-Type"), body)
	}
	for path, want := range map[string]int{"/": 200, "/g/gateway-0001": 200, "/favicon.ico": 404, "/ws/other": 404, "/app/x": 404} {
		resp, err := http.Get(ts.URL + path)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != want {
			t.Errorf("%s: %d, want %d", path, resp.StatusCode, want)
		}
		if want == 200 && resp.Header.Get("Content-Security-Policy") != launcherCSP {
			t.Errorf("%s: CSP %q", path, resp.Header.Get("Content-Security-Policy"))
		}
	}
	resp, err = http.Post(ts.URL+"/relay.json", "application/json", nil)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusMethodNotAllowed {
		t.Errorf("POST /relay.json: %d, want 405", resp.StatusCode)
	}
	if !strings.Contains(launcherCSP, "frame-ancestors 'none'; base-uri 'none'; form-action 'none'") || strings.Contains(launcherCSP, "unsafe-inline") {
		t.Fatal("the launcher's CSP allows no inline script or style")
	}
}

// The launcher's page loads its script and style from files; every file has its type, and nothing inline.
func TestLauncherFiles(t *testing.T) {
	_, ts := newRelay(t, Config{})
	page := launcherFile("index.html")
	inline := regexp.MustCompile(`<script(?:\s[^>]*)?>[^<]|<style|\sstyle=|\son[a-z]+=`)
	if inline.Match(page) {
		t.Fatal("the launcher's page has an inline script, style or handler")
	}
	for _, src := range []string{`<script type="module" src="/launcher.js">`, `href="/launcher.css"`, `href="/manifest.webmanifest"`} {
		if !strings.Contains(string(page), src) {
			t.Errorf("the page doesn't load %s", src)
		}
	}
	if js := launcherFile("launcher.js"); regexp.MustCompile(`crypto\.subtle|\.style\b|innerHTML|\beval\(`).Match(js) {
		t.Error("the launcher does crypto, sets an inline style, or writes HTML")
	}
	entries, err := launcherFiles.ReadDir("launcher")
	if err != nil || len(entries) != len(launcherAssets)+1 {
		t.Fatalf("launcher files: %v %v", entries, err)
	}
	for name, ctype := range map[string]string{"/launcher.js": "text/javascript; charset=utf-8", "/launcher.css": "text/css; charset=utf-8",
		"/manifest.webmanifest": "application/manifest+json", "/": "text/html; charset=utf-8", "/sidegate/servers": "text/html; charset=utf-8"} {
		resp, err := http.Get(ts.URL + name)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		h := resp.Header
		if resp.StatusCode != 200 || h.Get("Content-Type") != ctype || h.Get("X-Content-Type-Options") != "nosniff" || h.Get("Cache-Control") != "no-cache" ||
			h.Get("Referrer-Policy") != "no-referrer" {
			t.Errorf("%s: %d %v", name, resp.StatusCode, h)
		}
		want := strings.TrimPrefix(name, "/")
		if ctype == "text/html; charset=utf-8" {
			want = "index.html"
			if h.Get("Content-Security-Policy") != launcherCSP {
				t.Errorf("%s: CSP %q", name, h.Get("Content-Security-Policy"))
			}
		}
		if !bytes.Equal(body, launcherFile(want)) {
			t.Errorf("%s isn't launcher/%s", name, want)
		}
	}
	for _, name := range []string{"/index.html", "/launcher.mjs", "/app/launcher.js"} {
		resp, err := http.Get(ts.URL + name)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != 404 {
			t.Errorf("%s: %d, want 404", name, resp.StatusCode)
		}
	}
}

func TestFrameLimit(t *testing.T) {
	_, ts := newRelay(t, Config{})
	gw := dialGateway(t, ts, gwID, "v0.4.0")
	c := dialClient(t, ts, gwID)
	expectFrame(t, c, GatewayUpFrame("v0.4.0"))
	id := joined(t, gw)
	full := DataFrame(0, bytes.Repeat([]byte{7}, MaxFrame-HeaderSize))
	if len(full) != 65540 {
		t.Fatalf("MaxFrame is %d", len(full))
	}
	write(t, c, full)
	expectFrame(t, gw, DataFrame(id, full[HeaderSize:]))
	write(t, gw, DataFrame(id, full[HeaderSize:]))
	expectFrame(t, c, DataFrame(id, full[HeaderSize:]))

	write(t, c, append(full, 0))
	expectClose(t, c, websocket.StatusMessageTooBig, "")
	expectFrame(t, gw, ConnFrame(FramePeerLeft, id))
	write(t, gw, append(DataFrame(id, full[HeaderSize:]), 0))
	expectClose(t, gw, websocket.StatusMessageTooBig, "")
}

func TestClientCap(t *testing.T) {
	_, ts := newRelay(t, Config{}, unlimited)
	gw := dialGateway(t, ts, gwID, "v0.4.0")
	clients := make([]*websocket.Conn, maxClients)
	ids := make([]uint32, maxClients)
	for i := range clients {
		clients[i] = dialClient(t, ts, gwID)
		expectFrame(t, clients[i], GatewayUpFrame("v0.4.0"))
		ids[i] = joined(t, gw)
	}
	extra, status := dial(t, wsURL(ts, "/ws/client", url.Values{"id": {gwID}, "tag": {ClientTag(testSecret, gwID)}}), nil)
	if extra == nil {
		t.Fatalf("the 65th client is upgraded, then closed: %d", status)
	}
	expectClose(t, extra, websocket.StatusTryAgainLater, "too many clients")
	// The gateway heard nothing of it: the next frame is the first client's, untouched.
	write(t, clients[0], DataFrame(0, []byte("still")))
	expectFrame(t, gw, DataFrame(ids[0], []byte("still")))
	write(t, gw, DataFrame(ids[maxClients-1], []byte("here")))
	expectFrame(t, clients[maxClients-1], DataFrame(ids[maxClients-1], []byte("here")))
}

// A client flooding a slow gateway is closed on its own; the gateway and every other client stay.
func TestFloodingClientNeverEvictsGateway(t *testing.T) {
	s, ts := newRelay(t, Config{})
	gw := dialGateway(t, ts, gwID, "v0.4.0")
	flood, polite := dialClient(t, ts, gwID), dialClient(t, ts, gwID)
	expectFrame(t, flood, GatewayUpFrame("v0.4.0"))
	expectFrame(t, polite, GatewayUpFrame("v0.4.0"))
	floodID, politeID := joined(t, gw), joined(t, gw)

	// The gateway reads nothing until the flood is over, so the relay's queue for it only grows.
	payload := bytes.Repeat([]byte{1}, MaxFrame-HeaderSize)
	flooded := make(chan int, 1)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		n := 0
		for ; n < 6000; n++ {
			if flood.Write(ctx, websocket.MessageBinary, DataFrame(0, payload)) != nil {
				break
			}
		}
		flooded <- n
	}()
	for i := range 3 {
		write(t, polite, DataFrame(0, []byte{byte(i)}))
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	for {
		_, _, err := flood.Read(ctx)
		if err == nil {
			continue
		}
		if code := websocket.CloseStatus(err); code != websocket.StatusPolicyViolation && code != -1 {
			t.Fatalf("flooder closed with %v, want 1008 or abnormal", err)
		}
		break
	}
	n := <-flooded
	t.Logf("the flooder got %d frames out before its close", n)
	if n >= 6000 {
		t.Fatalf("the flooder wrote all %d frames and was never closed", n)
	}
	// The gateway drains: everything it was sent, then the flooder's PEER_LEFT, and it is still seated.
	politeSeen, left := 0, false
	for politeSeen < 3 || !left {
		f := read(t, gw)
		id, _ := ConnID(f)
		switch {
		case f[0] == FrameData && id == floodID:
		case f[0] == FrameData && id == politeID:
			if !bytes.Equal(f, DataFrame(politeID, []byte{byte(politeSeen)})) {
				t.Fatalf("polite frame %d: %x", politeSeen, f)
			}
			politeSeen++
		case bytes.Equal(f, ConnFrame(FramePeerLeft, floodID)):
			left = true
		default:
			t.Fatalf("gateway got %x", f[:min(len(f), 16)])
		}
	}
	if on, _ := s.hub.presence(gwID); !on {
		t.Fatal("the gateway lost its seat")
	}
	write(t, polite, DataFrame(0, []byte("after")))
	expectFrame(t, gw, DataFrame(politeID, []byte("after")))
	write(t, gw, DataFrame(politeID, []byte("reply")))
	expectFrame(t, polite, DataFrame(politeID, []byte("reply")))
}

// A client that stops reading is closed as too slow even while the relay's write to it is stuck, and
// the gateway hears PEER_LEFT at once, not after the write timeout.
func TestStuckClientLeavesPromptly(t *testing.T) {
	_, ts := newRelay(t, Config{})
	gw := dialGateway(t, ts, gwID, "v0.4.0")
	c := dialClient(t, ts, gwID)
	expectFrame(t, c, GatewayUpFrame("v0.4.0"))
	id := joined(t, gw)
	start := time.Now()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		payload := bytes.Repeat([]byte{2}, MaxFrame-HeaderSize)
		for range 6000 {
			if gw.Write(ctx, websocket.MessageBinary, DataFrame(id, payload)) != nil {
				return
			}
		}
	}()
	expectFrame(t, gw, ConnFrame(FramePeerLeft, id))
	cancel()
	if took := time.Since(start); took >= writeTimeout/3 {
		t.Fatalf("PEER_LEFT took %v", took)
	}
}

// inRoom runs f on the id's room under the relay's locks.
func inRoom(s *Server, id string, f func(*room)) {
	s.hub.mu.Lock()
	defer s.hub.mu.Unlock()
	r := s.hub.rooms[id]
	if r == nil {
		f(&room{clients: map[uint32]*peer{}})
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	f(r)
}

func seatedGateway(t *testing.T, s *Server) *peer {
	t.Helper()
	var g *peer
	waitFor(t, func() bool { inRoom(s, gwID, func(r *room) { g = r.gateway }); return g != nil })
	return g
}

func roomClient(s *Server, id uint32) (p *peer) {
	inRoom(s, gwID, func(r *room) { p = r.clients[id] })
	return p
}

func roomSize(s *Server) (n int) {
	inRoom(s, gwID, func(r *room) { n = len(r.clients) })
	return n
}

// stall leaves the gateway, which reads nothing, with its writer stuck behind full frames: a throwaway
// client floods it until the relay closes that client as too slow and it has left the room.
func stall(t *testing.T, s *Server, ts *httptest.Server) {
	t.Helper()
	before := roomSize(s)
	c := dialClient(t, ts, gwID)
	read(t, c) // GATEWAY_UP
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	stop, wrote := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(wrote)
		payload := bytes.Repeat([]byte{1}, MaxFrame-HeaderSize)
		for {
			select {
			case <-stop:
				return
			default:
			}
			if c.Write(ctx, websocket.MessageBinary, DataFrame(0, payload)) != nil {
				return
			}
		}
	}()
	_, _, err := c.Read(ctx)
	close(stop)
	<-wrote
	if code := websocket.CloseStatus(err); code != closeSlow {
		t.Fatalf("staller closed with %v, want 1008", err)
	}
	waitFor(t, func() bool { return roomSize(s) == before })
}

// Joins and leaves on a stalled gateway run into the room's budgets, never the gateway's queue: excess
// joins are refused 1013, the gateway keeps its seat, and once it reads again it serves a new client.
func TestChurnNeverEvictsStalledGateway(t *testing.T) {
	s, ts := newRelay(t, Config{}, unlimited)
	gw := dialGateway(t, ts, gwID, "v0.4.0")
	g := seatedGateway(t, s)
	stall(t, s, ts)
	refused := 0
	u := wsURL(ts, "/ws/client", url.Values{"id": {gwID}, "tag": {ClientTag(testSecret, gwID)}})
	for i := range 320 {
		c, status := dial(t, u, nil)
		if c == nil {
			t.Fatalf("join %d: %d", i, status)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		if _, _, err := c.Read(ctx); err != nil {
			if code := websocket.CloseStatus(err); code != closeFull {
				t.Fatalf("join %d closed with %v, want 1013", i, err)
			}
			refused++
		} else {
			for range 64 {
				if c.Write(ctx, websocket.MessageBinary, DataFrame(0, []byte("churn"))) != nil {
					break
				}
			}
		}
		cancel()
		c.CloseNow()
		if g.closed() {
			t.Fatalf("the gateway was closed after %d joins", i+1)
		}
	}
	if refused == 0 {
		t.Fatal("no join was refused while the gateway read nothing")
	}
	t.Logf("%d of 320 joins refused", refused)
	inRoom(s, gwID, func(r *room) {
		if r.gateway != g || g.queued.Load() > roomDataBudget || g.ctrlQueued.Load()+int32(len(r.clients)) > controlBudget {
			t.Fatalf("seat %v, data %d, control %d + %d joined", r.gateway == g, g.queued.Load(), g.ctrlQueued.Load(), len(r.clients))
		}
	})

	// The gateway reads again: it drains everything and serves a new client.
	fresh := make(chan []byte, 1)
	go func() {
		for {
			_, f, err := gw.Read(context.Background())
			if err != nil {
				return
			}
			if f[0] == FrameData && string(f[HeaderSize:]) == "fresh" {
				fresh <- f
			}
		}
	}()
	waitFor(t, func() bool { return g.queued.Load() == 0 && g.ctrlQueued.Load() == 0 })
	c := dialClient(t, ts, gwID)
	expectFrame(t, c, GatewayUpFrame("v0.4.0"))
	write(t, c, DataFrame(0, []byte("fresh")))
	select {
	case <-fresh:
	case <-time.After(5 * time.Second):
		t.Fatal("the drained gateway never got the new client's frame")
	}
	if g.closed() {
		t.Fatal("the gateway lost its seat")
	}
}

// A new gateway starts with clean counts: a client's frames stuck on the gateway it replaced must not
// count against it there.
func TestTakeoverReleasesStalledQueue(t *testing.T) {
	s, ts := newRelay(t, Config{}, unlimited)
	gw1 := dialGateway(t, ts, gwID, "v0.4.0")
	c := dialClient(t, ts, gwID)
	expectFrame(t, c, GatewayUpFrame("v0.4.0"))
	id := joined(t, gw1)
	p := roomClient(s, id)
	stall(t, s, ts)
	const backlog = clientToGatewayLimit - 2
	for i := range backlog {
		write(t, c, DataFrame(0, []byte{byte(i)}))
	}
	waitFor(t, func() bool { return p.queued.Load() == backlog })

	gw2 := dialGateway(t, ts, gwID, "v0.4.1")
	expectFrame(t, c, GatewayUpFrame("v0.4.1"))
	if got := joined(t, gw2); got != id {
		t.Fatalf("PEER_JOINED(%d), want %d", got, id)
	}
	if n := p.queued.Load(); n != 0 {
		t.Fatalf("%d frames still counted after the takeover", n)
	}
	for i := range clientToGatewayLimit {
		write(t, c, DataFrame(0, []byte{'n', byte(i)}))
	}
	for i := range clientToGatewayLimit {
		expectFrame(t, gw2, DataFrame(id, []byte{'n', byte(i)}))
	}
	write(t, gw2, DataFrame(id, []byte("reply")))
	expectFrame(t, c, DataFrame(id, []byte("reply")))
}

// A client closed for flooding leaves the room at once, though it never answers its close, and nothing
// it sent after the close reaches the gateway.
func TestFloodingClientLeavesWithoutHandshake(t *testing.T) {
	s, ts := newRelay(t, Config{})
	gw := dialGateway(t, ts, gwID, "v0.4.0")
	c := dialClient(t, ts, gwID)
	expectFrame(t, c, GatewayUpFrame("v0.4.0"))
	id := joined(t, gw)
	p := roomClient(s, id)
	// c floods full frames until the relay closes it, and never reads.
	wrote := make(chan int, 1)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		payload := bytes.Repeat([]byte{4}, MaxFrame-HeaderSize)
		n := 0
		for ; n < 6000 && !p.closed(); n++ {
			if c.Write(ctx, websocket.MessageBinary, DataFrame(0, payload)) != nil {
				break
			}
		}
		wrote <- n
	}()
	waitFor(t, p.closed)
	closedAt := time.Now()
	waitFor(t, func() bool { return roomClient(s, id) != p })
	if took := time.Since(closedAt); took > time.Second {
		t.Fatalf("the closed client left the room after %v", took)
	}
	n := <-wrote
	// The gateway reads again: the client's frames, then PEER_LEFT, then nothing of it.
	got := 0
	for {
		f := read(t, gw)
		if bytes.Equal(f, ConnFrame(FramePeerLeft, id)) {
			break
		}
		if fid, _ := ConnID(f); f[0] != FrameData || fid != id {
			t.Fatalf("gateway got %x", f[:min(len(f), 16)])
		}
		got++
	}
	if got >= n {
		t.Fatalf("the gateway got all %d frames the closed client wrote", n)
	}
	write(t, gw, DataFrame(id, []byte("gone")))
	c2 := dialClient(t, ts, gwID)
	expectFrame(t, c2, GatewayUpFrame("v0.4.0"))
	if f := read(t, gw); f[0] != FramePeerJoined {
		t.Fatalf("after PEER_LEFT the gateway got %x", f[:min(len(f), 16)])
	}
	expectClose(t, c, closeSlow, "too slow")
}
