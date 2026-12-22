package daemon

import (
	"bytes"
	"cmp"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"maps"
	"mime"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/user"
	urlpath "path"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"sidegate/internal/catalogue"
	"sidegate/internal/domain"
	"sidegate/internal/fetch"
	"sidegate/internal/metrics"
	"sidegate/internal/unifi"
)

// AuthHeader is how nginx says this request passed UniFi's login. Its hook clears
// whatever the browser sent and sets it from the auth subrequest, so it is empty if that
// subrequest never ran: a changed auth contract closes the page rather than opening it.
//
// RoleHeader is UniFi's X-UserRole from that same auth subrequest, also replaced by the
// hook. UniFi's auth_request passes every logged-in account (including View-Only and
// member roles), API keys, and peer tokens; only owner and admin roles are admitted.
//
// ProofHeader says the speaker is that hook, since a process allowed on the socket, such
// as any of nginx's user, could send AuthHeader itself. Its value is ProofPath's, which
// only root can read, in a hook file only nginx's master can read.
//
// CSRFHeader carries the daemon's own CSRF token on a write. UniFi's login runs a CSRF
// check of its own in front, on X-Csrf-Token, which the hook clears before the daemon. Ours
// stays, since UniFi's doesn't run on a console with it turned off.
//
// RevisionHeader is on every answer to a write that takes a key: the view revision the
// write was committed at, which every command that runs moves, and the first
// answer's on a replay. The page settles a write once api/state's revision reaches it.
const (
	AuthHeader     = "X-Sidegate-Auth"
	RoleHeader     = "X-Sidegate-Role"
	ProofHeader    = "X-Sidegate-Proof"
	CSRFHeader     = "X-Sidegate-Csrf"
	RevisionHeader = "Sidegate-Revision"
)

const (
	maxBody       = 64 << 10
	maxSourceBody = 1 << 20 // A pasted document, or a pasted rule list, can be bigger than a form: the Acme shape alone is 53 KB.
	enqueueLimit  = 5 * time.Second
)

// sseKeepalive is how long an idle event stream waits before writing a keepalive, so a
// proxy between the page and the daemon keeps it open. It is an event, not a comment, which
// EventSource never reports, so the page can tell a stream that died without closing. Only the
// HTTP writer sends it: App.Events stays silent when nothing changed.
var sseKeepalive = 15 * time.Second

// ChangeEvent says which reads went stale. See web/API.md.
type ChangeEvent struct {
	ID       Cursor                `json:"id"`
	At       time.Time             `json:"at"`
	Revision domain.IntentRevision `json:"revision"`
	Kind     string                `json:"kind"`
	Slot     *domain.SlotID        `json:"slot"`
	Source   *domain.SourceID      `json:"source"`
}

// eventFeed fans invalidations out to open pages. It never blocks a commit: a client
// that falls behind is closed, and the page's reconnect fetches everything again.
type eventFeed struct {
	mu      sync.Mutex
	seq     uint64
	clients map[chan ChangeEvent]struct{}
}

const feedQueue = 32

func (f *eventFeed) emit(e ChangeEvent) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.seq++
	e.ID = Cursor(strconv.FormatUint(f.seq, 10))
	for client := range f.clients {
		select {
		case client <- e:
		default:
			delete(f.clients, client)
			close(client)
		}
	}
}

func (f *eventFeed) join() chan ChangeEvent {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.clients == nil {
		f.clients = map[chan ChangeEvent]struct{}{}
	}
	client := make(chan ChangeEvent, feedQueue)
	f.clients[client] = struct{}{}
	return client
}

func (f *eventFeed) leave(client chan ChangeEvent) {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.clients, client)
}

func (f *eventFeed) dropAll() {
	f.mu.Lock()
	defer f.mu.Unlock()
	for client := range f.clients {
		delete(f.clients, client)
		close(client)
	}
}

func (f *eventFeed) size() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.clients)
}

// Events is a stream of changes until ctx ends or the client falls behind. The page
// fetches everything after any reconnect, so nothing replays from an old cursor.
func (a *App) Events(ctx context.Context) <-chan ChangeEvent {
	client := a.feed.join()
	context.AfterFunc(ctx, func() { a.feed.leave(client) })
	return client
}

// keyLocks serializes requests under one key. The controller already does for a write;
// this also covers a probe, which runs outside it.
type keyLocks struct {
	mu   sync.Mutex
	held map[domain.RequestID]chan struct{}
}

