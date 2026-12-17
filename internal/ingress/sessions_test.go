package ingress

import (
	"bufio"
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"sync"
	"testing"
	"time"
)

// Darwin generally has only one loopback IPv4 address. Bind the second
// client to another local address. All traffic still goes to loopback.
func secondPeer(t *testing.T) netip.Addr {
	t.Helper()
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		t.Fatal(err)
	}
	candidates := []netip.Addr{localhost.Next()}
	for _, a := range addrs {
		if p, err := netip.ParsePrefix(a.String()); err == nil && p.Addr().Is4() && p.Addr().IsGlobalUnicast() {
			candidates = append(candidates, p.Addr())
		}
	}
	for _, ip := range candidates {
		if c, err := net.ListenUDP("udp4", net.UDPAddrFromAddrPort(netip.AddrPortFrom(ip, 0))); err == nil {
			c.Close()
			return ip
		}
	}
	t.Skip("two local IPv4 addresses required")
	return netip.Addr{}
}

func clientTCP(t *testing.T, l *Listener, ip netip.Addr) net.Conn {
	t.Helper()
	d := net.Dialer{LocalAddr: net.TCPAddrFromAddrPort(netip.AddrPortFrom(ip, 0)), Timeout: time.Second}
	c, err := d.Dial("tcp4", tcpAddr(l))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close() })
	c.SetDeadline(time.Now().Add(5 * time.Second))
	return c
}

func TestCloseClientSessions(t *testing.T) {
	other := secondPeer(t)
	for _, kind := range []string{"CONNECT", "HTTP", "SOCKS TCP", "SOCKS UDP", "forward TCP", "forward UDP"} {
		t.Run(kind, func(t *testing.T) {
			core := newCore()
			core.route("tcp", "svc.test:7000", echoTCP(t))
			core.route("udp", "svc.test:7000", echoUDP(t))
			if kind == "HTTP" {
				origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					w.Header().Set("Content-Length", "8")
					io.WriteString(w, "part")
					w.(http.Flusher).Flush()
					<-r.Context().Done()
				}))
				t.Cleanup(origin.Close)
				core.route("tcp", "origin.test:80", origin.Listener.Addr().String())
			}
			in := proxyIngress()
			in.UDP = true
			if kind == "forward TCP" || kind == "forward UDP" {
				in = forwardIngress("tcp,udp")
			}
			in.Allow = localhost.String() + "/32," + other.String() + "/32"
			l := openTest(t, newLoopback().host(), in, "", core.dial)

			// Exercise each path end-to-end, returning the client socket
			// and a way to check that its original upstream stays open.
			connect := func(ip netip.Addr) (net.Conn, func()) {
				t.Helper()
				var c net.Conn
				if kind != "forward UDP" {
					c = clientTCP(t, l, ip)
				}
				var to netip.AddrPort
				switch kind {
				case "CONNECT":
					io.WriteString(c, "CONNECT svc.test:7000 HTTP/1.1\r\nHost: svc.test:7000\r\n\r\n")
					mustRead(t, c, "HTTP/1.1 200 Connection established\r\n\r\n")
				case "HTTP":
					io.WriteString(c, "GET http://origin.test/ HTTP/1.1\r\nHost: origin.test\r\n\r\n")
					resp, err := http.ReadResponse(bufio.NewReader(c), nil)
					if err != nil {
						t.Fatal(err)
					}
					mustRead(t, resp.Body, "part")
					return c, func() {
						select {
						case <-core.upstreams()[1]:
							t.Fatal("second HTTP stream closed")
						default:
						}
					}
				case "SOCKS TCP", "SOCKS UDP":
					socksGreet(t, c, "", "")
					if kind == "SOCKS TCP" {
						c.Write(socksDomain(cmdConnect, "svc.test", 7000))
					} else {
						c.Write([]byte{5, cmdAssociate, 0, atypIPv4, 0, 0, 0, 0, 0, 0})
					}
					rep, bound := socksReply(t, c)
					if rep != repOK {
						t.Fatal(rep)
					}
					if kind == "SOCKS UDP" {
						to = bound
					}
				case "forward UDP":
					to = l.bridges["test0"].udp.LocalAddr().(*net.UDPAddr).AddrPort()
				}
				ping := func() { io.WriteString(c, "ping"); mustRead(t, c, "ping") }
				if to.IsValid() {
					pc, err := net.ListenUDP("udp4", net.UDPAddrFromAddrPort(netip.AddrPortFrom(ip, 0)))
					if err != nil {
						t.Fatal(err)
					}
					t.Cleanup(func() { pc.Close() })
					ping = func() {
						send, want := []byte("ping"), []byte("echo:ping")
						if kind == "SOCKS UDP" {
							send, want = datagram("svc.test", 7000, "ping"), datagram("svc.test", 7000, "echo:ping")
						}
						if _, err := pc.WriteToUDPAddrPort(send, to); err != nil {
							t.Fatal(err)
						}
						if got, ok := readDatagram(t, pc, time.Second); !ok || string(got) != string(want) {
							t.Fatalf("reply %q", got)
						}
					}
				}
				ping()
				return c, ping
			}
			a, again := connect(localhost)
			b, ping := connect(other)
			if l.CloseClient(netip.Addr{}) != 0 || l.CloseClient(netip.MustParseAddr("::ffff:127.0.0.1")) != 1 || l.CloseClient(localhost) != 0 {
				t.Fatal("wrong targeted session count")
			}
			if a != nil {
				expectEOF(t, a)
			}
			waitClosed(t, core.upstreams()[0])
			ping()
			if flows := l.Flows(); len(core.Calls()) != 2 || len(flows) != 1 || flows[0].ClientIP != other.String() {
				t.Fatalf("survivor %+v calls %v", flows, core.Calls())
			}
			if kind == "forward UDP" {
				again()
			} else {
				connect(localhost)
			}
			if n := l.CloseSessions(); n != 2 || l.CloseSessions() != 0 || !l.Alive() {
				t.Fatalf("closed %d, alive %t", n, l.Alive())
			}
			if b != nil {
				expectEOF(t, b)
			}
			for _, done := range core.upstreams() {
				waitClosed(t, done)
			}
			connect(localhost)
			if len(core.Calls()) != 4 {
				t.Fatalf("calls %v", core.Calls())
			}
		})
	}
}

