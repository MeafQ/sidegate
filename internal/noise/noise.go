// Package noise runs the two Noise handshakes of remote access, exactly as the Noise Protocol Framework
// (revision 34) defines them, on the standard library alone:
//
//	Noise_IK_25519_AESGCM_SHA256      a paired device's session
//	  <- s
//	  ...
//	  -> e, es, s, ss
//	  <- e, ee, se
//
//	Noise_IKpsk2_25519_AESGCM_SHA256  pairing, the 32-byte pairing token as the psk
//	  <- s
//	  ...
//	  -> e, es, s, ss
//	  <- e, ee, se, psk
//
// The device is always the initiator and knows the gateway's static key; the gateway is the responder.
// In IKpsk2 the psk is mixed at the end of the second message (the framework's psk2 position), so the
// responder learns the initiator's static key from the first message but sees proof of the token only
// when the initiator's first transport message decrypts: a pairing is stored after that, never before.
package noise

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"math"
)

// Pattern names one of the two handshakes.
type Pattern int

const (
	// IK authenticates a device whose static key the responder already holds.
	IK Pattern = iota
	// IKpsk2 pairs a device that holds the pairing token.
	IKpsk2
)

func (p Pattern) protocolName() string {
	if p == IKpsk2 {
		return "Noise_IKpsk2_25519_AESGCM_SHA256"
	}
	return "Noise_IK_25519_AESGCM_SHA256"
}

const (
	// KeySize is the size of an X25519 key, a psk, and a cipher key.
	KeySize = 32
	// TagSize is the AES-GCM tag each encrypted payload carries.
	TagSize = 16
	// MaxMessage is the framework's limit on a handshake or transport message.
	MaxMessage = 65535
	// MaxPayload is the largest plaintext one transport message carries.
	MaxPayload = MaxMessage - TagSize
)

var (
	ErrDecrypt         = errors.New("noise: message failed to authenticate")
	ErrNonceExhausted  = errors.New("noise: nonce exhausted")
	ErrSessionClosed   = errors.New("noise: session closed by an earlier failure")
	ErrHandshakeState  = errors.New("noise: handshake step out of order or after a failure")
	ErrMessageSize     = errors.New("noise: message too short or too long")
	ErrPSK             = errors.New("noise: IKpsk2 needs a 32-byte psk")
	ErrRemoteStatic    = errors.New("noise: remote static key must be 32 bytes")
	ErrStatic          = errors.New("noise: a static X25519 private key is required")
	ErrAuthorizeNeeded = errors.New("noise: an IK responder needs an Authorize callback")
)

var curve = ecdh.X25519()

// GenerateKey makes a new static or ephemeral X25519 key.
func GenerateKey() (*ecdh.PrivateKey, error) { return curve.GenerateKey(rand.Reader) }

// PublicKey returns a key's 32-byte public half.
func PublicKey(k *ecdh.PrivateKey) [KeySize]byte {
	var out [KeySize]byte
	copy(out[:], k.PublicKey().Bytes())
	return out
}

// dh refuses a low-order or malformed public key: crypto/ecdh fails on an all-zero shared secret.
func dh(priv *ecdh.PrivateKey, pub []byte) ([]byte, error) {
	if len(pub) != KeySize {
		return nil, ErrRemoteStatic
	}
	pk, err := curve.NewPublicKey(pub)
	if err != nil {
		return nil, err
	}
	return priv.ECDH(pk)
}

type cipherState struct {
	aead cipher.AEAD
	n    uint64
}

func (c *cipherState) initializeKey(k []byte) {
	block, err := aes.NewCipher(k)
	if err != nil {
		panic(err) // a 32-byte key never fails
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		panic(err)
	}
	c.aead, c.n = aead, 0
}

func (c *cipherState) hasKey() bool { return c.aead != nil }

// nonce is 4 zero bytes and the counter, big-endian, as the framework's AESGCM cipher defines it.
func nonce(n uint64) []byte {
	var out [12]byte
	binary.BigEndian.PutUint64(out[4:], n)
	return out[:]
}