func (k *keyLocks) lock(ctx context.Context, key domain.RequestID) (unlock func(), err error) {
	for {
		k.mu.Lock()
		if k.held == nil {
			k.held = map[domain.RequestID]chan struct{}{}
		}
		wait, busy := k.held[key]
		if !busy {
			done := make(chan struct{})
			k.held[key] = done
			k.mu.Unlock()
			return func() {
				k.mu.Lock()
				delete(k.held, key)
				k.mu.Unlock()
				close(done)
			}, nil
		}
		k.mu.Unlock()
		select {
		case <-wait:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}

type web struct {
	activityReads activityReader
	app           *App
	base          string
	assets        fs.FS
	token         func() string
	keys          keyLocks
	urls          keyLocks // By a feed's URL digest, so two writes of one URL read it one after the other.
	reviews       sourceReviews
	// replayed is called for an answer given from the store. Only a test sets it.
	replayed func(*http.Request)
}

// Handler serves the API in web/API.md and the page under the base path. It trusts only
// what nginx's hook says, and is bound only to a filesystem-protected Unix socket, never
// to a TCP port. A response means durable acceptance, not applied readiness: what follows
// arrives through api/events.
func (a *App) Handler(assets fs.FS) http.Handler {
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		panic(err)
	}
	token := base64.RawURLEncoding.EncodeToString(raw)
	return a.handler(assets, func() string { return token }, nil)
}

// handler is the page's handler: the API and the page, to an owner or Super Admin nginx's hook vouched for.
func (a *App) handler(assets fs.FS, token func() string, replayed func(*http.Request)) http.Handler {
	base := a.bootstrap.BasePath
	w := &web{app: a, base: base, assets: assets, token: token, replayed: replayed}
	mux := http.NewServeMux()
	api := apiRoutes{w: w, mux: mux}
	api.read("api/session", w.session)
	api.read("api/state", func(*http.Request) (any, *Answer) { return a.Snapshot(), nil })
	api.read("api/servers", w.servers)
	api.read("api/unifi/clients", w.unifiClients)
	api.read("api/analytics", w.analytics)
	api.read("api/analytics/sources", w.sourceAnalytics)
	api.read("api/switches", w.switches)
	api.read("api/replaced", w.replaced)
	api.read("api/sources/{id}/refreshes", w.refreshes)
	api.read("api/sources/{id}/url", w.sourceURL)
	api.read("api/sources/{id}/text", w.sourceText)
	api.read("api/sources/{id}/servers/{server}/text", w.serverText)
	api.read("api/lists/{id}/text", w.listText)
	api.read("api/lists/{id}/url", w.listURL)
	api.read("api/lists/{id}/catalog", w.listCatalog)
	api.read("api/settings", func(*http.Request) (any, *Answer) { return a.Settings(), nil })
	api.read("api/activity/recording", w.recording)
	api.handle(http.MethodPost, "api/activity/recording/start", w.unkeyed(http.StatusOK, w.startRecording))
	api.handle(http.MethodPost, "api/activity/recording/stop", w.unkeyed(http.StatusOK, w.stopRecording))
	api.handle(http.MethodPost, "api/activity/recording/clear", w.unkeyed(http.StatusOK, w.clearRecording))
	api.handle(http.MethodPost, "api/activity/recording/end", w.unkeyed(http.StatusOK, w.endRecording))
	api.read("api/resources", func(*http.Request) (any, *Answer) { return a.resources.read(), nil })
	api.handle(http.MethodGet, "api/events", http.HandlerFunc(w.events))
	api.write(http.MethodPut, "api/settings", parsePutSettings)
	api.write(http.MethodPut, "api/settings/updates", parsePutUpdatePreferences)
	api.handle(http.MethodPut, "api/unifi/key", w.unifiKey())
	api.write(http.MethodDelete, "api/unifi/key", func(*http.Request, []byte) (Command, *Answer) { return DeleteUniFiKey{}, nil })
	api.handle(http.MethodPost, "api/unifi/refresh", w.unkeyed(http.StatusOK, w.refreshUniFi))
	api.handle(http.MethodPost, "api/slots/{id}/dns-probe", w.unkeyed(http.StatusOK, w.startDNSProbe))
	api.read("api/slots/{id}/dns-probe/{nonce}", w.dnsProbeResult)
	api.handle(http.MethodPost, "api/slots/{id}/close-flows", w.unkeyed(http.StatusOK, w.closeFlows))
	api.write(http.MethodPut, "api/slots/{id}", parsePutSlot)
	api.handle(http.MethodDelete, "api/slots/{id}", w.deleteSlot())
	api.write(http.MethodPost, "api/slots/{id}/client/enable", func(r *http.Request, _ []byte) (Command, *Answer) {
		return EnableClient{ID: domain.SlotID(r.PathValue("id"))}, nil
	})
	api.write(http.MethodPost, "api/slots/{id}/client/recreate", func(r *http.Request, _ []byte) (Command, *Answer) {
		return RecreateClient{ID: domain.SlotID(r.PathValue("id"))}, nil
	})
	api.handle(http.MethodPut, "api/slots/gateway", w.putGateway())
	api.write(http.MethodPatch, "api/slots/gateway", parseEditGateway)
	api.handle(http.MethodPost, "api/host/restart-os", w.unkeyed(http.StatusAccepted, w.restartOS))
	api.handle(http.MethodPut, "api/sources/{id}", w.putSource())
	api.write(http.MethodDelete, "api/sources/{id}", parseDeleteSource)
	api.write(http.MethodPost, "api/sources/{id}/refresh", parseRefreshSource)
	api.write(http.MethodPut, "api/sources/{id}/announcement/seen", parseMarkAnnouncement)
	api.handle(http.MethodPost, "api/sources/{id}/servers", w.mutation(maxSourceBody, w.parseAddServers))
	api.handle(http.MethodPut, "api/sources/{id}/servers/{server}", w.mutation(maxSourceBody, w.parsePutServer))
	api.write(http.MethodDelete, "api/sources/{id}/servers/{server}", parseDeleteServer)
	api.handle(http.MethodPost, "api/lists/inspect", w.unkeyed(http.StatusOK, w.inspectList))
	api.handle(http.MethodPut, "api/lists", w.createList())
	api.handle(http.MethodPut, "api/lists/{id}", w.putList())
	api.write(http.MethodDelete, "api/lists/{id}", parseDeleteList)
	api.write(http.MethodPost, "api/lists/{id}/refresh", parseRefreshList)
	api.handle(http.MethodPost, "api/match", w.unkeyedUpTo(maxSourceBody, http.StatusOK, w.match))
	api.write(http.MethodPut, "api/groups/{id}", parsePutGroup)
	api.write(http.MethodDelete, "api/groups/{id}", parseDeleteGroup)
	api.handle(http.MethodPut, "api/routes/{id}", w.putRoute())
	api.write(http.MethodDelete, "api/routes/{id}", parseDeleteRoute)
	api.handle(http.MethodPost, "api/groups/preview", w.unkeyed(http.StatusOK, w.previewGroup))
	api.read("api/update", w.update)
	api.handle(http.MethodPost, "api/update/check", w.unkeyed(http.StatusOK, w.checkForUpdates))
	api.handle(http.MethodPost, "api/update", w.unkeyed(http.StatusAccepted, w.pressUpdate))
	api.handle(http.MethodPost, "api/servers/{id}/probe", w.probe())
	noRoute := func(*http.Request, []byte) (Command, *Answer) {
		return nil, webRefusal(http.StatusNotFound, "validation", RefusedNoRoute, "No such route.")
	}
	mux.HandleFunc(base, func(rw http.ResponseWriter, r *http.Request) {
		safe := r.Method == http.MethodGet || r.Method == http.MethodHead
		switch {
		case strings.HasPrefix(r.URL.Path, base+"api/") && safe:
			writeAnswer(rw, webRefusal(http.StatusNotFound, "validation", RefusedNoRoute, "No such route."))
		case strings.HasPrefix(r.URL.Path, base+"api/"):
			w.mutation(maxBody, noRoute).ServeHTTP(rw, r)
		case safe:
			w.page(rw, r)
		default:
			http.Error(rw, "method not allowed", http.StatusMethodNotAllowed)
		}
	})
	return http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		if !a.vouchedFor(r) {
			http.Error(rw, "not authenticated", http.StatusUnauthorized)
			return
		}
		if !adminRole(r.Header.Get(RoleHeader)) {
			http.Error(rw, "admin role required", http.StatusForbidden)
			return
		}
		mux.ServeHTTP(rw, r)
	})
}

// vouchedFor needs both headers: the proof says this is the hook, and the auth header says
// the hook's login subrequest ran. With no proof configured nobody is vouched for.
func (a *App) vouchedFor(r *http.Request) bool {
	return len(a.proof) > 0 && r.Header.Get(AuthHeader) != "" &&
		subtle.ConstantTimeCompare([]byte(r.Header.Get(ProofHeader)), a.proof) == 1
}

// adminRole matches UniFi OS's own admin check: only owner and admin (Super Admin) sessions
// carry full console access; viewer, member, custom, API-key, and peer-token callers do not.
func adminRole(role string) bool {
	return role == "owner" || role == "admin"
}

func webRefusal(status int, kind string, reason Reason, message string) *Answer {
	return answerOf(status, errorBody{Kind: kind, Reason: reason, Message: message})
}

func answerOf(status int, body errorBody) *Answer {
	encoded, _ := json.Marshal(body)
	return &Answer{Status: status, Body: encoded}
}

func unavailable() *Answer {
	return webRefusal(http.StatusServiceUnavailable, "unavailable", RefusedUnavailable, "The gateway couldn't answer that just now.")
}

func writeAnswer(rw http.ResponseWriter, a *Answer) {
	h := rw.Header()
	h.Set("Content-Type", "application/json")
	h.Set("Cache-Control", "no-store")
	h.Set("X-Content-Type-Options", "nosniff")
	if a.ETag != "" {
		h.Set("ETag", a.ETag)
	}
	rw.WriteHeader(a.Status)
	rw.Write(a.Body)
}

// Session is api/session's answer: who is signed in, the daemon's CSRF token, and the build
// that answers, its version and the release it runs from.
type Session struct {
	User    string  `json:"user"`
	CSRF    string  `json:"csrf"`
	Version string  `json:"version"`
	Release *string `json:"release"`
}

func (w *web) session(*http.Request) (any, *Answer) {
	return Session{User: "owner", CSRF: w.token(), Version: w.app.updates.build.Version, Release: w.app.release}, nil
}

func (w *web) update(r *http.Request) (any, *Answer) {
	view, err := w.app.updates.view(r.Context())
	if err != nil {
		log.Printf("update: %v", err)
		return nil, unavailable()
	}
	return view, nil
}

