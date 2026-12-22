package rulelist

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"sidegate/internal/domain"
	"sidegate/internal/fetch"
)

var t0 = time.Date(2026, time.November, 1, 12, 0, 0, 0, time.UTC)

// served is a fetcher that reaches srv, which the real dialer refuses as loopback. The redirect rules
// are the real client's.
func served(t *testing.T, h http.HandlerFunc) (*Fetcher, *httptest.Server) {
	t.Helper()
	srv := httptest.NewTLSServer(h)
	t.Cleanup(srv.Close)
	f := NewFetcher(t.TempDir(), nil)
	f.now = func() time.Time { return t0 }
	f.client.Direct().Transport = srv.Client().Transport
	return f, srv
}

// readSingle reads location as a single list, on state's validators.
func readSingle(f *Fetcher, location string, state domain.FeedFetch) SourceRead {
	return f.Read(context.Background(), SourceRequest{Basis: SourceBasis{Source: "s1", Revision: 3}, Location: domain.NewSecret(location),
		Holds: domain.HoldsSingle, State: state, Conditional: true})
}

func TestAFetchedListIsParsedAndItsValidatorsKept(t *testing.T) {
	var asked http.Header
	f, srv := served(t, func(w http.ResponseWriter, r *http.Request) {
		asked = r.Header.Clone()
		w.Header().Set("ETag", `"v1"`)
		w.Header().Set("Last-Modified", "Sun, 01 Nov 2026 10:00:00 GMT")
		w.Write([]byte("example.com\n1.1.1.1\n::1\n10.0.0.1\n"))
	})
	got := readSingle(f, srv.URL, domain.FeedFetch{Failures: 2, Failure: "timeout", RetryAfter: t0.Add(-time.Hour)})
	if got.Outcome != fetch.Updated || got.Basis != (SourceBasis{Source: "s1", Revision: 3}) {
		t.Fatalf("%+v", got)
	}
	if !slices.Equal(got.Single.Domains, []string{"domain:example.com"}) || !slices.Equal(got.Single.IPs, []string{"1.1.1.1/32"}) || got.Single.Skipped != skips(1, 0, 1) {
		t.Errorf("snapshot %+v", got.Single)
	}
	want := domain.FeedFetch{ETag: `"v1"`, LastModified: "Sun, 01 Nov 2026 10:00:00 GMT", CheckedAt: t0, WorkedAt: t0, UpdatedAt: t0, Outcome: domain.OutcomeOK}
	if !reflect.DeepEqual(got.Next, want) {
		t.Errorf("state %+v", got.Next)
	}
	if asked.Get("User-Agent") != UserAgent || asked.Get("If-None-Match") != "" || asked.Get("If-Modified-Since") != "" {
		t.Errorf("asked with %v", asked)
	}
}

func TestA304KeepsTheSnapshotAndTheValidatorsItLeavesOut(t *testing.T) {
	var asked http.Header
	f, srv := served(t, func(w http.ResponseWriter, r *http.Request) {
		asked = r.Header.Clone()
		w.Header().Set("ETag", `"v2"`)
		w.WriteHeader(http.StatusNotModified)
	})
	was := domain.FeedFetch{ETag: `"v1"`, LastModified: "Sun, 01 Nov 2026 10:00:00 GMT", CheckedAt: t0.Add(-time.Hour), WorkedAt: t0.Add(-time.Hour), UpdatedAt: t0.Add(-time.Hour), Failures: 1, Failure: "timeout"}
	got := readSingle(f, srv.URL, was)
	want := was
	want.ETag, want.CheckedAt, want.WorkedAt, want.Failures, want.Failure, want.Outcome = `"v2"`, t0, t0, 0, "", domain.OutcomeUnchanged
	if got.Outcome != fetch.Unchanged || !reflect.DeepEqual(got.Next, want) || !got.Single.Empty() {
		t.Errorf("%+v", got)
	}
	if asked.Get("If-None-Match") != `"v1"` || asked.Get("If-Modified-Since") != was.LastModified {
		t.Errorf("asked with %v", asked)
	}
	if got := readSingle(f, srv.URL, domain.FeedFetch{}); got.Next.Failure != string(fetch.FailUnexpected304) {
		t.Errorf("a 304 to a request with no validators: %+v", got.Next)
	}
	asked = nil
	forced := f.Read(context.Background(), SourceRequest{Location: domain.NewSecret(srv.URL), Holds: domain.HoldsSingle, State: was})
	if forced.Next.Failure != string(fetch.FailUnexpected304) || asked.Get("If-None-Match") != "" || asked.Get("If-Modified-Since") != "" {
		t.Errorf("a read for the body sent %v and took its 304 as %+v", asked, forced.Next)
	}
}

