package rulelist

import (
	"bufio"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"sidegate/internal/domain"
	"sidegate/internal/fetch"
)

func sample(t *testing.T, name string) string {
	t.Helper()
	body, err := os.ReadFile("testdata/roscomvpn/" + name)
	if err != nil {
		t.Fatal(err)
	}
	return string(body)
}

func parsedProfile(t *testing.T, text string) Profile {
	t.Helper()
	p, err := ParseProfile(text)
	if err != nil {
		t.Fatal(err)
	}
	return p
}

// The community's own profiles read as they route: three Sites buckets and one Ip bucket, blocked,
// proxied and sent direct in that order, the rest proxied, and every DNS and client field reported
// and never applied.
func TestTheRoscomvpnProfilesRead(t *testing.T) {
	happ, incy := parsedProfile(t, sample(t, "happ_default.json")), parsedProfile(t, sample(t, "incy_default.json"))
	wantIgnored := []string{"DnsHosts", "DomesticDNSDomain", "DomesticDNSIP", "DomesticDNSType", "DomesticDns", "FakeDNS", "LastUpdated",
		"RemoteDNSDomain", "RemoteDNSIP", "RemoteDNSType", "RemoteDns", "UseChunkFiles"}
	for name, p := range map[string]Profile{"happ": happ, "incy": incy} {
		if p.Name != "RoscomVPN" || !p.GlobalProxy || p.DefaultExit() != domain.ActionProxy || p.RouteOrderText() != "block-proxy-direct" || p.DomainStrategy != "IPIfNonMatch" {
			t.Errorf("%s: %+v", name, p)
		}
		if got := p.Order(); !slices.Equal(got, []domain.ProfileBucket{domain.BlockSites, domain.ProxySites, domain.DirectSites, domain.DirectIP}) {
			t.Errorf("%s: order %v", name, got)
		}
		if !slices.Equal(p.Ignored, wantIgnored) {
			t.Errorf("%s: ignored %v", name, p.Ignored)
		}
		for b, tags := range map[domain.ProfileBucket][]string{
			domain.BlockSites:  {"category-ads", "torrent", "win-spy"},
			domain.ProxySites:  {"github", "google-play", "telegram", "twitch-ads", "youtube"},
			domain.DirectSites: {"apple", "category-ru", "epicgames", "escapefromtarkov", "faceit", "microsoft", "pinterest", "private", "riot", "steam", "twitch", "whitelist"},
			domain.DirectIP:    {"direct", "private"},
			domain.BlockIP:     nil,
			domain.ProxyIP:     nil,
		} {
			spec, present := p.Buckets[b]
			if present != (tags != nil) || !slices.Equal(spec.Tags, tags) || spec.Skipped != skips(0, 0, 0) { // An empty bucket is none.
				t.Errorf("%s: %s is %+v, %t", name, b, spec, present)
			}
		}
	}
	if !strings.Contains(happ.GeositeURL, "roscomvpn-geosite@") || strings.Contains(incy.GeositeURL, "@") || !strings.HasSuffix(incy.GeoIPURL, "/release/geoip.dat") {
		t.Errorf("bundle URLs %q %q", happ.GeositeURL, incy.GeositeURL)
	}
	if happ.Fingerprint != incy.Fingerprint || len(happ.Fingerprint) != 64 {
		t.Errorf("one policy, two fingerprints: %s %s", happ.Fingerprint, incy.Fingerprint)
	}
	if again := parsedProfile(t, strings.ReplaceAll(sample(t, "happ_default.json"), "\n", "\r\n  ")); again.Fingerprint != happ.Fingerprint {
		t.Error("the fingerprint moved with the whitespace")
	}
	for _, change := range []struct{ from, to string }{
		{`"RouteOrder": "block-proxy-direct"`, `"RouteOrder": "direct-proxy-block"`},
		{`"GlobalProxy": "true"`, `"GlobalProxy": "false"`},
		{`"BlockIp": []`, `"BlockIp": ["1.2.3.0/24"]`},
	} {
		if moved := parsedProfile(t, strings.Replace(sample(t, "happ_default.json"), change.from, change.to, 1)); moved.Fingerprint == happ.Fingerprint {
			t.Errorf("%s kept the fingerprint", change.to)
		}
	}
	if moved := parsedProfile(t, strings.Replace(sample(t, "happ_default.json"), `"geosite:github",`, "", 1)); moved.Fingerprint != happ.Fingerprint {
		t.Error("a tag of a bucket that still names something moved the fingerprint")
	}
}

// A deeplink pasted, or given where a URL belongs, has no URL to read again, so it is refused.
func TestAPastedDeeplinkIsRefused(t *testing.T) {
	link := sample(t, "happ_default.deeplink")
	if !IsDeeplink(link) || !IsDeeplink("  INCY://routing/onadd/x") || IsDeeplink("https://example.com/happ://") {
		t.Error("deeplinks aren't known")
	}
	if _, err := ParseProfile(link); !errors.Is(err, ErrNotProfile) {
		t.Errorf("a deeplink parses as a profile: %v", err)
	}
	for _, strict := range []bool{true, false} {
		if _, err := Parse(link, strict); !errors.Is(err, ErrDeeplinkNotSupported) {
			t.Errorf("pasted, strict %t: %v", strict, err)
		}
	}
}

