package ingress

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"net/netip"
	"syscall"
	"testing"
	"time"

	"sidegate/internal/domain"
	"sidegate/internal/smartdns"
)

// namedRelay routes connections to one real address by rules, as the worker's policy does.
type namedRelay struct {
	*SmartDNSListener
	blocks chan smartdns.BlockEvent
	events chan FlowEvent
	dialed chan domain.RuleID
	server chan net.Conn // The far end of each dial.
}

const namedIP = "203.0.113.5"

func openNamed(t *testing.T, port uint16, wait time.Duration, def smartdns.Action, rules ...smartdns.IPRule) *namedRelay {
	t.Helper()
	r := &namedRelay{blocks: make(chan smartdns.BlockEvent, 4), events: make(chan FlowEvent, 8), dialed: make(chan domain.RuleID, 4), server: make(chan net.Conn, 4)}
	events := new(FlowEvents)
	events.SetSink("", func(e FlowEvent) { r.events <- e })
	h := newLoopback().host()
	h.lim.smartPeek = wait
	dst := netip.AddrPortFrom(netip.MustParseAddr(namedIP), port)
	h.original = func(net.Conn) netip.AddrPort { return dst }
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	a := domain.Allocation{Ingress: domain.Ingress{Kind: domain.IngressSmartDNS, Interfaces: "br20"}}
	r.SmartDNSListener, err = events.openSmartDNS("lan", a, testBridge("br20"), SmartDNSOptions{Mark: 0x173,
		Dial: func(ctx context.Context, network string, rule domain.RuleID, address string) (net.Conn, error) {
			if network != "tcp" || address != dst.String() {
				t.Errorf("dialed %s %s", network, address)
			}
			up, err := (&net.Dialer{}).DialContext(ctx, "tcp4", ln.Addr().String())
			if err != nil {
				return nil, err
			}
			server, err := ln.Accept()
			if err != nil {
				return nil, err
			}
			server.SetDeadline(time.Now().Add(5 * time.Second))
			r.dialed <- rule
			r.server <- server
			return up, nil
		}}, h)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { r.Close() })
	r.route(t, def, rules...)
	return r
}

