package remote

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"errors"
	"log"
	"math/rand/v2"
	"net/http"
	"slices"
	"sync"
	"time"

	"github.com/coder/websocket"

	"sidegate/internal/relay"
)

// Host is what the engine asks of the daemon. Each method may be called from any goroutine.
type Host interface {
	// Device names the paired device holding a static key.
	Device(pub [32]byte) (id string, ok bool)
	// Pair stores the device a consumed token proved, and names it.
	Pair(ctx context.Context, pub [32]byte, name string, t Token) (deviceID string, err error)
	// Hello confirms a paired device's session: the device is still paired to that key.
	Hello(ctx context.Context, deviceID string, pub [32]byte) error
	// ServeHTTP answers a confirmed device's request, whose context carries DeviceOf.
	ServeHTTP(http.ResponseWriter, *http.Request)
	// Events is the change events, as JSON, until ctx ends.
	Events(ctx context.Context) <-chan []byte
	// Status hears the engine's status whenever it changes.
	Status(Status)
}

// Config is what the relay socket is opened with. Only a ready one opens it.
type Config struct {
	Enabled    bool
	RelayURL   string
	GatewayID  string
	GatewayTag string
	Key        *ecdh.PrivateKey
}

func (c Config) ready() bool {
	return c.Enabled && c.RelayURL != "" && c.GatewayID != "" && c.GatewayTag != "" && c.Key != nil
}

func (c Config) same(o Config) bool {
	key := func(k *ecdh.PrivateKey) []byte {
		if k == nil {
			return nil
		}
		return k.Bytes()
	}
	return c.Enabled == o.Enabled && c.RelayURL == o.RelayURL && c.GatewayID == o.GatewayID && c.GatewayTag == o.GatewayTag &&
		bytes.Equal(key(c.Key), key(o.Key))
}

// Status is how the relay socket stands: connected and how, or the last failure, and the paired devices
// with a confirmed session.
type Status struct {
	Connected bool
	Via       string
	Error     string
	Online    []string
}

func (s Status) same(o Status) bool {
	return s.Connected == o.Connected && s.Via == o.Via && s.Error == o.Error && slices.Equal(s.Online, o.Online)
}

// Options is an engine's fixed part.
type Options struct {
	Host   Host
	Tokens *Tokens
	// Version is the build's, which the relay announces and PAIR_OK and HELLO_OK carry.
	Version func() string
	// Exits are the servers the relay socket falls back through.
	Exits func() []Exit
	// AllowLoopback lets a test's relay be on this host.
	AllowLoopback bool
}

const (
	backoffMin   = time.Second
	backoffMax   = 30 * time.Second
	writeTimeout = 15 * time.Second
)

var (
	// pingEvery keeps NAT and an exit's idle timeout from dropping the socket with a text ping, which the
	// relay answers without waking: no binary frame goes while no browser is attached.
	pingEvery = 30 * time.Second
	// pongWithin is how long a ping waits for its pong before the socket counts as stalled.
	pongWithin = 20 * time.Second
	// rotationEvery is how often a socket through an exit checks the exit is still chosen, well inside
	// the two minutes a replaced exit drains for.
	rotationEvery = 15 * time.Second
)

var (
	errReconfigured = errors.New("remote: the configuration changed")
	errRotated      = errors.New("remote: the exit was replaced")
	errStalled      = errors.New("remote: the relay stopped answering pings")
)

// Engine keeps the relay socket open while remote access is on, and serves every session over it.
type Engine struct {
	o    Options
	dial dialer
	wake chan struct{}

	mu     sync.Mutex
	cfg    Config
	gen    uint64
	conn   *relayConn
	status Status
}

// New is an engine with no configuration: it opens nothing until Configure makes one ready.
func New(o Options) *Engine {
	if o.Tokens == nil {
		o.Tokens = &Tokens{}
	}
	if o.Version == nil {
		o.Version = func() string { return "dev" }
	}
	return &Engine{o: o, wake: make(chan struct{}, 1), dial: dialer{exits: o.Exits, allowLoopback: o.AllowLoopback, now: time.Now}}
}

// Configure replaces the configuration, and wakes the engine when it changed. It never blocks.
func (e *Engine) Configure(c Config) {
	if e == nil {
		return
	}
	e.mu.Lock()
	changed := !e.cfg.same(c)
	if changed {
		e.cfg = c
		e.gen++
	}
	e.mu.Unlock()
	if changed {
		select {
		case e.wake <- struct{}{}:
		default:
		}
	}
}

