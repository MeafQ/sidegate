package fetch

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/tls"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

// secretURL is a subscription's location as a provider hands it out: its path and query are the key.
const secretURL = "https://sub.example.com/secret-token?k=v"

// exitTo is an exit whose dial records the address it was handed and reaches srv, as the core would
// reach the host the address names.
type exitTo struct {
	srv    *httptest.Server
	mu     sync.Mutex
	dialed []string
}

func (e *exitTo) dial(ctx context.Context, network, address string) (net.Conn, error) {
	e.mu.Lock()
	e.dialed = append(e.dialed, address)
	e.mu.Unlock()
	var d net.Dialer
	return d.DialContext(ctx, "tcp", e.srv.Listener.Addr().String())
}

func (e *exitTo) asked() []string {
	e.mu.Lock()
	defer e.mu.Unlock()
	return append([]string(nil), e.dialed...)
}

// deadExit is an exit whose core has stopped: its socket is gone.
func deadExit(context.Context, string, string) (net.Conn, error) {
	return nil, &net.OpError{Op: "dial", Net: "unix", Err: syscall.ENOENT}
}

func exitsOf(dials ...Dial) Exits {
	return func() []Exit {
		out := make([]Exit, 0, len(dials))
		for _, d := range dials {
			out = append(out, Exit{Dial: d})
		}
		return out
	}
}

// viaClient is NewClient's, trusting httptest's certificate, whose direct WAN dials as direct does.
func viaClient(t *testing.T, direct func(ctx context.Context, network, address string) (net.Conn, error), exits Exits) *Client {
	t.Helper()
	c := NewClient(0, 5*time.Second, exits)
	transport := c.Direct().Transport.(*http.Transport)
	transport.TLSClientConfig = &tls.Config{RootCAs: testRoots}
	transport.DialContext = direct
	return c
}

// toServer is a direct WAN that reaches srv whatever the address.
func toServer(srv *httptest.Server) func(context.Context, string, string) (net.Conn, error) {
	return func(ctx context.Context, _, _ string) (net.Conn, error) {
		var d net.Dialer
		return d.DialContext(ctx, "tcp", srv.Listener.Addr().String())
	}
}

// closing is a direct WAN whose every connection the path closes at once, with a reset or an EOF.
func closing(t *testing.T, reset bool) func(context.Context, string, string) (net.Conn, error) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			if reset {
				conn.(*net.TCPConn).SetLinger(0)
			}
			conn.Close()
		}
	}()
	return func(ctx context.Context, _, _ string) (net.Conn, error) {
		var d net.Dialer
		return d.DialContext(ctx, "tcp", ln.Addr().String())
	}
}

// blackhole is a direct WAN whose SYNs go unanswered.
func blackhole(ctx context.Context, _, _ string) (net.Conn, error) {
	<-ctx.Done()
	return nil, ctx.Err()
}

func failing(err error) func(context.Context, string, string) (net.Conn, error) {
	return func(context.Context, string, string) (net.Conn, error) { return nil, err }
}

// get is an attempt as the fetchers make one: a 200's body read whole.
func get(location string, body *[]byte) func(context.Context, *http.Client) FailureCode {
	return func(ctx context.Context, client *http.Client) FailureCode {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, location, nil)
		if err != nil {
			return FailInvalidLocation
		}
		resp, err := client.Do(req)
		if err != nil {
			return TransportFailure(err)
		}
		defer resp.Body.Close()
		switch resp.StatusCode {
		case http.StatusOK:
		case http.StatusNotModified:
			return FailUnexpected304
		default:
			return HTTPFailure(resp.StatusCode)
		}
		got, err := io.ReadAll(resp.Body)
		if err != nil {
			return BodyFailure(err)
		}
		if body != nil {
			*body = got
		}
		return ""
	}
}

func answering(body string) *httptest.Server {
	return httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, body) }))
}

