package daemon

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	urlpath "path"
	"strings"
	"time"

	"sidegate/internal/domain"
	"sidegate/internal/relay"
	"sidegate/internal/remote"
)

// caller is who a request to the shared API comes from: the gateway's own page through nginx, or a paired
// device through the tunnel, with what that device may read as of this request.
type caller struct {
	local        bool
	deviceID     string
	allowSecrets bool
}

type callerKey struct{}

func withCaller(r *http.Request, c caller) *http.Request {
	return r.WithContext(context.WithValue(r.Context(), callerKey{}, c))
}

// callerOf is who sent r. A request that came by neither way is nobody: neither local nor allowed secrets.
func callerOf(r *http.Request) caller {
	c, _ := r.Context().Value(callerKey{}).(caller)
	return c
}

// localRefusal refuses what only the gateway's own page may do: turning remote access on or off, its relay
// and secret, and what a device may read.
func localRefusal(r *http.Request) *Answer {
	if callerOf(r).local {
		return nil
	}
	return webRefusal(http.StatusForbidden, "forbidden", RefusedLocalOnly, "Only the gateway's own page can do that.")
}

// secretRefusal refuses a read or write of credentials to a device not allowed them.
func secretRefusal(r *http.Request) *Answer {
	if c := callerOf(r); c.local || c.allowSecrets {
		return nil
	}
	return webRefusal(http.StatusForbidden, "forbidden", RefusedSecretDenied, "This device isn't allowed secrets.")
}

// gated serves h only when refusal lets r through. Carrying Sidegate-Revision lets keyed page writes
// read the 403 as a settled refusal instead of retrying until timeout.
func (w *web) gated(refusal func(*http.Request) *Answer, h http.Handler) http.Handler {
	return http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		if refused := refusal(r); refused != nil {
			setRevision(rw, w.app.view.Load().Revision)
			writeAnswer(rw, refused)
			return
		}
		h.ServeHTTP(rw, r)
	})
}

// gatedRead is gated for a read.
func gatedRead(refusal func(*http.Request) *Answer, h func(*http.Request) (any, *Answer)) func(*http.Request) (any, *Answer) {
	return func(r *http.Request) (any, *Answer) {
		if refused := refusal(r); refused != nil {
			return nil, refused
		}
		return h(r)
	}
}

// remoteRoute serves the shared API to a device the tunnel names, under the base path, as that device
// stands now: one unpaired since is refused, and one whose secrets were taken away reads none.
func (a *App) remoteRoute(api http.Handler, base string) http.Handler {
	return http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		id, ok := remote.DeviceOf(r.Context())
		d, paired := a.remoteState.Load().devices[id]
		if !ok || !paired {
			setRevision(rw, a.view.Load().Revision)
			writeAnswer(rw, webRefusal(http.StatusForbidden, "forbidden", RefusedDeviceGone, "This device is no longer paired."))
			return
		}
		p := urlpath.Clean(r.URL.Path)
		if !strings.HasPrefix(p, "/api/") {
			writeAnswer(rw, webRefusal(http.StatusNotFound, "validation", RefusedNoRoute, "No such route."))
			return
		}
		r = withCaller(r, caller{deviceID: d.ID, allowSecrets: d.AllowSecrets})
		r.URL.Path, r.URL.RawPath = strings.TrimSuffix(base, "/")+p, ""
		for _, h := range []string{AuthHeader, RoleHeader, ProofHeader} {
			r.Header.Del(h)
		}
		api.ServeHTTP(rw, r)
	})
}

// routeRemote registers remote access's routes on the shared API.
func (w *web) routeRemote(mux *http.ServeMux, read func(string, func(*http.Request) (any, *Answer))) {
	base := w.base
	read("api/remote", w.remoteView)
	mux.Handle("PUT "+base+"api/remote", w.gated(localRefusal, w.mutation(maxBody, w.parsePutRemote)))
	mux.Handle("POST "+base+"api/remote/pair", w.unkeyed(http.StatusOK, w.pair))
	mux.Handle("PATCH "+base+"api/remote/devices/{id}", w.mutation(maxBody, parseEditDevice))
	mux.Handle("DELETE "+base+"api/remote/devices/{id}", w.mutation(maxBody, func(r *http.Request, _ []byte) (Command, *Answer) {
		return DeleteDevice{ID: r.PathValue("id")}, nil
	}))
}