func TestCloseSessionsDuringDial(t *testing.T) {
	for _, network := range []string{"tcp", "udp"} {
		t.Run(network, func(t *testing.T) {
			started, cancelled, release, late := make(chan struct{}), make(chan struct{}), make(chan struct{}), make(chan struct{})
			a, b := net.Pipe()
			defer b.Close()
			l := openTest(t, newLoopback().host(), forwardIngress(network), "", func(ctx context.Context, _, _ string) (net.Conn, error) {
				close(started)
				<-ctx.Done()
				close(cancelled)
				<-release
				return &watchedConn{Conn: a, done: late}, nil
			})
			if network == "tcp" {
				dialTCP(t, tcpAddr(l))
			} else {
				listenUDP(t).WriteToUDP([]byte("ping"), l.bridges["test0"].udp.LocalAddr().(*net.UDPAddr))
			}
			waitClosed(t, started)
			var wg sync.WaitGroup
			results := make(chan int, 8)
			for range cap(results) {
				wg.Go(func() { results <- l.CloseClient(localhost) })
			}
			wg.Wait()
			close(results)
			total := 0
			for n := range results {
				total += n
			}
			if total != 1 {
				t.Fatalf("closed %d", total)
			}
			waitClosed(t, cancelled)
			close(release)
			waitClosed(t, late)
			if len(l.Flows()) != 0 || !l.Alive() {
				t.Fatal("late connection survived or listener stopped")
			}
		})
	}
}

func TestCloseClientCountsOneAssociationAndPreservesTerminalEvents(t *testing.T) {
	core := newCore()
	core.route("udp", "one.test:53", echoUDP(t))
	core.route("udp", "two.test:53", echoUDP(t))
	in := proxyIngress()
	in.Username, in.UDP = "ann", true
	l := openTest(t, newLoopback().host(), in, "s3cret", core.dial)
	events := make(chan FlowEvent, 8)
	l.events.SetSink("", func(e FlowEvent) { events <- e })
	// Still negotiating a TCP command, with no upstream yet.
	waiting := dialTCP(t, tcpAddr(l))
	socksGreet(t, waiting, "ann", "s3cret")
	control, to := associate(t, l, netip.MustParseAddrPort("0.0.0.0:0"))
	pc := listenUDP(t)
	for _, host := range []string{"one.test", "two.test"} {
		if _, err := pc.WriteToUDPAddrPort(datagram(host, 53, "ping"), to); err != nil {
			t.Fatal(err)
		}
		if _, ok := readDatagram(t, pc, time.Second); !ok {
			t.Fatalf("no response from %s", host)
		}
	}
	if n := l.CloseClient(localhost); n != 2 || l.CloseSessions() != 0 || len(l.Flows()) != 0 {
		t.Fatalf("closed %d, remaining %+v", n, l.Flows())
	}
	expectEOF(t, waiting)
	expectEOF(t, control)
	for _, done := range core.upstreams() {
		waitClosed(t, done)
	}
	opened := map[uint64]bool{}
	for range 4 {
		select {
		case event := <-events:
			if event.Closed {
				if !opened[event.ID] || event.Up != 4 || event.Down != 9 {
					t.Fatalf("bad terminal %+v", event)
				}
				delete(opened, event.ID)
			} else {
				opened[event.ID] = true
			}
		case <-time.After(time.Second):
			t.Fatal("missing flow event")
		}
	}
	if len(opened) != 0 || !l.Alive() {
		t.Fatalf("remaining meters %v, alive %t", opened, l.Alive())
	}
}
