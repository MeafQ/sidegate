package daemon

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"

	"sidegate/deploy"
	"sidegate/internal/domain"
	gateway "sidegate/internal/runtime"
	"sidegate/internal/unifi"
)

func newPageDaemon(t *testing.T) (*pageDaemon, *httptest.Server) {
	t.Helper()
	h := &pageDaemon{t: t, dist: t.TempDir(), base: DefaultBasePath}
	h.reset()
	server := httptest.NewServer(h)
	t.Cleanup(func() {
		server.CloseClientConnections()
		server.Close()
		h.mu.Lock()
		defer h.mu.Unlock()
		h.stop()
		h.app.Close()
	})
	return h, server
}

type answer struct {
	status int
	etag   string
	body   string
}

func mutate(t *testing.T, base, method, path, key string, headers map[string]string, body string) answer {
	t.Helper()
	req, err := http.NewRequest(method, base+DefaultBasePath+path, strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set(CSRFHeader, "token-1")
	req.Header.Set("Idempotency-Key", key)
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	text, _ := io.ReadAll(resp.Body)
	return answer{resp.StatusCode, resp.Header.Get("ETag"), string(text)}
}

func TestThePageIsBuiltForTheBasePath(t *testing.T) {
	config, err := os.ReadFile("../../web/vite.config.ts")
	if err != nil {
		t.Fatal(err)
	}
	if want := `process.env.BASE_PATH ?? "` + DefaultBasePath + `"`; !strings.Contains(string(config), want) {
		t.Errorf("web/vite.config.ts doesn't build for %s: it lacks %s", DefaultBasePath, want)
	}
}

func TestThePageServesWhatItsBuildHolds(t *testing.T) {
	h, _ := newPageDaemon(t)
	app, _ := h.current()
	app.proof = []byte("proof")
	handler := app.Handler(fstest.MapFS{
		"index.html":           {Data: []byte("page")},
		"index.html.gz":        {Data: []byte("packed page")},
		"manifest.webmanifest": {Data: []byte("manifest")},
		"apple-touch-icon.png": {Data: []byte("icon")},
		"assets/a-1.js":        {Data: []byte("script")},
		"assets/a-1.js.gz":     {Data: []byte("packed script")},
		"assets/a-1.svg":       {Data: []byte("flag")},
	})
	const html, js, forGood = "text/html; charset=utf-8", "text/javascript", "public, max-age=31536000, immutable"
	for _, tc := range []struct {
		path, accepts  string
		status         int
		body, kind     string
		encoding, vary string
		cache, policy  string
	}{
		{"", "", 200, "page", html, "", "Accept-Encoding", "no-cache", pagePolicy},
		{"", "gzip, deflate, br", 200, "packed page", html, "gzip", "Accept-Encoding", "no-cache", pagePolicy},
		{"connections/eu", "gzip", 200, "packed page", html, "gzip", "Accept-Encoding", "no-cache", pagePolicy},
		{"assetsy", "", 200, "page", html, "", "Accept-Encoding", "no-cache", pagePolicy},
		{"assets/a-1.js", "br;q=1.0, GZIP;q=0.5", 200, "packed script", js, "gzip", "Accept-Encoding", forGood, ""},
		{"assets/a-1.js", "gzip;q=0, br", 200, "script", js, "", "Accept-Encoding", forGood, ""},
		{"assets/a-1.js", "x-gzipped, deflate", 200, "script", js, "", "Accept-Encoding", forGood, ""},
		{"assets/a-1.svg", "gzip", 200, "flag", "image/svg+xml", "", "", forGood, ""},
		{"manifest.webmanifest", "gzip", 200, "manifest", "application/manifest+json", "", "", "no-cache", ""},
		{"apple-touch-icon.png", "gzip", 200, "icon", "image/png", "", "", "no-cache", ""},
		{"assets/a-0.js", "gzip", 404, "no such file\n", "text/plain; charset=utf-8", "", "", "no-store", ""},
		{"assets/", "gzip", 404, "no such file\n", "text/plain; charset=utf-8", "", "", "no-store", ""},
	} {
		req := httptest.NewRequest(http.MethodGet, DefaultBasePath+tc.path, nil)
		req.Header.Set(ProofHeader, "proof")
		req.Header.Set(AuthHeader, "200")
		req.Header.Set(RoleHeader, "owner")
		if tc.accepts != "" {
			req.Header.Set("Accept-Encoding", tc.accepts)
		}
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != tc.status || rec.Body.String() != tc.body {
			t.Errorf("%s for %q: %d %q, want %d %q", tc.path, tc.accepts, rec.Code, rec.Body, tc.status, tc.body)
		}
		for name, want := range map[string]string{"Content-Type": tc.kind, "Content-Encoding": tc.encoding, "Vary": tc.vary,
			"Cache-Control": tc.cache, "Content-Security-Policy": tc.policy, "X-Content-Type-Options": "nosniff"} {
			if got := rec.Header().Get(name); got != want {
				t.Errorf("%s for %q: %s %q, want %q", tc.path, tc.accepts, name, got, want)
			}
		}
	}
}

func TestHandlerRefusesARequestNginxDidNotVouchFor(t *testing.T) {
	h, _ := newPageDaemon(t)
	app, _ := h.current()
	for _, route := range []string{DefaultBasePath, DefaultBasePath + "api/state", DefaultBasePath + "api/session", DefaultBasePath + "api/events"} {
		rec := httptest.NewRecorder()
		app.Handler(fstest.MapFS{"index.html": {Data: []byte("page")}}).ServeHTTP(rec, httptest.NewRequest(http.MethodGet, route, nil))
		if rec.Code != http.StatusUnauthorized {
			t.Errorf("%s without the hook's header: %d", route, rec.Code)
		}
		if strings.Contains(rec.Body.String(), "kind") {
			t.Errorf("%s: a refusal in front of the API must carry no kind: %s", route, rec.Body)
		}
	}
}

// A daemon run from outside releases/, as a checkout build is, names its version and no release.
func TestTheSessionNamesTheVersionAndNoReleaseOutsideReleases(t *testing.T) {
	h, server := newPageDaemon(t)
	app, _ := h.current()
	app.SetBuild(Build{Version: "dev-7990743"}, nil)
	got := read(t, server.URL, "api/session")
	var session Session
	if err := json.Unmarshal([]byte(got.body), &session); err != nil || got.status != http.StatusOK {
		t.Fatalf("api/session: %+v", got)
	}
	if session.Version != "dev-7990743" || session.Release != nil {
		t.Errorf("version %q, release %v", session.Version, session.Release)
	}
}

func TestAnAnswerSurvivesARestartWithItsWrite(t *testing.T) {
	h, server := newPageDaemon(t)
	create := map[string]string{"If-None-Match": "*"}
	body := `{"name":"Borealis","origin":{"kind":"remote","url":"https://borealis.example/source","userAgent":"Happ/3.0.0","refreshEverySeconds":3600,"paused":false}}`
	first := mutate(t, server.URL, http.MethodPut, "api/sources/b", "restart", create, body)
	if first.status != http.StatusOK {
		t.Fatalf("create: %+v", first)
	}
	refused := mutate(t, server.URL, http.MethodPut, "api/sources/b", "refused", create, body)
	if refused.status != http.StatusPreconditionFailed {
		t.Fatalf("second create: %+v", refused)
	}

	h.mu.Lock()
	h.stop()
	dir := h.app.bootstrap.DataDir
	b := h.app.bootstrap
	h.app.Close()
	app, err := Open(context.Background(), b)
	if err != nil {
		h.mu.Unlock()
		t.Fatal(err)
	}
	if b.DataDir != dir {
		t.Fatal("reopened elsewhere")
	}
	app.control.key.syncer = h.syncer
	h.app = app
	h.handler = app.handler(os.DirFS(h.dist), func() string { return "token-1" }, nil)
	h.stop = h.start(app)
	h.mu.Unlock()

	if again := mutate(t, server.URL, http.MethodPut, "api/sources/b", "restart", create, body); again != first {
		t.Errorf("replay after a restart: %+v, first answered %+v", again, first)
	}
	if again := mutate(t, server.URL, http.MethodPut, "api/sources/b", "refused", create, body); again != refused {
		t.Errorf("a refusal's replay after a restart: %+v, first answered %+v", again, refused)
	}
	if again := mutate(t, server.URL, http.MethodPut, "api/sources/b", "restart", map[string]string{"If-Match": `"1"`}, body); again.status != http.StatusUnprocessableEntity {
		t.Errorf("the key under another request after a restart: %+v", again)
	}
	var count int
	if err := app.Queries.state.reader.QueryRow(`SELECT COUNT(*) FROM sources WHERE id='b'`).Scan(&count); err != nil || count != 1 {
		t.Errorf("sources stored: %d, %v", count, err)
	}
}

// A receipt committed before a write's query counted toward its fingerprint: method, path and
// preconditions, then the body.
func fingerprintWithoutQuery(r *http.Request, body []byte) []byte {
	sum := sha256.New()
	for _, part := range []string{r.Method, r.URL.Path, r.Header.Get("If-Match"), r.Header.Get("If-None-Match")} {
		fmt.Fprintf(sum, "%d:%s,", len(part), part)
	}
	sum.Write(body)
	return sum.Sum(nil)
}

func TestADeleteOfASourceOrGroupTakesIfMatch(t *testing.T) {
	r := newRig(t, t.TempDir())
	r.seed(lineage(t, "a", "other", "DE", "198.51.100.40"))
	for i, path := range []string{"api/groups/" + string(sourceGroup("other")), "api/sources/other"} {
		for name, tc := range map[string]struct {
			headers map[string]string
			status  int
		}{
			"stale":   {map[string]string{"If-Match": `"99"`}, http.StatusPreconditionFailed},
			"creates": {creates, http.StatusPreconditionRequired},
		} {
			if got := r.write(http.MethodDelete, path, fmt.Sprint(name, i), tc.headers, ""); got.status != tc.status {
				t.Errorf("%s of %s answered %d %s", name, path, got.status, got.body)
			}
		}
		revision := uint64(r.c.world.groups[sourceGroup("other")].Revision)
		if i == 1 {
			revision = uint64(r.c.state.sources["other"].Revision)
		}
		if got := r.write(http.MethodDelete, path, fmt.Sprint("now", i), map[string]string{"If-Match": fmt.Sprintf("%q", fmt.Sprint(revision))}, ""); got.status != http.StatusOK {
			t.Errorf("%s at its revision answered %d %s", path, got.status, got.body)
		}
	}
}

func TestAWriteWithNoQueryReplaysAReceiptFromBeforeTheQueryCounted(t *testing.T) {
	r := newRig(t, t.TempDir())
	r.seed(lineage(t, "a", "other", "DE", "198.51.100.40"))
	path := "api/groups/" + string(sourceGroup("other"))
	req := httptest.NewRequest(http.MethodDelete, DefaultBasePath+path, nil)
	first, err := r.c.acceptPage(context.Background(), r.c.now(), pageWrite{Key: "delete", Fingerprint: fingerprintWithoutQuery(req, nil), Decision: runs{DeleteGroup{ID: sourceGroup("other")}}})
	if err != nil || first.Answer == nil || first.Answer.Status != http.StatusOK {
		t.Fatalf("the first delete: %+v, %v", first, err)
	}
	r.close()
	again := newRigAt(t, r.dir, r.clock.Add(time.Second))
	replay := again.write(http.MethodDelete, path, "delete", nil, "")
	if replay.status != first.Answer.Status || replay.body != string(first.Answer.Body) || replay.revision != strconv.FormatUint(uint64(first.Revision), 10) {
		t.Errorf("the identical retry answered %d %s at %s, want the first answer %d %s at %d",
			replay.status, replay.body, replay.revision, first.Answer.Status, first.Answer.Body, first.Revision)
	}
}

// A handler that found the key's receipt sends no decision of its own. If the 48 h trim removes the
// receipt before the controller reads it, the key is left with no answer, so a resend decides afresh.
func TestAReceiptTrimmedAfterTheHandlerFoundItLeavesTheKeyUnanswered(t *testing.T) {
	r := newRig(t, t.TempDir())
	r.seed(lineage(t, "a", "other", "DE", "198.51.100.40"))
	ctx := context.Background()
	write := pageWrite{Key: "delete", Fingerprint: []byte("delete"), Decision: runs{DeleteGroup{ID: sourceGroup("other")}}}
	if first, err := r.c.acceptPage(ctx, r.c.now(), write); err != nil || first.Answer == nil || first.Answer.Status != http.StatusOK {
		t.Fatalf("the first delete: %+v, %v", first, err)
	}
	if _, _, found, err := r.app.Queries.state.receipt(ctx, write.Key); !found || err != nil {
		t.Fatalf("the handler found no receipt: %v", err)
	}
	if _, err := r.c.store.writer.ExecContext(ctx, `UPDATE request_receipts SET at=at-?`, (49 * time.Hour).Milliseconds()); err != nil {
		t.Fatal(err)
	}
	if err := r.c.store.trimEvents(ctx, r.clock); err != nil {
		t.Fatal(err)
	}

	replayed, err := r.c.acceptPage(ctx, r.c.now(), pageWrite{Key: write.Key, Fingerprint: write.Fingerprint, Decision: replays{}})
	if err == nil && replayed.Answer != nil && replayed.Answer.Status == http.StatusOK {
		t.Errorf("a receipt the trim removed was replayed: %+v", replayed)
	}
	if stored, _, found, _ := r.c.store.receipt(ctx, write.Key); found {
		t.Errorf("the key now answers %d %s for good, which nothing decided", stored.Answer.Status, stored.Answer.Body)
	}
}

func TestRequestsUnderOneKeyCommitOnce(t *testing.T) {
	h, server := newPageDaemon(t)
	var wg sync.WaitGroup
	answers := make([]answer, 16)
	body := `{"ingress":{"kind":"vpnClient"},"name":"Asia","exit":{"kind":"group","group":"all-aurora"}}`
	for i := range answers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			answers[i] = mutate(t, server.URL, http.MethodPut, "api/slots/asia", "same", map[string]string{"If-None-Match": "*"}, body)
		}()
	}
	wg.Wait()
	for _, a := range answers {
		if a.status != http.StatusOK {
			t.Errorf("a request under the shared key answered %+v", a)
		}
	}
	app, _ := h.current()
	for _, s := range app.Snapshot().Slots {
		if s.ID == "asia" && s.Version != 1 {
			t.Errorf("version %d: more than one commit", s.Version)
		}
	}
}