func TestADirectWANThatGetsNoAnswerFallsBackToAnExit(t *testing.T) {
	srv := answering("servers")
	defer srv.Close()
	plain := httptest.NewServer(http.NotFoundHandler()) // A box on the path that answers a handshake with no TLS.
	defer plain.Close()
	for name, c := range map[string]struct {
		direct func(context.Context, string, string) (net.Conn, error)
		want   FailureCode
	}{
		"reset":          {direct: closing(t, true), want: FailNetwork},
		"eof":            {direct: closing(t, false), want: FailNetwork},
		"tls":            {direct: toServer(plain), want: FailNetwork},
		"blackhole":      {direct: blackhole, want: FailTimeout},
		"private answer": {direct: failing(errAddressBlocked), want: FailAddressBlocked},
	} {
		t.Run(name, func(t *testing.T) {
			exit := &exitTo{srv: srv}
			client := viaClient(t, c.direct, exitsOf(exit.dial))
			client.directHead = time.Second
			if code := client.run(context.Background(), client.direct, time.Second, nil, get(secretURL, nil)); code != c.want {
				t.Fatalf("the direct WAN alone failed %q, want %q", code, c.want)
			}
			var body []byte
			if code := client.Try(context.Background(), get(secretURL, &body)); code != "" || string(body) != "servers" {
				t.Fatalf("code %q, body %q", code, body)
			}
			if got := exit.asked(); len(got) != 1 || got[0] != "sub.example.com:443" {
				t.Fatalf("the exit was handed %v, want the name unresolved", got)
			}
		})
	}
}

func TestAnAnswerNeverFallsBack(t *testing.T) {
	for _, status := range []int{http.StatusUnauthorized, http.StatusForbidden, http.StatusNotFound, http.StatusTooManyRequests,
		http.StatusInternalServerError, http.StatusNotModified} {
		srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(status) }))
		exit := &exitTo{srv: srv}
		code := viaClient(t, toServer(srv), exitsOf(exit.dial)).Try(context.Background(), get(secretURL, nil))
		srv.Close()
		if Unanswered(code) || code == "" {
			t.Errorf("%d: code %q", status, code)
		}
		if got := exit.asked(); len(got) != 0 {
			t.Errorf("%d: an exit was asked: %v", status, got)
		}
	}
	for _, code := range []FailureCode{FailRedirectRefused, FailTooManyRedirects, FailTooLarge, FailBadEncoding, FailMalformed, FailUnknownFormat, HTTPFailure(503), ""} {
		if Unanswered(code) {
			t.Errorf("%q counts as no answer", code)
		}
	}
}

