package catalogue

import (
	"cmp"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"path"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"sidegate/internal/domain"
	"sidegate/internal/fetch"
)

// DefaultUserAgent is what a new source sends. Panels pick a format by User-Agent, and many answer
// a name they don't know with 404, so it names a client they serve.
const DefaultUserAgent = "Happ/3.0.0"

// FetchState is the catalogue's memory of one source's fetches: HTTP
// validators, consecutive failures, the provider's Retry-After floor, its refresh
// hint, and its current metadata. The fields are private. The controller persists
// the opaque encoding in the same state.db transaction as the lineage changes the
// fetch produced, so a crash can never keep a validator whose body was not applied.
// The zero value is a source that has never been fetched.
type FetchState struct {
	etag, lastModified string
	checkedAt          time.Time
	updatedAt          time.Time
	failures           uint32
	failure            fetch.FailureCode
	retryAfter         time.Time
	metadata           domain.ProviderMetadata
}

// Due is when a remote source should next be fetched. A paused source is due fetch.Never. A
// source never fetched is due at once. Otherwise it is the later of the
// Retry-After floor and the last check plus the interval on success, or the
// capped 1/5/15/60 minute step after failures. The interval is the owner's, else
// the provider hint, else fetch.DefaultRefresh, clamped to [fetch.MinRefresh, fetch.MaxRefresh].
// Jitter of up to 5% is keyed by the source ID, so Due is a pure function
// and a boot does not fetch every source at once.
func (s FetchState) Due(id domain.SourceID, source domain.Remote) time.Time {
	if source.Paused {
		return fetch.Never
	}
	if s.checkedAt.IsZero() {
		return s.retryAfter
	}
	return fetch.NextFetch(string(id), s.checkedAt, s.interval(source), s.failures, s.retryAfter)
}

func (s FetchState) interval(source domain.Remote) time.Duration {
	d := source.RefreshEvery
	if d <= 0 {
		d = s.metadata.SuggestedRefresh
	}
	if d <= 0 {
		d = fetch.DefaultRefresh
	}
	return min(max(d, fetch.MinRefresh), fetch.MaxRefresh)
}

// ManualDue is the earliest time a manual refresh may start: now, unless the
// provider's Retry-After deadline is later.
func (s FetchState) ManualDue(now time.Time) time.Time {
	if s.retryAfter.After(now) {
		return s.retryAfter
	}
	return now
}

// Unapplied is s, a fetch whose document the controller declined, folded onto prev: the
// check and the provider's word count, but the catalogue still holds what prev applied. The
// validators go, so the provider's next answer is read in full rather than a 304 that would
// keep the declined document out for good. location is the source's.
func (s FetchState) Unapplied(prev FetchState, location domain.Secret) FetchState {
	return FetchState{checkedAt: s.checkedAt, updatedAt: prev.updatedAt, retryAfter: s.retryAfter,
		metadata: mergeMetadata(prev.WithoutLocation(location).metadata, s.metadata)}
}

// WithoutLocation is s with no metadata that names a secret part of location, which an earlier release may
// have kept.
func (s FetchState) WithoutLocation(location domain.Secret) FetchState {
	u, err := url.Parse(location.Reveal())
	if err != nil {
		u = nil // Nothing was ever fetched from it.
	}
	s.metadata = withoutLocation(s.metadata, u)
	return s
}

// WithoutValidators is s with no ETag or Last-Modified: the provider gave them to a request that is
// no longer the one sent, as when the User-Agent changes. Everything else it remembers stays.
func (s FetchState) WithoutValidators() FetchState {
	s.etag, s.lastModified = "", ""
	return s
}

// Provider is the metadata from the last 200 or 304.
func (s FetchState) Provider() domain.ProviderMetadata { return s.metadata }

// Status is the display-safe part of the state.
type Status struct {
	CheckedAt, UpdatedAt time.Time
	Failures             uint32
	FailureCode          fetch.FailureCode
}

func (s FetchState) Status() Status {
	return Status{CheckedAt: s.checkedAt, UpdatedAt: s.updatedAt, Failures: s.failures, FailureCode: s.failure}
}