// A routing deeplink a URL serves reads as the profile it embeds, whatever its case and base64, and
// one of another kind, or embedding no profile, is refused.
func TestAServedDeeplinkReadsAsItsProfile(t *testing.T) {
	happ, incy := parsedProfile(t, sample(t, "happ_default.json")), parsedProfile(t, sample(t, "incy_default.json"))
	if p, err := readProfile(bufio.NewReader(strings.NewReader(sample(t, "happ_default.deeplink")))); err != nil || !reflect.DeepEqual(p, happ) {
		t.Errorf("the Happ deeplink: %+v, %v", p, err)
	}
	incyJSON := []byte(sample(t, "incy_default.json"))
	for _, link := range []string{
		"incy://routing/onadd/" + base64.StdEncoding.EncodeToString(incyJSON),
		"\xef\xbb\xbf\n  INCY://Routing/OnAdd/" + base64.RawURLEncoding.EncodeToString(incyJSON) + "\r\n",
		"incy://routing/onadd/" + base64.URLEncoding.EncodeToString(incyJSON),
	} {
		if p, err := servedProfile(link); err != nil || !reflect.DeepEqual(p, incy) {
			t.Errorf("%.40q: %+v, %v", link, p, err)
		}
	}
	for link, want := range map[string]error{
		"happ://routing/onadd/not*base64":                                                                                         ErrDeeplinkNotSupported,
		"happ://routing/onadd/" + base64.StdEncoding.EncodeToString(incyJSON) + "===":                                             ErrDeeplinkNotSupported,
		"happ://routing/onadd/" + base64.StdEncoding.EncodeToString([]byte("{\"Name\":\"\xff\",\"BlockSites\":[\"a.example\"]}")): ErrDeeplinkNotSupported,
		"happ://add/" + base64.StdEncoding.EncodeToString(incyJSON):                                                               ErrDeeplinkNotSupported,
		"happ://routing/onadd/" + base64.StdEncoding.EncodeToString([]byte(`{"version":2}`)):                                      ErrDeeplinkNotSupported,
		"happ://routing/onadd/" + base64.StdEncoding.EncodeToString([]byte(`{"BlockSites":["a.example"],"ProxySites":{}}`)):       ErrMalformedProfile,
		"happ://routing/onadd/" + strings.Repeat("A", MaxProfileBytes):                                                            ErrTooLarge,
	} {
		if _, err := servedProfile(link); !errors.Is(err, want) {
			t.Errorf("%.40q: %v, want %v", link, err, want)
		}
	}
}

// A URL that serves a routing deeplink is a profile's, inspected and read as its JSON's would be, and
// one that serves a deeplink of another kind is refused as one.
func TestAURLThatServesADeeplinkIsAProfile(t *testing.T) {
	f, ps := newProfileServer(t)
	testBundles(ps)
	ps.set("/profile.deeplink", append([]byte("happ://routing/onadd/"), base64.StdEncoding.EncodeToString(ps.profile(`"BlockSites":["geosite:ads"],"DirectIp":["geoip:direct"]`))...))
	ps.set("/add.deeplink", []byte("happ://add/"+base64.StdEncoding.EncodeToString([]byte("https://sub.example/x"))))
	got, code := f.Inspect(context.Background(), domain.NewSecret(ps.srv.URL+"/profile.deeplink"))
	if code != "" || got.Format != FormatProfile || got.Profile == nil || got.Profile.Name != "Test" || len(got.Profile.Buckets) != 2 {
		t.Errorf("inspected: %+v, %s", got, code)
	}
	read := ps.read(f, "/profile.deeplink")
	if read.Outcome != fetch.Updated || read.Profile == nil || len(read.Profile.Buckets[domain.BlockSites].Domains) != 1 || len(read.Profile.Buckets[domain.DirectIP].IPs) != 1 {
		t.Errorf("read: %+v", read)
	}
	if single := readSingle(f, ps.srv.URL+"/profile.deeplink", domain.FeedFetch{}); single.Next.Failure != string(FailFormatChanged) {
		t.Errorf("a single list that is now a profile: %+v", single.Next)
	}
	if _, code := f.Inspect(context.Background(), domain.NewSecret(ps.srv.URL+"/add.deeplink")); code != FailDeeplinkNotSupported {
		t.Errorf("another kind inspected: %s", code)
	}
	for _, read := range []SourceRead{ps.read(f, "/add.deeplink"), readSingle(f, ps.srv.URL+"/add.deeplink", domain.FeedFetch{})} {
		if read.Next.Failure != string(FailDeeplinkNotSupported) {
			t.Errorf("another kind read: %+v", read.Next)
		}
	}
}

