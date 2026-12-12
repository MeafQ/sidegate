package relay

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"errors"
	"fmt"
	"net/http/httptest"
	"net/url"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"

	"sidegate/internal/noise"
)

// The handshake's first byte says which pattern follows: this test's own framing, not the relay's.
const (
	tagIK     byte = 0
	tagIKpsk2 byte = 1
)

// fakeGateway answers each client's handshake over the relay, pairs IKpsk2 devices once their first
// transport message proves the token, kicks refused ones, and echoes every message.
type fakeGateway struct {
	ws     *websocket.Conn
	static *ecdh.PrivateKey
	token  []byte

	mu     sync.Mutex
	paired map[[32]byte]bool
}

type gwSession struct {
	sess    *noise.Session
	pairing bool
}

func (g *fakeGateway) isPaired(k [32]byte) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.paired[k]
}

func (g *fakeGateway) run(ctx context.Context) error {
	sessions := map[uint32]*gwSession{}
	send := func(frame []byte) error { return g.ws.Write(ctx, websocket.MessageBinary, frame) }
	for {
		_, f, err := g.ws.Read(ctx)
		if err != nil {
			return err
		}
		id, ok := ConnID(f)
		if !ok {
			return fmt.Errorf("short frame %x", f)
		}
		switch f[0] {
		case FramePeerJoined:
			sessions[id] = &gwSession{}
		case FramePeerLeft:
			delete(sessions, id)
		case FrameData:
			s := sessions[id]
			if s == nil {
				return fmt.Errorf("DATA from %d before PEER_JOINED", id)
			}
			payload := f[HeaderSize:]
			if s.sess == nil {
				cfg := noise.ResponderConfig{Pattern: noise.IK, Static: g.static, Prologue: []byte(gwID),
					Authorize: func(rs [32]byte) error {
						if !g.isPaired(rs) {
							return errors.New("not paired")
						}
						return nil
					}}
				if payload[0] == tagIKpsk2 {
					cfg.Pattern, cfg.PSK, cfg.Authorize = noise.IKpsk2, g.token, nil
				}
				r, err := noise.NewResponder(cfg)
				if err != nil {
					return err
				}
				if _, err := r.ReadMessage1(payload[1:]); err != nil {
					if err := send(ConnFrame(FrameKick, id)); err != nil {
						return err
					}
					continue
				}
				msg2, sess, err := r.WriteMessage2([]byte("welcome"))
				if err != nil {
					return err
				}
				s.sess, s.pairing = sess, cfg.Pattern == noise.IKpsk2
				if err := send(DataFrame(id, msg2)); err != nil {
					return err
				}
				continue
			}
			pt, err := s.sess.Decrypt(payload)
			if err != nil {
				if err := send(ConnFrame(FrameKick, id)); err != nil {
					return err
				}
				continue
			}
			if s.pairing {
				g.mu.Lock()
				g.paired[s.sess.RemoteStatic()] = true
				g.mu.Unlock()
				s.pairing = false
			}
			ct, err := s.sess.Encrypt(append([]byte("echo:"), pt...))
			if err != nil {
				return err
			}
			if err := send(DataFrame(id, ct)); err != nil {
				return err
			}
		default:
			return fmt.Errorf("unexpected frame %x", f)
		}
	}
}

