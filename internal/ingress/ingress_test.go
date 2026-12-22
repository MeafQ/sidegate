package ingress

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httptrace"
	"net/netip"
	"net/url"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"sidegate/internal/domain"
)

func basic(user, pass string) string {
	return "Basic " + base64.StdEncoding.EncodeToString([]byte(user+":"+pass))
}

func TestHTTPConnect(t *testing.T) {
	core := newCore()
	core.route("tcp", "svc.test:443", echoTCP(t))
	in := proxyIngress()
	in.Username = "ann"
	l := openTest(t, newLoopback().host(), in, "s3cret", core.dial)

	c := dialTCP(t, tcpAddr(l))
	// The first tunnel bytes ride in the same write as the request head.
	io.WriteString(c, "CONNECT svc.test:443 HTTP/1.1\r\nHost: svc.test:443\r\nProxy-Authorization: "+basic("ann", "s3cret")+"\r\n\r\nhello")
	br := bufio.NewReader(c)
	mustRead(t, br, "HTTP/1.1 200 Connection established\r\n\r\nhello")
	io.WriteString(c, "more")
	mustRead(t, br, "more")
	if got := core.Calls(); len(got) != 1 || got[0] != "tcp svc.test:443" {
		t.Fatalf("dials %v", got)
	}
}

func TestHTTPProxyAuth(t *testing.T) {
	core := newCore()
	core.route("tcp", "svc.test:443", echoTCP(t))
	in := proxyIngress()
	in.Username = "ann"
	l := openTest(t, newLoopback().host(), in, "s3cret", core.dial)

	for _, auth := range []string{"", basic("ann", "wrong"), basic("bob", "s3cret"), "Bearer s3cret"} {
		c := dialTCP(t, tcpAddr(l))
		head := "CONNECT svc.test:443 HTTP/1.1\r\nHost: svc.test:443\r\n"
		if auth != "" {
			head += "Proxy-Authorization: " + auth + "\r\n"
		}
		io.WriteString(c, head+"\r\n")
		resp, err := http.ReadResponse(bufio.NewReader(c), nil)
		if err != nil {
			t.Fatal(err)
		}
		if resp.StatusCode != http.StatusProxyAuthRequired || resp.Header.Get("Proxy-Authenticate") == "" {
			t.Fatalf("auth %q: status %d, headers %v", auth, resp.StatusCode, resp.Header)
		}
		raw, _ := io.ReadAll(c)
		if bytes.Contains(raw, []byte("s3cret")) {
			t.Fatal("a refusal echoed the credential")
		}
	}
	if calls := core.Calls(); len(calls) != 0 {
		t.Fatalf("refused requests dialed %v", calls)
	}
}

// originRecord is what the origin server saw of one request.
type originRecord struct {
	method, uri, host string
	header            http.Header
	body              string
	chunked           bool
}

func TestHTTPForward(t *testing.T) {
	var mu sync.Mutex
	var seen []originRecord
	origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		mu.Lock()
		seen = append(seen, originRecord{r.Method, r.RequestURI, r.Host, r.Header.Clone(), string(body), len(r.TransferEncoding) > 0})
		mu.Unlock()
		w.Header().Set("X-Origin", "yes")
		w.WriteHeader(http.StatusCreated)
		io.WriteString(w, "got "+string(body))
	}))
	t.Cleanup(origin.Close)
	core := newCore()
	core.route("tcp", "origin.test:80", origin.Listener.Addr().String())
	in := proxyIngress()
	in.Username = "ann"
	l := openTest(t, newLoopback().host(), in, "s3cret", core.dial)

	proxy := &url.URL{Scheme: "http", User: url.UserPassword("ann", "s3cret"), Host: tcpAddr(l)}
	client := &http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(proxy), ExpectContinueTimeout: 5 * time.Second}, Timeout: 5 * time.Second}
	t.Cleanup(client.CloseIdleConnections)

	var reused []bool
	trace := &httptrace.ClientTrace{GotConn: func(i httptrace.GotConnInfo) { reused = append(reused, i.Reused) }}
	send := func(body io.Reader, length int64, expect bool) *http.Response {
		req, _ := http.NewRequestWithContext(httptrace.WithClientTrace(context.Background(), trace), http.MethodPost, "http://origin.test/path?q=1", body)
		req.ContentLength = length
		req.Header.Set("Authorization", "Bearer origin-token")
		req.Header.Set("Connection", "X-Hop")
		req.Header.Set("X-Hop", "secret")
		if expect {
			req.Header.Set("Expect", "100-continue")
		}
		resp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		return resp
	}

	resp := send(strings.NewReader("payload"), 7, true)
	got, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusCreated || string(got) != "got payload" || resp.Header.Get("X-Origin") != "yes" {
		t.Fatalf("response %d %q %v", resp.StatusCode, got, resp.Header)
	}
	// A body of unknown length goes chunked, on the same client connection.
	resp = send(io.MultiReader(strings.NewReader("chunk-"), strings.NewReader("body")), -1, false)
	got, _ = io.ReadAll(resp.Body)
	resp.Body.Close()
	if string(got) != "got chunk-body" {
		t.Fatalf("chunked response %q", got)
	}
	if len(reused) != 2 || !reused[1] {
		t.Fatalf("client connection reuse %v", reused)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(seen) != 2 {
		t.Fatalf("origin saw %d requests", len(seen))
	}
	for i, r := range seen {
		if r.method != http.MethodPost || r.uri != "/path?q=1" || r.host != "origin.test" {
			t.Fatalf("request %d: %s %s host %s", i, r.method, r.uri, r.host)
		}
		if r.header.Get("Proxy-Authorization") != "" || r.header.Get("X-Hop") != "" || r.header.Get("Proxy-Connection") != "" {
			t.Fatalf("request %d leaked hop headers: %v", i, r.header)
		}
		if r.header.Get("Authorization") != "Bearer origin-token" || r.header.Get("User-Agent") == "" {
			t.Fatalf("request %d lost end-to-end headers: %v", i, r.header)
		}
	}
	if seen[0].body != "payload" || seen[1].body != "chunk-body" || !seen[1].chunked {
		t.Fatalf("bodies %q chunked=%v, %q", seen[0].body, seen[1].chunked, seen[1].body)
	}
	if calls := core.Calls(); len(calls) != 2 || calls[0] != "tcp origin.test:80" {
		t.Fatalf("dials %v", calls)
	}
}