// A sing-box rule-set holds no bucket, so it is never read as a profile, and a profile holds at least
// one bucket as an array.
func TestOnlyAProfileIsAProfile(t *testing.T) {
	for _, text := range []string{`{"version":2,"rules":[{"domain":["a.example"]}]}`, `{"BlockSites":"geosite:ads"}`, `{"Name":"x","RouteOrder":"block-proxy-direct"}`, `["BlockSites"]`, `{"BlockSites":[}`} {
		if _, err := ParseProfile(text); !errors.Is(err, ErrNotProfile) {
			t.Errorf("%s: %v", text, err)
		}
	}
	if p, err := ParseProfile(`{"blocksites":[],"ProxySites":null}`); err != nil || len(p.Buckets) != 0 || len(p.Order()) != 0 {
		t.Errorf("an empty bucket by another case: %+v, %v", p, err)
	}
	for _, text := range []string{`{"BlockSites":["a.example"],"ProxySites":{}}`, `{"BlockSites":["a.example"],"DirectIp":7}`, `{"BlockSites":["a.example"],"BlockIp":"1.2.3.0/24"}`} {
		if _, err := ParseProfile(text); !errors.Is(err, ErrMalformedProfile) {
			t.Errorf("a bucket of the wrong type, %s: %v", text, err)
		}
	}
	big := `{"BlockSites":["a.example"],"Pad":"` + strings.Repeat("x", MaxProfileBytes) + `"}`
	if _, err := ParseProfile(big); !errors.Is(err, ErrTooLarge) {
		t.Errorf("a profile past its cap: %v", err)
	}
	if p, err := ParseProfile(`{"BlockSites":["a.example"],"RouteOrder":"block-block-direct","GlobalProxy":false}`); err != nil || p.RouteOrder != DefaultRouteOrder || p.DefaultExit() != domain.ActionDirect {
		t.Errorf("a bad route order: %+v, %v", p, err)
	}
}

// A bucket's own entries are read as a pasted list's are, and what its kind can't hold is skipped.
func TestABucketsOwnEntries(t *testing.T) {
	p := parsedProfile(t, `{
		"RouteOrder": "direct-proxy-block",
		"BlockSites": ["full:a.example", "domain:b.example", "c.example", "+.youtube", "regexp:.*", "keyword:ads", "geoip:cn", "1.2.3.0/24", "GEOSITE:Ads", "geosite:ads@cn", 7],
		"BlockIp": ["1.2.3.0/24", "10.0.0.0/8", "2001:db8::/32", "geoip:!cn", "geosite:ads", "a.example", "GEOIP:CN"],
		"DirectSites": ["d.example"],
		"ProxyIp": []
	}`)
	sites, ips := p.Buckets[domain.BlockSites], p.Buckets[domain.BlockIP]
	if !slices.Equal(sites.Tags, []string{"ads"}) || !slices.Equal(sites.exact, []string{"a.example"}) || !slices.Equal(sites.suffixes, []string{"b.example", "c.example", "youtube"}) || sites.Skipped != skips(0, 2, 4) {
		t.Errorf("sites %+v", sites)
	}
	if !slices.Equal(ips.Tags, []string{"cn"}) || len(ips.ranges) != 2 || ips.Skipped != skips(1, 0, 3) {
		t.Errorf("ips %+v", ips)
	}
	if got := p.Order(); !slices.Equal(got, []domain.ProfileBucket{domain.DirectSites, domain.BlockSites, domain.BlockIP}) {
		t.Errorf("order %v", got)
	}
}

// profileServer serves a profile and its bundles, counting each path's requests and keeping their
// headers.
type profileServer struct {
	mu      sync.Mutex
	srv     *httptest.Server
	paths   map[string][]byte
	asked   map[string]int
	headers map[string][]http.Header
	serve   map[string]http.HandlerFunc
}

func newProfileServer(t *testing.T) (*Fetcher, *profileServer) {
	t.Helper()
	ps := &profileServer{paths: map[string][]byte{}, asked: map[string]int{}, headers: map[string][]http.Header{}, serve: map[string]http.HandlerFunc{}}
	f, srv := served(t, func(w http.ResponseWriter, r *http.Request) {
		ps.mu.Lock()
		ps.asked[r.URL.Path]++
		ps.headers[r.URL.Path] = append(ps.headers[r.URL.Path], r.Header.Clone())
		body, ok := ps.paths[r.URL.Path]
		custom := ps.serve[r.URL.Path]
		ps.mu.Unlock()
		switch {
		case custom != nil:
			custom(w, r)
		case !ok:
			http.NotFound(w, r)
		default:
			w.Write(body)
		}
	})
	ps.srv = srv
	return f, ps
}

func (ps *profileServer) set(path string, body []byte) {
	ps.mu.Lock()
	defer ps.mu.Unlock()
	ps.paths[path] = body
}

func (ps *profileServer) count(path string) int {
	ps.mu.Lock()
	defer ps.mu.Unlock()
	return ps.asked[path]
}

// profile is a profile naming the server's bundles.
func (ps *profileServer) profile(buckets string) []byte {
	return fmt.Appendf(nil, `{"Name":"Test","GlobalProxy":"false","RouteOrder":"block-proxy-direct","Geositeurl":"%s/geosite.dat","Geoipurl":"%s/geoip.dat",%s}`, ps.srv.URL, ps.srv.URL, buckets)
}

func testBundles(ps *profileServer) {
	ps.set("/geosite.dat", bundleOf(
		geoSite("ads", site{geoRootDomain, "ads.example"}, site{geoRegex, `^ad\d+$`}),
		geoSite("video", site{geoRootDomain, "video.example"}, site{geoFull, "cdn.video.example"}),
		geoSite("ru", site{geoRootDomain, "yandex"}, site{geoRootDomain, "ru.example"}),
	))
	ps.set("/geoip.dat", bundleOf(geoIP("direct", false, "5.5.5.0/24"), geoIP("private", false, "10.0.0.0/8")))
}

