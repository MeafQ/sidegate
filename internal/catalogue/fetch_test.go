package catalogue

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"sidegate/internal/domain"
	"sidegate/internal/fetch"
)

func testFetcher(t *testing.T, limits Limits) *Fetcher {
	t.Helper()
	f, err := NewFetcher(limits, CountryPolicy{LabelRules: []CountryRule{{Regex: `(?i)germany`, Country: "de"}}}, nil)
	if err != nil {
		t.Fatal(err)
	}
	transport := f.client.Direct().Transport.(*http.Transport)
	transport.DialContext = (&net.Dialer{}).DialContext // httptest listens on loopback.
	transport.TLSClientConfig = &tls.Config{RootCAs: testRoots}
	f.now = func() time.Time { return t0 }
	return f
}

// testRoots trusts the one certificate every httptest TLS server serves.
var testRoots = func() *x509.CertPool {
	srv := httptest.NewTLSServer(http.NotFoundHandler())
	defer srv.Close()
	pool := x509.NewCertPool()
	pool.AddCert(srv.Certificate())
	return pool
}()

var testBasis = Basis{Source: "source-a", Revision: 3}

const testUserAgent = "Happ/1.0"

func fetchSource(t *testing.T, f *Fetcher, location string, hwid string, state FetchState) Refresh {
	t.Helper()
	return f.Fetch(context.Background(), NewRequest(testBasis, testUserAgent, domain.NewSecret(location), domain.NewSecret(hwid), state))
}

// recorder serves scripted responses and keeps the request headers it saw.
type recorder struct {
	mu      sync.Mutex
	headers []http.Header
	handle  func(w http.ResponseWriter, r *http.Request, call int)
}

func (rec *recorder) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	rec.mu.Lock()
	call := len(rec.headers)
	rec.headers = append(rec.headers, r.Header.Clone())
	rec.mu.Unlock()
	rec.handle(w, r, call)
}

func (rec *recorder) seen(i int) http.Header {
	rec.mu.Lock()
	defer rec.mu.Unlock()
	return rec.headers[i]
}