func TestAFailedFetchKeepsTheLastValidatorsAndSaysWhy(t *testing.T) {
	gz := func(text string) []byte {
		var b bytes.Buffer
		w := gzip.NewWriter(&b)
		w.Write([]byte(text))
		w.Close()
		return b.Bytes()
	}
	for _, c := range []struct {
		name  string
		serve http.HandlerFunc
		want  fetch.FailureCode
	}{
		{"an error status", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(500) }, "http_500"},
		{"nothing usable", func(w http.ResponseWriter, _ *http.Request) { w.Write([]byte("<html>\n10.0.0.1\n")) }, fetch.FailNoUsableEntries},
		{"binary srs", func(w http.ResponseWriter, _ *http.Request) { w.Write([]byte("SRS\x02\x00binary")) }, fetch.FailUnknownFormat},
		{"binary mrs", func(w http.ResponseWriter, _ *http.Request) { w.Write([]byte("\x28\xb5\x2f\xfdcompiled")) }, fetch.FailUnknownFormat},
		{"too large by its length", func(w http.ResponseWriter, _ *http.Request) {
			w.Write(bytes.Repeat([]byte("#"), MaxRemoteBytes+1))
		}, fetch.FailTooLarge},
		{"too large once decoded", func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Encoding", "gzip")
			w.Write(gz(strings.Repeat("#", MaxRemoteBytes+1)))
		}, fetch.FailTooLarge},
		{"too many entries", func(w http.ResponseWriter, _ *http.Request) {
			for i := range MaxEntries + 1 {
				fmt.Fprintf(w, "h%d.example\n", i)
			}
		}, fetch.FailTooManyEntries},
		{"an unknown encoding", func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Encoding", "br")
			w.Write([]byte("x"))
		}, fetch.FailBadEncoding},
		{"a corrupt DEFLATE block", func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Encoding", "gzip")
			w.Write(append(gz("example.com\n")[:10:10], 0x07, 0, 0, 0, 0, 0, 0, 0, 0))
		}, fetch.FailBadEncoding},
		{"a redirect to plain HTTP", func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, "http://example.com/list", http.StatusFound)
		}, fetch.FailRedirectRefused},
		{"a redirect loop", func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, r.URL.Path, http.StatusFound)
		}, fetch.FailTooManyRedirects},
	} {
		t.Run(c.name, func(t *testing.T) {
			f, srv := served(t, c.serve)
			was := domain.FeedFetch{ETag: `"v1"`, UpdatedAt: t0.Add(-time.Hour)}
			got := readSingle(f, srv.URL, was)
			want := was
			want.CheckedAt, want.Failures, want.Failure, want.Outcome = t0, 1, string(c.want), domain.OutcomeFailed
			if got.Outcome != fetch.FetchFailed || !reflect.DeepEqual(got.Next, want) || !got.Single.Empty() {
				t.Errorf("%+v", got)
			}
		})
	}
}

func TestAGzippedListIsRead(t *testing.T) {
	f, srv := served(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Encoding", "gzip")
		gz := gzip.NewWriter(w)
		gz.Write([]byte("example.com\n"))
		gz.Close()
	})
	if got := readSingle(f, srv.URL, domain.FeedFetch{}); got.Outcome != fetch.Updated {
		t.Errorf("%+v", got)
	}
}