// route takes a rule's CIDRs as addresses where they are, and as domains otherwise.
func (r *namedRelay) route(t *testing.T, def smartdns.Action, rules ...smartdns.IPRule) {
	t.Helper()
	domains := make([]smartdns.Rule, len(rules))
	addresses := make([]smartdns.IPRule, len(rules))
	for i, rule := range rules {
		domains[i] = smartdns.Rule{ID: rule.ID, Action: rule.Action}
		addresses[i] = smartdns.IPRule{ID: rule.ID, Action: rule.Action}
		for _, entry := range rule.CIDRs {
			if _, err := netip.ParsePrefix(entry); err == nil {
				addresses[i].CIDRs = append(addresses[i].CIDRs, entry)
			} else {
				domains[i].Domains = append(domains[i].Domains, entry)
			}
		}
	}
	names, err := smartdns.Compile(domains)
	if err != nil {
		t.Fatal(err)
	}
	ips, err := smartdns.CompileIP(addresses, def, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := r.SetPolicy(SmartDNSPolicy{Prefixes: testBridge("br20").Prefixes, ProxyReady: true,
		OnBlock:     func(ev smartdns.BlockEvent) { r.blocks <- ev },
		NameDecides: func(ip netip.Addr) bool { return ips.NameDecides(names, ip) },
		MatchIP: func(ip netip.Addr, host string) (domain.RuleID, bool, bool) {
			hit, ok := ips.MatchNamed(names, ip, host)
			return hit.RuleID, ok && hit.Action == smartdns.ActionBlock, ok && hit.Action != smartdns.ActionBlock
		}}); err != nil {
		t.Fatal(err)
	}
}

// served is the rule dialed for and the server's end.
func (r *namedRelay) served(t *testing.T) (domain.RuleID, net.Conn) {
	t.Helper()
	select {
	case rule := <-r.dialed:
		return rule, <-r.server
	case ev := <-r.blocks:
		t.Fatalf("blocked: %+v", ev)
	case <-time.After(3 * time.Second):
		t.Fatal("never dialed")
	}
	return "", nil
}

func on(id domain.RuleID, action smartdns.Action, entries ...string) smartdns.IPRule {
	return smartdns.IPRule{ID: id, Action: action, CIDRs: entries}
}

const (
	name = "domain:cdn.example"
	addr = namedIP + "/32"
)

func httpRequest(host string) []byte {
	return []byte("GET / HTTP/1.1\r\nHost: " + host + "\r\nX-Pad: 1\r\n\r\nbody")
}

func helloWire(host string) []byte { return handshakeRecord(helloMessage(sni(host))) }

func TestSmartDNSRoutesRealIPByName(t *testing.T) {
	direct, proxy, block := smartdns.ActionDirect, smartdns.ActionProxy, smartdns.ActionBlock
	ech := handshakeRecord(helloMessage(extension(0xfe0d, []byte("encrypted"))))
	hello := helloMessage(sni("www.CDN.example"))
	split := bytes.Join([][]byte{handshakeRecord(hello[:2]), handshakeRecord(hello[2:48]), handshakeRecord(hello[48:]), []byte("early data")}, nil)
	for _, tc := range []struct {
		what  string
		port  uint16
		wire  []byte
		def   smartdns.Action
		rules []smartdns.IPRule
		want  domain.RuleID
		name  string // Seen, before the dial unless late.
		block bool
		late  bool
	}{
		{"TLS through a rule's exit", 443, helloWire("cdn.example"), proxy, []smartdns.IPRule{on("vpn", proxy, name)}, "vpn", "cdn.example", false, false},
		{"TLS on a Direct rule", 443, helloWire("cdn.example"), proxy, []smartdns.IPRule{on("out", direct, name)}, "out", "cdn.example", false, false},
		{"TLS blocked", 443, helloWire("cdn.example"), proxy, []smartdns.IPRule{on("ads", block, name)}, "ads", "cdn.example", true, false},
		{"a hello over several records", 443, split, proxy, []smartdns.IPRule{on("vpn", proxy, name)}, "vpn", "www.cdn.example", false, false},
		{"HTTP through a rule's exit", 80, httpRequest("cdn.example"), proxy, []smartdns.IPRule{on("vpn", proxy, name)}, "vpn", "cdn.example", false, false},
		{"HTTP blocked", 80, httpRequest("cdn.example:80"), proxy, []smartdns.IPRule{on("ads", block, name)}, "ads", "cdn.example", true, false},
		{"no rule for the name", 443, helloWire("other.example"), proxy, []smartdns.IPRule{on("vpn", proxy, name)}, "", "other.example", false, false},
		{"an earlier IP rule", 443, helloWire("cdn.example"), proxy, []smartdns.IPRule{on("ip", proxy, addr), on("ads", block, name)}, "ip", "cdn.example", false, true},
		{"an earlier domain rule", 443, helloWire("cdn.example"), proxy, []smartdns.IPRule{on("out", direct, name), on("ip", proxy, addr)}, "out", "cdn.example", false, false},
		{"a blocked address under an exit's name", 443, helloWire("cdn.example"), proxy, []smartdns.IPRule{on("vpn", proxy, name), on("ip", block, addr)}, "ip", "", true, false},
		{"a blocked address under a Direct name", 443, helloWire("cdn.example"), proxy, []smartdns.IPRule{on("out", direct, name), on("ip", block, addr)}, "ip", "", true, false},
		{"a blocked address under a Direct Host", 80, httpRequest("cdn.example"), proxy, []smartdns.IPRule{on("out", direct, name), on("ip", block, addr)}, "ip", "", true, false},
		{"a blocked default under an exit's name", 443, helloWire("cdn.example"), block, []smartdns.IPRule{on("vpn", proxy, name)}, "vpn", "cdn.example", false, false},
		{"a Host other than the target's", 80, []byte("GET http://other.example/ HTTP/1.1\r\nHost: cdn.example\r\n\r\n"), proxy, []smartdns.IPRule{on("out", direct, name)}, "", "", false, false},
		{"an earlier IP block", 443, helloWire("cdn.example"), proxy, []smartdns.IPRule{on("ip", block, addr), on("vpn", proxy, name)}, "ip", "", true, false},
		{"an IP block after a domain rule for another name", 443, helloWire("other.example"), direct, []smartdns.IPRule{on("vpn", proxy, name), on("ip", block, addr)}, "ip", "", true, false},
		{"one rule with both", 443, helloWire("cdn.example"), direct, []smartdns.IPRule{on("both", proxy, name, addr)}, "both", "cdn.example", false, true},
		{"encrypted client hello with no name outside", 443, ech, proxy, []smartdns.IPRule{on("ads", block, name)}, "", "", false, false},
		{"encrypted client hello beside a name", 443, handshakeRecord(helloMessage(extension(0xfe0d, []byte("encrypted")), sni("cdn.example"))), proxy, []smartdns.IPRule{on("out", direct, name)}, "out", "cdn.example", false, false},
		{"not TLS", 443, []byte("SSH-2.0-client\r\n"), proxy, []smartdns.IPRule{on("ads", block, name)}, "", "", false, false},
		{"another port", 8443, helloWire("cdn.example"), proxy, []smartdns.IPRule{on("ads", block, name)}, "", "cdn.example", false, true},
	} {
		for _, whole := range []bool{true, false} {
			t.Run(tc.what, func(t *testing.T) {
				// Too long to wait out: every request here settles it by itself.
				r := openNamed(t, tc.port, time.Minute, tc.def, tc.rules...)
				c, err := net.DialTimeout("tcp4", tcpAddr(r.Listener), 2*time.Second)
				if err == nil {
					defer c.Close()
				} else if !tc.block || !errors.Is(err, syscall.ECONNRESET) { // A block needing no name can beat connect.
					t.Fatal(err)
				}
				dst := netip.AddrPortFrom(netip.MustParseAddr(namedIP), tc.port).String()
				seen := dst
				if tc.name != "" {
					_, port, _ := net.SplitHostPort(dst)
					seen = net.JoinHostPort(tc.name, port)
				}
				proto := map[uint16]string{80: "http"}[tc.port]
				if tc.name != "" && proto == "" {
					proto = "tls"
				}
				if c == nil {
				} else if whole {
					c.Write(tc.wire)
				} else {
					for _, part := range [][]byte{tc.wire[:1], tc.wire[1:7], tc.wire[7:]} {
						c.Write(part)
						time.Sleep(2 * time.Millisecond)
					}
				}
				if tc.block {
					var ev smartdns.BlockEvent
					select {
					case ev = <-r.blocks:
					case <-time.After(3 * time.Second):
						t.Fatal("not blocked")
					}
					want := smartdns.BlockEvent{ClientIP: localhost, Network: "tcp", Domain: seen, RuleID: tc.want}
					if tc.name != "" {
						want.OriginalDestination, want.Protocol = dst, proto
					}
					if c != nil {
						c.SetReadDeadline(time.Now().Add(3 * time.Second))
						_, err = c.Read(make([]byte, 1))
					}
					if err == nil || isTimeout(err) || ev != want {
						t.Fatalf("block %+v, want %+v, then read %v", ev, want, err)
					}
					r.Close()
					if len(r.dialed)+len(r.events)+len(r.blocks) != 0 {
						t.Fatal("a blocked connection was dialed, metered or reported twice")
					}
					return
				}
				rule, server := r.served(t)
				defer server.Close()
				if rule != tc.want {
					t.Errorf("dialed for %q, want %q", rule, tc.want)
				}
				mustRead(t, server, string(tc.wire))
				io.WriteString(server, "answer")
				mustRead(t, c, "answer")
				io.WriteString(c, "more")
				mustRead(t, server, "more")
				c.Close()
				server.Close()
				r.Close()
				close(r.events)
				var got []FlowEvent
				for e := range r.events {
					if e.Rule == nil || *e.Rule != tc.want {
						t.Errorf("event for rule %v", e.Rule)
					}
					got = append(got, e)
				}
				named := got[1 : len(got)-1]
				var asked, askedProto string
				if tc.name != "" && !tc.late {
					asked, askedProto = seen, proto
				}
				for _, e := range []FlowEvent{got[0], got[len(got)-1]} {
					if e.Asked != asked || e.Protocol != askedProto || e.OriginalDestination != "" {
						t.Errorf("asked for %q, want %q: %+v", e.Asked, asked, e)
					}
				}
				if got[0].Destination != dst || got[0].Closed || !got[len(got)-1].Closed ||
					got[len(got)-1].Up != uint64(len(tc.wire)+4) || got[len(got)-1].Down != 6 {
					t.Errorf("events %+v", got)
				}
				if !tc.late && len(named) != 0 || tc.late && (len(named) != 1 || named[0].Destination != seen ||
					named[0].OriginalDestination != dst || named[0].Protocol != proto || named[0].ID != got[0].ID) {
					t.Errorf("named %+v", named)
				}
				if len(r.blocks) != 0 {
					t.Error("reported a block")
				}
			})
		}
	}
}

// A client that doesn't say in time what it wants goes by its address, and loses nothing it sent.
func TestSmartDNSUnnamedRealIPKeepsItsBytes(t *testing.T) {
	hello := helloWire("cdn.example")
	for _, tc := range []struct {
		what   string
		first  []byte
		finish bool // The client is done sending after first.
	}{
		{"silent", nil, false},
		{"half a hello", hello[:20], false},
		{"done before a hello", nil, true},
		{"done after half a hello", hello[:20], true},
		{"done after a request without a host", []byte("GET / HTTP/1.0\r\n"), true},
	} {
		t.Run(tc.what, func(t *testing.T) {
			wait := 50 * time.Millisecond
			if tc.finish {
				wait = time.Minute
			}
			r := openNamed(t, 443, wait, smartdns.ActionProxy, on("ads", smartdns.ActionBlock, name))
			c := dialTCP(t, tcpAddr(r.Listener)).(*net.TCPConn)
			defer c.Close()
			c.Write(tc.first)
			if tc.finish {
				c.CloseWrite()
			}
			rule, server := r.served(t)
			defer server.Close()
			if rule != "" {
				t.Errorf("dialed for %q", rule)
			}
			mustRead(t, server, string(tc.first))
			io.WriteString(server, "banner")
			mustRead(t, c, "banner")
			if tc.finish {
				return
			}
			// The deadline is gone, so what follows takes as long as it likes.
			time.Sleep(2 * wait)
			c.Write(hello[len(tc.first):])
			mustRead(t, server, string(hello[len(tc.first):]))
		})
	}
}

// An edit can land while a client is still asked for its name, and later find it by that name.
func TestSmartDNSEditMovesRealIPByName(t *testing.T) {
	vpn, ads := on("r", smartdns.ActionProxy, name), on("r", smartdns.ActionBlock, name)
	r := openNamed(t, 443, time.Minute, smartdns.ActionProxy, vpn)
	hello := helloWire("cdn.example")
	early := dialTCP(t, tcpAddr(r.Listener))
	defer early.Close()
	early.Write(hello[:9])
	time.Sleep(20 * time.Millisecond)
	r.route(t, smartdns.ActionProxy, ads)
	early.Write(hello[9:])
	select {
	case ev := <-r.blocks:
		if ev.RuleID != "r" || ev.Domain != "cdn.example:443" {
			t.Fatalf("%+v", ev)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("the rules it connected under won")
	}

	r.route(t, smartdns.ActionProxy, vpn)
	open := func(host string) (net.Conn, net.Conn) {
		c := dialTCP(t, tcpAddr(r.Listener))
		c.Write(helloWire(host))
		_, server := r.served(t)
		mustRead(t, server, string(helloWire(host)))
		return c, server
	}
	c, server := open("cdn.example")
	defer server.Close()
	other, otherServer := open("other.example")
	defer other.Close()
	defer otherServer.Close()
	if n := r.CloseTo(func(ip netip.Addr, host string) bool { return ip.String() == namedIP && host == "cdn.example" }); n != 1 {
		t.Fatalf("ended %d", n)
	}
	expectEOF(t, c)
	io.WriteString(other, "still")
	mustRead(t, otherServer, "still")
}