// read reads the server's profile at path as a rule source, by a URL that carries a token.
func (ps *profileServer) read(f *Fetcher, path string) SourceRead {
	return ps.readCtx(context.Background(), f, path)
}

func (ps *profileServer) readCtx(ctx context.Context, f *Fetcher, path string) SourceRead {
	return f.Read(ctx, SourceRequest{Basis: SourceBasis{Source: "p", Revision: 1}, Location: domain.NewSecret(ps.srv.URL + path + "?token=secret-token"), Holds: domain.HoldsProfile})
}

// Every bucket a profile holds is read of one fetch, each bundle once between them, and a bucket of
// its own entries alone reads no bundle.
func TestEachBundleIsReadOnceForEveryBucket(t *testing.T) {
	f, ps := newProfileServer(t)
	testBundles(ps)
	ps.set("/profile", ps.profile(`"BlockSites":["geosite:ads","full:x.example"],"ProxySites":["geosite:video","geosite:ads"],"DirectSites":["geosite:ru"],"DirectIp":["geoip:direct","geoip:private","9.9.9.0/24"],"BlockIp":[]`))
	got := ps.read(f, "/profile")
	if ps.count("/profile") != 1 || ps.count("/geosite.dat") != 1 || ps.count("/geoip.dat") != 1 {
		t.Fatalf("asked %v", ps.asked)
	}
	if got.Outcome != fetch.Updated || got.Profile == nil || got.Next.ETag != "" || !got.Next.UpdatedAt.Equal(t0) || got.Next.Outcome != domain.OutcomeOK {
		t.Fatalf("%+v", got)
	}
	want := map[domain.ProfileBucket][]string{
		domain.BlockSites:  {"domain:ads.example", "full:x.example"},
		domain.ProxySites:  {"domain:ads.example", "domain:video.example", "full:cdn.video.example"},
		domain.DirectSites: {"domain:ru.example", "domain:yandex"},
	}
	buckets := got.Profile.Buckets
	if len(buckets) != 4 {
		t.Errorf("buckets %v", slices.Sorted(maps.Keys(buckets)))
	}
	for b, domains := range want {
		if !slices.Equal(buckets[b].Domains, domains) || buckets[b].Digest == "" {
			t.Errorf("%s: %+v", b, buckets[b])
		}
	}
	if buckets[domain.BlockSites].Skipped != skips(0, 1, 0) || buckets[domain.ProxySites].Skipped != skips(0, 1, 0) {
		t.Errorf("the pattern under ads is skipped once in each list that picks it: %+v", buckets)
	}
	if l := buckets[domain.DirectIP]; !slices.Equal(l.IPs, []string{"5.5.5.0/24", "9.9.9.0/24"}) || l.Skipped != skips(0, 0, 1) {
		t.Errorf("ips %+v", l)
	}
	if h := got.Profile.Holds; h.Name != "Test" || h.Order != DefaultRouteOrder || h.Default != domain.ActionDirect {
		t.Errorf("holds %+v", h)
	}
	ps.set("/profile", ps.profile(`"BlockSites":["full:x.example"]`))
	ps.read(f, "/profile")
	if ps.count("/geosite.dat") != 1 || ps.count("/geoip.dat") != 1 {
		t.Errorf("a bucket of its own entries alone read a bundle: %v", ps.asked)
	}
	for path, hs := range ps.headers {
		for _, h := range hs {
			if h.Get("User-Agent") != UserAgent || h.Get("If-None-Match") != "" || h.Get("Referer") != "" {
				t.Errorf("%s asked with %v", path, h)
			}
		}
	}
}

// A bundle URL the profile never changes may hold other lists each time, so the profile's validators
// are never sent, a host that would answer 304 answers it whole, and the bundle is read again.
func TestAMutableBundleIsReadAgainUnderAnUnchangedProfile(t *testing.T) {
	f, ps := newProfileServer(t)
	testBundles(ps)
	body := ps.profile(`"BlockSites":["geosite:ads"]`)
	ps.serve["/profile"] = func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("If-None-Match") == `"p1"` {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		w.Header().Set("ETag", `"p1"`)
		w.Write(body)
	}
	first := ps.read(f, "/profile")
	ps.set("/geosite.dat", geoSite("ads", site{geoRootDomain, "ads.example"}, site{geoRootDomain, "more-ads.example"}))
	second := f.Read(context.Background(), SourceRequest{Location: domain.NewSecret(ps.srv.URL + "/profile"), Holds: domain.HoldsProfile, Conditional: true,
		State: domain.FeedFetch{ETag: `"p1"`, CheckedAt: t0.Add(-time.Hour), UpdatedAt: t0.Add(-time.Hour)}})
	before, after := first.Profile.Buckets[domain.BlockSites], second.Profile.Buckets[domain.BlockSites]
	if second.Outcome != fetch.Updated || after.Digest == before.Digest || len(after.Domains) != 2 {
		t.Errorf("the bundle's change was missed: %+v", second)
	}
	if ps.count("/geosite.dat") != 2 {
		t.Errorf("asked %v", ps.asked)
	}
}