func TestAProbeUnderOneKeyAnswersOnce(t *testing.T) {
	_, server := newPageDaemon(t)
	// A server has no probe route until the plan it's in has been applied.
	for i := 0; mutate(t, server.URL, http.MethodPost, "api/servers/l-ams/probe", "ready-"+strconv.Itoa(i), nil, "").status != http.StatusOK; i++ {
		if i == 100 {
			t.Fatal("the server never got a probe route")
		}
		time.Sleep(20 * time.Millisecond)
	}
	var wg sync.WaitGroup
	answers := make([]answer, 8)
	for i := range answers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			answers[i] = mutate(t, server.URL, http.MethodPost, "api/servers/l-ams/probe", "probe-once", nil, "")
		}()
	}
	wg.Wait()
	for _, a := range answers {
		if a != answers[0] || a.status != http.StatusOK {
			t.Errorf("answers under one key differ: %+v, %+v", a, answers[0])
		}
	}
}

// A Test's answer comes once the published records hold it, so the servers read right after it show
// an offline server online on the first press.
func TestATestShowsInTheServersReadRightAfterIt(t *testing.T) {
	h, server := newPageDaemon(t)
	h.failingTests.Store(domain.LineageID("l-ams"), true)
	health := func() HealthDTO {
		t.Helper()
		var page struct {
			Items []struct {
				ID     domain.LineageID `json:"id"`
				Health HealthDTO        `json:"health"`
			} `json:"items"`
		}
		if err := json.Unmarshal([]byte(read(t, server.URL, "api/servers?q=l-ams").body), &page); err != nil {
			t.Fatal(err)
		}
		for _, item := range page.Items {
			if item.ID == "l-ams" {
				return item.Health
			}
		}
		t.Fatal("l-ams is not listed")
		return HealthDTO{}
	}
	// The records take a Test once the core that ran it has reported, which the first plan's report does.
	for i := 0; mutate(t, server.URL, http.MethodPost, "api/servers/l-ams/probe", "fail-"+strconv.Itoa(i), nil, "").status != http.StatusOK || health().Verdict != "failed"; i++ {
		if i == 100 {
			t.Fatal("a failed Test never reached l-ams's record")
		}
		time.Sleep(20 * time.Millisecond)
	}
	h.failingTests.Store(domain.LineageID("l-ams"), false)
	if a := mutate(t, server.URL, http.MethodPost, "api/servers/l-ams/probe", "pass", nil, ""); a.status != http.StatusOK || !strings.Contains(a.body, `"verdict":"succeeded"`) {
		t.Fatalf("the Test answered %+v", a)
	}
	if got := health(); got.Verdict != "succeeded" || !got.Current || got.LastOnlineAt == nil {
		t.Fatalf("right after a passed Test l-ams reads %+v", got)
	}
}

