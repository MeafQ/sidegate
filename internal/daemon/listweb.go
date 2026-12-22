package daemon

import (
	"context"
	"encoding/hex"
	"log"
	"net/http"
	"slices"
	"strings"
	"time"

	"sidegate/internal/domain"
	"sidegate/internal/fetch"
	"sidegate/internal/rulelist"
)

// MatchSourceView is schema.ts's MatchSourceView: { kind: "manual", ... } or { kind: "feed", ... } with
// the feed's fields. A feed's URL never appears: address is the part of it a page may show, and
// hasHidden says there is more. A URL on a host a VPN subscription is fetched from shows its host
// alone, since such a provider writes its token in the path. A bundle's catalog has a route of its own.
type MatchSourceView struct {
	Kind     string                     `json:"kind"`
	ID       domain.MatchSourceID       `json:"id"`
	Revision domain.MatchSourceRevision `json:"revision"`
	Name     string                     `json:"name"`
	*FeedView
	Slices []SliceView `json:"slices"`
	UsedBy []UsageRef  `json:"usedBy"`
}

type FeedView struct {
	Address             string       `json:"address"`
	HasHidden           bool         `json:"hasHidden"`
	Holds               HoldsDTO     `json:"holds"`
	RefreshEverySeconds float64      `json:"refreshEverySeconds"`
	Paused              bool         `json:"paused"`
	DueAt               time.Time    `json:"dueAt"`
	Fetch               FeedFetchDTO `json:"fetch"`
}

// HoldsDTO is { kind: "single" }, { kind: "geodat", format, tags }, or { kind: "profile", profileName,
// order, defaultExit }. tags counts the bundle's catalog.
type HoldsDTO struct {
	Kind domain.HoldsKind `json:"kind"`
	*GeoDatHoldsDTO
	*ProfileHoldsDTO
}

type GeoDatHoldsDTO struct {
	Format domain.BundleKind `json:"format"`
	Tags   int               `json:"tags"`
}

type ProfileHoldsDTO struct {
	ProfileName string                 `json:"profileName"`
	Order       []domain.ProfileAction `json:"order"`
	DefaultExit domain.ProfileAction   `json:"defaultExit"`
}

// FeedFetchDTO is how a feed's last fetch ended. missingTags names, qualified, the tags a profile's
// bundles lacked when that failed it.
type FeedFetchDTO struct {
	Outcome     domain.FetchOutcome `json:"outcome"`
	CheckedAt   *time.Time          `json:"checkedAt"`
	WorkedAt    *time.Time          `json:"workedAt"`
	UpdatedAt   *time.Time          `json:"updatedAt"`
	Failures    uint32              `json:"failures"`
	FailureCode *fetch.FailureCode  `json:"failureCode"`
	RetryAfter  *time.Time          `json:"retryAfter"`
	MissingTags []string            `json:"missingTags"`
}

// SliceView is one stored slice of a list: "" for the whole of it, a tag a rule loaded of a bundle, or a
// profile's cell. updatedAt is null for one not loaded yet, and failure says why its last read kept it.
type SliceView struct {
	Slice     string             `json:"slice"`
	Domains   int                `json:"domains"`
	IPs       int                `json:"ips"`
	Skipped   SkippedDTO         `json:"skipped"`
	UpdatedAt *time.Time         `json:"updatedAt"`
	Failure   *fetch.FailureCode `json:"failure"`
}

// SkippedDTO is schema.ts's Skipped: what a list held that no entry stands for, by why.
type SkippedDTO struct {
	IPv6    int `json:"ipv6"`
	Pattern int `json:"pattern"`
	Invalid int `json:"invalid"`
}

func timeDTO(t time.Time) *time.Time {
	if t.IsZero() {
		return nil
	}
	return &t
}

func failureDTO(code string) *fetch.FailureCode {
	if code == "" {
		return nil
	}
	f := fetch.FailureCode(code)
	return &f
}