func (c *cipherState) encryptWithAd(ad, plaintext []byte) ([]byte, error) {
	if !c.hasKey() {
		return append([]byte(nil), plaintext...), nil
	}
	if c.n == math.MaxUint64 {
		return nil, ErrNonceExhausted
	}
	out := c.aead.Seal(nil, nonce(c.n), plaintext, ad)
	c.n++
	return out, nil
}

func (c *cipherState) decryptWithAd(ad, ciphertext []byte) ([]byte, error) {
	if !c.hasKey() {
		return append([]byte(nil), ciphertext...), nil
	}
	if c.n == math.MaxUint64 {
		return nil, ErrNonceExhausted
	}
	out, err := c.aead.Open(nil, nonce(c.n), ciphertext, ad)
	if err != nil {
		return nil, ErrDecrypt
	}
	c.n++
	return out, nil
}

type symmetricState struct {
	cs cipherState
	ck [32]byte
	h  [32]byte
}

func (s *symmetricState) initialize(protocolName string) {
	if len(protocolName) <= len(s.h) {
		s.h = [32]byte{}
		copy(s.h[:], protocolName)
	} else {
		s.h = sha256.Sum256([]byte(protocolName))
	}
	s.ck = s.h
}

// hkdfN is the framework's HKDF: RFC 5869 with the chaining key as salt and no info, n 32-byte outputs.
func (s *symmetricState) hkdfN(ikm []byte, n int) [][]byte {
	okm, err := hkdf.Key(sha256.New, ikm, s.ck[:], "", 32*n)
	if err != nil {
		panic(err)
	}
	out := make([][]byte, n)
	for i := range out {
		out[i] = okm[32*i : 32*(i+1)]
	}
	return out
}

func (s *symmetricState) mixKey(ikm []byte) {
	out := s.hkdfN(ikm, 2)
	copy(s.ck[:], out[0])
	s.cs.initializeKey(out[1])
}

func (s *symmetricState) mixHash(data []byte) {
	h := sha256.New()
	h.Write(s.h[:])
	h.Write(data)
	h.Sum(s.h[:0])
}

func (s *symmetricState) mixKeyAndHash(ikm []byte) {
	out := s.hkdfN(ikm, 3)
	copy(s.ck[:], out[0])
	s.mixHash(out[1])
	s.cs.initializeKey(out[2])
}

func (s *symmetricState) encryptAndHash(plaintext []byte) ([]byte, error) {
	ct, err := s.cs.encryptWithAd(s.h[:], plaintext)
	if err != nil {
		return nil, err
	}
	s.mixHash(ct)
	return ct, nil
}

func (s *symmetricState) decryptAndHash(ciphertext []byte) ([]byte, error) {
	pt, err := s.cs.decryptWithAd(s.h[:], ciphertext)
	if err != nil {
		return nil, err
	}
	s.mixHash(ciphertext)
	return pt, nil
}

func (s *symmetricState) split() (c1, c2 cipherState) {
	out := s.hkdfN(nil, 2)
	c1.initializeKey(out[0])
	c2.initializeKey(out[1])
	return c1, c2
}

// handshake is what both roles share: the symmetric state, the keys, and a step counter that a failure
// ends for good.
type handshake struct {
	sym     symmetricState
	pattern Pattern
	s       *ecdh.PrivateKey
	e       *ecdh.PrivateKey
	rs      [KeySize]byte
	re      [KeySize]byte
	psk     []byte
	step    int
	failed  bool
	testE   *ecdh.PrivateKey // a fixed ephemeral key, set only by this package's tests
}

func (h *handshake) init(pattern Pattern, prologue []byte, s *ecdh.PrivateKey, psk []byte) error {
	if pattern != IK && pattern != IKpsk2 {
		return errors.New("noise: unknown pattern")
	}
	if s == nil || s.Curve() != curve {
		return ErrStatic
	}
	if pattern == IKpsk2 {
		if len(psk) != KeySize {
			return ErrPSK
		}
		h.psk = append([]byte(nil), psk...)
	} else if psk != nil {
		return errors.New("noise: IK takes no psk")
	}
	h.pattern, h.s = pattern, s
	h.sym.initialize(pattern.protocolName())
	h.sym.mixHash(prologue)
	return nil
}

