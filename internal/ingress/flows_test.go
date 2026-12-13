package ingress

import (
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"sidegate/internal/domain"
)

// waitFlows waits for the listener's flows to be want.
func waitFlows(t *testing.T, l *Listener, want ...Flow) {
	t.Helper()
	if want == nil {
		want = []Flow{}
	}
	deadline := time.Now().Add(3 * time.Second)
	for {
		got := l.Flows()
		if slices.Equal(got, want) {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("flows %+v, want %+v", got, want)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// noSecrets fails if any flow carries a credential, a path or a query.
func noSecrets(t *testing.T, flows []Flow, secrets ...string) {
	t.Helper()
	text := fmt.Sprintf("%+v", flows)
	for _, s := range append(secrets, "/", "?") {
		if strings.Contains(text, s) {
			t.Fatalf("flows %s carry %q", text, s)
		}
	}
}

func TestFlowsTCP(t *testing.T) {
	core := newCore()
	core.route("tcp", "svc.test:443", echoTCP(t))
	core.route("tcp", "svc.test:8443", echoTCP(t))
	release := make(chan struct{})
	origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, "part")
		w.(http.Flusher).Flush()
		<-release
	}))
	t.Cleanup(origin.Close)
	answer := sync.OnceFunc(func() { close(release) })
	defer answer()
	core.route("tcp", "origin.test:80", origin.Listener.Addr().String())
	in := proxyIngress()
	in.Username = "ann"
	l := openTest(t, newLoopback().host(), in, "s3cret", core.dial)
	if got := l.Flows(); len(got) != 0 {
		t.Fatalf("idle listener flows %+v", got)
	}

	// An HTTP forward is listed by its host:port while its exchange is open.
	fwd := dialTCP(t, tcpAddr(l))
	io.WriteString(fwd, "GET http://origin.test/private/path?token=t0ken HTTP/1.1\r\nHost: origin.test\r\nProxy-Authorization: "+basic("ann", "s3cret")+"\r\n\r\n")
	deadline := time.Now().Add(3 * time.Second)
	for {
		got := l.Flows()
		if len(got) == 1 && got[0].Network == "tcp" && got[0].Destination == "origin.test:80" && got[0].Up > 0 && got[0].Down > 0 {
			noSecrets(t, got, "ann", "s3cret", "private", "t0ken")
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("forward flows %+v", got)
		}
		time.Sleep(10 * time.Millisecond)
	}
	// The exchange ends with the origin's answer, and its flow with it.
	answer()
	waitFlows(t, l)

	socks := dialTCP(t, tcpAddr(l))
	socksGreet(t, socks, "ann", "s3cret")
	socks.Write(socksDomain(cmdConnect, "svc.test", 443))
	if rep, _ := socksReply(t, socks); rep != repOK {
		t.Fatalf("connect rep %d", rep)
	}
	io.WriteString(socks, "ping")
	mustRead(t, socks, "ping")

	connect := dialTCP(t, tcpAddr(l))
	io.WriteString(connect, "CONNECT svc.test:8443 HTTP/1.1\r\nHost: svc.test:8443\r\nProxy-Authorization: "+basic("ann", "s3cret")+"\r\n\r\nhello!")
	mustRead(t, connect, "HTTP/1.1 200 Connection established\r\n\r\nhello!")
	waitFlows(t, l,
		Flow{Network: "tcp", Destination: "svc.test:443", Up: 4, Down: 4},
		Flow{Network: "tcp", Destination: "svc.test:8443", Up: 6, Down: 6},
	)
	io.WriteString(socks, "more")
	mustRead(t, socks, "more")
	waitFlows(t, l,
		Flow{Network: "tcp", Destination: "svc.test:443", Up: 8, Down: 8},
		Flow{Network: "tcp", Destination: "svc.test:8443", Up: 6, Down: 6},
	)
	noSecrets(t, l.Flows(), "ann", "s3cret")

	// A flow leaves the list once its connection ends.
	socks.Close()
	waitFlows(t, l, Flow{Network: "tcp", Destination: "svc.test:8443", Up: 6, Down: 6})
	l.Close()
	if got := l.Flows(); len(got) != 0 {
		t.Fatalf("closed listener flows %+v", got)
	}
}

// halfCloser reads to EOF, then answers with what it read and closes.
func halfCloser(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				defer c.Close()
				got, _ := io.ReadAll(c)
				c.Write(append([]byte("after:"), got...))
			}()
		}
	}()
	return ln.Addr().String()
}

// plainConn hides any CloseWrite of its connection.
type plainConn struct{ net.Conn }