func holdsDTO(h domain.Holds) HoldsDTO {
	out := HoldsDTO{Kind: h.Kind()}
	if kind, catalog, ok := h.GeoDat(); ok {
		out.GeoDatHoldsDTO = &GeoDatHoldsDTO{Format: kind, Tags: len(catalog)}
	}
	if p, ok := h.Profile(); ok {
		out.ProfileHoldsDTO = &ProfileHoldsDTO{ProfileName: p.Name, Order: p.Order[:], DefaultExit: p.Default}
	}
	return out
}

func sliceView(slice string, s domain.Slice) SliceView {
	return SliceView{Slice: slice, Domains: len(s.Entries.Domains), IPs: len(s.Entries.IPs), Skipped: SkippedDTO(s.Entries.Skipped),
		UpdatedAt: timeDTO(s.UpdatedAt), Failure: failureDTO(s.Failure)}
}

func listView(l listState, location domain.Secret, hosts map[string]bool, all map[domain.SliceRef]domain.Slice, w world) MatchSourceView {
	view := MatchSourceView{Kind: "manual", ID: l.ID, Revision: l.Revision, Name: l.Name, Slices: []SliceView{}, UsedBy: usageRefs(w.listUsedBy(l.ID))}
	for _, ref := range slicesOf(all, l.ID) {
		view.Slices = append(view.Slices, sliceView(ref.Slice, all[ref]))
	}
	f, ok := l.Feed()
	if !ok {
		return view
	}
	view.Kind = "feed"
	fv := &FeedView{Holds: holdsDTO(f.Holds), RefreshEverySeconds: f.RefreshEvery.Seconds(), Paused: f.Paused, DueAt: l.due()}
	fv.Address, fv.HasHidden = address(location, hosts)
	ft := l.Fetch
	outcome := ft.Outcome
	if outcome == "" {
		outcome = domain.OutcomeNever
	}
	fv.Fetch = FeedFetchDTO{Outcome: outcome, CheckedAt: timeDTO(ft.CheckedAt), WorkedAt: timeDTO(ft.WorkedAt), UpdatedAt: timeDTO(ft.UpdatedAt), Failures: ft.Failures,
		FailureCode: failureDTO(ft.Failure), RetryAfter: timeDTO(ft.RetryAfter), MissingTags: append([]string{}, ft.MissingTags...)}
	view.FeedView = fv
	return view
}

// subscriptionHosts is the host of every VPN source fetched from a URL, as fetch.HostKey has it.
func subscriptionHosts(sources map[domain.SourceID]domain.Source) map[string]bool {
	out := map[string]bool{}
	for _, s := range sources {
		if remote, ok := s.Origin.Remote(); ok && remote.Host != "" {
			out[fetch.HostKey(remote.Host)] = true
		}
	}
	return out
}

// address is what a page may show of a feed's URL, and whether it hides more.
func address(location domain.Secret, hosts map[string]bool) (string, bool) {
	u, err := fetch.ParseURL(location.Reveal())
	switch {
	case err != nil:
		return "", true
	case hosts[u.Host()]:
		return u.Authority(), true
	}
	return u.Address(), u.HasQuery()
}

// hostAddress is the host alone of a feed's URL, and whether it hides a path or a query.
func hostAddress(location domain.Secret) (string, bool) {
	u, err := fetch.ParseURL(location.Reveal())
	if err != nil {
		return "", true
	}
	return u.Authority(), u.Address() != u.Authority() || u.HasQuery()
}

// readSource reads a feed as a write or an inspection needs it, outside the controller.
func (a *App) readSource(ctx context.Context, req rulelist.SourceRequest) rulelist.SourceRead {
	if a.sourceRead != nil {
		return a.sourceRead(ctx, req)
	}
	return a.lists.Read(ctx, req)
}

func (a *App) inspectSource(ctx context.Context, location domain.Secret) (rulelist.Inspection, fetch.FailureCode) {
	if a.sourceInspect != nil {
		return a.sourceInspect(ctx, location)
	}
	return a.lists.Inspect(ctx, location)
}

