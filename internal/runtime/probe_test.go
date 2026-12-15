package runtime

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"io"
	"net"
	"path/filepath"
	"testing"

	"sidegate/internal/domain"
	"sidegate/internal/ingress"
)

func TestVLESSRequestHeader(t *testing.T) {
	var user [16]byte
	user[0], user[15] = 0xaa, 0xbb
	got, err := vlessRequest(user, "tcp", "203.0.113.80:80")
	if err != nil {
		t.Fatal(err)
	}
	want := append(append([]byte{0}, user[:]...), 0, 1, 0, 80, 1, 203, 0, 113, 80)
	if !bytes.Equal(got, want) {
		t.Fatalf("header % x\nwant   % x", got, want)
	}
	got, err = vlessRequest(user, "udp", "example.com:53")
	if err != nil {
		t.Fatal(err)
	}
	if tail := got[17:]; !bytes.Equal(tail, append([]byte{0, 2, 0, 53, 2, 11}, "example.com"...)) {
		t.Fatalf("domain request % x", tail)
	}
	if _, err := vlessRequest(user, "icmp", "1.2.3.4:0"); err == nil {
		t.Error("icmp accepted")
	}
}

func TestVLESSResponseHeaderIsStrippedLazily(t *testing.T) {
	client, server := net.Pipe()
	go func() {
		server.Write([]byte{0, 2, 'x', 'y'})
		server.Write([]byte("payload"))
		server.Close()
	}()
	c := &vlessConn{Conn: client}
	got, err := io.ReadAll(c)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != "payload" {
		t.Fatalf("read %q", got)
	}
}

func TestVLESSDatagramsAreLengthFramed(t *testing.T) {
	client, server := net.Pipe()
	c := &vlessPacketConn{vlessConn: &vlessConn{Conn: client}}
	c.reader = bufio.NewReader(client)
	go func() {
		buf := make([]byte, 7)
		io.ReadFull(server, buf)
		server.Write([]byte{0, 0, 0, 3, 'a', 'b', 'c'})
	}()
	if _, err := c.Write([]byte("hello")); err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, 16)
	n, err := c.Read(buf)
	if err != nil || string(buf[:n]) != "abc" {
		t.Fatalf("read %q, %v", buf[:n], err)
	}
}

func TestDialUDPFramesADatagramThroughTheInbound(t *testing.T) {
	socket := filepath.Join(shortDir(t), probeSocket)
	inbound, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	defer inbound.Close()
	heard := make(chan []byte, 1)
	go func() {
		conn, err := inbound.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		buf := make([]byte, 26+2+5)
		if _, err := io.ReadFull(conn, buf); err != nil {
			return
		}
		heard <- buf
		conn.Write([]byte{0, 0, 0, 2, 'o', 'k'})
	}()
	route := ProbeRoute{inbound: socket}
	route.user[0] = 0xaa
	conn, err := route.Dial(context.Background(), "udp", "8.8.8.8:53")
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if _, err := conn.Write([]byte("hello")); err != nil {
		t.Fatal(err)
	}
	got := <-heard
	if want := append(append([]byte{0}, route.user[:]...), 0, 2, 0, 53, 1, 8, 8, 8, 8, 0, 5, 'h', 'e', 'l', 'l', 'o'); !bytes.Equal(got[:len(want)], want) {
		t.Fatalf("sent % x\nwant % x", got, want)
	}
	buf := make([]byte, 16)
	n, err := conn.Read(buf)
	if err != nil || string(buf[:n]) != "ok" {
		t.Fatalf("read %q, %v", buf[:n], err)
	}
}

// A process apart from the daemon reaches ref through the same socket and user the daemon's plan gave it.
func TestRouteAtIsTheRouteThePlanMounts(t *testing.T) {
	ref := domain.ServerRef{Lineage: "l1", Digest: domain.Digest{9}}
	r := RouteAt("/run/sidegate", ref)
	if r.Server != ref || r.inbound != filepath.Join(coreSockets("/run/sidegate"), probeSocket) || r.user != probeUser(ref) {
		t.Fatalf("%+v", r)
	}
}

