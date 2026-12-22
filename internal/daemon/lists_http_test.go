package daemon

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"sidegate/internal/domain"
	"sidegate/internal/fetch"
	"sidegate/internal/rulelist"
)

var creates = map[string]string{"If-None-Match": "*"}

func at(revision any) map[string]string {
	return map[string]string{"If-Match": fmt.Sprintf(`"%v"`, revision)}
}

func decodeAs[T any](t *testing.T, a answer) T {
	t.Helper()
	var v T
	if err := json.Unmarshal([]byte(a.body), &v); err != nil || a.status/100 != 2 {
		t.Fatalf("answered %d %s, %v", a.status, a.body, err)
	}
	return v
}

func wantReason(t *testing.T, what string, got answer, status int, reason Reason) errorBody {
	t.Helper()
	var body errorBody
	if err := json.Unmarshal([]byte(got.body), &body); err != nil || got.status != status || body.Reason != reason {
		t.Errorf("%s: %d %s, want %d %s", what, got.status, got.body, status, reason)
	}
	return body
}

func pastedBody(name, text string) string {
	encoded, _ := json.Marshal(text)
	return fmt.Sprintf(`{"kind":"manual","name":%q,"text":%s}`, name, encoded)
}

func feedBody(name, url string) string {
	return fmt.Sprintf(`{"kind":"feed","name":%q,"url":%q}`, name, url)
}

// reads plays every feed read the page daemon makes, keeping each request.
type reads struct {
	mu    sync.Mutex
	asked []rulelist.SourceRequest
	read  func(rulelist.SourceRequest) rulelist.SourceRead
}

func (rs *reads) serve(h *pageDaemon) {
	h.mu.Lock()
	h.sourceRead = func(_ context.Context, req rulelist.SourceRequest) rulelist.SourceRead {
		rs.mu.Lock()
		rs.asked = append(rs.asked, req)
		read := rs.read
		rs.mu.Unlock()
		out := read(req)
		out.Basis = req.Basis
		return out
	}
	h.mu.Unlock()
}

func (rs *reads) last() rulelist.SourceRequest {
	rs.mu.Lock()
	defer rs.mu.Unlock()
	return rs.asked[len(rs.asked)-1]
}

func (rs *reads) count() int {
	rs.mu.Lock()
	defer rs.mu.Unlock()
	return len(rs.asked)
}

// okRead reads what a URL holds: a bundle ending in .dat, whose tag "deadtag" it lacks and every other
// tag of which holds the tag's own name, a profile under /profiles/, and text anywhere else.
func okRead(t *testing.T, req rulelist.SourceRequest, text string) rulelist.SourceRead {
	t.Helper()
	read := rulelist.SourceRead{Outcome: fetch.Updated, Next: domain.FeedFetch{ETag: `"v"`, CheckedAt: time.Now(), UpdatedAt: time.Now(), Outcome: domain.OutcomeOK}}
	switch location := req.Location.Reveal(); {
	case strings.HasSuffix(location, ".dat"):
		read.Holds, read.Bundle, read.Tags = domain.HoldsGeoDat, domain.BundleGeoSite, map[string]rulelist.ListRead{}
		read.Catalog = []domain.TagInfo{{Name: "netflix", Domains: 1}, {Name: "steam", Domains: 1}, {Name: "youtube", Domains: 1}}
		for _, tag := range req.Tags {
			if tag == "deadtag" {
				read.Tags[tag] = lacked(tag)
				continue
			}
			read.Tags[tag] = rulelist.ListRead{Snapshot: parsedList(t, tag+".example")}
		}
	case strings.Contains(location, "/profiles/"):
		read.Holds, read.Next.ETag = domain.HoldsProfile, ""
		read.Profile = &rulelist.ProfileRead{Holds: domain.ProfileHolds{Name: "Roscom", Order: rulelist.DefaultRouteOrder, Default: domain.ActionProxy},
			Buckets: map[domain.ProfileBucket]domain.EntrySet{domain.BlockSites: parsedList(t, text), domain.DirectIP: parsedList(t, "5.5.5.0/24")}}
	default:
		read.Holds, read.Single = domain.HoldsSingle, parsedList(t, text)
	}
	if req.Holds != "" && read.Holds != req.Holds {
		return rulelist.SourceRead{Outcome: fetch.FetchFailed, Next: domain.FeedFetch{Failure: string(rulelist.FailFormatChanged), Outcome: domain.OutcomeFailed}}
	}
	return read
}