// device is one browser: it dials the relay as a client and runs the handshake.
func device(ctx context.Context, ts *httptest.Server, gwPub [32]byte, static *ecdh.PrivateKey, token []byte, rounds int) error {
	ws, _, err := websocket.Dial(ctx, wsURL(ts, "/ws/client", url.Values{"id": {gwID}, "tag": {ClientTag(testSecret, gwID)}}), nil)
	if err != nil {
		return err
	}
	defer ws.CloseNow()
	readData := func() ([]byte, error) {
		for {
			_, f, err := ws.Read(ctx)
			if err != nil {
				return nil, err
			}
			if f[0] == FrameData {
				return f[HeaderSize:], nil
			}
			if f[0] != FrameGatewayUp {
				return nil, fmt.Errorf("unexpected frame %x", f)
			}
		}
	}
	cfg := noise.InitiatorConfig{Pattern: noise.IK, Static: static, RemoteStatic: gwPub[:], Prologue: []byte(gwID)}
	kind := tagIK
	if token != nil {
		cfg.Pattern, cfg.PSK, kind = noise.IKpsk2, token, tagIKpsk2
	}
	ini, err := noise.NewInitiator(cfg)
	if err != nil {
		return err
	}
	msg1, err := ini.WriteMessage1([]byte("hello"))
	if err != nil {
		return err
	}
	// connId 0xdeadbeef: the relay stamps the real one.
	if err := ws.Write(ctx, websocket.MessageBinary, DataFrame(0xdeadbeef, append([]byte{kind}, msg1...))); err != nil {
		return err
	}
	msg2, err := readData()
	if err != nil {
		return err
	}
	welcome, sess, err := ini.ReadMessage2(msg2)
	if err != nil {
		return err
	}
	if string(welcome) != "welcome" {
		return fmt.Errorf("welcome %q", welcome)
	}
	for k := range rounds {
		pub := noise.PublicKey(static)
		want := fmt.Sprintf("message %d from %x", k, pub[:4])
		ct, err := sess.Encrypt([]byte(want))
		if err != nil {
			return err
		}
		if err := ws.Write(ctx, websocket.MessageBinary, DataFrame(0, ct)); err != nil {
			return err
		}
		reply, err := readData()
		if err != nil {
			return err
		}
		pt, err := sess.Decrypt(reply)
		if err != nil {
			return err
		}
		if !bytes.Equal(pt, []byte("echo:"+want)) {
			return fmt.Errorf("echo %q", pt)
		}
	}
	return ws.Close(websocket.StatusNormalClosure, "")
}

func TestNoiseOverRelay(t *testing.T) {
	_, ts := newRelay(t, Config{})
	gwStatic, _ := noise.GenerateKey()
	token := bytes.Repeat([]byte{0x42}, 32)
	paired, _ := noise.GenerateKey()
	pairing, _ := noise.GenerateKey()
	g := &fakeGateway{ws: dialGateway(t, ts, gwID, "v0.4.0"), static: gwStatic, token: token,
		paired: map[[32]byte]bool{noise.PublicKey(paired): true}}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	gwDone := make(chan error, 1)
	go func() { gwDone <- g.run(ctx) }()
	gwPub := noise.PublicKey(gwStatic)

	// A paired device (IK) and a pairing one (IKpsk2) talk at once over the one gateway seat.
	errs := make(chan error, 2)
	go func() { errs <- device(ctx, ts, gwPub, paired, nil, 50) }()
	go func() { errs <- device(ctx, ts, gwPub, pairing, token, 50) }()
	for range 2 {
		if err := <-errs; err != nil {
			t.Fatal(err)
		}
	}
	// The pairing device is now paired, and comes back over IK.
	if err := device(ctx, ts, gwPub, pairing, nil, 3); err != nil {
		t.Fatal("paired device over IK:", err)
	}

	// An unknown device over IK, and one with the wrong token, are kicked.
	stranger, _ := noise.GenerateKey()
	if err := device(ctx, ts, gwPub, stranger, nil, 1); websocket.CloseStatus(err) != CloseKicked {
		t.Fatalf("unpaired device: %v", err)
	}
	if err := device(ctx, ts, gwPub, stranger, bytes.Repeat([]byte{1}, 32), 1); err == nil {
		t.Fatal("a wrong token completed a session")
	}
	if g.isPaired(noise.PublicKey(stranger)) {
		t.Fatal("a wrong token paired")
	}
	select {
	case err := <-gwDone:
		t.Fatal("gateway ended:", err)
	default:
	}
}
