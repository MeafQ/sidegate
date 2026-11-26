package daemon

import (
	"context"
	"net/http"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"sidegate/internal/catalogue"
	"sidegate/internal/domain"
	"sidegate/internal/rulelist"
)

const profileURL = "https://profiles.example/roscom.json"

func bucketOf(b domain.ProfileBucket) *domain.RuleListSelection {
	return &domain.RuleListSelection{Kind: domain.SelectProfileBucket, Bucket: b}
}

func parsedList(t *testing.T, text string) domain.RuleListSnapshot {
	t.Helper()
	snapshot, err := rulelist.Parse(text, false)
	if err != nil {
		t.Fatal(err)
	}
	return snapshot
}

// profileList is a list of one bucket of the profile at url, read once already.
func (r *rig) profileList(id domain.RuleListID, url string, bucket domain.ProfileBucket, every time.Duration, paused bool, text string) {
	r.t.Helper()
	r.putList(id, RuleListInput{Name: string(id), Remote: &RuleListRemoteInput{URL: domain.NewSecret(url), RefreshEvery: every, Paused: paused, Selection: bucketOf(bucket),
		ReadFirst: true, Initial: &RuleListInitial{Snapshot: parsedList(r.t, text), Fetch: domain.RuleListFetchState{CheckedAt: r.clock, UpdatedAt: r.clock}}}})
}

// profileFetched is the profile fetch the controller hands out, or none.
func (r *rig) profileFetched() (rulelist.ProfileRequest, bool) {
	r.t.Helper()
	r.settle()
	select {
	case job := <-r.c.listJobs:
		if job.profile == nil {
			r.t.Fatalf("a list's fetch where a profile's was due: %+v", job.list.Basis)
		}
		return *job.profile, true
	default:
		return rulelist.ProfileRequest{}, false
	}
}

func memberIDs(req rulelist.ProfileRequest) []domain.RuleListID {
	var ids []domain.RuleListID
	for _, m := range req.Members {
		ids = append(ids, m.Basis.List)
	}
	return ids
}

// answered is the refreshes a profile's fetch gives, each member's snapshot by its id, or each failed
// with code when it is set.
func (r *rig) answered(req rulelist.ProfileRequest, code catalogue.FailureCode, lists map[domain.RuleListID]domain.RuleListSnapshot) []rulelist.Refresh {
	out := make([]rulelist.Refresh, 0, len(req.Members))
	for _, m := range req.Members {
		if code != "" {
			next := m.State
			next.CheckedAt, next.Failure, next.Failures = r.clock, string(code), m.State.Failures+1
			out = append(out, rulelist.Refresh{Basis: m.Basis, Outcome: catalogue.FetchFailed, Next: next})
			continue
		}
		out = append(out, rulelist.Refresh{Basis: m.Basis, Outcome: catalogue.Updated, Snapshot: lists[m.Basis.List], Next: domain.RuleListFetchState{CheckedAt: r.clock, UpdatedAt: r.clock}})
	}
	return out
}

func (r *rig) applyProfile(refreshes []rulelist.Refresh) {
	r.t.Helper()
	if err := r.c.applyListRefreshes(context.Background(), refreshes); err != nil {
		r.t.Fatal(err)
	}
}

