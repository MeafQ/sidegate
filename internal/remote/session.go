package remote

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"

	"sidegate/internal/noise"
	"sidegate/internal/relay"
)

const (
	// MaxUnconfirmed bounds the sessions on one socket, of either pattern, whose first transport
	// message hasn't decrypted yet.
	MaxUnconfirmed = 16
	// inboxSize holds more than the relay lets one client queue toward the gateway.
	inboxSize = 64
	// opTimeout bounds what the host is asked while a session confirms.
	opTimeout = 10 * time.Second
)

// confirmWithin is how long a session has from PEER_JOINED to its confirmed HELLO or PAIR_CONFIRM.
var confirmWithin = 15 * time.Second

type deviceKey struct{}

// WithDevice is ctx for a request a paired device sent.
func WithDevice(ctx context.Context, id string) context.Context {
	return context.WithValue(ctx, deviceKey{}, id)
}

// DeviceOf names the device a request came from, when it came through the tunnel.
func DeviceOf(ctx context.Context) (string, bool) {
	id, ok := ctx.Value(deviceKey{}).(string)
	return id, ok && id != ""
}

var errProtocol = errors.New("remote: the client broke the protocol")

// peer is one browser's session. Its frames are handled in order on its own goroutine; its requests and
// its event stream run on goroutines of their own, which share its credit.
type peer struct {
	rc     *relayConn
	id     uint32
	ctx    context.Context
	cancel context.CancelFunc
	inbox  chan []byte
	ready  atomic.Bool

	// The handshake's, set on run's goroutine before ready.
	sess    *noise.Session
	pairing bool
	tokenID [TokenIDSize]byte
	pub     [32]byte

	mu       sync.Mutex
	deviceID string
	reqs     map[uint32]*request
	refusing int // Refusals waiting to go out, at most MaxInFlight.
	events   context.CancelFunc
	credits  int
	granted  chan struct{} // Closed when credit is granted, then replaced.

	sendMu sync.Mutex // Holds a message's encryption and its write together, so nonces arrive in order.
}

// request is one REQ being received or answered.
type request struct {
	head    ReqHead
	body    bytes.Buffer
	cancel  context.CancelFunc
	ctx     context.Context
	started bool
	refused bool // Answered already; later chunks are dropped.
}

func newPeer(rc *relayConn, id uint32) *peer {
	ctx, cancel := context.WithCancel(rc.ctx)
	return &peer{rc: rc, id: id, ctx: ctx, cancel: cancel, inbox: make(chan []byte, inboxSize), reqs: map[uint32]*request{}, granted: make(chan struct{})}
}

func (p *peer) device() string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.deviceID
}

func (p *peer) close() { p.cancel() }

// run handles the session's frames until it ends, kicking it on a broken handshake or protocol, and when
// it isn't confirmed within confirmWithin.
func (p *peer) run() {
	deadline := time.NewTimer(confirmWithin)
	defer deadline.Stop()
	for {
		select {
		case <-p.ctx.Done():
			return
		case <-deadline.C:
			if !p.ready.Load() {
				p.rc.kick(p)
				return
			}
		case frame := <-p.inbox:
			if err := p.handle(frame); err != nil {
				p.rc.kick(p)
				return
			}
		}
	}
}

func (p *peer) handle(frame []byte) error {
	if p.sess == nil {
		return p.handshake(frame)
	}
	msg, err := p.sess.Decrypt(frame)
	if err != nil || len(msg) == 0 {
		return errProtocol
	}
	if !p.ready.Load() {
		return p.confirm(msg)
	}
	switch msg[0] {
	case MsgReq:
		return p.request(msg)
	case MsgReqCancel:
		id, err := ParseU32(msg)
		if err != nil {
			return err
		}
		p.mu.Lock()
		if r := p.reqs[id]; r != nil {
			r.cancel()
			if !r.started {
				delete(p.reqs, id)
			}
		}
		p.mu.Unlock()
	case MsgCredit:
		n, err := ParseU32(msg)
		if err != nil {
			return err
		}
		p.grant(n)
	case MsgEventsSub:
		if len(msg) != 2 || msg[1] > 1 {
			return errProtocol
		}
		p.subscribe(msg[1] == 1)
	default:
		return errProtocol
	}
	return nil
}