func fixture(t *testing.T, name string) []byte {
	t.Helper()
	b, err := os.ReadFile("testdata/" + name)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestFetchUpdatedThenUnchanged(t *testing.T) {
	body := fixture(t, "marzban.b64")
	title := "base64:" + base64.StdEncoding.EncodeToString([]byte("Marzban 🚀"))
	rec := &recorder{handle: func(w http.ResponseWriter, r *http.Request, call int) {
		if call == 0 {
			h := w.Header()
			h.Set("ETag", `"v1"`)
			h.Set("Last-Modified", "Tue, 03 Nov 2026 10:00:00 GMT")
			h.Set("Subscription-Userinfo", "upload=1024; download=2048; total=107374182400; expire=1798761600")
			h.Set("Profile-Update-Interval", "12")
			h.Set("Profile-Title", title)
			h.Set("Profile-Announce", "Maintenance%20on%20Friday")
			h.Set("Support-Url", "https://t.example.net/support")
			h.Set("Profile-Web-Page-Url", "https://panel.example.net/source/abc")
			h.Set("Subscription-Refill-Date", "1796083200")
			w.Write(body)
			return
		}
		if r.Header.Get("If-None-Match") == `"v1"` {
			w.Header().Set("Subscription-Userinfo", "upload=4096; download=8192; total=107374182400; expire=1798761600")
			w.WriteHeader(http.StatusNotModified)
			return
		}
		w.Write(body)
	}}
	srv := httptest.NewTLSServer(rec)
	defer srv.Close()
	f := testFetcher(t, Limits{})

	first := fetchSource(t, f, srv.URL+"/source/token", "hwid-123", FetchState{})
	if first.Outcome != fetch.Updated || first.Basis != (Basis{Source: "source-a", Revision: 3}) {
		t.Fatalf("first = %v %+v, want Updated for source-a@3 (status %+v)", first.Outcome, first.Basis, first.Next.Status())
	}
	if got := len(first.Document.Entries()); got != 4 {
		t.Fatalf("entries = %d, want 4", got)
	}
	if c := first.Document.Entries()[0].Country; c.Code != "DE" || c.Source != domain.CountryRule {
		t.Fatalf("country = %+v, want DE from the label rule", c)
	}
	if c := first.Document.Entries()[1].Country; c.Code != "NL" || c.Source != domain.CountryConfigFlag {
		t.Fatalf("country = %+v, want NL from the flag", c)
	}
	h := rec.seen(0)
	if h.Get("User-Agent") != "Happ/1.0" || h.Get("X-Hwid") != "hwid-123" || h.Get("If-None-Match") != "" {
		t.Fatalf("first request headers = %v", h)
	}
	meta := first.Next.Provider()
	expires, refills := time.Unix(1798761600, 0).UTC(), time.Unix(1796083200, 0).UTC()
	if meta.Title != "Marzban 🚀" || meta.Announcement != "Maintenance on Friday" ||
		meta.SupportURL != "https://t.example.net/support" || meta.ProfileURL != "https://panel.example.net/source/abc" ||
		meta.SuggestedRefresh != 12*time.Hour || *meta.Quota.Upload != 1024 || *meta.Quota.Download != 2048 ||
		*meta.Quota.Limit != 107374182400 || !meta.Quota.Expires.Equal(expires) || !meta.Quota.Refills.Equal(refills) ||
		!meta.Quota.ObservedAt.Equal(t0) {
		t.Fatalf("metadata = %+v", meta)
	}
	if s := first.Next.Status(); !s.CheckedAt.Equal(t0) || !s.UpdatedAt.Equal(t0) || s.Failures != 0 {
		t.Fatalf("status = %+v", s)
	}

	f.now = func() time.Time { return t0.Add(time.Hour) }
	second := fetchSource(t, f, srv.URL+"/source/token", "hwid-123", first.Next)
	h = rec.seen(1)
	if h.Get("If-None-Match") != `"v1"` || h.Get("If-Modified-Since") != "Tue, 03 Nov 2026 10:00:00 GMT" {
		t.Fatalf("validators not sent: %v", h)
	}
	if second.Outcome != fetch.Unchanged || len(second.Document.Entries()) != 0 {
		t.Fatalf("second = %v with %d entries, want Unchanged and no document", second.Outcome, len(second.Document.Entries()))
	}
	meta = second.Next.Provider()
	if meta.Title != "Marzban 🚀" || *meta.Quota.Upload != 4096 || meta.SuggestedRefresh != 12*time.Hour {
		t.Fatalf("304 metadata = %+v, want the old title and hint with the new quota", meta)
	}
	if s := second.Next.Status(); !s.CheckedAt.Equal(t0.Add(time.Hour)) || !s.UpdatedAt.Equal(t0) {
		t.Fatalf("status = %+v", s)
	}
	fetchSource(t, f, srv.URL+"/source/token", "", second.Next)
	if h := rec.seen(2); h.Get("If-None-Match") != `"v1"` || h.Get("X-Hwid") != "" {
		t.Fatalf("third request headers = %v, want kept validators and no HWID", h)
	}
}

func TestFetchFailuresKeepTheLastGoodState(t *testing.T) {
	tuicOnly := "tuic://d4d4d4d4-0000-4000-8000-000000000003:pw@tuic.example.net:443#tuic\n"
	rec := &recorder{handle: func(w http.ResponseWriter, r *http.Request, call int) {
		switch call {
		case 0:
			w.Header().Set("ETag", `"good"`)
			w.Header().Set("Profile-Title", "Good")
			w.Write(fixture(t, "marzban.b64"))
		case 1:
			w.Header().Set("ETag", `"bad"`)
			w.Write([]byte(tuicOnly))
		default:
			w.WriteHeader(http.StatusBadGateway)
		}
	}}
	srv := httptest.NewTLSServer(rec)
	defer srv.Close()
	f := testFetcher(t, Limits{})
	good := fetchSource(t, f, srv.URL, "", FetchState{})
	unusable := fetchSource(t, f, srv.URL, "", good.Next)
	if unusable.Outcome != fetch.FetchFailed || unusable.Next.Status().FailureCode != fetch.FailNoUsableEntries {
		t.Fatalf("unusable = %v %+v", unusable.Outcome, unusable.Next.Status())
	}
	bad := fetchSource(t, f, srv.URL, "", unusable.Next)
	if bad.Next.Status().FailureCode != "http_502" || bad.Next.Status().Failures != 2 {
		t.Fatalf("status = %+v, want two failures ending in http_502", bad.Next.Status())
	}
	if bad.Next.Provider().Title != "Good" {
		t.Fatal("a failure dropped the last good metadata")
	}
	fetchSource(t, f, srv.URL, "", bad.Next)
	if got := rec.seen(3).Get("If-None-Match"); got != `"good"` {
		t.Fatalf("If-None-Match = %q, want the validator of the last applied body", got)
	}
}

func TestFetchRetryAfter(t *testing.T) {
	for _, value := range []string{"600", t0.Add(10 * time.Minute).Format(http.TimeFormat)} {
		srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Retry-After", value)
			w.WriteHeader(http.StatusTooManyRequests)
		}))
		f := testFetcher(t, Limits{})
		r := fetchSource(t, f, srv.URL, "", FetchState{})
		srv.Close()
		floor := t0.Add(10 * time.Minute)
		if r.Outcome != fetch.FetchFailed || !r.Next.ManualDue(t0).Equal(floor) || r.Next.Due(testBasis.Source, domain.Remote{UserAgent: testUserAgent}).Before(floor) {
			t.Fatalf("Retry-After %q: manual %v, due %v; want both at or after %v", value, r.Next.ManualDue(t0), r.Next.Due(testBasis.Source, domain.Remote{UserAgent: testUserAgent}), floor)
		}
		if got := r.Next.ManualDue(floor.Add(time.Second)); !got.Equal(floor.Add(time.Second)) {
			t.Fatalf("an expired floor still delays manual refresh: %v", got)
		}
	}
}