// Lists of one profile's URL are read with one fetch and move together, or not at all: a name moved
// from Direct to Block is never in neither, a failure or a snapshot past the room keeps every one as it
// was, and a list edited while its profile was read sends the rest to be read again with it.
func TestAProfilesListsRefreshTogether(t *testing.T) {
	r := newRig(t, t.TempDir())
	r.c.listJobs = make(chan listJob, fetchCapacity)
	r.wanReads(domain.WANUp)
	r.profileList("block", profileURL, domain.BlockSites, time.Hour, false, "a.example")
	r.profileList("direct", profileURL, domain.DirectSites, time.Hour, false, "moved.example\nb.example")
	r.profileList("paused", profileURL, domain.ProxySites, time.Hour, true, "c.example")
	r.profileList("elsewhere", "https://profiles.example/other.json", domain.ProxySites, catalogue.MaxRefresh, false, "d.example")
	if _, due := r.profileFetched(); due {
		t.Fatal("a list read on its write is fetched again at once")
	}
	r.clock = r.clock.Add(2 * time.Hour)
	r.wanReads(domain.WANUp)
	job, due := r.profileFetched()
	if !due || job.Location.Reveal() != profileURL || !slices.Equal(memberIDs(job), []domain.RuleListID{"block", "direct"}) {
		t.Fatalf("the profile's fetch: %v, %t", memberIDs(job), due)
	}
	if job.Members[0].Bucket != domain.BlockSites || job.Members[1].Bucket != domain.DirectSites {
		t.Errorf("buckets %+v", job.Members)
	}
	if _, again := r.profileFetched(); again {
		t.Fatal("a list the fetch carries was fetched beside it")
	}
	r.applyProfile(r.answered(job, "", map[domain.RuleListID]domain.RuleListSnapshot{
		"block": parsedList(t, "a.example\nmoved.example"), "direct": parsedList(t, "b.example")}))
	moved := map[domain.RuleListID]ruleListState{"block": r.c.state.lists["block"], "direct": r.c.state.lists["direct"]}
	if len(moved["block"].Snapshot.Domains) != 2 || len(moved["direct"].Snapshot.Domains) != 1 || !moved["block"].Fetch.UpdatedAt.Equal(r.clock) {
		t.Fatalf("moved %+v", moved)
	}
	r = r.reopened()
	r.c.listJobs = make(chan listJob, fetchCapacity)
	for id, want := range moved {
		if back := r.c.state.lists[id]; back.Snapshot.Digest != want.Snapshot.Digest {
			t.Errorf("%s read back %+v", id, back.Snapshot)
		}
	}

	// A failure of the profile keeps both lists, and says so on each.
	r.clock = r.clock.Add(2 * time.Hour)
	r.wanReads(domain.WANUp)
	job, due = r.profileFetched()
	if !due || len(job.Members) != 2 {
		t.Fatalf("the next fetch: %v, %t", memberIDs(job), due)
	}
	r.applyProfile(r.answered(job, catalogue.FailMissingTag, nil))
	for id, want := range moved {
		if l := r.c.state.lists[id]; l.Snapshot.Digest != want.Snapshot.Digest || l.Fetch.Failure != string(catalogue.FailMissingTag) || l.Fetch.Failures != 1 {
			t.Errorf("%s after a failure: %+v", id, l.Fetch)
		}
	}

	// Snapshots past the room together are refused together, though either alone would fit.
	r.clock = r.clock.Add(2 * time.Hour)
	r.wanReads(domain.WANUp)
	job, _ = r.profileFetched()
	r.applyProfile(r.answered(job, "", map[domain.RuleListID]domain.RuleListSnapshot{
		"block": manyNames(rulelist.MaxEntries, 0), "direct": manyNames(MaxTotalRuleEntries-rulelist.MaxEntries, 0)}))
	for id, want := range moved {
		if l := r.c.state.lists[id]; l.Snapshot.Digest != want.Snapshot.Digest || l.Fetch.Failure != string(catalogue.FailBudgetExceeded) {
			t.Errorf("%s past the room: %+v", id, l.Fetch)
		}
	}

	// A list edited while its profile is read: neither moves, and both are read again at once.
	r.clock = r.clock.Add(2 * time.Hour)
	r.wanReads(domain.WANUp)
	job, _ = r.profileFetched()
	r.putList("direct", RuleListInput{Name: "Renamed", Remote: &RuleListRemoteInput{RefreshEvery: time.Hour, Selection: bucketOf(domain.DirectSites), ReadFirst: true}})
	r.applyProfile(r.answered(job, "", map[domain.RuleListID]domain.RuleListSnapshot{"block": parsedList(t, "new.example"), "direct": parsedList(t, "new.example")}))
	if l := r.c.state.lists["block"]; l.Snapshot.Digest != moved["block"].Snapshot.Digest {
		t.Error("a list moved without the one edited beside it")
	}
	job, due = r.profileFetched()
	if !due || !slices.Equal(memberIDs(job), []domain.RuleListID{"block", "direct"}) || job.Members[1].Basis.Revision != r.c.state.lists["direct"].Revision {
		t.Fatalf("after the edit: %+v, %t", job.Members, due)
	}
	r.applyProfile(r.answered(job, "", map[domain.RuleListID]domain.RuleListSnapshot{"block": parsedList(t, "a.example"), "direct": parsedList(t, "b.example")}))

	// A press of a paused list reads it with the rest of its profile's.
	if _, err := r.take(RefreshRuleList{ID: "paused"}); err != nil {
		t.Fatal(err)
	}
	job, due = r.profileFetched()
	if !due || !slices.Equal(memberIDs(job), []domain.RuleListID{"block", "direct", "paused"}) {
		t.Errorf("a paused list's press: %v, %t", memberIDs(job), due)
	}
}

func importedLists(t *testing.T, snapshots map[domain.ProfileBucket]string, order ...domain.ProfileBucket) []ImportedList {
	t.Helper()
	out := make([]ImportedList, 0, len(order))
	for _, b := range order {
		out = append(out, ImportedList{ID: domain.RuleListID("l-" + strings.ToLower(string(b))), Name: string(b), Bucket: b, Rule: domain.RuleID("r-" + strings.ToLower(string(b))),
			Initial: RuleListInitial{Snapshot: parsedList(t, snapshots[b])}})
	}
	return out
}