// A feed is made of one read, once per URL however it is written: another write of the URL, or an
// inspection of it, names the feed that reads it, and two at once make one feed. Its view shows what
// of its URL a page may, and the URL itself has a route of its own.
func TestAFeedOverHTTP(t *testing.T) {
	h, server := newPageDaemon(t)
	rs := &reads{read: func(req rulelist.SourceRequest) rulelist.SourceRead {
		return okRead(t, req, "ads.example\n198.51.100.0/24")
	}}
	rs.serve(h)
	put := func(key, path string, headers map[string]string, body string) answer {
		t.Helper()
		return mutate(t, server.URL, http.MethodPut, path, key, headers, body)
	}
	url := "https://Raw.GitHubUserContent.com/org/repo/main/Ads.txt?token=secret#top"
	made := decodeAs[MatchSourceView](t, put("c1", "api/lists", creates, feedBody("Ads", url)))
	if made.Kind != "feed" || made.Name != "Ads" || made.Revision != 1 || made.Address != "raw.githubusercontent.com" || !made.HasHidden || made.Holds.Kind != domain.HoldsSingle ||
		made.Fetch.Outcome != domain.OutcomeOK || len(made.Slices) != 1 || made.Slices[0].Slice != "" || made.Slices[0].Domains != 1 || made.Slices[0].UpdatedAt == nil ||
		made.RefreshEverySeconds != fetch.DefaultRefresh.Seconds() {
		t.Fatalf("made %+v", made)
	}
	if req := rs.last(); req.Conditional || req.Holds != "" || req.Location.Reveal() != "https://raw.githubusercontent.com/org/repo/main/Ads.txt?token=secret" {
		t.Errorf("read %+v of %s", req, req.Location.Reveal())
	}
	if state := read(t, server.URL, "api/state"); strings.Contains(state.body, "secret") || !strings.Contains(state.body, `"address":"raw.githubusercontent.com/org/repo/main/Ads.txt"`) {
		t.Errorf("the view: %s", state.body)
	}
	if got := decodeAs[ListURL](t, read(t, server.URL, "api/lists/"+string(made.ID)+"/url")); got.URL != "https://raw.githubusercontent.com/org/repo/main/Ads.txt?token=secret" || got.Revision != 1 {
		t.Errorf("the URL came back %+v", got)
	}
	asked := rs.count()
	for i, again := range []string{"https://raw.githubusercontent.com:443/org/repo/main/Ads.txt?token=secret", "HTTPS://RAW.githubusercontent.com/org/repo/main/Ads.txt?token=secret#other"} {
		body := wantReason(t, "the same URL", put(fmt.Sprintf("dup%d", i), "api/lists", creates, feedBody(fmt.Sprintf("Again %d", i), again)), http.StatusConflict, RefusedDuplicateURL)
		if body.ExistingSourceID != made.ID || body.ExistingName != "Ads" {
			t.Errorf("the refusal names %q %q", body.ExistingSourceID, body.ExistingName)
		}
		inspected := decodeAs[ListInspection](t, mutate(t, server.URL, http.MethodPost, "api/lists/inspect", "", nil, fmt.Sprintf(`{"url":%q}`, again)))
		if inspected.Kind != "existing" || inspected.ExistingSourceID == nil || *inspected.ExistingSourceID != made.ID || inspected.Holds == nil || inspected.Format != "" {
			t.Errorf("an inspection of the same URL: %+v", inspected)
		}
	}
	if rs.count() != asked {
		t.Error("a URL a feed reads was read again")
	}
	wantReason(t, "a name another list has", put("n1", "api/lists", creates, feedBody(" ADS ", "https://lists.example/other.txt")), http.StatusUnprocessableEntity, RefusedNameTaken)
	wantReason(t, "a feed with pasted text", put("n2", "api/lists", creates, `{"kind":"feed","name":"X","url":"https://lists.example/x","text":"a.example"}`), http.StatusUnprocessableEntity, RefusedMalformed)
	path := "api/lists/" + string(made.ID)
	paused := decodeAs[MatchSourceView](t, put("p1", path, at(1), `{"kind":"feed","name":"Ads","paused":true}`))
	if !paused.Paused || paused.Revision != 2 || paused.RefreshEverySeconds != fetch.DefaultRefresh.Seconds() || rs.count() != asked {
		t.Errorf("a pause answered %+v", paused)
	}

	release := make(chan struct{})
	rs.mu.Lock()
	rs.read = func(req rulelist.SourceRequest) rulelist.SourceRead {
		<-release
		return okRead(t, req, "race.example")
	}
	rs.mu.Unlock()
	asked = rs.count()
	var wg sync.WaitGroup
	answers := make([]answer, 2)
	for i := range answers {
		wg.Go(func() {
			answers[i] = put(fmt.Sprintf("race%d", i), "api/lists", creates, feedBody(fmt.Sprintf("Race %d", i), "https://lists.example/race.txt"))
		})
	}
	time.Sleep(200 * time.Millisecond)
	close(release)
	wg.Wait()
	statuses := []int{answers[0].status, answers[1].status}
	slices.Sort(statuses)
	if !slices.Equal(statuses, []int{http.StatusOK, http.StatusConflict}) || rs.count() != asked+1 {
		t.Errorf("two makes of one URL answered %v, read %d times", answers, rs.count()-asked)
	}
}