func TestFetchGuards(t *testing.T) {
	big := strings.Repeat("vless://"+linkUUID+"@a.example.net:443?security=tls#x\n", 200)
	var gz bytes.Buffer
	zw := gzip.NewWriter(&gz)
	zw.Write([]byte(big))
	zw.Close()
	mux := http.NewServeMux()
	mux.HandleFunc("/big", func(w http.ResponseWriter, r *http.Request) { w.Write([]byte(big)) })
	mux.HandleFunc("/gzip", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Encoding", "gzip")
		w.Write(gz.Bytes())
	})
	// A whole answer, its gzip header sound and its first DEFLATE block of the reserved type 3.
	mux.HandleFunc("/corrupt-gzip", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Encoding", "gzip")
		w.Write(append(gz.Bytes()[:10:10], 0x07, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00))
	})
	mux.HandleFunc("/loop", func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, "/loop", http.StatusFound) })
	mux.HandleFunc("/ftp", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "ftp://files.example.net/source", http.StatusFound)
	})
	plain := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Error("a plain HTTP server was asked")
	}))
	defer plain.Close()
	mux.HandleFunc("/plain", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, plain.URL+"/source", http.StatusFound)
	})
	srv := httptest.NewTLSServer(mux)
	defer srv.Close()

	small := testFetcher(t, Limits{DecodedBytes: 4096})
	cases := []struct {
		name, location string
		code           fetch.FailureCode
		f              *Fetcher
	}{
		{"decoded size", srv.URL + "/big", fetch.FailTooLarge, small},
		{"gzip expansion", srv.URL + "/gzip", fetch.FailTooLarge, small},
		{"corrupt DEFLATE block", srv.URL + "/corrupt-gzip", fetch.FailBadEncoding, testFetcher(t, Limits{})},
		{"redirect loop", srv.URL + "/loop", fetch.FailTooManyRedirects, testFetcher(t, Limits{})},
		{"redirect off the web", srv.URL + "/ftp", fetch.FailRedirectRefused, testFetcher(t, Limits{})},
		{"redirect to plain HTTP", srv.URL + "/plain", fetch.FailRedirectRefused, testFetcher(t, Limits{})},
		{"plain HTTP", plain.URL + "/source", fetch.FailInvalidLocation, testFetcher(t, Limits{})},
		{"credentials in authority", strings.Replace(srv.URL, "https://", "https://user:pass@", 1), fetch.FailInvalidLocation, testFetcher(t, Limits{})},
		{"non-http scheme", "file:///etc/passwd", fetch.FailInvalidLocation, testFetcher(t, Limits{})},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			r := fetchSource(t, c.f, c.location, "", FetchState{})
			if r.Outcome != fetch.FetchFailed || r.Next.Status().FailureCode != c.code {
				t.Fatalf("outcome %v, status %+v; want %s", r.Outcome, r.Next.Status(), c.code)
			}
		})
	}
	t.Run("gzip within limits", func(t *testing.T) {
		if r := fetchSource(t, testFetcher(t, Limits{}), srv.URL+"/gzip", "", FetchState{}); r.Outcome != fetch.Updated {
			t.Fatalf("outcome %v, status %+v", r.Outcome, r.Next.Status())
		}
	})
}

func TestFetchRefusesNonPublicAddresses(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Error("a loopback server was reached")
	}))
	defer srv.Close()
	f, err := NewFetcher(Limits{}, CountryPolicy{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	r := f.Fetch(context.Background(), NewRequest(testBasis, testUserAgent, domain.NewSecret(srv.URL+"/s3cret-token"), domain.Secret{}, FetchState{}))
	if r.Next.Status().FailureCode != fetch.FailAddressBlocked {
		t.Fatalf("status = %+v, want %s", r.Next.Status(), fetch.FailAddressBlocked)
	}
}

func TestFetchCrossOriginRedirectDropsDeviceHeaders(t *testing.T) {
	target := &recorder{handle: func(w http.ResponseWriter, r *http.Request, call int) {
		w.Write(fixture(t, "marzban.b64"))
	}}
	other := httptest.NewTLSServer(target)
	defer other.Close()
	origin := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, other.URL+"/moved", http.StatusFound)
	}))
	defer origin.Close()
	state := advance(FetchState{}, &http.Response{StatusCode: http.StatusOK, Header: http.Header{"Etag": {`"v1"`}}}, nil, "", t0)
	r := fetchSource(t, testFetcher(t, Limits{}), origin.URL, "hwid-123", state)
	if r.Outcome != fetch.Updated {
		t.Fatalf("outcome %v, status %+v", r.Outcome, r.Next.Status())
	}
	h := target.seen(0)
	if h.Get("X-Hwid") != "" || h.Get("If-None-Match") != "" || h.Get("User-Agent") != "Happ/1.0" {
		t.Fatalf("cross-origin headers = %v, want the user agent only", h)
	}
}

