package ingress

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/binary"
	"io"
	"net"
	"net/netip"
	"strings"
	"testing"
	"time"

	"sidegate/internal/domain"
	"sidegate/internal/smartdns"
)

func vector16(b []byte) []byte {
	return append(binary.BigEndian.AppendUint16(nil, uint16(len(b))), b...)
}

func extension(kind uint16, data []byte) []byte {
	return append(binary.BigEndian.AppendUint16(nil, kind), vector16(data)...)
}

func sni(name string) []byte {
	return extension(0, vector16(append([]byte{0}, vector16([]byte(name))...)))
}

func helloMessage(extensions ...[]byte) []byte {
	body := append([]byte{3, 3}, make([]byte, 32)...)
	body = append(body, 2, 1, 2, 0, 2, 0x13, 1, 1, 0)
	body = append(body, vector16(bytes.Join(extensions, nil))...)
	return append([]byte{1, 0}, vector16(body)...)
}

func handshakeRecord(b []byte) []byte {
	return append([]byte{22, 3, 1}, vector16(b)...)
}

func observeChunks(data []byte, step int) (string, string) {
	var p requestPrefix
	for len(data) > 0 {
		n := min(len(data), step)
		host, protocol, done := p.add(data[:n])
		if done {
			if host == "" {
				return "", ""
			}
			return host, protocol
		}
		data = data[n:]
	}
	return "", ""
}

func TestObserveClientHello(t *testing.T) {
	// A real TLS 1.3 offer including a hybrid post-quantum key share.
	client, server := net.Pipe()
	defer server.Close()
	server.SetDeadline(time.Now().Add(3 * time.Second))
	defer client.Close()
	c := tls.Client(client, &tls.Config{ServerName: "cdn.example", CurvePreferences: []tls.CurveID{tls.X25519MLKEM768}})
	go c.Handshake()
	var head [5]byte
	if _, err := io.ReadFull(server, head[:]); err != nil {
		t.Fatal(err)
	}
	body := make([]byte, binary.BigEndian.Uint16(head[3:]))
	if _, err := io.ReadFull(server, body); err != nil {
		t.Fatal(err)
	}
	if len(body) < 1200 {
		t.Fatal("missing hybrid key share")
	}

	padded := helloMessage(extension(51, make([]byte, 1216)), extension(21, make([]byte, 6000)), sni("CDN.Example"))
	for _, msg := range [][]byte{body, padded} {
		wire := bytes.Join([][]byte{handshakeRecord(msg[:2]), handshakeRecord(msg[2:48]), handshakeRecord(msg[48:])}, nil)
		for _, step := range []int{1, 2, 3, 5, 17, 1460, prefixLimit} {
			if host, proto := observeChunks(wire, step); host != "cdn.example" || proto != "tls" {
				t.Fatalf("%d bytes, step %d: %q %q", len(msg), step, host, proto)
			}
		}
		for i := range wire {
			if host, _ := observeChunks(wire[:i], prefixLimit); host != "" {
				t.Fatalf("name on truncated hello at %d", i)
			}
		}
	}
}

func TestObserveHTTP(t *testing.T) {
	for _, method := range strings.Fields("GET POST HEAD PUT DELETE OPTIONS PATCH CONNECT") {
		target := "/file?download"
		if method == "CONNECT" {
			target = "cdn.example:8443"
		}
		wire := []byte(method + " " + target + " HTTP/1.1\r\nX-Host: other\r\nmalformed\r\nhOsT:\tCDN.example.:8443 \r\n\r\n")
		for step := 1; step <= len(wire); step++ {
			if host, proto := observeChunks(wire, step); host != "cdn.example" || proto != "http" {
				t.Fatalf("%s, step %d: %q %q", method, step, host, proto)
			}
		}
	}
}