// A feed on a host a VPN subscription is fetched from shows its host alone, whichever was saved first,
// since such a provider writes its token in the path. A write's answer is its key's receipt, so it
// shows the host alone from the start, and a replay can't give the path back.
func TestAFeedOnASubscriptionsHostHidesItsPath(t *testing.T) {
	h, server := newPageDaemon(t)
	rs := &reads{read: func(req rulelist.SourceRequest) rulelist.SourceRead { return okRead(t, req, "ads.example") }}
	rs.serve(h)
	body := feedBody("Public", "https://test.example/public-list")
	made := mutate(t, server.URL, http.MethodPut, "api/lists", "c1", creates, body)
	if l := decodeAs[MatchSourceView](t, made); l.Address != "test.example" || !l.HasHidden {
		t.Errorf("the answer shows %q, hidden %t", l.Address, l.HasHidden)
	}
	if view := decodeAs[View](t, read(t, server.URL, "api/state")); view.Lists[0].Address != "test.example/public-list" || view.Lists[0].HasHidden {
		t.Errorf("the view before a subscription shows %q, hidden %t", view.Lists[0].Address, view.Lists[0].HasHidden)
	}
	decodeAs[SourceView](t, mutate(t, server.URL, http.MethodPut, "api/sources/vpn", "v1", creates,
		`{"name":"","origin":{"kind":"remote","url":"https://test.example/sub/TOKEN","userAgent":"","refreshEverySeconds":0,"paused":false}}`))
	state := read(t, server.URL, "api/state")
	if view := decodeAs[View](t, state); view.Lists[0].Address != "test.example" || !view.Lists[0].HasHidden {
		t.Errorf("the view shows %q, hidden %t", view.Lists[0].Address, view.Lists[0].HasHidden)
	}
	replayed := mutate(t, server.URL, http.MethodPut, "api/lists", "c1", creates, body)
	for what, got := range map[string]string{"the view": state.body, "the replay": replayed.body} {
		if strings.Contains(got, "public-list") {
			t.Errorf("%s discloses the path: %s", what, got)
		}
	}
}