func TestFlowsHalfClose(t *testing.T) {
	core := newCore()
	core.route("tcp", "svc.test:7000", halfCloser(t))
	l := openTest(t, newLoopback().host(), forwardIngress("tcp"), "", core.dial)
	c := dialTCP(t, tcpAddr(l))
	io.WriteString(c, "req")
	waitFlows(t, l, Flow{Network: "tcp", Destination: "svc.test:7000", Up: 3})
	// The client's half-close reaches the target, which still answers.
	c.(*net.TCPConn).CloseWrite()
	if got, err := io.ReadAll(c); err != nil || string(got) != "after:req" {
		t.Fatalf("after half-close %q, %v", got, err)
	}
	waitFlows(t, l)

	// An upstream that can't half-close ends both directions, as it did unmetered.
	plain := func(ctx context.Context, network, address string) (net.Conn, error) {
		up, err := core.dial(ctx, network, address)
		if err != nil {
			return nil, err
		}
		return plainConn{up}, nil
	}
	l = openTest(t, newLoopback().host(), forwardIngress("tcp"), "", plain)
	c = dialTCP(t, tcpAddr(l))
	io.WriteString(c, "req")
	waitFlows(t, l, Flow{Network: "tcp", Destination: "svc.test:7000", Up: 3})
	c.(*net.TCPConn).CloseWrite()
	// Well before the idle timeout: a pretended half-close would leave it open until then.
	c.SetReadDeadline(time.Now().Add(time.Second))
	if got, err := io.ReadAll(c); err != nil || len(got) != 0 {
		t.Fatalf("an upstream without CloseWrite answered %q, %v", got, err)
	}
	waitFlows(t, l)
}

func TestFlowsUDP(t *testing.T) {
	core := newCore()
	core.route("udp", "svc.test:7000", echoUDP(t))
	core.route("udp", "dns.test:53", echoUDP(t))

	fwd := openTest(t, newLoopback().host(), forwardIngress("udp"), "", core.dial)
	a := listenUDP(t)
	a.WriteToUDP([]byte("from-a"), fwd.udp.LocalAddr().(*net.UDPAddr))
	if got, ok := readDatagram(t, a, 3*time.Second); !ok || string(got) != "echo:from-a" {
		t.Fatalf("forward reply %q", got)
	}
	waitFlows(t, fwd, Flow{Network: "udp", Destination: "svc.test:7000", Up: 6, Down: 11})
	fwd.Close()
	if got := fwd.Flows(); len(got) != 0 {
		t.Fatalf("closed forward flows %+v", got)
	}

	in := proxyIngress()
	in.Username = "ann"
	in.UDP = true
	l := openTest(t, newLoopback().host(), in, "s3cret", core.dial)
	control, bound := associate(t, l, netip.MustParseAddrPort("0.0.0.0:0"))
	to := net.UDPAddrFromAddrPort(bound)
	for range 2 {
		a.WriteToUDP(datagram("dns.test", 53, "ping"), to)
		if _, ok := readDatagram(t, a, 3*time.Second); !ok {
			t.Fatal("association unanswered")
		}
	}
	// Payloads only: the SOCKS header is neither sent upstream nor counted.
	waitFlows(t, l, Flow{Network: "udp", Destination: "dns.test:53", Up: 8, Down: 18})
	noSecrets(t, l.Flows(), "ann", "s3cret")
	control.Close()
	waitFlows(t, l)
}

func TestFlowsConcurrent(t *testing.T) {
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
		var seen atomic.Int64
		stop := make(chan struct{})
		var readers sync.WaitGroup
		for range 4 {
			readers.Go(func() {
				for {
					select {
					case <-stop:
						return
					default:
					}
					for _, f := range l.Flows() {
						if f.Destination != "svc.test:443" && f.Destination != "svc.test:7000" {
							t.Errorf("flow %+v", f)
						}
						seen.Add(1)
					}
				}
			})
		}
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
				if l.udp != nil && i%2 == 0 {
					if u, err := net.Dial("udp4", l.udp.LocalAddr().String()); err == nil {
						u.Write([]byte("x"))
						u.Close()
					}
				}
				for j := 0; ; j++ {
					if i%4 == 0 && j == 20 {
						return // Some connections end while others run.
					}
					if _, err := io.WriteString(c, "data"); err != nil {
						return
					}
					if _, err := c.Read(make([]byte, 64)); err != nil {
						return
					}
				}
			})
		}
		deadline := time.Now().Add(3 * time.Second)
		for seen.Load() == 0 && time.Now().Before(deadline) {
			time.Sleep(10 * time.Millisecond)
		}
		if seen.Load() == 0 {
			t.Fatal("no flow seen")
		}
		l.Close()
		if got := l.Flows(); len(got) != 0 {
			t.Fatalf("closed listener flows %+v", got)
		}
		wg.Wait()
		close(stop)
		readers.Wait()
		l.wg.Wait()
		if got := l.Flows(); len(got) != 0 {
			t.Fatalf("flows after handlers returned %+v", got)
		}
	}
}
