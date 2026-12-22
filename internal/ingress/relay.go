package ingress

import (
	"bytes"
	"errors"
	"io"
	"math"
	"net"
	"net/netip"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

// clientReader reads a client connection. While n bounds it, it is reading a
// request head under a fixed deadline; once idle is set, each Read extends the deadline.
type clientReader struct {
	c    net.Conn
	n    int64
	idle time.Duration
}

func (r *clientReader) Read(p []byte) (int, error) {
	if r.n <= 0 {
		return 0, io.EOF
	}
	if int64(len(p)) > r.n {
		p = p[:r.n]
	}
	if r.idle > 0 {
		r.c.SetReadDeadline(time.Now().Add(r.idle))
	}
	n, err := r.c.Read(p)
	r.n -= int64(n)
	return n, err
}

func (r *clientReader) head(limit int64, deadline time.Duration) {
	r.n, r.idle = limit, 0
	r.c.SetDeadline(time.Now().Add(deadline))
}

func (r *clientReader) stream(idle time.Duration) {
	r.n, r.idle = math.MaxInt64, idle
	r.c.SetDeadline(time.Time{})
}

// idleConn extends a deadline before each Read and Write.
type idleConn struct {
	net.Conn
	idle time.Duration
}

func (c idleConn) Read(p []byte) (int, error) {
	c.SetReadDeadline(time.Now().Add(c.idle))
	return c.Conn.Read(p)
}

func (c idleConn) Write(p []byte) (int, error) {
	c.SetWriteDeadline(time.Now().Add(c.idle))
	return c.Conn.Write(p)
}

type closeWriter interface{ CloseWrite() error }

var relayBuffers = sync.Pool{New: func() any { return new([8 << 10]byte) }}

// pipe relays client (read through r, which may hold buffered bytes) and up until
// both directions end, either fails, or neither moves a byte for tcpIdle, or for tcpHalf once
// client is done sending. The core isn't told that it is: it can't tell the server, and would end
// the connection after a second of quiet.
func (l *Listener) pipe(client net.Conn, r io.Reader, up *meter) {
	idle := l.h.lim.tcpIdle
	var stop sync.Once
	closeBoth := func() {
		stop.Do(func() {
			client.Close()
			up.Close()
		})
	}
	// One idle clock covers both directions, including time waiting for the
	// response header while a request is still being uploaded.
	timer := time.AfterFunc(idle, closeBoth)
	defer timer.Stop()
	var mu sync.Mutex
	limit := idle
	progress := func() {
		mu.Lock()
		defer mu.Unlock()
		timer.Reset(limit)
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		if err := download(client, up, idle, progress); err == nil || errors.Is(err, io.EOF) {
			if cw, ok := client.(closeWriter); ok && cw.CloseWrite() == nil {
				return
			}
		}
		closeBoth()
	}()
	// Only wrap the upload. Downloads still see the raw socket for splice,
	// and ordinary meters need no per-write recording check.
	var upload net.Conn = up
	if up.observe != nil {
		upload = &observedUpload{Conn: up, observer: up.observe}
		up.observe = nil
	}
	if errors.Is(copyStream(upload, r, idle, progress), io.EOF) {
		mu.Lock()
		limit = l.h.lim.tcpHalf
		mu.Unlock()
		progress()
		l.finished(up)
	} else {
		closeBoth()
	}
	<-done
	closeBoth()
}

type observedUpload struct {
	net.Conn
	observer *uploadObserver
}

func (u *observedUpload) Write(p []byte) (int, error) {
	n, err := u.Conn.Write(p)
	if u.observer != nil && n > 0 && u.observer.wrote(p[:n]) {
		u.observer = nil
	}
	return n, err
}

func copyStream(dst net.Conn, src io.Reader, idle time.Duration, progress func()) error {
	buf := relayBuffers.Get().(*[8 << 10]byte)
	defer relayBuffers.Put(buf)
	for {
		n, err := src.Read(buf[:])
		if n > 0 {
			progress()
			dst.SetWriteDeadline(time.Now().Add(idle))
			if _, werr := dst.Write(buf[:n]); werr != nil {
				return werr
			}
		}
		if err != nil {
			return err
		}
	}
}

// Only the download goroutine may wait for the VLESS response. A request-first
// server won't send it until the other goroutine has forwarded the request.
func download(client net.Conn, up *meter, idle time.Duration, progress func()) error {
	raw := up.Conn
	if v, ok := raw.(interface{ ReadyRawConn() (net.Conn, error) }); ok {
		var err error
		if raw, err = v.ReadyRawConn(); err != nil {
			return err
		}
	}
	dst, tcp := client.(*net.TCPConn)
	src, unix := raw.(*net.UnixConn)
	if !tcp || !unix {
		return copyStream(client, up, idle, progress)
	}

	// TCPConn.ReadFrom recognizes a LimitedReader over a UnixConn and uses
	// splice on Linux. Bound each call by time too: a slow stream may never
	// fill a slice before idle. Past that the next byte is awaited on the caller's
	// clock alone, so a quiet stream costs no wakeups. Only a source timeout is safe
	// to retry, since a failed write may leave consumed bytes in the kernel pipe.
	const sliceSize = 256 << 10
	chunk := &io.LimitedReader{R: src}
	for {
		now := time.Now()
		writeBy := now.Add(idle)
		src.SetReadDeadline(now.Add(min(time.Second, idle/4)))
		dst.SetWriteDeadline(writeBy)
		chunk.N = sliceSize
		n, err := dst.ReadFrom(chunk)
		if n > 0 {
			up.down.Add(uint64(n))
			progress()
		}
		if isTimeout(err) && time.Now().Before(writeBy) {
			if err = awaitData(src); err == nil {
				continue
			}
		}
		if err != nil || n < sliceSize {
			return err
		}
	}
}

// awaitData waits until src has something to read or has ended, and reads none of it.
func awaitData(src *net.UnixConn) error {
	src.SetReadDeadline(time.Time{})
	raw, err := src.SyscallConn()
	if err != nil {
		return err
	}
	return raw.Read(func(fd uintptr) bool {
		var b [1]byte
		_, _, err := syscall.Recvfrom(int(fd), b[:], syscall.MSG_PEEK)
		return err != syscall.EAGAIN
	})
}

// A forward distinguishes the same peer on different devices and local
// addresses. Each SOCKS association has its own table and keys by target.
type udpKey struct {
	bridge   *bridgeBind
	peer     netip.AddrPort
	localDst netip.Addr
	target   string
}

// udpFlow is one upstream UDP conversation: a forward's peer or a SOCKS association's target.
type udpFlow struct {
	localDst netip.Addr // Forward replies use this source on owner.bridge.
	owner    *session
	peer     netip.AddrPort // Where replies go.
	hdr      []byte         // The SOCKS header replies carry; empty for a forward.
	queue    chan []byte
	dead     chan struct{}
	last     atomic.Int64
}

func (f *udpFlow) touch() { f.last.Store(time.Now().UnixNano()) }

// udpTable keeps at most max flows by key. Each dials once through the core and
// ends when idle, when its upstream fails, or when its session ends.
type udpTable struct {
	l       *Listener
	owner   *session // Shared by SOCKS targets. A forward creates one session per peer.
	max     int
	deliver func(f *udpFlow, payload []byte)

	flows map[udpKey]*udpFlow // Guarded by l.mu, including removal on client close.
}

const udpQueue = 32

// send queues a copy of payload to key's flow, starting it if there is room; it drops otherwise.
func (t *udpTable) send(key udpKey, hdr, payload []byte) {
	n := int64(len(payload))
	t.l.mu.Lock()
	if t.l.closed || key.bridge.ctx.Err() != nil || t.owner != nil && t.owner.ctx.Err() != nil {
		t.l.mu.Unlock()
		return
	}
	f, found := t.flows[key]
	if !found {
		if len(t.flows) >= t.max || !t.l.takeFlow() {
			t.l.mu.Unlock()
			t.l.dropped("UDP datagrams")
			return
		}
		owner := t.owner
		if owner == nil {
			owner = key.bridge.newSession(key.peer.Addr(), nil)
		}
		f = &udpFlow{owner: owner, localDst: key.localDst, peer: key.peer, hdr: bytes.Clone(hdr), queue: make(chan []byte, udpQueue), dead: make(chan struct{})}
		f.touch()
		t.flows[key] = f
	}
	// Enqueued under the lock, so nothing lands on a flow after remove drained it.
	if t.l.udpQueued.Add(n) > t.l.h.lim.udpQueued {
		t.l.udpQueued.Add(-n)
	} else {
		select {
		case f.queue <- bytes.Clone(payload):
		default:
			t.l.udpQueued.Add(-n)
		}
	}
	t.l.mu.Unlock()
	if !found && !t.l.spawn(func() { t.run(key, f) }) {
		t.remove(key, f)
	}
}

// remove drops f once, returning its place and the bytes still queued on it.
func (t *udpTable) remove(key udpKey, f *udpFlow) {
	t.l.mu.Lock()
	defer t.l.mu.Unlock()
	t.removeLocked(key, f)
}

func (t *udpTable) removeLocked(key udpKey, f *udpFlow) {
	if t.flows[key] != f {
		return
	}
	delete(t.flows, key)
	if t.owner == nil {
		f.owner.cancel()
	}
	t.l.udpFlows.Add(-1)
	for {
		select {
		case p := <-f.queue:
			t.l.udpQueued.Add(-int64(len(p)))
		default:
			return
		}
	}
}

func (t *udpTable) run(key udpKey, f *udpFlow) {
	defer t.remove(key, f)
	c, err := t.l.dialTracked(f.owner, "udp", key.target)
	if err != nil {
		return
	}
	if f.owner.ctx.Err() != nil || !t.l.spawn(func() { t.read(f, c) }) {
		t.l.release(c)
		return
	}
	defer func() {
		c.Close() // Unblock the reader before a terminal event waits for it.
		t.l.untrack(c, f.dead)
	}()
	idle := t.l.h.lim.udpIdle
	timer := time.NewTimer(idle)
	defer timer.Stop()
	for {
		select {
		case p := <-f.queue:
			t.l.udpQueued.Add(-int64(len(p)))
			c.SetWriteDeadline(time.Now().Add(idle))
			if _, err := c.Write(p); err != nil {
				return
			}
			f.touch()
		case <-timer.C:
			left := idle - time.Since(time.Unix(0, f.last.Load()))
			if left <= 0 {
				return
			}
			timer.Reset(left)
		case <-f.dead:
			return
		case <-f.owner.ctx.Done():
			return
		}
	}
}

func (t *udpTable) read(f *udpFlow, c net.Conn) {
	defer close(f.dead)
	buf := make([]byte, 64<<10)
	for {
		n, err := c.Read(buf)
		if n > 0 && f.owner.ctx.Err() == nil {
			f.touch()
			t.deliver(f, buf[:n])
		}
		if err != nil {
			return
		}
	}
}