// checkForUpdates checks at once for a press. For the page's own check, auto, the owner's setting and the
// day since the last one decide.
func (w *web) checkForUpdates(r *http.Request, body []byte) (any, *Answer) {
	var dto struct {
		Auto *bool `json:"auto"`
	}
	if refused := decode(body, &dto); refused != nil {
		return nil, refused
	}
	if dto.Auto == nil {
		return nil, webRefusal(http.StatusBadRequest, "validation", RefusedMalformed, "auto is true or false.")
	}
	updates := w.app.updates
	switch {
	case !updates.updates() && !*dto.Auto:
		return nil, noReleases()
	case !updates.updates(), *dto.Auto && !w.app.Settings().CheckForUpdates:
	default:
		if err := updates.check(r.Context(), *dto.Auto); err != nil {
			log.Printf("the check for a newer release: %v", err)
			return nil, unavailable()
		}
	}
	return w.update(r)
}

func (w *web) pressUpdate(r *http.Request, body []byte) (any, *Answer) {
	var dto struct {
		Version      *string `json:"version"`
		RestartsCore *bool   `json:"restartsCore"`
	}
	if refused := decode(body, &dto); refused != nil {
		return nil, refused
	}
	if dto.Version == nil || dto.RestartsCore == nil {
		return nil, webRefusal(http.StatusBadRequest, "validation", RefusedMalformed, "An update names its version and whether it restarts the core.")
	}
	view, refused := w.app.updates.press(r.Context(), *dto.Version, *dto.RestartsCore)
	return view, refused
}

func noReleases() *Answer {
	return webRefusal(http.StatusUnprocessableEntity, string(KindUnsupported), RefusedNoReleases, "This build takes no updates.")
}

func (w *web) servers(r *http.Request) (any, *Answer) {
	query := r.URL.Query()
	page := PageQuery{Cursor: Cursor(query.Get("cursor")), Source: domain.SourceID(query.Get("source")), Country: query.Get("country")}
	if text := query.Get("limit"); text != "" {
		limit, err := strconv.Atoi(text)
		if err != nil || limit < 1 {
			return nil, webRefusal(http.StatusBadRequest, "validation", RefusedBadQuery, "limit must be a positive number.")
		}
		page.Limit = limit
	}
	out, err := w.app.Servers(page)
	switch {
	case errors.Is(err, ErrBadCursor):
		return nil, badQuery("cursor isn't one this daemon gave.")
	case errors.Is(err, ErrCatalogueChanged):
		return nil, webRefusal(http.StatusConflict, string(KindConflict), RefusedCatalogueChanged, "The servers changed since that page. Read them again from the first page.")
	}
	return out, nil
}

func badQuery(message string) *Answer {
	return webRefusal(http.StatusBadRequest, "validation", RefusedBadQuery, message)
}

// analyticsWindow is an analytics read's from, to and bucket.
func analyticsWindow(query url.Values) (AnalyticsQuery, *Answer) {
	from, err := time.Parse(time.RFC3339Nano, query.Get("from"))
	if err != nil {
		return AnalyticsQuery{}, badQuery("from must be a time.")
	}
	to, err := time.Parse(time.RFC3339Nano, query.Get("to"))
	if err != nil {
		return AnalyticsQuery{}, badQuery("to must be a time.")
	}
	bucket, err := time.ParseDuration(query.Get("bucket"))
	if err != nil {
		return AnalyticsQuery{}, badQuery("bucket must be a duration such as 300s.")
	}
	if (metrics.Window{From: from, To: to, Step: bucket}).Validate() != nil {
		return AnalyticsQuery{}, badQuery("That range can't be charted: from before to, in steps of 5 minutes, and not too many of them.")
	}
	return AnalyticsQuery{From: from, To: to, Bucket: bucket}, nil
}

func (w *web) analytics(r *http.Request) (any, *Answer) {
	query := r.URL.Query()
	q, refused := analyticsWindow(query)
	if refused != nil {
		return nil, refused
	}
	for _, id := range query["source"] {
		q.Sources = append(q.Sources, domain.SourceID(id))
	}
	for _, id := range query["lineage"] {
		q.Lineages = append(q.Lineages, domain.LineageID(id))
	}
	report, err := w.app.Analytics(r.Context(), q, w.app.control.now())
	if errors.Is(err, metrics.ErrTooMany) {
		return nil, badQuery("That read holds too many buckets: name fewer servers, or ask a shorter range or a wider bucket.")
	}
	if err != nil {
		log.Printf("analytics: %v", err)
		return nil, unavailable()
	}
	return report, nil
}

func (w *web) sourceAnalytics(r *http.Request) (any, *Answer) {
	q, refused := analyticsWindow(r.URL.Query())
	if refused != nil {
		return nil, refused
	}
	report, err := w.app.SourceAnalytics(r.Context(), q, w.app.control.now())
	if errors.Is(err, metrics.ErrTooMany) {
		return nil, badQuery("That read holds too many buckets: ask a shorter range or a wider bucket.")
	}
	if err != nil {
		log.Printf("source analytics: %v", err)
		return nil, unavailable()
	}
	return report, nil
}

func (w *web) switches(r *http.Request) (any, *Answer) {
	out, err := w.app.Switches(r.Context())
	if err != nil {
		log.Printf("switches: %v", err)
		return nil, unavailable()
	}
	return out, nil
}

func (w *web) refreshes(r *http.Request) (any, *Answer) {
	id := domain.SourceID(r.PathValue("id"))
	if _, ok := w.app.published.Load().sources[id]; !ok {
		return nil, webRefusal(http.StatusNotFound, "validation", RefusedSourceGone, "That source is gone.")
	}
	out, err := w.app.Refreshes(r.Context(), id)
	if err != nil {
		log.Printf("refreshes: %v", err)
		return nil, unavailable()
	}
	return out, nil
}

// sourceURL gives the owner back a source's URL, which carries its token, so an editor can show it.
func (w *web) sourceURL(r *http.Request) (any, *Answer) {
	source, ok := w.app.published.Load().sources[domain.SourceID(r.PathValue("id"))]
	remote, fetched := source.Origin.Remote()
	if !ok || !fetched {
		return nil, webRefusal(http.StatusNotFound, "validation", RefusedNotRemote, "That source has no URL.")
	}
	return w.secretURL(r, remote.Location)
}

// SourceText is a pasted source's text, all of it or one server's, which carries credentials, so an
// editor can show it.
type SourceText struct {
	Text string `json:"text"`
}

// sourceText is every server of a pasted source as one document. Servers no one document of their
// format holds are each an Xray config of their own, named by its remarks.
func (w *web) sourceText(r *http.Request) (any, *Answer) {
	pub := w.app.published.Load()
	manual, refused := pastedSource(pub, r)
	if refused != nil {
		return nil, refused
	}
	raws := make([]string, len(manual.Items))
	for i, item := range manual.Items {
		raw, err := w.app.Queries.state.secret(r.Context(), item.Text)
		if err != nil {
			log.Printf("%s: %v", r.URL.Path, err)
			return nil, unavailable()
		}
		raws[i] = raw
	}
	if text, ok := catalogue.Combine(raws); ok {
		return SourceText{Text: text}, nil
	}
	text, err := xrayText(pub.world.catalogue, manual.Items)
	if err != nil {
		log.Printf("%s: %v", r.URL.Path, err)
		return nil, webRefusal(http.StatusUnprocessableEntity, "validation", RefusedMixedFormats,
			"These servers can't be shown as one text. Edit them one at a time.")
	}
	return SourceText{Text: text}, nil
}

