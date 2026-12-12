package relay

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"path"
	"strings"
	"sync"

	"github.com/coder/websocket"
)

// MinSecret is the shortest relay secret the relay accepts.
const MinSecret = 32

// DefaultReleases is where /app/v/ fetches release files from.
const DefaultReleases = "https://github.com/MeafQ/sidegate/releases/download"

// Config is one relay.
type Config struct {
	// Secret keys the gateway and client tags; at least MinSecret bytes.
	Secret []byte
	// MinVersion is the oldest release /app/v/ serves and /relay.json announces, a tag such as v0.4.0.
	MinVersion string
	// ReleasesURL is the base /app/v/<version>/<file> proxies from: <ReleasesURL>/<version>/<file>.
	ReleasesURL string
	// Assets, when set, serves /app/v/ files from this directory instead, and lets a gateway say "dev".
	Assets string
	// CacheDir, when set, keeps each release file the proxy fetched with a 200.
	CacheDir string
	// Client fetches release files; nil is a default client.
	Client *http.Client
}

// Server serves the relay's HTTP and WebSocket endpoints.
type Server struct {
	cfg      Config
	hub      *hub
	mux      *http.ServeMux
	limits   *limiter
	client   *http.Client
	shutOnce sync.Once
}

// New checks cfg and builds the server.
func New(cfg Config) (*Server, error) {
	if len(cfg.Secret) < MinSecret {
		return nil, errors.New("relay: the secret must be at least 32 bytes")
	}
	if _, ok := parseVersion(cfg.MinVersion); !ok {
		return nil, errors.New("relay: min version must be a release tag such as v0.4.0")
	}
	if cfg.ReleasesURL == "" {
		cfg.ReleasesURL = DefaultReleases
	}
	cfg.ReleasesURL = strings.TrimRight(cfg.ReleasesURL, "/")
	s := &Server{cfg: cfg, hub: newHub(), mux: http.NewServeMux(), limits: newLimiter(), client: cfg.Client}
	if s.client == nil {
		s.client = &http.Client{Timeout: assetTimeout}
	}
	s.mux.HandleFunc("GET /relay.json", s.relayJSON)
	s.mux.HandleFunc("POST /presence", s.presence)
	s.mux.HandleFunc("/presence", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Allow", http.MethodPost)
		fail(w, http.StatusMethodNotAllowed)
	})
	s.mux.HandleFunc("GET /ws/gateway", s.gatewaySocket)
	s.mux.HandleFunc("GET /ws/client", s.clientSocket)
	s.mux.HandleFunc("GET /app/v/{version}/{file}", s.app)
	s.mux.HandleFunc("/", s.launcher)
	return s, nil
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) { s.mux.ServeHTTP(w, r) }

// Shutdown closes every socket with 1001 and waits for their close handshakes, or for ctx.
func (s *Server) Shutdown(ctx context.Context) error {
	s.shutOnce.Do(s.hub.shutdown)
	done := make(chan struct{})
	go func() {
		s.hub.live.Wait()
		close(done)
	}()
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(v)
}

func fail(w http.ResponseWriter, status int) {
	w.Header().Set("Cache-Control", "no-store")
	http.Error(w, http.StatusText(status), status)
}

func (s *Server) relayJSON(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"proto": Proto, "minVersion": s.cfg.MinVersion})
}

// MaxPresence is the most gateways one /presence asks about, in at most maxPresenceBody bytes.
const (
	MaxPresence     = 32
	maxPresenceBody = 16 << 10
)

type presenceQuery struct {
	ID    string `json:"id"`
	ClTag string `json:"clTag"`
}

type presenceAnswer struct {
	ID      string `json:"id"`
	Online  bool   `json:"online"`
	Version string `json:"version,omitempty"`
	// RateLimited marks a gateway asked about too often: its answer is unknown, not offline.
	RateLimited bool `json:"rateLimited,omitempty"`
}

// presence answers each gateway on its own: one asked about too often is marked rateLimited and the
// rest still answer. Only a batch whose every valid gateway is limited is a 429.
func (s *Server) presence(w http.ResponseWriter, r *http.Request) {
	if r.ContentLength > maxPresenceBody {
		fail(w, http.StatusRequestEntityTooLarge)
		return
	}
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxPresenceBody))
	dec.DisallowUnknownFields()
	var query []presenceQuery
	err := dec.Decode(&query)
	if err == nil && dec.Decode(&struct{}{}) != io.EOF {
		err = errors.New("trailing data")
	}
	if tooLarge := new(http.MaxBytesError); errors.As(err, &tooLarge) {
		fail(w, http.StatusRequestEntityTooLarge)
		return
	}
	if err != nil || query == nil || len(query) > MaxPresence {
		fail(w, http.StatusBadRequest)
		return
	}
	answers := make([]presenceAnswer, len(query))
	valid, limited := 0, 0
	for i, q := range query {
		answers[i] = presenceAnswer{ID: q.ID}
		if !ValidGatewayID(q.ID) || !tagEqual(ClientTag(s.cfg.Secret, q.ID), q.ClTag) {
			continue
		}
		valid++
		if !s.limits.allow("presence:"+q.ID, presenceRate) {
			answers[i].RateLimited = true
			limited++
			continue
		}
		answers[i].Online, answers[i].Version = s.hub.presence(q.ID)
	}
	if valid > 0 && limited == valid {
		fail(w, http.StatusTooManyRequests)
		return
	}
	writeJSON(w, http.StatusOK, answers)
}