// A redirect never carries the secret location as a Referer, on the same origin or off it.
func TestFetchRedirectsSendNoReferer(t *testing.T) {
	target := &recorder{handle: func(w http.ResponseWriter, r *http.Request, call int) {
		w.Write(fixture(t, "marzban.b64"))
	}}
	other := httptest.NewTLSServer(target)
	defer other.Close()
	var hop http.Header
	origin := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/hop":
			hop = r.Header.Clone()
			http.Redirect(w, r, other.URL+"/moved", http.StatusFound)
		default:
			http.Redirect(w, r, "/hop", http.StatusFound)
		}
	}))
	defer origin.Close()
	r := fetchSource(t, testFetcher(t, Limits{}), origin.URL+"/sub/secret-token?key=hunter2", "", FetchState{})
	if r.Outcome != fetch.Updated {
		t.Fatalf("outcome %v, status %+v", r.Outcome, r.Next.Status())
	}
	if hop == nil || hop.Get("Referer") != "" {
		t.Fatalf("same-origin hop headers = %v, want no Referer", hop)
	}
	if h := target.seen(0); h.Get("Referer") != "" {
		t.Fatalf("cross-origin Referer = %q", h.Get("Referer"))
	}
}

func failed(prev FetchState, status int, at time.Time) FetchState {
	return advance(prev, &http.Response{StatusCode: status, Header: http.Header{}}, nil, fetch.HTTPFailure(status), at)
}

func TestDueBackoffAndCadence(t *testing.T) {
	ok := advance(FetchState{}, &http.Response{StatusCode: http.StatusOK, Header: http.Header{"Profile-Update-Interval": {"2"}}}, nil, "", t0)
	within := func(t *testing.T, got time.Time, want time.Duration) {
		t.Helper()
		if d := got.Sub(t0); d < want || d > want+want/20 {
			t.Fatalf("due after %v, want %v plus at most 5%% jitter", d, want)
		}
	}
	t.Run("provider hint", func(t *testing.T) { within(t, ok.Due("x", domain.Remote{}), 2*time.Hour) })
	t.Run("owner interval wins", func(t *testing.T) {
		within(t, ok.Due("x", domain.Remote{RefreshEvery: 3 * time.Hour}), 3*time.Hour)
	})
	t.Run("clamped", func(t *testing.T) {
		within(t, ok.Due("x", domain.Remote{RefreshEvery: time.Minute}), fetch.MinRefresh)
		within(t, ok.Due("x", domain.Remote{RefreshEvery: 30 * 24 * time.Hour}), fetch.MaxRefresh)
	})
	t.Run("default", func(t *testing.T) {
		within(t, FetchState{checkedAt: t0}.Due("x", domain.Remote{}), fetch.DefaultRefresh)
	})
	t.Run("never fetched", func(t *testing.T) {
		if got := (FetchState{}).Due("x", domain.Remote{}); !got.IsZero() {
			t.Fatalf("due = %v, want now", got)
		}
	})
	t.Run("paused", func(t *testing.T) {
		if got := ok.Due("x", domain.Remote{Paused: true}); !got.Equal(fetch.Never) {
			t.Fatalf("due = %v, want Never", got)
		}
	})
	t.Run("failure steps", func(t *testing.T) {
		s := ok
		for _, want := range []time.Duration{time.Minute, 5 * time.Minute, 15 * time.Minute, time.Hour, time.Hour} {
			s = failed(s, http.StatusBadGateway, t0)
			within(t, s.Due("x", domain.Remote{RefreshEvery: 6 * time.Hour}), want)
		}
	})
	t.Run("steps capped by interval", func(t *testing.T) {
		s := failed(failed(failed(failed(ok, 502, t0), 502, t0), 502, t0), 502, t0)
		within(t, s.Due("x", domain.Remote{RefreshEvery: fetch.MinRefresh}), fetch.MinRefresh)
	})
	t.Run("auth failure jumps to the last step", func(t *testing.T) {
		within(t, failed(ok, http.StatusForbidden, t0).Due("x", domain.Remote{}), time.Hour)
	})
	t.Run("success resets failures", func(t *testing.T) {
		s := advance(failed(ok, 502, t0), &http.Response{StatusCode: http.StatusOK, Header: http.Header{}}, nil, "", t0)
		if s.Status().Failures != 0 || s.Status().FailureCode != "" {
			t.Fatalf("status = %+v", s.Status())
		}
		within(t, s.Due("x", domain.Remote{}), fetch.DefaultRefresh)
	})
	t.Run("jitter is keyed by id", func(t *testing.T) {
		a := ok.Due("a", domain.Remote{})
		if !a.Equal(ok.Due("a", domain.Remote{})) {
			t.Fatal("Due is not pure")
		}
		spread := map[time.Time]bool{}
		for _, id := range []domain.SourceID{"a", "b", "c", "d", "e"} {
			spread[ok.Due(id, domain.Remote{})] = true
		}
		if len(spread) < 3 {
			t.Fatalf("five sources share %d deadlines", len(spread))
		}
	})
}

