// Package fetch is how the gateway reads a remote URL, whatever the URL holds: an HTTPS client that
// reaches only public addresses, over the direct WAN or, when that gets no answer, through a working
// server (via.go), bodies read within bounds on each side of their decoding, the safe codes a failed
// fetch is known by, and the cadence and backoff of the next fetch.
package fetch

import (
	"compress/flate"
	"compress/gzip"
	"context"
	"errors"
	"hash/fnv"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"time"
)

const (
	MinRefresh     = 15 * time.Minute
	MaxRefresh     = 7 * 24 * time.Hour
	DefaultRefresh = 6 * time.Hour

	// DefaultRedirects is how many redirects a fetch follows.
	DefaultRedirects = 5
)

// Never is the deadline of a paused source.
var Never = time.Date(9999, time.December, 31, 0, 0, 0, 0, time.UTC)

var backoffSteps = []time.Duration{time.Minute, 5 * time.Minute, 15 * time.Minute, time.Hour}

// NextFetch is when to fetch again after a fetch at checkedAt: an interval later, or after failures the
// capped 1/5/15/60 minute step, and never before the Retry-After floor. Jitter of up to 5% is keyed by
// id.
func NextFetch(id string, checkedAt time.Time, every time.Duration, failures uint32, retryAfter time.Time) time.Time {
	if failures > 0 {
		every = min(backoffSteps[min(int(failures), len(backoffSteps))-1], every)
	}
	due := checkedAt.Add(every + jitter(id, every))
	if retryAfter.After(due) {
		return retryAfter
	}
	return due
}

func jitter(id string, d time.Duration) time.Duration {
	h := fnv.New64a()
	h.Write([]byte(id))
	return time.Duration(h.Sum64()%1001) * (d / 20) / 1000
}

type Outcome uint8

const (
	Updated Outcome = iota + 1
	Unchanged
	FetchFailed
)

// FailureCode is why a fetch failed: one of the constants below, HTTPFailure's, or one a reader of
// the body declares for its own format. It is a safe code, never a URL, header, or body snippet. The
// page has words for each constant.
type FailureCode string

const (
	FailInvalidLocation  FailureCode = "invalid_location"
	FailAddressBlocked   FailureCode = "address_blocked"
	FailTooManyRedirects FailureCode = "too_many_redirects"
	FailRedirectRefused  FailureCode = "redirect_refused"
	FailTimeout          FailureCode = "timeout"
	FailNetwork          FailureCode = "network"
	FailTooLarge         FailureCode = "too_large"
	FailBadEncoding      FailureCode = "bad_encoding"
	FailUnexpected304    FailureCode = "unexpected_304"
	FailMalformed        FailureCode = "malformed"
	FailUnknownFormat    FailureCode = "unknown_format"
	FailTooManyEntries   FailureCode = "too_many_entries"
	FailNoUsableEntries  FailureCode = "no_usable_entries"
)

// HTTPFailure is the code for an answer with a status other than 200 or 304.
func HTTPFailure(status int) FailureCode { return FailureCode("http_" + strconv.Itoa(status)) }

// ErrTooLarge is a read of an OpenBody stream past one of its bounds.
var ErrTooLarge = errors.New("fetch: body exceeds the size limit")

var (
	errAddressBlocked   = errors.New(string(FailAddressBlocked))
	errTooManyRedirects = errors.New(string(FailTooManyRedirects))
	errRedirectRefused  = errors.New(string(FailRedirectRefused))
)

// deviceHeaders identify this gateway to panels that limit devices (Remnawave
// HWID). Each source has its own device ID.
var deviceHeaders = []string{"X-Hwid", "X-Device-Os", "X-Device-Model"}

// web reaches only public addresses, over HTTPS, through at most redirects redirects.
type web struct {
	resolver  *net.Resolver
	allow     func(netip.Addr) bool
	redirects int
}

func (w *web) client(timeout time.Duration) *http.Client {
	return &http.Client{
		Transport: &http.Transport{
			Proxy:                 nil, // Environment proxies are never inherited.
			DialContext:           w.dial,
			TLSHandshakeTimeout:   10 * time.Second,
			ResponseHeaderTimeout: timeout,
			DisableCompression:    true,
			ForceAttemptHTTP2:     true,
			MaxIdleConns:          4,
			IdleConnTimeout:       30 * time.Second,
		},
		CheckRedirect: w.checkRedirect,
	}
}

// ReadBody reads a body whose encoding is none or gzip, within a bound on each side of the decoding.
func ReadBody(resp *http.Response, compressed, decoded int64) ([]byte, FailureCode) {
	r, code := OpenBody(resp, compressed, decoded)
	if code != "" {
		return nil, code
	}
	body, err := io.ReadAll(r)
	if err != nil {
		return nil, BodyFailure(err)
	}
	return body, ""
}

