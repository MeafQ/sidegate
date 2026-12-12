// Package remotetest is a browser of remote access for tests: it pairs through a link, connects as a
// paired device, sends the page's requests and reads its events over the relay, as the remote app does.
package remotetest

import (
	"context"
	"crypto/ecdh"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/coder/websocket"

	"sidegate/internal/noise"
	"sidegate/internal/relay"
	"sidegate/internal/remote"
)

// Link is what a pairing link's fragment holds.
type Link struct {
	RelayURL  string
	GatewayID string `json:"g"`
	Pubkey    string `json:"p"`
	ClTag     string `json:"c"`
	TokenID   string `json:"i"`
	Token     string `json:"t"`
	Name      string `json:"n"`
}

// ParseLink reads a pairing link: <relay>/#pair=<base64url JSON>.
func ParseLink(pairURL string) (Link, error) {
	u, err := url.Parse(pairURL)
	if err != nil {
		return Link{}, err
	}
	encoded, ok := strings.CutPrefix(u.Fragment, "pair=")
	if !ok || u.RawQuery != "" {
		return Link{}, errors.New("remotetest: no pairing in the link's fragment")
	}
	raw, err := base64.RawURLEncoding.DecodeString(encoded)
	if err != nil {
		return Link{}, err
	}
	var l Link
	if err := json.Unmarshal(raw, &l); err != nil {
		return Link{}, err
	}
	u.Fragment, u.Path = "", ""
	l.RelayURL = u.String()
	return l, nil
}

// Gateway is the gateway a client reaches.
type Gateway struct {
	RelayURL string
	ID       string
	ClTag    string
	Pubkey   []byte
}

// Gateway is the gateway a link reaches.
func (l Link) Gateway() (Gateway, error) {
	pub, err := base64.RawURLEncoding.DecodeString(l.Pubkey)
	return Gateway{RelayURL: l.RelayURL, ID: l.GatewayID, ClTag: l.ClTag, Pubkey: pub}, err
}

// Client is one browser's session.
type Client struct {
	ws       *websocket.Conn
	sess     *noise.Session
	sendMu   sync.Mutex
	deviceID string
	version  string
	// ManualCredit, set before a request, leaves granting credit to Credit.
	manual bool

	mu      sync.Mutex
	pending map[uint32]chan []byte
	nextID  uint32
	events  chan []byte
	done    chan struct{}
	err     error
	closed  atomic.Bool
}

// Options are a client's choices.
type Options struct {
	// ManualCredit grants no credit as messages arrive: the test grants it with Credit.
	ManualCredit bool
}

// Pair pairs key with the gateway a link names, under name, and returns the paired session.
func Pair(ctx context.Context, l Link, key *ecdh.PrivateKey, name string, o Options) (*Client, error) {
	g, err := l.Gateway()
	if err != nil {
		return nil, err
	}
	id, err1 := base64.RawURLEncoding.DecodeString(l.TokenID)
	token, err2 := base64.RawURLEncoding.DecodeString(l.Token)
	if err := errors.Join(err1, err2); err != nil || len(id) != remote.TokenIDSize {
		return nil, fmt.Errorf("remotetest: the link's token: %v", err)
	}
	prefix := append([]byte{remote.HandshakePair}, id...)
	confirm, _ := json.Marshal(remote.PairConfirm{Name: name})
	return open(ctx, g, key, noise.IKpsk2, token, prefix, append([]byte{remote.MsgPairConfirm}, confirm...), remote.MsgPairOK, o)
}

// Connect opens a paired device's session.
func Connect(ctx context.Context, g Gateway, key *ecdh.PrivateKey, o Options) (*Client, error) {
	return open(ctx, g, key, noise.IK, nil, []byte{remote.HandshakeIK}, []byte{remote.MsgHello, '{', '}'}, remote.MsgHelloOK, o)
}