// A final response before the client sends an Expect: 100-continue body must
// close the client connection cleanly without waiting for the unsent body.
func TestHTTPForwardRejectedContinue(t *testing.T) {
	origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
	}))
	t.Cleanup(origin.Close)
	core := newCore()
	core.route("tcp", "origin.test:80", origin.Listener.Addr().String())
	l := openTest(t, newLoopback().host(), proxyIngress(), "", core.dial)

	c := dialTCP(t, tcpAddr(l))
	io.WriteString(c, "POST http://origin.test/upload HTTP/1.1\r\nHost: origin.test\r\nExpect: 100-continue\r\nContent-Length: 1024\r\n\r\n")
	resp, err := http.ReadResponse(bufio.NewReader(c), nil)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized || !resp.Close {
		t.Fatalf("status=%d close=%v", resp.StatusCode, resp.Close)
	}
	expectEOF(t, c)
}

// A raw origin answers with hop headers and a body that ends at close.
func TestHTTPForwardRawOrigin(t *testing.T) {
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	heads := make(chan *http.Request, 1)
	go func() {
		c, err := ln.Accept()
		if err != nil {
			return
		}
		defer c.Close()
		req, err := http.ReadRequest(bufio.NewReader(c))
		if err != nil {
			return
		}
		heads <- req
		io.WriteString(c, "HTTP/1.1 200 OK\r\nConnection: X-Origin-Hop\r\nX-Origin-Hop: drop\r\nKeep-Alive: timeout=5\r\nX-End: keep\r\n\r\nuntil close")
	}()
	core := newCore()
	core.route("tcp", "origin.test:8080", ln.Addr().String())
	l := openTest(t, newLoopback().host(), proxyIngress(), "", core.dial)

	c := dialTCP(t, tcpAddr(l))
	io.WriteString(c, "GET http://origin.test:8080/x HTTP/1.1\r\nHost: origin.test:8080\r\nProxy-Connection: keep-alive\r\n\r\n")
	resp, err := http.ReadResponse(bufio.NewReader(c), nil)
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("response %v, %v", resp, err)
	}
	body, err := io.ReadAll(resp.Body)
	if err != nil || string(body) != "until close" {
		t.Fatalf("body %q, %v", body, err)
	}
	if resp.Header.Get("X-Origin-Hop") != "" || resp.Header.Get("Keep-Alive") != "" || resp.Header.Get("X-End") != "keep" || !resp.Close {
		t.Fatalf("response headers %v close=%v", resp.Header, resp.Close)
	}
	req := <-heads
	if ua := req.Header.Values("User-Agent"); len(ua) != 0 || req.Header.Get("Proxy-Connection") != "" || req.RequestURI != "/x" {
		t.Fatalf("origin saw %s %v", req.RequestURI, req.Header)
	}
	expectEOF(t, c)
}

func TestHTTPRejectsOriginForm(t *testing.T) {
	core := newCore()
	l := openTest(t, newLoopback().host(), proxyIngress(), "", core.dial)
	for _, req := range []string{
		"GET / HTTP/1.1\r\nHost: origin.test\r\n\r\n",
		"GET https://origin.test/ HTTP/1.1\r\nHost: origin.test\r\n\r\n",
		"CONNECT origin.test HTTP/1.1\r\nHost: origin.test\r\n\r\n",
	} {
		c := dialTCP(t, tcpAddr(l))
		io.WriteString(c, req)
		resp, err := http.ReadResponse(bufio.NewReader(c), nil)
		if err != nil || resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("%q: %v, %v", req, resp, err)
		}
	}
	if calls := core.Calls(); len(calls) != 0 {
		t.Fatalf("dials %v", calls)
	}
}