// lockedLog is a log the controller's goroutine writes while a test reads it.
type lockedLog struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (l *lockedLog) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.buf.Write(p)
}

func (l *lockedLog) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.buf.String()
}

func TestNoSecretReachesAnAnswerOrALog(t *testing.T) {
	var logs lockedLog
	log.SetOutput(&logs)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })
	h, server := newPageDaemon(t)
	const token, device = "tok3n-in-the-url", "device-s3cret"
	secretURL := "https://user:pa55@provider.example/source/" + token
	create := map[string]string{"If-None-Match": "*"}
	input := func(url string) string {
		encoded, _ := json.Marshal(map[string]any{"name": "P", "origin": map[string]any{"kind": "remote", "url": url, "userAgent": "", "hwid": device, "refreshEverySeconds": 3600, "paused": false}})
		return string(encoded)
	}
	var seen []string
	seen = append(seen, mutate(t, server.URL, http.MethodPut, "api/sources/p", "k1", create, input(secretURL)).body)
	seen = append(seen, mutate(t, server.URL, http.MethodPut, "api/sources/p", "k2", create, input(secretURL)).body)
	seen = append(seen, mutate(t, server.URL, http.MethodPut, "api/sources/q", "k3", create, input("ftp://"+token)).body)
	seen = append(seen, mutate(t, server.URL, http.MethodPut, "api/sources/q", "k4", create, input("::"+token)).body)
	for _, route := range []string{"api/state", "api/servers", "api/session"} {
		resp, err := http.Get(server.URL + DefaultBasePath + route)
		if err != nil {
			t.Fatal(err)
		}
		text, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		seen = append(seen, string(text))
	}
	app, _ := h.current()
	rows, err := app.Queries.state.reader.Query(`SELECT COALESCE(body,'') FROM request_receipts`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	for rows.Next() {
		var body string
		if err := rows.Scan(&body); err != nil {
			t.Fatal(err)
		}
		seen = append(seen, body)
	}
	if len(seen) < 8 {
		t.Fatalf("only %d answers read", len(seen))
	}
	keys, _ := json.Marshal(app.Snapshot().Slots)
	seen = append(seen, string(keys), logs.String())
	for _, text := range seen {
		for _, secret := range []string{token, device, "pa55"} {
			if strings.Contains(text, secret) {
				t.Errorf("%q appears in %s", secret, text)
			}
		}
		if strings.Contains(text, "x_wireguard") || strings.Contains(text, "PrivateKey") {
			t.Errorf("a private key field appears in %s", text)
		}
	}
}

// slowClient never reads, and must not hold up a commit.
func TestAClientThatFallsBehindIsClosedNotWaitedFor(t *testing.T) {
	var feed eventFeed
	client := feed.join()
	done := make(chan struct{})
	go func() {
		for range feedQueue + 4 {
			feed.emit(ChangeEvent{Kind: "slot"})
		}
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("emit blocked on a slow client")
	}
	count := 0
	for range client {
		count++
	}
	if count != feedQueue {
		t.Errorf("read %d queued events before the close, want %d", count, feedQueue)
	}
	if feed.size() != 0 {
		t.Error("the closed client is still joined")
	}
}

// recordingSyncer plays UniFi for the wiring tests. It gives each slot a client on the
// first pass, keeps what a pass was asked, and can be told to fail.
type recordingSyncer struct {
	mu       sync.Mutex
	passes   [][]unifi.Want
	gone     [][]domain.SlotID // Beside each of passes, the slots whose clients it was to delete.
	fail     error
	routes   map[domain.SlotID][]unifi.Route
	foreign  []unifi.ForeignClient
	problem  *unifi.Problem
	retained []unifi.Retained
}

func (s *recordingSyncer) Reconcile(_ context.Context, wants []unifi.Want, gone []domain.SlotID) (unifi.Report, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.passes, s.gone = append(s.passes, wants), append(s.gone, gone)
	if s.fail != nil {
		return unifi.Report{}, s.fail
	}
	report := unifi.Report{Inventory: unifi.Inventory{Foreign: s.foreign}, Retained: s.retained}
	for _, w := range wants {
		id := domain.NetworkID("net-" + string(w.Slot))
		report.Slots = append(report.Slots, unifi.SlotResult{Slot: w.Slot, NetworkID: id, Problem: s.problem})
		report.Inventory.Owned = append(report.Inventory.Owned, unifi.Owned{NetworkID: id, Slot: w.Slot, Name: w.Name, Routes: s.routes[w.Slot]})
	}
	for slot, routes := range s.routes {
		if !slices.ContainsFunc(wants, func(w unifi.Want) bool { return w.Slot == slot }) {
			report.Inventory.Owned = append(report.Inventory.Owned, unifi.Owned{NetworkID: domain.NetworkID("net-" + string(slot)), Slot: slot, Name: "Kept " + string(slot), Routes: routes})
		}
	}
	return report, nil
}

func (s *recordingSyncer) RemoveOwned(context.Context) (unifi.Report, error) {
	return unifi.Report{}, errors.ErrUnsupported
}

func (s *recordingSyncer) Inspect(context.Context) (unifi.Inventory, error) {
	return unifi.Inventory{}, errors.ErrUnsupported
}

