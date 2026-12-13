package daemon

import (
	"cmp"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"sidegate/internal/catalogue"
	"sidegate/internal/domain"
	"sidegate/internal/fetch"
)

// CheckedFetch is a source's new URL as the handler read it before the write: the fetch, made at Basis
// with the write's User-Agent and HWID, the device ID it named. A write applies Refresh's document and
// fetch state with the URL, or refuses and leaves the source as it was. Token names the review a
// replacementImpact refusal of this write offers, and Reviewed is what the owner confirmed of an earlier
// one: a use it names may lose its servers.
type CheckedFetch struct {
	Refresh  catalogue.Refresh
	HWID     domain.Secret
	Token    string
	Reviewed []UsageRef
}

// checkSource reads a source's new URL as a refresh would, through the same fetcher and its exits.
func (a *App) checkSource(ctx context.Context, req catalogue.Request) catalogue.Refresh {
	if a.checkFetch != nil {
		return a.checkFetch(ctx, req)
	}
	return a.fetcher.Fetch(ctx, req)
}

// replaceDocument stages source's new URL with its checked document, as a refresh of it would apply,
// and its fetch state, so nothing is fetched again. It refuses a document an ended subscription sent,
// as a refresh declines one, and one that would leave a live use with no server unless the owner
// reviewed that use.
func (c *controller) replaceDocument(s *stage, source *domain.Source, check *CheckedFetch) error {
	doc, next := check.Refresh.Document, check.Refresh.Next
	rec := c.reconcile(*source, doc, s.now)
	if c.endedSubscription(source.ID, next.Provider(), rec, s.now, true) {
		return &CommandError{Kind: KindValidation, Reason: RefusedFetchFailed, Message: "The provider says this subscription has ended.", Detail: "Subscription has ended"}
	}
	event := refreshEvent{Source: source.ID, At: s.now, Outcome: fetch.Updated}
	c.applyDocument(s, source, doc, rec, s.now, &event)
	if lost := c.replacementImpact(s.next); !reviewed(lost, check.Reviewed) {
		names := make([]string, 0, len(lost))
		for _, ref := range lost {
			names = append(names, c.refName(ref))
		}
		return &CommandError{Kind: KindConflict, Reason: RefusedReplacementImpact, UsedBy: usageRefs(lost), Confirmation: check.Token,
			Message: fmt.Sprintf("The new URL lists no server for %s. Confirm to change it anyway.", strings.Join(names, ", "))}
	}
	s.tx.Fetches = map[domain.SourceID]catalogue.FetchState{source.ID: next}
	s.tx.RefreshEvents = []refreshEvent{event}
	return nil
}

// replacementImpact is each live use that has a server now and would have none in next: a slot's Exit
// or a rule or default of its route, and the Exit a timed switch returns to, whether a pinned server,
// a group, a source or All servers.
func (c *controller) replacementImpact(next world) []Reference {
	loses := func(exit domain.Exit) bool {
		return len(c.world.Pool(exit).members) > 0 && len(next.Pool(exit).members) == 0
	}
	var out []Reference
	add := func(ref Reference) {
		if !slices.Contains(out, ref) {
			out = append(out, ref)
		}
	}
	for _, u := range c.world.uses {
		switch {
		case !loses(u.Exit):
		case u.Route != "":
			add(Reference{Route: u.Route, Rule: u.Rule}) // A route's rule, as a delete's refusal names it.
		default:
			add(Reference{Slot: u.Slot})
		}
	}
	for _, u := range c.world.reverts {
		exits := []domain.Exit{u.Exit}
		if id, ok := u.Exit.Route(); ok {
			route := c.world.routes[id]
			exits = []domain.Exit{route.Default}
			for _, rule := range route.Rules {
				exits = append(exits, rule.Exit)
			}
		}
		if slices.ContainsFunc(exits, loses) {
			add(Reference{Slot: u.Slot, Revert: true})
		}
	}
	return out
}

// reviewed says the owner confirmed every use the replacement would leave with no server.
func reviewed(lost []Reference, confirmed []UsageRef) bool {
	seen := map[string]bool{}
	for _, ref := range confirmed {
		seen[usageKey(ref)] = true
	}
	for _, ref := range usageRefs(lost) {
		if !seen[usageKey(ref)] {
			return false
		}
	}
	return true
}