func TestSOCKSConnect(t *testing.T) {
	core := newCore()
	core.route("tcp", "svc.test:443", echoTCP(t))
	core.route("tcp", "10.1.2.3:22", echoTCP(t))
	in := proxyIngress()
	in.Username = "ann"
	l := openTest(t, newLoopback().host(), in, "s3cret", core.dial)

	c := dialTCP(t, tcpAddr(l))
	if st := socksGreet(t, c, "ann", "s3cret"); st != 0 {
		t.Fatalf("auth status %d", st)
	}
	c.Write(socksDomain(cmdConnect, "svc.test", 443))
	if rep, _ := socksReply(t, c); rep != repOK {
		t.Fatalf("connect rep %d", rep)
	}
	io.WriteString(c, "ping")
	mustRead(t, c, "ping")

	c = dialTCP(t, tcpAddr(l))
	socksGreet(t, c, "ann", "s3cret")
	c.Write([]byte{5, cmdConnect, 0, atypIPv4, 10, 1, 2, 3, 0, 22})
	if rep, _ := socksReply(t, c); rep != repOK {
		t.Fatalf("connect rep %d", rep)
	}
	io.WriteString(c, "ssh")
	mustRead(t, c, "ssh")

	// A refused upstream is a refused reply, not a hang.
	c = dialTCP(t, tcpAddr(l))
	socksGreet(t, c, "ann", "s3cret")
	c.Write(socksDomain(cmdConnect, "nowhere.test", 443))
	if rep, _ := socksReply(t, c); rep == repOK {
		t.Fatal("unroutable target connected")
	}
	// BIND isn't served.
	c = dialTCP(t, tcpAddr(l))
	socksGreet(t, c, "ann", "s3cret")
	c.Write(socksDomain(2, "svc.test", 443))
	if rep, _ := socksReply(t, c); rep != repCommand {
		t.Fatalf("bind rep %d", rep)
	}
}

func TestSOCKSAuth(t *testing.T) {
	core := newCore()
	in := proxyIngress()
	in.Username = "ann"
	l := openTest(t, newLoopback().host(), in, "s3cret", core.dial)

	c := dialTCP(t, tcpAddr(l))
	if st := socksGreet(t, c, "ann", "wrong"); st != 1 {
		t.Fatalf("wrong password status %d", st)
	}
	expectEOF(t, c)

	// A client that offers only no-auth is refused.
	c = dialTCP(t, tcpAddr(l))
	c.Write([]byte{5, 1, 0})
	mustRead(t, c, "\x05\xff")
	expectEOF(t, c)

	// Without credentials a password-only client is refused too.
	open := openTest(t, newLoopback().host(), proxyIngress(), "", core.dial)
	c = dialTCP(t, tcpAddr(open))
	c.Write([]byte{5, 1, 2})
	mustRead(t, c, "\x05\xff")
	if calls := core.Calls(); len(calls) != 0 {
		t.Fatalf("dials %v", calls)
	}
}

// associate opens an authenticated UDP association naming from as the client's address.
func associate(t *testing.T, l *Listener, from netip.AddrPort) (net.Conn, netip.AddrPort) {
	t.Helper()
	c := dialTCP(t, tcpAddr(l))
	c.SetDeadline(time.Time{})
	if st := socksGreet(t, c, "ann", "s3cret"); st != 0 {
		t.Fatalf("auth status %d", st)
	}
	ip := from.Addr().As4()
	req := []byte{5, cmdAssociate, 0, atypIPv4, ip[0], ip[1], ip[2], ip[3], 0, 0}
	req[8], req[9] = byte(from.Port()>>8), byte(from.Port())
	c.Write(req)
	rep, bound := socksReply(t, c)
	if rep != repOK {
		t.Fatalf("associate rep %d", rep)
	}
	return c, bound
}

func TestSOCKSUDPAssociate(t *testing.T) {
	core := newCore()
	core.route("udp", "dns.test:53", echoUDP(t))
	core.route("udp", "other.test:53", echoUDP(t))
	core.route("udp", "10.9.9.9:123", echoUDP(t))
	in := proxyIngress()
	in.Username = "ann"
	in.UDP = true
	l := openTest(t, newLoopback().host(), in, "s3cret", core.dial)

	control, bound := associate(t, l, netip.MustParseAddrPort("0.0.0.0:0"))
	if bound.Addr() != localhost || bound.Port() == 0 || bound.Port() == uint16(l.bridges["test0"].tcp.Addr().(*net.TCPAddr).Port) {
		t.Fatalf("bound %v", bound)
	}
	to := net.UDPAddrFromAddrPort(bound)
	a, b := listenUDP(t), listenUDP(t)

	// The first datagram pins the client's port; the target may be a domain.
	a.WriteToUDP(datagram("dns.test", 53, "ping"), to)
	got, ok := readDatagram(t, a, 3*time.Second)
	if !ok || !bytes.Equal(got, datagram("dns.test", 53, "echo:ping")) {
		t.Fatalf("reply %q", got)
	}
	ipTarget := []byte{0, 0, 0, atypIPv4, 10, 9, 9, 9, 0, 123}
	a.WriteToUDP(append(ipTarget, "time"...), to)
	if got, ok := readDatagram(t, a, 3*time.Second); !ok || !bytes.Equal(got, append(ipTarget, "echo:time"...)) {
		t.Fatalf("ip reply %q", got)
	}

	// Another port on the same host is not the client.
	b.WriteToUDP(datagram("other.test", 53, "spoof"), to)
	if got, ok := readDatagram(t, b, 300*time.Millisecond); ok {
		t.Fatalf("spoofed source got %q", got)
	}
	// Fragments and malformed headers are dropped.
	a.WriteToUDP([]byte{0, 0, 1, 3, 8, 'd', 'n', 's', '.', 't', 'e', 's', 't', 0, 53, 'x'}, to)
	a.WriteToUDP([]byte{0, 0, 0, 3, 200, 'x'}, to)
	if got, ok := readDatagram(t, a, 300*time.Millisecond); ok {
		t.Fatalf("dropped datagram answered %q", got)
	}
	if n := core.count("udp other.test:53"); n != 0 {
		t.Fatalf("spoofed datagram dialed %d times", n)
	}
	if n := core.count("udp dns.test:53"); n != 1 {
		t.Fatalf("one target dialed %d times", n)
	}

	// Closing the control connection ends the association and its upstream flows.
	upstreams := core.upstreams()
	control.Close()
	for _, done := range upstreams {
		waitClosed(t, done)
	}
	a.WriteToUDP(datagram("dns.test", 53, "late"), to)
	if got, ok := readDatagram(t, a, 300*time.Millisecond); ok {
		t.Fatalf("closed association answered %q", got)
	}
	if n := core.count("udp dns.test:53"); n != 1 {
		t.Fatalf("closed association dialed again: %d", n)
	}
}