func TestRetryAfterIsAFloorNoScheduleShortens(t *testing.T) {
	f, srv := served(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Retry-After", "86400")
		w.WriteHeader(http.StatusTooManyRequests)
	})
	got := readSingle(f, srv.URL, domain.FeedFetch{})
	if due := Due("s1", domain.ListFeed{RefreshEvery: time.Hour}, got.Next); !due.Equal(t0.Add(24 * time.Hour)) {
		t.Errorf("due %v", due)
	}
}

// The real client reaches no private address and no URL that isn't plain HTTPS.
func TestTheClientReachesOnlyPublicHTTPS(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Error("a loopback server was asked") }))
	defer srv.Close()
	f := NewFetcher(t.TempDir(), nil)
	for location, want := range map[string]fetch.FailureCode{
		srv.URL:                          fetch.FailAddressBlocked,
		"https://192.168.1.1/list":       fetch.FailAddressBlocked,
		"https://169.254.169.254/latest": fetch.FailAddressBlocked,
		"https://[::1]/list":             fetch.FailAddressBlocked,
		"http://example.com/list":        fetch.FailInvalidLocation,
		"https://user:pass@example.com/": fetch.FailInvalidLocation,
		"file:///etc/passwd":             fetch.FailInvalidLocation,
		"":                               fetch.FailInvalidLocation,
	} {
		if got := readSingle(f, location, domain.FeedFetch{}); got.Outcome != fetch.FetchFailed || got.Next.Failure != string(want) {
			t.Errorf("%s: %+v", location, got.Next)
		}
	}
}

func TestDue(t *testing.T) {
	remote := domain.ListFeed{RefreshEvery: 3 * time.Hour}
	within := func(at time.Time, after time.Duration) bool {
		d := at.Sub(t0)
		return d >= after && d <= after+after/20
	}
	for _, c := range []struct {
		name  string
		r     domain.ListFeed
		state domain.FeedFetch
		ok    func(time.Time) bool
	}{
		{"never fetched", remote, domain.FeedFetch{}, time.Time.IsZero},
		{"paused", domain.ListFeed{Paused: true}, domain.FeedFetch{CheckedAt: t0}, fetch.Never.Equal},
		{"after a success", remote, domain.FeedFetch{CheckedAt: t0}, func(at time.Time) bool { return within(at, 3*time.Hour) }},
		{"with no interval", domain.ListFeed{}, domain.FeedFetch{CheckedAt: t0}, func(at time.Time) bool { return within(at, fetch.DefaultRefresh) }},
		{"after a failure", remote, domain.FeedFetch{CheckedAt: t0, Failures: 1}, func(at time.Time) bool { return within(at, time.Minute) }},
		{"after many", remote, domain.FeedFetch{CheckedAt: t0, Failures: 9}, func(at time.Time) bool { return within(at, time.Hour) }},
	} {
		if at := Due("s1", c.r, c.state); !c.ok(at) {
			t.Errorf("%s: due %v", c.name, at)
		}
	}
}

// readBundle reads location as a bundle for tags, on no validator.
func readBundle(f *Fetcher, location string, tags ...string) SourceRead {
	return f.Read(context.Background(), SourceRequest{Basis: SourceBasis{Source: "s1", Revision: 3}, Location: domain.NewSecret(location),
		Holds: domain.HoldsGeoDat, Tags: tags})
}

