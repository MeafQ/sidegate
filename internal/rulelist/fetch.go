package rulelist

import (
	"bufio"
	"context"
	"errors"
	"io"
	"net/http"
	"net/url"
	"time"

	"sidegate/internal/catalogue"
	"sidegate/internal/domain"
)

// UserAgent is what every fetch sends. A list's host picks nothing by it.
const UserAgent = "sidegate"

// limits bound one fetch: a bundle streams within MaxBundleBytes on each side of its decoding, and
// one list is read whole within MaxRemoteBytes.
var limits = catalogue.Limits{CompressedBytes: MaxBundleBytes, DecodedBytes: MaxBundleBytes, Timeout: 30 * time.Second}

// FetchTimeout bounds one fetch whole, a bundle's download and decoding too.
const FetchTimeout = 45 * time.Second

// headBytes is how much of a body is read before it is known to be a bundle.
const headBytes = 256

// Due is when a remote list should next be fetched: never while paused, at once when it never was, and
// otherwise as catalogue.NextFetch says.
func Due(id domain.RuleListID, remote domain.RuleListRemote, state domain.RuleListFetchState) time.Time {
	switch {
	case remote.Paused:
		return catalogue.Never
	case state.CheckedAt.IsZero():
		return state.RetryAfter
	}
	every := remote.RefreshEvery
	if every <= 0 {
		every = catalogue.DefaultRefresh
	}
	every = min(max(every, catalogue.MinRefresh), catalogue.MaxRefresh)
	return catalogue.NextFetch(string(id), state.CheckedAt, every, state.Failures, state.RetryAfter)
}

// Basis is what a refresh was computed from. The controller drops a Refresh whose list was deleted or
// whose revision moved on while it was in flight.
type Basis struct {
	List     domain.RuleListID
	Revision domain.RuleListRevision
}

// Request is one fetch, built from the resolved secret, the tags picked of a bundle, and the last state.
type Request struct {
	Basis     Basis
	Location  domain.Secret
	Selection *domain.RuleListSelection
	State     domain.RuleListFetchState
}

// Refresh is created only by Fetcher. Snapshot is set only when Outcome is catalogue.Updated. Next
// replaces the list's state when the controller commits. Missing names the picked tags a bundle
// lacked, when that failed it.
type Refresh struct {
	Basis    Basis
	Outcome  catalogue.Outcome
	Snapshot domain.RuleListSnapshot
	Next     domain.RuleListFetchState
	Missing  []string
}

// Fetcher is safe for a fixed pool of workers. It holds no state of any list. Its heavy gate lets one
// decoding of a bundle or compiled rule-set run at a time, whoever asked for it, so the gateway's
// memory holds one at most.
type Fetcher struct {
	client *http.Client
	now    func() time.Time
	heavy  chan struct{}
}