func (w *web) remoteView(r *http.Request) (any, *Answer) {
	return remoteViewOf(w.app.remoteState.Load(), w.app.remote.Status(), callerOf(r).deviceID), nil
}

func (w *web) parsePutRemote(_ *http.Request, body []byte) (Command, *Answer) {
	var dto struct {
		Enabled     *bool   `json:"enabled"`
		RelayURL    *string `json:"relayUrl"`
		RelaySecret *string `json:"relaySecret"`
	}
	if refused := decode(body, &dto); refused != nil {
		return nil, refused
	}
	if dto.Enabled == nil || dto.RelayURL == nil {
		return nil, webRefusal(http.StatusBadRequest, "validation", RefusedMalformed, "enabled and relayUrl are required.")
	}
	cmd := PutRemote{Enabled: *dto.Enabled}
	if *dto.RelayURL != "" || *dto.Enabled {
		relayURL, ok := w.relayURL(*dto.RelayURL)
		if !ok {
			return nil, invalid(RefusedRelayURL, "The relay URL must be an https address with no path, query or login.")
		}
		cmd.RelayURL = relayURL
	}
	if dto.RelaySecret != nil {
		if len(*dto.RelaySecret) < relay.MinSecret {
			return nil, invalid(RefusedRelaySecret, "A relay secret is at least 32 characters.")
		}
		cmd.RelaySecret = domain.NewSecret(*dto.RelaySecret)
	}
	return cmd, nil
}

// relayURL is text as the relay's base URL: https, a host, no login, query or fragment, no path but /.
// A test's relay on this host may be plain http.
func (w *web) relayURL(text string) (string, bool) {
	u, err := url.Parse(text)
	if err != nil || u.User != nil || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" || u.Opaque != "" || u.Hostname() == "" ||
		u.Path != "" && u.Path != "/" {
		return "", false
	}
	switch u.Scheme {
	case "https":
	case "http":
		ip, err := netip.ParseAddr(u.Hostname())
		if !w.app.bootstrap.LocalRelay || err != nil || !ip.IsLoopback() {
			return "", false
		}
	default:
		return "", false
	}
	return u.Scheme + "://" + u.Host, true
}

func parseEditDevice(r *http.Request, body []byte) (Command, *Answer) {
	var dto struct {
		Name         *string `json:"name"`
		AllowSecrets *bool   `json:"allowSecrets"`
	}
	if refused := decode(body, &dto); refused != nil {
		return nil, refused
	}
	if dto.Name == nil && dto.AllowSecrets == nil {
		return nil, webRefusal(http.StatusBadRequest, "validation", RefusedMalformed, "Send a name or allowSecrets.")
	}
	if dto.AllowSecrets != nil {
		if refused := localRefusal(r); refused != nil {
			return nil, refused
		}
	}
	return EditDevice{ID: r.PathValue("id"), Name: dto.Name, AllowSecrets: dto.AllowSecrets}, nil
}

// PairView is a new pairing link and what it carries. The link holds it all in its fragment, which no
// server ever sees.
type PairView struct {
	PairURL     string    `json:"pairUrl"`
	Token       string    `json:"token"`
	TokenID     string    `json:"tokenId"`
	ExpiresAt   time.Time `json:"expiresAt"`
	GatewayID   string    `json:"gatewayId"`
	RelayURL    string    `json:"relayUrl"`
	ClTag       string    `json:"clTag"`
	NoisePubkey string    `json:"noisePubkey"`
}

// pairLink is the JSON a pairing link's fragment holds.
type pairLink struct {
	G string `json:"g"`
	P string `json:"p"`
	C string `json:"c"`
	I string `json:"i"`
	T string `json:"t"`
	N string `json:"n,omitempty"`
}

