package main

import (
	"encoding/json"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"sidegate/internal/daemon"
)

func TestStatusWithAllIngressKinds(t *testing.T) {
	view := daemon.View{Slots: []daemon.SlotView{
		{ID: "gateway", Ingress: daemon.IngressDTO{Kind: "gateway"}},
		{ID: "lan", Ingress: daemon.IngressDTO{Kind: "proxy"}},
		{ID: "ssh", Ingress: daemon.IngressDTO{Kind: "forward"}},
		{ID: "office", Ingress: daemon.IngressDTO{Kind: "vpnClient"}, Unifi: &daemon.SlotUnifi{Client: "present"}},
	}}
	var out strings.Builder
	printStatus(&out, view)
	lines := strings.Split(strings.TrimSpace(out.String()), "\n")
	for i, suffix := range []string{"applied=none gateway", "applied=none proxy", "applied=none forward", "no VPN Client, client present"} {
		if len(lines) <= i+1 || !strings.HasSuffix(lines[i+1], suffix) {
			t.Fatalf("missing %q in status:\n%s", suffix, out.String())
		}
	}
}

func TestStatusNamesAStorageFault(t *testing.T) {
	var out strings.Builder
	printStatus(&out, daemon.View{StorageFault: &daemon.StorageFaultView{Kind: "full", Since: time.Date(2026, 11, 4, 12, 0, 0, 0, time.UTC)}})
	if want := "storage full since 2026-11-04T12:00:00Z, so nothing is saved\n"; !strings.Contains(out.String(), want) {
		t.Fatalf("got %q, want %q", out.String(), want)
	}
}

// newFakeDaemon answers API requests on the unix socket dataDir's bootstrap.json names, only to the nginx
// hook's proof with an owner's role.
func newFakeDaemon(t *testing.T, handle func(http.ResponseWriter, *http.Request)) string {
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
	mux := http.NewServeMux()
	mux.HandleFunc("/sg/", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get(daemon.AuthHeader) != "local" || r.Header.Get(daemon.RoleHeader) != "owner" || r.Header.Get(daemon.ProofHeader) != "the-proof" {
			w.WriteHeader(http.StatusUnauthorized)
			w.Write([]byte(`{"message":"no proof"}`))
			return
		}
		handle(w, r)
	})
	srv := &http.Server{Handler: mux}
	go srv.Serve(ln)
	t.Cleanup(func() { srv.Close() })
	return dataDir
}

// A local read goes over the daemon's socket with the hook's proof, and a refusal is the daemon's own
// message. A proof others can read is never sent.
func TestALocalReadCarriesTheHooksProof(t *testing.T) {
	dataDir := newFakeDaemon(t, func(w http.ResponseWriter, _ *http.Request) {
		json.NewEncoder(w).Encode(daemon.View{Revision: 7})
	})
	l, err := dialLocal(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	var view daemon.View
	if err := l.do(t.Context(), http.MethodGet, "api/state", nil, nil, &view); err != nil || view.Revision != 7 {
		t.Fatalf("api/state: %+v, %v", view, err)
	}

	refusing := newFakeDaemon(t, func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusConflict)
		w.Write([]byte(`{"message":"Not now."}`))
	})
	if l, err = dialLocal(refusing); err != nil {
		t.Fatal(err)
	}
	if err := l.do(t.Context(), http.MethodGet, "api/state", nil, nil, &view); err == nil || !strings.Contains(err.Error(), "HTTP 409: Not now.") {
		t.Errorf("a refusal: %v", err)
	}

	os.Chmod(daemon.ProofPath(dataDir), 0o644)
	if l, err = dialLocal(dataDir); err != nil {
		t.Fatal(err)
	}
	if err := l.do(t.Context(), http.MethodGet, "api/state", nil, nil, &view); err == nil || !strings.Contains(err.Error(), "proof") {
		t.Errorf("a proof others can read: %v", err)
	}
}
