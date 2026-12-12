package remote

import "time"

// SetTimings shortens the engine's waits for a test, and puts them back when it ends.
func SetTimings(confirm, rotation time.Duration) (restore func()) {
	c, r := confirmWithin, rotationEvery
	confirmWithin, rotationEvery = confirm, rotation
	return func() { confirmWithin, rotationEvery = c, r }
}

// SetPings shortens the socket's keepalive for a test, and puts it back when it ends.
func SetPings(every, within time.Duration) (restore func()) {
	e, w := pingEvery, pongWithin
	pingEvery, pongWithin = every, within
	return func() { pingEvery, pongWithin = e, w }
}

// Held is the most requests any of the engine's sessions holds now, and the most refusals any waits on.
func Held(e *Engine) (reqs, refusing int) {
	e.mu.Lock()
	rc := e.conn
	e.mu.Unlock()
	if rc == nil {
		return 0, 0
	}
	rc.mu.Lock()
	defer rc.mu.Unlock()
	for _, p := range rc.peers {
		p.mu.Lock()
		reqs, refusing = max(reqs, len(p.reqs)), max(refusing, p.refusing)
		p.mu.Unlock()
	}
	return reqs, refusing
}
