package relay

import (
	"context"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
)

const (
	// MaxFrame bounds one message: a full Noise message under a DATA header.
	MaxFrame = HeaderSize + 65535
	// maxClients bounds one gateway's client sockets.
	maxClients  = 64
	clientQueue = 64
	// The gateway's queue is split so clients can never fill it and evict the gateway. DATA from clients
	// takes at most roomDataBudget slots, at most clientToGatewayLimit per client; past either the client,
	// never the gateway, is too slow. PEER_JOINED and PEER_LEFT take at most controlBudget: a client joins
	// only while the budget holds its PEER_JOINED, its own PEER_LEFT and every joined client's PEER_LEFT.
	clientToGatewayLimit = 32
	roomDataBudget       = 256
	controlBudget        = 256
	gatewayQueue         = roomDataBudget + controlBudget
	writeTimeout         = 15 * time.Second
	pingInterval         = 30 * time.Second
	pingTimeout          = 20 * time.Second
	closeSlow            = websocket.StatusPolicyViolation
	closeFull            = websocket.StatusTryAgainLater
	closeShutdown        = websocket.StatusGoingAway
	closeProtocol        = websocket.StatusProtocolError
	closeTextFrame       = websocket.StatusUnsupportedData
)

type outMsg struct {
	typ  websocket.MessageType
	data []byte
	from *peer // the client whose DATA this is, on a gateway's queue
	ctrl bool  // a PEER_JOINED or PEER_LEFT on a gateway's queue
}

// peer is one socket: a writer goroutine drains out, and close ends it with a code once.
type peer struct {
	ws   *websocket.Conn
	out  chan outMsg
	pong chan struct{}
	done chan struct{}
	once sync.Once
	// writing is the writer's context: close cancels it for a slow or broken socket, cutting a stuck write.
	writing context.Context
	cut     context.CancelFunc
	code    websocket.StatusCode
	reason  string
	connID  uint32 // a client's
	version string // a gateway's
	// queued counts DATA on the gateway's queue: on a client its own, on a gateway every client's.
	queued atomic.Int32
	// ctrlQueued counts a gateway's queued PEER_JOINED and PEER_LEFT. Only r.mu's holder adds to either
	// count, so a check under r.mu holds until it lets go.
	ctrlQueued atomic.Int32
}

func newPeer(ws *websocket.Conn, queue int) *peer {
	ctx, cut := context.WithCancel(context.Background())
	return &peer{ws: ws, out: make(chan outMsg, queue), pong: make(chan struct{}, 1), done: make(chan struct{}), writing: ctx, cut: cut}
}

// send queues a frame without blocking; a peer that cannot keep up is closed.
func (p *peer) send(typ websocket.MessageType, data []byte) { p.queue(outMsg{typ: typ, data: data}) }

// sendPong coalesces a text "pong" off p.out so it never steals a slot from the counted queue.
func (p *peer) sendPong() {
	select {
	case p.pong <- struct{}{}:
	default:
	}
}

func (p *peer) frame(data []byte) { p.send(websocket.MessageBinary, data) }

// control queues a PEER_JOINED or PEER_LEFT for a gateway, counted against controlBudget.
func (p *peer) control(typ byte, id uint32) {
	p.queue(outMsg{typ: websocket.MessageBinary, data: ConnFrame(typ, id), ctrl: true})
}

func (p *peer) closed() bool {
	select {
	case <-p.done:
		return true
	default:
		return false
	}
}

// queue puts m on p's queue, counting it until the writer takes it; false when it was dropped.
func (p *peer) queue(m outMsg) bool {
	if p.closed() {
		return false
	}
	if m.from != nil {
		m.from.queued.Add(1)
		p.queued.Add(1)
	}
	if m.ctrl {
		p.ctrlQueued.Add(1)
	}
	select {
	case p.out <- m:
		return true
	default:
		p.dequeued(m)
		p.close(closeSlow, "too slow")
		return false
	}
}

// dequeued releases m's count once the writer has taken it, or the queue was drained.
func (p *peer) dequeued(m outMsg) {
	if m.from != nil {
		m.from.queued.Add(-1)
		p.queued.Add(-1)
	}
	if m.ctrl {
		p.ctrlQueued.Add(-1)
	}
}