// OpenBody is a body whose encoding is none or gzip as a stream, within a bound on each side of the
// decoding: a read past either fails with ErrTooLarge, which BodyFailure names.
func OpenBody(resp *http.Response, compressed, decoded int64) (io.Reader, FailureCode) {
	if resp.ContentLength > compressed {
		return nil, FailTooLarge
	}
	var r io.Reader = &capReader{r: wireReader{resp.Body}, left: compressed}
	switch strings.ToLower(strings.TrimSpace(resp.Header.Get("Content-Encoding"))) {
	case "", "identity":
	case "gzip":
		gz, err := gzip.NewReader(r)
		if errors.As(err, new(wireError)) {
			return nil, TransportFailure(err) // The wire cut the gzip header short.
		}
		if err != nil {
			return nil, FailBadEncoding
		}
		r = gz
	default:
		return nil, FailBadEncoding
	}
	return &capReader{r: r, left: decoded}, ""
}

// BodyFailure is the code for a read of an OpenBody stream that failed. A body the wire cut short, its
// connection closed before its length, is the network's; a gzip stream that its bytes themselves break,
// in a body that came whole, is the host's bad encoding.
func BodyFailure(err error) FailureCode {
	switch {
	case errors.Is(err, ErrTooLarge):
		return FailTooLarge
	case errors.As(err, new(wireError)):
		return TransportFailure(err)
	case errors.Is(err, gzip.ErrHeader), errors.Is(err, gzip.ErrChecksum), errors.Is(err, io.ErrUnexpectedEOF),
		errors.As(err, new(flate.CorruptInputError)):
		return FailBadEncoding
	}
	return TransportFailure(err)
}

// wireReader is an answer's body as the wire gave it: any failure but its clean end is a wireError.
type wireReader struct{ r io.Reader }

func (w wireReader) Read(p []byte) (int, error) {
	n, err := w.r.Read(p)
	if err != nil && err != io.EOF {
		err = wireError{err}
	}
	return n, err
}

// wireError is a read of an answer's body that the connection failed, as a close before its length.
type wireError struct{ err error }

func (e wireError) Error() string { return e.err.Error() }
func (e wireError) Unwrap() error { return e.err }

// IsWireError says err came from the connection beneath an OpenBody stream, not from the bytes inside.
func IsWireError(err error) bool { return errors.As(err, new(wireError)) }

// capReader fails with ErrTooLarge instead of truncating.
type capReader struct {
	r    io.Reader
	left int64
}

func (c *capReader) Read(p []byte) (int, error) {
	if c.left < 0 {
		return 0, ErrTooLarge
	}
	if int64(len(p)) > c.left+1 {
		p = p[:c.left+1]
	}
	n, err := c.r.Read(p)
	c.left -= int64(n)
	if c.left < 0 {
		return n, ErrTooLarge
	}
	return n, err
}

// TransportFailure is the code for a request that got no answer.
func TransportFailure(err error) FailureCode {
	switch {
	case errors.Is(err, errAddressBlocked):
		return FailAddressBlocked
	case errors.Is(err, errTooManyRedirects):
		return FailTooManyRedirects
	case errors.Is(err, errRedirectRefused):
		return FailRedirectRefused
	case errors.Is(err, context.DeadlineExceeded), errors.Is(err, context.Canceled):
		return FailTimeout
	}
	var timeout interface{ Timeout() bool }
	if errors.As(err, &timeout) && timeout.Timeout() {
		return FailTimeout
	}
	return FailNetwork
}

// SourceURL is a location a client asks. Plain HTTP would hand the source's token, and
// the servers it lists, to anyone on the path.
func SourceURL(u *url.URL) bool {
	return u.Scheme == "https" && u.Host != "" && u.User == nil
}

// checkRedirect allows a bounded chain of redirects that stay on HTTPS. Every hop drops the
// Referer net/http sets, which would carry the secret location's path and query. Leaving the
// origin drops device headers and validators, which belong to the first origin only.
func (w *web) checkRedirect(req *http.Request, via []*http.Request) error {
	req.Header.Del("Referer")
	if len(via) > w.redirects {
		return errTooManyRedirects
	}
	first := via[0].URL
	if !SourceURL(req.URL) {
		return errRedirectRefused
	}
	if req.URL.Scheme != first.Scheme || req.URL.Host != first.Host {
		for _, h := range append(deviceHeaders, "If-None-Match", "If-Modified-Since") {
			req.Header.Del(h)
		}
	}
	return nil
}