// guardedFetcher reaches the test server alone through the test's transport, and every other host
// through the real guarded one.
func guardedFetcher(t *testing.T) (*Fetcher, *profileServer) {
	t.Helper()
	f, ps := newProfileServer(t)
	host, test := ps.srv.Listener.Addr().String(), f.client.Direct().Transport
	f.client.Direct().Transport = NewFetcher(t.TempDir(), nil).client.Direct().Transport
	guarded := f.client.Direct().Transport
	f.client.Direct().Transport = roundTrip(func(r *http.Request) (*http.Response, error) {
		if r.URL.Host == host {
			return test.RoundTrip(r)
		}
		return guarded.RoundTrip(r)
	})
	return f, ps
}

type roundTrip func(*http.Request) (*http.Response, error)

func (f roundTrip) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// A profile reads bundles one level down, on the guarded client, and never another profile.
func TestANestedURLIsABundleOnTheGuardedClient(t *testing.T) {
	f, ps := guardedFetcher(t)
	testBundles(ps)
	for _, c := range []struct {
		name, geosite string
		want          fetch.FailureCode
	}{
		{"another profile", ps.srv.URL + "/profile", fetch.FailUnknownFormat},
		{"a text list", ps.srv.URL + "/list", fetch.FailUnknownFormat},
		{"a private address", "https://192.168.1.1/geosite.dat", fetch.FailAddressBlocked},
		{"metadata", "https://169.254.169.254/latest", fetch.FailAddressBlocked},
		{"plain http", "http://example.com/geosite.dat", fetch.FailInvalidLocation},
		{"credentials", "https://user:pass@example.com/geosite.dat", fetch.FailInvalidLocation},
		{"a geoip bundle", ps.srv.URL + "/geoip.dat", fetch.FailUnknownFormat},
		{"gone", ps.srv.URL + "/missing.dat", "http_404"},
	} {
		ps.set("/profile", fmt.Appendf(nil, `{"Geositeurl":%q,"BlockSites":["geosite:direct"]}`, c.geosite)) // A tag geoip.dat holds too.
		ps.set("/list", []byte("a.example\n"))
		if got := ps.read(f, "/profile"); got.Outcome != fetch.FetchFailed || got.Next.Failure != string(c.want) || got.Profile != nil {
			t.Errorf("%s: %+v", c.name, got.Next)
		}
	}
	ps.serve["/hop"] = func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, "/geosite.dat", http.StatusFound) }
	ps.set("/profile", fmt.Appendf(nil, `{"Geositeurl":"%s/hop","BlockSites":["geosite:ads"]}`, ps.srv.URL))
	if got := ps.read(f, "/profile"); got.Outcome != fetch.Updated {
		t.Fatalf("through a redirect: %+v", got)
	}
	ps.mu.Lock()
	defer ps.mu.Unlock()
	for _, path := range []string{"/hop", "/geosite.dat"} {
		for _, h := range ps.headers[path] {
			if h.Get("Referer") != "" || strings.Contains(fmt.Sprint(h), "secret-token") {
				t.Errorf("%s asked with the profile's request: %v", path, h)
			}
		}
	}
}

// A profile past its cap is refused before any bundle is read.
func TestAProfileIsBounded(t *testing.T) {
	f, ps := newProfileServer(t)
	testBundles(ps)
	ps.set("/profile", ps.profile(`"BlockSites":["geosite:ads"],"Pad":"`+strings.Repeat("x", MaxProfileBytes)+`"`))
	if got := ps.read(f, "/profile"); got.Next.Failure != string(fetch.FailTooLarge) || ps.count("/geosite.dat") != 0 {
		t.Errorf("%+v, asked %v", got.Next, ps.asked)
	}
}

// A tag a bundle lacks, a bucket whose entries give nothing, and a bucket of the wrong type fail the
// whole profile, so none of its lists is read as though the profile dropped it.
func TestAProfileFailsWholeForOneBucket(t *testing.T) {
	f, ps := newProfileServer(t)
	testBundles(ps)
	ps.set("/profile", ps.profile(`"BlockSites":["geosite:ads","geosite:nope"],"ProxySites":["geosite:video"],"BlockIp":[],"ProxyIp":["geoip:gone"]`))
	missing := ps.read(f, "/profile")
	if missing.Outcome != fetch.FetchFailed || missing.Next.Failure != string(FailMissingTag) || !slices.Equal(missing.Next.MissingTags, []string{"geoip:gone", "geosite:nope"}) ||
		missing.Next.Failures != 1 || missing.Next.Outcome != domain.OutcomeFailed || missing.Profile != nil {
		t.Errorf("missing: %+v", missing)
	}
	for name, buckets := range map[string]string{
		"a pattern alone":   `"BlockSites":["geosite:ads"],"DirectSites":["regexp:x"]`,
		"IPv6 alone":        `"BlockSites":["geosite:ads"],"DirectIp":["2001:db8::/32"]`,
		"an object":         `"BlockSites":["geosite:ads"],"DirectIp":{"a":1}`,
		"a number of items": `"BlockSites":["geosite:ads"],"DirectSites":[1, 2]`,
	} {
		ps.set("/profile", ps.profile(buckets))
		got := ps.read(f, "/profile")
		if got.Outcome != fetch.FetchFailed || got.Profile != nil {
			t.Errorf("%s: %+v", name, got.Next)
		}
	}
	ps.set("/profile", []byte(`{"BlockSites":["geosite:ads"]}`))
	if l := ps.read(f, "/profile"); l.Next.Failure != string(FailMissingTag) || !slices.Equal(l.Next.MissingTags, []string{"geosite:ads"}) {
		t.Errorf("no bundle URL: %+v", l)
	}
	ps.set("/profile", []byte(`{"BlockSites":[],"ProxySites":null}`))
	if l := ps.read(f, "/profile"); l.Outcome != fetch.FetchFailed || l.Next.Failure != string(fetch.FailNoUsableEntries) {
		t.Errorf("a profile that holds no bucket now: %+v", l)
	}
}

