package rulelist

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"time"

	"sidegate/internal/catalogue"
	"sidegate/internal/domain"
)

// UserAgent is what every fetch sends. A list's host picks nothing by it.
const UserAgent = "sidegate"

// limits bound one fetch. Both sides of a body's decoding are bounded alike, since a list is plain text.
var limits = catalogue.Limits{CompressedBytes: MaxRemoteBytes, DecodedBytes: MaxRemoteBytes, Timeout: 30 * time.Second}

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

// Request is one fetch, built from the resolved secret and the last state.
type Request struct {
	Basis    Basis
	Location domain.Secret
	State    domain.RuleListFetchState
}

// Refresh is created only by Fetcher. Snapshot is set only when Outcome is catalogue.Updated. Next
// replaces the list's state when the controller commits.
type Refresh struct {
	Basis    Basis
	Outcome  catalogue.Outcome
	Snapshot domain.RuleListSnapshot
	Next     domain.RuleListFetchState
}

// Fetcher is safe for a fixed pool of workers. It holds no state of any list.
type Fetcher struct {
	client *http.Client
	now    func() time.Time
}

func NewFetcher() *Fetcher {
	return &Fetcher{client: catalogue.NewClient(limits), now: time.Now}
}

// Fetch never returns the location, a header, or body text in any outcome.
func (f *Fetcher) Fetch(ctx context.Context, req Request) Refresh {
	now := f.now()
	fail := func(resp *http.Response, code catalogue.FailureCode) Refresh {
		return Refresh{Basis: req.Basis, Outcome: catalogue.FetchFailed, Next: failed(req.State, resp, code, now)}
	}
	location, err := url.Parse(req.Location.Reveal())
	if err != nil || !catalogue.SourceURL(location) {
		return fail(nil, catalogue.FailInvalidLocation)
	}
	ctx, cancel := context.WithTimeout(ctx, limits.Timeout)
	defer cancel()
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodGet, location.String(), nil)
	if err != nil {
		return fail(nil, catalogue.FailInvalidLocation)
	}
	httpReq.Header.Set("User-Agent", UserAgent)
	httpReq.Header.Set("Accept", "*/*")
	httpReq.Header.Set("Accept-Encoding", "gzip")
	if req.State.ETag != "" {
		httpReq.Header.Set("If-None-Match", req.State.ETag)
	}
	if req.State.LastModified != "" {
		httpReq.Header.Set("If-Modified-Since", req.State.LastModified)
	}
	resp, err := f.client.Do(httpReq)
	if err != nil {
		return fail(nil, catalogue.TransportFailure(err))
	}
	defer resp.Body.Close()
	switch resp.StatusCode {
	case http.StatusOK:
	case http.StatusNotModified:
		if sent := resp.Request.Header; sent.Get("If-None-Match") == "" && sent.Get("If-Modified-Since") == "" {
			return fail(resp, catalogue.FailUnexpected304) // A redirect to another origin drops the validators.
		}
		return Refresh{Basis: req.Basis, Outcome: catalogue.Unchanged, Next: unchanged(req.State, resp, now)}
	default:
		return fail(resp, catalogue.HTTPFailure(resp.StatusCode))
	}
	body, code := catalogue.ReadBody(resp, limits.CompressedBytes, limits.DecodedBytes)
	if code != "" {
		return fail(resp, code)
	}
	snapshot, err := Parse(string(body), false)
	if err != nil {
		return fail(resp, parseFailure(err))
	}
	next := domain.RuleListFetchState{CheckedAt: now, UpdatedAt: now, RetryAfter: catalogue.Floor(req.State.RetryAfter, now)}
	next.ETag, next.LastModified = catalogue.Validators(resp.Header)
	return Refresh{Basis: req.Basis, Outcome: catalogue.Updated, Snapshot: snapshot, Next: next}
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
	case errors.Is(err, ErrTooManyEntries):
		return catalogue.FailTooManyEntries
	case errors.Is(err, ErrBinaryFormat):
		return catalogue.FailUnknownFormat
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