// An import makes its lists and its split route in one commit, each list's rule going where its
// bucket's action says in the profile's order, or makes nothing.
func TestAProfileImportCommitsWhole(t *testing.T) {
	r := newRig(t, t.TempDir())
	r.seed(lineage(t, "a", "s", "DE", "a.example"))
	r.putPicked("mine", "Mine", "a")
	snapshots := map[domain.ProfileBucket]string{domain.BlockSites: "ads.example", domain.ProxySites: "video.example", domain.DirectSites: "ru.example", domain.DirectIP: "5.5.5.0/24"}
	order := []domain.ProfileBucket{domain.BlockSites, domain.ProxySites, domain.DirectSites, domain.DirectIP}
	split := &ImportedSplitRoute{ID: "roscom", Name: "Roscom", ProxyExit: domain.GroupExit("mine"), DefaultExit: domain.ActionProxy}
	cmd := ImportProfile{URL: domain.NewSecret(profileURL), RefreshEvery: time.Hour, Lists: importedLists(t, snapshots, order...), SplitRoute: split}

	refusals := []struct {
		name   string
		change func(*ImportProfile)
		kind   CommandKind
		reason Reason
	}{
		{"a list's name taken", func(c *ImportProfile) { c.Lists[1].Name = "taken" }, KindValidation, RefusedNameTaken},
		{"two lists of one name", func(c *ImportProfile) { c.Lists[1].Name = c.Lists[0].Name }, KindValidation, RefusedNameTaken},
		{"a bucket twice", func(c *ImportProfile) { c.Lists[1].Bucket = c.Lists[0].Bucket }, KindValidation, RefusedBadSelection},
		{"no bucket", func(c *ImportProfile) { c.Lists[1].Bucket = "Sites" }, KindValidation, RefusedBadSelection},
		{"the split route's name taken", func(c *ImportProfile) {
			c.SplitRoute = &ImportedSplitRoute{ID: "roscom", Name: "Home", ProxyExit: split.ProxyExit}
		}, KindValidation, RefusedNameTaken},
		{"no Exit to proxy to", func(c *ImportProfile) { c.SplitRoute = &ImportedSplitRoute{ID: "roscom", Name: "Roscom"} }, KindValidation, RefusedMalformed},
		{"direct as the proxy Exit", func(c *ImportProfile) {
			c.SplitRoute = &ImportedSplitRoute{ID: "roscom", Name: "Roscom", ProxyExit: domain.DirectExit(), DefaultExit: domain.ActionDirect}
		}, KindValidation, RefusedMalformed},
		{"block as the proxy Exit", func(c *ImportProfile) {
			c.SplitRoute = &ImportedSplitRoute{ID: "roscom", Name: "Roscom", ProxyExit: domain.BlockExit(), DefaultExit: domain.ActionDirect}
		}, KindValidation, RefusedMalformed},
		{"direct as the proxy Exit of the default alone", func(c *ImportProfile) {
			c.Lists = slices.Delete(c.Lists, 1, 2) // No ProxySites.
			c.SplitRoute = &ImportedSplitRoute{ID: "roscom", Name: "Roscom", ProxyExit: domain.DirectExit(), DefaultExit: domain.ActionProxy}
		}, KindValidation, RefusedMalformed},
		{"block as the proxy Exit of the default alone", func(c *ImportProfile) {
			c.Lists = slices.Delete(c.Lists, 1, 2)
			c.SplitRoute = &ImportedSplitRoute{ID: "roscom", Name: "Roscom", ProxyExit: domain.BlockExit(), DefaultExit: domain.ActionProxy}
		}, KindValidation, RefusedMalformed},
		{"a split route as the proxy Exit", func(c *ImportProfile) {
			c.SplitRoute = &ImportedSplitRoute{ID: "roscom", Name: "Roscom", ProxyExit: domain.SplitExit("home"), DefaultExit: domain.ActionProxy}
		}, KindValidation, RefusedMalformed},
		{"an Exit that's gone", func(c *ImportProfile) {
			c.SplitRoute = &ImportedSplitRoute{ID: "roscom", Name: "Roscom", ProxyExit: domain.GroupExit("gone")}
		}, KindValidation, RefusedGroupGone},
		{"past the room together", func(c *ImportProfile) {
			c.Lists[0].Initial.Snapshot = manyNames(rulelist.MaxEntries, 0)
			c.Lists[1].Initial.Snapshot = manyNames(MaxTotalRuleEntries-rulelist.MaxEntries, 0)
		}, KindValidation, RefusedBudgetExceeded},
	}
	r.paste("taken", "taken.example")
	r.putSplit("home", domain.DirectExit(), on("taken", domain.BlockExit()))
	secrets := len(r.c.state.secrets)
	for _, c := range refusals {
		bad := cmd
		bad.Lists = slices.Clone(cmd.Lists)
		c.change(&bad)
		_, err := r.take(bad)
		r.wantRefused(err, c.kind, c.reason)
		if len(r.c.state.lists) != 1 || len(r.c.world.splits) != 1 || len(r.c.state.secrets) != secrets {
			t.Fatalf("%s left %d lists, %d split routes", c.name, len(r.c.state.lists), len(r.c.world.splits))
		}
	}
	if _, err := r.take(cmd); err != nil {
		t.Fatal(err)
	}
	check := func(r *rig) {
		t.Helper()
		sr, ok := r.c.world.splits["roscom"]
		if !ok || sr.Default != domain.GroupExit("mine") || len(sr.Rules) != 4 {
			t.Fatalf("split route %+v", sr)
		}
		want := []domain.Exit{domain.BlockExit(), domain.GroupExit("mine"), domain.DirectExit(), domain.DirectExit()}
		for i, rule := range sr.Rules {
			list := r.c.state.lists[rule.List]
			remote, _ := list.Origin.Remote()
			if rule.Exit != want[i] || rule.ID != cmd.Lists[i].Rule || rule.List != cmd.Lists[i].ID || !remote.Selection.Equal(bucketOf(order[i])) || list.Snapshot.Empty() ||
				r.c.state.secrets[remote.Location].Reveal() != profileURL || remote.RefreshEvery != time.Hour {
				t.Errorf("rule %d: %+v on %+v", i, rule, list)
			}
		}
	}
	check(r)
	r = r.reopened()
	check(r)

	// Without a split route the lists alone are made.
	alone := ImportProfile{URL: domain.NewSecret(profileURL), RefreshEvery: time.Hour, Lists: importedLists(t, snapshots, domain.DirectIP)}
	alone.Lists[0].ID, alone.Lists[0].Name = "l-alone", "Alone"
	if _, err := r.take(alone); err != nil || len(r.c.world.splits) != 2 || r.c.state.lists["l-alone"].Snapshot.Empty() {
		t.Errorf("lists alone: %v", err)
	}
}