// A profile's URL that now holds one list or a bundle is a profile no more, and what it held stays.
func TestAProfileThatChangedShapeFails(t *testing.T) {
	f, ps := newProfileServer(t)
	testBundles(ps)
	ps.set("/list", []byte("a.example\n"))
	for _, path := range []string{"/list", "/geosite.dat"} {
		if got := ps.read(f, path); got.Next.Failure != string(FailFormatChanged) {
			t.Errorf("%s: %+v", path, got.Next)
		}
	}
	ps.set("/profile", ps.profile(`"BlockSites":["geosite:ads"]`))
	if got := readSingle(f, ps.srv.URL+"/profile", domain.FeedFetch{}); got.Next.Failure != string(FailFormatChanged) {
		t.Errorf("a single list that is now a profile: %+v", got.Next)
	}
}

// A fetch ends with its context, while a bundle downloads or waits for the heavy gate.
func TestAProfileFetchEndsWithItsContext(t *testing.T) {
	f, ps := newProfileServer(t)
	testBundles(ps)
	ps.set("/profile", ps.profile(`"BlockSites":["geosite:ads"]`))
	started := make(chan struct{})
	ps.serve["/geosite.dat"] = func(w http.ResponseWriter, r *http.Request) {
		w.Write(geoSite("ads", site{geoRootDomain, "ads.example"})[:4])
		w.(http.Flusher).Flush()
		close(started)
		<-r.Context().Done()
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan SourceRead, 1)
	go func() { done <- ps.readCtx(ctx, f, "/profile") }()
	<-started
	cancel()
	select {
	case got := <-done:
		if got.Outcome != fetch.FetchFailed {
			t.Errorf("a cancelled download: %+v", got)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("a cancelled download kept on")
	}
	delete(ps.serve, "/geosite.dat")
	f.heavy <- struct{}{} // Another decoding holds the gate.
	defer func() { <-f.heavy }()
	ctx, cancel = context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	if got := ps.readCtx(ctx, f, "/profile"); got.Next.Failure != string(fetch.FailTimeout) {
		t.Errorf("waiting for the gate: %+v", got.Next)
	}
}

// An inspection reads every bucket that names something, each bundle once, and says what each holds
// and lacks, so the owner sees a missing tag before picking its bucket.
func TestAProfileIsInspected(t *testing.T) {
	f, ps := newProfileServer(t)
	testBundles(ps)
	ps.set("/profile", ps.profile(`"BlockSites":["geosite:ads","geosite:nope"],"ProxySites":["geosite:video"],"DirectSites":["geosite:ru","regexp:x"],"DirectIp":["geoip:direct"],"BlockIp":[],"DnsHosts":{}`))
	got, code := f.Inspect(context.Background(), domain.NewSecret(ps.srv.URL+"/profile"))
	if code != "" || got.Format != FormatProfile || got.Profile == nil {
		t.Fatalf("%+v, %s", got, code)
	}
	p := got.Profile
	if p.Name != "Test" || p.DefaultExit != domain.ActionDirect || p.RouteOrder != "block-proxy-direct" || len(p.Fingerprint) != 64 || !slices.Equal(p.Ignored, []string{"DnsHosts"}) {
		t.Errorf("%+v", p)
	}
	want := []BucketInfo{
		{Bucket: domain.BlockSites, Entries: Counts{Domains: 1, Skipped: skips(0, 1, 0)}, Missing: []string{"geosite:nope"}},
		{Bucket: domain.ProxySites, Entries: Counts{Domains: 2}},
		{Bucket: domain.DirectSites, Entries: Counts{Domains: 2, Skipped: skips(0, 1, 0)}},
		{Bucket: domain.DirectIP, Entries: Counts{IPs: 1}},
	}
	if !slices.EqualFunc(p.Buckets, want, func(a, b BucketInfo) bool {
		return a.Bucket == b.Bucket && a.Entries == b.Entries && slices.Equal(a.Missing, b.Missing)
	}) {
		t.Errorf("buckets %+v", p.Buckets)
	}
	if ps.count("/geosite.dat") != 1 || ps.count("/geoip.dat") != 1 {
		t.Errorf("asked %v", ps.asked)
	}
}

// countingBody counts what is read of a body.
type countingBody struct {
	r    io.Reader
	read atomic.Int64
}

func (c *countingBody) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.read.Add(int64(n))
	return n, err
}

func (c *countingBody) Close() error { return nil }