// serverText is the text one server of a pasted source was read from.
func (w *web) serverText(r *http.Request) (any, *Answer) {
	manual, refused := pastedSource(w.app.published.Load(), r)
	if refused != nil {
		return nil, refused
	}
	at, ok := manual.Item(domain.LineageID(r.PathValue("server")))
	if !ok {
		return nil, webRefusal(http.StatusNotFound, "validation", RefusedServerGone, "That server is gone.")
	}
	raw, err := w.app.Queries.state.secret(r.Context(), manual.Items[at].Text)
	if err != nil {
		log.Printf("%s: %v", r.URL.Path, err)
		return nil, unavailable()
	}
	return SourceText{Text: raw}, nil
}

// pastedSource is the pasted source a read of text names, refused as a write of its servers is.
func pastedSource(pub *published, r *http.Request) (domain.Manual, *Answer) {
	source, ok := pub.sources[domain.SourceID(r.PathValue("id"))]
	if !ok {
		return domain.Manual{}, webRefusal(http.StatusNotFound, "validation", RefusedSourceGone, "That source is gone.")
	}
	manual, pasted := source.Origin.Manual()
	if !pasted {
		return domain.Manual{}, webRefusal(http.StatusUnprocessableEntity, "validation", RefusedNotManual, notManual)
	}
	return manual, nil
}

func (w *web) secretURL(r *http.Request, ref domain.SecretRef) (any, *Answer) {
	url, err := w.app.Queries.state.secret(r.Context(), ref)
	if err != nil {
		log.Printf("%s: %v", r.URL.Path, err)
		return nil, unavailable()
	}
	return struct {
		URL string `json:"url"`
	}{url}, nil
}

func (w *web) replaced(r *http.Request) (any, *Answer) {
	out, err := w.app.Replaced(r.Context())
	if err != nil {
		log.Printf("replaced: %v", err)
		return nil, unavailable()
	}
	return out, nil
}

// events is the page's SSE stream.
func (w *web) events(rw http.ResponseWriter, r *http.Request) {
	flusher, ok := rw.(http.Flusher)
	if !ok {
		writeAnswer(rw, unavailable())
		return
	}
	h := rw.Header()
	h.Set("Content-Type", "text/event-stream")
	h.Set("Cache-Control", "no-store")
	h.Set("X-Accel-Buffering", "no")
	// Once the browser sees the stream open it can start its resync read.
	// Join first so a change just after that read is already queued.
	changes := w.app.Events(r.Context())
	rw.WriteHeader(http.StatusOK)
	io.WriteString(rw, ": connected\n\n")
	flusher.Flush()
	idle := time.NewTimer(sseKeepalive)
	defer idle.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-idle.C:
			if _, err := io.WriteString(rw, "event: keepalive\ndata: {}\n\n"); err != nil {
				return
			}
			flusher.Flush()
			idle.Reset(sseKeepalive)
		case e, open := <-changes:
			if !open {
				return
			}
			data, err := json.Marshal(e)
			if err != nil {
				return
			}
			if _, err := fmt.Fprintf(rw, "id: %s\ndata: %s\n\n", e.ID, data); err != nil {
				return
			}
			flusher.Flush()
			idle.Reset(sseKeepalive)
		}
	}
}

// checked runs a mutation's checks in API.md's order. None of these refusals is
// remembered under the key.
func (w *web) checked(rw http.ResponseWriter, r *http.Request, limit int64) (key domain.RequestID, body []byte, ok bool) {
	setRevision(rw, w.app.view.Load().Revision)
	if !w.csrf(rw, r) {
		return "", nil, false
	}
	key = domain.RequestID(r.Header.Get("Idempotency-Key"))
	if key == "" {
		writeAnswer(rw, webRefusal(http.StatusBadRequest, "validation", RefusedKeyMissing, "Idempotency-Key is required."))
		return "", nil, false
	}
	body, ok = readBody(rw, r, limit)
	return key, body, ok
}

func (w *web) csrf(rw http.ResponseWriter, r *http.Request) bool {
	given, want := r.Header.Get(CSRFHeader), w.token()
	if subtle.ConstantTimeCompare([]byte(given), []byte(want)) != 1 {
		writeAnswer(rw, webRefusal(http.StatusForbidden, "csrf", RefusedToken, "The page's token expired."))
		return false
	}
	return true
}

func readBody(rw http.ResponseWriter, r *http.Request, limit int64) ([]byte, bool) {
	body, err := io.ReadAll(http.MaxBytesReader(rw, r.Body, limit))
	if err != nil {
		writeAnswer(rw, webRefusal(http.StatusBadRequest, "validation", RefusedTooLarge, "That request is too large."))
		return nil, false
	}
	if len(body) > 0 {
		media, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if media != "application/json" {
			writeAnswer(rw, webRefusal(http.StatusUnsupportedMediaType, "validation", RefusedNotJSON, "Send JSON."))
			return nil, false
		}
	}
	return body, true
}

func fingerprint(r *http.Request, body []byte) []byte {
	sum := sha256.New()
	parts := []string{r.Method, r.URL.Path, r.Header.Get("If-Match"), r.Header.Get("If-None-Match")}
	if r.URL.RawQuery != "" {
		parts = append(parts, r.URL.RawQuery)
	}
	for _, part := range parts {
		fmt.Fprintf(sum, "%d:%s,", len(part), part)
	}
	sum.Write(body)
	return sum.Sum(nil)
}

func (w *web) mutation(limit int64, parse func(*http.Request, []byte) (Command, *Answer)) http.Handler {
	return http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		key, body, ok := w.checked(rw, r, limit)
		if !ok {
			return
		}
		w.settle(rw, r, pageWrite{Key: key, Fingerprint: fingerprint(r, body), Decision: decided(parse(r, body))})
	})
}

// settle hands a write to the controller and answers with what it stored. Giving up on
// the queue promises that nothing was committed. Once the controller holds the write, a
// client that left still finds its answer under the key.
func (w *web) settle(rw http.ResponseWriter, r *http.Request, write pageWrite) {
	unlock, err := w.keys.lock(r.Context(), write.Key)
	if err != nil {
		writeAnswer(rw, unavailable())
		return
	}
	defer unlock()
	w.deliver(rw, r, write)
}

func (w *web) deliver(rw http.ResponseWriter, r *http.Request, write pageWrite) {
	if result, ok := w.send(rw, r, write); ok {
		w.respond(rw, r, result)
	}
}

// send hands write to the controller and gives back what it decided, and false once rw is answered or
// the client left.
func (w *web) send(rw http.ResponseWriter, r *http.Request, write pageWrite) (commandResult, bool) {
	reply := make(chan commandResult, 1)
	queued := time.NewTimer(enqueueLimit)
	defer queued.Stop()
	select {
	case w.app.commands <- envelope{page: &write, reply: reply}:
	case <-queued.C:
		writeAnswer(rw, webRefusal(http.StatusServiceUnavailable, "retryable", RefusedBusy, "The gateway is busy. Try again."))
		return commandResult{}, false
	case <-r.Context().Done():
		return commandResult{}, false
	}
	select {
	case result := <-reply:
		return result, true
	case <-r.Context().Done():
		return commandResult{}, false
	}
}

// respond answers with what the controller decided. A refusal it didn't remember carries
// the revision it was decided at, as a receipt does; a failure keeps the one checked set.
func (w *web) respond(rw http.ResponseWriter, r *http.Request, result commandResult) {
	var refusal *CommandError
	switch {
	case errors.As(result.err, &refusal):
		setRevision(rw, result.receipt.Revision)
		writeAnswer(rw, refusal.answer())
	case result.err != nil:
		log.Printf("%s %s: %v", r.Method, r.URL.Path, result.err)
		writeAnswer(rw, webRefusal(http.StatusServiceUnavailable, "retryable", RefusedNotSaved, "The gateway couldn't save that. Try again."))
	default:
		if result.receipt.Replayed && w.replayed != nil {
			w.replayed(r)
		}
		setRevision(rw, result.receipt.Revision)
		writeAnswer(rw, result.receipt.Answer)
	}
}