// An exit is never asked for an address on the LAN it stands on, nor over plain HTTP: not at first, and
// not where the host's redirect sends it, after a first hop the exit made.
func TestAnExitReachesOnlyPublicHosts(t *testing.T) {
	refused := []string{"https://10.0.0.1/x", "https://[::1]/x", "https://127.0.0.1/x", "https://[::ffff:192.168.1.1]/x",
		"https://169.254.169.254/x", "https://localhost/x", "https://LOCALHOST./x", "https://a.localhost/x", "https://intranet/x",
		"https://unifi./x", "http://files.example.com/x", "https://127.1/x", "https://0x7f.0.0.1/x",
		// Names net/http maps to the LAN only after the exit's transport saw them: the guard refuses them.
		"https://foo.\uff4cocalhost/x", "https://\uff11\uff12\uff17.\uff10.\uff10.\uff11/x"}
	for _, location := range refused {
		srv := answering("lan")
		exit := &exitTo{srv: srv}
		code := viaClient(t, failing(syscall.ECONNRESET), exitsOf(exit.dial, exit.dial)).Try(context.Background(), get(location, nil))
		if code != FailNetwork || len(exit.asked()) != 0 {
			t.Errorf("%s at first: code %q, exit asked %v", location, code, exit.asked())
		}
		srv.Close()

		srv = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/hop" {
				http.Redirect(w, r, location, http.StatusFound)
				return
			}
			io.WriteString(w, "lan")
		}))
		exit = &exitTo{srv: srv}
		code = viaClient(t, failing(syscall.ECONNRESET), exitsOf(exit.dial, exit.dial)).Try(context.Background(), get("https://sub.example.com/hop", nil))
		if code != FailRedirectRefused || len(exit.asked()) != 1 {
			t.Errorf("%s after a hop: code %q, exit asked %v", location, code, exit.asked())
		}
		srv.Close()
	}
	for _, host := range []string{"sub.example.com", "1.1.1.1", "2606:4700::1111", "Example.COM.", "a.b.example.com", "1.example.com", "xn--80ak6aa92e.com"} {
		if !ExitHost(host) {
			t.Errorf("%s is refused", host)
		}
	}
	for _, host := range []string{"127.1", "10.1", "192.168.1", "0x7f.0.0.1", "0177.0.0.1", "localhost..", "127.0.0.1..", "a.localhost..", "a..b",
		".example.com", "example.com..", "a.localhost", "intranet", ""} {
		if ExitHost(host) {
			t.Errorf("%q passes", host)
		}
	}
	if _, err := guarded(func(context.Context, string, string) (net.Conn, error) {
		t.Error("the guard dialed")
		return nil, nil
	})(context.Background(), "tcp", "192.168.1.1:443"); !errors.Is(err, errAddressBlocked) {
		t.Errorf("the guard's dial: %v", err)
	}
}

func TestTheDirectWANLeavesTheExitsTime(t *testing.T) {
	srv := answering("servers")
	defer srv.Close()
	exit := &exitTo{srv: srv}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	start := time.Now()
	if code := viaClient(t, blackhole, exitsOf(exit.dial)).Try(ctx, get(secretURL, nil)); code != "" {
		t.Fatalf("code %q", code)
	}
	if took := time.Since(start); took > 2*time.Second {
		t.Fatalf("the blackholed direct WAN took %v of 3s", took)
	}

	// With no exit the direct WAN has the whole time, on its own client, as before exits were.
	for name, exits := range map[string]Exits{"nil": nil, "none": exitsOf()} {
		client := viaClient(t, blackhole, exits)
		ctx, cancel := context.WithTimeout(context.Background(), 600*time.Millisecond)
		start := time.Now()
		code := client.Try(ctx, func(ctx context.Context, c *http.Client) FailureCode {
			if c != client.Direct() {
				t.Errorf("%s: the attempt got another client", name)
			}
			return get(secretURL, nil)(ctx, c)
		})
		cancel()
		if took := time.Since(start); code != FailTimeout || took < 550*time.Millisecond {
			t.Errorf("%s: code %q after %v", name, code, took)
		}
	}
}

func TestABodyThatStallsFallsBack(t *testing.T) {
	release := make(chan struct{})
	stalling := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Length", "32768")
		w.Write(bytes.Repeat([]byte("a"), 16<<10))
		w.(http.Flusher).Flush()
		<-release // A DPI box froze the rest.
	}))
	defer stalling.Close()
	defer close(release) // Before the server's Close, which waits for its handler.
	good := answering(strings.Repeat("b", 32<<10))
	defer good.Close()
	exit := &exitTo{srv: good}
	client := viaClient(t, toServer(stalling), exitsOf(exit.dial))
	client.stall = 300 * time.Millisecond
	var body []byte
	start := time.Now()
	if code := client.Try(context.Background(), get(secretURL, &body)); code != "" || len(body) != 32<<10 || body[0] != 'b' {
		t.Fatalf("code %q, %d bytes", code, len(body))
	}
	if took := time.Since(start); took > 3*time.Second {
		t.Fatalf("the stall took %v to notice", took)
	}

	// Time a reader spends between reads, as on a gate, is no stall.
	slow := viaClient(t, toServer(good), exitsOf(exit.dial))
	slow.stall = 100 * time.Millisecond
	code := slow.Try(context.Background(), func(ctx context.Context, c *http.Client) FailureCode {
		req, _ := http.NewRequestWithContext(ctx, http.MethodGet, secretURL, nil)
		resp, err := c.Do(req)
		if err != nil {
			return TransportFailure(err)
		}
		defer resp.Body.Close()
		time.Sleep(300 * time.Millisecond)
		if _, err := io.ReadAll(resp.Body); err != nil {
			return BodyFailure(err)
		}
		return ""
	})
	if code != "" || len(exit.asked()) != 1 {
		t.Fatalf("a reader that paused: code %q, exits asked %v", code, exit.asked())
	}
}