// clientRig is a controller wired to a real runClients, stepped by hand.
func clientRig(t *testing.T) (*rig, *recordingSyncer, func()) {
	t.Helper()
	r := newRig(t, t.TempDir())
	r.seed(lineage(t, "a", "s", "DE", "a.example"))
	s := &recordingSyncer{routes: map[domain.SlotID][]unifi.Route{}}
	r.app.control.key.syncer = s
	out := make(chan clientReport, 1)
	r.c.clientReports = out
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go runClients(ctx, r.c.clientGoals, r.c.clientRefresh, out, time.After)
	r.c.sendWants()
	<-out // Its first pass, before anything was wanted.
	pass := func() {
		t.Helper()
		r.settle()
		select {
		case report := <-out:
			if err := r.c.applyClients(ctx, report); err != nil {
				t.Fatal(err)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("no pass over UniFi")
		}
	}
	return r, s, pass
}

func poolIntent(t *testing.T, name string) domain.SlotIntent {
	t.Helper()
	return exitIntent(t, name, domain.GroupExit(sourceGroup("s")))
}

func TestASlotsVPNClientFollowsTheSlot(t *testing.T) {
	r, s, pass := clientRig(t)
	r.putSlot("eu", poolIntent(t, "EU"))
	plan := r.nextPlan()
	for _, target := range plan.Slots() {
		if _, down := target.Selection.Down(); !down {
			t.Error("a slot with no durable client must keep its gate closed")
		}
	}
	pass()
	first := s.lastPass(t)
	if len(first) != 1 || first[0].Name != "EU" || first[0].Bound != "" {
		t.Fatalf("first want: %+v", first)
	}
	want := first[0]
	if want.Address.String() != "10.70.1.2/30" || want.DNS.String() != "1.1.1.1" || want.Endpoint.String() != "127.0.0.1:51831" {
		t.Errorf("the client is %s, dns %s, endpoint %s", want.Address, want.DNS, want.Endpoint)
	}
	row := r.c.state.slots["eu"]
	if want.PeerPublicKey != row.Slot.Allocation.Keys.HostPublic || want.PublicKey != row.Slot.Allocation.Keys.ClientPublic ||
		want.PrivateKey.Reveal() != r.c.state.secrets[row.Slot.Allocation.Keys.ClientPrivate].Reveal() {
		t.Error("the client's keys are not the slot's")
	}
	if row.Slot.Allocation.NetworkID != "net-eu" {
		t.Fatalf("the _id wasn't committed: %q", row.Slot.Allocation.NetworkID)
	}
	st, _, err := r.c.store.recover(context.Background(), r.clock, defaultTimings())
	if err != nil || st.slots["eu"].Slot.Allocation.NetworkID != "net-eu" {
		t.Errorf("the _id isn't durable: %q, %v", st.slots["eu"].Slot.Allocation.NetworkID, err)
	}
	if id := r.app.Snapshot().Slots[0].Runtime.NetworkID; id == nil || *id != "net-eu" {
		t.Errorf("the page doesn't show the client: %v", id)
	}

	version := r.c.state.slots["eu"].Slot.Version
	if _, err := r.c.accept(context.Background(), r.c.now(), EditSlot{ID: "eu", Expected: version, Edit: RenameSlot("Europe")}); err != nil {
		t.Fatal(err)
	}
	pass()
	if renamed := s.lastPass(t); len(renamed) != 1 || renamed[0].Name != "Europe" || renamed[0].Bound != "net-eu" {
		t.Errorf("a rename: %+v", renamed)
	}

	if _, err := r.c.accept(context.Background(), r.c.now(), DeleteSlot{ID: "eu"}); err != nil {
		t.Fatal(err)
	}
	pass()
	if gone := s.lastPass(t); len(gone) != 0 {
		t.Errorf("a deleted slot still wants a client: %+v", gone)
	}
}

func TestADeleteThatRoutesPointAtIsRefused(t *testing.T) {
	r, s, pass := clientRig(t)
	r.putSlot("eu", poolIntent(t, "EU"))
	s.mu.Lock()
	s.routes["eu"] = []unifi.Route{{ID: "r", Name: "To EU", Kind: unifi.TrafficRoute, Enabled: true}}
	s.mu.Unlock()
	pass()
	_, err := r.c.accept(context.Background(), r.c.now(), DeleteSlot{ID: "eu"})
	var refusal *CommandError
	if !asCommand(err, &refusal) || refusal.Kind != KindReferenced || refusal.Reason != RefusedRouted {
		t.Errorf("delete: %v", err)
	}
}

// refusedRouted says a delete of eu answers 409 routed, and leaves the slot live.
func refusedRouted(t *testing.T, r *rig) {
	t.Helper()
	_, err := r.c.accept(context.Background(), r.c.now(), DeleteSlot{ID: "eu"})
	var refusal *CommandError
	if !asCommand(err, &refusal) || refusal.Kind != KindReferenced || refusal.Reason != RefusedRouted {
		t.Fatalf("delete: %v", err)
	}
	if r.c.state.slots["eu"].Deleting {
		t.Fatal("a refused delete took the slot down")
	}
}

func deletes(t *testing.T, r *rig) {
	t.Helper()
	if _, err := r.c.accept(context.Background(), r.c.now(), DeleteSlot{ID: "eu"}); err != nil {
		t.Fatalf("delete: %v", err)
	}
	if !r.c.state.slots["eu"].Deleting {
		t.Fatal("a delete that landed left the slot live")
	}
}

// passFound applies a pass from syncer that found inv, as the controller does with the current key's.
func passFound(t *testing.T, r *rig, syncer unifi.Syncer, inv unifi.Inventory) {
	t.Helper()
	if err := r.c.applyClients(context.Background(), clientReport{From: syncer, Report: unifi.Report{Inventory: inv}}); err != nil {
		t.Fatal(err)
	}
}

func toEU() []unifi.Route {
	return []unifi.Route{{ID: "r", Name: "To EU", Kind: unifi.TrafficRoute, Enabled: true}}
}

func TestARestartKeepsUniFisLastReadOfABoundSlotsRoutes(t *testing.T) {
	r, s, pass := clientRig(t)
	r.putSlot("eu", poolIntent(t, "EU"))
	s.mu.Lock()
	s.routes["eu"] = toEU()
	s.mu.Unlock()
	pass()
	r.close()
	again := newRig(t, r.dir)
	again.c.key.syncer = s
	refusedRouted(t, again)
	next := &recordingSyncer{routes: map[domain.SlotID][]unifi.Route{}}
	if _, err := again.c.accept(context.Background(), again.c.now(), PutUniFiKey{Key: domain.NewSecret("k2"), Syncer: next}); err != nil {
		t.Fatal(err)
	}
	refusedRouted(t, again)
	passFound(t, again, next, unifi.Inventory{Owned: []unifi.Owned{{NetworkID: "net-eu", Slot: "eu", Name: "EU"}}})
	deletes(t, again)
}

func TestAnUpgradedBoundSlotCountsAsRoutedUntilItsClientIsRead(t *testing.T) {
	r, s, pass := clientRig(t)
	r.putSlot("eu", poolIntent(t, "EU"))
	pass()
	ctx := context.Background()
	var stored []byte
	if err := r.c.store.writer.QueryRowContext(ctx, `SELECT allocation FROM slots WHERE id = 'eu'`).Scan(&stored); err != nil {
		t.Fatal(err)
	}
	fields := map[string]any{}
	if err := json.Unmarshal(stored, &fields); err != nil {
		t.Fatal(err)
	}
	delete(fields, "unrouted")
	delete(fields, "kind")
	joinSkipped(t, r.c.store.writer)
	mustExec(t, r.c.store.writer, "PRAGMA user_version=22")
	older, err := json.Marshal(fields)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := r.c.store.writer.ExecContext(ctx, `UPDATE slots SET allocation = ? WHERE id = 'eu'`, older); err != nil {
		t.Fatal(err)
	}
	r.close()
	again := newRig(t, r.dir)
	again.c.key.syncer = s
	refusedRouted(t, again)
	passFound(t, again, s, unifi.Inventory{Owned: []unifi.Owned{{NetworkID: "net-eu", Slot: "eu", Name: "EU"}}})
	deletes(t, again)
}

func TestABoundSlotWhoseClientUniFiNoLongerHoldsDeletes(t *testing.T) {
	r, s, pass := clientRig(t)
	r.putSlot("eu", poolIntent(t, "EU"))
	s.mu.Lock()
	s.routes["eu"] = toEU()
	s.mu.Unlock()
	pass()
	refusedRouted(t, r)
	passFound(t, r, s, unifi.Inventory{Foreign: []unifi.ForeignClient{{ID: "f1", Name: "Office", Enabled: true}}})
	deletes(t, r)
}

func TestAManualStartDeletesABindingFromAnEarlierRun(t *testing.T) {
	r, s, pass := clientRig(t)
	r.putSlot("eu", poolIntent(t, "EU"))
	s.mu.Lock()
	s.routes["eu"] = toEU()
	s.mu.Unlock()
	pass()
	r.close()
	again := newRig(t, r.dir)
	again.c.key.syncer = nil
	deletes(t, again)
}

// networkAppRig is a controller whose passes run the real client against fakeNetworkApp, one by
// hand each time pass is called, with the wants the controller last sent.
func networkAppRig(t *testing.T) (*rig, *fakeNetworkApp, func()) {
	t.Helper()
	app := &fakeNetworkApp{}
	server := httptest.NewTLSServer(app)
	t.Cleanup(server.Close)
	client, err := unifi.New(unifi.Config{BaseURL: server.URL, Site: "default", APIKey: domain.NewSecret("key"), Transport: &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}}})
	if err != nil {
		t.Fatal(err)
	}
	r := newRig(t, t.TempDir())
	r.seed(lineage(t, "a", "s", "DE", "a.example"))
	r.app.control.key.syncer = client
	var goal clientGoal
	pass := func() {
		t.Helper()
		r.settle()
		select {
		case goal = <-r.c.clientGoals:
		default:
		}
		report, err := client.Reconcile(context.Background(), goal.wants, goal.gone)
		if err != nil {
			t.Fatal(err)
		}
		if err := r.c.applyClients(context.Background(), clientReport{From: client, Report: report}); err != nil {
			t.Fatal(err)
		}
	}
	return r, app, pass
}

// The owner takes the slot's client over in UniFi, clearing its marker and giving it another peer key.
// A pass then lists it as the owner's, and its routes still say whether the slot can go.
func TestAClientTheOwnerTookOverDeletesOnceItsRoutesAreGone(t *testing.T) {
	r, app, pass := networkAppRig(t)
	r.putSlot("eu", poolIntent(t, "EU"))
	pass()
	id := r.c.state.slots["eu"].Slot.Allocation.NetworkID
	if id == "" {
		t.Fatal("the pass bound no client")
	}
	app.mu.Lock()
	app.traffic = []map[string]any{{"_id": "r1", "description": "To EU", "enabled": true, "network_id": string(id), "kill_switch_enabled": false}}
	app.mu.Unlock()
	pass()
	refusedRouted(t, r)
	app.mu.Lock()
	app.clients[0]["wireguard_client_configuration_filename"] = ""
	app.clients[0]["wireguard_client_peer_public_key"] = "the owner's"
	app.mu.Unlock()
	pass()
	if routes := r.slotViewOf("eu").Unifi.Routes; len(routes) != 1 || routes[0].Name != "To EU" || routes[0].KillSwitch == nil || *routes[0].KillSwitch {
		t.Fatalf("taken-over client's routes: %+v", routes)
	}
	if got := r.slotViewOf("eu").Unifi.Client; got != "deleted" {
		t.Fatalf("a client the owner took over reads %q", got)
	}
	refusedRouted(t, r)
	app.mu.Lock()
	app.traffic = nil
	app.mu.Unlock()
	pass()
	deletes(t, r)
}