// dial resolves once, refuses the whole name if any address is not public, and
// connects to the checked address, so a second lookup cannot rebind it.
func (w *web) dial(ctx context.Context, network, address string) (net.Conn, error) {
	host, portText, err := net.SplitHostPort(address)
	if err != nil {
		return nil, err
	}
	port, err := strconv.ParseUint(portText, 10, 16)
	if err != nil {
		return nil, err
	}
	var addrs []netip.Addr
	if ip, err := netip.ParseAddr(host); err == nil {
		addrs = []netip.Addr{ip}
	} else if addrs, err = w.resolver.LookupNetIP(ctx, "ip", host); err != nil {
		return nil, err
	}
	if len(addrs) == 0 {
		return nil, errAddressBlocked
	}
	for _, a := range addrs {
		if !w.allow(a.Unmap()) {
			return nil, errAddressBlocked
		}
	}
	var d net.Dialer
	var lastErr error
	for _, a := range addrs {
		conn, err := d.DialContext(ctx, network, netip.AddrPortFrom(a.Unmap(), uint16(port)).String())
		if err == nil {
			return conn, nil
		}
		lastErr = err
	}
	return nil, lastErr
}

var nonPublic = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),
	netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("192.0.0.0/24"),
	netip.MustParsePrefix("192.0.2.0/24"),
	netip.MustParsePrefix("198.18.0.0/15"),
	netip.MustParsePrefix("198.51.100.0/24"),
	netip.MustParsePrefix("203.0.113.0/24"),
	netip.MustParsePrefix("240.0.0.0/4"),
	netip.MustParsePrefix("64:ff9b:1::/48"),
	netip.MustParsePrefix("100::/64"),
	netip.MustParsePrefix("2001:db8::/32"),
}

var (
	nat64     = netip.MustParsePrefix("64:ff9b::/96")
	sixToFour = netip.MustParsePrefix("2002::/16")
	teredo    = netip.MustParsePrefix("2001::/32")
)

// publicAddr refuses loopback, private, link-local (including cloud metadata),
// multicast, CGNAT, documentation, and reserved ranges. An IPv6 address that
// carries an IPv4 destination (NAT64, 6to4, Teredo) is judged by that IPv4.
func publicAddr(a netip.Addr) bool {
	if !a.IsValid() || a.IsLoopback() || a.IsPrivate() || a.IsUnspecified() || a.IsLinkLocalUnicast() ||
		a.IsLinkLocalMulticast() || a.IsInterfaceLocalMulticast() || a.IsMulticast() {
		return false
	}
	for _, p := range nonPublic {
		if p.Contains(a) {
			return false
		}
	}
	b := a.As16()
	switch {
	case nat64.Contains(a):
		return publicAddr(netip.AddrFrom4([4]byte(b[12:16])))
	case sixToFour.Contains(a):
		return publicAddr(netip.AddrFrom4([4]byte(b[2:6])))
	case teredo.Contains(a):
		return publicAddr(netip.AddrFrom4([4]byte{^b[12], ^b[13], ^b[14], ^b[15]})) // The client address, inverted.
	}
	return true
}

// Floor is a Retry-After floor while it lies ahead, and none once it has passed.
func Floor(at, now time.Time) time.Time {
	if !at.After(now) {
		return time.Time{}
	}
	return at
}

// Penalty is the failure count and the Retry-After floor after one more failure. resp is nil when there
// was no answer. 429/503 Retry-After, including the date form, sets a floor that normal cadence never
// shortens. 401/403/404 jump to the last backoff step.
func Penalty(resp *http.Response, failures uint32, floor, now time.Time) (uint32, time.Time) {
	failures = min(failures, 1<<16) + 1
	if resp == nil {
		return failures, floor
	}
	switch resp.StatusCode {
	case http.StatusTooManyRequests, http.StatusServiceUnavailable:
		if at, ok := retryAfter(resp.Header, now); ok && at.After(floor) {
			floor = at
		}
	case http.StatusUnauthorized, http.StatusForbidden, http.StatusNotFound:
		failures = max(failures, uint32(len(backoffSteps)))
	}
	return failures, floor
}

// Validators are an answer's ETag and Last-Modified, empty when absent or too long to keep.
func Validators(h http.Header) (etag, lastModified string) {
	return boundedHeader(h.Get("ETag"), 1024), boundedHeader(h.Get("Last-Modified"), 64)
}

// retryAfter reads the header of that name, a delay in seconds or a date, no later than MaxRefresh.
func retryAfter(h http.Header, now time.Time) (time.Time, bool) {
	value := strings.TrimSpace(h.Get("Retry-After"))
	var at time.Time
	if seconds, err := strconv.ParseUint(value, 10, 32); err == nil {
		at = now.Add(time.Duration(seconds) * time.Second)
	} else if t, err := http.ParseTime(value); err == nil {
		at = t
	} else {
		return time.Time{}, false
	}
	if limit := now.Add(MaxRefresh); at.After(limit) {
		at = limit
	}
	return at, true
}

func boundedHeader(v string, limit int) string {
	v = strings.TrimSpace(v)
	if len(v) > limit {
		return ""
	}
	return v
}
