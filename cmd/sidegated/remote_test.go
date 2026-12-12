package main

import (
	"encoding/json"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"sidegate/internal/daemon"
)

// fakeDaemon answers api/session and api/remote/pair on the unix socket dataDir's bootstrap.json names,
// only to the nginx hook's proof, and the pairing only with the session's CSRF token.
type fakeDaemon struct{ dataDir string }

func newFakeDaemon(t *testing.T, pair func(http.ResponseWriter, *http.Request, []byte)) *fakeDaemon {
	t.Helper()
	// A unix socket's path is short: macOS's t.TempDir is too deep for one.
	sockDir, err := os.MkdirTemp("", "sg")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(sockDir) })
	sock := filepath.Join(sockDir, "d.sock")
	dataDir := t.TempDir()
	bootstrap, _ := json.Marshal(map[string]string{"listenSocket": sock, "basePath": "/sg/"})
	if err := os.WriteFile(daemon.BootstrapPath(dataDir), bootstrap, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(daemon.ProofPath(dataDir), []byte("the-proof\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	vouched := func(r *http.Request) bool {
		return r.Header.Get(daemon.AuthHeader) == "local" && r.Header.Get(daemon.RoleHeader) == "owner" && r.Header.Get(daemon.ProofHeader) == "the-proof"
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /sg/api/session", func(w http.ResponseWriter, r *http.Request) {
		if !vouched(r) {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		json.NewEncoder(w).Encode(daemon.Session{User: "owner", CSRF: "csrf-1"})
	})
	mux.HandleFunc("POST /sg/api/remote/pair", func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if !vouched(r) || r.Header.Get(daemon.CSRFHeader) != "csrf-1" || r.Header.Get("Content-Type") != "application/json" {
			w.WriteHeader(http.StatusForbidden)
			w.Write([]byte(`{"message":"no proof or token"}`))
			return
		}
		pair(w, r, body)
	})
	srv := &http.Server{Handler: mux}
	go srv.Serve(ln)
	t.Cleanup(func() { srv.Close() })
	return &fakeDaemon{dataDir: dataDir}
}

// remote pair asks the daemon over its socket, with the proof and the session's CSRF token, for a link
// that allows secrets only when asked, and prints it; a refusal is the daemon's own message.
func TestRemotePairPrintsTheDaemonsLink(t *testing.T) {
	var mu sync.Mutex
	var asked []string
	expires := time.Date(2026, 12, 12, 10, 0, 0, 0, time.UTC)
	d := newFakeDaemon(t, func(w http.ResponseWriter, _ *http.Request, body []byte) {
		mu.Lock()
		asked = append(asked, string(body))
		mu.Unlock()
		json.NewEncoder(w).Encode(daemon.PairView{PairURL: "https://relay.example/#pair=abc", ExpiresAt: expires})
	})
	for _, allow := range []bool{false, true} {
		var out strings.Builder
		if err := remotePair(t.Context(), d.dataDir, allow, &out); err != nil {
			t.Fatal(err)
		}
		want := map[bool]string{false: "(no secrets)", true: "(secrets allowed)"}[allow]
		if !strings.Contains(out.String(), "\n\nhttps://relay.example/#pair=abc\n\n") || !strings.Contains(out.String(), want) ||
			!strings.Contains(out.String(), expires.Local().Format(time.DateTime)) {
			t.Errorf("printed %q", out.String())
		}
	}
	mu.Lock()
	if len(asked) != 2 || asked[0] != `{"allowSecrets":false}` || asked[1] != `{"allowSecrets":true}` {
		t.Errorf("asked %q", asked)
	}
	mu.Unlock()

	refusing := newFakeDaemon(t, func(w http.ResponseWriter, _ *http.Request, _ []byte) {
		w.WriteHeader(http.StatusConflict)
		w.Write([]byte(`{"message":"Remote access is off."}`))
	})
	var out strings.Builder
	err := remotePair(t.Context(), refusing.dataDir, false, &out)
	if err == nil || !strings.Contains(err.Error(), "HTTP 409: Remote access is off.") || out.Len() != 0 {
		t.Errorf("a refusal: %v, printed %q", err, out.String())
	}
	os.Chmod(daemon.ProofPath(d.dataDir), 0o644)
	if err := remotePair(t.Context(), d.dataDir, false, &out); err == nil || !strings.Contains(err.Error(), "proof") {
		t.Errorf("a proof others can read: %v", err)
	}
}