func TestSOCKSUDPNamedPort(t *testing.T) {
	core := newCore()
	core.route("udp", "dns.test:53", echoUDP(t))
	in := proxyIngress()
	in.Username = "ann"
	in.UDP = true
	l := openTest(t, newLoopback().host(), in, "s3cret", core.dial)
	a, b := listenUDP(t), listenUDP(t)
	_, bound := associate(t, l, a.LocalAddr().(*net.UDPAddr).AddrPort())
	to := net.UDPAddrFromAddrPort(bound)

	// b sends first, but the client named a's port.
	b.WriteToUDP(datagram("dns.test", 53, "spoof"), to)
	if got, ok := readDatagram(t, b, 300*time.Millisecond); ok {
		t.Fatalf("unnamed port got %q", got)
	}
	a.WriteToUDP(datagram("dns.test", 53, "ping"), to)
	if got, ok := readDatagram(t, a, 3*time.Second); !ok || !bytes.Equal(got, datagram("dns.test", 53, "echo:ping")) {
		t.Fatalf("reply %q", got)
	}

	// An association can't name another host.
	c := dialTCP(t, tcpAddr(l))
	socksGreet(t, c, "ann", "s3cret")
	c.Write([]byte{5, cmdAssociate, 0, atypIPv4, 192, 0, 2, 1, 0, 53})
	if rep, _ := socksReply(t, c); rep != repNotAllowed {
		t.Fatalf("foreign association rep %d", rep)
	}
}

func TestSOCKSUDPDisabled(t *testing.T) {
	in := proxyIngress()
	l := openTest(t, newLoopback().host(), in, "", newCore().dial)
	c := dialTCP(t, tcpAddr(l))
	socksGreet(t, c, "", "")
	c.Write([]byte{5, cmdAssociate, 0, atypIPv4, 0, 0, 0, 0, 0, 0})
	if rep, _ := socksReply(t, c); rep != repCommand {
		t.Fatalf("rep %d", rep)
	}
}

func TestSOCKSUDPBounds(t *testing.T) {
	core := newCore()
	for _, target := range []string{"a.test:53", "b.test:53", "c.test:53"} {
		core.route("udp", target, echoUDP(t))
	}
	in := proxyIngress()
	in.Username = "ann"
	in.UDP = true
	h := newLoopback().host()
	h.lim.udpFlows = 2
	h.lim.udpIdle = 300 * time.Millisecond
	l := openTest(t, h, in, "s3cret", core.dial)
	a := listenUDP(t)
	_, bound := associate(t, l, netip.MustParseAddrPort("0.0.0.0:0"))
	to := net.UDPAddrFromAddrPort(bound)

	for _, host := range []string{"a.test", "b.test", "c.test"} {
		a.WriteToUDP(datagram(host, 53, "x"), to)
	}
	replies := 0
	for {
		if _, ok := readDatagram(t, a, 500*time.Millisecond); !ok {
			break
		}
		replies++
	}
	if replies != 2 || core.count("udp c.test:53") != 0 {
		t.Fatalf("%d replies, dials %v", replies, core.Calls())
	}
	// Idle flows close and free their places.
	for _, done := range core.upstreams() {
		waitClosed(t, done)
	}
	a.WriteToUDP(datagram("c.test", 53, "y"), to)
	if got, ok := readDatagram(t, a, 3*time.Second); !ok || !bytes.Equal(got, datagram("c.test", 53, "echo:y")) {
		t.Fatalf("after idle %q", got)
	}
}