// fetchListJob is a job's read.
func (a *App) fetchListJob(ctx context.Context, job listJob) listResult {
	return listResult{read: a.readSource(ctx, job.req), pressed: job.pressed}
}

// syncReadTimeout bounds the reads made before a write or for an inspection: a bundle's or a profile's
// download and decoding, and its wait for the heavy gate. The page gives such a write longer than this.
const syncReadTimeout = rulelist.FetchTimeout

// held is a decision whose handler holds a lock or a review until the controller has answered it.
// A lock has a release function. The source handler settles its review against the answer.
type held struct {
	pageDecision
	release func()
}

// MatchSourceInputDTO is schema.ts's MatchSourceInput: { kind: "manual", name, text } or { kind: "feed",
// name, url, refreshEverySeconds, paused }. On a change a null text or url keeps the stored one, and a
// feed's schedule and pause left out keep theirs.
type MatchSourceInputDTO struct {
	Kind                string   `json:"kind"`
	Name                string   `json:"name"`
	Text                *string  `json:"text,omitempty"`
	URL                 *string  `json:"url,omitempty"`
	RefreshEverySeconds *float64 `json:"refreshEverySeconds,omitempty"`
	Paused              *bool    `json:"paused,omitempty"`
}

// refreshEvery is a feed's interval as a write sends it, 0 for the default.
func refreshEvery(seconds float64) (time.Duration, *Answer) {
	every := time.Duration(seconds * float64(time.Second))
	if every == 0 {
		every = fetch.DefaultRefresh
	}
	if every < fetch.MinRefresh || every > fetch.MaxRefresh {
		return 0, invalid(RefusedBadRefresh, "A feed refreshes every 15 minutes to 7 days.")
	}
	return every, nil
}

// sourceURL is a feed's URL as a write or an inspection sends it, in its canonical form.
func sourceURL(raw string) (fetch.CanonicalURL, *Answer) {
	switch {
	case strings.TrimSpace(raw) == "":
		return fetch.CanonicalURL{}, invalid(RefusedNoURL, "A feed needs a URL.")
	case rulelist.IsDeeplink(raw):
		return fetch.CanonicalURL{}, deeplinkRefused()
	}
	u, err := fetch.ParseURL(raw)
	if err != nil {
		return fetch.CanonicalURL{}, invalid(RefusedNotHTTPS, "The feed's URL must be an https address.")
	}
	return u, nil
}

// createList and putList read a feed's new URL once, outside the controller under the request's key and
// the URL's own lock, so a URL that fails makes nothing and two makes of one URL are one and a refusal.
func (w *web) createList() http.Handler { return w.listWrite("create list", true) }
func (w *web) putList() http.Handler    { return w.listWrite("put list", false) }

func (w *web) listWrite(name string, create bool) http.Handler {
	return w.outside(name, maxSourceBody, func(_ http.ResponseWriter, r *http.Request, body []byte) pageDecision {
		decision := w.tryList(r, body, create)
		if r.Context().Err() != nil {
			if h, ok := decision.(held); ok {
				h.release()
			}
			return nil
		}
		return decision
	})
}