func TestAStoppedCoreKeepsTheDirectFailure(t *testing.T) {
	srv := answering("servers")
	defer srv.Close()
	for name, exits := range map[string]Exits{"nil": nil, "dead": exitsOf(deadExit), "both dead": exitsOf(deadExit, deadExit)} {
		if code := viaClient(t, failing(errAddressBlocked), exits).Try(context.Background(), get(secretURL, nil)); code != FailAddressBlocked {
			t.Errorf("%s: code %q", name, code)
		}
	}
	alive := &exitTo{srv: srv}
	var body []byte
	if code := viaClient(t, failing(syscall.ECONNRESET), exitsOf(deadExit, alive.dial)).Try(context.Background(), get(secretURL, &body)); code != "" || string(body) != "servers" {
		t.Errorf("the second exit: code %q, body %q", code, body)
	}
	third := &exitTo{srv: srv}
	if code := viaClient(t, failing(syscall.ECONNRESET), exitsOf(deadExit, deadExit, third.dial)).Try(context.Background(), get(secretURL, nil)); code != FailNetwork || len(third.asked()) != 0 {
		t.Errorf("a third exit: code %q, asked %v", code, third.asked())
	}
}

// An exit a fetch got no answer through says so to whoever chose it once the next exit got the host's
// answer. When no path answered, the host may be the one down, so no exit says anything. One that
// answered, and one whose guard refused the host, says nothing.
func TestAnExitThatGaveNoAnswerSaysSo(t *testing.T) {
	srv := answering("servers")
	defer srv.Close()
	var unanswered []int
	told := func(i int, dial Dial) Exit {
		return Exit{Dial: dial, Unanswered: func() { unanswered = append(unanswered, i) }}
	}
	alive := &exitTo{srv: srv}
	client := viaClient(t, failing(syscall.ECONNRESET), func() []Exit { return []Exit{told(1, deadExit), told(2, alive.dial)} })
	if code := client.Try(context.Background(), get(secretURL, nil)); code != "" || !slices.Equal(unanswered, []int{1}) {
		t.Fatalf("code %q, unanswered %v, want the dead first exit alone", code, unanswered)
	}
	unanswered = nil
	client = viaClient(t, failing(syscall.ECONNRESET), func() []Exit { return []Exit{told(1, deadExit), told(2, deadExit)} })
	if code := client.Try(context.Background(), get(secretURL, nil)); code != FailNetwork || len(unanswered) != 0 {
		t.Fatalf("code %q, unanswered %v, want none when no path answered", code, unanswered)
	}
	unanswered = nil
	lan := &exitTo{srv: srv}
	client = viaClient(t, failing(syscall.ECONNRESET), func() []Exit { return []Exit{told(1, lan.dial)} })
	if code := client.Try(context.Background(), get("https://10.0.0.1/x", nil)); code != FailNetwork || len(unanswered) != 0 {
		t.Fatalf("a refused host: code %q, unanswered %v", code, unanswered)
	}
}

