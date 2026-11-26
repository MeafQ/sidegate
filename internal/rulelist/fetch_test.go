package rulelist

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"sidegate/internal/catalogue"
	"sidegate/internal/domain"
)

var t0 = time.Date(2026, time.November, 1, 12, 0, 0, 0, time.UTC)

// served is a fetcher that reaches srv, which the real dialer refuses as loopback. The redirect rules
// are the real client's.
func served(t *testing.T, h http.HandlerFunc) (*Fetcher, *httptest.Server) {
	t.Helper()
	srv := httptest.NewTLSServer(h)
	t.Cleanup(srv.Close)
	f := NewFetcher()
	f.now = func() time.Time { return t0 }
	f.client.Transport = srv.Client().Transport
	return f, srv
}

func fetch(f *Fetcher, location string, state domain.RuleListFetchState) Refresh {
	return f.Fetch(context.Background(), Request{Basis: Basis{List: "l1", Revision: 3}, Location: domain.NewSecret(location), State: state})
}

func TestAFetchedListIsParsedAndItsValidatorsKept(t *testing.T) {
	var asked http.Header
	f, srv := served(t, func(w http.ResponseWriter, r *http.Request) {
		asked = r.Header.Clone()
		w.Header().Set("ETag", `"v1"`)
		w.Header().Set("Last-Modified", "Sun, 01 Nov 2026 10:00:00 GMT")
		w.Write([]byte("example.com\n1.1.1.1\n::1\n10.0.0.1\n"))
	})
	got := fetch(f, srv.URL, domain.RuleListFetchState{Failures: 2, Failure: "timeout", RetryAfter: t0.Add(-time.Hour)})
	if got.Outcome != catalogue.Updated || got.Basis != (Basis{List: "l1", Revision: 3}) {
		t.Fatalf("%+v", got)
	}
	if !slices.Equal(got.Snapshot.Domains, []string{"domain:example.com"}) || !slices.Equal(got.Snapshot.IPs, []string{"1.1.1.1/32"}) || got.Snapshot.Skipped != 2 {
		t.Errorf("snapshot %+v", got.Snapshot)
	}
	want := domain.RuleListFetchState{ETag: `"v1"`, LastModified: "Sun, 01 Nov 2026 10:00:00 GMT", CheckedAt: t0, UpdatedAt: t0}
	if got.Next != want {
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
	was := domain.RuleListFetchState{ETag: `"v1"`, LastModified: "Sun, 01 Nov 2026 10:00:00 GMT", CheckedAt: t0.Add(-time.Hour), UpdatedAt: t0.Add(-time.Hour), Failures: 1, Failure: "timeout"}
	got := fetch(f, srv.URL, was)
	want := was
	want.ETag, want.CheckedAt, want.Failures, want.Failure = `"v2"`, t0, 0, ""
	if got.Outcome != catalogue.Unchanged || got.Next != want || !got.Snapshot.Empty() {
		t.Errorf("%+v", got)
	}
	if asked.Get("If-None-Match") != `"v1"` || asked.Get("If-Modified-Since") != was.LastModified {
		t.Errorf("asked with %v", asked)
	}
	if got := fetch(f, srv.URL, domain.RuleListFetchState{}); got.Next.Failure != string(catalogue.FailUnexpected304) {
		t.Errorf("a 304 to a request with no validators: %+v", got.Next)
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
		want  catalogue.FailureCode
	}{
		{"an error status", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(500) }, "http_500"},
		{"nothing usable", func(w http.ResponseWriter, _ *http.Request) { w.Write([]byte("<html>\n10.0.0.1\n")) }, catalogue.FailNoUsableEntries},
		{"binary srs", func(w http.ResponseWriter, _ *http.Request) { w.Write([]byte("SRS\x02\x00binary")) }, catalogue.FailUnknownFormat},
		{"binary mrs", func(w http.ResponseWriter, _ *http.Request) { w.Write([]byte("\x28\xb5\x2f\xfdcompiled")) }, catalogue.FailUnknownFormat},
		{"too large by its length", func(w http.ResponseWriter, _ *http.Request) {
			w.Write(bytes.Repeat([]byte("#"), MaxRemoteBytes+1))
		}, catalogue.FailTooLarge},
		{"too large once decoded", func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Encoding", "gzip")
			w.Write(gz(strings.Repeat("#", MaxRemoteBytes+1)))
		}, catalogue.FailTooLarge},
		{"too many entries", func(w http.ResponseWriter, _ *http.Request) {
			for i := range MaxEntries + 1 {
				fmt.Fprintf(w, "h%d.example\n", i)
			}
		}, catalogue.FailTooManyEntries},
		{"an unknown encoding", func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Encoding", "br")
			w.Write([]byte("x"))
		}, catalogue.FailBadEncoding},
		{"a corrupt DEFLATE block", func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Encoding", "gzip")
			w.Write(append(gz("example.com\n")[:10:10], 0x07, 0, 0, 0, 0, 0, 0, 0, 0))
		}, catalogue.FailBadEncoding},
		{"a redirect to plain HTTP", func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, "http://example.com/list", http.StatusFound)
		}, catalogue.FailRedirectRefused},
		{"a redirect loop", func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, r.URL.Path, http.StatusFound)
		}, catalogue.FailTooManyRedirects},
	} {
		t.Run(c.name, func(t *testing.T) {
			f, srv := served(t, c.serve)
			was := domain.RuleListFetchState{ETag: `"v1"`, UpdatedAt: t0.Add(-time.Hour)}
			got := fetch(f, srv.URL, was)
			want := was
			want.CheckedAt, want.Failures, want.Failure = t0, 1, string(c.want)
			if got.Outcome != catalogue.FetchFailed || got.Next != want || !got.Snapshot.Empty() {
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
	if got := fetch(f, srv.URL, domain.RuleListFetchState{}); got.Outcome != catalogue.Updated {
		t.Errorf("%+v", got)
	}
}

func TestRetryAfterIsAFloorNoScheduleShortens(t *testing.T) {
	f, srv := served(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Retry-After", "86400")
		w.WriteHeader(http.StatusTooManyRequests)
	})
	got := fetch(f, srv.URL, domain.RuleListFetchState{})
	if due := Due("l1", domain.RuleListRemote{RefreshEvery: time.Hour}, got.Next); !due.Equal(t0.Add(24 * time.Hour)) {
		t.Errorf("due %v", due)
	}
}

// The real client reaches no private address and no URL that isn't plain HTTPS.
func TestTheClientReachesOnlyPublicHTTPS(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Error("a loopback server was asked") }))
	defer srv.Close()
	f := NewFetcher()
	for location, want := range map[string]catalogue.FailureCode{
		srv.URL:                          catalogue.FailAddressBlocked,
		"https://192.168.1.1/list":       catalogue.FailAddressBlocked,
		"https://169.254.169.254/latest": catalogue.FailAddressBlocked,
		"https://[::1]/list":             catalogue.FailAddressBlocked,
		"http://example.com/list":        catalogue.FailInvalidLocation,
		"https://user:pass@example.com/": catalogue.FailInvalidLocation,
		"file:///etc/passwd":             catalogue.FailInvalidLocation,
		"":                               catalogue.FailInvalidLocation,
	} {
		if got := fetch(f, location, domain.RuleListFetchState{}); got.Outcome != catalogue.FetchFailed || got.Next.Failure != string(want) {
			t.Errorf("%s: %+v", location, got.Next)
		}
	}
}