// oversizedProfile is a profile of 131 KiB, most of it one bucket's entries.
func oversizedProfile() string {
	var b strings.Builder
	b.WriteString(`{"Name":"Big","BlockSites":[`)
	for i := 0; b.Len() < 131<<10; i++ {
		if i > 0 {
			b.WriteByte(',')
		}
		fmt.Fprintf(&b, `"full:host%d.example"`, i)
	}
	b.WriteString(`]}`)
	return b.String()
}

// A URL known to hold a profile is read no more than one byte past the cap, of a body that names no
// length, and a profile past it fails too_large for every member.
func TestAKnownProfileIsReadNoFurtherThanItsCap(t *testing.T) {
	text := oversizedProfile()
	var bodies []*countingBody
	f := NewFetcher(t.TempDir(), nil)
	f.now = func() time.Time { return t0 }
	f.client.Direct().Transport = roundTrip(func(r *http.Request) (*http.Response, error) {
		body := &countingBody{r: strings.NewReader(text)}
		bodies = append(bodies, body)
		return &http.Response{StatusCode: http.StatusOK, Header: http.Header{}, Body: body, ContentLength: -1, Request: r}, nil
	})
	location := domain.NewSecret("https://profile.test/routing.json")
	for range 2 {
		got := f.Read(context.Background(), SourceRequest{Location: location, Holds: domain.HoldsProfile})
		if got.Outcome != fetch.FetchFailed || got.Next.Failure != string(fetch.FailTooLarge) {
			t.Errorf("%+v", got.Next)
		}
	}
	if len(bodies) != 2 {
		t.Fatalf("asked %d times", len(bodies))
	}
	for _, body := range bodies {
		if n := body.read.Load(); n > MaxProfileBytes+1 {
			t.Errorf("read %d bytes of a profile capped at %d", n, MaxProfileBytes)
		}
	}
}

// An inspection, which knows no format before it reads, tells an oversized profile apart before it
// decodes any of its buckets.
func TestAnOversizedProfileIsRefusedBeforeItsBucketsAreDecoded(t *testing.T) {
	text := oversizedProfile()
	allocs := testing.AllocsPerRun(5, func() {
		if _, err := ParseProfile(text); !errors.Is(err, ErrTooLarge) {
			t.Fatalf("got %v", err)
		}
	})
	if allocs > 64 { // Decoding the bucket would take one allocation an entry, thousands of them.
		t.Errorf("%v allocations refusing an oversized profile", allocs)
	}
	f, srv := served(t, func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, text) })
	if _, code := f.Inspect(context.Background(), domain.NewSecret(srv.URL)); code != fetch.FailTooLarge {
		t.Errorf("inspect: %s", code)
	}
}

// A profile downloads each of its bundles before it takes the heavy gate, so one whose second host is
// slow keeps no other waiting.
func TestAProfileDownloadsEveryBundleBeforeItWaitsForTheGate(t *testing.T) {
	f, ps := newProfileServer(t)
	testBundles(ps)
	ps.set("/geosite2.dat", ps.paths["/geosite.dat"])
	ps.set("/geoip2.dat", ps.paths["/geoip.dat"])
	ps.set("/one", ps.profile(`"BlockSites":["geosite:ads"],"DirectIp":["geoip:direct"]`))
	ps.set("/two", fmt.Appendf(nil, `{"Geositeurl":"%s/geosite2.dat","Geoipurl":"%s/geoip2.dat","BlockSites":["geosite:ads"],"DirectIp":["geoip:direct"]}`, ps.srv.URL, ps.srv.URL))
	asked, release := make(chan struct{}), make(chan struct{})
	ip := ps.paths["/geoip.dat"]
	ps.serve["/geoip.dat"] = func(w http.ResponseWriter, r *http.Request) {
		close(asked)
		<-release
		w.Write(ip)
	}
	resolve := func(path string, into chan<- SourceRead) { into <- ps.read(f, path) }
	finished := func(name string, ch <-chan SourceRead) {
		t.Helper()
		select {
		case got := <-ch:
			if got.Outcome != fetch.Updated {
				t.Errorf("%s: %+v", name, got.Next)
			}
		case <-time.After(10 * time.Second):
			t.Fatalf("%s never finished", name)
		}
	}
	first, second, third := make(chan SourceRead, 1), make(chan SourceRead, 1), make(chan SourceRead, 1)
	go resolve("/one", first)
	<-asked // The first has geosite.dat and waits on geoip.dat.
	go resolve("/two", second)
	finished("the second, beside a slow download", second)
	close(release)
	finished("the first", first)
	f.heavy <- struct{}{} // Another decoding holds the gate.
	go resolve("/two", third)
	for deadline := time.Now().Add(5 * time.Second); ps.count("/geoip2.dat") < 2 && time.Now().Before(deadline); {
		time.Sleep(time.Millisecond)
	}
	select {
	case got := <-third:
		t.Errorf("a profile decoded beside another decoding: %+v", got.Next)
	case <-time.After(100 * time.Millisecond):
	}
	<-f.heavy
	finished("the third, once the gate is free", third)
	if len(f.heavy) != 0 {
		t.Error("the gate was kept")
	}
	if left, err := os.ReadDir(f.dir); err != nil || len(left) != 0 {
		t.Errorf("left %v, %v", left, err)
	}
}