// pair makes a pairing link. A device not allowed secrets can't make one that allows them.
func (w *web) pair(r *http.Request, body []byte) (any, *Answer) {
	var dto struct {
		AllowSecrets bool `json:"allowSecrets"`
	}
	if len(body) > 0 {
		if refused := decode(body, &dto); refused != nil {
			return nil, refused
		}
	}
	c := callerOf(r)
	if dto.AllowSecrets && !c.local && !c.allowSecrets {
		return nil, webRefusal(http.StatusForbidden, "forbidden", RefusedSecretDenied, "This device isn't allowed secrets, so it can't pair one that is.")
	}
	s := w.app.remoteState.Load()
	if !s.config.Enabled || s.clTag == "" || s.key == nil {
		return nil, webRefusal(http.StatusConflict, "validation", RefusedRemoteOff, "Remote access is off.")
	}
	tok, err := w.app.pairings.Issue(dto.AllowSecrets, c.deviceID)
	if errors.Is(err, remote.ErrTooManyTokens) {
		return nil, webRefusal(http.StatusTooManyRequests, "retryable", RefusedPairingsFull, "Too many pairing links are open. Try again in a few minutes.")
	}
	if err != nil {
		return nil, unavailable()
	}
	b64 := base64.RawURLEncoding.EncodeToString
	link := pairLink{G: s.config.GatewayID, P: s.noisePub(), C: s.clTag, I: b64(tok.ID[:]), T: b64(tok.Secret[:])}
	if host, err := os.Hostname(); err == nil {
		link.N = host
	}
	encoded, _ := json.Marshal(link)
	return PairView{PairURL: s.config.RelayURL + "/#pair=" + b64(encoded), Token: link.T, TokenID: link.I, ExpiresAt: tok.Expires.UTC(),
		GatewayID: link.G, RelayURL: s.config.RelayURL, ClTag: link.C, NoisePubkey: link.P}, nil
}

// remoteHost is the daemon as the remote engine asks it.
type remoteHost struct{ a *App }

func (h remoteHost) Device(pub [32]byte) (string, bool) {
	id, ok := h.a.remoteState.Load().byKey[pub]
	return id, ok
}

func (h remoteHost) Pair(ctx context.Context, pub [32]byte, name string, t remote.Token) (string, error) {
	id := randomHex(16)
	_, err := h.a.Execute(ctx, PairDevice{ID: id, Pubkey: pub, Name: name, PairedBy: t.PairedBy, AllowSecrets: t.AllowSecrets})
	return id, err
}

// Hello confirms the device is still paired to pub, and touches its seen_at once a day.
func (h remoteHost) Hello(ctx context.Context, id string, pub [32]byte) error {
	d, ok := h.a.remoteState.Load().devices[id]
	if !ok || d.Pubkey != pub {
		return errors.New("remote: that device is no longer paired")
	}
	if h.a.control.now().Sub(d.SeenAt) < seenEvery {
		return nil
	}
	_, err := h.a.Execute(ctx, TouchDevice{ID: id})
	return err
}

func (h remoteHost) ServeHTTP(rw http.ResponseWriter, r *http.Request) {
	api := h.a.remoteAPI.Load()
	if api == nil {
		writeAnswer(rw, unavailable())
		return
	}
	(*api).ServeHTTP(rw, r)
}

// Events is App.Events as JSON. A stream that fell behind goes on after a resync event, which has the page
// read everything again, as an SSE reconnect does.
func (h remoteHost) Events(ctx context.Context) <-chan []byte {
	out := make(chan []byte)
	go func() {
		defer close(out)
		for ctx.Err() == nil {
			changes := h.a.Events(ctx)
			for open := true; open; {
				var e ChangeEvent
				select {
				case <-ctx.Done():
					return
				case e, open = <-changes:
				}
				if !open {
					e = ChangeEvent{At: time.Now().UTC(), Revision: h.a.view.Load().Revision, Kind: "resync", Resync: true}
				}
				encoded, err := json.Marshal(e)
				if err != nil {
					return
				}
				select {
				case out <- encoded:
				case <-ctx.Done():
					return
				}
			}
		}
	}()
	return out
}

// Status says a change of the relay socket or of who is online, as a remote event.
func (h remoteHost) Status(remote.Status) {
	h.a.feed.emit(ChangeEvent{At: time.Now().UTC(), Revision: h.a.view.Load().Revision, Kind: "remote"})
}

// newRemote is the daemon's remote engine, falling back through the fetch exits.
func (a *App) newRemote() *remote.Engine {
	return remote.New(remote.Options{Host: remoteHost{a}, Tokens: &a.pairings, Exits: a.exits.remoteExits, AllowLoopback: a.bootstrap.LocalRelay,
		Version: func() string { return a.updates.build.Version }})
}
