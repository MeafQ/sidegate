package rulelist

import (
	"bufio"
	"context"
	"errors"
	"io"
	"net/http"
	"net/url"
	"slices"
	"time"

	"sidegate/internal/domain"
	"sidegate/internal/fetch"
)

// UserAgent is what every fetch sends. A list's host picks nothing by it.
const UserAgent = "sidegate"

// bodyLimits bound a body on each side of its decoding.
type bodyLimits struct{ compressed, decoded int64 }

// limits bound one fetch: a bundle streams within MaxBundleBytes on each side of its decoding, and
// one list is read whole within MaxRemoteBytes.
var limits = bodyLimits{compressed: MaxBundleBytes, decoded: MaxBundleBytes}

// responseTimeout bounds the wait for an answer's headers.
const responseTimeout = 30 * time.Second

// FetchTimeout bounds one fetch whole, a bundle's download and decoding too.
const FetchTimeout = 45 * time.Second

// headBytes is how much of a body is read before it is known to be a bundle.
const headBytes = 256

// Due is when a rule source should next be fetched: never while paused, at once when it never was, and
// otherwise as fetch.NextFetch says.
func Due(source domain.RuleSource, state domain.RuleSourceFetchState) time.Time {
	switch {
	case source.Paused:
		return fetch.Never
	case state.CheckedAt.IsZero():
		return state.RetryAfter
	}
	every := source.RefreshEvery
	if every <= 0 {
		every = fetch.DefaultRefresh
	}
	every = min(max(every, fetch.MinRefresh), fetch.MaxRefresh)
	return fetch.NextFetch(string(source.ID), state.CheckedAt, every, state.Failures, state.RetryAfter)
}

// SourceBasis is what a read was asked from. The controller drops a read whose source was deleted, or
// whose revision, lists, or accepted reads moved on, while it was in flight.
type SourceBasis struct {
	Source   domain.RuleSourceID
	Revision domain.RuleSourceRevision
	Members  string // The lists, each's revision and what it picked, as the controller wrote them when it asked.
	FetchGen uint64 // How many reads of the source the controller had committed since it started.
}

// SourceRequest is one read of a rule source: its URL, the shape it holds, and for a bundle the kind it
// holds, empty for one not made yet, and the tags each of its lists picks. Conditional sends State's
// validators; a profile is never read on them, since the bundles it names may change while it doesn't.
type SourceRequest struct {
	Basis       SourceBasis
	Location    domain.Secret
	Shape       domain.SourceShape
	Bundle      domain.BundleKind
	Picks       map[domain.RuleListID][]string
	State       domain.RuleSourceFetchState
	Conditional bool
}

// SourceRead is created only by Fetcher. Outcome is fetch.Updated when the body was read: a
// single list's Single, a bundle's Lists, each of which took or failed alone, or a routing profile's
// Profile. Next is the source's state as the read left it, whatever the controller then makes of the
// lists.
type SourceRead struct {
	Basis   SourceBasis
	Outcome fetch.Outcome
	Next    domain.RuleSourceFetchState
	Single  Parsed
	Bundle  domain.BundleKind
	Lists   map[domain.RuleListID]ListRead
	Profile *ProfileRead
}

// ListRead is what one list of a bundle took of a read, or why it took nothing: Failure, and for a
// picked tag the bundle lacked, Missing.
type ListRead struct {
	Snapshot Parsed
	Failure  fetch.FailureCode
	Missing  []string
}

// ProfileRead is a routing profile as it was read: what it says, and each bucket it holds, every one
// with entries.
type ProfileRead struct {
	Holds   domain.ProfileHolds
	Buckets map[domain.ProfileBucket]Parsed
}

// Fetcher is safe for a fixed pool of workers. It holds no state of any source. Its heavy gate lets
// one decoding of a bundle or compiled rule-set run at a time, whoever asked for it, so the gateway's
// memory holds one at most.
type Fetcher struct {
	client *http.Client
	now    func() time.Time
	heavy  chan struct{}
}