// handshake answers the client's first frame. Nothing it says is kept before it confirms the session.
func (p *peer) handshake(frame []byte) error {
	if len(frame) < 1 {
		return errProtocol
	}
	cfg := noise.ResponderConfig{Prologue: Prologue(p.rc.cfg.GatewayID), Static: p.rc.cfg.Key}
	var msg1 []byte
	switch frame[0] {
	case HandshakeIK:
		var device string
		cfg.Pattern, msg1 = noise.IK, frame[1:]
		cfg.Authorize = func(pub [32]byte) error {
			id, ok := p.rc.e.o.Host.Device(pub)
			if !ok {
				return errProtocol
			}
			device = id
			return nil
		}
		defer func() {
			p.mu.Lock()
			p.deviceID = device
			p.mu.Unlock()
		}()
	case HandshakePair:
		if len(frame) < 1+TokenIDSize {
			return errProtocol
		}
		copy(p.tokenID[:], frame[1:1+TokenIDSize])
		tok, ok := p.rc.e.o.Tokens.Peek(p.tokenID)
		if !ok {
			return errProtocol
		}
		cfg.Pattern, cfg.PSK, msg1, p.pairing = noise.IKpsk2, tok.Secret[:], frame[1+TokenIDSize:], true
	default:
		return errProtocol
	}
	r, err := noise.NewResponder(cfg)
	if err != nil {
		return err
	}
	if _, err := r.ReadMessage1(msg1); err != nil {
		return err
	}
	msg2, sess, err := r.WriteMessage2(nil)
	if err != nil {
		return err
	}
	p.sess, p.pub = sess, r.RemoteStatic()
	return p.rc.write(websocket.MessageBinary, relay.DataFrame(p.id, msg2))
}

// confirm takes the first transport message, which proves the client's key and, pairing, the token. Only
// now does a pairing use its token up and store the device.
func (p *peer) confirm(msg []byte) error {
	ctx, cancel := context.WithTimeout(p.ctx, opTimeout)
	defer cancel()
	host := p.rc.e.o.Host
	var device string
	switch {
	case p.pairing && msg[0] == MsgPairConfirm:
		var in PairConfirm
		if json.Unmarshal(msg[1:], &in) != nil {
			return errProtocol
		}
		tok, ok := p.rc.e.o.Tokens.Consume(p.tokenID)
		if !ok {
			return errProtocol
		}
		id, err := host.Pair(ctx, p.pub, in.Name, tok)
		if err != nil {
			return err
		}
		device = id
	case !p.pairing && msg[0] == MsgHello:
		device = p.device()
		if err := host.Hello(ctx, device, p.pub); err != nil {
			return err
		}
	default:
		return errProtocol
	}
	p.mu.Lock()
	p.deviceID, p.credits = device, InitialCredit
	p.mu.Unlock()
	// A Kick of the device that ran before deviceID was set missed this session: the device must still be
	// paired to this key now, or a Kick from here on finds it.
	if id, ok := host.Device(p.pub); !ok || id != device {
		return errProtocol
	}
	reply := MsgHelloOK
	if p.pairing {
		reply = MsgPairOK
	}
	body, _ := json.Marshal(Hello{DeviceID: device, Version: p.rc.e.o.Version()})
	if err := p.send(append([]byte{reply}, body...)); err != nil {
		return err
	}
	p.ready.Store(true)
	p.rc.online()
	return nil
}

// send seals one message and writes it.
func (p *peer) send(msg []byte) error {
	p.sendMu.Lock()
	defer p.sendMu.Unlock()
	if p.ctx.Err() != nil {
		return p.ctx.Err()
	}
	sealed, err := p.sess.Encrypt(msg)
	if err != nil {
		return err
	}
	return p.rc.write(websocket.MessageBinary, relay.DataFrame(p.id, sealed))
}

