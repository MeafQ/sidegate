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

// pipe relays client (read through r, which may hold buffered bytes) and up until
// both directions end, either fails, or neither moves a byte for idle.
func pipe(client net.Conn, r io.Reader, up net.Conn, idle time.Duration) {
	var last atomic.Int64
	last.Store(time.Now().UnixNano())
	var stop sync.Once
	closeBoth := func() {
		stop.Do(func() {
			client.Close()
			up.Close()
		})
	}
	half := func(dst, src net.Conn, r io.Reader) {
		buf := make([]byte, 32<<10)
		for {
			src.SetReadDeadline(time.Now().Add(idle))
			n, err := r.Read(buf)
			if n > 0 {
				last.Store(time.Now().UnixNano())
				dst.SetWriteDeadline(time.Now().Add(idle))
				if _, werr := dst.Write(buf[:n]); werr != nil {
					closeBoth()
					return
				}
			}
			if err == nil {
				continue
			}
			var ne net.Error
			if errors.As(err, &ne) && ne.Timeout() && time.Since(time.Unix(0, last.Load())) < idle {
				continue
			}
			if errors.Is(err, io.EOF) {
				if cw, ok := dst.(closeWriter); ok && cw.CloseWrite() == nil {
					return
				}
			}
			closeBoth()
			return
		}
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		half(client, up, up)
	}()
	half(up, client, r)
	<-done
	closeBoth()
}

// udpFlow is one upstream UDP conversation: a forward's peer or a SOCKS association's target.
type udpFlow struct {
	owner *session
	peer  netip.AddrPort // Where replies go.
	hdr   []byte         // The SOCKS header replies carry; empty for a forward.
	queue chan []byte
	dead  chan struct{}
	last  atomic.Int64
}

func (f *udpFlow) touch() { f.last.Store(time.Now().UnixNano()) }

// udpTable keeps at most max flows by key. Each dials once through the core and
// ends when idle, when its upstream fails, or when its session ends.
type udpTable struct {
	l       *Listener
	owner   *session // Shared by SOCKS targets. A forward creates one session per peer.
	max     int
	deliver func(f *udpFlow, payload []byte)

	flows map[string]*udpFlow // Guarded by l.mu, including removal on client close.
}

const udpQueue = 32

// send queues a copy of payload to key's flow, starting it if there is room; it drops otherwise.
func (t *udpTable) send(key, address string, peer netip.AddrPort, hdr, payload []byte) {
	n := int64(len(payload))
	t.l.mu.Lock()
	if t.l.closed || t.owner != nil && t.owner.ctx.Err() != nil {
		t.l.mu.Unlock()
		return
	}
	f, found := t.flows[key]
	if !found {
		if len(t.flows) >= t.max || !t.l.takeFlow() {
			t.l.mu.Unlock()
			return
		}
		owner := t.owner
		if owner == nil {
			owner = t.l.newSession(peer.Addr(), nil)
		}
		f = &udpFlow{owner: owner, peer: peer, hdr: bytes.Clone(hdr), queue: make(chan []byte, udpQueue), dead: make(chan struct{})}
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
	if !found && !t.l.spawn(func() { t.run(key, address, f) }) {
		t.remove(key, f)
	}
}

// remove drops f once, returning its place and the bytes still queued on it.
func (t *udpTable) remove(key string, f *udpFlow) {
	t.l.mu.Lock()
	defer t.l.mu.Unlock()
	t.removeLocked(key, f)
}

func (t *udpTable) removeLocked(key string, f *udpFlow) {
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

func (t *udpTable) run(key, address string, f *udpFlow) {
	defer t.remove(key, f)
	c, err := t.l.dialTracked(f.owner, "udp", address)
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