func TestDue(t *testing.T) {
	remote := domain.RuleListRemote{RefreshEvery: 3 * time.Hour}
	within := func(at time.Time, after time.Duration) bool {
		d := at.Sub(t0)
		return d >= after && d <= after+after/20
	}
	for _, c := range []struct {
		name  string
		r     domain.RuleListRemote
		state domain.RuleListFetchState
		ok    func(time.Time) bool
	}{
		{"never fetched", remote, domain.RuleListFetchState{}, time.Time.IsZero},
		{"paused", domain.RuleListRemote{Paused: true}, domain.RuleListFetchState{CheckedAt: t0}, catalogue.Never.Equal},
		{"after a success", remote, domain.RuleListFetchState{CheckedAt: t0}, func(at time.Time) bool { return within(at, 3*time.Hour) }},
		{"with no interval", domain.RuleListRemote{}, domain.RuleListFetchState{CheckedAt: t0}, func(at time.Time) bool { return within(at, catalogue.DefaultRefresh) }},
		{"after a failure", remote, domain.RuleListFetchState{CheckedAt: t0, Failures: 1}, func(at time.Time) bool { return within(at, time.Minute) }},
		{"after many", remote, domain.RuleListFetchState{CheckedAt: t0, Failures: 9}, func(at time.Time) bool { return within(at, time.Hour) }},
	} {
		if at := Due("l1", c.r, c.state); !c.ok(at) {
			t.Errorf("%s: due %v", c.name, at)
		}
	}
}