type fetchStateWire struct {
	ETag         string                  `json:"etag,omitempty"`
	LastModified string                  `json:"last_modified,omitempty"`
	CheckedAt    time.Time               `json:"checked_at"`
	UpdatedAt    time.Time               `json:"updated_at"`
	Failures     uint32                  `json:"failures,omitempty"`
	Failure      fetch.FailureCode       `json:"failure,omitempty"`
	RetryAfter   time.Time               `json:"retry_after"`
	Metadata     domain.ProviderMetadata `json:"metadata"`
}

func (s FetchState) MarshalBinary() ([]byte, error) {
	return json.Marshal(fetchStateWire{
		ETag: s.etag, LastModified: s.lastModified, CheckedAt: s.checkedAt, UpdatedAt: s.updatedAt,
		Failures: s.failures, Failure: s.failure, RetryAfter: s.retryAfter, Metadata: s.metadata,
	})
}

func (s *FetchState) UnmarshalBinary(data []byte) error {
	var w fetchStateWire
	if err := json.Unmarshal(data, &w); err != nil {
		return err
	}
	*s = FetchState{
		etag: w.ETag, lastModified: w.LastModified, checkedAt: w.CheckedAt, updatedAt: w.UpdatedAt,
		failures: w.Failures, failure: w.Failure, retryAfter: w.RetryAfter, metadata: w.Metadata,
	}
	return nil
}

// Basis is what a refresh was computed from. The controller drops a Refresh whose
// source was deleted or whose revision moved on while it was in flight.
type Basis struct {
	Source   domain.SourceID
	Revision domain.SourceRevision
}

// Request is one fetch, built from intent, resolved secrets, and the last state.
type Request struct {
	basis           Basis
	location        domain.Secret
	userAgent       string
	hwid            domain.Secret
	state           FetchState
	splitRealitySNI bool
}

func NewRequest(basis Basis, userAgent string, location, hwid domain.Secret, state FetchState) Request {
	return Request{
		basis:     basis,
		location:  location,
		userAgent: userAgent,
		hwid:      hwid,
		state:     state,
	}
}

// WithRealitySNI makes the subscription's Reality names distinguish servers for this read.
func (r Request) WithRealitySNI(split bool) Request {
	r.splitRealitySNI = split
	return r
}

func (r Request) Basis() Basis { return r.basis }

// Identity is whom the request asks as: its User-Agent, its location and the device ID it names.
func (r Request) Identity() (userAgent string, location, hwid domain.Secret) {
	return r.userAgent, r.location, r.hwid
}

// Refresh is created only by Fetcher. Document is set only when Outcome is
// fetch.Updated. Next replaces the source's FetchState when the controller commits.
type Refresh struct {
	Basis    Basis
	Outcome  fetch.Outcome
	Document Document
	Next     FetchState
}

// Fetcher is safe for a fixed pool of workers. It holds no per-source state.
type Fetcher struct {
	client    *fetch.Client
	limits    Limits
	countries *countryResolver
	now       func() time.Time
}

// NewFetcher fails only on an invalid country rule. A fetch the direct WAN gets no answer to falls back
// through exits, nil for none.
func NewFetcher(limits Limits, countries CountryPolicy, exits fetch.Exits) (*Fetcher, error) {
	resolver, err := newCountryResolver(countries)
	if err != nil {
		return nil, err
	}
	limits = limits.withDefaults()
	return &Fetcher{client: fetch.NewClient(limits.Redirects, limits.Timeout, exits), limits: limits, countries: resolver, now: time.Now}, nil
}

// Fetch never returns the location, a header, or body text in any outcome. Each attempt, direct or
// through an exit, folds its answer into the state the request carried, so one Fetch counts one failure.
func (f *Fetcher) Fetch(ctx context.Context, req Request) Refresh {
	now := f.now()
	location, err := url.Parse(req.location.Reveal())
	if err != nil || !fetch.SourceURL(location) {
		return Refresh{Basis: req.basis, Outcome: fetch.FetchFailed, Next: advance(req.state, nil, location, fetch.FailInvalidLocation, now)}
	}
	ctx, cancel := context.WithTimeout(ctx, f.limits.Timeout)
	defer cancel()
	out, _ := fetch.TryValue(ctx, f.client, func(ctx context.Context, client *http.Client) (Refresh, fetch.FailureCode) {
		return f.attempt(ctx, client, req, location, now)
	})
	return out
}

