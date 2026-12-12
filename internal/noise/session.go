package noise

import (
	"sync"
	"sync/atomic"
)

type direction struct {
	mu sync.Mutex
	cs cipherState
}

// Session is a finished handshake's transport: Encrypt and Decrypt are each safe to call from one
// goroutine while the other runs on another. A message that fails to decrypt, or a nonce run out,
// closes the session in both directions for good.
type Session struct {
	send, recv   direction
	closed       atomic.Bool
	confirmed    atomic.Bool
	hash         [32]byte
	remoteStatic [KeySize]byte
}

// HandshakeHash is the handshake's final h, the same on both sides, for channel binding.
func (s *Session) HandshakeHash() [32]byte { return s.hash }

// RemoteStatic is the peer's static public key. On the responder it is proven only once Confirmed.
func (s *Session) RemoteStatic() [KeySize]byte { return s.remoteStatic }

// Confirmed reports whether the peer has proven the session's keys: at once on the initiator, which
// decrypted message 2; on the responder only once a transport message from the initiator decrypts, the
// first proof that it holds its static key (and, in IKpsk2, the psk).
func (s *Session) Confirmed() bool { return s.confirmed.Load() }

// Closed reports whether a failure has closed the session.
func (s *Session) Closed() bool { return s.closed.Load() }

// Close ends the session.
func (s *Session) Close() { s.closed.Store(true) }

func (s *Session) Encrypt(plaintext []byte) ([]byte, error) {
	if len(plaintext) > MaxPayload {
		return nil, ErrMessageSize
	}
	s.send.mu.Lock()
	defer s.send.mu.Unlock()
	if s.closed.Load() {
		return nil, ErrSessionClosed
	}
	out, err := s.send.cs.encryptWithAd(nil, plaintext)
	if err != nil {
		s.closed.Store(true)
	}
	return out, err
}

func (s *Session) Decrypt(ciphertext []byte) ([]byte, error) {
	s.recv.mu.Lock()
	defer s.recv.mu.Unlock()
	if s.closed.Load() {
		return nil, ErrSessionClosed
	}
	if len(ciphertext) < TagSize || len(ciphertext) > MaxMessage {
		s.closed.Store(true)
		return nil, ErrMessageSize
	}
	out, err := s.recv.cs.decryptWithAd(nil, ciphertext)
	if err != nil {
		s.closed.Store(true)
		return nil, err
	}
	s.confirmed.Store(true)
	return out, nil
}
