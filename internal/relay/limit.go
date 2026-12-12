package relay

import (
	"sync"
	"time"
)

// rate is a token bucket's size and refill: burst tokens, one more each every.
type rate struct {
	burst float64
	every time.Duration
}

// Limits per tag: keyed by gateway id and kind, which is what a tag names. Never by address, which a
// reverse proxy would make one for everyone, and never by a forwarded header, which anyone can write.
var (
	gatewayRate  = rate{burst: 10, every: 5 * time.Second}
	clientRate   = rate{burst: 30, every: time.Second}
	presenceRate = rate{burst: 60, every: time.Second}
)

type bucket struct {
	tokens float64
	at     time.Time
}

type limiter struct {
	mu      sync.Mutex
	buckets map[string]*bucket
	now     func() time.Time
}

func newLimiter() *limiter { return &limiter{buckets: map[string]*bucket{}, now: time.Now} }

func (l *limiter) allow(key string, r rate) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.now()
	if len(l.buckets) > 10000 {
		l.sweep(now)
	}
	b := l.buckets[key]
	if b == nil {
		b = &bucket{tokens: r.burst, at: now}
		l.buckets[key] = b
	}
	b.tokens = min(r.burst, b.tokens+float64(now.Sub(b.at))/float64(r.every))
	b.at = now
	if b.tokens < 1 {
		return false
	}
	b.tokens--
	return true
}

// sweep drops buckets idle long enough to have refilled whatever their rate.
func (l *limiter) sweep(now time.Time) {
	for k, b := range l.buckets {
		if now.Sub(b.at) > 10*time.Minute {
			delete(l.buckets, k)
		}
	}
}