// attempt is one request of a Fetch on client, and its failure code.
func (f *Fetcher) attempt(ctx context.Context, client *http.Client, req Request, location *url.URL, now time.Time) (Refresh, fetch.FailureCode) {
	out := Refresh{Basis: req.basis}
	fail := func(resp *http.Response, code fetch.FailureCode) (Refresh, fetch.FailureCode) {
		out.Outcome, out.Next = fetch.FetchFailed, advance(req.state, resp, location, code, now)
		return out, code
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodGet, location.String(), nil)
	if err != nil {
		return fail(nil, fetch.FailInvalidLocation)
	}
	httpReq.Header.Set("User-Agent", orDefault(req.userAgent, DefaultUserAgent))
	httpReq.Header.Set("Accept", "*/*")
	httpReq.Header.Set("Accept-Encoding", "gzip")
	if !req.hwid.IsZero() {
		httpReq.Header.Set("X-Hwid", req.hwid.Reveal())
		httpReq.Header.Set("X-Device-Os", "Linux")
		httpReq.Header.Set("X-Device-Model", "sidegate")
	}
	if req.state.etag != "" {
		httpReq.Header.Set("If-None-Match", req.state.etag)
	}
	if req.state.lastModified != "" {
		httpReq.Header.Set("If-Modified-Since", req.state.lastModified)
	}
	resp, err := client.Do(httpReq)
	if err != nil {
		return fail(nil, fetch.TransportFailure(err))
	}
	defer resp.Body.Close()
	switch resp.StatusCode {
	case http.StatusOK:
	case http.StatusNotModified:
		if sent := resp.Request.Header; sent.Get("If-None-Match") == "" && sent.Get("If-Modified-Since") == "" {
			return fail(resp, fetch.FailUnexpected304) // A redirect to another origin drops the validators.
		}
		out.Outcome, out.Next = fetch.Unchanged, advance(req.state, resp, location, "", now)
		return out, ""
	default:
		return fail(resp, fetch.HTTPFailure(resp.StatusCode))
	}
	body, code := fetch.ReadBody(resp, f.limits.CompressedBytes, f.limits.DecodedBytes)
	if code != "" {
		return fail(resp, code)
	}
	doc, err := parse(body, Detect, f.limits, f.countries, parseOptions{splitRealitySNI: req.splitRealitySNI})
	if err != nil {
		return fail(resp, parseFailure(err))
	}
	out.Outcome, out.Document, out.Next = fetch.Updated, doc, advance(req.state, resp, location, "", now)
	return out, ""
}

// ParseText applies the fetcher's limits and country rules to pasted text, so both
// origins produce the same Document, and as ParsePasted gives each entry its Raw.
func (f *Fetcher) ParseText(text string) (Document, error) {
	return parse([]byte(text), Detect, f.limits, f.countries, parseOptions{pasted: true})
}

func parseFailure(err error) fetch.FailureCode {
	switch {
	case errors.Is(err, ErrTooLarge):
		return fetch.FailTooLarge
	case errors.Is(err, ErrTooManyEntries):
		return fetch.FailTooManyEntries
	case errors.Is(err, ErrNoUsableEntries):
		return fetch.FailNoUsableEntries
	case errors.Is(err, ErrUnknownFormat):
		return fetch.FailUnknownFormat
	}
	return fetch.FailMalformed
}

// webURL is a link a provider's header may carry, which the page only shows.
func webURL(u *url.URL) bool {
	return (u.Scheme == "http" || u.Scheme == "https") && u.Host != "" && u.User == nil
}