func (w *web) tryList(r *http.Request, body []byte, create bool) pageDecision {
	expected, refused := precondition(r)
	if refused != nil {
		return refused
	}
	var cmd PutList
	switch {
	case create && (r.Header.Get("If-None-Match") != "*" || r.Header.Get("If-Match") != ""):
		return webRefusal(http.StatusPreconditionRequired, "validation", RefusedNoRevision, "Send If-None-Match: * to create.")
	case create:
		cmd = PutList{ID: newListID()}
	case r.Header.Get("If-None-Match") != "":
		return webRefusal(http.StatusPreconditionRequired, "validation", RefusedNoRevision, "Send If-Match to change a list.")
	default:
		cmd = PutList{Expected: replaceable(r, expected), ID: domain.MatchSourceID(r.PathValue("id"))}
	}
	var dto MatchSourceInputDTO
	if refused := decode(body, &dto); refused != nil {
		return refused
	}
	name, err := admitName(dto.Name)
	if err != nil {
		return admission(err)
	}
	cmd.Name = name
	pub := w.app.published.Load()
	current, exists := pub.lists[cmd.ID]
	switch dto.Kind {
	case "manual":
		if dto.URL != nil || dto.RefreshEverySeconds != nil || dto.Paused != nil {
			return invalid(RefusedMalformed, "Pasted text has no URL or schedule.")
		}
		cmd.Manual = &ListTextInput{}
		if dto.Text != nil {
			parsed, err := rulelist.Parse(*dto.Text, true)
			if err != nil {
				return entriesRefused(err)
			}
			cmd.Manual = &ListTextInput{Text: *dto.Text, Parsed: &parsed}
		}
		return runs{cmd}
	case "feed":
		if dto.Text != nil {
			return invalid(RefusedMalformed, "A feed has no pasted text.")
		}
	default:
		return invalid(RefusedMalformed, "A list is pasted text or a feed.")
	}
	was, isFeed := current.Feed()
	in := &ListFeedInput{RefreshEvery: was.RefreshEvery, Paused: was.Paused}
	if !exists || !isFeed {
		in.RefreshEvery = fetch.DefaultRefresh
	}
	if dto.RefreshEverySeconds != nil {
		every, refused := refreshEvery(*dto.RefreshEverySeconds)
		if refused != nil {
			return refused
		}
		in.RefreshEvery = every
	}
	if dto.Paused != nil {
		in.Paused = *dto.Paused
	}
	cmd.Feed = in
	if dto.URL == nil {
		if create {
			return invalid(RefusedNoURL, "A feed needs a URL.")
		}
		return runs{cmd}
	}
	u, refused := sourceURL(*dto.URL)
	if refused != nil {
		return refused
	}
	in.URL = &u
	switch {
	case !create && (!exists || !isFeed || domain.IntentRevision(current.Revision) != cmd.Expected):
		return runs{cmd} // The controller refuses it.
	case !create && was.URLDigest == domain.URLDigest(u.Digest()):
		return runs{cmd} // It keeps the URL.
	}
	digest := u.Digest()
	release, err := w.urls.lock(r.Context(), domain.RequestID(hex.EncodeToString(digest[:])))
	if err != nil {
		return nil
	}
	if existing := w.app.published.Load().feedAt(u); existing != nil && existing.ID != cmd.ID {
		release()
		return duplicateRefused(*existing)
	}
	if create {
		for _, l := range pub.lists {
			if nameKey(l.Name) == nameKey(dto.Name) {
				release()
				return invalid(RefusedNameTaken, "That name is already in use.")
			}
		}
	}
	req := rulelist.SourceRequest{Basis: rulelist.SourceBasis{Source: cmd.ID}, Location: domain.NewSecret(u.String())}
	if exists {
		// Only a new URL gets here: nothing the old host said, its Retry-After, failures or validators,
		// holds for this one.
		fresh := current
		fresh.Fetch = domain.FeedFetch{}
		req = feedRequest(fresh, pub.fetchGens[cmd.ID], domain.NewSecret(u.String()), pub.slices, true)
	}
	ctx, cancel := context.WithTimeout(r.Context(), syncReadTimeout)
	defer cancel()
	read := w.app.readSource(ctx, req)
	if r.Context().Err() != nil {
		release()
		return nil
	}
	if read.Outcome != fetch.Updated {
		release()
		return fetchRefused(fetch.FailureCode(read.Next.Failure), read.Next.MissingTags)
	}
	in.Read = &read
	return held{pageDecision: runs{cmd}, release: release}
}