func TestFetchStateRoundTrip(t *testing.T) {
	resp := &http.Response{StatusCode: http.StatusOK, Header: http.Header{
		"Etag":                  {`"v9"`},
		"Subscription-Userinfo": {"upload=0; download=5; total=0"},
		"Profile-Title":         {"Title"},
	}}
	s := failed(advance(FetchState{}, resp, nil, "", t0), http.StatusServiceUnavailable, t0.Add(time.Minute))
	s.retryAfter = t0.Add(time.Hour)
	data, err := s.MarshalBinary()
	if err != nil {
		t.Fatal(err)
	}
	var back FetchState
	if err := back.UnmarshalBinary(data); err != nil {
		t.Fatal(err)
	}
	bs, ss := back.Status(), s.Status()
	if !bs.CheckedAt.Equal(ss.CheckedAt) || !bs.UpdatedAt.Equal(ss.UpdatedAt) || bs.Failures != ss.Failures || bs.FailureCode != ss.FailureCode {
		t.Fatalf("status %+v, want %+v", bs, ss)
	}
	var source domain.Remote
	if !back.Due("x", source).Equal(s.Due("x", source)) || !back.ManualDue(t0).Equal(s.ManualDue(t0)) || back.etag != `"v9"` {
		t.Fatal("round trip changed scheduling or validators")
	}
	meta := back.Provider()
	if meta.Title != "Title" || *meta.Quota.Upload != 0 || *meta.Quota.Download != 5 || meta.Quota.Limit == nil || *meta.Quota.Limit != 0 {
		t.Fatalf("metadata = %+v, want upload 0, download 5, and a total of 0, which is unlimited", meta)
	}
	missing := providerMetadata(http.Header{"Subscription-Userinfo": {"upload=1; download=2"}}, t0, nil)
	if missing.Quota.Limit != nil {
		t.Fatalf("no total reads as %d, want unknown", *missing.Quota.Limit)
	}
	if err := back.UnmarshalBinary([]byte("not json")); err == nil {
		t.Fatal("garbage decoded")
	}
}

func TestNewFetcherRejectsBadCountryRules(t *testing.T) {
	for _, rule := range []CountryRule{{Regex: "(", Country: "DE"}, {Regex: "x", Country: "Germany"}} {
		if _, err := NewFetcher(Limits{}, CountryPolicy{LabelRules: []CountryRule{rule}}, nil); err == nil {
			t.Errorf("rule %+v accepted", rule)
		}
	}
}

// A state without validators asks unconditionally, whichever of the two the provider gave.
func TestFetchWithoutValidatorsIsUnconditional(t *testing.T) {
	for header, conditional := range map[string]string{"Etag": "If-None-Match", "Last-Modified": "If-Modified-Since"} {
		t.Run(conditional, func(t *testing.T) {
			rec := &recorder{handle: func(w http.ResponseWriter, r *http.Request, _ int) {
				if r.Header.Get(conditional) != "" {
					w.WriteHeader(http.StatusNotModified)
					return
				}
				w.Header().Set(header, map[string]string{"Etag": `"v1"`, "Last-Modified": "Tue, 03 Nov 2026 10:00:00 GMT"}[header])
				fmt.Fprint(w, vless("DE"))
			}}
			srv := httptest.NewTLSServer(rec)
			defer srv.Close()
			f := testFetcher(t, Limits{})
			first := fetchSource(t, f, srv.URL, "", FetchState{})
			if again := fetchSource(t, f, srv.URL, "", first.Next); again.Outcome != fetch.Unchanged {
				t.Fatalf("with validators: outcome %v, want Unchanged", again.Outcome)
			}
			if again := fetchSource(t, f, srv.URL, "", first.Next.WithoutValidators()); again.Outcome != fetch.Updated {
				t.Fatalf("without validators: outcome %v, want Updated", again.Outcome)
			}
			if sent := rec.seen(2); sent.Get("If-None-Match") != "" || sent.Get("If-Modified-Since") != "" {
				t.Errorf("sent %v", sent)
			}
		})
	}
}

func TestFetchRefusesA304ToAnUnconditionalRequest(t *testing.T) {
	other := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNotModified)
	}))
	defer other.Close()
	origin := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, other.URL+"/moved", http.StatusFound)
	}))
	defer origin.Close()
	state := advance(FetchState{}, &http.Response{StatusCode: http.StatusOK, Header: http.Header{"Etag": {`"v1"`}}}, nil, "", t0)
	r := fetchSource(t, testFetcher(t, Limits{}), origin.URL, "", state)
	if r.Outcome != fetch.FetchFailed || r.Next.Status().FailureCode != fetch.FailUnexpected304 {
		t.Fatalf("outcome %v, status %+v, want FetchFailed %s", r.Outcome, r.Next.Status(), fetch.FailUnexpected304)
	}
}

func TestFetchIgnoresDatesItCannotStore(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Subscription-Userinfo", "upload=1; download=2; expire=9223372036854775807")
		w.Header().Set("Subscription-Refill-Date", "253402300800") // 10000-01-01.
		w.Write([]byte(vless("DE")))
	}))
	defer srv.Close()
	r := fetchSource(t, testFetcher(t, Limits{}), srv.URL, "", FetchState{})
	if r.Outcome != fetch.Updated {
		t.Fatalf("outcome %v, status %+v", r.Outcome, r.Next.Status())
	}
	q := r.Next.Provider().Quota
	if q.Expires != nil || q.Refills != nil || q.Upload == nil || *q.Upload != 1 {
		t.Fatalf("quota = %+v, want the counters without the dates", q)
	}
	encoded, err := r.Next.MarshalBinary()
	if err != nil {
		t.Fatalf("MarshalBinary = %v", err)
	}
	var back FetchState
	if err := back.UnmarshalBinary(encoded); err != nil {
		t.Fatalf("UnmarshalBinary = %v", err)
	}
}