func TestAllowlist(t *testing.T) {
	core := newCore()
	core.route("tcp", "svc.test:443", echoTCP(t))
	core.route("tcp", "svc.test:7000", echoTCP(t))
	core.route("udp", "svc.test:7000", echoUDP(t))
	lo := newLoopback()

	in := proxyIngress()
	in.Allow = "10.0.0.0/8"
	denied := openTest(t, lo.host(), in, "", core.dial)
	c := dialTCP(t, tcpAddr(denied))
	c.Write([]byte{5, 1, 0})
	expectEOF(t, c)

	fwd := forwardIngress("tcp,udp")
	fwd.Allow = "10.0.0.0/8,192.168.0.0/16"
	deniedFwd := openTest(t, lo.host(), fwd, "", core.dial)
	expectEOF(t, dialTCP(t, tcpAddr(deniedFwd)))
	u := listenUDP(t)
	u.WriteToUDP([]byte("x"), deniedFwd.bridges["test0"].udp.LocalAddr().(*net.UDPAddr))
	if got, ok := readDatagram(t, u, 300*time.Millisecond); ok {
		t.Fatalf("denied peer got %q", got)
	}
	if calls := core.Calls(); len(calls) != 0 {
		t.Fatalf("denied sources dialed %v", calls)
	}

	in.Allow = "10.0.0.0/8,127.0.0.0/8"
	allowed := openTest(t, lo.host(), in, "", core.dial)
	c = dialTCP(t, tcpAddr(allowed))
	socksGreet(t, c, "", "")
	c.Write(socksDomain(cmdConnect, "svc.test", 443))
	if rep, _ := socksReply(t, c); rep != repOK {
		t.Fatalf("allowed rep %d", rep)
	}

	// Empty means the interface's own network.
	in.Allow = ""
	subnet := openTest(t, lo.host(), in, "", core.dial)
	c = dialTCP(t, tcpAddr(subnet))
	socksGreet(t, c, "", "")

	for _, bad := range []string{"127.0.0.1/8", "10.0.0.0/8,", "::/0", "10.0.0.0/8, 127.0.0.0/8", "nonsense"} {
		in.Allow = bad
		if _, err := open(in, domain.Secret{}, core.dial, lo.host()); !errors.Is(err, ErrInvalid) {
			t.Fatalf("allow %q: %v", bad, err)
		}
	}
}

func TestForward(t *testing.T) {
	core := newCore()
	core.route("tcp", "svc.test:7000", echoTCP(t))
	core.route("udp", "svc.test:7000", echoUDP(t))
	l := openTest(t, newLoopback().host(), forwardIngress("tcp,udp"), "", core.dial)
	if l.bridges["test0"].udp.LocalAddr().(*net.UDPAddr).Port != l.bridges["test0"].tcp.Addr().(*net.TCPAddr).Port {
		t.Fatal("tcp and udp listen on different ports")
	}

	c := dialTCP(t, tcpAddr(l))
	io.WriteString(c, "tcp-data")
	mustRead(t, c, "tcp-data")
	// A half-close reaches the target, and its answer still comes back.
	c.(*net.TCPConn).CloseWrite()
	if rest, err := io.ReadAll(c); err != nil || len(rest) != 0 {
		t.Fatalf("after half-close %q, %v", rest, err)
	}

	to := l.bridges["test0"].udp.LocalAddr().(*net.UDPAddr)
	a, b := listenUDP(t), listenUDP(t)
	for range 2 {
		a.WriteToUDP([]byte("from-a"), to)
		b.WriteToUDP([]byte("from-b"), to)
		if got, ok := readDatagram(t, a, 3*time.Second); !ok || string(got) != "echo:from-a" {
			t.Fatalf("a got %q", got)
		}
		if got, ok := readDatagram(t, b, 3*time.Second); !ok || string(got) != "echo:from-b" {
			t.Fatalf("b got %q", got)
		}
	}
	if n := core.count("udp svc.test:7000"); n != 2 {
		t.Fatalf("one flow per peer: %d dials", n)
	}

	udpOnly := openTest(t, newLoopback().host(), forwardIngress("udp"), "", core.dial)
	if udpOnly.bridges["test0"].tcp != nil {
		t.Fatal("udp forward listens on tcp")
	}
	tcpOnly := openTest(t, newLoopback().host(), forwardIngress("tcp"), "", core.dial)
	if tcpOnly.bridges["test0"].udp != nil {
		t.Fatal("tcp forward listens on udp")
	}
}

func TestForwardUDPPeerBound(t *testing.T) {
	core := newCore()
	core.route("udp", "svc.test:7000", echoUDP(t))
	h := newLoopback().host()
	h.lim.udpPeers = 1
	var drops dropCounts
	l, err := openOn(drops.events(), forwardIngress("udp"), domain.Secret{}, core.dial, h)
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	to := l.bridges["test0"].udp.LocalAddr().(*net.UDPAddr)
	a, b := listenUDP(t), listenUDP(t)
	a.WriteToUDP([]byte("a"), to)
	if _, ok := readDatagram(t, a, 3*time.Second); !ok {
		t.Fatal("first peer unanswered")
	}
	b.WriteToUDP([]byte("b"), to)
	if got, ok := readDatagram(t, b, 300*time.Millisecond); ok {
		t.Fatalf("peer over the bound got %q", got)
	}
	drops.expect(t, map[string]int{"test: UDP datagrams": 1})
}