// One URL can't be both bundles, so a profile that names it for each, and picks of both, is refused
// before either is read.
func TestOneURLIsNeverBothBundles(t *testing.T) {
	f, ps := newProfileServer(t)
	testBundles(ps)
	ps.set("/profile", fmt.Appendf(nil, `{"Geositeurl":"%s/geosite.dat","Geoipurl":"%s/geosite.dat","BlockSites":["geosite:ads"],"DirectIp":["geoip:direct"]}`, ps.srv.URL, ps.srv.URL))
	if got := ps.read(f, "/profile"); got.Outcome != fetch.FetchFailed || got.Next.Failure != string(fetch.FailUnknownFormat) {
		t.Errorf("%+v", got.Next)
	}
	if _, code := f.Inspect(context.Background(), domain.NewSecret(ps.srv.URL+"/profile")); code != fetch.FailUnknownFormat {
		t.Errorf("inspect: %s", code)
	}
	if n := ps.count("/geosite.dat"); n != 0 {
		t.Errorf("read the shared URL %d times", n)
	}
	ps.set("/profile", fmt.Appendf(nil, `{"Geositeurl":"%s/geosite.dat","Geoipurl":"%s/geosite.dat","BlockSites":["geosite:ads"]}`, ps.srv.URL, ps.srv.URL))
	if one := ps.read(f, "/profile"); one.Outcome != fetch.Updated {
		t.Errorf("a pick of one bundle alone: %+v", one.Next)
	}
}

// JSON that is both a sing-box rule-set and a routing profile is neither, pasted, fetched as one list,
// fetched as a profile, or inspected.
func TestJSONThatIsBothFormatsIsRefusedAlike(t *testing.T) {
	both := `{"version":1,"rules":[{"domain_suffix":["a.example"]}],"BlockSites":["full:b.example"]}`
	for _, text := range []string{both, strings.ReplaceAll(both, `"rules"`, `"Rules"`), strings.ReplaceAll(both, `"BlockSites"`, `"blocksites"`)} {
		for _, strict := range []bool{true, false} {
			if _, err := Parse(text, strict); !errors.Is(err, ErrAmbiguousJSON) {
				t.Errorf("parse %t %s: %v", strict, text, err)
			}
		}
		if _, err := ParseProfile(text); !errors.Is(err, ErrAmbiguousJSON) {
			t.Errorf("profile %s: %v", text, err)
		}
	}
	for _, text := range []string{`{"version":1,"rules":[{"domain":["a.example"]}],"BlockSites":"x"}`, `{"rules":{},"BlockSites":["full:b.example"]}`} {
		if _, err := ParseProfile(text); errors.Is(err, ErrAmbiguousJSON) {
			t.Errorf("one field that isn't an array is no claim: %s", text)
		}
	}
	f, ps := newProfileServer(t)
	ps.set("/both", []byte(both))
	location := domain.NewSecret(ps.srv.URL + "/both")
	if got := readSingle(f, location.Reveal(), domain.FeedFetch{}); got.Next.Failure != string(fetch.FailUnknownFormat) {
		t.Errorf("one list: %+v", got.Next)
	}
	if got := f.Read(context.Background(), SourceRequest{Location: location, Holds: domain.HoldsProfile}); got.Next.Failure != string(fetch.FailUnknownFormat) {
		t.Errorf("a profile: %+v", got.Next)
	}
	if _, code := f.Inspect(context.Background(), location); code != fetch.FailUnknownFormat {
		t.Errorf("inspect: %s", code)
	}
}

// A bundle that asks the gateway to wait fails the profile on its own answer, so the source waits as
// long as the bundle's host asked, though the profile itself was a 200.
func TestABundlesRetryAfterHoldsItsProfile(t *testing.T) {
	f, ps := newProfileServer(t)
	testBundles(ps)
	ps.set("/profile", ps.profile(`"BlockSites":["geosite:ads"]`))
	ps.serve["/geosite.dat"] = func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Retry-After", "7200")
		w.WriteHeader(http.StatusTooManyRequests)
	}
	got := ps.read(f, "/profile")
	if got.Outcome != fetch.FetchFailed || got.Next.Failure != "http_429" || got.Next.RetryAfter.Before(t0.Add(2*time.Hour)) {
		t.Errorf("a profile whose bundle answered 429: %+v", got.Next)
	}
}

// A profile whose every bucket is empty fails both Read and Inspect with no_usable_entries, keeping
// any stored snapshot instead of wiping unused buckets.
func TestAnAllEmptyProfileFailsReadAndInspect(t *testing.T) {
	f, ps := newProfileServer(t)
	ps.set("/empty", ps.profile(`"BlockSites":[],"ProxySites":[]`))
	if got := ps.read(f, "/empty"); got.Outcome != fetch.FetchFailed || got.Next.Failure != string(fetch.FailNoUsableEntries) {
		t.Errorf("read all-empty profile: %+v", got.Next)
	}
	if _, code := f.Inspect(context.Background(), domain.NewSecret(ps.srv.URL+"/empty")); code != fetch.FailNoUsableEntries {
		t.Errorf("inspect all-empty profile: %s", code)
	}
}