func TestProviderMetadataReadsEitherAnnouncementHeader(t *testing.T) {
	location, _ := url.Parse("https://panel.example.net/api/source/Secret-Token1")
	for _, c := range []struct {
		name, profile, happ, want string
	}{
		{"none", "", "", ""},
		{"the profile's", "Friday", "", "Friday"},
		{"Happ's", "", "base64:" + base64.StdEncoding.EncodeToString([]byte("Пятница")), "Пятница"},
		{"both", "Friday", "Saturday", "Friday"},
		{"Happ's that names the location", "", "Your link: Secret-Token1", ""},
	} {
		h := http.Header{}
		h.Set("Profile-Announce", c.profile)
		h.Set("announce", c.happ)
		if got := providerMetadata(h, t0, location).Announcement; got != c.want {
			t.Errorf("%s: announcement = %q, want %q", c.name, got, c.want)
		}
	}
}

func TestProviderMetadataNeverNamesTheLocation(t *testing.T) {
	location, err := url.Parse("https://panel.example.net/api/source/Secret-Token1?key=abc123")
	if err != nil {
		t.Fatal(err)
	}
	h := http.Header{}
	h.Set("Profile-Web-Page-Url", "https://panel.example.net/api/source/Secret-Token1")
	h.Set("Support-Url", "https://panel.example.net/support?key=abc123")
	h.Set("Profile-Announce", "Your link: Secret-Token1")
	h.Set("Profile-Title", "Acme")
	meta := providerMetadata(h, t0, location)
	if meta.ProfileURL != "" {
		t.Errorf("profile URL kept: %s", meta.ProfileURL)
	}
	if meta.Announcement != "" {
		t.Errorf("announcement kept: %s", meta.Announcement)
	}
	if meta.Title != "Acme" {
		t.Errorf("title = %q", meta.Title)
	}
	location, _ = url.Parse("https://panel.example.net/source/token")
	h = http.Header{}
	h.Set("Support-Url", "https://t.me/support")
	if got := providerMetadata(h, t0, location).SupportURL; got != "https://t.me/support" {
		t.Errorf("an unrelated link was dropped: %q", got)
	}
}

// Whatever part of a location holds its token, no metadata repeats it, and a word the location shares
// with a provider's text hides nothing.
func TestProviderMetadataIsHiddenByTokensAndNotByWords(t *testing.T) {
	const token, panel = "aB3dE5fG7hJ9kL1m", "https://panel.example.net"
	for _, c := range []struct {
		name, location, said string
		kept                 bool
	}{
		{"a token mid-path", "/sub/" + token + "/clash", panel + "/sub/" + token, false},
		{"a token before an extension", "/files/" + token + ".yaml", panel + "/u/" + token, false},
		{"one of several parameters", "/client/subscribe?token=" + token + "&flag=meta", panel + "/#/?t=" + token, false},
		{"a short one of several", "/client/subscribe?key=abc123&flag=meta", panel + "/support?key=abc123", false},
		{"a parameter that is all token", "/sub?" + token, panel + "/u/" + token, false},
		{"an escaped token", "/sub?token=aB3d%2BE5fG%2F7hJ9", panel + "/u/aB3d%2BE5fG%2F7hJ9", false},
		{"lower case hex", "/sub/deadbeefdeadbeef/json", panel + "/u/deadbeefdeadbeef", false},
		{"the location itself", "/lists/mine", panel + "/lists/mine", false},
		{"a query that is a short word", "/?azbycxdwevfu", panel + "/?azbycxdwevfu", false},
		{"its token elsewhere", "/?azbycxdwevfu", panel + "/u/azbycxdwevfu", false},
		{"a bare parameter of several", "/sub?azbycxdw&flag=meta", panel + "/u/azbycxdw", false},
		{"a name with an empty value", "/sub?azbycxdw=", panel + "/u/azbycxdw", false},
		{"a short query", "/sub?q7", panel + "/u/q7", false},
		{"a lower case value", "/sub?token=azbycxdwevfu", panel + "/u/azbycxdwevfu", false},
		{"a lower case segment", "/sub/azbycxdwevfu", panel + "/u/azbycxdwevfu", false},
		{"a lower case segment mid-path", "/azbycxdw/clash", panel + "/azbycxdw/", false},
		{"a short segment", "/sub/a1b2", panel + "/u/a1b2", false},
		{"a segment of words that aren't a panel's", "/correct-horse/sub", panel + "/correct-horse", false},
		{"a short segment within a word", "/sub/able", panel + "/tables", true},
		{"a route's compound", "/clash-meta/sub.yaml?token=" + token, panel + "/clash-meta", true},
		{"a route's word", "/api/v1/client/subscribe?token=" + token, panel + "/#/subscribe", true},
		{"a client's name", "/" + token + "/sing-box", panel + "/help/sing-box", true},
		{"a parameter's word", "/sub?token=" + token + "&flag=shadowrocket", panel + "/help/shadowrocket", true},
		{"the panel itself", "/", panel + "/", true},
		{"a token too short to be one", "/client/subscribe?token=q7&flag=meta", panel + "/u/q7", false},
		{"a token of a panel's words", "/client/subscribe?token=private-access-token&flag=meta", panel + "/u/private-access-token", false},
		{"a credential by a compound name", "/sub?access_token=home&flag=meta", panel + "/u/home", false},
		{"one in camel case", "/sub?subKey=home", panel + "/u/home", false},
		{"one in brackets", "/sub?token%5B%5D=home", panel + "/u/home", false},
		{"one with a semicolon", "/sub?key=a;b&flag=meta", panel + "/u/a;b", false},
		{"an escaped one", "/sub?password=q%2F7", panel + "/u/q%2F7", false},
		{"one with a plus for its space", "/sub?pass=my+vpn", panel + "/u/my%20vpn", false},
		{"what's beside a credential", "/sub?token=q7&flag=meta", panel + "/help/meta", true},
		{"a short credential within a word", "/sub?token=q7", panel + "/seq77", true},
	} {
		location, err := url.Parse(panel + c.location)
		if err != nil {
			t.Fatal(err)
		}
		want := ""
		if c.kept {
			want = c.said
		}
		h := http.Header{"Profile-Web-Page-Url": {c.said}, "Announce": {"See " + c.said}}
		meta := providerMetadata(h, t0, location)
		if meta.ProfileURL != want {
			t.Errorf("%s: profile URL %q, want %q", c.name, meta.ProfileURL, want)
		}
		if (meta.Announcement != "") != c.kept {
			t.Errorf("%s: announcement %q", c.name, meta.Announcement)
		}
	}
}