// grant adds credit, up to MaxCredit.
func (p *peer) grant(n uint32) {
	p.mu.Lock()
	p.credits = int(min(uint32(p.credits)+min(n, MaxCredit), MaxCredit))
	close(p.granted)
	p.granted = make(chan struct{})
	p.mu.Unlock()
}

// spend waits for one credit.
func (p *peer) spend(ctx context.Context) error {
	for {
		p.mu.Lock()
		if p.credits > 0 {
			p.credits--
			p.mu.Unlock()
			return nil
		}
		wait := p.granted
		p.mu.Unlock()
		select {
		case <-wait:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

func (p *peer) subscribe(on bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	switch {
	case on && p.events == nil:
		ctx, cancel := context.WithCancel(p.ctx)
		p.events = cancel
		go p.pump(ctx)
	case !on && p.events != nil:
		p.events()
		p.events = nil
	}
}

// pump sends each change event as it comes, one credit each.
func (p *peer) pump(ctx context.Context) {
	changes := p.rc.e.o.Host.Events(ctx)
	for {
		select {
		case <-ctx.Done():
			return
		case e, open := <-changes:
			if !open {
				return
			}
			if p.spend(ctx) != nil || p.send(append([]byte{MsgEvent}, e...)) != nil {
				return
			}
		}
	}
}

// request takes one chunk of a request, and starts it once its last chunk is in.
func (p *peer) request(msg []byte) error {
	id, flags, head, body, err := ParseChunk(msg)
	if err != nil {
		return err
	}
	p.mu.Lock()
	r := p.reqs[id]
	p.mu.Unlock()
	if flags&FlagFirst != 0 {
		if r != nil {
			return errProtocol
		}
		p.mu.Lock()
		over := len(p.reqs) >= MaxInFlight
		p.mu.Unlock()
		if over {
			// Never held: its later chunks find no request and are dropped.
			return p.refuse(id, nil, http.StatusTooManyRequests)
		}
		r = &request{}
		r.ctx, r.cancel = context.WithCancel(p.ctx)
		p.mu.Lock()
		p.reqs[id] = r
		p.mu.Unlock()
		if json.Unmarshal(head, &r.head) != nil || !strings.HasPrefix(r.head.Path, "/") {
			if err := p.refuse(id, r, http.StatusBadRequest); err != nil {
				return err
			}
		}
	} else if r == nil || r.started {
		return nil // A chunk of a request cancelled, answered or never held: nothing waits for it.
	}
	if r.refused {
		if flags&FlagLast != 0 {
			p.done(id, r)
		}
		return nil
	}
	if r.body.Len()+len(body) > MaxRequestBody {
		if err := p.refuse(id, r, http.StatusRequestEntityTooLarge); err != nil {
			return err
		}
		if flags&FlagLast != 0 {
			p.done(id, r)
		}
		return nil
	}
	r.body.Write(body)
	switch {
	case flags&FlagLast == 0:
	case r.ctx.Err() != nil:
		p.done(id, r) // Cancelled before it was all in.
	default:
		r.started = true
		go p.serve(id, r)
	}
	return nil
}

// errRefusals ends a session whose refusals wait on credit it doesn't grant while it sends more.
var errRefusals = errors.New("remote: the client sent past its refusals")

// refuse answers a request the gateway won't run, and drops its later chunks (r is nil for one never
// held). At most MaxInFlight refusals wait for credit at once: one past them ends the session.
func (p *peer) refuse(id uint32, r *request, status int) error {
	if r != nil {
		r.refused = true
	}
	p.mu.Lock()
	full := p.refusing >= MaxInFlight
	if !full {
		p.refusing++
	}
	p.mu.Unlock()
	if full {
		return errRefusals
	}
	go func() {
		defer func() {
			p.mu.Lock()
			p.refusing--
			p.mu.Unlock()
		}()
		w := newRespWriter(p, id, p.ctx)
		w.WriteHeader(status)
		w.finish()
	}()
	return nil
}

func (p *peer) done(id uint32, r *request) {
	r.cancel()
	p.mu.Lock()
	if p.reqs[id] == r {
		delete(p.reqs, id)
	}
	p.mu.Unlock()
}

// forwarded are the request headers the tunnel carries to the API; nothing else of the client's is heard.
var forwarded = []string{"Content-Type", "Accept", "If-Match", "If-None-Match", "Idempotency-Key", "X-Sidegate-Csrf"}

// serve answers one request through the host.
func (p *peer) serve(id uint32, r *request) {
	defer p.done(id, r)
	w := newRespWriter(p, id, r.ctx)
	defer func() {
		if v := recover(); v != nil {
			log.Printf("remote: request %s %s: %v", r.head.Method, r.head.Path, v)
			p.rc.kick(p)
		}
	}()
	req, err := http.NewRequestWithContext(WithDevice(r.ctx, p.device()), r.head.Method, "http://remote"+r.head.Path, io.NopCloser(&r.body))
	if err != nil {
		w.WriteHeader(http.StatusBadRequest)
		w.finish()
		return
	}
	req.ContentLength = int64(r.body.Len())
	for _, name := range forwarded {
		for key, value := range r.head.Headers {
			if strings.EqualFold(key, name) {
				req.Header.Set(name, value)
			}
		}
	}
	req.RemoteAddr = "remote"
	p.rc.e.o.Host.ServeHTTP(w, req)
	w.finish()
}

// respWriter streams an answer as RESP chunks of up to MaxChunk bytes, each on one credit.
type respWriter struct {
	p       *peer
	id      uint32
	ctx     context.Context
	header  http.Header
	status  int
	buf     []byte
	sent    bool // The first chunk is out.
	written bool // WriteHeader ran.
	failed  bool
}

func newRespWriter(p *peer, id uint32, ctx context.Context) *respWriter {
	return &respWriter{p: p, id: id, ctx: ctx, header: http.Header{}}
}

func (w *respWriter) Header() http.Header { return w.header }

func (w *respWriter) WriteHeader(status int) {
	if !w.written {
		w.written, w.status = true, status
	}
}

func (w *respWriter) Write(b []byte) (int, error) {
	w.WriteHeader(http.StatusOK)
	if w.failed {
		return 0, io.ErrClosedPipe
	}
	w.buf = append(w.buf, b...)
	for len(w.buf) >= MaxChunk {
		if err := w.chunk(w.buf[:MaxChunk], false); err != nil {
			return 0, err
		}
		w.buf = w.buf[MaxChunk:]
	}
	return len(b), nil
}

// Flush sends what is buffered.
func (w *respWriter) Flush() {
	w.WriteHeader(http.StatusOK)
	if len(w.buf) > 0 || !w.sent {
		if w.chunk(w.buf, false) == nil {
			w.buf = nil
		}
	}
}

// finish sends the last chunk.
func (w *respWriter) finish() {
	w.WriteHeader(http.StatusOK)
	w.chunk(w.buf, true)
	w.buf = nil
}

func (w *respWriter) chunk(body []byte, last bool) error {
	if w.failed {
		return io.ErrClosedPipe
	}
	var flags byte
	var head []byte
	if !w.sent {
		flags |= FlagFirst
		h := RespHead{Status: w.status, Headers: map[string]string{}}
		for key := range w.header {
			h.Headers[key] = w.header.Get(key)
		}
		head, _ = json.Marshal(h)
	}
	if last {
		flags |= FlagLast
	}
	err := w.p.spend(w.ctx)
	if err == nil {
		err = w.p.send(Chunk(MsgResp, w.id, flags, head, body))
	}
	if err != nil {
		w.failed = true
		return err
	}
	w.sent = true
	return nil
}