func (h *handshake) newEphemeral() error {
	if h.testE != nil {
		h.e = h.testE
		return nil
	}
	e, err := GenerateKey()
	if err != nil {
		return err
	}
	h.e = e
	return nil
}

// mixE is the `e` token's hashing: in a psk handshake the public ephemeral also feeds MixKey.
func (h *handshake) mixE(pub []byte) {
	h.sym.mixHash(pub)
	if h.pattern == IKpsk2 {
		h.sym.mixKey(pub)
	}
}

func (h *handshake) mixDH(priv *ecdh.PrivateKey, pub []byte) error {
	secret, err := dh(priv, pub)
	if err != nil {
		return err
	}
	h.sym.mixKey(secret)
	return nil
}

// begin checks the step and marks the handshake failed until finish clears it, so any early return fails it.
func (h *handshake) begin(step int) error {
	if h.failed || h.step != step {
		h.failed = true
		return ErrHandshakeState
	}
	h.failed = true
	return nil
}

func (h *handshake) finish() {
	h.failed = false
	h.step++
}

func (h *handshake) session(initiator bool) *Session {
	c1, c2 := h.sym.split()
	s := &Session{hash: h.sym.h, remoteStatic: h.rs}
	s.confirmed.Store(initiator)
	if initiator {
		s.send.cs, s.recv.cs = c1, c2
	} else {
		s.send.cs, s.recv.cs = c2, c1
	}
	h.s, h.e, h.psk = nil, nil, nil
	return s
}

// InitiatorConfig is the device side of a handshake.
type InitiatorConfig struct {
	Pattern  Pattern
	Prologue []byte
	// Static is the device's own key.
	Static *ecdh.PrivateKey
	// RemoteStatic is the gateway's public key, known before the handshake.
	RemoteStatic []byte
	// PSK is the 32-byte pairing token, for IKpsk2 only.
	PSK []byte
}

// Initiator writes the first message and reads the second.
type Initiator struct{ h handshake }

func NewInitiator(cfg InitiatorConfig) (*Initiator, error) {
	i := &Initiator{}
	if len(cfg.RemoteStatic) != KeySize {
		return nil, ErrRemoteStatic
	}
	if err := i.h.init(cfg.Pattern, cfg.Prologue, cfg.Static, cfg.PSK); err != nil {
		return nil, err
	}
	copy(i.h.rs[:], cfg.RemoteStatic)
	i.h.sym.mixHash(i.h.rs[:]) // the pre-message `<- s`
	return i, nil
}

// WriteMessage1 is `-> e, es, s, ss` followed by the encrypted payload.
func (i *Initiator) WriteMessage1(payload []byte) ([]byte, error) {
	h := &i.h
	if err := h.begin(0); err != nil {
		return nil, err
	}
	if 32+48+len(payload)+TagSize > MaxMessage {
		return nil, ErrMessageSize
	}
	if err := h.newEphemeral(); err != nil {
		return nil, err
	}
	epub := h.e.PublicKey().Bytes()
	msg := append([]byte(nil), epub...)
	h.mixE(epub)
	if err := h.mixDH(h.e, h.rs[:]); err != nil {
		return nil, err
	}
	encS, err := h.sym.encryptAndHash(h.s.PublicKey().Bytes())
	if err != nil {
		return nil, err
	}
	msg = append(msg, encS...)
	if err := h.mixDH(h.s, h.rs[:]); err != nil {
		return nil, err
	}
	ct, err := h.sym.encryptAndHash(payload)
	if err != nil {
		return nil, err
	}
	h.finish()
	return append(msg, ct...), nil
}

// ReadMessage2 is `<- e, ee, se` (and `psk` for IKpsk2). It returns the responder's payload and the session.
func (i *Initiator) ReadMessage2(msg []byte) ([]byte, *Session, error) {
	h := &i.h
	if err := h.begin(1); err != nil {
		return nil, nil, err
	}
	if len(msg) < 32+TagSize || len(msg) > MaxMessage {
		return nil, nil, ErrMessageSize
	}
	copy(h.re[:], msg[:32])
	h.mixE(h.re[:])
	if err := h.mixDH(h.e, h.re[:]); err != nil {
		return nil, nil, err
	}
	if err := h.mixDH(h.s, h.re[:]); err != nil {
		return nil, nil, err
	}
	if h.pattern == IKpsk2 {
		h.sym.mixKeyAndHash(h.psk)
	}
	payload, err := h.sym.decryptAndHash(msg[32:])
	if err != nil {
		return nil, nil, err
	}
	h.finish()
	return payload, h.session(true), nil
}