// What an earlier release kept of a location goes with the next fetch, whatever it answers.
func TestAKeptLocationGoesWithTheNextFetch(t *testing.T) {
	location, _ := url.Parse("https://panel.example.net/?azbycxdwevfu")
	prev := FetchState{metadata: domain.ProviderMetadata{Title: "Acme", ProfileURL: location.String()}}
	for name, c := range map[string]struct {
		resp    *http.Response
		failure fetch.FailureCode
	}{
		"not modified":  {resp: &http.Response{StatusCode: http.StatusNotModified, Header: http.Header{}}},
		"a refused 200": {resp: &http.Response{StatusCode: http.StatusOK, Header: http.Header{"Profile-Web-Page-Url": {location.String()}}}, failure: fetch.FailNoUsableEntries},
		"no answer":     {failure: fetch.FailTimeout},
	} {
		if meta := advance(prev, c.resp, location, c.failure, t0).Provider(); meta.ProfileURL != "" || meta.Title != "Acme" {
			t.Errorf("%s: metadata %+v", name, meta)
		}
	}
}

// A declined document brings back nothing an earlier release kept of the location.
func TestAKeptLocationGoesWithADeclinedDocument(t *testing.T) {
	for _, token := range []string{"q7", "private-access-token"} {
		location := "https://panel.example.net/client/subscribe?token=" + token + "&flag=meta"
		prev := FetchState{metadata: domain.ProviderMetadata{Title: "Acme", Announcement: "Yours is " + token, SupportURL: location, ProfileURL: "https://panel.example.net/u/" + token}}
		expires := t0.Add(-time.Hour)
		declined := FetchState{metadata: domain.ProviderMetadata{Quota: domain.Quota{Expires: &expires, ObservedAt: t0}}}
		meta := declined.Unapplied(prev, domain.NewSecret(location)).Provider()
		if meta.Title != "Acme" || meta.Announcement != "" || meta.SupportURL != "" || meta.ProfileURL != "" || meta.Quota.Expires == nil {
			t.Errorf("%s: metadata %+v", token, meta)
		}
	}
}