func TestACancelledFetchDoesntFallBack(t *testing.T) {
	srv := answering("servers")
	defer srv.Close()
	exit := &exitTo{srv: srv}
	ctx, cancel := context.WithCancel(context.Background())
	time.AfterFunc(100*time.Millisecond, cancel)
	if code := viaClient(t, blackhole, exitsOf(exit.dial)).Try(ctx, get(secretURL, nil)); code != FailTimeout || len(exit.asked()) != 0 {
		t.Fatalf("code %q, exit asked %v", code, exit.asked())
	}
}

func TestTryValueKeepsTheAttemptItsCodeIsOf(t *testing.T) {
	srv := answering("servers")
	defer srv.Close()
	attempt := func(code FailureCode) func(context.Context, *http.Client) (string, FailureCode) {
		n := 0
		return func(context.Context, *http.Client) (string, FailureCode) {
			n++
			if n == 1 {
				return "direct", code
			}
			return "exit", FailNetwork
		}
	}
	client := viaClient(t, toServer(srv), exitsOf(deadExit))
	if v, code := TryValue(context.Background(), client, attempt(FailTimeout)); v != "direct" || code != FailTimeout {
		t.Errorf("no exit answered: %q %q", v, code)
	}
	answered := func(context.Context, *http.Client) (string, FailureCode) { return "x", HTTPFailure(404) }
	if v, code := TryValue(context.Background(), client, answered); v != "x" || code != HTTPFailure(404) {
		t.Errorf("answered: %q %q", v, code)
	}
}

// Nothing of a fallback, logged or returned, names the location's path or query.
func TestAFallbackSaysNothingOfTheLocation(t *testing.T) {
	var logged bytes.Buffer
	log.SetOutput(&logged)
	defer log.SetOutput(io.Discard)
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusForbidden) }))
	defer srv.Close()
	exit := &exitTo{srv: srv}
	var codes []FailureCode
	for _, exits := range []Exits{exitsOf(exit.dial), exitsOf(deadExit), nil} {
		codes = append(codes, viaClient(t, failing(syscall.ECONNRESET), exits).Try(context.Background(), get(secretURL, nil)))
	}
	if codes[0] != HTTPFailure(403) || codes[1] != FailNetwork || !strings.Contains(logged.String(), "exit 1") {
		t.Fatalf("codes %v, log %q", codes, logged.String())
	}
	for _, said := range append([]string{logged.String()}, string(codes[0]), string(codes[1])) {
		if strings.Contains(said, "secret-token") || strings.Contains(said, "k=v") || strings.Contains(said, "sub.example.com") {
			t.Errorf("%q names the location", said)
		}
	}
}

func TestPublicAddrTakesNoZone(t *testing.T) {
	if PublicAddr(netip.MustParseAddr("fe80::1%eth0")) || !PublicAddr(netip.MustParseAddr("::ffff:1.1.1.1")) {
		t.Error("PublicAddr")
	}
}