func setRevision(rw http.ResponseWriter, revision domain.IntentRevision) {
	rw.Header().Set(RevisionHeader, strconv.FormatUint(uint64(revision), 10))
}

// outsideTries is how many times outside decides a write whose read a commit of its source outran.
const outsideTries = 2

// decider decides one page write. It returns nil once it has answered rw with something that promises
// nothing, such as a probe that didn't finish.
type decider func(rw http.ResponseWriter, r *http.Request, body []byte) pageDecision

// outside is a page write its handler decides outside the controller, since that takes seconds. A disk that
// takes no write refuses it before then.
func (w *web) outside(name string, limit int64, decide decider) http.Handler {
	return w.tested(name, limit, w.savable(decide))
}

// savable is decide while the disk takes writes. Nothing it did outside the controller, such as a download
// or a drop-in it put in place, would be kept otherwise.
func (w *web) savable(decide decider) decider {
	return func(rw http.ResponseWriter, r *http.Request, body []byte) pageDecision {
		if fault := w.app.view.Load().StorageFault; fault != nil {
			return storageRefusal(fault.Kind).answer()
		}
		return decide(rw, r, body)
	}
}

// tested is outside whether or not the disk takes writes, as a Test's result needs none. It runs under the
// key's lock, so a resend waits for the first rather than deciding again, and only when the key has no
// receipt, which the controller replays instead. A write whose read a commit outran stored nothing, so it
// is decided again, of a fresh read.
func (w *web) tested(name string, limit int64, decide decider) http.Handler {
	return http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		key, body, ok := w.checked(rw, r, limit)
		if !ok {
			return
		}
		unlock, err := w.keys.lock(r.Context(), key)
		if err != nil {
			writeAnswer(rw, unavailable())
			return
		}
		defer unlock()
		for try := 1; ; try++ {
			result, ok := w.decideOutside(rw, r, name, key, body, decide)
			switch {
			case !ok:
				return
			case errors.Is(result.err, errReadOutrun) && try < outsideTries:
				continue
			}
			w.respond(rw, r, result)
			return
		}
	})
}

// decideOutside decides one write under its key's lock and hands it to the controller, releasing what
// the decision held once the controller has answered.
func (w *web) decideOutside(rw http.ResponseWriter, r *http.Request, name string, key domain.RequestID, body []byte, decide decider) (commandResult, bool) {
	write := pageWrite{Key: key, Fingerprint: fingerprint(r, body), Decision: replays{}}
	_, _, found, err := w.app.Queries.state.receipt(r.Context(), key)
	switch {
	case err != nil:
		log.Printf("%s: %v", name, err)
		writeAnswer(rw, unavailable())
		return commandResult{}, false
	case !found:
		if write.Decision = decide(rw, r, body); write.Decision == nil {
			return commandResult{}, false
		}
	}
	if h, ok := write.Decision.(held); ok {
		// What the decision holds goes once the controller has answered, or never took the write, whether
		// or not the client is still there: a client that leaves mid-write never parts the two.
		if h.release != nil {
			defer h.release()
		}
		write.Decision = h.pageDecision
		return w.send(rw, r.WithContext(context.WithoutCancel(r.Context())), write)
	}
	return w.send(rw, r, write)
}

// probe's answer is the Test's result, which the controller only stores.
func (w *web) probe() http.Handler {
	return w.tested("probe", maxBody, func(rw http.ResponseWriter, r *http.Request, _ []byte) pageDecision {
		result, err := w.app.Probe(r.Context(), domain.LineageID(r.PathValue("id")))
		var refusal *CommandError
		switch {
		case errors.As(err, &refusal):
			return refusal.answer()
		case err != nil:
			writeAnswer(rw, webRefusal(http.StatusServiceUnavailable, "retryable", RefusedUnfinished, "The probe didn't finish. Try again."))
			return nil
		}
		encoded, err := json.Marshal(result)
		if err != nil {
			writeAnswer(rw, unavailable())
			return nil
		}
		return &Answer{Status: http.StatusOK, Body: encoded}
	})
}

// The picker reads UniFi directly. Saving or enforcing an allow list needs no lookup.
func (w *web) unifiClients(r *http.Request) (any, *Answer) {
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	clients, err := w.app.control.key.clients(ctx)
	return unifiClientsView(clients), uniFiFailure(err)
}

func uniFiFailure(err error) *Answer {
	switch {
	case errors.Is(err, errNoUniFiKey):
		return webRefusal(http.StatusConflict, "conflict", RefusedNoKey, "Add a UniFi Network API key in Settings.")
	case refused(err):
		return webRefusal(http.StatusUnprocessableEntity, "validation", RefusedKeyRefused, "UniFi refused that key.")
	case err != nil:
		return webRefusal(http.StatusServiceUnavailable, "unavailable", RefusedNotAnswering, "UniFi didn't answer. Try again.")
	}
	return nil
}

func (w *web) refreshUniFi(r *http.Request, _ []byte) (any, *Answer) {
	c := w.app.control
	return struct{}{}, uniFiFailure(c.refreshClients(r.Context(), c.key.current()))
}

// A pass can change a binding without moving the slot version. Keep the
// identity checked before the wait and compare it again inside the commit.
type checkedDelete struct {
	DeleteSlot
	kind  domain.IngressKind
	bound domain.NetworkID
	key   unifi.Syncer
}

func (cmd checkedDelete) perform(c *controller, s *stage) error {
	row, ok := c.state.slots[cmd.ID]
	a := row.Slot.Allocation
	if ok && !row.Deleting && (cmd.kind != a.Ingress.Kind || cmd.bound != a.NetworkID || a.IsVPNClient() && cmd.key != c.key.syncer) {
		return stale(uint64(row.Slot.Version))
	}
	return cmd.DeleteSlot.perform(c, s)
}

func (w *web) deleteSlot() http.Handler {
	return w.outside("delete slot", maxBody, func(_ http.ResponseWriter, r *http.Request, _ []byte) pageDecision {
		expected, refusal := ifMatch(r)
		if refusal != nil {
			return refusal
		}
		id := domain.SlotID(r.PathValue("id"))
		row, exists := w.app.published.Load().slots[id]
		if expected == 0 {
			expected = row.Slot.Version
		}
		a := row.Slot.Allocation
		cmd := checkedDelete{DeleteSlot: DeleteSlot{ID: id, Expected: expected}, kind: a.Ingress.Kind, bound: a.NetworkID}
		if exists && !row.Deleting && a.IsVPNClient() && expected == row.Slot.Version {
			c := w.app.control
			cmd.key = c.key.current()
			if cmd.key != nil {
				if failure := uniFiFailure(c.refreshClients(r.Context(), cmd.key)); failure != nil {
					return failure
				}
				if fresh, ok := w.app.published.Load().slots[id]; ok && !fresh.Deleting && fresh.Slot.Version == expected && fresh.Slot.Allocation.Ingress.Kind == cmd.kind {
					cmd.bound = fresh.Slot.Allocation.NetworkID
				}
			}
		}
		return runs{cmd}
	})
}

// maxKeyBody holds { "key": ... } around the longest key install takes.
const maxKeyBody = MaxAPIKey + 64

// unifiKey tries the owner's key on UniFi with one read, and the controller stores it only if UniFi
// accepted it, so a mistyped paste never replaces a key that works. A refusal is remembered under the
// request's key, as any page write's is. A try the client gave up on decides nothing. Nothing here
// logs the key or answers with it.
func (w *web) unifiKey() http.Handler {
	return w.outside("unifi key", maxKeyBody, func(_ http.ResponseWriter, r *http.Request, body []byte) pageDecision {
		decision := decided(w.tryKey(r.Context(), body))
		if r.Context().Err() != nil {
			return nil
		}
		return decision
	})
}

