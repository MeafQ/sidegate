package fetch

import (
	"context"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/netip"
	"slices"
	"strings"
	"time"
)

// Dial opens a stream to address through one exit, a server the gateway's core reaches. address is
// host:port unresolved, so the name resolves at the exit.
type Dial func(ctx context.Context, network, address string) (net.Conn, error)

// Exit is one server a fetch may fall back through.
type Exit struct {
	Dial Dial
	// Unanswered hears that a fetch got no answer through the exit, though the exit was given its time
	// and refused nothing, while a later exit got the host's answer, so the host was there to answer.
	// Whoever chose it can ask it again and choose another meanwhile. Nil hears nothing.
	Unanswered func()
}

// Exits lists the exits a fetch may fall back through, best first. Nil, or none, leaves a fetch on the
// direct WAN alone.
type Exits func() []Exit

// MaxExits is how many exits one fetch falls back through, and so how many are worth choosing.
const MaxExits = 2

const (
	// directHead and exitHead cap the wait for an answer's headers, across every redirect, on the direct
	// WAN and on an exit, while exits stand by. Each takes no more than its share of the time left.
	directHead = 12 * time.Second
	exitHead   = 15 * time.Second
	// stallAfter is how long a read of a body may wait for its next byte while exits stand by.
	stallAfter = 15 * time.Second
)

// Client fetches over the direct WAN and, when that gets no answer, through up to two exits. An exit's
// client shares the direct one's TLS roots and redirect rule, and reaches only public hosts.
type Client struct {
	direct                      *http.Client
	exits                       Exits
	directHead, exitHead, stall time.Duration
}

// NewClient is the client every remote URL is fetched with. It follows at most redirects redirects,
// DefaultRedirects when zero, waits at most timeout for an answer's headers, and falls back through
// exits.
func NewClient(redirects int, timeout time.Duration, exits Exits) *Client {
	if redirects <= 0 {
		redirects = DefaultRedirects
	}
	return Over((&web{resolver: net.DefaultResolver, allow: publicAddr, redirects: redirects}).client(timeout), exits)
}

// Over is a Client whose direct path is direct.
func Over(direct *http.Client, exits Exits) *Client {
	return &Client{direct: direct, exits: exits, directHead: directHead, exitHead: exitHead, stall: stallAfter}
}

// Direct is the client of the direct WAN.
func (c *Client) Direct() *http.Client { return c.direct }

// HasExits says a fetch may fall back through an exit now.
func (c *Client) HasExits() bool { return c.exits != nil && len(c.exits()) > 0 }

// Unanswered says a fetch that failed with code heard nothing from the host: no connection, no TLS, no
// headers in time, or a body that stopped. A refusal of the host's own, any status, or a body the
// reader refused is an answer.
func Unanswered(code FailureCode) bool {
	switch code {
	case FailNetwork, FailTimeout, FailAddressBlocked:
		return true
	}
	return false
}

// Try runs attempt over the direct WAN and, while it goes unanswered and ctx lives, through each exit
// in turn. The first answer is the fetch's, an exit's 4xx too. When no exit answers either, the direct
// attempt's code is. An exit that got no answer though it refused nothing and the fetch's time lasted
// tells its Unanswered once a later exit gets an answer: a host that answered no path at all may be the
// one that is down, which says nothing of the exits. With no exits it runs attempt once, on ctx alone.
// attempt closes what it opens.
func (c *Client) Try(ctx context.Context, attempt func(context.Context, *http.Client) FailureCode) FailureCode {
	if !c.HasExits() {
		return attempt(ctx, c.direct)
	}
	code := c.run(ctx, c.direct, share(ctx, c.directHead, 2, 5), nil, attempt)
	if !Unanswered(code) || ctx.Err() != nil {
		return code
	}
	exits := c.exits()
	var silent []Exit
	for i, exit := range exits[:min(len(exits), MaxExits)] {
		head := share(ctx, c.exitHead, 1, 2)
		var refused bool
		got := c.run(ctx, c.exitClient(exit.Dial, head), head, &refused, attempt)
		if !Unanswered(got) {
			log.Printf("fetch: no answer on the direct WAN (%s), so exit %d was asked: %s", code, i+1, orOK(got))
			for _, x := range silent {
				if x.Unanswered != nil {
					x.Unanswered()
				}
			}
			return got
		}
		if refused || ctx.Err() != nil {
			break
		}
		silent = append(silent, exit)
	}
	return code
}

// TryValue is Try for an attempt that makes a value: the value of the attempt whose code Try returns.
func TryValue[T any](ctx context.Context, c *Client, attempt func(context.Context, *http.Client) (T, FailureCode)) (T, FailureCode) {
	var first, last T
	var lastCode FailureCode
	n := 0
	code := c.Try(ctx, func(ctx context.Context, client *http.Client) FailureCode {
		v, code := attempt(ctx, client)
		if n == 0 {
			first = v
		}
		n++
		last, lastCode = v, code
		return code
	})
	if Unanswered(lastCode) {
		return first, code
	}
	return last, code
}

func orOK(code FailureCode) FailureCode {
	if code == "" {
		return "ok"
	}
	return code
}

// share is the smaller of limit and num/den of the time ctx has left.
func share(ctx context.Context, limit time.Duration, num, den int64) time.Duration {
	deadline, ok := ctx.Deadline()
	if !ok {
		return limit
	}
	return max(min(limit, time.Until(deadline)*time.Duration(num)/time.Duration(den)), time.Millisecond)
}

// noAnswer cancels an attempt whose headers or body didn't come in time. It is a timeout, so the
// attempt's own reading of the cut, and the value it makes of it, says FailTimeout.
type noAnswer struct{}

func (noAnswer) Error() string { return "fetch: no answer in time" }
func (noAnswer) Timeout() bool { return true }