// cannedProfile plays a profile's fetch: profile, and each bucket's list from its text.
type cannedProfile struct {
	mu      sync.Mutex
	profile rulelist.Profile
	lists   map[domain.ProfileBucket]domain.RuleListSnapshot
	code    catalogue.FailureCode
	missing []string
	asked   []rulelist.ProfileRequest
}

func (c *cannedProfile) fetch(_ context.Context, req rulelist.ProfileRequest) rulelist.ProfileRefresh {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.asked = append(c.asked, req)
	now := time.Now()
	p := c.profile
	out := rulelist.ProfileRefresh{Profile: &p}
	for _, m := range req.Members {
		if c.code != "" {
			out.Lists = append(out.Lists, rulelist.Refresh{Basis: m.Basis, Outcome: catalogue.FetchFailed, Missing: c.missing, Next: domain.RuleListFetchState{CheckedAt: now, Failures: 1, Failure: string(c.code)}})
			continue
		}
		out.Lists = append(out.Lists, rulelist.Refresh{Basis: m.Basis, Outcome: catalogue.Updated, Snapshot: c.lists[m.Bucket], Next: domain.RuleListFetchState{CheckedAt: now, UpdatedAt: now}})
	}
	return out
}

func (c *cannedProfile) asks() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.asked)
}

