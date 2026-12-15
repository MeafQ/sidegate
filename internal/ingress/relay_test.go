package ingress

import (
	"bytes"
	"io"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// delayedResponse stands in for Xray: no response header before the request.
// Read fails if the relay keeps using the wrapper after consuming the header.
type delayedResponse struct{ *net.UnixConn }

func (c delayedResponse) ReadyRawConn() (net.Conn, error) {
	var h [2]byte
	_, err := io.ReadFull(c.UnixConn, h[:])
	return c.UnixConn, err
}

func (c delayedResponse) Read([]byte) (int, error) { return 0, io.ErrUnexpectedEOF }

func relayPair(t *testing.T, idle time.Duration) (*net.TCPConn, *net.UnixConn, *meter, chan struct{}) {
	t.Helper()
	ln, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	client := dialTCP(t, ln.Addr().String()).(*net.TCPConn)
	accepted, err := ln.AcceptTCP()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { accepted.Close() })

	dir, err := os.MkdirTemp("/tmp", "relay")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	socket := &net.UnixAddr{Name: filepath.Join(dir, "up"), Net: "unix"}
	unix, err := net.ListenUnix("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	defer unix.Close()
	up, err := net.DialUnix("unix", nil, socket)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { up.Close() })
	server, err := unix.AcceptUnix()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { server.Close() })
	server.SetDeadline(time.Now().Add(5 * time.Second))
	m := &meter{Conn: delayedResponse{up}}
	done := make(chan struct{})
	go func() {
		defer close(done)
		pipe(accepted, accepted, m, idle)
	}()
	return client, server, m, done
}

func TestRelayRequestFirstLargeDownload(t *testing.T) {
	client, server, m, done := relayPair(t, 3*time.Second)
	if _, err := io.WriteString(client, "request"); err != nil {
		t.Fatal(err)
	}
	client.CloseWrite()
	if request, err := io.ReadAll(server); err != nil || string(request) != "request" {
		t.Fatalf("upstream waiting for request before responding: %q, %v", request, err)
	}
	body := bytes.Repeat([]byte("123456789abcdef"), 300001)
	go func() {
		server.Write(append([]byte{0, 0}, body...))
		server.CloseWrite()
	}()
	got, err := io.ReadAll(client)
	if err != nil || !bytes.Equal(got, body) {
		t.Fatalf("got %d bytes, want %d intact: %v", len(got), len(body), err)
	}
	waitClosed(t, done)
	if m.up.Load() != 7 || m.down.Load() != uint64(len(body)) {
		t.Fatalf("meter counted %d up, %d down", m.up.Load(), m.down.Load())
	}
}

func TestRelaySlowProgressAndIdle(t *testing.T) {
	const idle = 300 * time.Millisecond
	client, server, m, done := relayPair(t, idle)
	// Keep uploading for longer than idle before seeing a response.
	for range 10 {
		io.WriteString(client, "a")
		mustRead(t, server, "a")
		time.Sleep(idle / 6)
	}
	server.Write([]byte{0, 0})
	for range 16 {
		io.WriteString(server, "b")
		mustRead(t, client, "b")
		time.Sleep(idle / 6)
	}
	if m.down.Load() == 0 {
		t.Fatal("no download progress visible while the stream is open")
	}
	waitClosed(t, done)
	if m.up.Load() != 10 || m.down.Load() != 16 {
		t.Fatalf("meter counted %d up, %d down", m.up.Load(), m.down.Load())
	}
}