// A pasted list is bigger than a form, and its route takes it; its text comes back on its own route.
// One a route refers to isn't deleted, and the refusal names the rule.
func TestAPastedListOverHTTP(t *testing.T) {
	_, server := newPageDaemon(t)
	put := func(key, path string, headers map[string]string, body string) answer {
		t.Helper()
		return mutate(t, server.URL, http.MethodPut, path, key, headers, body)
	}
	text := "# mine\nvideo.example\n203.0.113.7 # one\n"
	made := put("c1", "api/lists", creates, pastedBody("Streaming", text))
	list := decodeAs[MatchSourceView](t, made)
	if !domain.ValidID(string(list.ID)) || list.Kind != "manual" || list.Revision != 1 || list.FeedView != nil || len(list.Slices) != 1 || list.Slices[0].Domains != 1 || list.Slices[0].IPs != 1 || list.UsedBy == nil {
		t.Fatalf("created %s", made.body)
	}
	if again := put("c1", "api/lists", creates, pastedBody("Streaming", text)); again.body != made.body {
		t.Errorf("a replay answered %s, not %s", again.body, made.body)
	}
	path := "api/lists/" + string(list.ID)
	if got := decodeAs[ListText](t, read(t, server.URL, path+"/text")); got.Revision != 1 || got.Text != text {
		t.Errorf("the text came back %+v", got)
	}
	wantReason(t, "a name in use", put("c2", "api/lists", creates, pastedBody(" STREAMING ", "a.example")), http.StatusUnprocessableEntity, RefusedNameTaken)
	wantReason(t, "a name too long", put("c2-long", "api/lists", creates, pastedBody(strings.Repeat("a", domain.MaxNameLength+1), "a.example")), http.StatusUnprocessableEntity, RefusedNameTooLong)
	wantReason(t, "no precondition", put("c3", "api/lists", nil, pastedBody("B", "a.example")), http.StatusPreconditionRequired, RefusedNoRevision)
	for i, c := range []struct {
		text  string
		line  int
		fault string
	}{
		{"a.example\n\nnot an entry\n", 3, "invalid"},
		{"a.example\n10.0.0.1", 2, "private"},
		{"{\"rules\": [\n{\"domain\": \"a.example\"},\n{\"domain\": \"b.example\", \"port\": 443}\n]}", 3, "conditional"},
	} {
		refused := wantReason(t, "a line that is no entry", put(fmt.Sprintf("b%d", i), path, at(1), pastedBody("Streaming", c.text)), http.StatusUnprocessableEntity, RefusedBadEntry)
		if refused.Line != c.line || refused.Fault != c.fault || refused.EntryIndex != nil {
			t.Errorf("%q is refused as %+v, want line %d, %s", c.text, refused, c.line, c.fault)
		}
	}
	wantReason(t, "a change to a feed", put("o1", path, at(1), feedBody("Streaming", "https://lists.example/x")), http.StatusUnprocessableEntity, RefusedOriginFixed)
	renamed := decodeAs[MatchSourceView](t, put("r1", path, at(1), `{"kind":"manual","name":"streaming"}`))
	if renamed.Revision != 2 || renamed.Name != "streaming" || renamed.Slices[0].Domains != 1 {
		t.Errorf("a rename answered %+v", renamed)
	}
	if got := decodeAs[MatchSourceView](t, put("big", path, at(2), pastedBody("streaming", manyEntries(20_000)))); got.Slices[0].Domains != 20_000 {
		t.Errorf("%d domains", got.Slices[0].Domains)
	}
	route := decodeAs[RouteView](t, put("rt", "api/routes/home", creates, fmt.Sprintf(`{"name":"Home","default":{"kind":"direct"},"rules":[{"inline":[],"refs":[{"source":%q,"slice":""}],"exit":{"kind":"block"}}]}`, list.ID)))
	refused := wantReason(t, "a delete of a list a rule refers to", mutate(t, server.URL, http.MethodDelete, path, "d0", nil, ""), http.StatusConflict, RefusedInUse)
	if len(refused.UsedBy) != 1 || refused.UsedBy[0].Kind != "route" || refused.UsedBy[0].Route != "home" || refused.UsedBy[0].Rule == nil || *refused.UsedBy[0].Rule != route.Rules[0].ID {
		t.Errorf("the refusal names %+v", refused.UsedBy)
	}
	wantReason(t, "a delete with If-None-Match", mutate(t, server.URL, http.MethodDelete, path, "d1", creates, ""), http.StatusPreconditionRequired, RefusedNoRevision)
	if gone := mutate(t, server.URL, http.MethodDelete, "api/routes/home", "d2", nil, ""); gone.status/100 != 2 {
		t.Errorf("the route's delete: %+v", gone)
	}
	if gone := mutate(t, server.URL, http.MethodDelete, path, "d3", nil, ""); gone.status/100 != 2 {
		t.Errorf("delete: %+v", gone)
	}
	wantReason(t, "its text", read(t, server.URL, path+"/text"), http.StatusNotFound, RefusedListGone)
}