func usageKey(u UsageRef) string {
	rule := ""
	if u.Rule != nil {
		rule = string(*u.Rule)
	}
	return strings.Join([]string{u.Kind, string(u.Slot), string(u.Route), rule}, "\x00")
}

// putSource decides a source write outside the controller, since a new URL for an existing source is
// read first: one that fails, lists no usable server, or is an ended subscription changes nothing. The
// read rides on the command, so the write applies the very document it checked. A write refused for
// the uses it would leave with no server keeps that document for a while under the refusal's
// confirmation, so its resend confirming them applies it without a second read.
func (w *web) putSource() http.Handler {
	return http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		key, body, ok := w.checked(rw, r, maxSourceBody)
		if !ok {
			return
		}
		unlock, err := w.keys.lock(r.Context(), key)
		if err != nil {
			writeAnswer(rw, unavailable())
			return
		}
		defer unlock()
		var review *sourceReview
		result, ok := w.decideOutside(rw, r, "put source", key, body, func(rw http.ResponseWriter, r *http.Request, body []byte) pageDecision {
			decision, checked := w.decideSource(rw, r, body)
			review = checked
			return decision
		})
		if !ok {
			w.reviews.restore(review)
			return
		}
		w.reviews.settle(review, result)
		w.respond(rw, r, result)
	})
}

// decideSource is a source write's decision, with the review of a new URL it read, or nil. It returns
// a nil decision once it has answered rw itself.
func (w *web) decideSource(rw http.ResponseWriter, r *http.Request, body []byte) (pageDecision, *sourceReview) {
	cmd, confirm, refused := w.parsePutSource(r, body)
	if refused != nil {
		return refused, nil
	}
	in := cmd.Input.Remote
	expired := func() *Answer {
		return webRefusal(http.StatusConflict, string(KindConflict), RefusedReviewExpired, "That review no longer applies. Save again to check the URL.")
	}
	if in == nil || in.URL.IsZero() {
		if confirm != "" {
			return expired(), nil
		}
		return runs{cmd}, nil
	}
	current, exists := w.app.published.Load().sources[cmd.ID]
	was, remote := current.Origin.Remote()
	if exists && domain.IntentRevision(current.Revision) != cmd.Expected {
		return runs{cmd}, nil // The controller reports the newer revision.
	}
	if !exists || !remote || secretRefFor(cmd.ID, "url", in.URL) == was.Location {
		if confirm != "" {
			return expired(), nil
		}
		return runs{cmd}, nil // A create, a change of kind or a write that keeps the URL.
	}
	change := sha256.Sum256([]byte(cmd.digest()))
	review := w.reviews.take(confirm, change)
	if review == nil {
		// A confirmation can only apply the reviewed document. A fresh Save can fetch another.
		if confirm != "" {
			return expired(), nil
		}
		checked, refused := w.checkSourceURL(rw, r, current, was, in)
		if checked == nil {
			return refused, nil
		}
		review = checked
		review.change = change
	}
	review.previous = confirm
	review.token = newReviewToken()
	in.Checked = &CheckedFetch{Refresh: review.refresh, HWID: review.hwid, Token: review.token, Reviewed: review.reviewed}
	// Once queued, wait for the controller even if the client disconnects. A retry must see the
	// receipt and its cached document together, or the original confirmation if no commit landed.
	return held{pageDecision: runs{cmd}}, review
}

// checkSourceURL reads in's URL for current, as its next refresh would: with in's User-Agent, the
// source's own device ID, and no validator or floor of the old host. It returns the read, or else the
// refusal of a read that failed or lists no usable server, or nil once it has answered rw or the client
// left. Nothing of the read is stored, so a failure leaves the source as it was.
func (w *web) checkSourceURL(rw http.ResponseWriter, r *http.Request, current domain.Source, was domain.Remote, in *RemoteInput) (*sourceReview, pageDecision) {
	hwid := newDeviceID()
	if was.HWID != "" {
		stored, err := w.app.Queries.state.secret(r.Context(), was.HWID)
		if err != nil {
			if r.Context().Err() == nil {
				log.Printf("put source: %v", err)
				writeAnswer(rw, unavailable())
			}
			return nil, nil
		}
		hwid = domain.NewSecret(stored)
	}
	agent := cmp.Or(in.UserAgent, catalogue.DefaultUserAgent)
	basis := catalogue.Basis{Source: current.ID, Revision: current.Revision}
	refresh := w.app.checkSource(r.Context(), catalogue.NewRequest(basis, agent, in.URL, hwid, catalogue.FetchState{}))
	switch {
	case r.Context().Err() != nil:
		return nil, nil
	case refresh.Outcome != fetch.Updated:
		return nil, checkRefused(refresh.Next.Status().FailureCode)
	case len(refresh.Document.Entries()) == 0:
		return nil, checkRefused(fetch.FailNoUsableEntries)
	}
	return &sourceReview{refresh: refresh, hwid: hwid}, nil
}

