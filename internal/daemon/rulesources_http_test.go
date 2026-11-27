package daemon

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"sidegate/internal/catalogue"
	"sidegate/internal/domain"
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
	return fmt.Sprintf(`{"name":%q,"origin":{"kind":"manual","text":%s}}`, name, encoded)
}

func sourceBody(name, url, initial string) string {
	return fmt.Sprintf(`{"name":%q,"url":%q,"refreshEverySeconds":0,"paused":false,"initial":%s}`, name, url, initial)
}

// reads plays every rule source read the page daemon makes, keeping each request.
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

func okRead(t *testing.T, req rulelist.SourceRequest, text string) rulelist.SourceRead {
	t.Helper()
	snap := parsedList(t, text)
	read := rulelist.SourceRead{Outcome: catalogue.Updated, Next: domain.RuleSourceFetchState{ETag: `"v"`, CheckedAt: time.Now(), UpdatedAt: time.Now(), Outcome: domain.OutcomeOK}}
	switch req.Shape {
	case domain.ShapeSingle:
		read.Single = snap
	case domain.ShapeBundle:
		read.Bundle, read.Lists = domain.BundleGeoSite, map[domain.RuleListID]rulelist.ListRead{}
		for id, tags := range req.Picks {
			if slices.Contains(tags, "deadtag") {
				read.Lists[id] = rulelist.ListRead{Failure: catalogue.FailMissingTag, Missing: []string{"deadtag"}}
				continue
			}
			read.Lists[id] = rulelist.ListRead{Snapshot: parsedList(t, strings.Join(tags, ".example\n")+".example")}
		}
	case domain.ShapeProfile:
		read.Next.ETag = ""
		read.Profile = &rulelist.ProfileRead{Holds: domain.ProfileHolds{Name: "Roscom", Order: rulelist.DefaultRouteOrder, Default: domain.ActionProxy},
			Buckets: map[domain.ProfileBucket]domain.RuleListSnapshot{domain.BlockSites: snap, domain.DirectIP: parsedList(t, "5.5.5.0/24")}}
	}
	return read
}