// A bundle is one list, stored with its catalog and no tag of it. A route's save reads it once for every
// tag a rule newly refers to that isn't loaded, under one deadline, and stores the route with those tags
// in one commit; a tag loaded is never read again for a save, and a tag no rule refers to goes. A read
// that gives a tag nothing stores nothing and names the ref. A rule's entry that is none is named too.
func TestABundlesTagsLoadWithTheRouteThatNeedsThem(t *testing.T) {
	h, server := newPageDaemon(t)
	rs := &reads{read: func(req rulelist.SourceRequest) rulelist.SourceRead { return okRead(t, req, "x.example") }}
	rs.serve(h)
	put := func(key, path string, headers map[string]string, body string) answer {
		t.Helper()
		return mutate(t, server.URL, http.MethodPut, path, key, headers, body)
	}
	geo := decodeAs[MatchSourceView](t, put("g", "api/lists", creates, feedBody("geosite", "https://lists.example/geosite.dat")))
	if geo.Holds.Kind != domain.HoldsGeoDat || geo.Holds.GeoDatHoldsDTO == nil || geo.Holds.Tags != 3 || len(geo.Slices) != 0 {
		t.Fatalf("made %+v", geo)
	}
	catalog := decodeAs[CatalogView](t, read(t, server.URL, "api/lists/"+string(geo.ID)+"/catalog"))
	if len(catalog.Tags) != 3 || catalog.Tags[0].Name != "netflix" || catalog.Tags[0].Loaded {
		t.Fatalf("the catalog %+v", catalog)
	}
	rule := func(tags ...string) string {
		var refs []string
		for _, tag := range tags {
			refs = append(refs, fmt.Sprintf(`{"source":%q,"slice":%q}`, geo.ID, tag))
		}
		return fmt.Sprintf(`{"id":"video","inline":["Own.Example"],"refs":[%s],"exit":{"kind":"block"}}`, strings.Join(refs, ","))
	}
	routeBody := func(rules ...string) string {
		return fmt.Sprintf(`{"name":"Home","default":{"kind":"direct"},"rules":[%s]}`, strings.Join(rules, ","))
	}
	asked := rs.count()
	saved := decodeAs[RouteView](t, put("r1", "api/routes/home", creates, routeBody(rule("netflix", "youtube"))))
	if rs.count() != asked+1 || !slices.Equal(rs.last().Tags, []string{"netflix", "youtube"}) || rs.last().Holds != domain.HoldsGeoDat {
		t.Fatalf("the save read %d times, last %+v", rs.count()-asked, rs.last())
	}
	if r := saved.Rules[0]; r.ID != "video" || !slices.Equal(r.Inline, []string{"domain:own.example"}) || r.Domains != 3 || len(r.Refs) != 2 {
		t.Errorf("saved %+v", saved)
	}
	catalog = decodeAs[CatalogView](t, read(t, server.URL, "api/lists/"+string(geo.ID)+"/catalog"))
	if !catalog.Tags[0].Loaded || catalog.Tags[1].Loaded || !catalog.Tags[2].Loaded {
		t.Errorf("the catalog after a save %+v", catalog)
	}
	asked = rs.count()
	decodeAs[RouteView](t, put("r2", "api/routes/home", at(1), routeBody(rule("netflix"))))
	if rs.count() != asked {
		t.Error("a save of loaded tags read the bundle")
	}
	if view := decodeAs[View](t, read(t, server.URL, "api/state")); len(view.Lists[0].Slices) != 1 || view.Lists[0].Slices[0].Slice != "netflix" {
		t.Errorf("the tag no rule refers to stays: %+v", view.Lists[0].Slices)
	}
	refused := wantReason(t, "a tag the bundle lacks", put("r3", "api/routes/home", at(2), routeBody(rule("netflix", "deadtag"))), http.StatusUnprocessableEntity, RefusedMissingTag)
	if refused.RuleIndex == nil || *refused.RuleIndex != 0 || refused.Ref == nil || refused.Ref.Slice != "deadtag" || refused.Detail != "deadtag" || refused.Failure != rulelist.FailMissingTag {
		t.Errorf("the refusal %+v", refused)
	}
	bad := wantReason(t, "an entry that is none", put("r4", "api/routes/home", at(2), routeBody(rule("netflix"),
		`{"inline":["fine.example","10.0.0.1"],"refs":[],"exit":{"kind":"direct"}}`)), http.StatusUnprocessableEntity, RefusedBadEntry)
	if bad.RuleIndex == nil || *bad.RuleIndex != 1 || bad.EntryIndex == nil || *bad.EntryIndex != 1 || bad.Entry == nil || *bad.Entry != "10.0.0.1" || bad.Fault != "private" {
		t.Errorf("the refusal %+v", bad)
	}
	if view := decodeAs[View](t, read(t, server.URL, "api/state")); view.Routes[0].Revision != 2 || len(view.Lists[0].Slices) != 1 {
		t.Errorf("a refused save stored %+v", view)
	}
}