// A bundle is read once for every tag asked of it, with its catalog, and each tag takes its entries or
// fails alone.
func TestABundleIsReadOnceForEveryTag(t *testing.T) {
	body := sites()
	reads := 0
	f, srv := served(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("ETag", `"b1"`)
		switch r.URL.Path {
		case "/list.txt":
			w.Write([]byte("example.com\n"))
			return
		case "/cut.dat":
			w.Write(body[:40])
			return
		}
		reads++
		w.Header().Set("Content-Encoding", "gzip")
		gz := gzip.NewWriter(w)
		gz.Write(body)
		gz.Close()
	})
	got := readBundle(f, srv.URL+"/geosite.dat", "youtube", "xbox", "nope")
	if got.Outcome != fetch.Updated || reads != 1 || got.Holds != domain.HoldsGeoDat || got.Bundle != domain.BundleGeoSite || got.Next.ETag != `"b1"` {
		t.Fatalf("%d reads, %+v", reads, got)
	}
	if !slices.EqualFunc(got.Catalog, []TagInfo{{Name: "google"}, {Name: "xbox"}, {Name: "youtube"}}, func(a, b TagInfo) bool { return a.Name == b.Name }) {
		t.Errorf("catalog %+v", got.Catalog)
	}
	if y := got.Tags["youtube"]; y.Failure != "" || y.Snapshot.Empty() {
		t.Errorf("youtube took %+v", y)
	}
	if n := got.Tags["nope"]; n.Failure != FailMissingTag || !slices.Equal(n.Missing, []string{"nope"}) || !n.Snapshot.Empty() {
		t.Errorf("nope took %+v", n)
	}
	if x := got.Tags["xbox"]; x.Failure != "" || x.Snapshot.Empty() {
		t.Errorf("xbox took %+v", x)
	}
	for name, c := range map[string]struct {
		path string
		want fetch.FailureCode
	}{
		"one list where a bundle was": {"/list.txt", FailFormatChanged},
		"a bundle cut short":          {"/cut.dat", fetch.FailUnknownFormat},
	} {
		got := readBundle(f, srv.URL+c.path, "youtube")
		if got.Outcome != fetch.FetchFailed || got.Next.Failure != string(c.want) || got.Tags != nil {
			t.Errorf("%s: %+v", name, got)
		}
	}
	wrong := f.Read(context.Background(), SourceRequest{Location: domain.NewSecret(srv.URL + "/geosite.dat"), Holds: domain.HoldsGeoDat, Bundle: domain.BundleGeoIP,
		Tags: []string{"youtube"}})
	if wrong.Next.Failure != string(FailFormatChanged) {
		t.Errorf("a geoip source that now holds sites: %+v", wrong.Next)
	}
	if single := readSingle(f, srv.URL+"/geosite.dat", domain.FeedFetch{}); single.Next.Failure != string(FailFormatChanged) {
		t.Errorf("a single list that is now a bundle: %+v", single.Next)
	}
}

// A bundle with an item framed wrong in a tag nobody picked fails the read whole: no list takes the
// names its picked tag holds.
func TestAMalformedItemFailsTheRead(t *testing.T) {
	for name, item := range malformedItems() {
		body := pickedBeside(item)
		f, srv := served(t, func(w http.ResponseWriter, _ *http.Request) { w.Write(body) })
		got := readBundle(f, srv.URL, "picked")
		if got.Outcome != fetch.FetchFailed || len(got.Tags) != 0 || got.Next.Outcome != domain.OutcomeFailed {
			t.Errorf("%s: read %v, %+v, %+v", name, got.Outcome, got.Tags, got.Next)
		}
	}
}

// A tag that holds too many entries, or none, fails alone.
func TestABundlesTagsAreBoundedApart(t *testing.T) {
	var huge []site
	for i := range MaxEntries + 1 {
		huge = append(huge, site{geoRootDomain, fmt.Sprintf("x%d.example", i)})
	}
	body := bundleOf(sites(), geoSite("huge", huge...), geoSite("keywords", site{geoPlain, "keyword"}))
	f, srv := served(t, func(w http.ResponseWriter, _ *http.Request) { w.Write(body) })
	got := readBundle(f, srv.URL, "xbox", "huge", "keywords")
	if got.Outcome != fetch.Updated || got.Tags["xbox"].Failure != "" || got.Tags["huge"].Failure != fetch.FailTooManyEntries || got.Tags["keywords"].Failure != fetch.FailNoUsableEntries {
		t.Errorf("%+v", got.Tags)
	}
}

// A bundle streams within MaxBundleBytes, and one list is still held to MaxRemoteBytes.
func TestABundleMayBeLargerThanOneList(t *testing.T) {
	pad := func(n int64) []byte {
		b, _ := io.ReadAll(padded("pad", n))
		return b
	}
	large := bundleOf(sites(), pad(12<<20), pad(12<<20)) // 24 MiB.
	huge := bundleOf(large, pad(10<<20))                 // 34 MiB.
	f, srv := served(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/large":
			w.Write(large)
		case "/huge":
			w.Write(huge)
		}
	})
	if got := readBundle(f, srv.URL+"/large", "xbox"); got.Outcome != fetch.Updated {
		t.Errorf("a 24 MiB bundle: %+v", got.Next)
	}
	if got := readBundle(f, srv.URL+"/huge", "xbox"); got.Next.Failure != string(fetch.FailTooLarge) {
		t.Errorf("a 34 MiB bundle: %+v", got.Next)
	}
}