// advance folds one response into the state. 304 is success and keeps prior
// validators and metadata for fields the response omits; a validated 200 replaces
// them, and absent fields clear the old value. Failures keep the last good
// metadata and bump the failure count, though a 200 whose body is refused still
// merges its headers as a 304 would: a provider that ended the subscription says so
// there. 429/503 Retry-After, including the date
// form, sets a floor that normal cadence never shortens. 401/403/404 jump to the
// last backoff step. Userinfo upload/download/total/expire, refill date,
// profile-update-interval (hours), plain or base64 title, announcement, support
// and profile URLs are bounded and optional. Provider links are display text,
// never executable downloads or probe targets.
func advance(prev FetchState, resp *http.Response, location *url.URL, failure fetch.FailureCode, now time.Time) FetchState {
	next := prev
	next.metadata = withoutLocation(prev.metadata, location) // An earlier release may have kept what this one hides.
	next.checkedAt, next.retryAfter = now, fetch.Floor(prev.retryAfter, now)
	if failure != "" {
		next.failure = failure
		next.failures, next.retryAfter = fetch.Penalty(resp, prev.failures, next.retryAfter, now)
		if resp != nil && resp.StatusCode == http.StatusOK {
			next.metadata = mergeMetadata(next.metadata, providerMetadata(resp.Header, now, location))
		}
		return next
	}
	next.failures, next.failure = 0, ""
	meta := providerMetadata(resp.Header, now, location)
	etag, lastModified := fetch.Validators(resp.Header)
	if resp.StatusCode == http.StatusNotModified {
		next.etag, next.lastModified = orDefault(etag, prev.etag), orDefault(lastModified, prev.lastModified)
		next.metadata = mergeMetadata(next.metadata, meta)
		return next
	}
	next.updatedAt = now
	next.etag, next.lastModified, next.metadata = etag, lastModified, meta
	return next
}

const (
	maxTitle        = 256
	maxAnnouncement = 4096
	maxURL          = 2048
)

// withoutLocation is meta with nothing that names the location's secret part. A panel may
// send the source's own URL as its web page, and metadata reaches the page, which the
// location must not.
func withoutLocation(meta domain.ProviderMetadata, location *url.URL) domain.ProviderMetadata {
	for _, text := range []*string{&meta.Title, &meta.Announcement, &meta.SupportURL, &meta.ProfileURL} {
		if namesLocation(*text, location) {
			*text = ""
		}
	}
	return meta
}

// providerMetadata reads what the provider says about itself.
func providerMetadata(h http.Header, now time.Time, location *url.URL) domain.ProviderMetadata {
	meta := withoutLocation(domain.ProviderMetadata{
		Title:        headerText(h.Get("Profile-Title"), maxTitle),
		Announcement: headerText(cmp.Or(h.Get("Profile-Announce"), h.Get("Announce")), maxAnnouncement),
		SupportURL:   headerURL(h.Get("Support-Url")),
		ProfileURL:   headerURL(h.Get("Profile-Web-Page-Url")),
	}, location)
	if hours, err := strconv.ParseUint(strings.TrimSpace(h.Get("Profile-Update-Interval")), 10, 16); err == nil && hours > 0 {
		meta.SuggestedRefresh = min(time.Duration(hours)*time.Hour, fetch.MaxRefresh)
	}
	if info := boundedHeader(h.Get("Subscription-Userinfo"), 2048); info != "" {
		meta.Quota.Upload = userinfoValue(info, "upload", false)
		meta.Quota.Download = userinfoValue(info, "download", false)
		meta.Quota.Limit = userinfoValue(info, "total", false)
		if expire := userinfoValue(info, "expire", true); expire != nil {
			meta.Quota.Expires = unixTime(*expire)
		}
	}
	if refill, err := strconv.ParseUint(strings.TrimSpace(h.Get("Subscription-Refill-Date")), 10, 63); err == nil && refill > 0 {
		meta.Quota.Refills = unixTime(refill)
	}
	if meta.Quota.Upload != nil || meta.Quota.Download != nil || meta.Quota.Limit != nil ||
		meta.Quota.Expires != nil || meta.Quota.Refills != nil {
		meta.Quota.ObservedAt = now
	}
	return meta
}