func NewFetcher() *Fetcher {
	return &Fetcher{client: catalogue.NewClient(limits), now: time.Now, heavy: make(chan struct{}, 1)}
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

// Fetch never returns the location, a header, or body text in any outcome. A list that picks a
// profile's bucket is fetched as FetchProfileBuckets fetches a profile for it alone.
func (f *Fetcher) Fetch(ctx context.Context, req Request) Refresh {
	if sel := req.Selection; sel != nil && sel.Kind == domain.SelectProfileBucket {
		member := ProfileMember{Basis: req.Basis, Bucket: sel.Bucket, State: req.State}
		return f.FetchProfileBuckets(ctx, ProfileRequest{Location: req.Location, Members: []ProfileMember{member}}).Lists[0]
	}
	now := f.now()
	fail := func(resp *http.Response, code catalogue.FailureCode) Refresh {
		return Refresh{Basis: req.Basis, Outcome: catalogue.FetchFailed, Next: failed(req.State, resp, code, now)}
	}
	ctx, cancel := context.WithTimeout(ctx, FetchTimeout)
	defer cancel()
	resp, code := f.get(ctx, req.Location, req.State)
	if code != "" {
		return fail(resp, code)
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotModified {
		if sent := resp.Request.Header; sent.Get("If-None-Match") == "" && sent.Get("If-Modified-Since") == "" {
			return fail(resp, catalogue.FailUnexpected304) // A redirect to another origin drops the validators.
		}
		return Refresh{Basis: req.Basis, Outcome: catalogue.Unchanged, Next: unchanged(req.State, resp, now)}
	}
	body, bundle, code := open(resp, limits)
	if code != "" {
		return fail(resp, code)
	}
	var snapshot Parsed
	var profile *Profile
	var err error
	switch {
	case bundle && req.Selection == nil:
		return fail(resp, catalogue.FailSelectionRequired)
	case bundle && req.Selection.Kind == domain.SelectGeoTags:
		snapshot, err = f.heavily(ctx, func() (Parsed, error) { return ParseGeoDat(ctx, body, req.Selection.Tags) })
	case req.Selection != nil:
		return fail(resp, catalogue.FailSelectionNotSupported) // Tags of no bundle.
	default:
		snapshot, profile, err = f.single(ctx, body)
		if err == nil && profile != nil {
			return fail(resp, catalogue.FailSelectionRequired) // A profile's buckets are picked one a list.
		}
	}
	if err != nil {
		out := fail(resp, readFailure(err))
		if missing, ok := errors.AsType[MissingTagError](err); ok {
			out.Missing = missing.Tags
		}
		return out
	}
	next := domain.RuleListFetchState{CheckedAt: now, UpdatedAt: now, RetryAfter: catalogue.Floor(req.State.RetryAfter, now)}
	next.ETag, next.LastModified = catalogue.Validators(resp.Header)
	return Refresh{Basis: req.Basis, Outcome: catalogue.Updated, Snapshot: snapshot, Next: next}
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
func (f *Fetcher) Inspect(ctx context.Context, location domain.Secret) (Inspection, catalogue.FailureCode) {
	ctx, cancel := context.WithTimeout(ctx, FetchTimeout)
	defer cancel()
	resp, code := f.get(ctx, location, domain.RuleListFetchState{})
	if code != "" {
		return Inspection{}, code
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return Inspection{}, catalogue.FailUnexpected304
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
			return Inspection{}, catalogue.FailNoUsableEntries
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
func (f *Fetcher) get(ctx context.Context, location domain.Secret, state domain.RuleListFetchState) (*http.Response, catalogue.FailureCode) {
	u, err := url.Parse(location.Reveal())
	if err != nil || !catalogue.SourceURL(u) {
		return nil, catalogue.FailInvalidLocation
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, catalogue.FailInvalidLocation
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
		return nil, catalogue.TransportFailure(err)
	}
	switch resp.StatusCode {
	case http.StatusOK, http.StatusNotModified:
		return resp, ""
	}
	resp.Body.Close()
	return resp, catalogue.HTTPFailure(resp.StatusCode)
}

// open is a 200's body as a stream, and whether it begins a bundle. The stream fails ErrTooLarge
// past limits, having read no more than one byte past them.
func open(resp *http.Response, limits catalogue.Limits) (*bufio.Reader, bool, catalogue.FailureCode) {
	r, code := catalogue.OpenBody(resp, limits.CompressedBytes, limits.DecodedBytes)
	if code != "" {
		return nil, false, code
	}
	body := bufio.NewReaderSize(r, headBytes)
	head, err := body.Peek(headBytes)
	if err != nil && !errors.Is(err, io.EOF) {
		return nil, false, catalogue.BodyFailure(err)
	}
	return body, IsGeoDat(head, len(head) < headBytes), ""
}

// single reads a body that is no bundle whole, within MaxRemoteBytes: one list, or a routing profile,
// whose buckets are read of it later. A compiled rule-set, known by its first bytes, is read and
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
	profile, err := ParseProfile(raw)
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

// readFailure is the code for a body that wasn't read into a list: one the list's reader refused, or
// the stream's own failure.
func readFailure(err error) catalogue.FailureCode {
	if code, ok := errors.AsType[codeError](err); ok {
		return catalogue.FailureCode(code)
	}
	switch {
	case errors.Is(err, ErrTooLarge), errors.Is(err, ErrTooManyEntries), errors.Is(err, ErrTooManyTags),
		errors.Is(err, ErrBinaryFormat), errors.Is(err, ErrNoEntries), errors.Is(err, ErrMissingTag),
		errors.Is(err, ErrDeeplinkNotSupported), errors.Is(err, ErrNestedNotBundle), errors.Is(err, ErrTooManyNested),
		errors.Is(err, ErrAmbiguousJSON), errors.Is(err, ErrSharedBundleURL):
		return parseFailure(err)
	}
	return catalogue.BodyFailure(err)
}

// Refuse is r with its snapshot left out, for a reason only the whole routing shows, such as its size.
// state is what the fetch began from, so its validators stay and the next fetch reads the body again.
func (r Refresh) Refuse(state domain.RuleListFetchState, code catalogue.FailureCode) Refresh {
	return Refresh{Basis: r.Basis, Outcome: catalogue.FetchFailed, Next: failed(state, nil, code, r.Next.CheckedAt)}
}

func parseFailure(err error) catalogue.FailureCode {
	switch {
	case errors.Is(err, ErrTooLarge):
		return catalogue.FailTooLarge
	case errors.Is(err, ErrTooManyEntries), errors.Is(err, ErrTooManyTags):
		return catalogue.FailTooManyEntries
	case errors.Is(err, ErrMissingTag):
		return catalogue.FailMissingTag
	case errors.Is(err, ErrBinaryFormat), errors.Is(err, ErrNestedNotBundle), errors.Is(err, ErrTooManyNested),
		errors.Is(err, ErrAmbiguousJSON), errors.Is(err, ErrSharedBundleURL):
		return catalogue.FailUnknownFormat
	case errors.Is(err, ErrDeeplinkNotSupported):
		return catalogue.FailDeeplinkNotSupported
	}
	return catalogue.FailNoUsableEntries
}

func failed(prev domain.RuleListFetchState, resp *http.Response, code catalogue.FailureCode, now time.Time) domain.RuleListFetchState {
	next := prev
	next.CheckedAt, next.Failure = now, string(code)
	next.Failures, next.RetryAfter = catalogue.Penalty(resp, prev.Failures, catalogue.Floor(prev.RetryAfter, now), now)
	return next
}

// unchanged keeps each validator a 304 leaves out.
func unchanged(prev domain.RuleListFetchState, resp *http.Response, now time.Time) domain.RuleListFetchState {
	next := prev
	next.CheckedAt, next.Failure, next.Failures, next.RetryAfter = now, "", 0, catalogue.Floor(prev.RetryAfter, now)
	etag, lastModified := catalogue.Validators(resp.Header)
	if etag != "" {
		next.ETag = etag
	}
	if lastModified != "" {
		next.LastModified = lastModified
	}
	return next
}
