package catalogue

import (
	"context"
	"crypto/tls"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"sidegate/internal/domain"
	"sidegate/internal/fetch"
)

// viaFetcher is a fetcher whose direct WAN is reset at every dial, falling back through exits that each
// count their dials and reach srv, or fail like a stopped core when srv is nil.
func viaFetcher(t *testing.T, srvs ...*httptest.Server) (*Fetcher, *atomic.Int32) {
	t.Helper()
	var dialed atomic.Int32
	var exits []fetch.Exit
	for _, srv := range srvs {
		exits = append(exits, fetch.Exit{Dial: func(ctx context.Context, _, address string) (net.Conn, error) {
			dialed.Add(1)
			if srv == nil || address != "sub.example.com:443" {
				return nil, &net.OpError{Op: "dial", Net: "unix", Err: syscall.ENOENT}
			}
			var d net.Dialer
			return d.DialContext(ctx, "tcp", srv.Listener.Addr().String())
		}})
	}
	f, err := NewFetcher(Limits{}, CountryPolicy{}, func() []fetch.Exit { return exits })
	if err != nil {
		t.Fatal(err)
	}
	transport := f.client.Direct().Transport.(*http.Transport)
	transport.DialContext = func(context.Context, string, string) (net.Conn, error) {
		return nil, &net.OpError{Op: "dial", Net: "tcp", Err: syscall.ECONNRESET}
	}
	transport.TLSClientConfig = &tls.Config{RootCAs: testRoots}
	f.now = func() time.Time { return t0 }
	return f, &dialed
}

const viaLocation = "https://sub.example.com/secret-token?k=v"

// One Fetch is one failure however many paths it tried, and the code is the direct WAN's when no exit
// answered, or the exit's answer when one did.
func TestAFetchThroughAnExitCountsOneFailure(t *testing.T) {
	forbidden := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusForbidden) }))
	defer forbidden.Close()
	listing := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, "vless://"+linkUUID+"@a.example.net:443?security=tls#x\n")
	}))
	defer listing.Close()
	prev := FetchState{failures: 2, failure: fetch.FailTimeout}
	for name, c := range map[string]struct {
		srvs     []*httptest.Server
		outcome  fetch.Outcome
		failures uint32
		code     fetch.FailureCode
		dials    int32
	}{
		"both exits dead": {srvs: []*httptest.Server{nil, nil}, outcome: fetch.FetchFailed, failures: 3, code: fetch.FailNetwork, dials: 2},
		"an exit's 403":   {srvs: []*httptest.Server{forbidden, listing}, outcome: fetch.FetchFailed, failures: 4, code: fetch.HTTPFailure(403), dials: 1},
		"the second exit": {srvs: []*httptest.Server{nil, listing}, outcome: fetch.Updated, failures: 0, dials: 2},
	} {
		t.Run(name, func(t *testing.T) {
			f, dialed := viaFetcher(t, c.srvs...)
			r := f.Fetch(context.Background(), NewRequest(testBasis, testUserAgent, domain.NewSecret(viaLocation), domain.Secret{}, prev))
			status := r.Next.Status()
			if r.Outcome != c.outcome || status.Failures != c.failures || status.FailureCode != c.code || dialed.Load() != c.dials {
				t.Fatalf("outcome %v, %+v, %d dials", r.Outcome, status, dialed.Load())
			}
			if said := fmt.Sprintf("%+v %+v", r, status); strings.Contains(said, "secret-token") || strings.Contains(said, "k=v") {
				t.Errorf("the refresh names the location: %s", said)
			}
		})
	}
}

// Headers that never come over the direct WAN, with every exit dead, keep FailTimeout, as with no exit.
func TestAHungFetchWithDeadExitsKeepsATimeout(t *testing.T) {
	release := make(chan struct{})
	hung := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { <-release }))
	defer hung.Close()
	defer close(release)
	f, _ := viaFetcher(t, nil, nil)
	f.client.Direct().Transport.(*http.Transport).DialContext = func(ctx context.Context, _, _ string) (net.Conn, error) {
		var d net.Dialer
		return d.DialContext(ctx, "tcp", hung.Listener.Addr().String())
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	r := f.Fetch(ctx, NewRequest(testBasis, testUserAgent, domain.NewSecret(viaLocation), domain.Secret{}, FetchState{}))
	if status := r.Next.Status(); r.Outcome != fetch.FetchFailed || status.FailureCode != fetch.FailTimeout || status.Failures != 1 {
		t.Fatalf("outcome %v, %+v", r.Outcome, status)
	}
}