func (s *Server) allowedVersion(v string) bool {
	_, ok := parseVersion(v)
	return ok || (v == "dev" && s.cfg.Assets != "")
}

func (s *Server) accept(w http.ResponseWriter, r *http.Request) (*websocket.Conn, bool) {
	// The tag is the only credential and no cookie rides along, so another page's origin gains nothing.
	ws, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		return nil, false
	}
	ws.SetReadLimit(MaxFrame)
	return ws, true
}

func (s *Server) gatewaySocket(w http.ResponseWriter, r *http.Request) {
	id, version := r.URL.Query().Get("id"), r.URL.Query().Get("version")
	if !ValidGatewayID(id) {
		fail(w, http.StatusBadRequest)
		return
	}
	got, ok := bearer(r.Header.Get("Authorization"))
	if !ok {
		w.Header().Set("WWW-Authenticate", "Bearer")
		fail(w, http.StatusUnauthorized)
		return
	}
	if !tagEqual(GatewayTag(s.cfg.Secret, id), got) {
		fail(w, http.StatusForbidden)
		return
	}
	if !s.allowedVersion(version) {
		fail(w, http.StatusBadRequest)
		return
	}
	if !s.limits.allow("gw:"+id, gatewayRate) {
		fail(w, http.StatusTooManyRequests)
		return
	}
	ws, ok := s.accept(w, r)
	if !ok {
		return
	}
	p := newPeer(ws, gatewayQueue)
	p.version = version
	rm, ok := s.hub.enter(id, p)
	if !ok {
		ws.Close(closeShutdown, "relay shutting down")
		return
	}
	rm.seatGateway(p)
	rm.mu.Unlock()
	s.serve(p, func(frame []byte) bool { return rm.fromGateway(p, frame) }, func() {
		s.hub.exit(id, rm, func() {
			rm.unseatGateway(p)
			p.drain()
		})
	})
}

func (s *Server) clientSocket(w http.ResponseWriter, r *http.Request) {
	id, got := r.URL.Query().Get("id"), r.URL.Query().Get("tag")
	if !ValidGatewayID(id) {
		fail(w, http.StatusBadRequest)
		return
	}
	if got == "" {
		fail(w, http.StatusUnauthorized)
		return
	}
	if !tagEqual(ClientTag(s.cfg.Secret, id), got) {
		fail(w, http.StatusForbidden)
		return
	}
	if !s.limits.allow("cl:"+id, clientRate) {
		fail(w, http.StatusTooManyRequests)
		return
	}
	ws, ok := s.accept(w, r)
	if !ok {
		return
	}
	p := newPeer(ws, clientQueue)
	rm, ok := s.hub.enter(id, p)
	if !ok {
		ws.Close(closeShutdown, "relay shutting down")
		return
	}
	added := rm.addClient(p)
	rm.mu.Unlock()
	if !added {
		p.close(closeFull, "too many clients")
	}
	s.serve(p, func(frame []byte) bool { return rm.fromClient(p, frame) }, func() {
		s.hub.exit(id, rm, func() { rm.removeClient(p) })
	})
}

// serve reads p's frames into handle until the socket ends or p is closed, then leaves the room at once
// and waits for p's writer, whose close handshake a silent peer can hold for its whole timeout.
func (s *Server) serve(p *peer, handle func([]byte) bool, leave func()) {
	written := make(chan struct{})
	go func() {
		defer close(written)
		p.run()
	}()
	for !p.closed() {
		typ, data, err := p.ws.Read(context.Background()) // ends when the writer closes the socket
		if err != nil {
			p.close(websocket.StatusAbnormalClosure, "")
			break
		}
		if typ == websocket.MessageText {
			if string(data) == "ping" {
				p.sendPong()
				continue
			}
			p.close(closeTextFrame, "binary frames only")
			break
		}
		if !handle(data) {
			p.close(closeProtocol, "bad frame")
			break
		}
	}
	leave()
	<-written
	s.hub.release(p)
}

// launcherCSP keeps the launcher to its own origin's scripts and styles.
const launcherCSP = "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self' wss: ws:; img-src 'self' data:; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"

// LauncherHTML is the placeholder launcher every relay serves at / until the launcher ships.
const LauncherHTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Sidegate relay</title>
</head>
<body>
<h1>Sidegate relay</h1>
<p>This relay carries end-to-end encrypted sessions to Sidegate gateways. Open the link your gateway gave you to connect.</p>
</body>
</html>
`

// launcher answers every path no other route takes, and every method those routes refuse.
func (s *Server) launcher(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		fail(w, http.StatusMethodNotAllowed)
		return
	}
	p := r.URL.Path
	if strings.HasPrefix(p, "/app/") || strings.HasPrefix(p, "/ws/") || strings.Contains(path.Base(p), ".") {
		fail(w, http.StatusNotFound)
		return
	}
	h := w.Header()
	h.Set("Content-Type", "text/html; charset=utf-8")
	h.Set("Content-Security-Policy", launcherCSP)
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("Cache-Control", "no-cache")
	io.WriteString(w, LauncherHTML)
}
