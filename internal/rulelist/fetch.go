package rulelist

import (
	"bufio"
	"context"
	"errors"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"os"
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

// Due is when a feed should next be fetched: never while paused, at once when it never was, and
// otherwise as fetch.NextFetch says.
func Due(id domain.MatchSourceID, feed domain.ListFeed, state domain.FeedFetch) time.Time {
	switch {
	case feed.Paused:
		return fetch.Never
	case state.CheckedAt.IsZero():
		return state.RetryAfter
	}
	every := feed.RefreshEvery
	if every <= 0 {
		every = fetch.DefaultRefresh
	}
	every = min(max(every, fetch.MinRefresh), fetch.MaxRefresh)
	return fetch.NextFetch(string(id), state.CheckedAt, every, state.Failures, state.RetryAfter)
}

// SourceBasis is what a read was asked from. The controller drops a refresh whose feed was deleted, or
// whose revision or accepted reads moved on, while it was in flight.
type SourceBasis struct {
	Source   domain.MatchSourceID
	Revision domain.MatchSourceRevision
	FetchGen uint64 // How many reads of the feed the controller had committed since it started.
}

// SourceRequest is one read of a feed: its URL, what it holds, empty to read whatever it holds, and for
// a bundle the kind it holds, empty for one not made yet, and the tags to read of it. Conditional sends
// State's validators; a profile is never read on them, since the bundles it names may change while it
// doesn't.
type SourceRequest struct {
	Basis       SourceBasis
	Location    domain.Secret
	Holds       domain.HoldsKind
	Bundle      domain.BundleKind
	Tags        []string
	State       domain.FeedFetch
	Conditional bool
}

// SourceRead is created only by Fetcher. Outcome is fetch.Updated when the body was read: Holds says
// what it held, a single list's Single, a bundle's kind, its Catalog of every tag and the Tags asked,
// each of which took or failed alone, or a routing profile's Profile. Next is the feed's state as the
// read left it, whatever the controller then makes of the slices.
type SourceRead struct {
	Basis   SourceBasis
	Outcome fetch.Outcome
	Next    domain.FeedFetch
	Holds   domain.HoldsKind
	Single  Parsed
	Bundle  domain.BundleKind
	Catalog []TagInfo
	Tags    map[string]ListRead
	Profile *ProfileRead
}

// ListRead is what one tag of a bundle took of a read, or why it took nothing: Failure, and for a tag
// the bundle lacked, Missing.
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
// one decoding of a bundle, a compiled rule-set or a large list run at a time, whoever asked for it, so
// the gateway's memory holds one at most. A bundle and a compiled rule-set are downloaded to dir before
// they wait for it, so a slow host keeps no other read waiting.
type Fetcher struct {
	client *fetch.Client
	now    func() time.Time
	dir    string
	heavy  chan struct{}
}

// NewFetcher is a Fetcher that downloads to dir, whose reads the direct WAN gets no answer to fall back
// through exits, nil for none.
func NewFetcher(dir string, exits fetch.Exits) *Fetcher {
	return &Fetcher{client: fetch.NewClient(fetch.DefaultRedirects, responseTimeout, exits), now: time.Now, dir: dir, heavy: make(chan struct{}, 1)}
}

// spool downloads the rest of a body to a file and gives it back from its start. The file has no name
// left, so its close, or the daemon's end, frees it.
func (f *Fetcher) spool(body io.Reader) (*os.File, error) {
	file, err := os.CreateTemp(f.dir, ".download-*")
	if err != nil {
		return nil, err
	}
	if err = os.Remove(file.Name()); err == nil {
		_, err = io.Copy(file, body)
	}
	if err == nil {
		_, err = file.Seek(0, io.SeekStart)
	}
	if err != nil {
		file.Close()
		return nil, err
	}
	return file, nil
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

// Read reads a feed once, for every slice of it. A URL that holds another kind than asked fails
// FailFormatChanged. A 304 is Unchanged only to a conditional read. A panic while it reads, a fault a
// hostile body met in a decoder, fails it FailMalformed. It never returns the location, a header, or
// body text in any outcome. Each attempt, direct or through an exit, reads the feed whole, profile's
// bundles too, and folds its answer into req.State, so one Read counts one failure.
func (f *Fetcher) Read(ctx context.Context, req SourceRequest) (got SourceRead) {
	now := f.now()
	defer func() {
		if recover() != nil {
			got = SourceRead{Basis: req.Basis, Outcome: fetch.FetchFailed, Next: failed(req.State, nil, fetch.FailMalformed, now)}
		}
	}()
	ctx, cancel := context.WithTimeout(ctx, FetchTimeout)
	defer cancel()
	got, _ = fetch.TryValue(ctx, f.client, func(ctx context.Context, client *http.Client) (SourceRead, fetch.FailureCode) {
		read := f.read(ctx, client, req, now)
		if read.Outcome == fetch.FetchFailed {
			return read, fetch.FailureCode(read.Next.Failure)
		}
		return read, ""
	})
	return got
}

// read is one attempt of Read on client.
func (f *Fetcher) read(ctx context.Context, client *http.Client, req SourceRequest, now time.Time) SourceRead {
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
	var sent domain.FeedFetch
	if req.Conditional && req.Holds != domain.HoldsProfile && req.Holds != "" {
		sent = req.State
	}
	resp, code := f.get(ctx, client, req.Location, sent)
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
	if req.Holds == domain.HoldsProfile {
		bound = profileLimits
	}
	body, isBundle, code := open(resp, bound)
	if code != "" {
		return fail(resp, codeError(code))
	}
	if req.Holds != "" && isBundle != (req.Holds == domain.HoldsGeoDat) {
		return fail(resp, codeError(FailFormatChanged))
	}
	if isBundle {
		kind, catalog, tags, err := f.readBundle(ctx, body, req.Tags)
		switch {
		case err != nil:
			return fail(resp, err)
		case req.Bundle != "" && kind != req.Bundle:
			return fail(resp, codeError(FailFormatChanged))
		}
		out.Holds, out.Bundle, out.Catalog, out.Tags = domain.HoldsGeoDat, kind, catalog, tags
	} else {
		snapshot, profile, err := f.single(ctx, body)
		switch {
		case err != nil:
			return fail(resp, err)
		case profile == nil && req.Holds == domain.HoldsProfile, profile != nil && req.Holds == domain.HoldsSingle:
			return fail(resp, codeError(FailFormatChanged))
		case profile == nil:
			out.Holds, out.Single = domain.HoldsSingle, snapshot
		default:
			read, nestedResp, err := f.profileRead(ctx, client, *profile)
			switch {
			case err != nil && nestedResp != nil:
				return fail(nestedResp, err)
			case err != nil:
				return fail(resp, err)
			}
			out.Holds, out.Profile = domain.HoldsProfile, &read
		}
	}
	out.Outcome = fetch.Updated
	out.Next = domain.FeedFetch{CheckedAt: now, WorkedAt: now, UpdatedAt: now, RetryAfter: fetch.Floor(req.State.RetryAfter, now), Outcome: domain.OutcomeOK}
	if out.Holds != domain.HoldsProfile {
		out.Next.ETag, out.Next.LastModified = fetch.Validators(resp.Header)
	}
	return out
}

// readBundle reads, in one pass through a bundle, its catalog and each tag asked. A tag the bundle lacks,
// that takes no entry, or takes too many fails alone, and the rest take theirs; a bundle cut short or
// framed wrong anywhere fails them all.
func (f *Fetcher) readBundle(ctx context.Context, body io.Reader, tags []string) (domain.BundleKind, []TagInfo, map[string]ListRead, error) {
	file, err := f.spool(body)
	if err != nil {
		return "", nil, nil, err
	}
	defer file.Close()
	done, err := f.decoding(ctx)
	if err != nil {
		return "", nil, nil, err
	}
	defer done()
	shared := &inflight{}
	picks, collectors := map[string][]string{}, map[string]*collector{}
	for _, tag := range tags {
		picks[tag], collectors[tag] = []string{tag}, newCollector(ctx).sharing(shared)
	}
	counts := map[string]*TagInfo{}
	format, lacked, broken, err := collectGeoDat(ctx, file, picks, collectors, counts)
	switch {
	case err != nil:
		return "", nil, nil, err
	case format == "":
		return "", nil, nil, ErrNoEntries
	}
	out := map[string]ListRead{}
	for _, tag := range tags {
		switch {
		case slices.Contains(lacked, TagKey(tag)):
			out[tag] = ListRead{Failure: FailMissingTag, Missing: []string{TagKey(tag)}}
		case broken[tag] != nil:
			out[tag] = ListRead{Failure: readFailure(broken[tag])}
		default:
			list, err := collectors[tag].finish()
			if err != nil {
				out[tag] = ListRead{Failure: readFailure(err)}
				continue
			}
			out[tag] = ListRead{Snapshot: list}
		}
	}
	if err := ctx.Err(); err != nil {
		return "", nil, nil, err
	}
	return domain.BundleKind(format), catalogOf(counts), out, nil
}

// Counts is what one list gives.
type Counts struct {
	Domains, IPs int
	Skipped      domain.Skipped
}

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
// body text. Each attempt, direct or through an exit, reads it whole.
func (f *Fetcher) Inspect(ctx context.Context, location domain.Secret) (Inspection, fetch.FailureCode) {
	ctx, cancel := context.WithTimeout(ctx, FetchTimeout)
	defer cancel()
	return fetch.TryValue(ctx, f.client, func(ctx context.Context, client *http.Client) (Inspection, fetch.FailureCode) {
		return f.inspect(ctx, client, location)
	})
}

// inspect is one attempt of Inspect on client.
func (f *Fetcher) inspect(ctx context.Context, client *http.Client, location domain.Secret) (Inspection, fetch.FailureCode) {
	resp, code := f.get(ctx, client, location, domain.FeedFetch{})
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
		file, err := f.spool(body)
		if err != nil {
			return Inspection{}, readFailure(err)
		}
		defer file.Close()
		var bundle Bundle
		_, err = f.heavily(ctx, func() (Parsed, error) {
			var err error
			bundle, err = InspectGeoDat(ctx, file)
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
		found, err := f.inspectProfile(ctx, client, *profile)
		if err != nil {
			return Inspection{}, readFailure(err)
		}
		return Inspection{Format: FormatProfile, Profile: &found}, ""
	}
	return Inspection{Format: FormatSingle, Entries: Counts{Domains: len(snapshot.Domains), IPs: len(snapshot.IPs), Skipped: snapshot.Skipped}}, ""
}

// get asks client for location, with state's validators, and is the answer when it is a 200 or a 304.
// Its body is the caller's to close.
func (f *Fetcher) get(ctx context.Context, client *http.Client, location domain.Secret, state domain.FeedFetch) (*http.Response, fetch.FailureCode) {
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
	resp, err := client.Do(httpReq)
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
// its JSON or a deeplink that embeds it, whose buckets are read of it later. A compiled rule-set, known
// by its first bytes, is downloaded and then read and decoded through the heavy gate, so one waiting for
// it holds none of its body in memory. Any other body past MaxProfileBytes, which no profile is, is
// parsed through the gate once read.
func (f *Fetcher) single(ctx context.Context, body *bufio.Reader) (Parsed, *Profile, error) {
	head, _ := body.Peek(len(zstdMagic))
	if compiledHead(head) {
		file, err := f.spool(io.LimitReader(body, MaxRemoteBytes+1))
		if err != nil {
			return Parsed{}, nil, err
		}
		defer file.Close()
		p, err := f.heavily(ctx, func() (Parsed, error) { return readList(ctx, file) })
		return p, nil, err
	}
	raw, err := readAll(body)
	if err != nil {
		return Parsed{}, nil, err
	}
	var profile *Profile
	decode := func() (Parsed, error) {
		p, held, err := parseAny(ctx, raw, false, true)
		profile = held
		return p, err
	}
	var p Parsed
	if len(raw) > MaxProfileBytes {
		p, err = f.heavily(ctx, decode)
	} else if p, err = decode(); err == nil {
		err = ctx.Err()
	}
	if err != nil {
		return Parsed{}, nil, err
	}
	return p, profile, nil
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

// A rule source's own fetch failure codes, beside the ones every fetch has.
const (
	// A picked tag the bundle lacks, and lists the whole routing has no room for.
	FailMissingTag     fetch.FailureCode = "missing_tag"
	FailBudgetExceeded fetch.FailureCode = "budget_exceeded"
	// A rule source whose URL now holds another shape than it did: a bundle where one list was, or a
	// profile where a bundle was. What it held stays until the URL holds that again.
	FailFormatChanged fetch.FailureCode = "format_changed"
	// A Happ or INCY deeplink, whose lists are pinned, where a routing profile's URL belongs.
	FailDeeplinkNotSupported fetch.FailureCode = "deeplink_not_supported"
	// A download the gateway's disk didn't take.
	FailStorage fetch.FailureCode = "storage_fault"
)

// SliceFailure is why a stored slice stayed frozen on its last snapshot, beside fetch codes a tag
// read can return (missing_tag, no_usable_entries, too_many_entries).
type SliceFailure string

// A profile's cell its profile no longer holds, kept frozen while a rule refers to it.
const FailMissingUpstream SliceFailure = "missing_upstream"

// readFailure is the code for a body that wasn't read into a list: one the list's reader refused, one the
// disk didn't take, or the stream's own failure.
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
	case errors.As(err, new(*fs.PathError)):
		return FailStorage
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

func failed(prev domain.FeedFetch, resp *http.Response, code fetch.FailureCode, now time.Time) domain.FeedFetch {
	next := prev
	next.CheckedAt, next.Failure, next.Outcome, next.MissingTags = now, string(code), domain.OutcomeFailed, nil
	next.Failures, next.RetryAfter = fetch.Penalty(resp, prev.Failures, fetch.Floor(prev.RetryAfter, now), now)
	return next
}

// unchanged keeps each validator a 304 leaves out.
func unchanged(prev domain.FeedFetch, resp *http.Response, now time.Time) domain.FeedFetch {
	next := prev
	next.CheckedAt, next.WorkedAt, next.Failure, next.Failures, next.RetryAfter = now, now, "", 0, fetch.Floor(prev.RetryAfter, now)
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