func NewFetcher() *Fetcher {
	return &Fetcher{client: fetch.NewClient(fetch.DefaultRedirects, responseTimeout), now: time.Now, heavy: make(chan struct{}, 1)}
}

// decoding waits for the heavy gate, and gives back what lets it go.
func (f *Fetcher) decoding(ctx context.Context) (func(), error) {
	select {
	case f.heavy <- struct{}{}:
		return func() { <-f.heavy }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// Read reads a rule source once, for every list made of it. A URL that holds another shape than asked
// fails FailFormatChanged. A 304 is Unchanged only to a conditional read. It never returns the
// location, a header, or body text in any outcome.
func (f *Fetcher) Read(ctx context.Context, req SourceRequest) SourceRead {
	now := f.now()
	out := SourceRead{Basis: req.Basis}
	fail := func(resp *http.Response, err error) SourceRead {
		code, missing := readFailure(err), []string(nil)
		if m, ok := errors.AsType[MissingTagError](err); ok {
			missing = m.Tags
		}
		out.Outcome, out.Next = fetch.FetchFailed, failed(req.State, resp, code, now)
		out.Next.MissingTags = missing
		return out
	}
	ctx, cancel := context.WithTimeout(ctx, FetchTimeout)
	defer cancel()
	var sent domain.RuleSourceFetchState
	if req.Conditional && req.Shape != domain.ShapeProfile {
		sent = req.State
	}
	resp, code := f.get(ctx, req.Location, sent)
	if code != "" {
		return fail(resp, codeError(code))
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotModified {
		if asked := resp.Request.Header; asked.Get("If-None-Match") == "" && asked.Get("If-Modified-Since") == "" {
			return fail(resp, codeError(fetch.FailUnexpected304)) // Never asked, or a redirect to another origin dropped them.
		}
		out.Outcome, out.Next = fetch.Unchanged, unchanged(req.State, resp, now)
		return out
	}
	bound := limits
	if req.Shape == domain.ShapeProfile {
		bound = profileLimits
	}
	body, isBundle, code := open(resp, bound)
	if code != "" {
		return fail(resp, codeError(code))
	}
	if isBundle != (req.Shape == domain.ShapeBundle) {
		return fail(resp, codeError(FailFormatChanged))
	}
	switch req.Shape {
	case domain.ShapeSingle:
		snapshot, profile, err := f.single(ctx, body)
		switch {
		case err != nil:
			return fail(resp, err)
		case profile != nil:
			return fail(resp, codeError(FailFormatChanged))
		}
		out.Single = snapshot
	case domain.ShapeBundle:
		kind, lists, err := f.readBundle(ctx, body, req.Picks)
		switch {
		case err != nil:
			return fail(resp, err)
		case req.Bundle != "" && kind != req.Bundle:
			return fail(resp, codeError(FailFormatChanged))
		}
		out.Bundle, out.Lists = kind, lists
	case domain.ShapeProfile:
		p, err := readProfile(body)
		switch {
		case errors.Is(err, ErrNotProfile):
			return fail(resp, codeError(FailFormatChanged))
		case err != nil:
			return fail(resp, err)
		}
		read, nestedResp, err := f.profileRead(ctx, p)
		switch {
		case err != nil && nestedResp != nil:
			return fail(nestedResp, err)
		case err != nil:
			return fail(resp, err)
		}
		out.Profile = &read
	default:
		return fail(resp, codeError(fetch.FailUnknownFormat))
	}
	out.Outcome = fetch.Updated
	out.Next = domain.RuleSourceFetchState{CheckedAt: now, UpdatedAt: now, RetryAfter: fetch.Floor(req.State.RetryAfter, now), Outcome: domain.OutcomeOK}
	if req.Shape != domain.ShapeProfile {
		out.Next.ETag, out.Next.LastModified = fetch.Validators(resp.Header)
	}
	return out
}

// readBundle reads, in one pass through a bundle, the tags each list picks. A list that lacks a tag,
// takes no entry, or takes too many fails alone, and the rest take theirs; a bundle cut short or framed
// wrong anywhere fails them all.
func (f *Fetcher) readBundle(ctx context.Context, body io.Reader, picks map[domain.RuleListID][]string) (domain.BundleKind, map[domain.RuleListID]ListRead, error) {
	done, err := f.decoding(ctx)
	if err != nil {
		return "", nil, err
	}
	defer done()
	shared := &inflight{}
	collectors := map[domain.RuleListID]*collector{}
	for id := range picks {
		collectors[id] = newCollector(ctx).sharing(shared)
	}
	format, lacked, broken, err := collectGeoDat(ctx, body, picks, collectors)
	switch {
	case err != nil:
		return "", nil, err
	case format == "":
		return "", nil, ErrNoEntries
	}
	out := map[domain.RuleListID]ListRead{}
	for id, tags := range picks {
		var missing []string
		for _, tag := range tags {
			if slices.Contains(lacked, TagKey(tag)) {
				missing = append(missing, TagKey(tag))
			}
		}
		slices.Sort(missing)
		missing = slices.Compact(missing)
		switch {
		case len(missing) > 0:
			out[id] = ListRead{Failure: FailMissingTag, Missing: missing}
		case broken[id] != nil:
			out[id] = ListRead{Failure: readFailure(broken[id])}
		default:
			list, err := collectors[id].finish()
			if err != nil {
				out[id] = ListRead{Failure: readFailure(err)}
				continue
			}
			out[id] = ListRead{Snapshot: list}
		}
	}
	if err := ctx.Err(); err != nil {
		return "", nil, err
	}
	return domain.BundleKind(format), out, nil
}

// Counts is what one list gives.
type Counts struct{ Domains, IPs, Skipped int }

// Inspection is what a URL holds, before anything is picked of it: one list's counts, a bundle's tags,
// or a routing profile's buckets.
type Inspection struct {
	Format  Format
	Entries Counts
	Tags    []TagInfo
	Profile *ProfileInspection
}

// FormatProfile is a Happ or INCY routing profile.
const FormatProfile Format = "profile"

// Inspect reads what location holds, on no validator, and never returns the location, a header, or
// body text.
func (f *Fetcher) Inspect(ctx context.Context, location domain.Secret) (Inspection, fetch.FailureCode) {
	ctx, cancel := context.WithTimeout(ctx, FetchTimeout)
	defer cancel()
	resp, code := f.get(ctx, location, domain.RuleSourceFetchState{})
	if code != "" {
		return Inspection{}, code
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return Inspection{}, fetch.FailUnexpected304
	}
	body, isBundle, code := open(resp, limits)
	if code != "" {
		return Inspection{}, code
	}
	if isBundle {
		var bundle Bundle
		_, err := f.heavily(ctx, func() (Parsed, error) {
			var err error
			bundle, err = InspectGeoDat(ctx, body)
			return Parsed{}, err
		})
		switch {
		case err != nil:
			return Inspection{}, readFailure(err)
		case len(bundle.Tags) == 0:
			return Inspection{}, fetch.FailNoUsableEntries
		}
		return Inspection{Format: bundle.Format, Tags: bundle.Tags}, ""
	}
	snapshot, profile, err := f.single(ctx, body)
	if err != nil {
		return Inspection{}, readFailure(err)
	}
	if profile != nil {
		found, err := f.inspectProfile(ctx, *profile)
		if err != nil {
			return Inspection{}, readFailure(err)
		}
		return Inspection{Format: FormatProfile, Profile: &found}, ""
	}
	return Inspection{Format: FormatSingle, Entries: Counts{Domains: len(snapshot.Domains), IPs: len(snapshot.IPs), Skipped: snapshot.Skipped}}, ""
}

// get asks for location, with state's validators, and is the answer when it is a 200 or a 304. Its
// body is the caller's to close.
func (f *Fetcher) get(ctx context.Context, location domain.Secret, state domain.RuleSourceFetchState) (*http.Response, fetch.FailureCode) {
	u, err := url.Parse(location.Reveal())
	if err != nil || !fetch.SourceURL(u) {
		return nil, fetch.FailInvalidLocation
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, fetch.FailInvalidLocation
	}
	httpReq.Header.Set("User-Agent", UserAgent)
	httpReq.Header.Set("Accept", "*/*")
	httpReq.Header.Set("Accept-Encoding", "gzip")
	if state.ETag != "" {
		httpReq.Header.Set("If-None-Match", state.ETag)
	}
	if state.LastModified != "" {
		httpReq.Header.Set("If-Modified-Since", state.LastModified)
	}
	resp, err := f.client.Do(httpReq)
	if err != nil {
		return nil, fetch.TransportFailure(err)
	}
	switch resp.StatusCode {
	case http.StatusOK, http.StatusNotModified:
		return resp, ""
	}
	resp.Body.Close()
	return resp, fetch.HTTPFailure(resp.StatusCode)
}

// open is a 200's body as a stream, and whether it begins a bundle. The stream fails ErrTooLarge
// past limits, having read no more than one byte past them.
func open(resp *http.Response, limits bodyLimits) (*bufio.Reader, bool, fetch.FailureCode) {
	r, code := fetch.OpenBody(resp, limits.compressed, limits.decoded)
	if code != "" {
		return nil, false, code
	}
	body := bufio.NewReaderSize(r, headBytes)
	head, err := body.Peek(headBytes)
	if err != nil && !errors.Is(err, io.EOF) {
		return nil, false, fetch.BodyFailure(err)
	}
	return body, IsGeoDat(head, len(head) < headBytes), ""
}

// single reads a body that is no bundle whole, within MaxRemoteBytes: one list, or a routing profile,
// its JSON or a deeplink that embeds it, whose buckets are read of it later. A compiled rule-set, known by its first bytes, is read and
// decoded through the heavy gate, so one waiting for it holds none of its body.
func (f *Fetcher) single(ctx context.Context, body *bufio.Reader) (Parsed, *Profile, error) {
	head, _ := body.Peek(len(zstdMagic))
	if compiledHead(head) {
		p, err := f.heavily(ctx, func() (Parsed, error) { return readList(ctx, body) })
		return p, nil, err
	}
	raw, err := readAll(body)
	if err != nil {
		return Parsed{}, nil, err
	}
	profile, err := servedProfile(raw)
	switch {
	case err == nil:
		return Parsed{}, &profile, ctx.Err()
	case !errors.Is(err, ErrNotProfile):
		return Parsed{}, nil, err
	}
	p, err := parseList(ctx, raw)
	return p, nil, err
}

// readAll reads a body within MaxRemoteBytes.
func readAll(body io.Reader) (string, error) {
	raw, err := io.ReadAll(io.LimitReader(body, MaxRemoteBytes+1))
	switch {
	case err != nil:
		return "", err
	case len(raw) > MaxRemoteBytes:
		return "", ErrTooLarge
	}
	return string(raw), nil
}

// readList reads and parses one list, failing as ctx does even once it is read.
func readList(ctx context.Context, body io.Reader) (Parsed, error) {
	raw, err := readAll(body)
	if err != nil {
		return Parsed{}, err
	}
	return parseList(ctx, raw)
}

func parseList(ctx context.Context, raw string) (Parsed, error) {
	p, err := parse(ctx, raw, false)
	if err != nil {
		return Parsed{}, err
	}
	if err := ctx.Err(); err != nil {
		return Parsed{}, err
	}
	return p, nil
}

// heavily runs decode through the heavy gate. A decoding ctx ended while it ran fails, whatever it
// returned.
func (f *Fetcher) heavily(ctx context.Context, decode func() (Parsed, error)) (Parsed, error) {
	done, err := f.decoding(ctx)
	if err != nil {
		return Parsed{}, err
	}
	defer done()
	p, err := decode()
	if err != nil {
		return Parsed{}, err
	}
	if err := ctx.Err(); err != nil {
		return Parsed{}, err
	}
	return p, nil
}

// A rule source's own failure codes, beside the ones every fetch has.
const (
	// A picked tag the bundle lacks, and lists the whole routing has no room for.
	FailMissingTag     fetch.FailureCode = "missing_tag"
	FailBudgetExceeded fetch.FailureCode = "budget_exceeded"
	// A rule source whose URL now holds another shape than it did: a bundle where one list was, or a
	// profile where a bundle was. What it held stays until the URL holds that again.
	FailFormatChanged fetch.FailureCode = "format_changed"
	// A Happ or INCY deeplink, whose lists are pinned, where a routing profile's URL belongs.
	FailDeeplinkNotSupported fetch.FailureCode = "deeplink_not_supported"
)

// readFailure is the code for a body that wasn't read into a list: one the list's reader refused, or
// the stream's own failure.
func readFailure(err error) fetch.FailureCode {
	if code, ok := errors.AsType[codeError](err); ok {
		return fetch.FailureCode(code)
	}
	switch {
	case errors.Is(err, ErrTooLarge), errors.Is(err, ErrTooManyEntries), errors.Is(err, ErrTooManyTags),
		errors.Is(err, ErrBinaryFormat), errors.Is(err, ErrNoEntries), errors.Is(err, ErrMissingTag),
		errors.Is(err, ErrDeeplinkNotSupported), errors.Is(err, ErrNestedNotBundle), errors.Is(err, ErrTooManyNested),
		errors.Is(err, ErrAmbiguousJSON), errors.Is(err, ErrSharedBundleURL), errors.Is(err, ErrMalformedProfile), errors.Is(err, ErrOverBudget):
		return parseFailure(err)
	}
	return fetch.BodyFailure(err)
}

func parseFailure(err error) fetch.FailureCode {
	switch {
	case errors.Is(err, ErrTooLarge):
		return fetch.FailTooLarge
	case errors.Is(err, ErrTooManyEntries), errors.Is(err, ErrTooManyTags):
		return fetch.FailTooManyEntries
	case errors.Is(err, ErrMissingTag):
		return FailMissingTag
	case errors.Is(err, ErrBinaryFormat), errors.Is(err, ErrNestedNotBundle), errors.Is(err, ErrTooManyNested),
		errors.Is(err, ErrAmbiguousJSON), errors.Is(err, ErrSharedBundleURL):
		return fetch.FailUnknownFormat
	case errors.Is(err, ErrDeeplinkNotSupported):
		return FailDeeplinkNotSupported
	case errors.Is(err, ErrMalformedProfile):
		return fetch.FailMalformed
	case errors.Is(err, ErrOverBudget):
		return FailBudgetExceeded
	}
	return fetch.FailNoUsableEntries
}

func failed(prev domain.RuleSourceFetchState, resp *http.Response, code fetch.FailureCode, now time.Time) domain.RuleSourceFetchState {
	next := prev
	next.CheckedAt, next.Failure, next.Outcome, next.MissingTags = now, string(code), domain.OutcomeFailed, nil
	next.Failures, next.RetryAfter = fetch.Penalty(resp, prev.Failures, fetch.Floor(prev.RetryAfter, now), now)
	return next
}

// unchanged keeps each validator a 304 leaves out.
func unchanged(prev domain.RuleSourceFetchState, resp *http.Response, now time.Time) domain.RuleSourceFetchState {
	next := prev
	next.CheckedAt, next.Failure, next.Failures, next.RetryAfter = now, "", 0, fetch.Floor(prev.RetryAfter, now)
	next.Outcome, next.MissingTags = domain.OutcomeUnchanged, nil
	etag, lastModified := fetch.Validators(resp.Header)
	if etag != "" {
		next.ETag = etag
	}
	if lastModified != "" {
		next.LastModified = lastModified
	}
	return next
}