// namesLocation reports whether v contains a part of a source's location that may
// grant access: its address, its query or a pair of it, or a credential anywhere in either.
func namesLocation(v string, location *url.URL) bool {
	if v == "" || location == nil {
		return false
	}
	secrets := []string{location.RawQuery}
	credentials := func(parts ...string) {
		for _, part := range parts {
			if credentialLike(part) {
				secrets = append(secrets, part)
			}
		}
	}
	if strings.Trim(location.Path, "/") != "" {
		secrets = append(secrets, location.Host+location.Path)
	}
	for segment := range strings.SplitSeq(location.Path, "/") {
		credentials(segment, strings.TrimSuffix(segment, path.Ext(segment)))
	}
	for pair := range strings.SplitSeq(location.RawQuery, "&") {
		key, value, _ := strings.Cut(pair, "=")
		if value == "" {
			continue
		}
		secrets = append(secrets, pair)
		if credentialKey(unescape(url.QueryUnescape, key)) {
			secrets = append(secrets, value, unescape(url.QueryUnescape, value), unescape(url.PathUnescape, value))
		}
	}
	for key, values := range location.Query() {
		credentials(key) // Which may itself be the token.
		credentials(values...)
	}
	unescaped := unescape(url.PathUnescape, v)
	return slices.ContainsFunc(secrets, func(secret string) bool {
		return names(v, secret) || names(unescaped, secret)
	})
}

// unescape is v read by one of net/url's unescapers, or as it stands when it isn't escaped as that expects.
func unescape(by func(string) (string, error), v string) string {
	if out, err := by(v); err == nil {
		return out
	}
	return v
}

// names reports whether text contains secret, which one too short to be unmistakable
// does only as a word of its own.
func names(text, secret string) bool {
	if secret == "" || len(secret) >= 8 {
		return secret != "" && strings.Contains(text, secret)
	}
	inWord := func(r rune, _ int) bool { return unicode.IsLetter(r) || unicode.IsDigit(r) }
	for at := 0; ; at++ {
		next := strings.Index(text[at:], secret)
		if next < 0 {
			return false
		}
		at += next
		if !inWord(utf8.DecodeLastRuneInString(text[:at])) && !inWord(utf8.DecodeRuneInString(text[at+len(secret):])) {
			return true
		}
	}
}

// panelWords are what panels call their routes, their queries' names and values and the
// clients they write for, which a provider's text may well say too.
var panelWords = func() map[string]bool {
	words := map[string]bool{}
	for word := range strings.FieldsSeq(`
		access account admin android api app apps auth base64 basic box clash clashmeta client clients code common
		conf config configs core dashboard data default desktop device direct download downloads expire expires export
		feed file files flag flclash format free general get global happ hash help hiddify home hysteria hysteria2
		import incy index info ios json karing lang language link links linux list lists loon macos main meta mihomo
		mine mobile name nekobox nekoray node nodes outline page pages panel password plain premium private profile
		profiles proxies proxy public quantumult raw reality remote route router routes rule rules secret server
		servers service shadowrocket shadowsocks share sign signature sing singbox source sources stash streisand sub
		subs subscribe subscriber subscribers subscription subscriptions surfboard surge target template text throne
		time timestamp token trial trojan tuic tunnel type uri url user users uuid v2ray v2rayn v2rayng v2raytun
		version vless vmess vpn web windows wireguard xray xui yaml`) {
		words[word] = true
	}
	return words
}()

var credentialKeys = map[string]bool{
	"apikey": true, "auth": true, "authorization": true, "code": true, "credential": true, "credentials": true,
	"hash": true, "jwt": true, "key": true, "pass": true, "passwd": true, "password": true, "pwd": true,
	"secret": true, "sig": true, "sign": true, "signature": true, "sub": true, "token": true, "uuid": true,
}

// credentialKey says a query parameter's name calls its value a credential, which it then is however short
// it is or ordinary its words: token, access_token, accessToken, token[].
func credentialKey(key string) bool {
	key = strings.ToLower(key)
	pieces := strings.FieldsFunc(key, func(r rune) bool { return !unicode.IsLetter(r) && !unicode.IsDigit(r) })
	return slices.ContainsFunc(pieces, func(piece string) bool { return credentialKeys[piece] }) ||
		slices.ContainsFunc([]string{"token", "key", "secret", "password", "uuid"}, func(end string) bool { return strings.HasSuffix(key, end) })
}