func asCommand(err error, into **CommandError) bool {
	e, ok := err.(*CommandError)
	if ok {
		*into = e
	}
	return ok
}

func slotTrouble(t *testing.T, view View, id domain.SlotID) *ClientTrouble {
	t.Helper()
	for _, s := range view.Slots {
		if s.ID == id {
			return s.Unifi.Trouble
		}
	}
	t.Fatalf("no slot %s", id)
	return nil
}

func TestUniFiProblemsReachThePageAsTheirSlotsTroubles(t *testing.T) {
	r, s, pass := clientRig(t)
	s.mu.Lock()
	s.problem = &unifi.Problem{Kind: unifi.NameCollision, Detail: `another network is already named "EU"`, Err: &unifi.Error{Kind: unifi.Rejected, Op: "secret-op", Reason: "internal detail"}}
	s.foreign = []unifi.ForeignClient{{ID: "f1", Name: "One"}, {ID: "f2", Name: "Two"}}
	s.mu.Unlock()
	r.putSlot("eu", poolIntent(t, "EU"))
	pass()
	view := r.app.Snapshot()
	if len(view.VPNClients.Foreign) != 2 {
		t.Errorf("foreign clients: %+v", view.VPNClients)
	}
	if got := slotTrouble(t, view, "eu"); got == nil || *got != clientNameTaken {
		t.Errorf("a taken name: trouble %v", got)
	}
	body, err := json.Marshal(view)
	if err != nil {
		t.Fatal(err)
	}
	if text := string(body); strings.Contains(text, "already named") || strings.Contains(text, "secret-op") || strings.Contains(text, "internal detail") {
		t.Errorf("the view carries a problem's words: %s", text)
	}
	s.mu.Lock()
	s.problem = nil
	s.fail = &unifi.Error{Kind: unifi.Unauthorized, Op: "list networks"}
	s.mu.Unlock()
	version := r.c.state.slots["eu"].Slot.Version
	if _, err := r.c.accept(context.Background(), r.c.now(), EditSlot{ID: "eu", Expected: version, Edit: RenameSlot("Other")}); err != nil {
		t.Fatal(err)
	}
	pass()
	if got := r.app.Snapshot(); got.UniFiTrouble == nil || *got.UniFiTrouble != unifiKeyRefused || slotTrouble(t, got, "eu") != nil {
		t.Errorf("after a refused key: trouble %v, the slot's %v", got.UniFiTrouble, slotTrouble(t, got, "eu"))
	}
	if r.c.state.slots["eu"].Slot.Allocation.NetworkID != "net-eu" {
		t.Error("an unavailable app must change nothing known")
	}
	s.mu.Lock()
	s.fail = nil
	s.mu.Unlock()
	if _, err := r.c.accept(context.Background(), r.c.now(), EditSlot{ID: "eu", Expected: r.c.state.slots["eu"].Slot.Version, Edit: RenameSlot("Third")}); err != nil {
		t.Fatal(err)
	}
	pass()
	if got := r.app.Snapshot().UniFiTrouble; got != nil {
		t.Errorf("after a pass that worked: trouble %v", *got)
	}
}

func TestEachClientProblemIsItsSlotsTroubleUntilAPassWorks(t *testing.T) {
	r, s, pass := clientRig(t)
	r.putSlot("eu", poolIntent(t, "EU"))
	for _, c := range []struct {
		kind unifi.ProblemKind
		want *ClientTrouble
	}{
		{unifi.NameCollision, new(clientNameTaken)},
		{unifi.LimitReached, new(clientLimitReached)},
		{unifi.RefusedByApp, new(clientRefused)},
		{unifi.ExternallyDeleted, nil},
		{0, nil},
	} {
		s.mu.Lock()
		s.problem = nil
		if c.kind != 0 {
			s.problem = &unifi.Problem{Kind: c.kind, Detail: "detail"}
		}
		s.mu.Unlock()
		version := r.c.state.slots["eu"].Slot.Version
		if _, err := r.c.accept(context.Background(), r.c.now(), EditSlot{ID: "eu", Expected: version, Edit: RenameSlot("EU " + strconv.Itoa(int(c.kind)))}); err != nil {
			t.Fatal(err)
		}
		pass()
		if got := slotTrouble(t, r.app.Snapshot(), "eu"); (got == nil) != (c.want == nil) || got != nil && *got != *c.want {
			t.Errorf("problem %d: trouble %v, want %v", c.kind, got, c.want)
		}
	}
}

func TestAClientKeptForItsRoutesSaysSoOnItsRow(t *testing.T) {
	r, s, pass := clientRig(t)
	r.putSlot("eu", poolIntent(t, "EU"))
	s.mu.Lock()
	s.routes["gone"] = []unifi.Route{{ID: "r", Name: "To Gone", Kind: unifi.TrafficRoute, Enabled: true}}
	s.retained = []unifi.Retained{{NetworkID: "net-gone", Slot: "gone", Name: "Kept gone", Problem: &unifi.Problem{Kind: unifi.RoutedElsewhere, Detail: "1 Policy Table routes still target it"}}}
	s.mu.Unlock()
	version := r.c.state.slots["eu"].Slot.Version
	if _, err := r.c.accept(context.Background(), r.c.now(), EditSlot{ID: "eu", Expected: version, Edit: RenameSlot("EU again")}); err != nil {
		t.Fatal(err)
	}
	pass()
	view := r.app.Snapshot()
	i := slices.IndexFunc(view.VPNClients.Foreign, func(f ForeignClientDTO) bool { return f.ID == "net-gone" })
	if i < 0 || view.VPNClients.Foreign[i].Trouble == nil || *view.VPNClients.Foreign[i].Trouble != clientRouted {
		t.Fatalf("the kept client's row: %+v", view.VPNClients.Foreign)
	}
	if got := slotTrouble(t, view, "eu"); got != nil {
		t.Errorf("a trouble of a kept client reached a live slot: %v", *got)
	}
}

func TestNoAPIKeyLeavesUniFiAloneAndSaysSo(t *testing.T) {
	r := newRig(t, t.TempDir())
	r.seed(lineage(t, "a", "s", "DE", "a.example"))
	r.putSlot("eu", poolIntent(t, "EU"))
	r.c.key.syncer = nil
	r.settle()
	if got := r.app.Snapshot(); got.UniFiTrouble == nil || *got.UniFiTrouble != unifiNoKey || slotTrouble(t, got, "eu") != nil {
		t.Errorf("trouble %v, the slot's %v", got.UniFiTrouble, slotTrouble(t, got, "eu"))
	}
}

func TestCapacityCountsTheOwnersClients(t *testing.T) {
	r, s, pass := clientRig(t)
	s.mu.Lock()
	for i := range unifi.Limit - 1 {
		s.foreign = append(s.foreign, unifi.ForeignClient{ID: domain.NetworkID(strconv.Itoa(i))})
	}
	s.mu.Unlock()
	r.putSlot("eu", poolIntent(t, "EU"))
	pass()
	_, err := r.c.accept(context.Background(), r.c.now(), PutSlot{ID: "two", Intent: poolIntent(t, "Two")})
	var refusal *CommandError
	if !asCommand(err, &refusal) || refusal.Kind != KindCapacity || refusal.Reason != RefusedClientsFull {
		t.Errorf("a ninth client: %v", err)
	}
}

// ourClient is a VPN Client of ours as UniFi returns it.
func ourClient(id, slot, name string) map[string]any {
	return map[string]any{"_id": id, "name": name, "purpose": "vpn-client", "vpn_type": "wireguard-client", "enabled": true, "wireguard_client_mode": "manual",
		"wireguard_client_peer_ip": "127.0.0.1", "wireguard_client_configuration_filename": "sidegate-" + slot + ".conf"}
}

