package rulelist

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"sidegate/internal/catalogue"
	"sidegate/internal/domain"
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
			if !present || !slices.Equal(spec.Tags, tags) || spec.Skipped != 0 {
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

// A deeplink embeds the profile with its bundles pinned, so it is refused wherever it is given.
func TestADeeplinkIsRefused(t *testing.T) {
	link := sample(t, "happ_default.deeplink")
	if !IsDeeplink(link) || !IsDeeplink("  INCY://routing/onadd/x") || IsDeeplink("https://example.com/happ://") {
		t.Error("deeplinks aren't known")
	}
	embedded, err := base64.StdEncoding.DecodeString(strings.TrimSpace(strings.TrimPrefix(link, "happ://routing/onadd/")))
	if err != nil {
		t.Fatal(err)
	}
	if p := parsedProfile(t, string(embedded)); !strings.Contains(p.GeositeURL, "@") {
		t.Errorf("the deeplink's profile reads %q", p.GeositeURL)
	}
	if _, err := ParseProfile(link); !errors.Is(err, ErrNotProfile) {
		t.Errorf("a deeplink parses as a profile: %v", err)
	}
	for _, strict := range []bool{true, false} {
		if _, err := Parse(link, strict); !errors.Is(err, ErrDeeplinkNotSupported) {
			t.Errorf("pasted, strict %t: %v", strict, err)
		}
	}
	f, srv := served(t, func(w http.ResponseWriter, _ *http.Request) { w.Write([]byte(link)) })
	if got := fetch(f, srv.URL, domain.RuleListFetchState{}); got.Next.Failure != string(catalogue.FailDeeplinkNotSupported) {
		t.Errorf("fetched: %+v", got.Next)
	}
	if _, code := f.Inspect(context.Background(), domain.NewSecret(srv.URL)); code != catalogue.FailDeeplinkNotSupported {
		t.Errorf("inspected: %s", code)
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
	if p, err := ParseProfile(`{"blocksites":[]}`); err != nil || len(p.Buckets) != 1 || len(p.Order()) != 0 {
		t.Errorf("an empty bucket by another case: %+v, %v", p, err)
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
	if !slices.Equal(sites.Tags, []string{"ads"}) || !slices.Equal(sites.exact, []string{"a.example"}) || !slices.Equal(sites.suffixes, []string{"b.example", "c.example", "youtube"}) || sites.Skipped != 6 {
		t.Errorf("sites %+v", sites)
	}
	if !slices.Equal(ips.Tags, []string{"cn"}) || len(ips.ranges) != 2 || ips.Skipped != 4 {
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

func members(buckets ...domain.ProfileBucket) []ProfileMember {
	out := make([]ProfileMember, len(buckets))
	for i, b := range buckets {
		out[i] = ProfileMember{Basis: Basis{List: domain.RuleListID(fmt.Sprintf("l%d", i)), Revision: 1}, Bucket: b}
	}
	return out
}

func (ps *profileServer) fetchBuckets(f *Fetcher, ms []ProfileMember) ProfileRefresh {
	return f.FetchProfileBuckets(context.Background(), ProfileRequest{Location: domain.NewSecret(ps.srv.URL + "/profile?token=secret-token"), Members: ms})
}

// Three Sites buckets read geosite.dat once between them, and geoip.dat, which none of them picks of,
// never.
func TestEachBundleIsReadOnceForEveryBucket(t *testing.T) {
	f, ps := newProfileServer(t)
	testBundles(ps)
	ps.set("/profile", ps.profile(`"BlockSites":["geosite:ads","full:x.example"],"ProxySites":["geosite:video","geosite:ads"],"DirectSites":["geosite:ru"],"DirectIp":["geoip:direct","geoip:private","9.9.9.0/24"]`))
	got := ps.fetchBuckets(f, members(domain.BlockSites, domain.ProxySites, domain.DirectSites))
	if ps.count("/profile") != 1 || ps.count("/geosite.dat") != 1 || ps.count("/geoip.dat") != 0 {
		t.Fatalf("asked %v", ps.asked)
	}
	want := map[domain.ProfileBucket][]string{
		domain.BlockSites:  {"domain:ads.example", "full:x.example"},
		domain.ProxySites:  {"domain:ads.example", "domain:video.example", "full:cdn.video.example"},
		domain.DirectSites: {"domain:ru.example", "domain:yandex"},
	}
	for i, r := range got.Lists {
		b := members(domain.BlockSites, domain.ProxySites, domain.DirectSites)[i].Bucket
		if r.Outcome != catalogue.Updated || !slices.Equal(r.Snapshot.Domains, want[b]) || r.Snapshot.Digest == "" || r.Next.ETag != "" || !r.Next.UpdatedAt.Equal(t0) {
			t.Errorf("%s: %+v", b, r)
		}
	}
	if got.Lists[0].Snapshot.Skipped != 1 || got.Lists[1].Snapshot.Skipped != 1 {
		t.Errorf("the pattern under ads is skipped once in each list that picks it: %d %d", got.Lists[0].Snapshot.Skipped, got.Lists[1].Snapshot.Skipped)
	}
	if got.Profile == nil || got.Profile.Name != "Test" {
		t.Errorf("profile %+v", got.Profile)
	}
	ip := ps.fetchBuckets(f, members(domain.DirectIP, domain.DirectSites))
	if ps.count("/geoip.dat") != 1 || ps.count("/geosite.dat") != 2 {
		t.Fatalf("asked %v", ps.asked)
	}
	if l := ip.Lists[0]; l.Outcome != catalogue.Updated || !slices.Equal(l.Snapshot.IPs, []string{"5.5.5.0/24", "9.9.9.0/24"}) || l.Snapshot.Skipped != 1 {
		t.Errorf("ips %+v", l)
	}
	ps.set("/profile", ps.profile(`"BlockSites":["full:x.example"],"DirectIp":["geoip:direct"]`))
	ps.fetchBuckets(f, members(domain.BlockSites))
	if ps.count("/geosite.dat") != 2 || ps.count("/geoip.dat") != 1 {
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
	ms := members(domain.BlockSites)
	first := ps.fetchBuckets(f, ms).Lists[0]
	ps.set("/geosite.dat", geoSite("ads", site{geoRootDomain, "ads.example"}, site{geoRootDomain, "more-ads.example"}))
	ms[0].State = domain.RuleListFetchState{ETag: `"p1"`, CheckedAt: t0.Add(-time.Hour), UpdatedAt: t0.Add(-time.Hour)}
	second := ps.fetchBuckets(f, ms).Lists[0]
	if second.Outcome != catalogue.Updated || second.Snapshot.Digest == first.Snapshot.Digest || len(second.Snapshot.Domains) != 2 {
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
	host, test := ps.srv.Listener.Addr().String(), f.client.Transport
	f.client.Transport = NewFetcher().client.Transport
	guarded := f.client.Transport
	f.client.Transport = roundTrip(func(r *http.Request) (*http.Response, error) {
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
		want          catalogue.FailureCode
	}{
		{"another profile", ps.srv.URL + "/profile", catalogue.FailUnknownFormat},
		{"a text list", ps.srv.URL + "/list", catalogue.FailUnknownFormat},
		{"a private address", "https://192.168.1.1/geosite.dat", catalogue.FailAddressBlocked},
		{"metadata", "https://169.254.169.254/latest", catalogue.FailAddressBlocked},
		{"plain http", "http://example.com/geosite.dat", catalogue.FailInvalidLocation},
		{"credentials", "https://user:pass@example.com/geosite.dat", catalogue.FailInvalidLocation},
		{"a geoip bundle", ps.srv.URL + "/geoip.dat", catalogue.FailUnknownFormat},
		{"gone", ps.srv.URL + "/missing.dat", "http_404"},
	} {
		ps.set("/profile", fmt.Appendf(nil, `{"Geositeurl":%q,"BlockSites":["geosite:direct"]}`, c.geosite)) // A tag geoip.dat holds too.
		ps.set("/list", []byte("a.example\n"))
		got := ps.fetchBuckets(f, members(domain.BlockSites, domain.ProxySites))
		for _, l := range got.Lists {
			if l.Outcome != catalogue.FetchFailed || l.Next.Failure != string(c.want) {
				t.Errorf("%s: %+v", c.name, l.Next)
			}
		}
	}
	ps.serve["/hop"] = func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, "/geosite.dat", http.StatusFound) }
	ps.set("/profile", fmt.Appendf(nil, `{"Geositeurl":"%s/hop","BlockSites":["geosite:ads"]}`, ps.srv.URL))
	if got := ps.fetchBuckets(f, members(domain.BlockSites)).Lists[0]; got.Outcome != catalogue.Updated {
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
	if got := ps.fetchBuckets(f, members(domain.BlockSites)).Lists[0]; got.Next.Failure != string(catalogue.FailTooLarge) || ps.count("/geosite.dat") != 0 {
		t.Errorf("%+v, asked %v", got.Next, ps.asked)
	}
}

// A tag a bundle lacks, and a bucket that holds nothing, fail every member alike.
func TestAProfileFailsWholeForOneBucket(t *testing.T) {
	f, ps := newProfileServer(t)
	testBundles(ps)
	ps.set("/profile", ps.profile(`"BlockSites":["geosite:ads","geosite:nope"],"ProxySites":["geosite:video"],"BlockIp":[],"DirectSites":["regexp:x"],"ProxyIp":["geoip:gone"]`))
	missing := ps.fetchBuckets(f, members(domain.BlockSites, domain.ProxySites, domain.ProxyIP))
	for _, l := range missing.Lists {
		if l.Outcome != catalogue.FetchFailed || l.Next.Failure != string(catalogue.FailMissingTag) || !slices.Equal(l.Missing, []string{"geoip:gone", "geosite:nope"}) || l.Next.Failures != 1 {
			t.Errorf("missing: %+v", l)
		}
	}
	for _, b := range []domain.ProfileBucket{domain.BlockIP, domain.DirectSites, domain.DirectIP} {
		empty := ps.fetchBuckets(f, members(domain.ProxySites, b))
		for _, l := range empty.Lists {
			if l.Outcome != catalogue.FetchFailed || l.Next.Failure != string(catalogue.FailNoUsableEntries) {
				t.Errorf("%s: %+v", b, l.Next)
			}
		}
	}
	ps.set("/profile", []byte(`{"BlockSites":["geosite:ads"]}`))
	if l := ps.fetchBuckets(f, members(domain.BlockSites)).Lists[0]; l.Next.Failure != string(catalogue.FailMissingTag) || !slices.Equal(l.Missing, []string{"geosite:ads"}) {
		t.Errorf("no bundle URL: %+v", l)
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
	done := make(chan ProfileRefresh, 1)
	go func() {
		done <- f.FetchProfileBuckets(ctx, ProfileRequest{Location: domain.NewSecret(ps.srv.URL + "/profile"), Members: members(domain.BlockSites)})
	}()
	<-started
	cancel()
	select {
	case got := <-done:
		if got.Lists[0].Outcome != catalogue.FetchFailed {
			t.Errorf("a cancelled download: %+v", got.Lists[0])
		}
	case <-time.After(5 * time.Second):
		t.Fatal("a cancelled download kept on")
	}
	delete(ps.serve, "/geosite.dat")
	f.heavy <- struct{}{} // Another decoding holds the gate.
	defer func() { <-f.heavy }()
	ctx, cancel = context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	if got := f.FetchProfileBuckets(ctx, ProfileRequest{Location: domain.NewSecret(ps.srv.URL + "/profile"), Members: members(domain.BlockSites)}); got.Lists[0].Next.Failure != string(catalogue.FailTimeout) {
		t.Errorf("waiting for the gate: %+v", got.Lists[0].Next)
	}
}

// A list picks a profile's bucket, and a profile is never read as one list or a bundle's tags.
func TestAProfileIsPickedByBucket(t *testing.T) {
	f, ps := newProfileServer(t)
	testBundles(ps)
	ps.set("/profile", ps.profile(`"BlockSites":["geosite:ads"]`))
	ps.set("/list", []byte("a.example\n"))
	pick := func(path string, sel *domain.RuleListSelection) Refresh {
		return f.Fetch(context.Background(), Request{Basis: Basis{List: "l", Revision: 2}, Location: domain.NewSecret(ps.srv.URL + path), Selection: sel})
	}
	bucket := &domain.RuleListSelection{Kind: domain.SelectProfileBucket, Bucket: domain.BlockSites}
	if got := pick("/profile", bucket); got.Outcome != catalogue.Updated || !slices.Equal(got.Snapshot.Domains, []string{"domain:ads.example"}) || got.Basis.Revision != 2 {
		t.Errorf("picked: %+v", got)
	}
	for _, c := range []struct {
		path string
		sel  *domain.RuleListSelection
		want catalogue.FailureCode
	}{
		{"/profile", nil, catalogue.FailSelectionRequired},
		{"/profile", picking("ads"), catalogue.FailSelectionNotSupported},
		{"/list", bucket, catalogue.FailSelectionNotSupported},
		{"/geosite.dat", bucket, catalogue.FailSelectionNotSupported},
	} {
		if got := pick(c.path, c.sel); got.Next.Failure != string(c.want) {
			t.Errorf("%s %+v: %+v", c.path, c.sel, got.Next)
		}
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
		{Bucket: domain.BlockSites, Entries: Counts{Domains: 1, Skipped: 1}, Missing: []string{"geosite:nope"}},
		{Bucket: domain.ProxySites, Entries: Counts{Domains: 2}},
		{Bucket: domain.DirectSites, Entries: Counts{Domains: 2, Skipped: 1}},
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
	f := NewFetcher()
	f.now = func() time.Time { return t0 }
	f.client.Transport = roundTrip(func(r *http.Request) (*http.Response, error) {
		body := &countingBody{r: strings.NewReader(text)}
		bodies = append(bodies, body)
		return &http.Response{StatusCode: http.StatusOK, Header: http.Header{}, Body: body, ContentLength: -1, Request: r}, nil
	})
	location := domain.NewSecret("https://profile.test/routing.json")
	got := f.FetchProfileBuckets(context.Background(), ProfileRequest{Location: location, Members: members(domain.BlockSites, domain.ProxySites)})
	for _, l := range got.Lists {
		if l.Outcome != catalogue.FetchFailed || l.Next.Failure != string(catalogue.FailTooLarge) {
			t.Errorf("%+v", l.Next)
		}
	}
	picked := f.Fetch(context.Background(), Request{Basis: Basis{List: "l", Revision: 1}, Location: location,
		Selection: &domain.RuleListSelection{Kind: domain.SelectProfileBucket, Bucket: domain.BlockSites}})
	if picked.Next.Failure != string(catalogue.FailTooLarge) {
		t.Errorf("one list's fetch: %+v", picked.Next)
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
	if _, code := f.Inspect(context.Background(), domain.NewSecret(srv.URL)); code != catalogue.FailTooLarge {
		t.Errorf("inspect: %s", code)
	}
}

// One profile's resolution holds the heavy gate from its first bundle's read through its buckets'
// finishing, so another's bundle is never read between its geosite.dat and its geoip.dat.
func TestAProfileHoldsTheHeavyGateThroughEveryBundle(t *testing.T) {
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
	resolve := func(path string, into chan<- ProfileRefresh) {
		into <- f.FetchProfileBuckets(context.Background(), ProfileRequest{Location: domain.NewSecret(ps.srv.URL + path), Members: members(domain.BlockSites, domain.DirectIP)})
	}
	first, second := make(chan ProfileRefresh, 1), make(chan ProfileRefresh, 1)
	go resolve("/one", first)
	<-asked // The first has decoded geosite.dat and waits on geoip.dat.
	go resolve("/two", second)
	deadline := time.Now().Add(5 * time.Second)
	for ps.count("/two") == 0 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	time.Sleep(200 * time.Millisecond)
	if n := ps.count("/geosite2.dat"); n != 0 {
		t.Errorf("the second profile read a bundle while the first held collected entries: %v", ps.asked)
	}
	close(release)
	for name, ch := range map[string]chan ProfileRefresh{"first": first, "second": second} {
		select {
		case got := <-ch:
			for _, l := range got.Lists {
				if l.Outcome != catalogue.Updated {
					t.Errorf("%s: %+v", name, l.Next)
				}
			}
		case <-time.After(10 * time.Second):
			t.Fatalf("%s never finished", name)
		}
	}
	if len(f.heavy) != 0 {
		t.Error("the gate was kept")
	}
}

// One URL can't be both bundles, so a profile that names it for each, and picks of both, is refused
// before either is read.
func TestOneURLIsNeverBothBundles(t *testing.T) {
	f, ps := newProfileServer(t)
	testBundles(ps)
	ps.set("/profile", fmt.Appendf(nil, `{"Geositeurl":"%s/geosite.dat","Geoipurl":"%s/geosite.dat","BlockSites":["geosite:ads"],"DirectIp":["geoip:direct"]}`, ps.srv.URL, ps.srv.URL))
	got := ps.fetchBuckets(f, members(domain.BlockSites, domain.DirectIP))
	for _, l := range got.Lists {
		if l.Outcome != catalogue.FetchFailed || l.Next.Failure != string(catalogue.FailUnknownFormat) {
			t.Errorf("%+v", l.Next)
		}
	}
	if _, code := f.Inspect(context.Background(), domain.NewSecret(ps.srv.URL+"/profile")); code != catalogue.FailUnknownFormat {
		t.Errorf("inspect: %s", code)
	}
	if n := ps.count("/geosite.dat"); n != 0 {
		t.Errorf("read the shared URL %d times", n)
	}
	if one := ps.fetchBuckets(f, members(domain.BlockSites)).Lists[0]; one.Outcome != catalogue.Updated {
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
	if got := fetch(f, location.Reveal(), domain.RuleListFetchState{}); got.Next.Failure != string(catalogue.FailUnknownFormat) {
		t.Errorf("one list: %+v", got.Next)
	}
	if got := f.FetchProfileBuckets(context.Background(), ProfileRequest{Location: location, Members: members(domain.BlockSites)}).Lists[0]; got.Next.Failure != string(catalogue.FailUnknownFormat) {
		t.Errorf("a profile: %+v", got.Next)
	}
	if _, code := f.Inspect(context.Background(), location); code != catalogue.FailUnknownFormat {
		t.Errorf("inspect: %s", code)
	}
}