// A save whose read a write of its list outran is read again, of the list as it then stands.
func TestARouteSavesReadAWriteOutranIsReadAgain(t *testing.T) {
	h, server := newPageDaemon(t)
	rs := &reads{read: func(req rulelist.SourceRequest) rulelist.SourceRead { return okRead(t, req, "x.example") }}
	rs.serve(h)
	geo := decodeAs[MatchSourceView](t, mutate(t, server.URL, http.MethodPut, "api/lists", "g", creates, feedBody("geosite", "https://lists.example/geosite.dat")))
	reading, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	rs.mu.Lock()
	rs.read = func(req rulelist.SourceRequest) rulelist.SourceRead {
		once.Do(func() {
			close(reading)
			<-release
		})
		return okRead(t, req, "x.example")
	}
	rs.mu.Unlock()
	asked := rs.count()
	done := make(chan answer)
	go func() {
		done <- mutate(t, server.URL, http.MethodPut, "api/routes/home", "r1", creates,
			fmt.Sprintf(`{"name":"Home","default":{"kind":"direct"},"rules":[{"inline":[],"refs":[{"source":%q,"slice":"steam"}],"exit":{"kind":"block"}}]}`, geo.ID))
	}()
	<-reading
	decodeAs[MatchSourceView](t, mutate(t, server.URL, http.MethodPut, "api/lists/"+string(geo.ID), "rename", at(1), `{"kind":"feed","name":"Renamed"}`))
	close(release)
	if saved := decodeAs[RouteView](t, <-done); len(saved.Rules) != 1 || rs.count() != asked+2 || rs.last().Basis.Revision != 2 {
		t.Errorf("saved %+v after %d reads, the last of revision %d", saved, rs.count()-asked, rs.last().Basis.Revision)
	}
}

// A match test reads what is stored and nothing else: which slices hold a destination, how each route's
// rules take it in the core's order, and what a draft would.
func TestAMatchOverHTTP(t *testing.T) {
	_, server := newPageDaemon(t)
	streaming := decodeAs[MatchSourceView](t, mutate(t, server.URL, http.MethodPut, "api/lists", "s", creates, pastedBody("Streaming", "video.example\n203.0.113.0/24")))
	decodeAs[RouteView](t, mutate(t, server.URL, http.MethodPut, "api/routes/home", "r", creates, fmt.Sprintf(
		`{"name":"Home","default":{"kind":"direct"},"rules":[{"inline":["198.51.100.7"],"refs":[],"exit":{"kind":"block"}},{"inline":[],"refs":[{"source":%q,"slice":""}],"exit":{"kind":"block"}}]}`, streaming.ID)))
	match := func(body string) MatchResponse {
		t.Helper()
		return decodeAs[MatchResponse](t, mutate(t, server.URL, http.MethodPost, "api/match", "", nil, body))
	}
	got := match(fmt.Sprintf(`{"query":"CDN.Video.Example.","draft":{"rules":[{"inline":["cdn.video.example","bad entry"],"refs":[{"source":%q,"slice":""},{"source":"nowhere","slice":""}]}]}}`, streaming.ID))
	if got.Kind != rulelist.DestinationDomain || got.Normalized != "cdn.video.example" || !slices.Equal(got.MatchedSlices, []SliceRefDTO{{Source: streaming.ID}}) {
		t.Fatalf("matched %+v", got)
	}
	home := got.Routes[0]
	if home.Route != "home" || home.Winner == nil || *home.Winner != 1 || !slices.Equal(home.EarlierOtherKind, []int{0}) || len(home.MatchedRefs) != 1 || home.MatchedRefs[0].RuleIndex != 1 {
		t.Errorf("home %+v", home)
	}
	d := got.Draft
	if d == nil || d.Winner == nil || *d.Winner != 0 || len(d.MatchedInline) != 1 || d.MatchedInline[0].Entry != "domain:cdn.video.example" ||
		!slices.Equal(d.Faults, []EntryFaultDTO{{RuleIndex: 0, EntryIndex: 1, Entry: "bad entry", Fault: "invalid"}}) ||
		!slices.Equal(d.UnloadedRefs, []MatchedRefDTO{{RuleIndex: 0, Source: "nowhere"}}) {
		t.Errorf("draft %+v", d)
	}
	ip := match(`{"query":"198.51.100.7"}`)
	if r := ip.Routes[0]; r.Winner == nil || *r.Winner != 0 || len(r.EarlierOtherKind) != 0 || len(r.Shadowed) != 0 || ip.Draft != nil {
		t.Errorf("an address %+v", ip)
	}
	wantReason(t, "a private address", mutate(t, server.URL, http.MethodPost, "api/match", "", nil, `{"query":"10.0.0.1"}`), http.StatusUnprocessableEntity, RefusedPrivateDestination)
}
