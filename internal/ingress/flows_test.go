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

// waitFlows waits for the listener's flows to be want. An omitted ID matches any nonzero ID.
func waitFlows(t *testing.T, l *Listener, want ...Flow) []Flow {
	t.Helper()
	if want == nil {
		want = []Flow{}
	}
	deadline := time.Now().Add(3 * time.Second)
	for {
		got := l.Flows()
		if slices.EqualFunc(got, want, func(actual, expected Flow) bool {
			if expected.ID == 0 {
				expected.ID = actual.ID
			}
			return actual.ID != 0 && actual == expected
		}) {
			return got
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
		if len(got) == 1 && got[0].ClientIP == localhost.String() && got[0].Network == "tcp" && got[0].Destination == "origin.test:80" && got[0].Up > 0 && got[0].Down > 0 {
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

	openSOCKS := func() net.Conn {
		t.Helper()
		c := dialTCP(t, tcpAddr(l))
		socksGreet(t, c, "ann", "s3cret")
		c.Write(socksDomain(cmdConnect, "svc.test", 443))
		if rep, _ := socksReply(t, c); rep != repOK {
			t.Fatalf("connect rep %d", rep)
		}
		return c
	}
	socks := openSOCKS()
	io.WriteString(socks, "ping")
	mustRead(t, socks, "ping")

	connect := dialTCP(t, tcpAddr(l))
	io.WriteString(connect, "CONNECT svc.test:8443 HTTP/1.1\r\nHost: svc.test:8443\r\nProxy-Authorization: "+basic("ann", "s3cret")+"\r\n\r\nhello!")
	mustRead(t, connect, "HTTP/1.1 200 Connection established\r\n\r\nhello!")
	first := waitFlows(t, l,
		Flow{ClientIP: localhost.String(), Network: "tcp", Destination: "svc.test:443", Up: 4, Down: 4},
		Flow{ClientIP: localhost.String(), Network: "tcp", Destination: "svc.test:8443", Up: 6, Down: 6},
	)
	if first[0].ID == first[1].ID {
		t.Fatal("two live connections share a meter ID")
	}
	io.WriteString(socks, "more")
	mustRead(t, socks, "more")
	waitFlows(t, l,
		Flow{ID: first[0].ID, ClientIP: localhost.String(), Network: "tcp", Destination: "svc.test:443", Up: 8, Down: 8},
		first[1],
	)
	noSecrets(t, l.Flows(), "ann", "s3cret")

	// A flow leaves the list once its connection ends.
	socks.Close()
	waitFlows(t, l, first[1])
	replacement := openSOCKS()
	defer replacement.Close()
	next := waitFlows(t, l, Flow{ClientIP: localhost.String(), Network: "tcp", Destination: "svc.test:443"}, first[1])
	if next[0].ID == first[0].ID || next[0].ID == first[1].ID {
		t.Fatalf("replacement reused a meter ID: %+v", next)
	}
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
	waitFlows(t, l, Flow{ClientIP: localhost.String(), Network: "tcp", Destination: "svc.test:7000", Up: 3})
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
	waitFlows(t, l, Flow{ClientIP: localhost.String(), Network: "tcp", Destination: "svc.test:7000", Up: 3})
	c.(*net.TCPConn).CloseWrite()
	// Well before the idle timeout: a pretended half-close would leave it open until then.
	c.SetReadDeadline(time.Now().Add(time.Second))
	if got, err := io.ReadAll(c); err != nil || len(got) != 0 {
		t.Fatalf("an upstream without CloseWrite answered %q, %v", got, err)
	}
	waitFlows(t, l)
}

// heldTCP hands the test every connection it accepts, and closes none itself.
func heldTCP(t *testing.T) (string, func() net.Conn) {
	t.Helper()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	return ln.Addr().String(), func() net.Conn {
		t.Helper()
		ln.(*net.TCPListener).SetDeadline(time.Now().Add(3 * time.Second))
		c, err := ln.Accept()
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { c.Close() })
		c.SetDeadline(time.Now().Add(5 * time.Second))
		return c
	}
}

// The core reports neither side's close to the other, so what a client closed goes on behind it for a while.
func TestAFinishedClientGivesUpItsPlace(t *testing.T) {
	addr, accept := heldTCP(t)
	core := newCore()
	core.route("tcp", "svc.test:7000", addr)
	h := newLoopback().host()
	h.lim.conns, h.lim.waiting = 2, 2
	var drops dropCounts
	l, err := openOn(drops.events(), forwardIngress("tcp"), domain.Secret{}, core.dial, h)
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	connect := func() (net.Conn, net.Conn) {
		t.Helper()
		client := dialTCP(t, tcpAddr(l))
		return client, accept()
	}
	finish := func(client, server net.Conn) {
		t.Helper()
		client.(*net.TCPConn).CloseWrite()
		expectEOF(t, server)
	}
	answer := func(client, server net.Conn, text string) {
		t.Helper()
		io.WriteString(server, text)
		mustRead(t, client, text)
	}

	fed, fedServer := connect()
	quiet, quietServer := connect()
	expectEOF(t, dialTCP(t, tcpAddr(l)))
	finish(fed, fedServer)
	finish(quiet, quietServer)
	answer(fed, fedServer, "late")
	third, thirdServer := connect()
	fourth, fourthServer := connect()
	expectEOF(t, dialTCP(t, tcpAddr(l)))

	// A third to wait ends the quiet one, and not the one that began to wait before it.
	finish(third, thirdServer)
	expectEOF(t, quiet)
	answer(fed, fedServer, "later")
	answer(third, thirdServer, "late")
	// Between two still fed, the one that has waited longer goes.
	finish(fourth, fourthServer)
	expectEOF(t, fed)
	answer(third, thirdServer, "later")
	answer(fourth, fourthServer, "late")

	thirdServer.Close()
	expectEOF(t, third)
	l.CloseSessions()
	expectEOF(t, fourth)
	waitFlows(t, l)
	l.Close()
	if len(l.sem) != 0 || len(l.waiting) != 0 {
		t.Fatalf("%d places held and %d waiting with no connection left", len(l.sem), len(l.waiting))
	}
	drops.expect(t, map[string]int{"test: TCP connections": 2, "test: half-closed TCP connections": 2})
}

func TestFlowsUDP(t *testing.T) {
	core := newCore()
	core.route("udp", "svc.test:7000", echoUDP(t))
	core.route("udp", "dns.test:53", echoUDP(t))

	fwd := openTest(t, newLoopback().host(), forwardIngress("udp"), "", core.dial)
	a := listenUDP(t)
	a.WriteToUDP([]byte("from-a"), fwd.bridges["test0"].udp.LocalAddr().(*net.UDPAddr))
	if got, ok := readDatagram(t, a, 3*time.Second); !ok || string(got) != "echo:from-a" {
		t.Fatalf("forward reply %q", got)
	}
	waitFlows(t, fwd, Flow{ClientIP: localhost.String(), Network: "udp", Destination: "svc.test:7000", Up: 6, Down: 11})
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
	waitFlows(t, l, Flow{ClientIP: localhost.String(), Network: "udp", Destination: "dns.test:53", Up: 8, Down: 18})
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
				if l.bridges["test0"].udp != nil && i%2 == 0 {
					if u, err := net.Dial("udp4", l.bridges["test0"].udp.LocalAddr().String()); err == nil {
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

func TestFlowEvents(t *testing.T) {
	for _, network := range []string{"tcp", "udp"} {
		for _, forced := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s/forced=%t", network, forced), func(t *testing.T) {
				core := newCore()
				core.route("tcp", "svc.test:7000", echoTCP(t))
				core.route("udp", "svc.test:7000", echoUDP(t))
				h := newLoopback().host()
				if !forced {
					h.lim.udpIdle = 150 * time.Millisecond
				}
				l := openTest(t, h, forwardIngress(network), "", core.dial)
				events := make(chan FlowEvent, 4)
				l.events.SetSink("", func(e FlowEvent) {
					// Reenter the listener. A callback under its lock would deadlock.
					l.Flows()
					events <- e
				})
				next := func() FlowEvent {
					t.Helper()
					select {
					case e := <-events:
						return e
					case <-time.After(3 * time.Second):
						t.Fatal("missing meter event")
					}
					return FlowEvent{}
				}
				down := uint64(4)
				if network == "tcp" {
					c := dialTCP(t, tcpAddr(l))
					io.WriteString(c, "ping")
					mustRead(t, c, "ping")
					if !forced {
						c.Close()
					}
				} else {
					c := listenUDP(t)
					c.WriteToUDP([]byte("ping"), l.bridges["test0"].udp.LocalAddr().(*net.UDPAddr))
					if got, ok := readDatagram(t, c, 3*time.Second); !ok || string(got) != "echo:ping" {
						t.Fatalf("reply %q", got)
					}
					down = 9
				}
				open := next()
				if open.Closed || open.At.IsZero() || open.Slot != "test" || open.ClientIP != localhost.String() || open.ID == 0 || open.Network != network || open.Destination != "svc.test:7000" || open.Up != 0 || open.Down != 0 {
					t.Fatalf("open %+v", open)
				}
				if forced {
					l.Close()
				}
				closed := next()
				if !closed.Closed || closed.At.Before(open.At) || closed.ID != open.ID || closed.ClientIP != open.ClientIP || closed.Destination != open.Destination || closed.Network != open.Network || closed.Up != 4 || closed.Down != down {
					t.Fatalf("close %+v", closed)
				}
				l.Close()
				l.wg.Wait()
				if len(events) > 0 {
					t.Fatalf("duplicate terminal event %+v", <-events)
				}
			})
		}
	}
}

// The last datagram can return with an error after the writer has failed.
type lateDatagram struct {
	net.Conn
	reading, closed, finish chan struct{}
	once                    sync.Once
}

func (c *lateDatagram) Read(b []byte) (int, error) {
	close(c.reading)
	<-c.closed
	<-c.finish
	return copy(b, "reply"), io.EOF
}

func (c *lateDatagram) Write(b []byte) (int, error) {
	<-c.reading
	return len(b), net.ErrClosed
}

func (c *lateDatagram) Close() error {
	c.once.Do(func() { close(c.closed) })
	return c.Conn.Close()
}

func TestFlowEventWaitsForLastUDPRead(t *testing.T) {
	a, b := net.Pipe()
	defer b.Close()
	c := &lateDatagram{Conn: a, reading: make(chan struct{}), closed: make(chan struct{}), finish: make(chan struct{})}
	l := openTest(t, newLoopback().host(), forwardIngress("udp"), "", func(context.Context, string, string) (net.Conn, error) { return c, nil })
	events := make(chan FlowEvent, 3)
	l.events.SetSink("", func(e FlowEvent) { events <- e })
	client := listenUDP(t)
	client.WriteToUDP([]byte("ping"), l.bridges["test0"].udp.LocalAddr().(*net.UDPAddr))
	select {
	case <-c.closed:
	case <-time.After(3 * time.Second):
		t.Fatal("UDP writer never closed")
	}
	if len(events) != 1 {
		t.Error("terminal event before reader returned")
	}
	close(c.finish)
	open := <-events
	select {
	case terminal := <-events:
		if !terminal.Closed || terminal.ID != open.ID || terminal.Up != 4 || terminal.Down != 5 {
			t.Fatalf("terminal %+v", terminal)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("missing terminal event")
	}
	l.Close()
	if len(events) > 0 {
		t.Fatal("duplicate terminal event")
	}
}
