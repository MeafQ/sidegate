package noise

import (
	"bytes"
	"crypto/ecdh"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math"
	"os"
	"sync"
	"testing"
)

type vectorFile struct {
	Vectors []struct {
		ProtocolName     string   `json:"protocol_name"`
		InitPrologue     string   `json:"init_prologue"`
		InitStatic       string   `json:"init_static"`
		InitEphemeral    string   `json:"init_ephemeral"`
		InitRemoteStatic string   `json:"init_remote_static"`
		InitPSKs         []string `json:"init_psks"`
		RespPrologue     string   `json:"resp_prologue"`
		RespStatic       string   `json:"resp_static"`
		RespEphemeral    string   `json:"resp_ephemeral"`
		RespPSKs         []string `json:"resp_psks"`
		HandshakeHash    string   `json:"handshake_hash"`
		Messages         []struct {
			Payload    string `json:"payload"`
			Ciphertext string `json:"ciphertext"`
		} `json:"messages"`
	} `json:"vectors"`
}

func unhex(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func privKey(t *testing.T, s string) *ecdh.PrivateKey {
	t.Helper()
	k, err := curve.NewPrivateKey(unhex(t, s))
	if err != nil {
		t.Fatal(err)
	}
	return k
}

func firstOrNil(t *testing.T, s []string) []byte {
	if len(s) == 0 {
		return nil
	}
	return unhex(t, s[0])
}

// TestVectors replays the shared vectors that web/remote/noise.test.ts replays too.
func TestVectors(t *testing.T) {
	raw, err := os.ReadFile("testdata/vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var file vectorFile
	if err := json.Unmarshal(raw, &file); err != nil {
		t.Fatal(err)
	}
	seen := map[string]bool{}
	for _, v := range file.Vectors {
		t.Run(v.ProtocolName, func(t *testing.T) {
			pattern := map[string]Pattern{"Noise_IK_25519_AESGCM_SHA256": IK, "Noise_IKpsk2_25519_AESGCM_SHA256": IKpsk2}[v.ProtocolName]
			seen[v.ProtocolName] = true
			initStatic := privKey(t, v.InitStatic)
			ini, err := NewInitiator(InitiatorConfig{Pattern: pattern, Prologue: unhex(t, v.InitPrologue), Static: initStatic,
				RemoteStatic: unhex(t, v.InitRemoteStatic), PSK: firstOrNil(t, v.InitPSKs)})
			if err != nil {
				t.Fatal(err)
			}
			ini.h.testE = privKey(t, v.InitEphemeral)
			var authorized [KeySize]byte
			res, err := NewResponder(ResponderConfig{Pattern: pattern, Prologue: unhex(t, v.RespPrologue), Static: privKey(t, v.RespStatic),
				PSK: firstOrNil(t, v.RespPSKs), Authorize: func(rs [KeySize]byte) error { authorized = rs; return nil }})
			if err != nil {
				t.Fatal(err)
			}
			res.h.testE = privKey(t, v.RespEphemeral)

			m := v.Messages
			msg1, err := ini.WriteMessage1(unhex(t, m[0].Payload))
			if err != nil || hex.EncodeToString(msg1) != m[0].Ciphertext {
				t.Fatalf("message 1: %x, %v", msg1, err)
			}
			p, err := res.ReadMessage1(msg1)
			if err != nil || hex.EncodeToString(p) != m[0].Payload {
				t.Fatalf("read message 1: %x, %v", p, err)
			}
			if authorized != PublicKey(initStatic) || res.RemoteStatic() != PublicKey(initStatic) {
				t.Fatal("authorize did not see the initiator's static key")
			}
			msg2, resSession, err := res.WriteMessage2(unhex(t, m[1].Payload))
			if err != nil || hex.EncodeToString(msg2) != m[1].Ciphertext {
				t.Fatalf("message 2: %x, %v", msg2, err)
			}
			p, iniSession, err := ini.ReadMessage2(msg2)
			if err != nil || hex.EncodeToString(p) != m[1].Payload {
				t.Fatalf("read message 2: %x, %v", p, err)
			}
			for _, s := range []*Session{iniSession, resSession} {
				if h := s.HandshakeHash(); hex.EncodeToString(h[:]) != v.HandshakeHash {
					t.Fatalf("handshake hash %x", h)
				}
			}
			for i, msg := range m[2:] {
				send, recv := iniSession, resSession
				if i%2 == 1 {
					send, recv = resSession, iniSession
				}
				ct, err := send.Encrypt(unhex(t, msg.Payload))
				if err != nil || hex.EncodeToString(ct) != msg.Ciphertext {
					t.Fatalf("transport %d: %x, %v", i, ct, err)
				}
				pt, err := recv.Decrypt(ct)
				if err != nil || hex.EncodeToString(pt) != msg.Payload {
					t.Fatalf("transport %d read: %x, %v", i, pt, err)
				}
			}
		})
	}
	if !seen["Noise_IK_25519_AESGCM_SHA256"] || !seen["Noise_IKpsk2_25519_AESGCM_SHA256"] {
		t.Fatalf("vectors missing a pattern: %v", seen)
	}
}

func TestInitializeSymmetricLongName(t *testing.T) {
	var s symmetricState
	name := "Noise_IKpsk2_25519_ChaChaPoly_BLAKE2s_extra"
	s.initialize(name)
	if s.h != sha256.Sum256([]byte(name)) || s.ck != s.h {
		t.Fatal("a name over 32 bytes is hashed")
	}
	s.initialize("Noise_IK_25519_AESGCM_SHA256")
	want := [32]byte{}
	copy(want[:], "Noise_IK_25519_AESGCM_SHA256")
	if s.h != want {
		t.Fatal("a short name is zero-padded")
	}
}

type pair struct {
	gw, dev *ecdh.PrivateKey
	psk     []byte
}

func newPair(t *testing.T) pair {
	t.Helper()
	gw, _ := GenerateKey()
	dev, _ := GenerateKey()
	psk := bytes.Repeat([]byte{7}, 32)
	return pair{gw, dev, psk}
}

func allow([KeySize]byte) error { return nil }

func (p pair) handshake(t *testing.T, pattern Pattern) (ini, res *Session) {
	t.Helper()
	var psk []byte
	if pattern == IKpsk2 {
		psk = p.psk
	}
	gwPub := PublicKey(p.gw)
	i, err := NewInitiator(InitiatorConfig{Pattern: pattern, Static: p.dev, RemoteStatic: gwPub[:], PSK: psk, Prologue: []byte("sidegate")})
	if err != nil {
		t.Fatal(err)
	}
	r, err := NewResponder(ResponderConfig{Pattern: pattern, Static: p.gw, PSK: psk, Authorize: allow, Prologue: []byte("sidegate")})
	if err != nil {
		t.Fatal(err)
	}
	m1, err := i.WriteMessage1([]byte("hello"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := r.ReadMessage1(m1); err != nil {
		t.Fatal(err)
	}
	m2, res, err := r.WriteMessage2(nil)
	if err != nil {
		t.Fatal(err)
	}
	_, ini, err = i.ReadMessage2(m2)
	if err != nil {
		t.Fatal(err)
	}
	if ini.RemoteStatic() != gwPub || res.RemoteStatic() != PublicKey(p.dev) {
		t.Fatal("remote statics")
	}
	return ini, res
}

func TestWrongPSK(t *testing.T) {
	p := newPair(t)
	gwPub := PublicKey(p.gw)
	i, _ := NewInitiator(InitiatorConfig{Pattern: IKpsk2, Static: p.dev, RemoteStatic: gwPub[:], PSK: bytes.Repeat([]byte{1}, 32)})
	r, _ := NewResponder(ResponderConfig{Pattern: IKpsk2, Static: p.gw, PSK: p.psk})
	m1, _ := i.WriteMessage1(nil)
	if _, err := r.ReadMessage1(m1); err != nil {
		t.Fatal("psk2 is not mixed before message 2:", err)
	}
	m2, _, err := r.WriteMessage2(nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := i.ReadMessage2(m2); !errors.Is(err, ErrDecrypt) {
		t.Fatalf("wrong psk read message 2: %v", err)
	}
	if _, _, err := i.ReadMessage2(m2); !errors.Is(err, ErrHandshakeState) {
		t.Fatalf("a failed handshake stays failed: %v", err)
	}
}

// An initiator without the token never yields a transport message the responder accepts.
func TestWrongPSKResponderNeverProven(t *testing.T) {
	p := newPair(t)
	gwPub := PublicKey(p.gw)
	attacker, _ := NewInitiator(InitiatorConfig{Pattern: IKpsk2, Static: p.dev, RemoteStatic: gwPub[:], PSK: make([]byte, 32)})
	r, _ := NewResponder(ResponderConfig{Pattern: IKpsk2, Static: p.gw, PSK: p.psk})
	m1, _ := attacker.WriteMessage1(nil)
	r.ReadMessage1(m1)
	_, sess, _ := r.WriteMessage2(nil)
	forged := make([]byte, 40)
	if _, err := sess.Decrypt(forged); !errors.Is(err, ErrDecrypt) {
		t.Fatalf("forged first transport message: %v", err)
	}
	if sess.Confirmed() {
		t.Fatal("a forged message confirmed the responder")
	}
}

// The initiator is confirmed by message 2; the responder only by the first transport message.
func TestConfirmed(t *testing.T) {
	for _, pattern := range []Pattern{IK, IKpsk2} {
		ini, res := newPair(t).handshake(t, pattern)
		if !ini.Confirmed() || res.Confirmed() {
			t.Fatalf("%v after the handshake: initiator %v, responder %v", pattern, ini.Confirmed(), res.Confirmed())
		}
		reply, _ := res.Encrypt([]byte("early"))
		if _, err := ini.Decrypt(reply); err != nil || res.Confirmed() {
			t.Fatalf("%v: the responder's own send confirmed it: %v", pattern, err)
		}
		ct, _ := ini.Encrypt([]byte("proof"))
		if _, err := res.Decrypt(ct); err != nil || !res.Confirmed() {
			t.Fatalf("%v: the first transport message did not confirm the responder: %v", pattern, err)
		}
	}
}

func TestTamperedHandshake(t *testing.T) {
	for _, pattern := range []Pattern{IK, IKpsk2} {
		p := newPair(t)
		gwPub := PublicKey(p.gw)
		var psk []byte
		if pattern == IKpsk2 {
			psk = p.psk
		}
		for _, at := range []int{0, 40, 85} {
			i, _ := NewInitiator(InitiatorConfig{Pattern: pattern, Static: p.dev, RemoteStatic: gwPub[:], PSK: psk})
			r, _ := NewResponder(ResponderConfig{Pattern: pattern, Static: p.gw, PSK: psk, Authorize: allow})
			m1, _ := i.WriteMessage1([]byte("payload"))
			m1[at] ^= 1
			if _, err := r.ReadMessage1(m1); err == nil {
				t.Fatalf("pattern %d tamper at %d accepted", pattern, at)
			}
			if _, _, err := r.WriteMessage2(nil); !errors.Is(err, ErrHandshakeState) {
				t.Fatalf("message 2 after a failed message 1: %v", err)
			}
		}
		i, _ := NewInitiator(InitiatorConfig{Pattern: pattern, Static: p.dev, RemoteStatic: gwPub[:], PSK: psk})
		r, _ := NewResponder(ResponderConfig{Pattern: pattern, Static: p.gw, PSK: psk, Authorize: allow})
		m1, _ := i.WriteMessage1(nil)
		r.ReadMessage1(m1)
		m2, _, _ := r.WriteMessage2([]byte("x"))
		m2[len(m2)-1] ^= 1
		if _, _, err := i.ReadMessage2(m2); !errors.Is(err, ErrDecrypt) {
			t.Fatalf("tampered message 2: %v", err)
		}
	}
}

func TestWrongStaticKey(t *testing.T) {
	p := newPair(t)
	other, _ := GenerateKey()
	otherPub := PublicKey(other)
	i, _ := NewInitiator(InitiatorConfig{Pattern: IK, Static: p.dev, RemoteStatic: otherPub[:]})
	r, _ := NewResponder(ResponderConfig{Pattern: IK, Static: p.gw, Authorize: allow})
	m1, _ := i.WriteMessage1(nil)
	if _, err := r.ReadMessage1(m1); !errors.Is(err, ErrDecrypt) {
		t.Fatalf("message for another gateway: %v", err)
	}
}

func TestUnauthorizedPeer(t *testing.T) {
	p := newPair(t)
	gwPub := PublicKey(p.gw)
	denied := errors.New("not paired")
	var saw [KeySize]byte
	i, _ := NewInitiator(InitiatorConfig{Pattern: IK, Static: p.dev, RemoteStatic: gwPub[:]})
	r, _ := NewResponder(ResponderConfig{Pattern: IK, Static: p.gw, Authorize: func(rs [KeySize]byte) error { saw = rs; return denied }})
	m1, _ := i.WriteMessage1([]byte("hi"))
	if _, err := r.ReadMessage1(m1); !errors.Is(err, denied) {
		t.Fatalf("authorize error: %v", err)
	}
	if saw != PublicKey(p.dev) {
		t.Fatal("authorize saw the wrong key")
	}
	if _, _, err := r.WriteMessage2(nil); !errors.Is(err, ErrHandshakeState) {
		t.Fatalf("message 2 after refusal: %v", err)
	}
	if _, err := NewResponder(ResponderConfig{Pattern: IK, Static: p.gw}); !errors.Is(err, ErrAuthorizeNeeded) {
		t.Fatalf("IK responder without authorize: %v", err)
	}
}

func TestConfigErrors(t *testing.T) {
	p := newPair(t)
	gwPub := PublicKey(p.gw)
	if _, err := NewInitiator(InitiatorConfig{Pattern: IKpsk2, Static: p.dev, RemoteStatic: gwPub[:], PSK: []byte("short")}); !errors.Is(err, ErrPSK) {
		t.Fatal(err)
	}
	if _, err := NewInitiator(InitiatorConfig{Pattern: IK, Static: p.dev, RemoteStatic: gwPub[:4]}); !errors.Is(err, ErrRemoteStatic) {
		t.Fatal(err)
	}
	if _, err := NewInitiator(InitiatorConfig{Pattern: IK, RemoteStatic: gwPub[:]}); !errors.Is(err, ErrStatic) {
		t.Fatal(err)
	}
	if _, err := NewResponder(ResponderConfig{Pattern: IKpsk2, Static: p.gw}); !errors.Is(err, ErrPSK) {
		t.Fatal(err)
	}
}

func TestLowOrderKeys(t *testing.T) {
	p := newPair(t)
	i, _ := NewInitiator(InitiatorConfig{Pattern: IK, Static: p.dev, RemoteStatic: make([]byte, 32)})
	if _, err := i.WriteMessage1(nil); err == nil {
		t.Fatal("an all-zero gateway key was accepted")
	}
	gwPub := PublicKey(p.gw)
	i, _ = NewInitiator(InitiatorConfig{Pattern: IK, Static: p.dev, RemoteStatic: gwPub[:]})
	m1, _ := i.WriteMessage1(nil)
	clear(m1[:32])
	r, _ := NewResponder(ResponderConfig{Pattern: IK, Static: p.gw, Authorize: allow})
	if _, err := r.ReadMessage1(m1); err == nil {
		t.Fatal("an all-zero ephemeral was accepted")
	}
	// 1 is a point of order 4 on Curve25519.
	low := make([]byte, 32)
	low[0] = 1
	i, _ = NewInitiator(InitiatorConfig{Pattern: IK, Static: p.dev, RemoteStatic: low})
	if _, err := i.WriteMessage1(nil); err == nil {
		t.Fatal("a low-order gateway key was accepted")
	}
}

func TestDecryptErrorClosesSession(t *testing.T) {
	for _, pattern := range []Pattern{IK, IKpsk2} {
		ini, res := newPair(t).handshake(t, pattern)
		good, _ := ini.Encrypt([]byte("one"))
		if _, err := res.Decrypt(good); err != nil {
			t.Fatal(err)
		}
		if _, err := res.Decrypt(good); !errors.Is(err, ErrDecrypt) {
			t.Fatalf("a replay is refused: %v", err)
		}
		next, _ := ini.Encrypt([]byte("two"))
		if _, err := res.Decrypt(next); !errors.Is(err, ErrSessionClosed) {
			t.Fatalf("a closed session decrypts nothing more: %v", err)
		}
		if _, err := res.Encrypt([]byte("x")); !errors.Is(err, ErrSessionClosed) || !res.Closed() {
			t.Fatalf("a closed session encrypts nothing more: %v", err)
		}
		ini2, res2 := newPair(t).handshake(t, pattern)
		ct, _ := ini2.Encrypt([]byte("payload"))
		ct[0] ^= 0x80
		if _, err := res2.Decrypt(ct); !errors.Is(err, ErrDecrypt) {
			t.Fatal(err)
		}
		if _, err := res2.Decrypt([]byte("short")); !errors.Is(err, ErrSessionClosed) {
			t.Fatal(err)
		}
	}
}

func TestNonceExhausted(t *testing.T) {
	ini, res := newPair(t).handshake(t, IK)
	ini.send.cs.n = math.MaxUint64 - 1
	res.recv.cs.n = math.MaxUint64 - 1
	ct, err := ini.Encrypt([]byte("last"))
	if err != nil {
		t.Fatal(err)
	}
	if pt, err := res.Decrypt(ct); err != nil || string(pt) != "last" {
		t.Fatal(pt, err)
	}
	if _, err := ini.Encrypt([]byte("wrap")); !errors.Is(err, ErrNonceExhausted) || !ini.Closed() {
		t.Fatalf("encrypt at 2^64-1: %v", err)
	}
	if _, err := res.Decrypt(ct); !errors.Is(err, ErrNonceExhausted) || !res.Closed() {
		t.Fatalf("decrypt at 2^64-1: %v", err)
	}
}

func TestConcurrentDirections(t *testing.T) {
	ini, res := newPair(t).handshake(t, IKpsk2)
	const n = 200
	toRes, toIni := make(chan []byte, n), make(chan []byte, n)
	var wg sync.WaitGroup
	for _, side := range []struct {
		send     *Session
		recv     *Session
		out, in  chan []byte
		sendName string
	}{{ini, ini, toRes, toIni, "ini"}, {res, res, toIni, toRes, "res"}} {
		wg.Add(2)
		go func() {
			defer wg.Done()
			for k := range n {
				ct, err := side.send.Encrypt([]byte{byte(k)})
				if err != nil {
					t.Error(err)
					return
				}
				side.out <- ct
			}
		}()
		go func() {
			defer wg.Done()
			for k := range n {
				pt, err := side.recv.Decrypt(<-side.in)
				if err != nil || pt[0] != byte(k) {
					t.Error(side.sendName, k, err)
					return
				}
			}
		}()
	}
	wg.Wait()
}

func TestHandshakeStepOrder(t *testing.T) {
	p := newPair(t)
	gwPub := PublicKey(p.gw)
	i, _ := NewInitiator(InitiatorConfig{Pattern: IK, Static: p.dev, RemoteStatic: gwPub[:]})
	if _, _, err := i.ReadMessage2(make([]byte, 48)); !errors.Is(err, ErrHandshakeState) {
		t.Fatal(err)
	}
	if _, err := i.WriteMessage1(nil); !errors.Is(err, ErrHandshakeState) {
		t.Fatal("an out-of-order call ends the handshake")
	}
}