func TestAProfileImportOverHTTP(t *testing.T) {
	h, server := newPageDaemon(t)
	profile, err := rulelist.ParseProfile(`{"Name":"RoscomVPN","GlobalProxy":"true","RouteOrder":"block-proxy-direct","BlockSites":["a.example"],"ProxySites":["b.example"],"DirectSites":["c.example"],"DirectIp":["5.5.5.0/24"]}`)
	if err != nil {
		t.Fatal(err)
	}
	canned := &cannedProfile{profile: profile, lists: map[domain.ProfileBucket]domain.RuleListSnapshot{
		domain.BlockSites: parsedList(t, "ads.example\nmore-ads.example"), domain.ProxySites: parsedList(t, "video.example"),
		domain.DirectSites: parsedList(t, "ru.example"), domain.DirectIP: parsedList(t, "5.5.5.0/24")}}
	h.mu.Lock()
	h.profileFetch = canned.fetch
	h.mu.Unlock()
	imp := func(key, body string) answer {
		t.Helper()
		return mutate(t, server.URL, http.MethodPost, "api/rule-lists/import-profile", key, nil, body)
	}
	secret := "https://profiles.example/roscom.json?token=secret-token"
	body := func(lists, split string) string {
		return `{"url":"` + secret + `","refreshEverySeconds":86400,"paused":false,"lists":[` + lists + `]` + split + `}`
	}
	for _, c := range []struct {
		name, body string
		reason     Reason
	}{
		{"a deeplink", `{"url":"happ://routing/onadd/eyJ9","lists":[{"name":"B","bucket":"BlockSites"}]}`, RefusedDeeplink},
		{"plain http", `{"url":"http://profiles.example/p.json","lists":[{"name":"B","bucket":"BlockSites"}]}`, RefusedNotHTTPS},
		{"a refresh too soon", `{"url":"` + secret + `","refreshEverySeconds":60,"lists":[{"name":"B","bucket":"BlockSites"}]}`, RefusedBadRefresh},
		{"no lists", body(``, ``), RefusedBadSelection},
		{"a bucket twice", body(`{"name":"A","bucket":"BlockSites"},{"name":"B","bucket":"BlockSites"}`, ``), RefusedBadSelection},
		{"no such bucket", body(`{"name":"A","bucket":"blocksites"}`, ``), RefusedBadSelection},
		{"no name", body(`{"name":" ","bucket":"BlockSites"}`, ``), RefusedNoName},
		{"one name twice", body(`{"name":"A","bucket":"BlockSites"},{"name":"a","bucket":"ProxySites"}`, ``), RefusedNameTaken},
		{"a split route with no name", body(`{"name":"A","bucket":"BlockSites"}`, `,"splitRoute":{"name":"","proxyExit":null}`), RefusedNoName},
		{"a nested proxy Exit", body(`{"name":"A","bucket":"BlockSites"}`, `,"splitRoute":{"name":"S","proxyExit":{"kind":"split","split":"x"}}`), RefusedMalformed},
	} {
		wantReason(t, c.name, imp("bad "+c.name, c.body), http.StatusUnprocessableEntity, c.reason)
	}
	if canned.asks() != 0 {
		t.Fatalf("a refused import fetched %d times", canned.asks())
	}

	// Lists alone, in the order the profile matches them, read with one fetch.
	lists := body(`{"name":"roscomvpn · Direct sites","bucket":"DirectSites"},{"name":"roscomvpn · Block sites","bucket":"BlockSites"}`, ``)
	made := imp("p1", lists)
	view := decodeAs[ProfileImportView](t, made)
	if made.status != http.StatusOK || len(view.Lists) != 2 || view.SplitRoute != nil || !strings.Contains(made.body, `"splitRoute":null`) || strings.Contains(made.body, "secret-token") {
		t.Fatalf("lists alone: %d %s", made.status, made.body)
	}
	for i, want := range []struct {
		bucket  domain.ProfileBucket
		domains int
	}{{domain.BlockSites, 2}, {domain.DirectSites, 1}} {
		l := view.Lists[i]
		if l.Origin.Selection == nil || l.Origin.Selection.Kind != domain.SelectProfileBucket || l.Origin.Selection.Bucket != want.bucket || l.DomainCount != want.domains ||
			l.Origin.RefreshEverySeconds != 86400 || l.Origin.Fetch.UpdatedAt == nil || len(l.Origin.Selection.Tags) != 0 {
			t.Errorf("list %d: %+v %+v", i, l, l.Origin.Selection)
		}
	}
	if !strings.Contains(made.body, `"selection":{"kind":"profileBucket","bucket":"BlockSites"}`) {
		t.Errorf("a bucket's selection reads %s", made.body)
	}
	if canned.asks() != 1 || len(canned.asked[0].Members) != 2 || canned.asked[0].Location.Reveal() != secret {
		t.Errorf("fetched %+v", canned.asked)
	}
	if again := imp("p1", lists); again.body != made.body || canned.asks() != 1 {
		t.Errorf("a replay answered %s after %d fetches", again.body, canned.asks())
	}
	for _, l := range view.Lists {
		if got := decodeAs[struct{ URL string }](t, read(t, server.URL, "api/rule-lists/"+string(l.ID)+"/url")); got.URL != secret {
			t.Errorf("%s's URL is %q", l.Name, got.URL)
		}
	}
	wantReason(t, "a name in use", imp("p2", body(`{"name":"ROSCOMVPN · BLOCK SITES","bucket":"ProxySites"}`, ``)), http.StatusUnprocessableEntity, RefusedNameTaken)

	// With a split route. The profile proxies what no bucket matches, so the route needs an Exit to
	// proxy to, and one that is there.
	withSplit := func(proxy string) string {
		return body(`{"name":"Proxy","bucket":"ProxySites"},{"name":"IPs","bucket":"DirectIp"},{"name":"Sites","bucket":"DirectSites"}`,
			`,"splitRoute":{"name":"roscomvpn Default","proxyExit":`+proxy+`}`)
	}
	wantReason(t, "no proxy Exit", imp("s1", withSplit(`null`)), http.StatusUnprocessableEntity, RefusedMalformed)
	wantReason(t, "a proxy Exit that isn't there", imp("s2", withSplit(`{"kind":"group","group":"nowhere"}`)), http.StatusUnprocessableEntity, RefusedGroupGone)
	wantReason(t, "direct as the proxy Exit", imp("s2d", withSplit(`{"kind":"direct"}`)), http.StatusUnprocessableEntity, RefusedMalformed)
	wantReason(t, "block as the proxy Exit", imp("s2b", withSplit(`{"kind":"block"}`)), http.StatusUnprocessableEntity, RefusedMalformed)
	if view := decodeAs[View](t, read(t, server.URL, "api/state")); len(view.RuleLists) != 2 || len(view.SplitRoutes) != 0 {
		t.Fatalf("a refused import left %d lists, %d split routes", len(view.RuleLists), len(view.SplitRoutes))
	}
	canned.mu.Lock()
	canned.profile.GlobalProxy = false
	canned.mu.Unlock()
	split := decodeAs[ProfileImportView](t, imp("s3", body(`{"name":"IPs","bucket":"DirectIp"},{"name":"Sites","bucket":"DirectSites"}`, `,"splitRoute":{"name":"roscomvpn Default","proxyExit":null}`)))
	sr := split.SplitRoute
	if sr == nil || sr.Name != "roscomvpn Default" || sr.Default.Kind != "direct" || len(sr.Rules) != 2 || len(split.Lists) != 2 {
		t.Fatalf("split route %+v", split)
	}
	for i, rule := range sr.Rules {
		if rule.List != split.Lists[i].ID || rule.Exit.Kind != "direct" || len(split.Lists[i].UsedBy) != 1 || split.Lists[i].UsedBy[0].Split != sr.ID {
			t.Errorf("rule %d: %+v of %+v", i, rule, split.Lists[i])
		}
	}
	if split.Lists[0].Origin.Selection.Bucket != domain.DirectSites {
		t.Errorf("Sites match before IPs: %+v", split.Lists)
	}
	wantReason(t, "a split route's name in use", imp("s4", body(`{"name":"Other","bucket":"BlockSites"}`, `,"splitRoute":{"name":"ROSCOMVPN DEFAULT","proxyExit":null}`)), http.StatusUnprocessableEntity, RefusedNameTaken)

	// The lists together past the room, and a profile that fails, make nothing.
	canned.mu.Lock()
	canned.lists[domain.BlockSites], canned.lists[domain.ProxySites] = manyNames(rulelist.MaxEntries, 0), manyNames(rulelist.MaxEntries, 0)
	canned.mu.Unlock()
	wantReason(t, "past the room", imp("b1", body(`{"name":"Big block","bucket":"BlockSites"},{"name":"Big proxy","bucket":"ProxySites"}`, ``)), http.StatusUnprocessableEntity, RefusedBudgetExceeded)
	canned.mu.Lock()
	canned.code, canned.missing = catalogue.FailMissingTag, []string{"geosite:nope"}
	canned.mu.Unlock()
	if got := wantReason(t, "a missing tag", imp("f1", body(`{"name":"F","bucket":"BlockSites"}`, ``)), http.StatusUnprocessableEntity, RefusedMissingTag); got.Detail != "geosite:nope" {
		t.Errorf("missing detail %q", got.Detail)
	}
	if view := decodeAs[View](t, read(t, server.URL, "api/state")); len(view.RuleLists) != 4 || len(view.SplitRoutes) != 1 {
		t.Errorf("%d lists and %d split routes", len(view.RuleLists), len(view.SplitRoutes))
	}
}