// credentialLike says part of a URL may be a credential: anything long enough for one that
// isn't made of panelWords.
func credentialLike(part string) bool {
	if utf8.RuneCountInString(part) < 4 {
		return false
	}
	pieces := strings.FieldsFunc(strings.ToLower(part), func(r rune) bool { return strings.ContainsRune("-_. ", r) })
	return len(pieces) == 0 || slices.ContainsFunc(pieces, func(piece string) bool { return !panelWords[piece] })
}

// mergeMetadata keeps every field a 304, or a refused 200, left out.
func mergeMetadata(prev, next domain.ProviderMetadata) domain.ProviderMetadata {
	out := prev
	for _, f := range []struct {
		dst *string
		src string
	}{
		{&out.Title, next.Title}, {&out.Announcement, next.Announcement},
		{&out.SupportURL, next.SupportURL}, {&out.ProfileURL, next.ProfileURL},
	} {
		if f.src != "" {
			*f.dst = f.src
		}
	}
	if next.SuggestedRefresh > 0 {
		out.SuggestedRefresh = next.SuggestedRefresh
	}
	if !next.Quota.ObservedAt.IsZero() {
		out.Quota = next.Quota
	}
	return out
}

// lastStorable is the last second time.Time can encode: RFC 3339 has four-digit years.
var lastStorable = time.Date(9999, time.December, 31, 23, 59, 59, 0, time.UTC).Unix()

// unixTime reads an optional provider date, and drops one FetchState could not
// persist.
func unixTime(seconds uint64) *time.Time {
	if seconds > uint64(lastStorable) {
		return nil
	}
	t := time.Unix(int64(seconds), 0).UTC()
	return &t
}

// maxSafeCount is the largest count the page reads exactly, JavaScript's Number.MAX_SAFE_INTEGER.
// Panels send a larger one for unlimited.
const maxSafeCount = 1<<53 - 1

func safeCount(n *uint64) *uint64 {
	if n == nil || *n <= maxSafeCount {
		return n
	}
	return new(uint64(maxSafeCount))
}

// userinfoValue reads one key of "upload=1; download=2; total=3; expire=4", clamped to maxSafeCount.
// Zero is a value except for total and expire, where panels use it for none.
func userinfoValue(info, key string, zeroIsNone bool) *uint64 {
	for part := range strings.SplitSeq(info, ";") {
		k, v, ok := strings.Cut(part, "=")
		if !ok || !strings.EqualFold(strings.TrimSpace(k), key) {
			continue
		}
		n, err := strconv.ParseUint(strings.TrimSpace(v), 10, 64)
		if err != nil || (zeroIsNone && n == 0) {
			return nil
		}
		return safeCount(&n)
	}
	return nil
}

func boundedHeader(v string, limit int) string {
	v = strings.TrimSpace(v)
	if len(v) > limit {
		return ""
	}
	return v
}

// headerText decodes a "base64:" value or a percent-encoded one, and keeps it
// only if it is printable text within limit runes.
func headerText(v string, limit int) string {
	v = boundedHeader(v, limit*4)
	if len(v) >= len("base64:") && strings.EqualFold(v[:len("base64:")], "base64:") {
		encoded := v[len("base64:"):]
		decoded, err := base64.StdEncoding.DecodeString(encoded)
		if err != nil {
			decoded, err = base64.URLEncoding.DecodeString(encoded)
		}
		if err != nil {
			return ""
		}
		v = string(decoded)
	} else if unescaped, err := url.PathUnescape(v); err == nil {
		v = unescaped
	}
	v = strings.TrimSpace(strings.Trim(v, `"`))
	if v == "" || len([]rune(v)) > limit || strings.ContainsFunc(v, func(r rune) bool {
		return r == unicode.ReplacementChar || (unicode.IsControl(r) && r != '\n')
	}) {
		return ""
	}
	return v
}

func headerURL(v string) string {
	v = boundedHeader(v, maxURL)
	u, err := url.Parse(v)
	if err != nil || !webURL(u) {
		return ""
	}
	return u.String()
}