// A server goes by the request's target before its Host (RFC 9112 section 3.2.2), so a request that names
// two hosts names none.
func TestObserveHTTPAuthority(t *testing.T) {
	const abs = "GET http://CDN.example:80/file?u=http://other.example HTTP/1.1\r\n"
	for _, tc := range []struct{ what, wire, want string }{
		{"a target and its Host", abs + "Host: cdn.example\r\n\r\n", "cdn.example"},
		{"a target and its Host, on another port", abs + "Host: cdn.example.:8080\r\n\r\n", "cdn.example"},
		{"a target alone", "GET HTTP://cdn.example HTTP/1.0\r\n\r\n", "cdn.example"},
		{"a target with a query and no path", "GET https://cdn.example?a=/b HTTP/1.1\r\nHost: cdn.example\r\n\r\n", "cdn.example"},
		{"no path of its own", "OPTIONS * HTTP/1.1\r\nHost: cdn.example\r\n\r\n", "cdn.example"},
		{"a path that looks like a host", "GET //other.example/ HTTP/1.1\r\nHost: cdn.example\r\n\r\n", "cdn.example"},
		{"another Host than the target's", abs + "Host: other.example\r\n\r\n", ""},
		{"a target's address", "GET http://192.0.2.1/ HTTP/1.1\r\nHost: cdn.example\r\n\r\n", ""},
		{"a target's user", "GET http://cdn.example@other.example/ HTTP/1.1\r\nHost: cdn.example\r\n\r\n", ""},
		{"a target of another scheme", "GET ftp://cdn.example/ HTTP/1.1\r\nHost: cdn.example\r\n\r\n", ""},
		{"a target of no form", "GET cdn.example HTTP/1.1\r\nHost: cdn.example\r\n\r\n", ""},
		{"an empty Host", abs + "Host:\r\n\r\n", ""},
		{"CONNECT to another host", "CONNECT other.example:443 HTTP/1.1\r\nHost: cdn.example\r\n\r\n", ""},
		{"two Hosts", "GET / HTTP/1.1\r\nHost: cdn.example\r\nX: 1\r\nhost: other.example\r\n\r\n", ""},
		{"the same Host twice", "GET / HTTP/1.1\r\nHost: cdn.example\r\nHost: cdn.example\r\n\r\n", ""},
		{"a second Host spaced from its colon", "GET / HTTP/1.1\r\nHost: cdn.example\r\nHost : other.example\r\n\r\n", ""},
		{"a folded Host", "GET / HTTP/1.1\r\nHost: cdn.example\r\n other.example\r\n\r\n", ""},
		{"headers cut short", "GET / HTTP/1.1\r\nHost: cdn.example\r\n", ""},
		{"headers past the limit", "GET / HTTP/1.1\r\nHost: cdn.example\r\nX: " + strings.Repeat("a", prefixLimit) + "\r\n\r\n", ""},
	} {
		for _, step := range []int{1, 7, len(tc.wire)} {
			if host, _ := observeChunks([]byte(tc.wire), step); host != tc.want {
				t.Errorf("%s, step %d: %q, want %q", tc.what, step, host, tc.want)
			}
		}
	}
}

// Under Encrypted Client Hello the name outside is the provider's public one, wherever it stands.
func TestObserveEncryptedClientHelloNamesNothing(t *testing.T) {
	ech, outer := extension(0xfe0d, []byte("encrypted")), sni("cloudflare-ech.com")
	for what, extensions := range map[string][][]byte{"before the name": {ech, outer}, "after the name": {outer, ech}, "apart from it": {outer, extension(21, make([]byte, 500)), ech}} {
		for _, step := range []int{1, 48, prefixLimit} {
			if host, _ := observeChunks(handshakeRecord(helloMessage(extensions...)), step); host != "" {
				t.Errorf("%s, step %d: %q", what, step, host)
			}
		}
	}
	if host, _ := observeChunks(handshakeRecord(helloMessage(outer)), 1); host != "cloudflare-ech.com" {
		t.Errorf("without it: %q", host)
	}
}

func TestObserveInvalid(t *testing.T) {
	hello := helloMessage(sni("cdn.example"))
	bad := [][]byte{
		nil, {0, 1, 2, 3, 4}, {22, 3, 3, 0xff, 0xff}, {22, 3, 1, 0, 0},
		handshakeRecord(helloMessage()), handshakeRecord(helloMessage(extension(0xfe0d, []byte("encrypted.example")))),
		handshakeRecord(helloMessage(extension(0, vector16(append([]byte{1}, vector16([]byte("other.example"))...))))),
		handshakeRecord(helloMessage(sni("a.example"), sni("b.example"))),
		handshakeRecord(helloMessage(sni("a.example"), []byte{1, 2, 0, 3})),
		handshakeRecord(helloMessage(extension(21, make([]byte, prefixLimit)), sni("late.example"))),
		[]byte("SSH-2.0-server\r\nHost: bad.example\r\n"),
		[]byte("PROPFIND / HTTP/1.1\r\nHost: bad.example\r\n"),
		[]byte("GET / HTTP/1.1\r\n\r\nHost: body.example\r\n"),
		[]byte("GET / HTTP/1.1\r\nX: " + strings.Repeat("a", prefixLimit) + "\r\nHost: late.example\r\n"),
	}
	for _, offset := range []int{0, 1, 2, 3, 4, 38, 41, 45, 47, 51, 53, 56} {
		b := bytes.Clone(hello)
		b[offset] = 0xff
		bad = append(bad, handshakeRecord(b))
	}
	for _, name := range []string{"", "host:bad", "host:0", "host:65536", "127.0.0.1", "[::1]", ".test", "a..b", "-bad.example", "user@host", "x\x00y", strings.Repeat("a", 64) + ".net"} {
		bad = append(bad, handshakeRecord(helloMessage(sni(name))), []byte("GET / HTTP/1.1\r\nHost: "+name+"\r\n\r\n"))
	}
	for i, data := range bad {
		if host, _ := observeChunks(data, 1); host != "" {
			t.Errorf("case %d yielded %q", i, host)
		}
	}
}