// A refused refresh is a failed fetch: the next one asks for the body again, not whether it changed.
func TestARefusedRefreshKeepsWhatItBeganFrom(t *testing.T) {
	f, srv := served(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("ETag", `"v2"`)
		w.Write([]byte("example.com\n"))
	})
	was := domain.RuleListFetchState{ETag: `"v1"`, UpdatedAt: t0.Add(-time.Hour), Failures: 1}
	got := fetch(f, srv.URL, was).Refuse(was, catalogue.FailTimeout)
	want := was
	want.CheckedAt, want.Failures, want.Failure = t0, 2, string(catalogue.FailTimeout)
	if got.Outcome != catalogue.FetchFailed || got.Next != want || !got.Snapshot.Empty() || got.Basis.List != "l1" {
		t.Errorf("%+v", got)
	}
}

func picking(tags ...string) *domain.RuleListSelection {
	return &domain.RuleListSelection{Kind: domain.SelectGeoTags, Tags: tags}
}

func fetchPicked(f *Fetcher, location string, selection *domain.RuleListSelection) Refresh {
	return f.Fetch(context.Background(), Request{Basis: Basis{List: "l1", Revision: 3}, Location: domain.NewSecret(location), Selection: selection})
}

// A bundle is read for the tags picked of it, and a URL is a bundle or one list whatever it is named.
func TestABundleIsFetchedForItsPickedTags(t *testing.T) {
	body := sites()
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
		w.Header().Set("Content-Encoding", "gzip")
		gz := gzip.NewWriter(w)
		gz.Write(body)
		gz.Close()
	})
	got := fetchPicked(f, srv.URL+"/geosite.dat", picking("youtube", "xbox"))
	if got.Outcome != catalogue.Updated || len(got.Snapshot.Domains) != 5 || got.Next.ETag != `"b1"` {
		t.Fatalf("%+v", got)
	}
	for name, c := range map[string]struct {
		path      string
		selection *domain.RuleListSelection
		want      catalogue.FailureCode
		missing   []string
	}{
		"a bundle with nothing picked": {"/geosite.dat", nil, catalogue.FailSelectionRequired, nil},
		"tags of one list":             {"/list.txt", picking("youtube"), catalogue.FailSelectionNotSupported, nil},
		"a tag it lacks":               {"/geosite.dat", picking("youtube", "nope"), catalogue.FailMissingTag, []string{"nope"}},
		"a bundle cut short":           {"/cut.dat", picking("youtube"), catalogue.FailUnknownFormat, nil},
	} {
		got := fetchPicked(f, srv.URL+c.path, c.selection)
		if got.Outcome != catalogue.FetchFailed || got.Next.Failure != string(c.want) || !slices.Equal(got.Missing, c.missing) {
			t.Errorf("%s: %+v", name, got)
		}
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
	if got := fetchPicked(f, srv.URL+"/large", picking("xbox")); got.Outcome != catalogue.Updated {
		t.Errorf("a 24 MiB bundle: %+v", got.Next)
	}
	if got := fetchPicked(f, srv.URL+"/huge", picking("xbox")); got.Next.Failure != string(catalogue.FailTooLarge) {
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
	inspect := func(path string) (Inspection, catalogue.FailureCode) {
		return f.Inspect(context.Background(), domain.NewSecret(srv.URL+path))
	}
	if got, code := inspect("/geoip.dat"); code != "" || got.Format != FormatGeoIP || len(got.Tags) != 3 || got.Tags[0] != (TagInfo{Name: "cn", IPs: 2, Skipped: 3}) {
		t.Errorf("a bundle: %+v %s", got, code)
	}
	if got, code := inspect("/list"); code != "" || got.Format != FormatSingle || got.Entries != (Counts{Domains: 1, IPs: 1, Skipped: 1}) || got.Tags != nil {
		t.Errorf("one list: %+v %s", got, code)
	}
	if got, code := inspect("/names.dat"); code != catalogue.FailNoUsableEntries || got.Format != "" {
		t.Errorf("a bundle of names alone: %+v %s", got, code)
	}
	for path, domains := range map[string]int{"/separated": 1, "/short-comment": 1, "/blank-comment": 2} {
		if got, code := inspect(path); code != "" || got.Format != FormatSingle || got.Entries.Domains != domains {
			t.Errorf("%s, a list opening with a comment: %+v %s", path, got, code)
		}
	}
	if got, code := inspect("/dotted.dat"); code != catalogue.FailNoUsableEntries || got.Format != "" {
		t.Errorf("an empty tag named by 32 dotted bytes: %+v %s", got, code)
	}
	if got, code := inspect("/geosite.dat"); code != "" || got.Format != FormatGeoSite || len(got.Tags) != 3 {
		t.Errorf("a bundle of sites: %+v %s", got, code)
	}
	if _, code := inspect("/missing"); code != "http_404" {
		t.Errorf("a missing URL: %s", code)
	}
	if _, code := f.Inspect(context.Background(), domain.NewSecret("http://example.com/geosite.dat")); code != catalogue.FailInvalidLocation {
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
	if _, code := f.Inspect(ctx, domain.NewSecret(srv.URL)); code != catalogue.FailTimeout {
		t.Errorf("an inspection beside another decoding: %s", code)
	}
	if got := f.Fetch(ctx, Request{Location: domain.NewSecret(srv.URL), Selection: picking("xbox")}); got.Next.Failure != string(catalogue.FailTimeout) {
		t.Errorf("a fetch beside another decoding: %+v", got.Next)
	}
	done := make(chan Refresh)
	go func() { done <- fetchPicked(f, srv.URL, picking("xbox")) }()
	select {
	case got := <-done:
		t.Fatalf("a decoding ran beside another: %+v", got)
	case <-time.After(100 * time.Millisecond):
	}
	<-f.heavy
	if got := <-done; got.Outcome != catalogue.Updated {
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

// A compiled rule-set waits for the heavy gate before its body is read, so one waiting holds none of
// it. A text list never waits.
func TestACompiledRuleSetWaitsForTheGateBeforeItsBody(t *testing.T) {
	f := NewFetcher()
	for name, prefix := range map[string]string{"srs": "SRS\x03", "mrs": zstdMagic} {
		body := &counting{r: io.MultiReader(strings.NewReader(prefix), zeros(MaxRemoteBytes-int64(len(prefix))))}
		r := bufio.NewReaderSize(body, headBytes)
		r.Peek(headBytes)     // As open does.
		f.heavy <- struct{}{} // Another decoding holds the gate.
		done := make(chan error, 1)
		go func() {
			_, _, err := f.single(context.Background(), r)
			done <- err
		}()
		select {
		case err := <-done:
			t.Fatalf("%s: decoded beside another: %v", name, err)
		case <-time.After(100 * time.Millisecond):
		}
		if got := body.read.Load(); got > headBytes {
			t.Errorf("%s: read %d bytes while waiting for the gate", name, got)
		}
		<-f.heavy
		<-done
		if got := body.read.Load(); got != MaxRemoteBytes {
			t.Errorf("%s: read %d bytes once through the gate", name, got)
		}
	}
	f.heavy <- struct{}{}
	defer func() { <-f.heavy }()
	if got, _, err := f.single(context.Background(), bufio.NewReader(strings.NewReader("example.com\n"))); err != nil || len(got.Domains) != 1 {
		t.Errorf("a text list beside a decoding: %+v, %v", got, err)
	}
}