// drain releases what a closed peer's writer left queued. Each frame is taken once, by drain or the
// writer, so draining again releases nothing twice. The caller holds the room's lock, after p has left
// the seat, so nothing counted is queued behind it.
func (p *peer) drain() {
	for {
		select {
		case m := <-p.out:
			p.dequeued(m)
		default:
			return
		}
	}
}

func (p *peer) close(code websocket.StatusCode, reason string) {
	p.once.Do(func() {
		p.code, p.reason = code, reason
		if code == closeSlow || code == websocket.StatusAbnormalClosure {
			p.cut()
		}
		close(p.done)
	})
}

// run writes queued frames and pings until close, then closes the socket with the code close chose.
func (p *peer) run() {
	defer p.cut()
	ping := time.NewTicker(pingInterval)
	defer ping.Stop()
	pinging := make(chan struct{}, 1)
	for {
		// A closed peer ends before writing whatever is still queued.
		select {
		case <-p.done:
			p.finish()
			return
		default:
		}
		select {
		case m := <-p.out:
			p.dequeued(m)
			ctx, cancel := context.WithTimeout(p.writing, writeTimeout)
			err := p.ws.Write(ctx, m.typ, m.data)
			cancel()
			if err != nil {
				p.close(websocket.StatusAbnormalClosure, "")
			}
		case <-p.pong:
			ctx, cancel := context.WithTimeout(p.writing, writeTimeout)
			err := p.ws.Write(ctx, websocket.MessageText, []byte("pong"))
			cancel()
			if err != nil {
				p.close(websocket.StatusAbnormalClosure, "")
			}
		case <-ping.C:
			select {
			case pinging <- struct{}{}:
				go func() {
					defer func() { <-pinging }()
					ctx, cancel := context.WithTimeout(context.Background(), pingTimeout)
					defer cancel()
					if p.ws.Ping(ctx) != nil {
						p.close(websocket.StatusAbnormalClosure, "")
					}
				}()
			default:
			}
		case <-p.done:
			p.finish()
			return
		}
	}
}

// finish closes the socket with the code close chose: a close handshake, unless the socket is broken.
// A slow peer's stuck write was cut, so its handshake fails at once rather than waiting.
func (p *peer) finish() {
	if p.code == websocket.StatusAbnormalClosure {
		p.ws.CloseNow()
	} else {
		p.ws.Close(p.code, p.reason)
	}
}

// room is one gateway id: its seat and its clients.
type room struct {
	mu      sync.Mutex
	gateway *peer
	clients map[uint32]*peer
	nextID  uint32
}

func (r *room) empty() bool { return r.gateway == nil && len(r.clients) == 0 }

// hub holds the rooms. Lock order: hub.mu, then a room's mu.
type hub struct {
	mu    sync.Mutex
	rooms map[string]*room
	peers map[*peer]struct{}
	shut  bool
	// live counts the sockets enter registered and exit has not yet released.
	live sync.WaitGroup
}

func newHub() *hub { return &hub{rooms: map[string]*room{}, peers: map[*peer]struct{}{}} }

// enter locks the id's room, making it if needed, and registers p; ok is false once the hub is shut.
func (h *hub) enter(id string, p *peer) (*room, bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.shut {
		return nil, false
	}
	r := h.rooms[id]
	if r == nil {
		r = &room{clients: map[uint32]*peer{}}
		h.rooms[id] = r
	}
	h.peers[p] = struct{}{}
	h.live.Add(1)
	r.mu.Lock()
	return r, true
}

// exit runs leave under the room's lock and drops the room once empty.
func (h *hub) exit(id string, r *room, leave func()) {
	h.mu.Lock()
	defer h.mu.Unlock()
	r.mu.Lock()
	leave()
	if r.empty() && h.rooms[id] == r {
		delete(h.rooms, id)
	}
	r.mu.Unlock()
}

// release unregisters p once its socket is closed.
func (h *hub) release(p *peer) {
	h.mu.Lock()
	defer h.mu.Unlock()
	delete(h.peers, p)
	h.live.Done()
}

