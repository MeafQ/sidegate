package remote

import (
	"crypto/rand"
	"errors"
	"slices"
	"sync"
	"time"
)

const (
	// TokenTTL is how long a pairing token lasts.
	TokenTTL = 10 * time.Minute
	// MaxTokens bounds the live pairing tokens.
	MaxTokens = 16
)

// ErrTooManyTokens refuses a token past MaxTokens live ones.
var ErrTooManyTokens = errors.New("remote: too many pairing links are open")

// Token is one pairing link's secret: the psk an IKpsk2 handshake proves, under ID, and what the device it
// pairs is given.
type Token struct {
	ID           [TokenIDSize]byte
	Secret       [32]byte
	AllowSecrets bool
	PairedBy     string // The device that asked for it, or "" for the gateway's own page.
	Expires      time.Time
}

// Tokens is the live pairing tokens, held in memory only: a restart forgets them. Its zero value is ready.
type Tokens struct {
	mu   sync.Mutex
	live map[[TokenIDSize]byte]Token
	// Now is the clock; nil is time.Now.
	Now func() time.Time
}

func (t *Tokens) now() time.Time {
	if t.Now != nil {
		return t.Now()
	}
	return time.Now()
}

// prune drops expired tokens. The caller holds mu.
func (t *Tokens) prune() {
	now := t.now()
	for id, tok := range t.live {
		if !now.Before(tok.Expires) {
			delete(t.live, id)
		}
	}
}

// Issue makes a token of 32 random bytes, under a random id, for TokenTTL.
func (t *Tokens) Issue(allowSecrets bool, pairedBy string) (Token, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.prune()
	if len(t.live) >= MaxTokens {
		return Token{}, ErrTooManyTokens
	}
	if t.live == nil {
		t.live = map[[TokenIDSize]byte]Token{}
	}
	tok := Token{AllowSecrets: allowSecrets, PairedBy: pairedBy, Expires: t.now().Add(TokenTTL)}
	rand.Read(tok.Secret[:])
	for {
		rand.Read(tok.ID[:])
		if _, taken := t.live[tok.ID]; !taken {
			break
		}
	}
	t.live[tok.ID] = tok
	return tok, nil
}

// Peek finds a live token without using it up.
func (t *Tokens) Peek(id [TokenIDSize]byte) (Token, bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.prune()
	tok, ok := t.live[id]
	return tok, ok
}

// Consume uses a live token up: only the first call for it finds it.
func (t *Tokens) Consume(id [TokenIDSize]byte) (Token, bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.prune()
	tok, ok := t.live[id]
	delete(t.live, id)
	return tok, ok
}

// Revoke drops every token the named devices asked for.
func (t *Tokens) Revoke(pairedBy ...string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	for id, tok := range t.live {
		if tok.PairedBy != "" && slices.Contains(pairedBy, tok.PairedBy) {
			delete(t.live, id)
		}
	}
}

// RevokeSecrets drops every token a device asked for that would pair a device allowed secrets.
func (t *Tokens) RevokeSecrets(pairedBy string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	for id, tok := range t.live {
		if tok.AllowSecrets && tok.PairedBy != "" && tok.PairedBy == pairedBy {
			delete(t.live, id)
		}
	}
}

// Clear drops every token.
func (t *Tokens) Clear() {
	t.mu.Lock()
	defer t.mu.Unlock()
	clear(t.live)
}