func TestCloseCancelsPendingDial(t *testing.T) {
	core := newCore()
	started := make(chan struct{})
	cause := make(chan error, 1)
	core.hook = func(ctx context.Context, _, _ string) error {
		close(started)
		<-ctx.Done()
		cause <- ctx.Err()
		return ctx.Err()
	}
	l, err := open(proxyIngress(), domain.Secret{}, core.dial, newLoopback().host())
	if err != nil {
		t.Fatal(err)
	}
	c := dialTCP(t, tcpAddr(l))
	io.WriteString(c, "CONNECT svc.test:443 HTTP/1.1\r\nHost: svc.test:443\r\n\r\n")
	<-started
	begin := time.Now()
	l.Close()
	if d := time.Since(begin); d > time.Second {
		t.Fatalf("Close took %v", d)
	}
	if err := <-cause; !errors.Is(err, context.Canceled) {
		t.Fatalf("dial ended with %v", err)
	}
	if _, err := io.ReadAll(c); err != nil {
		t.Fatalf("client after close: %v", err)
	}
	if l.Alive() {
		t.Fatal("closed listener alive")
	}
}

func TestCloseBoundsStuckDial(t *testing.T) {
	echo := echoTCP(t)
	started, release := make(chan struct{}), make(chan struct{})
	late := make(chan struct{})
	dial := func(context.Context, string, string) (net.Conn, error) {
		close(started)
		<-release // A core that ignores cancellation.
		c, err := net.Dial("tcp4", echo)
		if err != nil {
			return nil, err
		}
		return &watchedConn{Conn: c, done: late}, nil
	}
	h := newLoopback().host()
	h.lim.closeWait = 200 * time.Millisecond
	l, err := open(proxyIngress(), domain.Secret{}, dial, h)
	if err != nil {
		t.Fatal(err)
	}
	c := dialTCP(t, tcpAddr(l))
	io.WriteString(c, "CONNECT svc.test:443 HTTP/1.1\r\nHost: svc.test:443\r\n\r\n")
	<-started
	begin := time.Now()
	l.Close()
	if d := time.Since(begin); d > time.Second {
		t.Fatalf("Close took %v", d)
	}
	close(release)
	// The late connection is closed rather than served.
	waitClosed(t, late)
	l.wg.Wait()
}

func TestCloseRace(t *testing.T) {
	core := newCore()
	core.route("tcp", "svc.test:443", echoTCP(t))
	core.route("tcp", "svc.test:7000", echoTCP(t))
	core.route("udp", "svc.test:7000", echoUDP(t))
	for _, in := range []domain.Ingress{proxyIngress(), forwardIngress("tcp,udp")} {
		l, err := open(in, domain.Secret{}, core.dial, newLoopback().host())
		if err != nil {
			t.Fatal(err)
		}
		addr := tcpAddr(l)
		var wg sync.WaitGroup
		for i := range 16 {
			wg.Go(func() {
				c, err := net.DialTimeout("tcp4", addr, time.Second)
				if err != nil {
					return
				}
				defer c.Close()
				c.SetDeadline(time.Now().Add(5 * time.Second))
				if in.Kind == domain.IngressProxy {
					io.WriteString(c, "CONNECT svc.test:443 HTTP/1.1\r\nHost: svc.test:443\r\n\r\n")
				}
				if l.bridges["test0"].udp != nil && i%2 == 0 {
					if u, err := net.Dial("udp4", l.bridges["test0"].udp.LocalAddr().String()); err == nil {
						u.Write([]byte("x"))
						u.Close()
					}
				}
				for {
					if _, err := io.WriteString(c, "data"); err != nil {
						return
					}
					if _, err := c.Read(make([]byte, 64)); err != nil {
						return
					}
				}
			})
		}
		time.Sleep(50 * time.Millisecond)
		var closers sync.WaitGroup
		for range 3 {
			closers.Go(func() { l.Close() })
		}
		closers.Wait()
		wg.Wait()
		l.wg.Wait()
		if l.Alive() {
			t.Fatal("closed listener alive")
		}
		if c, err := net.DialTimeout("tcp4", addr, time.Second); err == nil {
			c.Close()
			t.Fatal("closed listener accepted")
		}
	}
	for _, done := range core.upstreams() {
		waitClosed(t, done)
	}
}

func TestAlive(t *testing.T) {
	lo := newLoopback()
	l := openTest(t, lo.host(), proxyIngress(), "", newCore().dial)
	if !l.Alive() {
		t.Fatal("fresh listener not alive")
	}
	lo.down.Store(true)
	if l.Alive() {
		t.Fatal("alive with its interface down")
	}
	lo.down.Store(false)
	cfg := testBridge("test0")
	original := l.bridges["test0"]
	cfg.Prefixes = []netip.Prefix{netip.MustParsePrefix("10.0.0.0/8")}
	l.Sync([]BridgeConfig{cfg})
	if !l.Alive() || l.bridges["test0"] != original || original.permitIP(localhost) {
		t.Fatal("prefix update failed or replaced the binding")
	}
	lo.index.Store(7)
	if l.Alive() {
		t.Fatal("alive on a recreated interface")
	}

	lo.down.Store(true)
	if _, err := open(proxyIngress(), domain.Secret{}, newCore().dial, lo.host()); !errors.Is(err, ErrInterfaceDown) {
		t.Fatalf("open on a down interface: %v", err)
	}
}

func TestAddressInUse(t *testing.T) {
	lo := newLoopback()
	for _, in := range []domain.Ingress{proxyIngress(), forwardIngress("udp"), forwardIngress("tcp,udp")} {
		first := openTest(t, lo.host(), in, "", newCore().dial)
		var port int
		if first.bridges["test0"].tcp != nil {
			port = first.bridges["test0"].tcp.Addr().(*net.TCPAddr).Port
		} else {
			port = first.bridges["test0"].udp.LocalAddr().(*net.UDPAddr).Port
		}
		in.Port = uint16(port)
		if _, err := open(in, domain.Secret{}, newCore().dial, lo.host()); !errors.Is(err, syscall.EADDRINUSE) {
			t.Fatalf("%v second bind: %v", in.Network, err)
		}
	}
}