// Each request of an attempt waits its own head for an answer, as a profile's bundle after the profile,
// and one the direct WAN blackholes falls back while the fetch has time.
func TestEachRequestOfAnAttemptHasAHeadOfItsOwn(t *testing.T) {
	srv := answering("ok")
	defer srv.Close()
	exit := &exitTo{srv: srv}
	reach := toServer(srv)
	direct := func(ctx context.Context, network, address string) (net.Conn, error) {
		if strings.HasPrefix(address, "bundles.") {
			return blackhole(ctx, network, address)
		}
		return reach(ctx, network, address)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	start := time.Now()
	code := viaClient(t, direct, exitsOf(exit.dial)).Try(ctx, func(ctx context.Context, c *http.Client) FailureCode {
		if code := get("https://profile.example.com/p", nil)(ctx, c); code != "" {
			return code
		}
		return get("https://bundles.example.com/b", nil)(ctx, c)
	})
	if took := time.Since(start); code != "" || took > 3*time.Second {
		t.Fatalf("code %q after %v", code, took)
	}
	if got := exit.asked(); len(got) != 2 || got[1] != "bundles.example.com:443" {
		t.Fatalf("the exit was asked %v", got)
	}
}

// readBody is an attempt that reads a 200's body as the fetchers do, within bounds and through gzip.
func readBody(location string, body *[]byte) func(context.Context, *http.Client) FailureCode {
	return func(ctx context.Context, client *http.Client) FailureCode {
		req, _ := http.NewRequestWithContext(ctx, http.MethodGet, location, nil)
		resp, err := client.Do(req)
		if err != nil {
			return TransportFailure(err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			return HTTPFailure(resp.StatusCode)
		}
		got, code := ReadBody(resp, 1<<20, 1<<20)
		if body != nil {
			*body = got
		}
		return code
	}
}

func gzipped(t *testing.T, data []byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	if _, err := gz.Write(data); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

// A body the connection closed before its length is the network's, and falls back; a gzip stream cut
// short inside a body that came whole is the host's bad encoding, and doesn't.
func TestATruncatedBodyIsTheWiresAndABrokenGzipTheHosts(t *testing.T) {
	cut := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Length", "32768")
		w.Write(bytes.Repeat([]byte("a"), 16<<10))
		w.(http.Flusher).Flush()
		panic(http.ErrAbortHandler) // The connection closes 16 KiB short.
	}))
	defer cut.Close()
	whole := gzipped(t, bytes.Repeat([]byte("b"), 32<<10))
	gzipCut := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Encoding", "gzip")
		w.Write(whole[:len(whole)/2])
	}))
	defer gzipCut.Close()
	good := answering(strings.Repeat("c", 32<<10))
	defer good.Close()

	exit := &exitTo{srv: good}
	client := viaClient(t, toServer(cut), exitsOf(exit.dial))
	if code := client.run(context.Background(), client.direct, time.Second, nil, readBody(secretURL, nil)); code != FailNetwork {
		t.Fatalf("a cut body alone: %q", code)
	}
	var body []byte
	if code := client.Try(context.Background(), readBody(secretURL, &body)); code != "" || len(body) != 32<<10 || body[0] != 'c' {
		t.Fatalf("a cut body: code %q, %d bytes", code, len(body))
	}

	exit = &exitTo{srv: good}
	if code := viaClient(t, toServer(gzipCut), exitsOf(exit.dial)).Try(context.Background(), readBody(secretURL, nil)); code != FailBadEncoding || len(exit.asked()) != 0 {
		t.Fatalf("a cut gzip stream: code %q, exit asked %v", code, exit.asked())
	}
}

// Headers that never come, and a gzip body that stalls, read FailTimeout in the attempt's own value too,
// which is what a fetcher keeps when no exit answers.
func TestNoAnswerIsATimeoutInTheAttemptsValue(t *testing.T) {
	release := make(chan struct{})
	hung := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { <-release }))
	defer hung.Close()
	whole := gzipped(t, bytes.Repeat([]byte("d"), 64<<10))
	stalling := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Encoding", "gzip")
		w.Header().Set("Content-Length", strconv.Itoa(len(whole)))
		w.Write(whole[:len(whole)/2])
		w.(http.Flusher).Flush()
		<-release
	}))
	defer stalling.Close()
	defer close(release)
	attempt := func(ctx context.Context, c *http.Client) (FailureCode, FailureCode) {
		code := readBody(secretURL, nil)(ctx, c)
		return code, code
	}
	for name, srv := range map[string]*httptest.Server{"headers": hung, "gzip body": stalling} {
		client := viaClient(t, toServer(srv), exitsOf(deadExit, deadExit))
		client.stall = 300 * time.Millisecond
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		v, code := TryValue(ctx, client, attempt)
		cancel()
		if v != FailTimeout || code != FailTimeout {
			t.Errorf("%s: value %q, code %q", name, v, code)
		}
	}
}