// ResponderConfig is the gateway side of a handshake.
type ResponderConfig struct {
	Pattern  Pattern
	Prologue []byte
	// Static is the gateway's own key.
	Static *ecdh.PrivateKey
	// PSK is the 32-byte pairing token, for IKpsk2 only.
	PSK []byte
	// Authorize sees the initiator's static key once it is decrypted and `ss` is mixed, before the
	// second message is built; an error ends the handshake. IK requires it; IKpsk2 calls it when set.
	Authorize func(remoteStatic [KeySize]byte) error
}

// Responder reads the first message and writes the second.
type Responder struct {
	h         handshake
	authorize func([KeySize]byte) error
}

func NewResponder(cfg ResponderConfig) (*Responder, error) {
	if cfg.Pattern == IK && cfg.Authorize == nil {
		return nil, ErrAuthorizeNeeded
	}
	r := &Responder{authorize: cfg.Authorize}
	if err := r.h.init(cfg.Pattern, cfg.Prologue, cfg.Static, cfg.PSK); err != nil {
		return nil, err
	}
	pub := cfg.Static.PublicKey().Bytes()
	r.h.sym.mixHash(pub) // the pre-message `<- s`
	return r, nil
}

// ReadMessage1 is `-> e, es, s, ss`. It returns the initiator's payload once Authorize has accepted its key.
func (r *Responder) ReadMessage1(msg []byte) ([]byte, error) {
	h := &r.h
	if err := h.begin(0); err != nil {
		return nil, err
	}
	if len(msg) < 32+48+TagSize || len(msg) > MaxMessage {
		return nil, ErrMessageSize
	}
	copy(h.re[:], msg[:32])
	h.mixE(h.re[:])
	if err := h.mixDH(h.s, h.re[:]); err != nil {
		return nil, err
	}
	rs, err := h.sym.decryptAndHash(msg[32:80])
	if err != nil {
		return nil, err
	}
	copy(h.rs[:], rs)
	if err := h.mixDH(h.s, h.rs[:]); err != nil {
		return nil, err
	}
	payload, err := h.sym.decryptAndHash(msg[80:])
	if err != nil {
		return nil, err
	}
	if r.authorize != nil {
		if err := r.authorize(h.rs); err != nil {
			return nil, err
		}
	}
	h.finish()
	return payload, nil
}

// RemoteStatic is the initiator's static key, valid after ReadMessage1. In IKpsk2 the key is proven to
// hold the token only once the session's first Decrypt succeeds.
func (r *Responder) RemoteStatic() [KeySize]byte { return r.h.rs }

// WriteMessage2 is `<- e, ee, se` (and `psk` for IKpsk2) followed by the encrypted payload.
func (r *Responder) WriteMessage2(payload []byte) ([]byte, *Session, error) {
	h := &r.h
	if err := h.begin(1); err != nil {
		return nil, nil, err
	}
	if 32+len(payload)+TagSize > MaxMessage {
		return nil, nil, ErrMessageSize
	}
	if err := h.newEphemeral(); err != nil {
		return nil, nil, err
	}
	epub := h.e.PublicKey().Bytes()
	msg := append([]byte(nil), epub...)
	h.mixE(epub)
	if err := h.mixDH(h.e, h.re[:]); err != nil {
		return nil, nil, err
	}
	if err := h.mixDH(h.e, h.rs[:]); err != nil {
		return nil, nil, err
	}
	if h.pattern == IKpsk2 {
		h.sym.mixKeyAndHash(h.psk)
	}
	ct, err := h.sym.encryptAndHash(payload)
	if err != nil {
		return nil, nil, err
	}
	h.finish()
	return append(msg, ct...), h.session(false), nil
}