func TestOpenValidates(t *testing.T) {
	dial := newCore().dial
	lan := domain.Ingress{Kind: domain.IngressProxy, Interfaces: "br987654321", Port: 3128}
	l, status, err := new(FlowEvents).Open("test", lan, nil, domain.Secret{}, dial)
	if err != nil || len(status) != 1 || status[0].Bound || !errors.Is(status[0].Err, ErrInterfaceDown) {
		t.Fatalf("missing bridge: %v %v", status, err)
	}
	l.Close()
	for name, in := range map[string]domain.Ingress{
		"non-bridge": {Kind: domain.IngressProxy, Interfaces: "eth0", Port: 3128},
		"gateway":    {Kind: domain.IngressGateway},
		"no port":    {Kind: domain.IngressProxy, Interfaces: "br0"},
	} {
		if _, _, err := new(FlowEvents).Open("test", in, nil, domain.Secret{}, dial); !errors.Is(err, ErrInvalid) {
			t.Fatalf("%s: %v", name, err)
		}
	}
	h := newLoopback().host()
	in := proxyIngress()
	in.Username = "ann"
	if _, err := open(in, domain.Secret{}, dial, h); !errors.Is(err, ErrInvalid) {
		t.Fatalf("username without password: %v", err)
	}
	if _, err := open(proxyIngress(), domain.Secret{}, nil, h); !errors.Is(err, ErrInvalid) {
		t.Fatalf("nil dial: %v", err)
	}
	if _, err := open(forwardIngress("sctp"), domain.Secret{}, dial, h); !errors.Is(err, ErrInvalid) {
		t.Fatalf("bad network: %v", err)
	}
}

func TestBridgeSessionsAndBudgets(t *testing.T) {
	core := newCore()
	core.route("tcp", "svc.test:7000", echoTCP(t))
	core.route("udp", "svc.test:7000", echoUDP(t))
	h := newLoopback().host()
	h.lim.conns, h.lim.udpTotal = 2, 2
	in := forwardIngress("tcp,udp")
	in.Interfaces = "br20,br21"
	a, b := testBridge("br20"), testBridge("br21")
	l, status, err := new(FlowEvents).open("one", in, []BridgeConfig{b, a}, domain.Secret{}, core.dial, h)
	if err != nil || len(status) != 2 || status[0].Bridge != "br20" || status[1].Bridge != "br21" || !l.Alive() {
		t.Fatalf("open: %v %v", status, err)
	}
	defer l.Close()
	udp := listenUDP(t)
	var controls []net.Conn
	for _, cfg := range []BridgeConfig{a, b} {
		child := l.bridges[cfg.Name]
		c := dialTCP(t, child.tcp.Addr().String())
		controls = append(controls, c)
		io.WriteString(c, cfg.Name)
		mustRead(t, c, cfg.Name)
		udp.WriteToUDP([]byte(cfg.Name), child.udp.LocalAddr().(*net.UDPAddr))
		if data, ok := readDatagram(t, udp, 3*time.Second); !ok || string(data) != "echo:"+cfg.Name {
			t.Fatalf("%s datagram: %q", cfg.Name, data)
		}
	}
	if len(l.sem) != 2 || l.udpFlows.Load() != 2 || l.takeFlow() || len(l.Flows()) != 4 {
		t.Fatalf("budgets not shared: %v", l.Flows())
	}
	expectEOF(t, dialTCP(t, l.bridges["br21"].tcp.Addr().String()))
	original := l.bridges["br20"]
	if rows := l.Sync([]BridgeConfig{a}); len(rows) != 1 || !rows[0].Bound || l.bridges["br20"] != original {
		t.Fatal(rows)
	}
	expectEOF(t, controls[1])
	io.WriteString(controls[0], "live")
	mustRead(t, controls[0], "live")
	if len(l.Flows()) != 2 || l.udpFlows.Load() != 1 || l.CloseClient(localhost) != 2 || l.CloseSessions() != 0 {
		t.Fatalf("wrong surviving flows: %v", l.Flows())
	}
	expectEOF(t, controls[0])
}

func TestBridgeBindRollbackAndRetry(t *testing.T) {
	h := newLoopback().host()
	held := listenUDP(t)
	in := forwardIngress("tcp,udp")
	in.Port = held.LocalAddr().(*net.UDPAddr).AddrPort().Port()
	cfg := []BridgeConfig{testBridge(in.Interfaces)}
	l, rows, err := new(FlowEvents).open("one", in, cfg, domain.Secret{}, newCore().dial, h)
	if err != nil || len(rows) != 1 || rows[0].Bound || !errors.Is(rows[0].Err, syscall.EADDRINUSE) || l.Alive() || l.ownsSlotAddr(localhost) {
		t.Fatalf("UDP bind: %v %v", rows, err)
	}
	defer l.Close()
	free, err := net.Listen("tcp4", held.LocalAddr().String())
	if err != nil {
		t.Fatalf("TCP leaked after UDP failure: %v", err)
	}
	free.Close()
	held.Close()
	if rows = l.Sync(cfg); !rows[0].Bound || rows[0].Err != nil || !l.Alive() {
		t.Fatal(rows)
	}
	cfg[0].Addresses = nil
	if rows = l.Sync(cfg); rows[0].Bound || !errors.Is(rows[0].Err, ErrInterfaceDown) || l.ownsSlotAddr(localhost) {
		t.Fatal(rows)
	}
}