func (w *web) tryKey(ctx context.Context, body []byte) (Command, *Answer) {
	var in struct {
		Key string `json:"key"`
	}
	if refused := decode(body, &in); refused != nil {
		return nil, refused
	}
	text := strings.TrimSpace(in.Key)
	if text == "" || strings.ContainsAny(text, " \t\r\n") {
		return nil, webRefusal(http.StatusBadRequest, "validation", RefusedMalformed, "The key must be one line.")
	}
	b := w.app.bootstrap
	client, err := unifi.New(unifi.Config{BaseURL: b.NetworkEndpoint, Site: b.NetworkSite, APIKey: domain.NewSecret(text)})
	if err != nil {
		log.Printf("unifi key: %v", err)
		return nil, unavailable()
	}
	var failure *unifi.Error
	switch err := client.Check(ctx); {
	case errors.As(err, &failure) && failure.Kind == unifi.Unauthorized:
		return nil, webRefusal(http.StatusUnprocessableEntity, "validation", RefusedKeyRefused, "UniFi refused that key.")
	case err != nil:
		log.Printf("unifi key: trying it: %v", err)
		return nil, webRefusal(http.StatusUnprocessableEntity, "validation", RefusedNotAnswering, "UniFi didn't answer. Try again.")
	}
	return PutUniFiKey{Key: domain.NewSecret(text), Syncer: client}, nil
}

// noRevision can't be stored. A precondition naming something unreadable, or revision 0
// of an item, refuses as any revision that isn't stored does.
const noRevision = domain.IntentRevision(^uint64(0))

func precondition(r *http.Request) (domain.IntentRevision, *Answer) {
	create := r.Header.Get("If-None-Match")
	match := r.Header.Get("If-Match")
	switch {
	case create == "*" && match == "":
		return 0, nil
	case create != "" || match == "":
		return 0, webRefusal(http.StatusPreconditionRequired, "validation", RefusedNoRevision, "Send If-Match, or If-None-Match: * to create.")
	}
	unquoted, opened := strings.CutPrefix(match, `"`)
	unquoted, closed := strings.CutSuffix(unquoted, `"`)
	revision, err := strconv.ParseUint(unquoted, 10, 64)
	if err != nil || !opened || !closed {
		return noRevision, nil
	}
	return domain.IntentRevision(revision), nil
}

// decode takes one JSON value with no field into doesn't have and nothing after it.
func decode(body []byte, into any) *Answer {
	d := json.NewDecoder(bytes.NewReader(body))
	d.DisallowUnknownFields()
	var after json.RawMessage
	if d.Decode(into) != nil || d.Decode(&after) != io.EOF {
		return malformed()
	}
	return nil
}

func malformed() *Answer {
	return webRefusal(http.StatusBadRequest, "validation", RefusedMalformed, "That request isn't in the expected form.")
}

// slotEditFields is each edit arm's keys, spelled exactly.
var slotEditFields = map[string][]string{"setIngress": {"ingress", "kind"}, "rename": {"kind", "name"}, "setExit": {"duration", "exit", "kind"}, "keep": {"kind"}, "revertNow": {"kind"}}

// decodeSlotEdit takes one arm of a slot's edit with exactly its keys, as the wire spells them, and no
// null: encoding/json would match "Kind" to kind and read a null as a field left out.
func decodeSlotEdit(body []byte) (SlotEditDTO, *Answer) {
	var fields map[string]json.RawMessage
	if refused := decode(body, &fields); refused != nil {
		return SlotEditDTO{}, refused
	}
	var dto SlotEditDTO
	if raw, ok := fields["kind"]; !ok || json.Unmarshal(raw, &dto.Kind) != nil {
		return SlotEditDTO{}, malformed()
	}
	if want, known := slotEditFields[dto.Kind]; !known || !slices.Equal(slices.Sorted(maps.Keys(fields)), want) {
		return SlotEditDTO{}, webRefusal(http.StatusBadRequest, "validation", RefusedMalformed, slotEditArms)
	}
	for key, raw := range fields {
		var into any
		switch key {
		case "kind":
			into = new(string)
		case "name":
			dto.Name = new(string)
			into = dto.Name
		case "exit":
			dto.Exit = &ExitDTO{}
			into = dto.Exit
		case "ingress":
			dto.Ingress = &ingressInput{}
			into = dto.Ingress
		case "duration":
			dto.Duration = &HoldDTO{}
			into = dto.Duration
		}
		if string(bytes.TrimSpace(raw)) == "null" {
			return SlotEditDTO{}, malformed()
		}
		if refused := decode(raw, into); refused != nil {
			return SlotEditDTO{}, refused
		}
	}
	return dto, nil
}

func invalid(reason Reason, message string) *Answer {
	return webRefusal(http.StatusUnprocessableEntity, "validation", reason, message)
}

// settingsRevision reads a settings write's If-Match. Settings always exist, so If-None-Match: * is
// refused as stale.
func settingsRevision(r *http.Request) (uint64, *Answer) {
	expected, refused := precondition(r)
	if refused != nil {
		return 0, refused
	}
	if r.Header.Get("If-None-Match") == "*" {
		expected = noRevision
	}
	return uint64(expected), nil
}

func parsePutSettings(r *http.Request, body []byte) (Command, *Answer) {
	expected, refused := settingsRevision(r)
	if refused != nil {
		return nil, refused
	}
	var dto struct {
		AnalyticsRetentionDays int `json:"analyticsRetentionDays"`
	}
	if refused := decode(body, &dto); refused != nil {
		return nil, refused
	}
	return PutSettings{Expected: expected, RetentionDays: dto.AnalyticsRetentionDays}, nil
}

// parsePutUpdatePreferences reads UpdatePreferences: both booleans, neither null nor left out.
func parsePutUpdatePreferences(r *http.Request, body []byte) (Command, *Answer) {
	expected, refused := settingsRevision(r)
	if refused != nil {
		return nil, refused
	}
	var dto UpdatePreferencesDTO
	if refused := decode(body, &dto); refused != nil {
		return nil, refused
	}
	if dto.CheckForUpdates == nil || dto.ReleaseCandidates == nil {
		return nil, webRefusal(http.StatusBadRequest, "validation", RefusedMalformed, "checkForUpdates and releaseCandidates are each true or false.")
	}
	return PutUpdatePreferences{Expected: expected, CheckForUpdates: *dto.CheckForUpdates, ReleaseCandidates: *dto.ReleaseCandidates}, nil
}

// replaceable keeps revision 0 from reading as a create, which is what Expected 0 means
// to the controller. No slot, source, group or rule list is ever stored at revision 0.
func replaceable(r *http.Request, expected domain.IntentRevision) domain.IntentRevision {
	if expected == 0 && r.Header.Get("If-None-Match") != "*" {
		return noRevision
	}
	return expected
}

// parsePutSlot reads a create's SlotInput, or else an edit's SlotEdit.
func parsePutSlot(r *http.Request, body []byte) (Command, *Answer) {
	expected, refused := precondition(r)
	if refused != nil {
		return nil, refused
	}
	id := domain.SlotID(r.PathValue("id"))
	if r.Header.Get("If-None-Match") == "*" {
		var dto SlotInputDTO
		if refused := decode(body, &dto); refused != nil {
			return nil, refused
		}
		intent, err := dto.admit()
		if err != nil {
			return nil, admission(err)
		}
		ingress, refused := dto.Ingress.change(false)
		if refused != nil {
			return nil, refused
		}
		return PutSlot{ID: id, Intent: intent, Ingress: ingress}, nil
	}
	dto, refused := decodeSlotEdit(body)
	if refused != nil {
		return nil, refused
	}
	if dto.Kind == "setIngress" {
		ingress, refused := dto.Ingress.change(true)
		if refused != nil {
			return nil, refused
		}
		return EditSlot{Expected: replaceable(r, expected), ID: id, Edit: SlotEdit{kind: editIngress, ingress: ingress}}, nil
	}
	edit, refused := dto.admit()
	if refused != nil {
		return nil, refused
	}
	return EditSlot{Expected: replaceable(r, expected), ID: id, Edit: edit}, nil
}