// A bucket is picked of a profile as tags are of a bundle, one list at a time too.
func TestABucketSelectionOverHTTP(t *testing.T) {
	h, server := newPageDaemon(t)
	var asked []rulelist.Request
	h.mu.Lock()
	h.listFetch = func(_ context.Context, job rulelist.Request) rulelist.Refresh {
		asked = append(asked, job)
		now := time.Now()
		return rulelist.Refresh{Basis: job.Basis, Outcome: catalogue.Updated, Snapshot: parsedList(t, "a.example"), Next: domain.RuleListFetchState{CheckedAt: now, UpdatedAt: now}}
	}
	h.mu.Unlock()
	put := func(key, path string, headers map[string]string, selection string) answer {
		t.Helper()
		return mutate(t, server.URL, http.MethodPut, path, key, headers, `{"name":"B","origin":{"kind":"remote","url":"`+profileURL+`","refreshEverySeconds":3600,"selection":`+selection+`}}`)
	}
	for name, selection := range map[string]string{
		"no bucket":         `{"kind":"profileBucket"}`,
		"an unknown bucket": `{"kind":"profileBucket","bucket":"Sites"}`,
		"tags too":          `{"kind":"profileBucket","bucket":"BlockSites","tags":["ads"]}`,
		"a bucket of tags":  `{"kind":"geoTags","tags":["ads"],"bucket":"BlockSites"}`,
	} {
		wantReason(t, name, put("bad "+name, "api/rule-lists", creates, selection), http.StatusUnprocessableEntity, RefusedBadSelection)
	}
	made := decodeAs[RuleListView](t, put("c1", "api/rule-lists", creates, `{"kind":"profileBucket","bucket":"BlockSites"}`))
	if len(asked) != 1 || !asked[0].Selection.Equal(bucketOf(domain.BlockSites)) || made.Origin.Selection.Bucket != domain.BlockSites {
		t.Fatalf("made %+v after %+v", made, asked)
	}
	decodeAs[RuleListView](t, put("e1", "api/rule-lists/"+string(made.ID), at(1), `{"kind":"profileBucket","bucket":"ProxySites"}`))
	if len(asked) != 2 || !asked[1].Selection.Equal(bucketOf(domain.ProxySites)) || asked[1].State.ETag != "" {
		t.Errorf("another bucket of the same URL wasn't read afresh: %+v", asked)
	}
}