// checkRefused words a new URL's failed read for the field it was typed in. It never quotes the URL, a
// header or the body.
func checkRefused(code fetch.FailureCode) *Answer {
	switch code {
	case fetch.FailNoUsableEntries:
		return invalid(RefusedNoServers, "That URL lists no server this gateway can use.")
	case fetch.FailTooLarge:
		return invalid(RefusedTooLarge, "That subscription is too large.")
	case fetch.FailTooManyEntries:
		return invalid(RefusedSubscriptionLimit, "That subscription lists too many servers.")
	case fetch.FailUnknownFormat, fetch.FailMalformed:
		return invalid(RefusedUnreadable, "That URL isn't a subscription this gateway can read.")
	}
	detail := fetchFailureDetail(code)
	return (&CommandError{Kind: KindValidation, Reason: RefusedFetchFailed, Message: detail + ".", Detail: detail}).answer()
}

const (
	maxReviews = 8
	reviewLife = 10 * time.Minute
)

// sourceReview is a new URL's read that a write was refused for the uses it would leave with no server:
// the write it was of, by digest, the confirmation that names it, and the uses the refusal named.
type sourceReview struct {
	change   [sha256.Size]byte
	token    string
	previous string // The confirmation in flight, restored only when no receipt was saved.
	refresh  catalogue.Refresh
	hwid     domain.Secret
	reviewed []UsageRef
	expires  time.Time
}

// sourceReviews holds the last few reviews, in memory only, for reviewLife each.
type sourceReviews struct {
	mu   sync.Mutex
	held map[string]*sourceReview
}

// take hands out the review token names, once, if it is of change and hasn't expired.
func (rs *sourceReviews) take(token string, change [sha256.Size]byte) *sourceReview {
	if token == "" {
		return nil
	}
	rs.mu.Lock()
	defer rs.mu.Unlock()
	review, ok := rs.held[token]
	delete(rs.held, token)
	if !ok || review.change != change || time.Now().After(review.expires) {
		return nil
	}
	return review
}

// restore makes a failed submission retryable without moving its deadline.
func (rs *sourceReviews) restore(review *sourceReview) {
	if review != nil && review.previous != "" && time.Now().Before(review.expires) {
		review.token, review.previous = review.previous, ""
		rs.keep(review)
	}
}

// settle keeps review if the controller refused its write for the uses it names, under the confirmation
// it answered with. A failure before commit leaves the previous confirmation usable.
func (rs *sourceReviews) settle(review *sourceReview, result commandResult) {
	if result.err != nil {
		rs.restore(review)
		return
	}
	answer := result.receipt.Answer
	if review == nil || result.receipt.Replayed || answer == nil || answer.Status != http.StatusConflict {
		return
	}
	var body errorBody
	if err := json.Unmarshal(answer.Body, &body); err != nil || body.Reason != RefusedReplacementImpact || body.Confirmation != review.token {
		return
	}
	review.reviewed, review.previous = body.UsedBy, ""
	if review.expires.IsZero() {
		review.expires = time.Now().Add(reviewLife)
	}
	rs.keep(review)
}

func (rs *sourceReviews) keep(review *sourceReview) {
	now := time.Now()
	rs.mu.Lock()
	defer rs.mu.Unlock()
	if rs.held == nil {
		rs.held = map[string]*sourceReview{}
	}
	for token, held := range rs.held {
		if now.After(held.expires) {
			delete(rs.held, token)
		}
	}
	for len(rs.held) >= maxReviews {
		oldest := ""
		for token, held := range rs.held {
			if oldest == "" || held.expires.Before(rs.held[oldest].expires) {
				oldest = token
			}
		}
		delete(rs.held, oldest)
	}
	rs.held[review.token] = review
}

func newReviewToken() string {
	raw := make([]byte, 18)
	if _, err := rand.Read(raw); err != nil {
		panic(err)
	}
	return base64.RawURLEncoding.EncodeToString(raw)
}