// parsePutGroup compiles the filter here, so a bad pattern is a 422 before the controller sees it. A
// create and a replace alike carry the group's ticks, [] for none, which the controller admits.
func parsePutGroup(r *http.Request, body []byte) (Command, *Answer) {
	expected, refused := precondition(r)
	if refused != nil {
		return nil, refused
	}
	var dto GroupInputDTO
	if refused := decode(body, &dto); refused != nil {
		return nil, refused
	}
	if dto.Ticked == nil { // Absent and null both decode to nil; [] doesn't.
		return nil, webRefusal(http.StatusBadRequest, "validation", RefusedMalformed, tickedList)
	}
	members, err := dto.Members.admit()
	if err != nil {
		return nil, admission(err)
	}
	return PutGroup{Expected: replaceable(r, expected), ID: domain.GroupID(r.PathValue("id")), Name: dto.Name, Members: members, Ticked: dto.Ticked}, nil
}

// parseRefreshSource reads a refresh's optional body, a User-Agent to store and fetch with.
func parseRefreshSource(r *http.Request, body []byte) (Command, *Answer) {
	cmd := RefreshSource{ID: domain.SourceID(r.PathValue("id"))}
	if len(body) == 0 {
		return cmd, nil
	}
	var dto struct {
		UserAgent *string `json:"userAgent"`
	}
	if refused := decode(body, &dto); refused != nil {
		return nil, refused
	}
	if dto.UserAgent != nil {
		if refused := checkUserAgent(*dto.UserAgent); refused != nil {
			return nil, refused
		}
		cmd.UserAgent = cmp.Or(*dto.UserAgent, catalogue.DefaultUserAgent)
	}
	return cmd, nil
}

const maxAnnouncementSeen = 4096

func parseMarkAnnouncement(r *http.Request, body []byte) (Command, *Answer) {
	var dto struct {
		Seen *string `json:"seen"`
	}
	if refused := decode(body, &dto); refused != nil {
		return nil, refused
	}
	if dto.Seen == nil {
		return nil, webRefusal(http.StatusBadRequest, "validation", RefusedMalformed, "seen is required.")
	}
	seen := strings.TrimSpace(*dto.Seen)
	if utf8.RuneCountInString(seen) > maxAnnouncementSeen {
		return nil, invalid(RefusedMalformed, "Announcement text is too long.")
	}
	return MarkAnnouncement{ID: domain.SourceID(r.PathValue("id")), Seen: seen}, nil
}

// sentence words a domain admission error for the page. These errors quote what the page
// sent and nothing stored.
func sentence(err error) string {
	text := err.Error()
	return strings.ToUpper(text[:1]) + text[1:] + "."
}

// sourceInputDTO is schema.ts's SourceInput, with the confirmation of a replacementImpact refusal when
// it is that write sent again to make it anyway.
type sourceInputDTO struct {
	Name               string         `json:"name"`
	Origin             originInputDTO `json:"origin"`
	ConfirmReplacement string         `json:"confirmReplacement"`
}

// originInputDTO is either arm of schema.ts's origin, by Kind. A null URL or text leaves the stored one.
type originInputDTO struct {
	Kind                string  `json:"kind"`
	URL                 *string `json:"url"`
	UserAgent           string  `json:"userAgent"`
	RefreshEverySeconds float64 `json:"refreshEverySeconds"`
	Paused              bool    `json:"paused"`
	Text                *string `json:"text"`
}

const maxUserAgent = 200

func checkUserAgent(agent string) *Answer {
	if len(agent) > maxUserAgent || strings.ContainsFunc(agent, func(c rune) bool { return c < 0x20 || c == 0x7f }) {
		return invalid(RefusedBadUserAgent, "A User-Agent is one line of at most 200 characters.")
	}
	return nil
}

// parsePutSource reads a source write, and the confirmation it carries.
func (w *web) parsePutSource(r *http.Request, body []byte) (PutSource, string, *Answer) {
	expected, refused := precondition(r)
	if refused != nil {
		return PutSource{}, "", refused
	}
	var dto sourceInputDTO
	if refused := decode(body, &dto); refused != nil {
		return PutSource{}, "", refused
	}
	input := SourceInput{Name: dto.Name}
	switch dto.Origin.Kind {
	case "remote":
		remote, refused := dto.Origin.remote()
		if refused != nil {
			return PutSource{}, "", refused
		}
		input.Remote = remote
	case "manual":
		input.Manual = &ManualInput{}
		if text := dto.Origin.Text; text != nil {
			doc, refused := w.parseText(*text)
			if refused != nil {
				return PutSource{}, "", refused
			}
			input.Manual.Text, input.Manual.Document = domain.NewSecret(*text), &doc
		}
	default:
		return PutSource{}, "", invalid(RefusedMalformed, "A source is either a URL or pasted text.")
	}
	return PutSource{Expected: replaceable(r, expected), ID: domain.SourceID(r.PathValue("id")), Input: input}, dto.ConfirmReplacement, nil
}

func (dto originInputDTO) remote() (*RemoteInput, *Answer) {
	input := &RemoteInput{UserAgent: dto.UserAgent, Paused: dto.Paused,
		RefreshEvery: time.Duration(dto.RefreshEverySeconds * float64(time.Second))}
	if dto.RefreshEverySeconds < 0 {
		return nil, invalid(RefusedBadRefresh, "Refresh interval can't be negative.")
	}
	if refused := checkUserAgent(dto.UserAgent); refused != nil {
		return nil, refused
	}
	if dto.URL != nil {
		if _, err := fetch.ParseURL(*dto.URL); err != nil {
			return nil, invalid(RefusedNotHTTPS, "The source URL must be an https address with no user info.")
		}
		input.URL = domain.NewSecret(strings.TrimSpace(*dto.URL))
	}
	return input, nil
}

// serversText reads the text a write of a pasted source's servers sends, and the servers it lists.
func (w *web) serversText(r *http.Request, body []byte) (domain.IntentRevision, domain.Secret, catalogue.Document, *Answer) {
	expected, refused := matched(r)
	if refused != nil {
		return 0, domain.Secret{}, catalogue.Document{}, refused
	}
	var dto struct {
		Text string `json:"text"`
	}
	if refused := decode(body, &dto); refused != nil {
		return 0, domain.Secret{}, catalogue.Document{}, refused
	}
	doc, refused := w.parseText(dto.Text)
	return expected, domain.NewSecret(dto.Text), doc, refused
}

func (w *web) parseAddServers(r *http.Request, body []byte) (Command, *Answer) {
	expected, text, doc, refused := w.serversText(r, body)
	if refused != nil {
		return nil, refused
	}
	return AddManualServers{Expected: expected, ID: domain.SourceID(r.PathValue("id")), Text: text, Document: doc}, nil
}

func (w *web) parsePutServer(r *http.Request, body []byte) (Command, *Answer) {
	expected, text, doc, refused := w.serversText(r, body)
	if refused != nil {
		return nil, refused
	}
	return PutManualServer{Expected: expected, ID: domain.SourceID(r.PathValue("id")), Server: domain.LineageID(r.PathValue("server")),
		Text: text, Document: doc}, nil
}