func routeTo(id string) map[string]any {
	return map[string]any{"_id": "r-" + id, "description": "To " + id, "enabled": true, "network_id": id, "kill_switch_enabled": false}
}

// A client of ours no slot has takes one of UniFi's positions as the owner's do, and the slot the next pass
// has adopt it takes no other.
func TestCapacityCountsAKeptClientOnce(t *testing.T) {
	r, app, pass := networkAppRig(t)
	app.clients = []map[string]any{ourClient("kept", "earlier", "Kept")}
	for i := range unifi.Limit - 1 {
		app.clients = append(app.clients, map[string]any{"_id": fmt.Sprint("theirs-", i), "name": fmt.Sprint("Theirs ", i), "purpose": "vpn-client", "vpn_type": "openvpn-client"})
	}
	pass()
	if view := r.app.Snapshot().VPNClients; len(view.Foreign) != unifi.Limit || !view.Foreign[0].Retained {
		t.Fatalf("UniFi holds %+v", view.Foreign)
	}
	create := func(id domain.SlotID, name string) error {
		_, err := r.c.accept(t.Context(), r.c.now(), PutSlot{ID: id, Intent: poolIntent(t, name)})
		return err
	}
	var refusal *CommandError
	if err := create("ninth", "Ninth"); !asCommand(err, &refusal) || refusal.Reason != RefusedClientsFull {
		t.Errorf("a ninth client: %v", err)
	}
	if err := create("eu", "kept"); err != nil {
		t.Fatalf("a slot that adopts one of the eight: %v", err)
	}
	for _, when := range []string{"before", "after"} {
		if err := create("ninth", "Ninth"); !asCommand(err, &refusal) || refusal.Reason != RefusedClientsFull {
			t.Errorf("a ninth client %s the pass that adopts: %v", when, err)
		}
		pass()
	}
	if got := r.c.state.slots["eu"].Slot.Allocation.NetworkID; got != "kept" || len(app.clients) != unifi.Limit {
		t.Errorf("the slot has client %q of %d", got, len(app.clients))
	}
}

// Two clients can carry one slot's marker. The one it doesn't use is a row of its own while a route holds it,
// with its own trouble, and the slot reads its own client.
func TestASecondClientKeptForItsRoutesIsNotItsSlots(t *testing.T) {
	r, app, pass := networkAppRig(t)
	r.putSlot("eu", poolIntent(t, "EU"))
	pass()
	id := r.c.state.slots["eu"].Slot.Allocation.NetworkID
	app.clients = append(app.clients, ourClient("double", "eu", "EU"))
	app.clients[1]["enabled"] = false
	app.traffic = []map[string]any{routeTo("double")}
	pass()
	foreign, slot := r.app.Snapshot().VPNClients.Foreign, r.slotViewOf("eu").Unifi
	if len(foreign) != 1 || foreign[0].ID != "double" || !foreign[0].Retained || foreign[0].Enabled || foreign[0].Trouble == nil || *foreign[0].Trouble != clientRouted || len(foreign[0].Routes) != 1 {
		t.Errorf("the second client's row: %+v", foreign)
	}
	if slot.Trouble != nil || slot.Client != "present" || len(slot.Routes) != 0 || r.c.state.slots["eu"].Slot.Allocation.NetworkID != id {
		t.Errorf("the slot: %+v", slot)
	}
	if err := r.c.applyClients(t.Context(), clientReport{From: r.c.key.syncer, Err: timedOut}); err != nil {
		t.Fatal(err)
	}
	if foreign := r.app.Snapshot().VPNClients.Foreign; len(foreign) != 1 || foreign[0].Trouble != nil {
		t.Errorf("after a pass UniFi didn't answer: %+v", foreign)
	}
}

func TestACreateOverADeleteInProgressKeepsTheAllocation(t *testing.T) {
	r, _, pass := clientRig(t)
	r.putSlot("eu", poolIntent(t, "EU"))
	pass()
	before := r.c.state.slots["eu"].Slot
	if _, err := r.c.accept(context.Background(), r.c.now(), DeleteSlot{ID: "eu"}); err != nil {
		t.Fatal(err)
	}
	if _, err := r.c.accept(context.Background(), r.c.now(), EditSlot{ID: "eu", Expected: before.Version, Edit: RenameSlot("EU")}); err == nil {
		t.Error("a replace over a delete in progress must find the slot gone")
	}
	if _, err := r.c.accept(context.Background(), r.c.now(), PutSlot{ID: "eu", Intent: poolIntent(t, "EU again")}); err != nil {
		t.Fatal(err)
	}
	after := r.c.state.slots["eu"]
	if after.Deleting || after.Slot.Version != before.Version+1 || after.Slot.Allocation.Ordinal != before.Allocation.Ordinal || after.Slot.Allocation.NetworkID != "" {
		t.Errorf("revived: %+v", after)
	}
}

func TestTheSocketIsRootsAlone(t *testing.T) {
	h, _ := newPageDaemon(t)
	app, _ := h.current()
	dir, err := os.MkdirTemp("", "sock")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	socket := filepath.Join(dir, "http", "s.sock")
	app.bootstrap.ListenSocket = socket
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- app.serveHTTP(ctx, app.Handler(app.page)) }()
	deadline := time.Now().Add(5 * time.Second)
	for {
		if conn, err := net.Dial("unix", socket); err == nil {
			conn.Close()
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the socket never opened")
		}
		time.Sleep(10 * time.Millisecond)
	}
	info, err := os.Stat(socket)
	if err != nil {
		t.Fatal(err)
	}
	if mode := info.Mode().Perm(); mode != 0o600 {
		t.Errorf("socket mode %o", mode)
	}
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Errorf("serveHTTP: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Error("serveHTTP didn't stop")
	}
}

func (s *recordingSyncer) lastPass(t *testing.T) []unifi.Want {
	t.Helper()
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.passes) == 0 {
		t.Fatal("no pass yet")
	}
	return s.passes[len(s.passes)-1]
}

func (r *rig) nextPlan() gateway.Plan {
	r.t.Helper()
	r.settle()
	select {
	case plan := <-r.c.goals:
		return plan
	default:
		r.t.Fatal("no plan")
		return gateway.Plan{}
	}
}

func serveOnSocket(t *testing.T, app *App) (*http.Client, string) {
	t.Helper()
	dir, err := os.MkdirTemp("", "sock")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	socket := filepath.Join(dir, "s.sock")
	app.bootstrap.ListenSocket = socket
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- app.serveHTTP(ctx, app.Handler(app.page)) }()
	t.Cleanup(func() {
		cancel()
		if err := <-done; err != nil {
			t.Errorf("serveHTTP: %v", err)
		}
	})
	transport := &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", socket)
	}}
	t.Cleanup(transport.CloseIdleConnections)
	client := &http.Client{Transport: transport, Timeout: 5 * time.Second}
	deadline := time.Now().Add(5 * time.Second)
	for {
		// A dial can succeed before serveHTTP finishes the group lookup and chmod.
		// Wait for the server to answer before the tests inspect the socket.
		resp, err := client.Get("http://daemon" + DefaultBasePath + "api/session")
		if err == nil {
			resp.Body.Close()
			return client, socket
		}
		if time.Now().After(deadline) {
			t.Fatalf("waiting for HTTP on the socket: %v", err)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestAProcessOnTheSocketCannotForgeTheLogin(t *testing.T) {
	h, _ := newPageDaemon(t)
	app, _ := h.current()
	const proof = harnessProof
	client, _ := serveOnSocket(t, app)

	get := func(auth, role, sentProof string) (int, string) {
		t.Helper()
		req, _ := http.NewRequest(http.MethodGet, "http://daemon"+DefaultBasePath+"api/session", nil)
		if auth != "" {
			req.Header.Set(AuthHeader, auth)
		}
		if role != "" {
			req.Header.Set(RoleHeader, role)
		}
		if sentProof != "" {
			req.Header.Set(ProofHeader, sentProof)
		}
		resp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		return resp.StatusCode, string(body)
	}
	for _, c := range []struct {
		name, auth, role, proof string
		want                    int
	}{
		{"a forged login and no proof", "200", "owner", "", http.StatusUnauthorized},
		{"a forged login and a wrong proof", "200", "owner", "guess", http.StatusUnauthorized},
		{"a forged login and a proof one byte off", "200", "owner", proof[:len(proof)-1] + "X", http.StatusUnauthorized},
		{"the proof with no auth subrequest", "", "owner", proof, http.StatusUnauthorized},
		{"a viewer login", "200", "viewer", proof, http.StatusForbidden},
		{"a member login", "200", "member", proof, http.StatusForbidden},
		{"a custom-role login", "200", "custom", proof, http.StatusForbidden},
		{"an API key or peer token with no role", "200", "", proof, http.StatusForbidden},
		{"a wrong-case role", "200", "OWNER", proof, http.StatusForbidden},
		{"an admin login", "200", "admin", proof, http.StatusOK},
		{"the hook's owner headers", "204", "owner", proof, http.StatusOK},
	} {
		got, body := get(c.auth, c.role, c.proof)
		if got != c.want {
			t.Errorf("%s: HTTP %d, want %d", c.name, got, c.want)
		}
		if c.want != http.StatusOK && strings.Contains(body, "kind") {
			t.Errorf("%s: a refusal in front of the API must carry no kind: %s", c.name, body)
		}
	}

	req, _ := http.NewRequest(http.MethodDelete, "http://daemon"+DefaultBasePath+"api/sources/aurora", nil)
	req.Header.Set(AuthHeader, "anything")
	req.Header.Set(RoleHeader, "owner")
	req.Header.Set(CSRFHeader, "token-1")
	req.Header.Set("Idempotency-Key", "forged-delete")
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Errorf("a forged delete: HTTP %d", resp.StatusCode)
	}
}

func TestWithNoProofTheSocketStaysRootsAndAnswersNobody(t *testing.T) {
	h, _ := newPageDaemon(t)
	app, _ := h.current()
	app.proof = nil
	// Binding a group needs root, so a build that tried would fail here on a developer's Mac.
	app.bootstrap.ListenGroup = "nobody"
	client, socket := serveOnSocket(t, app)

	info, err := os.Stat(socket)
	if err != nil {
		t.Fatal(err)
	}
	if mode := info.Mode().Perm(); mode != 0o600 {
		t.Errorf("socket mode %o with no proof", mode)
	}
	req, _ := http.NewRequest(http.MethodGet, "http://daemon"+DefaultBasePath+"api/session", nil)
	req.Header.Set(AuthHeader, "200")
	req.Header.Set(ProofHeader, "")
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Errorf("no proof configured and an empty proof sent: HTTP %d", resp.StatusCode)
	}
}