func TestSlotDestinations(t *testing.T) {
	// Both test sockets listen on loopback. Only the sibling lists it,
	// as a secondary address, so every success requires slot-wide admission.
	a, b := testBridge("br20"), testBridge("br21")
	a.Addresses = []netip.Addr{netip.MustParseAddr("192.168.20.1")}
	b.Addresses = []netip.Addr{netip.MustParseAddr("192.168.21.1"), localhost}
	proxy := proxyIngress()
	proxy.UDP = true
	for _, in := range []domain.Ingress{proxy, forwardIngress("tcp,udp")} {
		in.Interfaces = "br20,br21"
		core := newCore()
		core.route("tcp", "svc.test:7000", echoTCP(t))
		core.route("udp", "svc.test:7000", echoUDP(t))
		l, rows, err := new(FlowEvents).open("one", in, []BridgeConfig{a}, domain.Secret{}, core.dial, newLoopback().host())
		if err != nil || !rows[0].Bound {
			t.Fatalf("open: %v %v", rows, err)
		}
		defer l.Close()
		at := l.bridges[a.Name].tcp.Addr().String()
		expectTCPReset(t, at)
		rows = l.Sync([]BridgeConfig{a, b})
		if len(rows) != 2 || !rows[0].Bound || !rows[1].Bound || !l.ownsSlotAddr(netip.MustParseAddr("::ffff:127.0.0.1")) ||
			l.ownsSlotAddr(netip.MustParseAddr("192.168.21.255")) {
			t.Fatalf("slot destinations: %v %v", rows, *l.slotAddrs.Load())
		}
		c := dialTCP(t, at)
		client := listenUDP(t)
		var dst netip.AddrPort
		data, want := []byte("ping"), []byte("echo:ping")
		if in.Kind == domain.IngressProxy {
			socksGreet(t, c, "", "")
			c.Write(socksDomain(cmdConnect, "svc.test", 7000))
			if rep, _ := socksReply(t, c); rep != repOK {
				t.Fatal(rep)
			}
			ctrl := dialTCP(t, at)
			socksGreet(t, ctrl, "", "")
			ctrl.Write([]byte{5, cmdAssociate, 0, atypIPv4, 0, 0, 0, 0, 0, 0})
			rep, bound := socksReply(t, ctrl)
			if rep != repOK || bound.Addr() != localhost {
				t.Fatal(rep, bound)
			}
			dst = bound
			data, want = datagram("svc.test", 7000, "ping"), datagram("svc.test", 7000, "echo:ping")
		} else {
			dst = l.bridges[a.Name].udp.LocalAddr().(*net.UDPAddr).AddrPort()
		}
		c.Write([]byte("echo"))
		mustRead(t, c, "echo")
		client.WriteToUDPAddrPort(data, dst)
		if got, ok := readDatagram(t, client, 2*time.Second); !ok || !bytes.Equal(got, want) {
			t.Fatalf("UDP reply %q, want %q", got, want)
		}

		l.Sync([]BridgeConfig{a})
		expectTCPReset(t, at)
		if in.Kind == domain.IngressForward {
			client.WriteToUDPAddrPort(data, dst)
			if got, ok := readDatagram(t, client, 200*time.Millisecond); ok {
				t.Fatalf("removed destination answered %q", got)
			}
		}
	}
}

func TestDisjointSlotAddressesOnSharedPort(t *testing.T) {
	// Loopback can share the number across protocols. The lab also shares
	// TCP across devices with SO_BINDTODEVICE.
	core := newCore()
	proxy := openTest(t, newLoopback().host(), proxyIngress(), "", core.dial)
	in := forwardIngress("udp")
	in.Interfaces = "test1"
	in.Port = proxy.bridges["test0"].tcp.Addr().(*net.TCPAddr).AddrPort().Port()
	other := testBridge(in.Interfaces)
	other.Addresses = []netip.Addr{netip.MustParseAddr("192.168.21.1")}
	forward, rows, err := new(FlowEvents).open("other", in, []BridgeConfig{other}, domain.Secret{}, core.dial, newLoopback().host())
	if err != nil || !rows[0].Bound {
		t.Fatalf("open: %v %v", rows, err)
	}
	defer forward.Close()
	if proxy.ownsSlotAddr(other.Addresses[0]) || forward.ownsSlotAddr(localhost) {
		t.Fatal("shared port combined disjoint slot destinations")
	}
	client := listenUDP(t)
	if _, err := client.WriteToUDPAddrPort([]byte("other"), netip.AddrPortFrom(localhost, in.Port)); err != nil {
		t.Fatal(err)
	}
	if got, ok := readDatagram(t, client, 200*time.Millisecond); ok || len(core.Calls()) != 0 {
		t.Fatalf("cross-slot UDP: %q, dials %v", got, core.Calls())
	}
}