func TestAnInspectionSaysWhatAURLHolds(t *testing.T) {
	f, srv := served(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("If-None-Match") != "" || r.Header.Get("User-Agent") != UserAgent {
			t.Errorf("inspected with %v", r.Header)
		}
		switch r.URL.Path {
		case "/geoip.dat":
			w.Write(ips())
		case "/list":
			w.Write([]byte("example.com\n1.1.1.1\n10.0.0.1\n"))
		case "/empty.dat":
			w.Write(pbLen(1, pbLen(3, []byte("hash")))) // A tagged list with no name.
		case "/names.dat":
			w.Write(bundleOf(pbLen(1, pbLen(1, []byte("CN"))), pbLen(1, pbLen(1, []byte("US")))))
		case "/separated":
			w.Write([]byte("\n#\n" + strings.Repeat("-", 40) + "\nexample.com\n"))
		case "/short-comment":
			w.Write([]byte("# ---\nexample.com\n"))
		case "/blank-comment":
			w.Write([]byte("\n# comment\nexample.com\nexample.org\n"))
		case "/dotted.dat":
			w.Write(dottedEmpty)
		case "/geosite.dat":
			w.Write(sites())
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	})
	inspect := func(path string) (Inspection, fetch.FailureCode) {
		return f.Inspect(context.Background(), domain.NewSecret(srv.URL+path))
	}
	if got, code := inspect("/geoip.dat"); code != "" || got.Format != FormatGeoIP || len(got.Tags) != 3 || got.Tags[0] != (TagInfo{Name: "cn", IPs: 2, Skipped: skips(1, 0, 2)}) {
		t.Errorf("a bundle: %+v %s", got, code)
	}
	if got, code := inspect("/list"); code != "" || got.Format != FormatSingle || got.Entries != (Counts{Domains: 1, IPs: 1, Skipped: skips(0, 0, 1)}) || got.Tags != nil {
		t.Errorf("one list: %+v %s", got, code)
	}
	if got, code := inspect("/names.dat"); code != fetch.FailNoUsableEntries || got.Format != "" {
		t.Errorf("a bundle of names alone: %+v %s", got, code)
	}
	for path, domains := range map[string]int{"/separated": 1, "/short-comment": 1, "/blank-comment": 2} {
		if got, code := inspect(path); code != "" || got.Format != FormatSingle || got.Entries.Domains != domains {
			t.Errorf("%s, a list opening with a comment: %+v %s", path, got, code)
		}
	}
	if got, code := inspect("/dotted.dat"); code != fetch.FailNoUsableEntries || got.Format != "" {
		t.Errorf("an empty tag named by 32 dotted bytes: %+v %s", got, code)
	}
	if got, code := inspect("/geosite.dat"); code != "" || got.Format != FormatGeoSite || len(got.Tags) != 3 {
		t.Errorf("a bundle of sites: %+v %s", got, code)
	}
	if _, code := inspect("/missing"); code != "http_404" {
		t.Errorf("a missing URL: %s", code)
	}
	if _, code := f.Inspect(context.Background(), domain.NewSecret("http://example.com/geosite.dat")); code != fetch.FailInvalidLocation {
		t.Errorf("plain HTTP: %s", code)
	}
}

