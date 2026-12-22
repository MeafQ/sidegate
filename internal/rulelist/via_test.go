package rulelist

import (
	"context"
	"crypto/tls"
	"fmt"
	"net"
	"net/http"
	"slices"
	"sync"
	"syscall"
	"testing"
	"time"

	"sidegate/internal/domain"
	"sidegate/internal/fetch"
)

// viaProfiles is a profile server whose bundles a profile names by hostname, reached through an exit
// alone: the direct WAN is reset at every dial. dialed is each address the exit was handed.
func viaProfiles(t *testing.T) (*Fetcher, *profileServer, func() []string) {
	t.Helper()
	_, ps := newProfileServer(t)
	testBundles(ps)
	var mu sync.Mutex
	var dialed []string
	f := NewFetcher(t.TempDir(), func() []fetch.Exit {
		return []fetch.Exit{{Dial: func(ctx context.Context, _, address string) (net.Conn, error) {
			mu.Lock()
			dialed = append(dialed, address)
			mu.Unlock()
			var d net.Dialer
			return d.DialContext(ctx, "tcp", ps.srv.Listener.Addr().String())
		}}}
	})
	f.now = func() time.Time { return t0 }
	transport := f.client.Direct().Transport.(*http.Transport)
	transport.TLSClientConfig = &tls.Config{RootCAs: ps.srv.Client().Transport.(*http.Transport).TLSClientConfig.RootCAs}
	transport.DialContext = func(context.Context, string, string) (net.Conn, error) {
		return nil, &net.OpError{Op: "dial", Net: "tcp", Err: syscall.ECONNRESET}
	}
	return f, ps, func() []string {
		mu.Lock()
		defer mu.Unlock()
		return slices.Clone(dialed)
	}
}

func namedProfile(geosite, geoip string) []byte {
	return fmt.Appendf(nil, `{"Name":"Test","RouteOrder":"block-proxy-direct","Geositeurl":"%s","Geoipurl":"%s","BlockSites":["geosite:ads"],"DirectIp":["geoip:direct"]}`, geosite, geoip)
}

// A profile read through an exit reads its bundles through the same exit, each named, never resolved,
// and one the exit won't reach fails the read as the direct WAN did.
func TestAProfileReadsItsBundlesThroughItsExit(t *testing.T) {
	f, ps, dialed := viaProfiles(t)
	ps.set("/p.json", namedProfile("https://lists.example.com/geosite.dat", "https://lists.example.com/geoip.dat"))
	location := domain.NewSecret("https://lists.example.com/p.json?token=secret-token")
	read := f.Read(context.Background(), SourceRequest{Basis: SourceBasis{Source: "p", Revision: 1}, Location: location, Holds: domain.HoldsProfile,
		State: domain.FeedFetch{Failures: 1}})
	if read.Outcome != fetch.Updated || read.Profile == nil || read.Next.Failures != 0 {
		t.Fatalf("outcome %v, next %+v", read.Outcome, read.Next)
	}
	if got := dialed(); !slices.Equal(got, []string{"lists.example.com:443", "lists.example.com:443", "lists.example.com:443"}) {
		t.Fatalf("the exit was handed %v", got)
	}
	inspected, code := f.Inspect(context.Background(), location)
	if code != "" || inspected.Profile == nil {
		t.Fatalf("inspect: %q %+v", code, inspected)
	}

	ps.set("/lan.json", namedProfile("https://lists.example.com/geosite.dat", "https://10.0.0.1/geoip.dat"))
	before := len(dialed())
	read = f.Read(context.Background(), SourceRequest{Basis: SourceBasis{Source: "p", Revision: 1}, Location: domain.NewSecret("https://lists.example.com/lan.json"),
		Holds: domain.HoldsProfile, State: domain.FeedFetch{Failures: 1}})
	if read.Outcome != fetch.FetchFailed || read.Next.Failure != string(fetch.FailNetwork) || read.Next.Failures != 2 {
		t.Fatalf("a bundle on the LAN: outcome %v, next %+v", read.Outcome, read.Next)
	}
	if got := dialed()[before:]; slices.Contains(got, "10.0.0.1:443") {
		t.Fatalf("the exit was handed %v", got)
	}
}