func TestAProfileInspectionOverHTTP(t *testing.T) {
	h, server := newPageDaemon(t)
	app, _ := h.current()
	app.listInspect = func(context.Context, domain.Secret) (rulelist.Inspection, catalogue.FailureCode) {
		return rulelist.Inspection{Format: rulelist.FormatProfile, Profile: &rulelist.ProfileInspection{Name: "RoscomVPN", DefaultExit: domain.ActionProxy,
			RouteOrder: "block-proxy-direct", DomainStrategy: "IPIfNonMatch", Fingerprint: "f", Ignored: []string{"DnsHosts"}, Buckets: []rulelist.BucketInfo{
				{Bucket: domain.BlockSites, Entries: rulelist.Counts{Domains: 743, Skipped: 2}, Missing: []string{"geosite:nope"}},
				{Bucket: domain.DirectIP, Entries: rulelist.Counts{IPs: 12}}}}}, ""
	}
	got := mutate(t, server.URL, http.MethodPost, "api/rule-lists/inspect", "i1", nil, `{"url":"`+profileURL+`"}`)
	want := `{"format":"profile","profile":{"name":"RoscomVPN","defaultExit":"proxy","routeOrder":"block-proxy-direct","domainStrategy":"IPIfNonMatch","fingerprint":"f","ignored":["DnsHosts"],"buckets":[` +
		`{"bucket":"BlockSites","action":"block","kind":"domains","domains":743,"ips":0,"skipped":2,"missing":["geosite:nope"]},` +
		`{"bucket":"DirectIp","action":"direct","kind":"ips","domains":0,"ips":12,"skipped":0,"missing":[]}]}}`
	if got.status != http.StatusOK || got.body != want {
		t.Errorf("%d %s", got.status, got.body)
	}
	wantReason(t, "a deeplink", mutate(t, server.URL, http.MethodPost, "api/rule-lists/inspect", "i2", nil, `{"url":"incy://routing/add/x"}`), http.StatusUnprocessableEntity, RefusedDeeplink)
}

// A press of a paused list while its profile is read for the rest never starts a second read of that
// profile beside the first: it waits, and once the first settles the whole profile is read again.
func TestAProfileIsNeverReadTwiceAtOnce(t *testing.T) {
	r := newRig(t, t.TempDir())
	r.c.listJobs = make(chan listJob, fetchCapacity)
	r.wanReads(domain.WANUp)
	r.profileList("block", profileURL, domain.BlockSites, time.Hour, false, "a.example")
	r.profileList("direct", profileURL, domain.DirectSites, time.Hour, false, "b.example")
	r.profileList("paused", profileURL, domain.ProxySites, time.Hour, true, "c.example")
	r.clock = r.clock.Add(2 * time.Hour)
	r.wanReads(domain.WANUp)
	job, due := r.profileFetched()
	if !due || !slices.Equal(memberIDs(job), []domain.RuleListID{"block", "direct"}) {
		t.Fatalf("the profile's fetch: %v, %t", memberIDs(job), due)
	}
	if _, err := r.take(RefreshRuleList{ID: "paused"}); err != nil {
		t.Fatal(err)
	}
	if second, again := r.profileFetched(); again {
		t.Fatalf("a second read of the profile in flight: %v", memberIDs(second))
	}
	r.clock = r.clock.Add(time.Second)
	if second, again := r.profileFetched(); again {
		t.Fatalf("a second read of the profile in flight, later: %v", memberIDs(second))
	}
	r.applyProfile(r.answered(job, "", map[domain.RuleListID]domain.RuleListSnapshot{"block": parsedList(t, "a2.example"), "direct": parsedList(t, "b2.example")}))
	after, due := r.profileFetched()
	if !due || !slices.Equal(memberIDs(after), []domain.RuleListID{"block", "direct", "paused"}) {
		t.Fatalf("the press once the first read settled: %v, %t", memberIDs(after), due)
	}
	if _, again := r.profileFetched(); again {
		t.Fatal("a read beside the whole profile's")
	}
	r.applyProfile(r.answered(after, "", map[domain.RuleListID]domain.RuleListSnapshot{
		"block": parsedList(t, "a3.example"), "direct": parsedList(t, "b3.example"), "paused": parsedList(t, "c3.example")}))
	for id, want := range map[domain.RuleListID]string{"block": "domain:a3.example", "direct": "domain:b3.example", "paused": "domain:c3.example"} {
		if l := r.c.state.lists[id]; !slices.Equal(l.Snapshot.Domains, []string{want}) {
			t.Errorf("%s holds %v", id, l.Snapshot.Domains)
		}
	}
	if len(r.c.profileFlights) != 0 {
		t.Errorf("flights kept: %v", r.c.profileFlights)
	}
}