func FuzzObservePrefix(f *testing.F) {
	f.Add(handshakeRecord(helloMessage(sni("one.example"))), uint16(1))
	f.Add([]byte("HEAD / HTTP/1.0\r\nHost: two.example:80\r\n\r\n"), uint16(5))
	f.Add([]byte{22, 3, 3, 0xff, 0xff}, uint16(0))
	f.Fuzz(func(t *testing.T, data []byte, step uint16) {
		want, protocol := observeChunks(data, prefixLimit)
		got, p := observeChunks(data, 1+int(step))
		if want != got || protocol != p || len(got) > 253 {
			t.Fatalf("fragmented %q/%q, single %q/%q", got, p, want, protocol)
		}
	})
}

func TestSmartDNSObserveUpload(t *testing.T) {
	for _, mode := range []string{"tls", "http", "fake", "clear", "idle", "other slot"} {
		t.Run(mode, func(t *testing.T) {
			events := new(FlowEvents)
			seen := make(chan FlowEvent, 6)
			send := func(e FlowEvent) { seen <- e }
			if mode != "idle" {
				scope := domain.SlotID("")
				if mode == "other slot" {
					scope = "other"
				}
				events.SetSink(scope, send)
			}
			relay, server := net.Pipe()
			defer server.Close()
			server.SetDeadline(time.Now().Add(3 * time.Second))
			l := smartListener(t, events, "network", SmartDNSOptions{
				Mark:     0x173,
				IsFakeIP: func(netip.Addr) bool { return mode == "fake" },
				Pin:      func(netip.Addr) (string, func(), bool) { return "pinned.example.net", func() {}, true },
				Dial:     func(context.Context, string, domain.RuleID, string) (net.Conn, error) { return relay, nil },
			})
			policy := smartPolicy(t, smartdns.ActionProxy)
			policy.MatchIP = func(netip.Addr, string) (domain.RuleID, bool, bool) { return "", false, true }
			if err := l.SetPolicy(policy); err != nil {
				t.Fatal(err)
			}
			c := dialTCP(t, tcpAddr(l.Listener))
			defer c.Close()
			// The first server byte must reach the client before any upload.
			if _, err := io.WriteString(server, "hello"); err != nil {
				t.Fatal(err)
			}
			mustRead(t, c, "hello")
			wire := []byte("GET / HTTP/1.1\r\nHost: cdn.example:81\r\n\r\n")
			if mode == "tls" {
				wire = handshakeRecord(helloMessage(sni("cdn.example")))
			}
			for i, part := range [][]byte{wire[:1], wire[1:8], wire[8:], wire} {
				if i == 1 && mode == "clear" {
					events.SetSink("", send)
				}
				if _, err := c.Write(part); err != nil {
					t.Fatal(err)
				}
				mustRead(t, server, string(part)) // No read-ahead, even on a single byte.
			}
			server.Close()
			c.Close()
			l.Close()
			close(seen)
			var got []FlowEvent
			for e := range seen {
				got = append(got, e)
			}
			if mode == "idle" || mode == "other slot" {
				if len(got) != 0 {
					t.Fatal(got)
				}
				return
			}
			dst := l.tcp.Addr().String()
			_, port, _ := net.SplitHostPort(dst)
			if mode == "fake" {
				dst = "pinned.example.net:" + port
			}
			if len(got) < 2 || got[0].Destination != dst || got[0].ID == 0 || !got[len(got)-1].Closed || got[len(got)-1].Destination != dst || got[len(got)-1].Up != uint64(2*len(wire)) {
				t.Fatal(got)
			}
			if mode == "http" || mode == "tls" {
				if len(got) != 3 || got[1].ID != got[0].ID || got[1].Destination != "cdn.example:"+port || got[1].OriginalDestination != dst || got[1].Protocol != mode || got[1].ClientIP != got[0].ClientIP {
					t.Fatal(got)
				}
			} else if len(got) != 2 {
				t.Fatal(got)
			}
		})
	}
}