func duplicateRefused(existing ExistingSource) *Answer {
	return (&CommandError{Kind: KindConflict, Reason: RefusedDuplicateURL, Message: existing.Name + " already reads that URL.", ExistingSource: &existing}).answer()
}

// feedAt is the feed that reads u, if one does.
func (p *published) feedAt(u fetch.CanonicalURL) *ExistingSource {
	digest := domain.URLDigest(u.Digest())
	for _, id := range slices.Sorted(mapKeys(p.lists)) {
		l := p.lists[id]
		if f, ok := l.Feed(); ok && f.URLDigest == digest {
			return &ExistingSource{ID: id, Name: l.Name}
		}
	}
	return nil
}

// ListText is a pasted list's text and the revision it is of, so an editor saves against what it shows.
type ListText struct {
	Revision domain.MatchSourceRevision `json:"revision"`
	Text     string                     `json:"text"`
}

func (w *web) listText(r *http.Request) (any, *Answer) {
	l := w.app.published.Load().lists[domain.MatchSourceID(r.PathValue("id"))]
	text, ok := l.Text()
	if !ok {
		return nil, webRefusal(http.StatusNotFound, "validation", RefusedListGone, "That list has no pasted text.")
	}
	return ListText{Revision: l.Revision, Text: text}, nil
}

// ListURL is a feed's URL, which can carry a token, so an editor can show it to the owner, with the
// revision it is of.
type ListURL struct {
	Revision domain.MatchSourceRevision `json:"revision"`
	URL      string                     `json:"url"`
}

func (w *web) listURL(r *http.Request) (any, *Answer) {
	l := w.app.published.Load().lists[domain.MatchSourceID(r.PathValue("id"))]
	f, ok := l.Feed()
	if !ok {
		return nil, webRefusal(http.StatusNotFound, "validation", RefusedListGone, "That list has no URL.")
	}
	url, err := w.app.Queries.state.secret(r.Context(), f.Location)
	if err != nil {
		log.Printf("%s: %v", r.URL.Path, err)
		return nil, unavailable()
	}
	return ListURL{Revision: l.Revision, URL: url}, nil
}

// CatalogView is schema.ts's CatalogView: every tag a bundle held when last read, and each tag a rule
// loaded of it that the bundle no longer holds, with whether it is loaded and why its last read kept it.
type CatalogView struct {
	Revision domain.MatchSourceRevision `json:"revision"`
	Tags     []CatalogTagView           `json:"tags"`
}

type CatalogTagView struct {
	Name    string             `json:"name"`
	Domains int                `json:"domains"`
	IPs     int                `json:"ips"`
	Skipped SkippedDTO         `json:"skipped"`
	Loaded  bool               `json:"loaded"`
	Failure *fetch.FailureCode `json:"failure"`
}

func (w *web) listCatalog(r *http.Request) (any, *Answer) {
	pub := w.app.published.Load()
	l := pub.lists[domain.MatchSourceID(r.PathValue("id"))]
	_, catalog, ok := l.feedHolds().GeoDat()
	if !ok {
		return nil, webRefusal(http.StatusNotFound, "validation", RefusedListGone, "That list is no bundle.")
	}
	return catalogView(l, catalog, pub.slices), nil
}

func catalogView(l listState, catalog []domain.TagInfo, all map[domain.SliceRef]domain.Slice) CatalogView {
	out := CatalogView{Revision: l.Revision, Tags: make([]CatalogTagView, 0, len(catalog))}
	listed := map[string]bool{}
	for _, t := range catalog {
		listed[t.Name] = true
		s, stored := all[domain.SliceRef{Source: l.ID, Slice: t.Name}]
		out.Tags = append(out.Tags, CatalogTagView{Name: t.Name, Domains: t.Domains, IPs: t.IPs, Skipped: SkippedDTO(t.Skipped), Loaded: stored && s.Loaded(), Failure: failureDTO(s.Failure)})
	}
	for _, ref := range slicesOf(all, l.ID) {
		if s := all[ref]; !listed[ref.Slice] {
			out.Tags = append(out.Tags, CatalogTagView{Name: ref.Slice, Domains: len(s.Entries.Domains), IPs: len(s.Entries.IPs), Skipped: SkippedDTO(s.Entries.Skipped),
				Loaded: s.Loaded(), Failure: failureDTO(s.Failure)})
		}
	}
	slices.SortFunc(out.Tags, func(a, b CatalogTagView) int { return strings.Compare(a.Name, b.Name) })
	return out
}