// A failure of what a host answered is the host's, though the WAN was down meanwhile, and a paused
// list is never fetched again but by a press, whatever failed it.
func TestAPausedListsFailureWhileTheWANIsDown(t *testing.T) {
	r := newRig(t, t.TempDir())
	r.c.listJobs = make(chan listJob, fetchCapacity)
	r.wanReads(domain.WANUp)
	r.profileList("paused", profileURL, domain.ProxySites, time.Hour, true, "c.example")
	before := r.c.state.lists["paused"]
	press := func() rulelist.ProfileRequest {
		t.Helper()
		if _, err := r.take(RefreshRuleList{ID: "paused"}); err != nil {
			t.Fatal(err)
		}
		job, due := r.profileFetched()
		if !due || !slices.Equal(memberIDs(job), []domain.RuleListID{"paused"}) {
			t.Fatalf("the press: %v, %t", memberIDs(job), due)
		}
		r.wanReads(domain.WANDown)
		return job
	}
	r.applyProfile(r.answered(press(), catalogue.FailMissingTag, nil))
	l := r.c.state.lists["paused"]
	if l.Fetch.Failure != string(catalogue.FailMissingTag) || l.Fetch.Failures != 1 || l.Snapshot.Digest != before.Snapshot.Digest {
		t.Errorf("a missing tag while the WAN was down: %+v", l.Fetch)
	}
	if remote, _ := l.Origin.Remote(); !remote.Paused {
		t.Error("the list was unpaused")
	}
	r.clock = r.clock.Add(2 * time.Minute)
	r.wanReads(domain.WANUp)
	if _, due := r.profileFetched(); due {
		t.Error("a paused list's failure was tried again unpressed")
	}
	r.applyProfile(r.answered(press(), catalogue.FailNetwork, nil))
	if got := r.c.state.lists["paused"].Fetch; got != l.Fetch {
		t.Errorf("an outage moved the fetch state: %+v", got)
	}
	r.clock = r.clock.Add(2 * time.Minute)
	r.wanReads(domain.WANUp)
	if _, due := r.profileFetched(); due {
		t.Error("a paused list the WAN failed was tried again unpressed")
	}
}

// A paused list pressed beside a sibling that is deleted while their profile is read keeps what the
// host answered, though the WAN was down meanwhile, and is never read again unpressed: neither for the
// sibling's going nor for the outage.
func TestAPausedListsFailureOutlivesASiblingDeletedMidRead(t *testing.T) {
	for _, code := range []catalogue.FailureCode{catalogue.FailMissingTag, catalogue.FailBadEncoding, catalogue.FailNetwork} {
		t.Run(string(code), func(t *testing.T) {
			r := newRig(t, t.TempDir())
			r.c.listJobs = make(chan listJob, fetchCapacity)
			r.wanReads(domain.WANUp)
			r.profileList("active", profileURL, domain.BlockSites, time.Hour, false, "a.example")
			r.profileList("paused", profileURL, domain.ProxySites, time.Hour, true, "c.example")
			before := r.c.state.lists["paused"]
			if _, err := r.take(RefreshRuleList{ID: "paused"}); err != nil {
				t.Fatal(err)
			}
			job, due := r.profileFetched()
			if !due || !slices.Equal(memberIDs(job), []domain.RuleListID{"active", "paused"}) {
				t.Fatalf("the press: %v, %t", memberIDs(job), due)
			}
			if _, err := r.take(DeleteRuleList{ID: "active"}); err != nil {
				t.Fatal(err)
			}
			r.wanReads(domain.WANDown)
			r.applyProfile(r.answered(job, code, nil))
			l := r.c.state.lists["paused"]
			if code == catalogue.FailNetwork {
				if l.Fetch != before.Fetch {
					t.Errorf("an outage moved the fetch state: %+v", l.Fetch)
				}
			} else if l.Fetch.Failure != string(code) || l.Fetch.Failures != 1 || l.Snapshot.Digest != before.Snapshot.Digest {
				t.Errorf("the host's %s, the sibling deleted: %+v", code, l.Fetch)
			}
			for range 3 {
				r.clock = r.clock.Add(2 * time.Minute)
				r.wanReads(domain.WANUp)
				if again, due := r.profileFetched(); due {
					t.Fatalf("the paused list was read again unpressed: %v", memberIDs(again))
				}
			}
		})
	}
}