// A source is made of one read, once per URL however it is written: another write of the URL, or an
// inspection of it, names the source that reads it, and two at once make one source. Its view shows
// what of its URL a page may, and the URL itself has a route of its own.
func TestARuleSourceOverHTTP(t *testing.T) {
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
	made := decodeAs[CreatedRuleSource](t, put("c1", "api/rule-sources", creates, sourceBody("Ads", url, `{"kind":"single"}`)))
	src := made.Source
	if src.Name != "Ads" || src.Revision != 1 || src.Address != "raw.githubusercontent.com" || !src.HasHidden || src.Holds.Kind != domain.ShapeSingle ||
		src.Fetch.Outcome != domain.OutcomeOK || len(made.Lists) != 1 || made.Lists[0].Name != "Ads" || made.Lists[0].Origin.Pick.Kind != domain.PickWhole || made.Lists[0].DomainCount != 1 {
		t.Fatalf("made %+v", made)
	}
	if req := rs.last(); req.Conditional || req.Location.Reveal() != "https://raw.githubusercontent.com/org/repo/main/Ads.txt?token=secret" {
		t.Errorf("read %+v of %s", req, req.Location.Reveal())
	}
	if state := read(t, server.URL, "api/state"); strings.Contains(state.body, "secret") || !strings.Contains(state.body, `"address":"raw.githubusercontent.com/org/repo/main/Ads.txt"`) {
		t.Errorf("the view: %s", state.body)
	}
	got := decodeAs[struct {
		URL      string `json:"url"`
		Revision int    `json:"revision"`
	}](t, read(t, server.URL, "api/rule-sources/"+string(src.ID)+"/url"))
	if got.URL != "https://raw.githubusercontent.com/org/repo/main/Ads.txt?token=secret" || got.Revision != 1 {
		t.Errorf("the URL came back %+v", got)
	}
	asked := rs.count()
	for i, again := range []string{"https://raw.githubusercontent.com:443/org/repo/main/Ads.txt?token=secret", "HTTPS://RAW.githubusercontent.com/org/repo/main/Ads.txt?token=secret#other"} {
		body := wantReason(t, "the same URL", put(fmt.Sprintf("dup%d", i), "api/rule-sources", creates, sourceBody(fmt.Sprintf("Again %d", i), again, `{"kind":"single"}`)), http.StatusConflict, RefusedDuplicateURL)
		if body.ExistingSourceID != src.ID || body.ExistingName != "Ads" {
			t.Errorf("the refusal names %q %q", body.ExistingSourceID, body.ExistingName)
		}
		inspected := decodeAs[RuleSourceInspection](t, mutate(t, server.URL, http.MethodPost, "api/rule-sources/inspect", "", nil, fmt.Sprintf(`{"url":%q}`, again)))
		if inspected.Kind != "existing" || inspected.ExistingSourceID == nil || *inspected.ExistingSourceID != src.ID || inspected.Holds == nil || inspected.Format != "" {
			t.Errorf("an inspection of the same URL: %+v", inspected)
		}
	}
	if rs.count() != asked {
		t.Error("a URL a source reads was read again")
	}
	decodeAs[CreatedRuleSource](t, put("case", "api/rule-sources", creates, sourceBody("Case", "https://raw.githubusercontent.com/org/repo/main/ads.txt?token=secret", `{"kind":"single"}`)))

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
			answers[i] = put(fmt.Sprintf("race%d", i), "api/rule-sources", creates, sourceBody(fmt.Sprintf("Race %d", i), "https://lists.example/race.txt", `{"kind":"single"}`))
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

// A rule source on a host a VPN subscription is fetched from shows its host alone, whichever was saved
// first, since such a provider writes its token in the path. The subscription shows its host too.
func TestASourceOnASubscriptionsHostHidesItsPath(t *testing.T) {
	h, server := newPageDaemon(t)
	rs := &reads{read: func(req rulelist.SourceRequest) rulelist.SourceRead { return okRead(t, req, "ads.example") }}
	rs.serve(h)
	made := decodeAs[CreatedRuleSource](t, mutate(t, server.URL, http.MethodPut, "api/rule-sources", "c1", creates,
		sourceBody("Routing", "https://sub.provider.example/routing/TOKEN123.json", `{"kind":"profile"}`)))
	if made.Source.Address != "sub.provider.example" || !made.Source.HasHidden || len(made.Lists) != 2 {
		t.Fatalf("made %+v", made)
	}
	names := []string{made.Lists[0].Name, made.Lists[1].Name}
	slices.Sort(names)
	if !slices.Equal(names, []string{"Routing · Block sites", "Routing · Direct IPs"}) {
		t.Errorf("the profile's lists are %v", names)
	}
	vpn := decodeAs[SourceView](t, mutate(t, server.URL, http.MethodPut, "api/sources/vpn", "v1", creates,
		`{"name":"","origin":{"kind":"remote","url":"https://SUB.provider.example/sub/OTHERTOKEN","userAgent":"","refreshEverySeconds":0,"paused":false}}`))
	if vpn.Origin.RemoteOriginDTO == nil || vpn.Origin.Host != "sub.provider.example" {
		t.Errorf("the subscription shows %+v", vpn.Origin.RemoteOriginDTO)
	}
	view := decodeAs[View](t, read(t, server.URL, "api/state"))
	if src := view.RuleSources[0]; src.Address != "sub.provider.example" || !src.HasHidden {
		t.Errorf("the rule source on its host shows %q, hidden %t", src.Address, src.HasHidden)
	}
	if strings.Contains(read(t, server.URL, "api/state").body, "TOKEN123") {
		t.Error("the view carries the path's token")
	}
}

// A bundle's new list, and new tags of one, are read of the body for every list of the bundle before
// they are saved, and a list the read gave nothing is refused. Its last list goes with its source, on
// the source's revision.
func TestABundlesListsOverHTTP(t *testing.T) {
	h, server := newPageDaemon(t)
	rs := &reads{read: func(req rulelist.SourceRequest) rulelist.SourceRead { return okRead(t, req, "x.example") }}
	rs.serve(h)
	put := func(key, path string, headers map[string]string, body string) answer {
		t.Helper()
		return mutate(t, server.URL, http.MethodPut, path, key, headers, body)
	}
	made := decodeAs[CreatedRuleSource](t, put("c1", "api/rule-sources", creates,
		sourceBody("geosite.dat", "https://lists.example/geosite.dat", `{"kind":"bundle","listName":"Video","tags":["Netflix","youtube","netflix"]}`)))
	video := made.Lists[0]
	if made.Source.Holds.BundleHoldsDTO == nil || made.Source.Holds.BundleKind != domain.BundleGeoSite || video.Name != "Video" || !slices.Equal(video.Origin.Pick.Tags, []string{"netflix", "youtube"}) {
		t.Fatalf("made %+v", made)
	}
	source := string(made.Source.ID)
	tags := func(name string, tags ...string) string {
		encoded, _ := json.Marshal(tags)
		return fmt.Sprintf(`{"name":%q,"origin":{"kind":"from","sourceId":%q,"pick":{"kind":"tags","tags":%s}}}`, name, source, encoded)
	}
	games := decodeAs[RuleListView](t, put("l1", "api/rule-lists", creates, tags("Games", "steam")))
	req := rs.last()
	if req.Conditional || len(req.Picks) != 2 || !slices.Equal(req.Picks[games.ID], []string{"steam"}) || !slices.Equal(req.Picks[video.ID], []string{"netflix", "youtube"}) {
		t.Errorf("a new list read %+v", req)
	}
	body := wantReason(t, "a new list of a tag the bundle lacks", put("l2", "api/rule-lists", creates, tags("Dead", "deadtag")), http.StatusUnprocessableEntity, RefusedMissingTag)
	if body.Detail != "deadtag" {
		t.Errorf("the refusal names %q", body.Detail)
	}
	edited := decodeAs[RuleListView](t, put("l3", "api/rule-lists/"+string(games.ID), at(games.Revision), tags("Games", "epic", "steam")))
	if req := rs.last(); req.Conditional || !slices.Equal(req.Picks[games.ID], []string{"epic", "steam"}) || edited.Revision != 2 || edited.DomainCount != 2 {
		t.Errorf("an edit read %+v and answered %+v", req, edited)
	}
	asked := rs.count()
	renamed := decodeAs[RuleListView](t, put("l4", "api/rule-lists/"+string(games.ID), at(edited.Revision), tags("Gaming", "steam", "epic")))
	if rs.count() != asked || renamed.Name != "Gaming" {
		t.Errorf("a rename that kept the tags read the bundle: %+v", renamed)
	}
	wantReason(t, "a list moved to another source's", put("l5", "api/rule-lists/"+string(games.ID), at(renamed.Revision),
		`{"name":"Gaming","origin":{"kind":"from","sourceId":"other","pick":{"kind":"tags","tags":["steam"]}}}`), http.StatusNotFound, RefusedRuleSourceGone)
	path := "api/rule-lists/" + string(video.ID)
	if gone := mutate(t, server.URL, http.MethodDelete, "api/rule-lists/"+string(games.ID), "d1", nil, ""); gone.status/100 != 2 {
		t.Fatalf("delete a list of two: %+v", gone)
	}
	wantReason(t, "the last list with no source revision", mutate(t, server.URL, http.MethodDelete, path, "d2", nil, ""), http.StatusPreconditionRequired, RefusedSourceRevision)
	wantReason(t, "the last list on a stale source revision", mutate(t, server.URL, http.MethodDelete, path+"?sourceRevision=9", "d3", nil, ""), http.StatusPreconditionFailed, RefusedStale)
	if gone := mutate(t, server.URL, http.MethodDelete, path+"?sourceRevision=1", "d4", at(video.Revision), ""); gone.status/100 != 2 {
		t.Fatalf("delete the last list: %+v", gone)
	}
	view := decodeAs[View](t, read(t, server.URL, "api/state"))
	if len(view.RuleSources) != 0 || len(view.RuleLists) != 0 {
		t.Errorf("left %+v %+v", view.RuleSources, view.RuleLists)
	}
}

// A refresh that lands while a list's new tags read the bundle outruns that read: the handler reads
// again, and the write is saved of the fresh read rather than refused or rolling the refresh back.
func TestANewTagsReadARefreshOutranIsReadAgain(t *testing.T) {
	h, server := newPageDaemon(t)
	rs := &reads{read: func(req rulelist.SourceRequest) rulelist.SourceRead { return okRead(t, req, "x.example") }}
	rs.serve(h)
	put := func(key, path string, headers map[string]string, body string) answer {
		t.Helper()
		return mutate(t, server.URL, http.MethodPut, path, key, headers, body)
	}
	made := decodeAs[CreatedRuleSource](t, put("c1", "api/rule-sources", creates,
		sourceBody("geosite.dat", "https://lists.example/geosite.dat", `{"kind":"bundle","listName":"Video","tags":["netflix"]}`)))
	source, video := made.Source.ID, made.Lists[0]
	gen := func() uint64 {
		app, _ := h.current()
		return app.published.Load().fetchGens[source]
	}
	before := gen()
	var edits atomic.Int32
	rs.mu.Lock()
	rs.read = func(req rulelist.SourceRequest) rulelist.SourceRead {
		if !slices.Equal(req.Picks[video.ID], []string{"hulu", "netflix"}) {
			read := okRead(t, req, "x.example")
			read.Lists[video.ID] = rulelist.ListRead{Snapshot: parsedList(t, "refreshed.example")}
			return read
		}
		if edits.Add(1) == 1 {
			if pressed := mutate(t, server.URL, http.MethodPost, "api/rule-sources/"+string(source)+"/refresh", "r1", nil, ""); pressed.status != http.StatusAccepted {
				t.Errorf("a refresh answered %+v", pressed)
			}
			for deadline := time.Now().Add(10 * time.Second); gen() == before; time.Sleep(5 * time.Millisecond) {
				if time.Now().After(deadline) {
					t.Error("the refresh never landed")
					break
				}
			}
		}
		return okRead(t, req, "x.example")
	}
	rs.mu.Unlock()
	edited := decodeAs[RuleListView](t, put("l1", "api/rule-lists/"+string(video.ID), at(video.Revision),
		fmt.Sprintf(`{"name":"Video","origin":{"kind":"from","sourceId":%q,"pick":{"kind":"tags","tags":["netflix","hulu"]}}}`, source)))
	if edits.Load() != 2 || edited.Revision != video.Revision+1 || edited.DomainCount != 2 {
		t.Errorf("the edit read %d times and answered %+v", edits.Load(), edited)
	}
}

// A failing tag-edit read (such as missing_tag) that a concurrent refresh outran must not be
// remembered as a permanent 422 receipt: the controller sees FetchGen moved and retries afresh.
func TestAFailingTagsReadARefreshOutranRetriesInsteadOfSaving422(t *testing.T) {
	h, server := newPageDaemon(t)
	rs := &reads{read: func(req rulelist.SourceRequest) rulelist.SourceRead { return okRead(t, req, "x.example") }}
	rs.serve(h)
	put := func(key, path string, headers map[string]string, body string) answer {
		t.Helper()
		return mutate(t, server.URL, http.MethodPut, path, key, headers, body)
	}
	made := decodeAs[CreatedRuleSource](t, put("c1", "api/rule-sources", creates,
		sourceBody("geosite.dat", "https://lists.example/geosite.dat", `{"kind":"bundle","listName":"Video","tags":["netflix"]}`)))
	source, video := made.Source.ID, made.Lists[0]
	gen := func() uint64 {
		app, _ := h.current()
		return app.published.Load().fetchGens[source]
	}
	before := gen()
	var edits atomic.Int32
	rs.mu.Lock()
	rs.read = func(req rulelist.SourceRequest) rulelist.SourceRead {
		if !slices.Equal(req.Picks[video.ID], []string{"hulu", "netflix"}) {
			read := okRead(t, req, "x.example")
			read.Lists[video.ID] = rulelist.ListRead{Snapshot: parsedList(t, "refreshed.example")}
			return read
		}
		if edits.Add(1) == 1 {
			if pressed := mutate(t, server.URL, http.MethodPost, "api/rule-sources/"+string(source)+"/refresh", "r1", nil, ""); pressed.status != http.StatusAccepted {
				t.Errorf("a refresh answered %+v", pressed)
			}
			for deadline := time.Now().Add(10 * time.Second); gen() == before; time.Sleep(5 * time.Millisecond) {
				if time.Now().After(deadline) {
					t.Error("the refresh never landed")
					break
				}
			}
			stale := okRead(t, req, "x.example")
			stale.Lists[video.ID] = rulelist.ListRead{Failure: catalogue.FailMissingTag, Missing: []string{"hulu"}}
			return stale
		}
		return okRead(t, req, "x.example")
	}
	rs.mu.Unlock()
	body := fmt.Sprintf(`{"name":"Video","origin":{"kind":"from","sourceId":%q,"pick":{"kind":"tags","tags":["netflix","hulu"]}}}`, source)
	first := put("l-missing", "api/rule-lists/"+string(video.ID), at(video.Revision), body)
	if first.status != http.StatusOK {
		t.Fatalf("outrun missing-tag read answered %+v; want 200 after retry", first)
	}
	edited := decodeAs[RuleListView](t, first)
	if edits.Load() != 2 || edited.Revision != video.Revision+1 || edited.DomainCount != 2 {
		t.Errorf("the edit read %d times and answered %+v", edits.Load(), edited)
	}
	replayed := put("l-missing", "api/rule-lists/"+string(video.ID), at(video.Revision), body)
	if replayed.status != http.StatusOK {
		t.Fatalf("replay answered %+v; want 200", replayed)
	}
}

// A source's new URL is read of the body for its lists before it is saved, and must give each what it
// asks.
func TestASourcesNewURLIsReadFirst(t *testing.T) {
	h, server := newPageDaemon(t)
	rs := &reads{read: func(req rulelist.SourceRequest) rulelist.SourceRead { return okRead(t, req, "x.example") }}
	rs.serve(h)
	put := func(key, path string, headers map[string]string, body string) answer {
		t.Helper()
		return mutate(t, server.URL, http.MethodPut, path, key, headers, body)
	}
	made := decodeAs[CreatedRuleSource](t, put("c1", "api/rule-sources", creates,
		sourceBody("geosite.dat", "https://lists.example/geosite.dat", `{"kind":"bundle","listName":"Video","tags":["netflix"]}`)))
	path := "api/rule-sources/" + string(made.Source.ID)
	update := func(url string) string {
		return fmt.Sprintf(`{"name":"geo","url":%q,"refreshEverySeconds":3600,"paused":false}`, url)
	}
	other := decodeAs[CreatedRuleSource](t, put("c2", "api/rule-sources", creates, sourceBody("Other", "https://lists.example/other.txt", `{"kind":"single"}`)))
	body := wantReason(t, "another source's URL", put("u1", path, at(1), update("https://lists.example/other.txt")), http.StatusConflict, RefusedDuplicateURL)
	if body.ExistingSourceID != other.Source.ID {
		t.Errorf("the refusal names %q", body.ExistingSourceID)
	}
	rs.mu.Lock()
	rs.read = func(req rulelist.SourceRequest) rulelist.SourceRead {
		read := okRead(t, req, "x.example")
		for id := range read.Lists {
			read.Lists[id] = rulelist.ListRead{Failure: catalogue.FailMissingTag, Missing: []string{"netflix"}}
		}
		return read
	}
	rs.mu.Unlock()
	wantReason(t, "a URL that lacks a list's tags", put("u2", path, at(1), update("https://mirror.example/geosite.dat")), http.StatusUnprocessableEntity, RefusedMissingTag)
	rs.mu.Lock()
	rs.read = func(req rulelist.SourceRequest) rulelist.SourceRead { return okRead(t, req, "x.example") }
	rs.mu.Unlock()
	moved := decodeAs[RuleSourceView](t, put("u3", path, at(1), update("https://mirror.example/geosite.dat?k=v")))
	if req := rs.last(); req.Conditional || req.Location.Reveal() != "https://mirror.example/geosite.dat?k=v" || moved.Revision != 2 || moved.Address != "mirror.example" || !moved.HasHidden || moved.Name != "geo" {
		t.Errorf("a new URL read %+v and answered %+v", req, moved)
	}
	asked := rs.count()
	if kept := decodeAs[RuleSourceView](t, put("u4", path, at(2), `{"name":"geo","url":null,"refreshEverySeconds":3600,"paused":true}`)); !kept.Paused || rs.count() != asked {
		t.Errorf("a pause read the URL: %+v", kept)
	}
	if pressed := mutate(t, server.URL, http.MethodPost, path+"/refresh", "r1", nil, ""); pressed.status != http.StatusAccepted || pressed.body != "{}" {
		t.Errorf("a refresh answered %+v", pressed)
	}
	wantReason(t, "a delete of a source whose lists no rule matches, stale", mutate(t, server.URL, http.MethodDelete, path, "d1", at(1), ""), http.StatusPreconditionFailed, RefusedStale)
	if gone := mutate(t, server.URL, http.MethodDelete, path, "d2", at(3), ""); gone.status/100 != 2 {
		t.Errorf("delete: %+v", gone)
	}
}

// A key a rule-list write took before rule sources replays nothing of what it answered then.
func TestAnOldRuleListReceiptIsNoReplay(t *testing.T) {
	h, server := newPageDaemon(t)
	body := pastedBody("Streaming", "video.example")
	req, err := http.NewRequest(http.MethodPut, server.URL+DefaultBasePath+"api/rule-lists", strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("If-None-Match", "*")
	old := fingerprintWithout(req, []byte(body))
	h.paused(func(app *App) {
		receipt := Receipt{Request: "old-key", Revision: 1, Answer: &Answer{Status: 200, Body: []byte(`{"id":"x","origin":{"kind":"remote"}}`)}}
		if err := app.control.store.commit(context.Background(), transaction{Request: &receipt, RequestDigest: old}); err != nil {
			t.Fatal(err)
		}
	})
	wantReason(t, "a resend of a write made before rule sources", mutate(t, server.URL, http.MethodPut, "api/rule-lists", "old-key", creates, body), http.StatusUnprocessableEntity, RefusedKeyReused)
	decodeAs[RuleListView](t, mutate(t, server.URL, http.MethodPut, "api/rule-lists", "new-key", creates, body))
}

// fingerprintWithout is a request's fingerprint as a build before rule sources took it.
func fingerprintWithout(r *http.Request, body []byte) []byte {
	sum := sha256.New()
	for _, part := range []string{r.Method, r.URL.Path, r.Header.Get("If-Match"), r.Header.Get("If-None-Match")} {
		fmt.Fprintf(sum, "%d:%s,", len(part), part)
	}
	sum.Write(body)
	return sum.Sum(nil)
}

// A pasted list is bigger than a form, and its route takes it; its text comes back on its own route.
func TestAPastedRuleListOverHTTP(t *testing.T) {
	_, server := newPageDaemon(t)
	put := func(key, path string, headers map[string]string, body string) answer {
		t.Helper()
		return mutate(t, server.URL, http.MethodPut, path, key, headers, body)
	}
	text := "# mine\nvideo.example\n203.0.113.7 # one\n"
	made := put("c1", "api/rule-lists", creates, pastedBody("Streaming", text))
	list := decodeAs[RuleListView](t, made)
	if !domain.ValidID(string(list.ID)) || list.Revision != 1 || list.Origin.Kind != "manual" || list.State != nil || list.DomainCount != 1 || list.IPCount != 1 || list.UsedBy == nil {
		t.Fatalf("created %s", made.body)
	}
	if again := put("c1", "api/rule-lists", creates, pastedBody("Streaming", text)); again.body != made.body {
		t.Errorf("a replay answered %s, not %s", again.body, made.body)
	}
	path := "api/rule-lists/" + string(list.ID)
	if got := decodeAs[RuleListText](t, read(t, server.URL, path+"/text")); got.Revision != 1 || got.Text != text {
		t.Errorf("the text came back %+v", got)
	}
	wantReason(t, "a name in use", put("c2", "api/rule-lists", creates, pastedBody(" STREAMING ", "a.example")), http.StatusUnprocessableEntity, RefusedNameTaken)
	wantReason(t, "no precondition", put("c3", "api/rule-lists", nil, pastedBody("B", "a.example")), http.StatusPreconditionRequired, RefusedNoRevision)
	wantReason(t, "an entry that isn't one", put("b1", path, at(1), pastedBody("Streaming", "a.example\n\nnot an entry\n")), http.StatusUnprocessableEntity, RefusedBadEntry)
	wantReason(t, "a change to a source", put("o1", path, at(1), `{"name":"Streaming","origin":{"kind":"from","sourceId":"s","pick":{"kind":"whole"}}}`), http.StatusUnprocessableEntity, RefusedOriginFixed)
	renamed := decodeAs[RuleListView](t, put("r1", path, at(1), `{"name":"streaming","origin":{"kind":"manual","text":null}}`))
	if renamed.Revision != 2 || renamed.Name != "streaming" || renamed.DomainCount != 1 {
		t.Errorf("a rename answered %+v", renamed)
	}
	big := manyEntries(20_000)
	if got := decodeAs[RuleListView](t, put("big", path, at(2), pastedBody("streaming", big))); got.DomainCount != 20_000 {
		t.Errorf("%d domains", got.DomainCount)
	}
	if gone := mutate(t, server.URL, http.MethodDelete, path, "d1", nil, ""); gone.status/100 != 2 {
		t.Errorf("delete: %+v", gone)
	}
	wantReason(t, "its text", read(t, server.URL, path+"/text"), http.StatusNotFound, RefusedRuleListGone)
}

// A delete creates nothing, so If-None-Match refuses it before anything is deleted, of a source and of
// a list alike.
func TestADeleteRefusesIfNoneMatch(t *testing.T) {
	h, server := newPageDaemon(t)
	rs := &reads{read: func(req rulelist.SourceRequest) rulelist.SourceRead { return okRead(t, req, "x.example") }}
	rs.serve(h)
	made := decodeAs[CreatedRuleSource](t, mutate(t, server.URL, http.MethodPut, "api/rule-sources", "c1", creates,
		sourceBody("geosite.dat", "https://lists.example/geosite.dat", `{"kind":"bundle","listName":"Video","tags":["netflix"]}`)))
	games := decodeAs[RuleListView](t, mutate(t, server.URL, http.MethodPut, "api/rule-lists", "l1", creates,
		fmt.Sprintf(`{"name":"Games","origin":{"kind":"from","sourceId":%q,"pick":{"kind":"tags","tags":["steam"]}}}`, made.Source.ID)))
	wantReason(t, "a list's delete with If-None-Match", mutate(t, server.URL, http.MethodDelete, "api/rule-lists/"+string(games.ID), "d1", creates, ""),
		http.StatusPreconditionRequired, RefusedNoRevision)
	wantReason(t, "a source's delete with If-None-Match", mutate(t, server.URL, http.MethodDelete, "api/rule-sources/"+string(made.Source.ID), "d2", creates, ""),
		http.StatusPreconditionRequired, RefusedNoRevision)
	view := decodeAs[View](t, read(t, server.URL, "api/state"))
	if len(view.RuleSources) != 1 || len(view.RuleLists) != 2 {
		t.Errorf("a refused delete left %d sources and %d lists", len(view.RuleSources), len(view.RuleLists))
	}
}

// A single source's URL sent again under its own name, with a fresh key, names the source that reads
// it rather than the name its list took.
func TestASourceSentAgainIsADuplicateBeforeItsName(t *testing.T) {
	h, server := newPageDaemon(t)
	rs := &reads{read: func(req rulelist.SourceRequest) rulelist.SourceRead { return okRead(t, req, "ads.example") }}
	rs.serve(h)
	body := sourceBody("Ads", "https://lists.example/ads.txt", `{"kind":"single"}`)
	made := decodeAs[CreatedRuleSource](t, mutate(t, server.URL, http.MethodPut, "api/rule-sources", "c1", creates, body))
	refused := wantReason(t, "the same source again", mutate(t, server.URL, http.MethodPut, "api/rule-sources", "c2", creates, body), http.StatusConflict, RefusedDuplicateURL)
	if refused.ExistingSourceID != made.Source.ID || refused.ExistingName != "Ads" {
		t.Errorf("the refusal names %q %q", refused.ExistingSourceID, refused.ExistingName)
	}
}

// A write's answer is its key's receipt, so it shows a rule source's host alone: a VPN subscription
// added later on that host hides the path from the view, and a replay can't give it back.
func TestARuleSourceReceiptShowsItsHostAlone(t *testing.T) {
	h, server := newPageDaemon(t)
	rs := &reads{read: func(req rulelist.SourceRequest) rulelist.SourceRead { return okRead(t, req, "ads.example") }}
	rs.serve(h)
	body := sourceBody("Public", "https://test.example/public-list", `{"kind":"single"}`)
	made := mutate(t, server.URL, http.MethodPut, "api/rule-sources", "c1", creates, body)
	if src := decodeAs[CreatedRuleSource](t, made).Source; src.Address != "test.example" || !src.HasHidden {
		t.Errorf("the answer shows %q, hidden %t", src.Address, src.HasHidden)
	}
	if view := decodeAs[View](t, read(t, server.URL, "api/state")); view.RuleSources[0].Address != "test.example/public-list" || view.RuleSources[0].HasHidden {
		t.Errorf("the view before a subscription shows %q, hidden %t", view.RuleSources[0].Address, view.RuleSources[0].HasHidden)
	}
	decodeAs[SourceView](t, mutate(t, server.URL, http.MethodPut, "api/sources/vpn", "v1", creates,
		`{"name":"","origin":{"kind":"remote","url":"https://test.example/sub/TOKEN","userAgent":"","refreshEverySeconds":0,"paused":false}}`))
	state := read(t, server.URL, "api/state")
	if view := decodeAs[View](t, state); view.RuleSources[0].Address != "test.example" || !view.RuleSources[0].HasHidden {
		t.Errorf("the view shows %q, hidden %t", view.RuleSources[0].Address, view.RuleSources[0].HasHidden)
	}
	replayed := mutate(t, server.URL, http.MethodPut, "api/rule-sources", "c1", creates, body)
	if src := decodeAs[CreatedRuleSource](t, replayed).Source; src.Address != "test.example" || !src.HasHidden {
		t.Errorf("the replay shows %q, hidden %t", src.Address, src.HasHidden)
	}
	for what, got := range map[string]string{"the view": state.body, "the replay": replayed.body} {
		if strings.Contains(got, "public-list") {
			t.Errorf("%s discloses the path: %s", what, got)
		}
	}
	var stored int
	h.paused(func(app *App) {
		if err := app.control.store.writer.QueryRow(`SELECT count(*) FROM request_receipts WHERE instr(CAST(body AS TEXT), 'public-list') > 0`).Scan(&stored); err != nil {
			t.Fatal(err)
		}
	})
	if stored != 0 {
		t.Errorf("%d receipts hold the path", stored)
	}
}