func TestSmartDNSDialAndRawResponse(t *testing.T) {
	dir := shortDir(t)
	ln, err := net.Listen("unix", listenerSocket(dir, "lan", "tcp"))
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	c, err := smartDNSDial(dir, "lan")(t.Context(), "tcp", "media", "video.example:8443")
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	peer, err := ln.Accept()
	if err != nil {
		t.Fatal(err)
	}
	defer peer.Close()
	want, _ := vlessRequest(smartDNSUser("lan", "media"), "tcp", "video.example:8443")
	got := make([]byte, len(want))
	if _, err := io.ReadFull(peer, got); err != nil || !bytes.Equal(want, got) {
		t.Fatalf("request %x, want %x: %v", got, want, err)
	}
	peer.Write(append([]byte{0, 3, 1, 2, 3}, "payload"...))
	peer.Close()
	v := c.(*vlessConn)
	raw, err := v.ReadyRawConn()
	if _, ok := raw.(*net.UnixConn); err != nil || raw != v.Conn || !ok {
		t.Fatalf("raw response %T, %v", raw, err)
	}
	if again, err := v.ReadyRawConn(); err != nil || raw != again {
		t.Fatalf("second header read %T, %v", again, err)
	}
	if b, err := io.ReadAll(raw); err != nil || string(b) != "payload" {
		t.Fatalf("raw payload %q: %v", b, err)
	}
}

func TestVLESSRawResponseRejectsInvalidHeaders(t *testing.T) {
	for _, header := range [][]byte{{1, 0}, {0}, {0, 2, 1}} {
		client, server := net.Pipe()
		go func() {
			server.Write(header)
			server.Close()
		}()
		v := &vlessConn{Conn: client}
		if c, err := v.ReadyRawConn(); c != nil || err == nil {
			t.Errorf("accepted %x", header)
		}
		client.Close()
	}
}

func TestSmartDNSDialUDP(t *testing.T) {
	dir := shortDir(t)
	ln, err := net.Listen("unix", listenerSocket(dir, "lan", "udp"))
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	dial := smartDNSDial(dir, "lan")
	if _, err := dial(t.Context(), "icmp", "voice", "voice.example:50005"); err == nil {
		t.Fatal("accepted an invalid network")
	}
	c, err := dial(t.Context(), "udp", "voice", "voice.example:50005")
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	peer, err := ln.Accept()
	if err != nil {
		t.Fatal(err)
	}
	defer peer.Close()
	if _, err := c.Write([]byte("hi")); err != nil {
		t.Fatal(err)
	}
	want, _ := vlessRequest(smartDNSUser("lan", "voice"), "udp", "voice.example:50005")
	want = append(want, 0, 2, 'h', 'i')
	got := make([]byte, len(want))
	if _, err := io.ReadFull(peer, got); err != nil || !bytes.Equal(got, want) {
		t.Fatalf("request %x, want %x: %v", got, want, err)
	}
}

type frameRecorder struct {
	net.Conn
	writes int
	data   []byte
}

func (r *frameRecorder) Write(b []byte) (int, error) {
	r.writes++
	r.data = bytes.Clone(b)
	return len(b), nil
}

func TestVLESSUDPFrameBound(t *testing.T) {
	r := &frameRecorder{}
	c := &vlessPacketConn{vlessConn: &vlessConn{Conn: r}}
	for _, size := range []int{0, ingress.MaxUDPPayload, ingress.MaxUDPPayload + 1, 0xffff} {
		r.writes = 0
		data := bytes.Repeat([]byte{0x42}, size)
		if n, err := c.Write(data); n != size || err != nil || r.writes != 1 || len(r.data) != size+2 ||
			int(binary.BigEndian.Uint16(r.data)) != size || !bytes.Equal(r.data[2:], data) {
			t.Fatalf("payload %d: n=%d err=%v writes=%d frame=%d", size, n, err, r.writes, len(r.data))
		}
	}
	if n, err := c.Write(make([]byte, 0x10000)); n != 0 || err == nil || r.writes != 1 {
		t.Fatalf("oversized frame: n=%d err=%v writes=%d", n, err, r.writes)
	}
}
