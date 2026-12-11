package daemon

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

// A baseline proves the WAN only with the answer its target is known to give: a captive portal's
// redirect or login page proves nothing, and Apple's page must say Success in its body tag, so a login
// page whose script names onSuccess doesn't pass.
func TestABaselineTakesOnlyItsTargetsAnswer(t *testing.T) {
	portal := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Write([]byte("<html>Sign in to the hotel Wi-Fi</html>"))
	}))
	defer portal.Close()
	answers := map[string]http.HandlerFunc{
		"204": func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) },
		"302": func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, portal.URL, http.StatusFound) },
		"200 login": func(w http.ResponseWriter, _ *http.Request) {
			io.WriteString(w, "<html>Sign in to the hotel Wi-Fi</html>")
		},
		"200 Success": func(w http.ResponseWriter, _ *http.Request) {
			io.WriteString(w, "<HTML><HEAD><TITLE>Success</TITLE></HEAD><BODY>Success</BODY></HTML>")
		},
		"200 Success past the cap": func(w http.ResponseWriter, _ *http.Request) {
			io.WriteString(w, strings.Repeat(" ", baselineBodyCap)+"<BODY>Success</BODY>")
		},
		"200 onSuccess login": func(w http.ResponseWriter, _ *http.Request) {
			io.WriteString(w, `<html><title>Success</title><body><form onsubmit="onSuccess()">Sign in</form></body></html>`)
		},
	}
	generate204 := probeTarget{ExpectedStatus: http.StatusNoContent}
	apple := probeTarget{ExpectedStatus: http.StatusOK, ExpectedBody: defaultBaselineTargets[2].Body}
	for _, c := range []struct {
		answer string
		target probeTarget
		want   bool
	}{
		{"204", generate204, true},
		{"302", generate204, false},
		{"200 login", generate204, false},
		{"200 Success", generate204, false},
		{"200 Success", apple, true},
		{"200 login", apple, false},
		{"302", apple, false},
		{"204", apple, false},
		{"200 Success past the cap", apple, false},
		{"200 onSuccess login", apple, false},
	} {
		server := httptest.NewServer(answers[c.answer])
		s := testLoop(t)
		target := c.target
		target.URL = server.URL
		s.baselines = []probeTarget{target}
		if got := s.askBaselines(context.Background()); got != c.want {
			t.Errorf("%s for status %d body %q: proved %v, want %v", c.answer, c.target.ExpectedStatus, c.target.ExpectedBody, got, c.want)
		}
		if got := s.baselineGood.Load() != 0; got != c.want {
			t.Errorf("%s for status %d body %q: marked good %v", c.answer, c.target.ExpectedStatus, c.target.ExpectedBody, got)
		}
		server.Close()
	}
}

// A baseline target names the answer it gives; one that names none can't tell a portal from the WAN.
func TestABaselineTargetMustNameItsStatus(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(BootstrapPath(dir), []byte(`{"baselineTargets":[{"url":"http://example.test/"}]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadBootstrap(dir); err == nil || !strings.Contains(err.Error(), "names no status") {
		t.Fatalf("a status-less baseline loaded: %v", err)
	}
	if err := os.WriteFile(BootstrapPath(dir), []byte(`{"baselineTargets":[{"url":"http://example.test/","status":204}]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadBootstrap(dir); err != nil {
		t.Fatal(err)
	}
	b, err := LoadBootstrap(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	for _, target := range b.BaselineTargets {
		if target.Status == 0 {
			t.Errorf("default %s names no status", target.URL)
		}
	}
}

// With the baselines blocked, a proxied success heard while they were vouches for the WAN for two
// heartbeats; one heard before they went silent vouches only proofOfWAN, as an outage silences both.
func TestABlockedBaselineLeansOnProxiedSuccessForTwoHeartbeats(t *testing.T) {
	at := t0
	var w wanBelief
	w.proxied(at, at, true)
	for _, c := range []struct {
		after time.Duration
		up    bool
	}{
		{30 * time.Second, true},
		{blockedProofOfWAN - time.Second, true},
		{blockedProofOfWAN, true}, // The one miss with the WAN up waits for the retry.
		{blockedProofOfWAN + time.Second, false},
	} {
		w.judged(false, at.Add(c.after), true)
		if w.up() != c.up {
			t.Fatalf("%v after a blocked-time success: up %v, want %v", c.after, w.up(), c.up)
		}
	}

	var early wanBelief
	early.proxied(at, at, false) // Heard while the baselines still answered.
	early.judged(false, at.Add(proofOfWAN-time.Second), true)
	if !early.up() {
		t.Fatal("a success within proofOfWAN didn't prove the WAN")
	}
	early.judged(false, at.Add(time.Minute), true)
	early.judged(false, at.Add(time.Minute+baselineRetry), true)
	if early.up() {
		t.Fatal("a success from before the baselines went silent vouched for a minute")
	}

	// Not blocked: the vouch doesn't apply even to a success heard while they were.
	var answering wanBelief
	answering.proxied(at, at, true)
	answering.judged(false, at.Add(30*time.Second), false)
	answering.judged(false, at.Add(31*time.Second), false)
	if answering.up() {
		t.Fatal("the blocked vouch held with the baselines answering")
	}
}

// A baseline's time to its first good answer goes to metrics.db at most once a minute.
func TestABaselinesTimeIsRecordedOnceAMinute(t *testing.T) {
	s := testLoop(t)
	now := t0
	s.now = func() time.Time { return now }
	s.recordBaseline(now.Add(-40*time.Millisecond), now)
	first := s.baselineRTT.Load()
	if first != now.UnixNano() {
		t.Fatalf("the first time wasn't recorded: %d", first)
	}
	now = now.Add(baselineRecordEvery - time.Second)
	s.recordBaseline(now.Add(-40*time.Millisecond), now)
	if got := s.baselineRTT.Load(); got != first {
		t.Fatal("a second time within the minute was recorded")
	}
	now = now.Add(time.Second)
	s.recordBaseline(now.Add(-40*time.Millisecond), now)
	if got := s.baselineRTT.Load(); got != now.UnixNano() {
		t.Fatal("a time a minute later wasn't recorded")
	}
}