func TestAnUnknownListenGroupKeepsTheSocketRootsAndServes(t *testing.T) {
	h, _ := newPageDaemon(t)
	app, _ := h.current()
	app.bootstrap.ListenGroup = "sidegate-no-such-group"
	client, socket := serveOnSocket(t, app)

	info, err := os.Stat(socket)
	if err != nil {
		t.Fatal(err)
	}
	if mode := info.Mode().Perm(); mode != 0o600 {
		t.Errorf("socket mode %o with an unknown group", mode)
	}
	req, _ := http.NewRequest(http.MethodGet, "http://daemon"+DefaultBasePath+"api/session", nil)
	req.Header.Set(AuthHeader, "204")
	req.Header.Set(RoleHeader, "owner")
	req.Header.Set(ProofHeader, harnessProof)
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Errorf("a session read on the kept socket: HTTP %d", resp.StatusCode)
	}
}

func TestAnnouncementLengthCountsRunesNotBytes(t *testing.T) {
	parse := func(seen string) *Answer {
		t.Helper()
		body, _ := json.Marshal(map[string]string{"seen": seen})
		req := httptest.NewRequest(http.MethodPut, "/api/sources/acme/announcement/seen", nil)
		req.SetPathValue("id", "acme")
		_, refused := parseMarkAnnouncement(req, body)
		return refused
	}
	if refused := parse(strings.Repeat("я", maxAnnouncementSeen)); refused != nil {
		t.Errorf("%d Cyrillic runes: HTTP %d %s", maxAnnouncementSeen, refused.Status, refused.Body)
	}
	if refused := parse(strings.Repeat("界", maxAnnouncementSeen)); refused != nil {
		t.Errorf("%d CJK runes: HTTP %d %s", maxAnnouncementSeen, refused.Status, refused.Body)
	}
	if refused := parse(strings.Repeat("я", maxAnnouncementSeen+1)); refused == nil || refused.Status != http.StatusUnprocessableEntity {
		t.Errorf("%d runes: %+v, want 422", maxAnnouncementSeen+1, refused)
	}
}

func TestLoadProofRefusesAFileOthersCanRead(t *testing.T) {
	dir := t.TempDir()
	if proof := loadProof(dir); proof != nil {
		t.Errorf("no file gave a proof: %q", proof)
	}
	path := ProofPath(dir)
	if err := os.WriteFile(path, []byte("secret\n"), 0o640); err != nil {
		t.Fatal(err)
	}
	if proof := loadProof(dir); proof != nil {
		t.Errorf("a group-readable file gave a proof: %q", proof)
	}
	if err := os.Chmod(path, 0o600); err != nil {
		t.Fatal(err)
	}
	if proof := loadProof(dir); string(proof) != "secret" {
		t.Errorf("proof %q", proof)
	}
}

// nginx refuses a body over the hook's limit before Go sees it, so the hook must pass the
// largest body Go takes: a pasted source.
func TestTheHookPassesThePasteGoTakes(t *testing.T) {
	match := regexp.MustCompile(`client_max_body_size (\d+)([km]?);`).FindStringSubmatch(deploy.NginxHook)
	if match == nil {
		t.Fatal("the hook sets no client_max_body_size, and nginx's own 1 MB default isn't written down")
	}
	size, _ := strconv.Atoi(match[1])
	size <<= map[string]int{"": 0, "k": 10, "m": 20}[match[2]]
	if size != maxSourceBody {
		t.Errorf("the hook passes %d bytes and Go takes a pasted source of %d", size, maxSourceBody)
	}

	_, server := newPageDaemon(t)
	encoded, _ := json.Marshal(map[string]any{"name": "Big", "origin": map[string]any{"kind": "manual", "text": strings.Repeat("not a server\n", 900<<10/13)}})
	got := mutate(t, server.URL, http.MethodPut, "api/sources/big", "k1", map[string]string{"If-None-Match": "*"}, string(encoded))
	if got.status != http.StatusUnprocessableEntity {
		t.Errorf("a 900 KiB paste of no servers answered %d, want 422 from its parse: %s", got.status, got.body)
	}
}

func TestASourceURLTheGatewayNeverFetchesIsRefused(t *testing.T) {
	_, server := newPageDaemon(t)
	for i, url := range []string{"http://provider.example/source/token", "https://user:pass@provider.example/source", "https://user@provider.example/source", "https://provider.example:/source", "https://"} {
		encoded, _ := json.Marshal(map[string]any{"name": "P", "origin": map[string]any{"kind": "remote", "url": url, "userAgent": "", "refreshEverySeconds": 3600, "paused": false}})
		got := mutate(t, server.URL, http.MethodPut, "api/sources/p", fmt.Sprint("k", i), map[string]string{"If-None-Match": "*"}, string(encoded))
		var refusal errorBody
		json.Unmarshal([]byte(got.body), &refusal)
		if got.status != http.StatusUnprocessableEntity || refusal.Kind != "validation" || refusal.Reason != RefusedNotHTTPS || strings.Contains(got.body, "pass@") {
			t.Errorf("%s answered %d %+v", url, got.status, refusal)
		}
	}
}

func TestASourceIDTheDaemonCantUseIsRefused(t *testing.T) {
	r := newRig(t, t.TempDir())
	body := `{"name":"P","origin":{"kind":"remote","url":"https://provider.example/s","userAgent":"","refreshEverySeconds":3600,"paused":false}}`
	for i, id := range []string{"a.b", "a%20b", "o%2Fa", strings.Repeat("x", 33)} {
		got := r.write(http.MethodPut, "api/sources/"+id, fmt.Sprint("k", i), creates, body)
		var refusal errorBody
		json.Unmarshal([]byte(got.body), &refusal)
		if got.status != http.StatusUnprocessableEntity || refusal.Reason != RefusedBadID {
			t.Errorf("%s answered %d %s", id, got.status, got.body)
		}
	}
	if got := r.write(http.MethodPut, "api/sources/"+strings.Repeat("x", 32), "good", creates, body); got.status != http.StatusOK {
		t.Errorf("a usable ID answered %d %s", got.status, got.body)
	}
}