func parseDeleteSource(r *http.Request, _ []byte) (Command, *Answer) {
	expected, refused := ifMatch(r)
	if refused != nil {
		return nil, refused
	}
	return DeleteSource{Expected: expected, ID: domain.SourceID(r.PathValue("id"))}, nil
}

func parseDeleteGroup(r *http.Request, _ []byte) (Command, *Answer) {
	expected, refused := ifMatch(r)
	if refused != nil {
		return nil, refused
	}
	return DeleteGroup{Expected: expected, ID: domain.GroupID(r.PathValue("id"))}, nil
}

func parseDeleteServer(r *http.Request, _ []byte) (Command, *Answer) {
	expected, refused := matched(r)
	if refused != nil {
		return nil, refused
	}
	return DeleteManualServer{Expected: expected, ID: domain.SourceID(r.PathValue("id")), Server: domain.LineageID(r.PathValue("server"))}, nil
}

// matched is the revision a write of something that exists already sends in If-Match. If-None-Match: *
// creates nothing here, so it can match nothing.
func matched(r *http.Request) (domain.IntentRevision, *Answer) {
	expected, refused := precondition(r)
	if refused == nil && expected == 0 {
		expected = noRevision
	}
	return expected, refused
}

// parseText runs on the handler's goroutine, so a large paste can't stall the controller.
// Text with no usable servers is refused with its diagnostics, even a list that is empty
// on purpose, because pasting it would mark every stored server missing.
func (w *web) parseText(text string) (catalogue.Document, *Answer) {
	doc, err := w.app.fetcher.ParseText(text)
	if err == nil && len(doc.Entries()) > 0 {
		return doc, nil
	}
	body := errorBody{Kind: "validation", Reason: RefusedNoServers, Message: "That text has no servers this gateway can use.", Diagnostics: diagnosticDTOs(doc.Diagnostics())}
	if err != nil && !errors.Is(err, catalogue.ErrNoUsableEntries) {
		body.Reason, body.Message = RefusedUnreadable, "That text isn't a list of servers this gateway can read."
	}
	return catalogue.Document{}, answerOf(http.StatusUnprocessableEntity, body)
}

var pageTypes = map[string]string{
	".js":          "text/javascript",
	".css":         "text/css",
	".svg":         "image/svg+xml",
	".png":         "image/png",
	".webmanifest": "application/manifest+json",
	".woff2":       "font/woff2",
	".html":        "text/html; charset=utf-8",
}

// pagePolicy is index.html's. The page shares its origin with UniFi's console, so no script runs but the
// build's own files, and no other site frames it. Components set style attributes, and a DNS check looks
// up a name under check.sidegate.internal.
const pagePolicy = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
	"connect-src 'self' https://*.check.sidegate.internal; frame-ancestors 'self'; base-uri 'none'; object-src 'none'"

// page serves a built file, or index.html for a deep link. Vite hashes everything under
// assets/, so those files can be kept for good and only index.html must stay fresh.
func (w *web) page(rw http.ResponseWriter, r *http.Request) {
	h := rw.Header()
	if !w.built("index.html") {
		http.Error(rw, "this build has no page", http.StatusServiceUnavailable)
		return
	}
	name := strings.TrimPrefix(urlpath.Clean(r.URL.Path), strings.TrimSuffix(w.base, "/"))
	name = strings.TrimPrefix(name, "/")
	if !w.built(name) {
		if strings.HasPrefix(name+"/", "assets/") {
			// A page left open over an upgrade asks for its own release's files.
			h.Set("Cache-Control", "no-store")
			http.Error(rw, "no such file", http.StatusNotFound)
			return
		}
		name = "index.html"
	}
	file := name
	if w.built(name + ".gz") {
		h.Set("Vary", "Accept-Encoding")
		if takesGzip(r) {
			h.Set("Content-Encoding", "gzip")
			file += ".gz"
		}
	}
	data, err := fs.ReadFile(w.assets, file)
	if err != nil {
		http.Error(rw, "the page can't be read", http.StatusInternalServerError)
		return
	}
	h.Set("X-Content-Type-Options", "nosniff")
	if urlpath.Ext(name) == ".html" {
		h.Set("Content-Security-Policy", pagePolicy)
	}
	if contentType, known := pageTypes[urlpath.Ext(name)]; known {
		h.Set("Content-Type", contentType)
	} else if contentType := mime.TypeByExtension(urlpath.Ext(name)); contentType != "" {
		h.Set("Content-Type", contentType)
	}
	if strings.HasPrefix(name, "assets/") {
		h.Set("Cache-Control", "public, max-age=31536000, immutable")
	} else {
		h.Set("Cache-Control", "no-cache")
	}
	rw.Write(data)
}

// built reports whether the page has the file name.
func (w *web) built(name string) bool {
	if w.assets == nil {
		return false
	}
	info, err := fs.Stat(w.assets, name)
	return err == nil && info.Mode().IsRegular()
}

// takesGzip reports whether r accepts gzip: by name, at any weight but 0.
func takesGzip(r *http.Request) bool {
	for coding := range strings.SplitSeq(strings.ToLower(strings.Join(r.Header.Values("Accept-Encoding"), ",")), ",") {
		name, weight, weighted := strings.Cut(coding, ";")
		if strings.TrimSpace(name) != "gzip" {
			continue
		}
		q, err := strconv.ParseFloat(strings.TrimPrefix(strings.TrimSpace(weight), "q="), 64)
		return !weighted || err == nil && q > 0
	}
	return false
}

// chownGroup hands the socket to the named group.
func chownGroup(socket, name string) error {
	group, err := user.LookupGroup(name)
	if err != nil {
		return err
	}
	gid, err := strconv.Atoi(group.Gid)
	if err != nil {
		return err
	}
	return os.Chown(socket, 0, gid)
}

// serveHTTP binds the Unix socket and serves until ctx ends. The directory is ours and
// open to enter; the socket's own mode decides who may connect. With no proof it stays
// root's alone, and a missing proof or group costs the page without stopping the data path.
func (a *App) serveHTTP(ctx context.Context, handler http.Handler) error {
	socket := a.bootstrap.ListenSocket
	if err := os.MkdirAll(filepath.Dir(socket), 0o755); err != nil {
		return err
	}
	if err := os.Remove(socket); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	listener, err := net.Listen("unix", socket)
	if err != nil {
		return err
	}
	defer listener.Close()
	mode := os.FileMode(0o600)
	switch name := a.bootstrap.ListenGroup; {
	case name != "" && len(a.proof) == 0:
		log.Printf("no nginx proof at %s: the socket stays root's and the page stays closed", ProofPath(a.bootstrap.DataDir))
	case name != "":
		if err := chownGroup(socket, name); err != nil {
			log.Printf("listen group %q: %v: the socket stays root's and the page stays closed", name, err)
			break
		}
		mode = 0o660
	}
	if err := os.Chmod(socket, mode); err != nil {
		return err
	}
	ctx, end := context.WithCancel(ctx)
	var confirming sync.WaitGroup
	defer confirming.Wait()
	defer end()
	// The socket listens, so a release a recovery put back answers.
	if u := a.updates; u.installer != nil {
		confirming.Go(func() { u.installer.ConfirmPutBack(ctx, a.bootstrap.DataDir, u.lockPath, a.release) })
	}
	server := &http.Server{Handler: handler, ReadHeaderTimeout: 5 * time.Second, IdleTimeout: time.Minute,
		BaseContext: func(net.Listener) context.Context { return ctx }}
	stop := context.AfterFunc(ctx, func() { server.Close() })
	defer stop()
	if err := server.Serve(listener); !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}