// One heavy decoding runs at a time, an inspection's or a fetch's: a second waits for the first, and
// gives up when its caller does.
func TestBundlesDecodeOneAtATime(t *testing.T) {
	f, srv := served(t, func(w http.ResponseWriter, r *http.Request) { w.Write(sites()) })
	f.heavy <- struct{}{} // Another decoding holds the gate.
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	if _, code := f.Inspect(ctx, domain.NewSecret(srv.URL)); code != fetch.FailTimeout {
		t.Errorf("an inspection beside another decoding: %s", code)
	}
	if got := f.Read(ctx, SourceRequest{Location: domain.NewSecret(srv.URL), Holds: domain.HoldsGeoDat, Tags: []string{"xbox"}}); got.Next.Failure != string(fetch.FailTimeout) {
		t.Errorf("a fetch beside another decoding: %+v", got.Next)
	}
	done := make(chan SourceRead)
	go func() { done <- readBundle(f, srv.URL, "xbox") }()
	select {
	case got := <-done:
		t.Fatalf("a decoding ran beside another: %+v", got)
	case <-time.After(100 * time.Millisecond):
	}
	<-f.heavy
	if got := <-done; got.Outcome != fetch.Updated {
		t.Errorf("once the gate is free: %+v", got.Next)
	}
}

// counting is a body that counts what was read of it.
type counting struct {
	r    io.Reader
	read atomic.Int64
}

func (c *counting) Read(b []byte) (int, error) {
	n, err := c.r.Read(b)
	c.read.Add(int64(n))
	return n, err
}

// A compiled rule-set is downloaded, no further than a list may be, before it waits for the heavy gate,
// and leaves no file. A text list never waits.
func TestACompiledRuleSetIsDownloadedBeforeItWaitsForTheGate(t *testing.T) {
	f := NewFetcher(t.TempDir(), nil)
	for name, prefix := range map[string]string{"srs": "SRS\x03", "mrs": zstdMagic} {
		body := &counting{r: io.MultiReader(strings.NewReader(prefix), zeros(2*MaxRemoteBytes))}
		r := bufio.NewReaderSize(body, headBytes)
		r.Peek(headBytes)     // As open does.
		f.heavy <- struct{}{} // Another decoding holds the gate.
		done := make(chan error, 1)
		go func() {
			_, _, err := f.single(context.Background(), r)
			done <- err
		}()
		for deadline := time.Now().Add(5 * time.Second); body.read.Load() <= MaxRemoteBytes && time.Now().Before(deadline); {
			time.Sleep(time.Millisecond)
		}
		select {
		case err := <-done:
			t.Fatalf("%s: decoded beside another: %v", name, err)
		case <-time.After(100 * time.Millisecond):
		}
		if got := body.read.Load(); got <= MaxRemoteBytes || got > MaxRemoteBytes+headBytes {
			t.Errorf("%s: read %d bytes while waiting for the gate", name, got)
		}
		<-f.heavy
		if err := <-done; !errors.Is(err, ErrTooLarge) {
			t.Errorf("%s: once through the gate: %v", name, err)
		}
	}
	if left, err := os.ReadDir(f.dir); err != nil || len(left) != 0 {
		t.Errorf("left %v, %v", left, err)
	}
	f.heavy <- struct{}{}
	defer func() { <-f.heavy }()
	if got, _, err := f.single(context.Background(), bufio.NewReader(strings.NewReader("example.com\n"))); err != nil || len(got.Domains) != 1 {
		t.Errorf("a text list beside a decoding: %+v, %v", got, err)
	}
}

// A host that stalls partway through a bundle keeps no other read waiting, a bundle's or a rule-set's.
func TestASlowDownloadHoldsNoDecodingBack(t *testing.T) {
	stalled, release := make(chan struct{}), make(chan struct{})
	var many []site
	for i := range 100 {
		many = append(many, site{geoRootDomain, fmt.Sprintf("host%02d.example", i)})
	}
	body := slices.Concat(geoSite("many", many...), sites())
	f, srv := served(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/slow":
			w.Write(body[:len(body)/2])
			w.(http.Flusher).Flush()
			close(stalled)
			<-release
			w.Write(body[len(body)/2:])
		case "/srs":
			io.WriteString(w, srsFile(3, srsDefault(false, func(b *bytes.Buffer) { b.WriteByte(srsDomain); srsTrie(b, "\nremote.example") })))
		default:
			w.Write(body)
		}
	})
	slow := make(chan SourceRead, 1)
	go func() { slow <- readBundle(f, srv.URL+"/slow", "xbox") }()
	<-stalled
	time.Sleep(50 * time.Millisecond) // For the reader to take in what came, and any gate it takes first.
	if got := readBundle(f, srv.URL+"/quick", "xbox"); got.Outcome != fetch.Updated {
		t.Errorf("a bundle beside a slow one: %+v", got.Next)
	}
	if got := readSingle(f, srv.URL+"/srs", domain.FeedFetch{}); got.Outcome != fetch.Updated {
		t.Errorf("a rule-set beside a slow bundle: %+v", got.Next)
	}
	if _, code := f.Inspect(context.Background(), domain.NewSecret(srv.URL+"/quick")); code != "" {
		t.Errorf("an inspection beside a slow bundle: %s", code)
	}
	close(release)
	if got := <-slow; got.Outcome != fetch.Updated {
		t.Errorf("the slow one: %+v", got.Next)
	}
}