// If-Match names a revision only in both its quotes. Any other value names none, so it refuses as a
// revision that isn't stored does.
func TestIfMatchNamesARevisionOnlyInBothQuotes(t *testing.T) {
	for header, want := range map[string]domain.IntentRevision{
		`"12"`: 12, `"0"`: 0,
		`"12`: noRevision, `12"`: noRevision, `12`: noRevision, `""`: noRevision, `"`: noRevision, `"1 2"`: noRevision, `W/"12"`: noRevision,
	} {
		r := httptest.NewRequest(http.MethodPut, "/api/slots/tv", nil)
		r.Header.Set("If-Match", header)
		if got, refused := precondition(r); refused != nil || got != want {
			t.Errorf("If-Match %s names %d (refused %v), want %d", header, got, refused, want)
		}
	}
}

// An idle event stream writes a keepalive event so a proxy keeps it open; another event
// restarts the wait, and a closed page ends the stream and leaves the feed.
func TestEventsKeepaliveOnAnIdleStream(t *testing.T) {
	saved := sseKeepalive
	sseKeepalive = 150 * time.Millisecond
	t.Cleanup(func() { sseKeepalive = saved })

	app := &App{}
	served := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		defer close(served)
		(&web{app: app}).events(rw, r)
	}))
	t.Cleanup(server.Close)
	before := runtime.NumGoroutine()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, server.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()

	type frame struct {
		text string
		at   time.Time
	}
	frames := make(chan frame, 16)
	go func() {
		defer close(frames)
		reader := bufio.NewReader(resp.Body)
		var text strings.Builder
		for {
			line, err := reader.ReadString('\n')
			if err != nil {
				return
			}
			if line == "\n" {
				frames <- frame{text.String(), time.Now()}
				text.Reset()
				continue
			}
			text.WriteString(line)
		}
	}()
	next := func() frame {
		t.Helper()
		select {
		case f, ok := <-frames:
			if !ok {
				t.Fatal("the stream ended")
			}
			return f
		case <-time.After(5 * time.Second):
			t.Fatal("no frame arrived")
		}
		return frame{}
	}

	if f := next(); f.text != ": connected\n" {
		t.Fatalf("first frame %q", f.text)
	}
	const keepalive = "event: keepalive\ndata: {}\n"
	if f := next(); f.text != keepalive {
		t.Fatalf("first idle frame %q, want a keepalive", f.text)
	}
	if f := next(); f.text != keepalive {
		t.Fatalf("second idle frame %q, want repeating keepalives", f.text)
	}
	for deadline := time.Now().Add(2 * time.Second); app.feed.size() == 0 && time.Now().Before(deadline); {
		time.Sleep(time.Millisecond)
	}
	if app.feed.size() == 0 {
		t.Fatal("the stream did not join the feed")
	}
	time.Sleep(sseKeepalive / 2)
	app.feed.emit(ChangeEvent{Kind: "slot"})
	event := next()
	if !strings.HasPrefix(event.text, "id: 1\ndata: {") || !strings.Contains(event.text, `"kind":"slot"`) {
		t.Fatalf("event frame %q", event.text)
	}
	after := next()
	if after.text != keepalive {
		t.Fatalf("frame after the event %q, want a keepalive", after.text)
	}
	if gap := after.at.Sub(event.at); gap < sseKeepalive*3/4 {
		t.Errorf("keepalive came %v after the event, want the wait restarted (%v)", gap, sseKeepalive)
	}

	cancel()
	select {
	case <-served:
	case <-time.After(5 * time.Second):
		t.Fatal("the handler did not return after the page closed")
	}
	for deadline := time.Now().Add(2 * time.Second); app.feed.size() != 0 && time.Now().Before(deadline); {
		time.Sleep(10 * time.Millisecond)
	}
	if app.feed.size() != 0 {
		t.Error("the closed stream is still joined to the feed")
	}
	for range frames {
	}
	if n := settledGoroutines(before); n > before {
		t.Errorf("goroutines grew from %d to %d", before, n)
	}
}

func TestDeleteChecksLiveRoutesAndReplaysBeforeChecking(t *testing.T) {
	t.Parallel()
	h, server := newPageDaemon(t)
	del := func(key string) answer {
		return mutate(t, server.URL, http.MethodDelete, "api/slots/eu", key, map[string]string{"If-Match": `"3"`}, "")
	}
	set := func(routes []unifi.Route) {
		h.syncer.mu.Lock()
		defer h.syncer.mu.Unlock()
		h.syncer.routes["eu"] = routes
	}
	set([]unifi.Route{{Name: "Disabled", Kind: unifi.StaticRoute}})
	refusal := del("blocked")
	if refusal.status != 409 || !strings.Contains(refusal.body, "routed") {
		t.Fatal(refusal)
	}
	if routes := h.app.Snapshot().Slots[0].Unifi.Routes; len(routes) != 1 || routes[0].Enabled {
		t.Fatalf("routes: %+v", routes)
	}
	set(nil)
	h.syncer.mu.Lock()
	h.syncer.fail = timedOut
	h.syncer.mu.Unlock()
	if got := del("blocked"); got != refusal {
		t.Fatal("refusal not replayed", got)
	}
	if got := del("retry"); got.status != 503 || !strings.Contains(got.body, "notAnswering") {
		t.Fatalf("delete on silence: %+v", got)
	}
	h.syncer.mu.Lock()
	h.syncer.fail = refusedKey
	h.syncer.mu.Unlock()
	keyless := del("keyless")
	wantReason(t, "a delete on a refused key", keyless, http.StatusUnprocessableEntity, RefusedKeyRefused)
	h.syncer.mu.Lock()
	h.syncer.fail = nil
	h.syncer.mu.Unlock()
	if again := del("keyless"); again != keyless {
		t.Fatalf("a delete a refused key refused was sent again and answered %+v, want %+v", again, keyless)
	}
	if got := del("retry"); got.status != 200 {
		t.Fatal("a stale blocker prevented deletion", got)
	}
	if got := del("retry"); got.status != 200 {
		t.Fatal("delete not replayed", got)
	}
}

func TestRefreshCoalescesAndWaitsForPublication(t *testing.T) {
	s := &recordingSyncer{}
	p := newPassRig(t, s)
	// The actor's initial pass has started but hasn't reached the controller.
	if wait := <-p.pace.armed; wait != clientPassEvery {
		t.Fatal(wait)
	}
	done := make(chan error, 2)
	go func() { done <- p.c.refreshClients(p.ctx, s) }()
	if delay := <-p.pace.armed; delay <= 0 || delay > 2*time.Second {
		t.Fatal(delay)
	}
	go func() { done <- p.c.refreshClients(p.ctx, s) }()
	for len(p.c.clientRefresh) == 0 {
		select {
		case err := <-done:
			t.Fatal(err)
		case <-time.After(time.Millisecond):
		}
	}
	if err := p.c.applyClients(p.ctx, <-p.out); err != nil {
		t.Fatal(err)
	}
	s.failWith(timedOut)
	p.wake()
	if delay := <-p.pace.armed; delay != clientRetryAfter {
		t.Fatal(delay)
	}
	select {
	case err := <-done:
		t.Fatalf("answered before publish: %v", err)
	default:
	}
	if err := p.c.applyClients(p.ctx, <-p.out); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := <-done; !errors.Is(err, timedOut) {
			t.Fatalf("first silence swallowed: %v", err)
		}
	}
	if s.asked() != 2 || p.app.Snapshot().UniFiTrouble != nil {
		t.Fatal("unexpected extra pass or board trouble")
	}
}

func TestCheckedDeleteRejectsIdentityChanges(t *testing.T) {
	r, s, pass := clientRig(t)
	r.putSlot("eu", poolIntent(t, "EU"))
	pass()
	row := r.c.state.slots["eu"]
	initial := checkedDelete{DeleteSlot: DeleteSlot{ID: "eu", Expected: row.Slot.Version}, kind: domain.IngressVPNClient, bound: row.Slot.Allocation.NetworkID, key: s}
	for _, change := range []func(*checkedDelete){
		func(d *checkedDelete) { d.Expected++ },
		func(d *checkedDelete) { d.kind = domain.IngressGateway },
		func(d *checkedDelete) { d.bound = "another" },
		func(d *checkedDelete) { d.key = &recordingSyncer{} },
	} {
		cmd := initial
		change(&cmd)
		var refusal *CommandError
		if _, err := r.take(cmd); !errors.As(err, &refusal) || refusal.answer().Status != 412 {
			t.Fatalf("delete after identity changed: %v", err)
		}
	}
}