func open(ctx context.Context, g Gateway, key *ecdh.PrivateKey, pattern noise.Pattern, psk, prefix, first []byte, reply byte, o Options) (*Client, error) {
	target := strings.TrimSuffix(g.RelayURL, "/") + "/ws/client?" + url.Values{"id": {g.ID}, "tag": {g.ClTag}}.Encode()
	ws, _, err := websocket.Dial(ctx, target, nil)
	if err != nil {
		return nil, err
	}
	ws.SetReadLimit(relay.MaxFrame)
	fail := func(err error) (*Client, error) {
		ws.CloseNow()
		return nil, err
	}
	// The relay says GATEWAY_UP once the gateway holds its seat.
	for {
		_, f, err := ws.Read(ctx)
		if err != nil {
			return fail(err)
		}
		if len(f) > 0 && f[0] == relay.FrameGatewayUp {
			break
		}
	}
	init, err := noise.NewInitiator(noise.InitiatorConfig{Pattern: pattern, Prologue: remote.Prologue(g.ID), Static: key, RemoteStatic: g.Pubkey, PSK: psk})
	if err != nil {
		return fail(err)
	}
	msg1, err := init.WriteMessage1(nil)
	if err != nil {
		return fail(err)
	}
	if err := ws.Write(ctx, websocket.MessageBinary, relay.DataFrame(0, append(prefix, msg1...))); err != nil {
		return fail(err)
	}
	msg2, err := readData(ctx, ws)
	if err != nil {
		return fail(err)
	}
	_, sess, err := init.ReadMessage2(msg2)
	if err != nil {
		return fail(err)
	}
	c := &Client{ws: ws, sess: sess, manual: o.ManualCredit, pending: map[uint32]chan []byte{}, events: make(chan []byte, 256), done: make(chan struct{})}
	if err := c.send(ctx, first); err != nil {
		return fail(err)
	}
	sealed, err := readData(ctx, ws)
	if err != nil {
		return fail(err)
	}
	msg, err := sess.Decrypt(sealed)
	if err != nil || len(msg) == 0 || msg[0] != reply {
		return fail(fmt.Errorf("remotetest: the gateway answered %x, %v", msg, err))
	}
	var hello remote.Hello
	if err := json.Unmarshal(msg[1:], &hello); err != nil {
		return fail(err)
	}
	c.deviceID, c.version = hello.DeviceID, hello.Version
	go c.read()
	return c, nil
}

// readData reads the next DATA frame's payload.
func readData(ctx context.Context, ws *websocket.Conn) ([]byte, error) {
	for {
		_, f, err := ws.Read(ctx)
		if err != nil {
			return nil, err
		}
		if len(f) >= relay.HeaderSize && f[0] == relay.FrameData {
			return f[relay.HeaderSize:], nil
		}
	}
}

// DeviceID is the device the gateway knows this client as.
func (c *Client) DeviceID() string { return c.deviceID }

// Version is the gateway's build.
func (c *Client) Version() string { return c.version }

func (c *Client) send(ctx context.Context, msg []byte) error {
	c.sendMu.Lock()
	defer c.sendMu.Unlock()
	sealed, err := c.sess.Encrypt(msg)
	if err != nil {
		return err
	}
	return c.ws.Write(ctx, websocket.MessageBinary, relay.DataFrame(0, sealed))
}

// read routes the gateway's messages until the socket ends.
func (c *Client) read() {
	defer close(c.done)
	for {
		_, f, err := c.ws.Read(context.Background())
		if err != nil {
			c.mu.Lock()
			c.err = err
			c.mu.Unlock()
			return
		}
		if len(f) > 0 && f[0] == relay.FrameGatewayUp {
			c.mu.Lock()
			c.err = errors.New("remotetest: the gateway took its seat again")
			c.mu.Unlock()
			c.ws.CloseNow()
			return
		}
		if len(f) < relay.HeaderSize || f[0] != relay.FrameData {
			continue
		}
		msg, err := c.sess.Decrypt(f[relay.HeaderSize:])
		if err != nil || len(msg) == 0 {
			c.mu.Lock()
			c.err = fmt.Errorf("remotetest: %v", err)
			c.mu.Unlock()
			c.ws.CloseNow()
			return
		}
		switch msg[0] {
		case remote.MsgResp:
			id, _, _, _, err := remote.ParseChunk(msg)
			if err != nil {
				continue
			}
			c.mu.Lock()
			ch := c.pending[id]
			c.mu.Unlock()
			if ch != nil {
				ch <- msg
			}
		case remote.MsgEvent:
			select {
			case c.events <- msg[1:]:
			default:
			}
		}
		if !c.manual {
			c.Credit(1)
		}
	}
}