// ListInspection is schema.ts's ListInspection: a list that already reads the URL, made of nothing
// fetched, or what the URL holds. Entries is set for one list, Tags for a bundle, and Profile for a
// routing profile.
type ListInspection struct {
	Kind             string                `json:"kind"`
	ExistingSourceID *domain.MatchSourceID `json:"existingSourceId,omitempty"`
	Name             string                `json:"name,omitempty"`
	Holds            *HoldsDTO             `json:"holds,omitempty"`
	Format           rulelist.Format       `json:"format,omitempty"`
	Entries          *CountsDTO            `json:"entries,omitempty"`
	Tags             []TagCountDTO         `json:"tags,omitempty"`
	Profile          *ProfileInspectionDTO `json:"profile,omitempty"`
}

// ProfileInspectionDTO is schema.ts's ProfileInspection: what a routing profile says, its bundles'
// URLs left out, and each bucket it holds as the cell it is stored as, in the order they match.
type ProfileInspectionDTO struct {
	Name           string                 `json:"name"`
	DefaultExit    domain.ProfileAction   `json:"defaultExit"`
	Order          []domain.ProfileAction `json:"order"`
	RouteOrder     string                 `json:"routeOrder"`
	DomainStrategy string                 `json:"domainStrategy"`
	Fingerprint    string                 `json:"fingerprint"`
	Ignored        []string               `json:"ignored"`
	Buckets        []ProfileBucketDTO     `json:"buckets"`
}

// ProfileBucketDTO is one bucket as its cell would hold it. Missing names the tags of it its bundle
// lacks, which a feed of the profile can't be made with.
type ProfileBucketDTO struct {
	Bucket  domain.ProfileBucket `json:"bucket"`
	Cell    string               `json:"cell"`
	Action  domain.ProfileAction `json:"action"`
	Kind    domain.BucketKind    `json:"kind"`
	Domains int                  `json:"domains"`
	IPs     int                  `json:"ips"`
	Skipped SkippedDTO           `json:"skipped"`
	Missing []string             `json:"missing"`
}

type CountsDTO struct {
	Domains int        `json:"domains"`
	IPs     int        `json:"ips"`
	Skipped SkippedDTO `json:"skipped"`
}

type TagCountDTO struct {
	Name    string     `json:"name"`
	Domains int        `json:"domains"`
	IPs     int        `json:"ips"`
	Skipped SkippedDTO `json:"skipped"`
}

// inspectList reads what a URL holds: one the owner typed, unless a feed reads it already, which the
// answer names without a fetch, or a stored feed's, whose URL never reaches the page this way. It writes
// nothing.
func (w *web) inspectList(r *http.Request, body []byte) (any, *Answer) {
	var dto struct {
		URL      *string               `json:"url"`
		SourceID *domain.MatchSourceID `json:"sourceId"`
	}
	if refused := decode(body, &dto); refused != nil {
		return nil, refused
	}
	pub := w.app.published.Load()
	var location domain.Secret
	out := ListInspection{Kind: "inspection"}
	switch {
	case (dto.URL == nil) == (dto.SourceID == nil):
		return nil, invalid(RefusedMalformed, "Inspect a URL or a feed.")
	case dto.URL != nil:
		u, refused := sourceURL(*dto.URL)
		if refused != nil {
			return nil, refused
		}
		if existing := pub.feedAt(u); existing != nil {
			holds := holdsDTO(pub.lists[existing.ID].feedHolds())
			return ListInspection{Kind: "existing", ExistingSourceID: &existing.ID, Name: existing.Name, Holds: &holds}, nil
		}
		location = domain.NewSecret(u.String())
	default:
		f, ok := pub.lists[*dto.SourceID].Feed()
		if !ok {
			return nil, webRefusal(http.StatusNotFound, "validation", RefusedListGone, "That feed is gone.")
		}
		stored, err := w.app.Queries.state.secret(r.Context(), f.Location)
		if err != nil {
			log.Printf("inspect list: %v", err)
			return nil, unavailable()
		}
		location, out.ExistingSourceID = domain.NewSecret(stored), dto.SourceID
	}
	ctx, cancel := context.WithTimeout(r.Context(), syncReadTimeout)
	defer cancel()
	found, code := w.app.inspectSource(ctx, location)
	if code != "" {
		return nil, fetchRefused(code, nil)
	}
	inspected(&out, found)
	return out, nil
}

