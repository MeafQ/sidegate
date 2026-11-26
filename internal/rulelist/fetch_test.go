package rulelist

import (
	"bytes"
	"compress/gzip"
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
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