var errNoAnswer error = noAnswer{}

// run is one attempt on client, cancelled once head passes before a request's last answer's headers,
// each request of the attempt on a head of its own, or once a read of its body waits c.stall for a
// byte, which fails it FailTimeout however its reader read the cut. refused is set when the exit's guard
// refused a host; it is nil on the direct WAN.
func (c *Client) run(parent context.Context, client *http.Client, head time.Duration, refused *bool, attempt func(context.Context, *http.Client) FailureCode) FailureCode {
	ctx, cancel := context.WithCancelCause(parent)
	defer cancel(nil)
	w := &watch{base: client.Transport, cancel: func() { cancel(errNoAnswer) }, budget: head, stall: c.stall, refused: refused}
	if w.base == nil {
		w.base = http.DefaultTransport
	}
	w.head = time.AfterFunc(head, w.cancel)
	w.head.Stop() // Each request arms it.
	defer w.head.Stop()
	watched := *client
	watched.Transport = w
	code := attempt(ctx, &watched)
	if code != "" && parent.Err() == nil && errors.Is(context.Cause(ctx), errNoAnswer) {
		return FailTimeout
	}
	return code
}

// exitClient is a client that reaches the host through dial, on a transport of its own that keeps no
// connection, with the direct client's TLS roots and redirect rule.
func (c *Client) exitClient(dial Dial, head time.Duration) *http.Client {
	t := &http.Transport{
		Proxy:                 nil,
		DialContext:           guarded(dial),
		TLSHandshakeTimeout:   10 * time.Second,
		ResponseHeaderTimeout: head,
		DisableKeepAlives:     true,
		DisableCompression:    true,
		ForceAttemptHTTP2:     true,
	}
	if d, ok := c.direct.Transport.(*http.Transport); ok {
		t.DisableCompression = d.DisableCompression
		if d.TLSClientConfig != nil {
			t.TLSClientConfig = d.TLSClientConfig.Clone()
		}
	}
	return &http.Client{Transport: t, CheckRedirect: c.direct.CheckRedirect}
}

// guarded is dial for an exit's transport: it refuses what ExitHost refuses, and hands the exit the
// name unresolved.
func guarded(dial Dial) func(ctx context.Context, network, address string) (net.Conn, error) {
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		host, _, err := net.SplitHostPort(address)
		if err != nil {
			return nil, err
		}
		if !ExitHost(host) {
			return nil, errAddressBlocked
		}
		return dial(ctx, network, address)
	}
}

// ExitHost says an exit may be asked for host: a public IP literal, or a name of two labels or more,
// none empty, that is no .localhost and whose last label starts with no digit. A dotless name, a private
// address, or a short or octal or hex form of one (127.1, 0x7f.0.0.1) names the LAN the exit stands on,
// never the host's.
func ExitHost(host string) bool {
	h := strings.TrimSuffix(strings.ToLower(host), ".")
	if a, err := netip.ParseAddr(h); err == nil {
		return PublicAddr(a)
	}
	labels := strings.Split(h, ".")
	last := labels[len(labels)-1]
	return len(labels) >= 2 && !slices.Contains(labels, "") && last != "localhost" && (last[0] < '0' || last[0] > '9')
}

// PublicAddr says a is on the public internet, as the direct WAN's dial asks of every address.
func PublicAddr(a netip.Addr) bool { return a.Zone() == "" && publicAddr(a.Unmap()) }

// watch is one attempt's transport: it arms the head budget at each request, not at its redirects,
// ends it at the last answer's headers, arms the stall timer around each read of that answer's body, and
// on an exit refuses plain HTTP and a host ExitHost or the exit's dial guard refuses.
type watch struct {
	base    http.RoundTripper
	head    *time.Timer
	budget  time.Duration
	cancel  func()
	stall   time.Duration
	refused *bool
}

func (w *watch) RoundTrip(r *http.Request) (*http.Response, error) {
	if r.Response == nil {
		w.head.Reset(w.budget) // A request of its own, as a profile's bundle after the profile.
	}
	if w.refused != nil && (r.URL.Scheme != "https" || !ExitHost(r.URL.Hostname())) {
		return nil, w.refuse(r)
	}
	resp, err := w.base.RoundTrip(r)
	if err != nil && w.refused != nil && errors.Is(err, errAddressBlocked) {
		return nil, w.refuse(r) // A name the guard saw only once net/http mapped it, as ｌocalhost.
	}
	if err != nil || redirecting(resp) {
		return resp, err
	}
	w.head.Stop()
	timer := time.AfterFunc(w.stall, w.cancel)
	timer.Stop()
	resp.Body = &stallBody{ReadCloser: resp.Body, timer: timer, after: w.stall}
	return resp, nil
}

// refuse marks the exit refused for r, and is r's error.
func (w *watch) refuse(r *http.Request) error {
	*w.refused = true
	if r.Response != nil {
		return errRedirectRefused // A redirect the host answered to a place an exit won't go.
	}
	return errAddressBlocked
}

// redirecting says the client follows resp to another request.
func redirecting(resp *http.Response) bool {
	switch resp.StatusCode {
	case http.StatusMovedPermanently, http.StatusFound, http.StatusSeeOther, http.StatusTemporaryRedirect, http.StatusPermanentRedirect:
		return resp.Header.Get("Location") != ""
	}
	return false
}

// stallBody cancels its attempt when one read waits after for a byte. Time between reads, as while a
// reader waits for a gate, counts for nothing.
type stallBody struct {
	io.ReadCloser
	timer *time.Timer
	after time.Duration
}

func (b *stallBody) Read(p []byte) (int, error) {
	b.timer.Reset(b.after)
	defer b.timer.Stop()
	return b.ReadCloser.Read(p)
}