func inspected(out *ListInspection, found rulelist.Inspection) {
	out.Format = found.Format
	if found.Format == rulelist.FormatSingle {
		out.Entries = &CountsDTO{Domains: found.Entries.Domains, IPs: found.Entries.IPs, Skipped: SkippedDTO(found.Entries.Skipped)}
	}
	for _, t := range found.Tags {
		out.Tags = append(out.Tags, TagCountDTO{Name: t.Name, Domains: t.Domains, IPs: t.IPs, Skipped: SkippedDTO(t.Skipped)})
	}
	if p := found.Profile; p != nil {
		dto := &ProfileInspectionDTO{Name: p.Name, DefaultExit: p.DefaultExit, Order: actionsOf(p.RouteOrder), RouteOrder: p.RouteOrder, DomainStrategy: p.DomainStrategy,
			Fingerprint: p.Fingerprint, Ignored: append([]string{}, p.Ignored...), Buckets: make([]ProfileBucketDTO, 0, len(p.Buckets))}
		for _, b := range p.Buckets {
			dto.Buckets = append(dto.Buckets, ProfileBucketDTO{Bucket: b.Bucket, Cell: b.Bucket.Cell(), Action: b.Bucket.Action(), Kind: b.Bucket.Kind(),
				Domains: b.Entries.Domains, IPs: b.Entries.IPs, Skipped: SkippedDTO(b.Entries.Skipped), Missing: append([]string{}, b.Missing...)})
		}
		out.Profile = dto
	}
}

// actionsOf is a route order as "block-proxy-direct" writes it, one action each.
func actionsOf(order string) []domain.ProfileAction {
	out := []domain.ProfileAction{}
	for _, part := range strings.Split(order, "-") {
		out = append(out, domain.ProfileAction(part))
	}
	return out
}

// ifMatch is a delete's If-Match, 0 for none, which deletes whatever revision is stored. A delete
// creates nothing, so If-None-Match refuses it.
func ifMatch(r *http.Request) (domain.IntentRevision, *Answer) {
	if r.Header.Get("If-None-Match") != "" {
		return 0, webRefusal(http.StatusPreconditionRequired, "validation", RefusedNoRevision, "A delete takes If-Match, or no precondition.")
	}
	if r.Header.Get("If-Match") == "" {
		return 0, nil
	}
	expected, refused := precondition(r)
	return replaceable(r, expected), refused
}

func parseDeleteList(r *http.Request, _ []byte) (Command, *Answer) {
	expected, refused := ifMatch(r)
	if refused != nil {
		return nil, refused
	}
	return DeleteList{Expected: expected, ID: domain.MatchSourceID(r.PathValue("id"))}, nil
}

func parseRefreshList(r *http.Request, body []byte) (Command, *Answer) {
	if len(body) > 0 {
		return nil, webRefusal(http.StatusBadRequest, "validation", RefusedMalformed, "A refresh has no body.")
	}
	return RefreshList{ID: domain.MatchSourceID(r.PathValue("id"))}, nil
}