// Credit grants the gateway n more messages.
func (c *Client) Credit(n uint32) error {
	return c.send(context.Background(), remote.U32(remote.MsgCredit, n))
}

// Response is one answer, and how many RESP messages carried it.
type Response struct {
	Status int
	Header map[string]string
	Body   []byte
	Chunks int
}

// Request is one request sent and the answer it waits for.
type Request struct {
	c      *Client
	ID     uint32
	chunks chan []byte
}

// Start sends a request, its body in chunks of up to remote.MaxChunk.
func (c *Client) Start(ctx context.Context, method, path string, header map[string]string, body []byte) (*Request, error) {
	return c.start(ctx, method, path, header, body, true)
}

// Open sends only a request's first chunk, which the gateway holds until a last one comes.
func (c *Client) Open(ctx context.Context, method, path string) (*Request, error) {
	return c.start(ctx, method, path, nil, nil, false)
}

func (c *Client) start(ctx context.Context, method, path string, header map[string]string, body []byte, last bool) (*Request, error) {
	c.mu.Lock()
	c.nextID++
	id := c.nextID
	r := &Request{c: c, ID: id, chunks: make(chan []byte, 4096)}
	c.pending[id] = r.chunks
	c.mu.Unlock()
	head, _ := json.Marshal(remote.ReqHead{Method: method, Path: path, Headers: header})
	flags := remote.FlagFirst
	for {
		n := min(len(body), remote.MaxChunk)
		chunk := body[:n]
		body = body[n:]
		if len(body) == 0 && last {
			flags |= remote.FlagLast
		}
		if err := c.send(ctx, remote.Chunk(remote.MsgReq, id, flags, head, chunk)); err != nil {
			return nil, err
		}
		if len(body) == 0 {
			return r, nil
		}
		flags, head = 0, nil
	}
}

// Arrived counts the RESP messages in that Wait hasn't taken yet.
func (r *Request) Arrived() int { return len(r.chunks) }

// Cancel asks the gateway to stop the request.
func (r *Request) Cancel() error {
	return r.c.send(context.Background(), remote.U32(remote.MsgReqCancel, r.ID))
}

// Wait collects the answer.
func (r *Request) Wait(ctx context.Context) (Response, error) {
	defer func() {
		r.c.mu.Lock()
		delete(r.c.pending, r.ID)
		r.c.mu.Unlock()
	}()
	var out Response
	for {
		select {
		case <-ctx.Done():
			return out, ctx.Err()
		case <-r.c.done:
			return out, r.c.Err()
		case msg := <-r.chunks:
			_, flags, head, body, err := remote.ParseChunk(msg)
			if err != nil {
				return out, err
			}
			out.Chunks++
			if flags&remote.FlagFirst != 0 {
				var h remote.RespHead
				if err := json.Unmarshal(head, &h); err != nil {
					return out, err
				}
				out.Status, out.Header = h.Status, h.Headers
			}
			out.Body = append(out.Body, body...)
			if flags&remote.FlagLast != 0 {
				return out, nil
			}
		}
	}
}

// Do sends a request and waits for its answer.
func (c *Client) Do(ctx context.Context, method, path string, header map[string]string, body []byte) (Response, error) {
	r, err := c.Start(ctx, method, path, header, body)
	if err != nil {
		return Response{}, err
	}
	return r.Wait(ctx)
}

// Subscribe turns the change events on or off.
func (c *Client) Subscribe(on bool) error {
	return c.send(context.Background(), remote.EventsSub(on))
}

// Events are the change events, as JSON.
func (c *Client) Events() <-chan []byte { return c.events }

// Done is closed once the session ends.
func (c *Client) Done() <-chan struct{} { return c.done }

// Err is why the session ended.
func (c *Client) Err() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.err
}

// CloseStatus is the WebSocket close code the session ended with, or -1.
func (c *Client) CloseStatus() websocket.StatusCode { return websocket.CloseStatus(c.Err()) }

// Close ends the session.
func (c *Client) Close() {
	if c.closed.CompareAndSwap(false, true) {
		c.ws.Close(websocket.StatusNormalClosure, "")
	}
}
