package fetch

import (
	"bytes"
	"compress/gzip"
	"crypto/tls"
	"crypto/x509"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
	"time"
)

// testClient is NewClient's, but reaches the loopback address httptest listens on and trusts its
// certificate.
func testClient(t *testing.T) *http.Client {
	t.Helper()
	c := (&web{resolver: net.DefaultResolver, allow: func(netip.Addr) bool { return true }, redirects: DefaultRedirects}).client(5 * time.Second)
	c.Transport.(*http.Transport).TLSClientConfig = &tls.Config{RootCAs: testRoots}
	return c
}

// testRoots trusts the one certificate every httptest TLS server serves.
var testRoots = func() *x509.CertPool {
	srv := httptest.NewTLSServer(http.NotFoundHandler())
	defer srv.Close()
	pool := x509.NewCertPool()
	pool.AddCert(srv.Certificate())
	return pool
}()

func TestPublicAddrRefusesWhatIsNotPublic(t *testing.T) {
	for _, a := range []string{"127.0.0.1", "10.0.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1", "0.0.0.0", "224.0.0.1"} {
		if publicAddr(netip.MustParseAddr(a).Unmap()) {
			t.Errorf("%s counts as public", a)
		}
	}
	if !publicAddr(netip.MustParseAddr("1.1.1.1")) || !publicAddr(netip.MustParseAddr("2606:4700::1111")) {
		t.Error("public addresses refused")
	}
}

func TestPublicAddrChecksEmbeddedIPv4(t *testing.T) {
	for _, a := range []string{"64:ff9b::7f00:1", "64:ff9b::a9fe:a9fe", "64:ff9b::c0a8:101", "2002:7f00:1::1", "2002:c0a8:101::1", "2002:a9fe:a9fe::",
		"2001:0:4136:e378:8000:63bf:80ff:fffe", // Teredo for client 127.0.0.1.
	} {
		if publicAddr(netip.MustParseAddr(a)) {
			t.Errorf("%s embeds a non-public IPv4 but counts as public", a)
		}
	}
	for _, a := range []string{"64:ff9b::101:101", "2002:101:101::1", "2001:0:4136:e378:8000:63bf:fefe:fefe"} {
		if !publicAddr(netip.MustParseAddr(a)) {
			t.Errorf("%s embeds 1.1.1.1 but is refused", a)
		}
	}
}

func TestTheClientRefusesALoopbackHost(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Error("a loopback server was reached")
	}))
	defer srv.Close()
	_, err := NewClient(0, 5*time.Second, nil).Direct().Get(srv.URL + "/s3cret-token")
	if code := TransportFailure(err); code != FailAddressBlocked {
		t.Fatalf("code = %s, want %s", code, FailAddressBlocked)
	}
}

// A redirect never carries the secret location as a Referer, on the same origin or off it, and one
// off the origin drops the device headers and validators.
func TestRedirectsSendNoRefererAndLeaveTheOriginsHeaders(t *testing.T) {
	var target http.Header
	other := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { target = r.Header.Clone() }))
	defer other.Close()
	var hop http.Header
	origin := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/hop":
			hop = r.Header.Clone()
			http.Redirect(w, r, other.URL+"/moved", http.StatusFound)
		default:
			http.Redirect(w, r, "/hop", http.StatusFound)
		}
	}))
	defer origin.Close()
	req, _ := http.NewRequest(http.MethodGet, origin.URL+"/sub/secret-token?key=hunter2", nil)
	req.Header.Set("X-Hwid", "hwid-123")
	req.Header.Set("If-None-Match", `"v1"`)
	resp, err := testClient(t).Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if hop == nil || hop.Get("Referer") != "" || hop.Get("X-Hwid") != "hwid-123" {
		t.Fatalf("same-origin hop headers = %v, want the device header and no Referer", hop)
	}
	if target == nil || target.Get("Referer") != "" || target.Get("X-Hwid") != "" || target.Get("If-None-Match") != "" {
		t.Fatalf("cross-origin headers = %v, want no Referer, device header, or validator", target)
	}
}

func TestRedirectsStayOnHTTPSWithinTheBound(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("/loop", func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, "/loop", http.StatusFound) })
	mux.HandleFunc("/plain", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "http://files.example.net/source", http.StatusFound)
	})
	mux.HandleFunc("/userinfo", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "https://user:pass@files.example.net/source", http.StatusFound)
	})
	srv := httptest.NewTLSServer(mux)
	defer srv.Close()
	for path, want := range map[string]FailureCode{"/loop": FailTooManyRedirects, "/plain": FailRedirectRefused, "/userinfo": FailRedirectRefused} {
		_, err := testClient(t).Get(srv.URL + path)
		if code := TransportFailure(err); code != want {
			t.Errorf("%s: code = %s, want %s", path, code, want)
		}
	}
}

func TestOpenBodyBoundsEachSideOfTheDecoding(t *testing.T) {
	text := strings.Repeat("a", 4096)
	var gz bytes.Buffer
	zw := gzip.NewWriter(&gz)
	zw.Write([]byte(text))
	zw.Close()
	answer := func(body []byte, encoding string) *http.Response {
		return &http.Response{ContentLength: -1, Header: http.Header{"Content-Encoding": {encoding}}, Body: io.NopCloser(bytes.NewReader(body))}
	}
	for _, c := range []struct {
		name                string
		resp                *http.Response
		compressed, decoded int64
		want                FailureCode
	}{
		{"within", answer(gz.Bytes(), "gzip"), 4096, 4096, ""},
		{"decoded past", answer(gz.Bytes(), "gzip"), 4096, 4095, FailTooLarge},
		{"compressed past", answer([]byte(text), ""), 4095, 8192, FailTooLarge},
		{"declared past", &http.Response{ContentLength: 10, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(""))}, 9, 9, FailTooLarge},
		{"unknown encoding", answer([]byte(text), "br"), 8192, 8192, FailBadEncoding},
		{"broken gzip", answer(gz.Bytes()[:len(gz.Bytes())-4], "gzip"), 8192, 8192, FailBadEncoding},
	} {
		body, code := ReadBody(c.resp, c.compressed, c.decoded)
		if code != c.want || (code == "" && string(body) != text) {
			t.Errorf("%s: code = %q, want %q", c.name, code, c.want)
		}
	}
}