// Headers that never come over the direct WAN, with the exit dead, keep FailTimeout in the state the
// read keeps, as with no exit.
func TestAHungReadWithADeadExitKeepsATimeout(t *testing.T) {
	_, ps := newProfileServer(t)
	release := make(chan struct{})
	defer close(release)
	ps.mu.Lock()
	ps.serve["/hung"] = func(w http.ResponseWriter, r *http.Request) { <-release }
	ps.mu.Unlock()
	f := NewFetcher(t.TempDir(), func() []fetch.Exit {
		return []fetch.Exit{{Dial: func(context.Context, string, string) (net.Conn, error) {
			return nil, &net.OpError{Op: "dial", Net: "unix", Err: syscall.ENOENT}
		}}}
	})
	f.now = func() time.Time { return t0 }
	transport := f.client.Direct().Transport.(*http.Transport)
	transport.TLSClientConfig = &tls.Config{RootCAs: ps.srv.Client().Transport.(*http.Transport).TLSClientConfig.RootCAs}
	transport.DialContext = func(ctx context.Context, _, _ string) (net.Conn, error) {
		var d net.Dialer
		return d.DialContext(ctx, "tcp", ps.srv.Listener.Addr().String())
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	read := f.Read(ctx, SourceRequest{Basis: SourceBasis{Source: "p", Revision: 1}, Location: domain.NewSecret("https://lists.example.com/hung"),
		Holds: domain.HoldsSingle, State: domain.FeedFetch{}})
	if read.Outcome != fetch.FetchFailed || read.Next.Failure != string(fetch.FailTimeout) || read.Next.Failures != 1 {
		t.Fatalf("outcome %v, next %+v", read.Outcome, read.Next)
	}
}

// A geodat bundle cut short by the wire on direct WAN falls back through an exit, while a genuinely
// truncated bundle inside a complete HTTP 200 stays unknown_format with no fallback.
func TestACutGeodatBundleFallsBackOnlyWhenTheWireCutIt(t *testing.T) {
	_, ps := newProfileServer(t)
	testBundles(ps)
	ps.mu.Lock()
	whole := slices.Clone(ps.paths["/geosite.dat"])
	ps.mu.Unlock()
	if len(whole) < 8 {
		t.Fatalf("geosite fixture too small: %d", len(whole))
	}
	half := whole[:len(whole)/2]

	// Direct server hijacks the connection after writing half the declared Content-Length.
	cutServer := func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Length", fmt.Sprintf("%d", len(whole)))
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(half)
		if fl, ok := w.(http.Flusher); ok {
			fl.Flush()
		}
		if hj, ok := w.(http.Hijacker); ok {
			if conn, _, err := hj.Hijack(); err == nil {
				_ = conn.Close()
			}
		}
	}
	ps.mu.Lock()
	ps.serve["/cut.dat"] = cutServer
	ps.paths["/short.dat"] = half
	ps.mu.Unlock()

	var mu sync.Mutex
	var dialed []string
	var serveWhole bool
	ps.mu.Lock()
	ps.serve["/wire-cut.dat"] = func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		ok := serveWhole
		mu.Unlock()
		if !ok {
			cutServer(w, r)
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(whole)
	}
	ps.mu.Unlock()

	f := NewFetcher(t.TempDir(), func() []fetch.Exit {
		return []fetch.Exit{{Dial: func(ctx context.Context, _, address string) (net.Conn, error) {
			mu.Lock()
			dialed = append(dialed, address)
			serveWhole = true
			mu.Unlock()
			var d net.Dialer
			return d.DialContext(ctx, "tcp", ps.srv.Listener.Addr().String())
		}}}
	})
	f.now = func() time.Time { return t0 }
	transport := f.client.Direct().Transport.(*http.Transport)
	transport.TLSClientConfig = &tls.Config{RootCAs: ps.srv.Client().Transport.(*http.Transport).TLSClientConfig.RootCAs}
	transport.DialContext = func(ctx context.Context, _, _ string) (net.Conn, error) {
		var d net.Dialer
		return d.DialContext(ctx, "tcp", ps.srv.Listener.Addr().String())
	}

	// 1. Wire-cut bundle on direct WAN falls back to the exit and succeeds.
	inspected, code := f.Inspect(context.Background(), domain.NewSecret("https://lists.example.com/wire-cut.dat"))
	if code != "" || inspected.Format != FormatGeoSite {
		t.Fatalf("wire-cut inspect: code=%q format=%v", code, inspected.Format)
	}
	mu.Lock()
	gotDialed := slices.Clone(dialed)
	mu.Unlock()
	if !slices.Equal(gotDialed, []string{"lists.example.com:443"}) {
		t.Fatalf("expected 1 exit dial on wire-cut bundle, got %v", gotDialed)
	}

	// 2. Genuinely truncated bundle inside a complete HTTP 200 stays unknown_format with 0 exit dials.
	mu.Lock()
	before := len(dialed)
	mu.Unlock()
	_, code = f.Inspect(context.Background(), domain.NewSecret("https://lists.example.com/short.dat"))
	if code != fetch.FailUnknownFormat {
		t.Fatalf("complete truncated bundle: want %q, got %q", fetch.FailUnknownFormat, code)
	}
	mu.Lock()
	after := len(dialed)
	mu.Unlock()
	if after != before {
		t.Fatalf("complete truncated bundle must not fall back, dialed %v", dialed[before:])
	}
}