func (e *Engine) config() (Config, uint64) {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.cfg, e.gen
}

func (e *Engine) generation() uint64 {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.gen
}

// Status is how the engine stands now.
func (e *Engine) Status() Status {
	if e == nil {
		return Status{}
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	s := e.status
	s.Online = slices.Clone(s.Online)
	return s
}

// Kick ends every session of the named devices at once, and has the relay close their sockets. It never
// blocks.
func (e *Engine) Kick(deviceIDs ...string) {
	if e == nil || len(deviceIDs) == 0 {
		return
	}
	e.mu.Lock()
	rc := e.conn
	e.mu.Unlock()
	if rc != nil {
		rc.kickDevices(deviceIDs)
	}
}

// setStatus records s and tells the host when it changed.
func (e *Engine) setStatus(change func(*Status)) {
	e.mu.Lock()
	next := e.status
	next.Online = slices.Clone(next.Online)
	change(&next)
	if next.same(e.status) {
		e.mu.Unlock()
		return
	}
	e.status = next
	e.mu.Unlock()
	if e.o.Host != nil {
		e.o.Host.Status(next)
	}
}

// Run keeps the socket open while the configuration is ready, reconnecting with backoff, until ctx ends.
func (e *Engine) Run(ctx context.Context) error {
	backoff := time.Duration(0)
	for ctx.Err() == nil {
		cfg, gen := e.config()
		if !cfg.ready() {
			e.setStatus(func(s *Status) { *s = Status{} })
			select {
			case <-ctx.Done():
			case <-e.wake:
			}
			backoff = 0
			continue
		}
		ws, r, err := e.dial.dial(ctx, cfg, e.o.Version())
		if err == nil {
			backoff = 0
			e.setStatus(func(s *Status) { *s = Status{Connected: true, Via: r.via} })
			err = e.serve(ctx, ws, cfg, gen, r)
			e.setStatus(func(s *Status) { *s = Status{} }) // Disconnected, whatever comes next.
			if r.via == ViaDirect && errors.Is(err, errStalled) {
				e.dial.cool()
			}
			if errors.Is(err, errReconfigured) || errors.Is(err, errRotated) {
				continue
			}
		}
		if ctx.Err() != nil {
			break
		}
		log.Printf("remote: %v", err)
		e.setStatus(func(s *Status) { *s = Status{Error: err.Error()} })
		backoff = min(max(2*backoff, backoffMin), backoffMax)
		wait := backoff/2 + rand.N(backoff/2+1)
		timer := time.NewTimer(wait)
		select {
		case <-ctx.Done():
		case <-timer.C:
		case <-e.wake:
			backoff = 0
		}
		timer.Stop()
	}
	e.setStatus(func(s *Status) { *s = Status{} })
	return nil
}

// serve runs one socket until it fails, stalls, its exit is replaced, the configuration changes, or ctx ends.
func (e *Engine) serve(ctx context.Context, ws *websocket.Conn, cfg Config, gen uint64, r route) error {
	ctx, cancel := context.WithCancelCause(ctx)
	rc := &relayConn{e: e, ws: ws, cfg: cfg, ctx: ctx, fail: cancel, peers: map[uint32]*peer{}, pong: make(chan struct{}, 1)}
	e.mu.Lock()
	e.conn = rc
	e.mu.Unlock()
	defer func() {
		e.mu.Lock()
		if e.conn == rc {
			e.conn = nil
		}
		e.mu.Unlock()
		rc.closeAll()
		ws.CloseNow()
		e.setStatus(func(s *Status) { s.Online = nil })
	}()
	go rc.read()
	ping := time.NewTicker(pingEvery)
	defer ping.Stop()
	var rotation <-chan time.Time
	if r.via == ViaExit {
		t := time.NewTicker(rotationEvery)
		defer t.Stop()
		rotation = t.C
	}
	var pongDue <-chan time.Time
	for {
		select {
		case <-ctx.Done():
			return context.Cause(ctx)
		case <-e.wake:
			if e.generation() != gen {
				return errReconfigured
			}
		case <-ping.C:
			if err := rc.write(websocket.MessageText, []byte("ping")); err != nil {
				return err
			}
			if pongDue == nil {
				pongDue = time.After(pongWithin)
			}
		case <-rc.pong:
			pongDue = nil
		case <-pongDue:
			return errStalled
		case <-rotation:
			if !slices.ContainsFunc(e.dial.exits(), func(x Exit) bool { return x.ID == r.exit }) {
				return errRotated
			}
		}
	}
}

// relayConn is one gateway socket and the sessions on it.
type relayConn struct {
	e    *Engine
	ws   *websocket.Conn
	cfg  Config
	ctx  context.Context
	fail context.CancelCauseFunc
	pong chan struct{}

	mu    sync.Mutex
	peers map[uint32]*peer
}

// write sends one frame, failing the socket when it can't.
func (rc *relayConn) write(typ websocket.MessageType, frame []byte) error {
	ctx, cancel := context.WithTimeout(rc.ctx, writeTimeout)
	defer cancel()
	err := rc.ws.Write(ctx, typ, frame)
	if err != nil {
		if rc.ctx.Err() == nil && ctx.Err() != nil {
			err = errStalled
		}
		rc.fail(err)
	}
	return err
}

// read takes the relay's frames until the socket ends.
func (rc *relayConn) read() {
	for {
		typ, data, err := rc.ws.Read(rc.ctx)
		if err != nil {
			rc.fail(err)
			return
		}
		if typ == websocket.MessageText {
			if string(data) == "pong" {
				select {
				case rc.pong <- struct{}{}:
				default:
				}
			}
			continue
		}
		id, ok := relay.ConnID(data)
		if !ok {
			continue
		}
		switch data[0] {
		case relay.FramePeerJoined:
			rc.joined(id)
		case relay.FramePeerLeft:
			rc.left(id)
		case relay.FrameData:
			rc.data(id, data[relay.HeaderSize:])
		}
	}
}

// unconfirmed counts sessions not yet confirmed. The caller holds mu.
func (rc *relayConn) unconfirmed() int {
	n := 0
	for _, p := range rc.peers {
		if !p.ready.Load() {
			n++
		}
	}
	return n
}

func (rc *relayConn) joined(id uint32) {
	rc.mu.Lock()
	if old := rc.peers[id]; old != nil {
		delete(rc.peers, id)
		old.close()
	}
	if rc.unconfirmed() >= MaxUnconfirmed {
		rc.mu.Unlock()
		go rc.write(websocket.MessageBinary, relay.ConnFrame(relay.FrameKick, id))
		return
	}
	p := newPeer(rc, id)
	rc.peers[id] = p
	rc.mu.Unlock()
	go p.run()
}

func (rc *relayConn) left(id uint32) {
	rc.mu.Lock()
	p := rc.peers[id]
	delete(rc.peers, id)
	rc.mu.Unlock()
	if p != nil {
		p.close()
		if p.ready.Load() {
			rc.online()
		}
	}
}

func (rc *relayConn) data(id uint32, payload []byte) {
	rc.mu.Lock()
	p := rc.peers[id]
	rc.mu.Unlock()
	if p == nil {
		return
	}
	select {
	case p.inbox <- payload:
	default:
		rc.kick(p) // Past its relay's own budget: no client of ours sends this fast.
	}
}

// kick ends p's session and has the relay close its socket.
func (rc *relayConn) kick(p *peer) {
	rc.mu.Lock()
	held := rc.peers[p.id] == p
	if held {
		delete(rc.peers, p.id)
	}
	rc.mu.Unlock()
	p.close()
	if held {
		go rc.write(websocket.MessageBinary, relay.ConnFrame(relay.FrameKick, p.id))
		if p.ready.Load() {
			rc.online()
		}
	}
}

func (rc *relayConn) kickDevices(ids []string) {
	rc.mu.Lock()
	var gone []*peer
	for _, p := range rc.peers {
		if slices.Contains(ids, p.device()) {
			gone = append(gone, p)
		}
	}
	rc.mu.Unlock()
	for _, p := range gone {
		rc.kick(p)
	}
}

func (rc *relayConn) closeAll() {
	rc.mu.Lock()
	peers := rc.peers
	rc.peers = map[uint32]*peer{}
	rc.mu.Unlock()
	for _, p := range peers {
		p.close()
	}
}

// online tells the engine which devices have a confirmed session now.
func (rc *relayConn) online() {
	rc.mu.Lock()
	var ids []string
	for _, p := range rc.peers {
		if p.ready.Load() {
			if id := p.device(); id != "" && !slices.Contains(ids, id) {
				ids = append(ids, id)
			}
		}
	}
	rc.mu.Unlock()
	slices.Sort(ids)
	rc.e.setStatus(func(s *Status) { s.Online = ids })
}