// A download the disk doesn't take is the gateway's failure, not the host's, so no exit is asked for it.
func TestADownloadTheDiskRefusesIsTheGatewaysFailure(t *testing.T) {
	f, srv := served(t, func(w http.ResponseWriter, r *http.Request) { w.Write(sites()) })
	f.dir = filepath.Join(f.dir, "gone")
	if got := readBundle(f, srv.URL, "xbox"); got.Next.Failure != string(FailStorage) || fetch.Unanswered(FailStorage) {
		t.Errorf("%+v", got.Next)
	}
	if _, code := f.Inspect(context.Background(), domain.NewSecret(srv.URL)); code != FailStorage {
		t.Errorf("inspect: %s", code)
	}
}

// Every item of a bundle is read and checked, picked or not: one framed wrong in a tag nobody picked
// fails the bundle whole, so no list takes a read of it.
func TestABundleFramedWrongInAnUnpickedTagFails(t *testing.T) {
	var picked []site
	for i := range 25 {
		picked = append(picked, site{geoRootDomain, fmt.Sprintf("host%02d.example", i)})
	}
	broken := pbLen(1, slices.Concat(pbLen(1, []byte("broken")), pbLen(2, []byte{0x12, 0x7f, 'x'})))
	body := bundleOf(geoSite("picked", picked...), broken)
	if !IsGeoDat(body[:headBytes], false) {
		t.Fatal("the bundle's head isn't a bundle's")
	}
	f, srv := served(t, func(w http.ResponseWriter, r *http.Request) { w.Write(body) })
	got := readBundle(f, srv.URL, "picked")
	if got.Outcome != fetch.FetchFailed || got.Next.Failure != string(fetch.FailUnknownFormat) || got.Tags != nil {
		t.Errorf("a bundle framed wrong past its picked tag: %+v", got)
	}
	if _, err := parseGeoDat(context.Background(), bytes.NewReader(body), []string{"picked"}); !errors.Is(err, ErrBinaryFormat) {
		t.Errorf("parsed it: %v", err)
	}
}

// A bundle that holds none of the tags asked of it is still a bundle of its kind, so each tag says it is
// missing.
func TestABundleWithNoAskedTagNamesEachMissingTag(t *testing.T) {
	f, srv := served(t, func(w http.ResponseWriter, r *http.Request) { w.Write(sites()) })
	got := readBundle(f, srv.URL, "gone", "nope")
	if got.Outcome != fetch.Updated || got.Bundle != domain.BundleGeoSite || len(got.Tags) != 2 {
		t.Fatalf("read %+v", got)
	}
	for _, tag := range []string{"gone", "nope"} {
		if l := got.Tags[tag]; l.Failure != FailMissingTag || !slices.Equal(l.Missing, []string{tag}) {
			t.Errorf("%s took %+v", tag, l)
		}
	}
	none := bundleOf(geoIP("private", false, "10.0.0.0/8"))
	f, srv = served(t, func(w http.ResponseWriter, r *http.Request) { w.Write(none) })
	if got := readBundle(f, srv.URL, "gone"); got.Bundle != domain.BundleGeoIP || got.Tags["gone"].Failure != FailMissingTag {
		t.Errorf("a geoip bundle without the tag: %+v", got)
	}
}