// A provider that ends a subscription answers 200 with its notices for a body and the
// expiry in its headers. The body is refused, but the headers still count; only a 200's.
func TestFetchARefused200StillReadsItsHeaders(t *testing.T) {
	future, past := t0.Add(30*24*time.Hour), t0.Add(-time.Hour)
	notices := `[{"remarks":"🚨 Subscription expired","outbounds":[` + trojanAt("proxy", "0.0.0.0", 1) + `]},
		{"remarks":"Renew at @bot","outbounds":[` + trojanAt("proxy", "0.0.0.0", 1) + `]}]`
	rec := &recorder{handle: func(w http.ResponseWriter, r *http.Request, call int) {
		h := w.Header()
		switch call {
		case 0:
			h.Set("ETag", `"good"`)
			h.Set("Profile-Title", "Good")
			h.Set("Support-Url", "https://t.example.net/support")
			h.Set("Subscription-Userinfo", fmt.Sprintf("upload=1; download=2; total=3; expire=%d", future.Unix()))
			w.Write(fixture(t, "marzban.b64"))
		case 1:
			h.Set("ETag", `"expired"`)
			h.Set("Subscription-Userinfo", fmt.Sprintf("expire=%d", past.Unix()))
			h.Set("Profile-Announce", "Renew%20at%20%40bot")
			w.Write([]byte(notices))
		case 2:
			w.Write([]byte("<html>junk</html>"))
		case 3:
			h.Set("Subscription-Userinfo", fmt.Sprintf("expire=%d", future.Unix()))
			h.Set("Profile-Title", "Error page")
			w.WriteHeader(http.StatusInternalServerError)
		default:
			h.Set("Profile-Title", "Forbidden")
			w.WriteHeader(http.StatusForbidden)
		}
	}}
	srv := httptest.NewTLSServer(rec)
	defer srv.Close()
	f := testFetcher(t, Limits{})
	good := fetchSource(t, f, srv.URL, "", FetchState{})
	expired := fetchSource(t, f, srv.URL, "", good.Next)
	if expired.Outcome != fetch.FetchFailed || expired.Next.Status().FailureCode != fetch.FailNoUsableEntries {
		t.Fatalf("expired = %v %+v, want a FailNoUsableEntries failure", expired.Outcome, expired.Next.Status())
	}
	meta := expired.Next.Provider()
	if meta.Quota.Expires == nil || !meta.Quota.Expires.Equal(past) || meta.Quota.Upload != nil {
		t.Fatalf("quota = %+v, want the 200's expiry alone", meta.Quota)
	}
	if meta.Title != "Good" || meta.SupportURL != "https://t.example.net/support" || meta.Announcement != "Renew at @bot" {
		t.Fatalf("metadata = %+v, want the 200's announcement beside the fields it left out", meta)
	}
	if s := expired.Next.Status(); !s.UpdatedAt.Equal(good.Next.Status().UpdatedAt) || s.Failures != 1 {
		t.Fatalf("status = %+v, want one failure and the last applied body's update time", s)
	}
	junk := fetchSource(t, f, srv.URL, "", expired.Next)
	if junk.Outcome != fetch.FetchFailed || !reflect.DeepEqual(junk.Next.Provider(), meta) {
		t.Fatalf("junk = %v %+v, want a failure that keeps %+v", junk.Outcome, junk.Next.Provider(), meta)
	}
	for _, code := range []fetch.FailureCode{"http_500", "http_403"} {
		r := fetchSource(t, f, srv.URL, "", junk.Next)
		if r.Next.Status().FailureCode != code || !reflect.DeepEqual(r.Next.Provider(), meta) {
			t.Fatalf("%s: %+v %+v, want a failure that reads no headers", code, r.Next.Status(), r.Next.Provider())
		}
		junk = r
	}
	if got := rec.seen(4).Get("If-None-Match"); got != `"good"` {
		t.Fatalf("If-None-Match = %q, want the validator of the last applied body", got)
	}
}

// A refresh the controller declines keeps the last applied body's update time, takes the
// check and the provider's word, and drops the validators.
func TestFetchStateUnapplied(t *testing.T) {
	past := t0.Add(-time.Hour)
	rec := &recorder{handle: func(w http.ResponseWriter, r *http.Request, call int) {
		h := w.Header()
		switch call {
		case 0:
			h.Set("ETag", `"good"`)
			h.Set("Last-Modified", "Tue, 03 Nov 2026 10:00:00 GMT")
			h.Set("Profile-Title", "Good")
		case 1:
			h.Set("ETag", `"dummy"`)
			h.Set("Last-Modified", "Wed, 04 Nov 2026 10:00:00 GMT")
			h.Set("Subscription-Userinfo", fmt.Sprintf("expire=%d", past.Unix()))
		}
		w.Write(fixture(t, "marzban.b64"))
	}}
	srv := httptest.NewTLSServer(rec)
	defer srv.Close()
	f := testFetcher(t, Limits{})
	good := fetchSource(t, f, srv.URL, "", FetchState{})
	f.now = func() time.Time { return t0.Add(time.Hour) }
	dummy := fetchSource(t, f, srv.URL, "", good.Next)
	if dummy.Outcome != fetch.Updated {
		t.Fatalf("dummy = %v, want Updated", dummy.Outcome)
	}
	kept := dummy.Next.Unapplied(good.Next, domain.NewSecret(srv.URL))
	if s := kept.Status(); !s.CheckedAt.Equal(t0.Add(time.Hour)) || !s.UpdatedAt.Equal(t0) || s.Failures != 0 || s.FailureCode != "" {
		t.Fatalf("status = %+v, want this check over the applied body's update time", s)
	}
	if meta := kept.Provider(); meta.Title != "Good" || meta.Quota.Expires == nil || !meta.Quota.Expires.Equal(past) {
		t.Fatalf("metadata = %+v, want the new expiry beside the old title", meta)
	}
	fetchSource(t, f, srv.URL, "", kept)
	if h := rec.seen(2); h.Get("If-None-Match") != "" || h.Get("If-Modified-Since") != "" {
		t.Fatalf("validators sent after a declined body: %v", h)
	}
}