// presence reports whether the id's gateway seat is taken, and by which version.
func (h *hub) presence(id string) (bool, string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	r := h.rooms[id]
	if r == nil {
		return false, ""
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.gateway == nil {
		return false, ""
	}
	return true, r.gateway.version
}

func (h *hub) shutdown() {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.shut = true
	for p := range h.peers {
		p.close(closeShutdown, "relay shutting down")
	}
}

// seatGateway installs p, closing any earlier gateway with 4001, and introduces it to the clients.
// The earlier gateway's queue is released at once, so its clients' counts start clean on p. At most
// maxClients PEER_JOINED, with as many PEER_LEFT to come, fit controlBudget. The caller holds r.mu.
func (r *room) seatGateway(p *peer) {
	if old := r.gateway; old != nil {
		old.close(CloseReplaced, "replaced")
		old.drain()
	}
	r.gateway = p
	up := GatewayUpFrame(p.version)
	for id, c := range r.clients {
		c.frame(up)
		p.control(FramePeerJoined, id)
	}
}

// unseatGateway frees the seat if p still holds it, and tells the clients. The caller holds r.mu.
func (r *room) unseatGateway(p *peer) {
	if r.gateway != p {
		return
	}
	r.gateway = nil
	for _, c := range r.clients {
		c.frame([]byte{FrameGatewayDown})
	}
}

// addClient gives p a non-zero connId no other client holds; ok is false when the room is full, or
// the gateway's control budget cannot hold p's PEER_JOINED and every joined client's PEER_LEFT, p's
// own included. The caller holds r.mu.
func (r *room) addClient(p *peer) bool {
	if len(r.clients) >= maxClients {
		return false
	}
	if g := r.gateway; g != nil && int(g.ctrlQueued.Load())+len(r.clients)+2 > controlBudget {
		return false
	}
	for {
		r.nextID++
		if r.nextID != 0 && r.clients[r.nextID] == nil {
			break
		}
	}
	p.connID = r.nextID
	r.clients[p.connID] = p
	if g := r.gateway; g != nil {
		p.frame(GatewayUpFrame(g.version))
		g.control(FramePeerJoined, p.connID)
	} else {
		p.frame([]byte{FrameGatewayDown})
	}
	return true
}

// removeClient drops p if it is still in the room, and tells the gateway. The caller holds r.mu.
func (r *room) removeClient(p *peer) {
	if r.clients[p.connID] != p {
		return
	}
	delete(r.clients, p.connID)
	if g := r.gateway; g != nil {
		g.control(FramePeerLeft, p.connID)
	}
}

// fromClient forwards a client's DATA to the gateway with the client's own connId; false is a protocol error.
// A client over clientToGatewayLimit, or the room over roomDataBudget, is closed as too slow and the
// gateway is untouched. A closed client forwards nothing more, and serve stops reading it.
func (r *room) fromClient(p *peer, frame []byte) bool {
	if len(frame) < HeaderSize || frame[0] != FrameData {
		return false
	}
	out := DataFrame(p.connID, frame[HeaderSize:])
	r.mu.Lock()
	defer r.mu.Unlock()
	g := r.gateway
	if r.clients[p.connID] != p || g == nil || p.closed() {
		return true
	}
	// The budget catches frames a client that already left still has queued.
	if p.queued.Load() >= clientToGatewayLimit || g.queued.Load() >= roomDataBudget {
		p.close(closeSlow, "too slow")
		return true
	}
	g.queue(outMsg{typ: websocket.MessageBinary, data: out, from: p})
	return true
}

// fromGateway routes a gateway's DATA and KICK; false is a protocol error.
func (r *room) fromGateway(p *peer, frame []byte) bool {
	id, ok := ConnID(frame)
	if !ok || (frame[0] == FrameKick && len(frame) != HeaderSize) {
		return false
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.gateway != p {
		return true
	}
	c := r.clients[id]
	switch frame[0] {
	case FrameData:
		if c != nil {
			c.frame(frame)
		}
	case FrameKick:
		if c != nil {
			c.close(CloseKicked, "kicked")
			r.removeClient(c)
		}
	default:
		return false
	}
	return true
}
