package daemon

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"sidegate/internal/domain"
	"sidegate/internal/fetch"
	"sidegate/internal/rulelist"
)

// listJob is the read the controller hands out next, if one is due.
func (r *rig) listJob() (listJob, bool) {
	r.t.Helper()
	if r.c.listJobs == nil {
		r.c.listJobs = make(chan listJob, 8)
	}
	r.c.startListFetches(r.clock)
	select {
	case job := <-r.c.listJobs:
		return job, true
	default:
		return listJob{}, false
	}
}

// answer lands read as the answer to job.
func (r *rig) answer(job listJob, read rulelist.SourceRead) {
	r.t.Helper()
	read.Basis = job.req.Basis
	if err := r.c.applyListRead(context.Background(), listResult{read: read, pressed: job.pressed}); err != nil {
		r.t.Fatal(err)
	}
}

func wantRefusal(t *testing.T, what string, err error, kind CommandKind, reason Reason) *CommandError {
	t.Helper()
	var refusal *CommandError
	if !errors.As(err, &refusal) || refusal.Kind != kind || refusal.Reason != reason {
		t.Errorf("%s: %v, want %s %s", what, err, kind, reason)
		return &CommandError{}
	}
	return refusal
}

// geo makes a geosite bundle geo, of tags netflix, steam and youtube.
func (r *rig) geo() {
	r.t.Helper()
	if err := r.makeFeed("geo", "geosite.dat", "https://lists.example/geosite.dat", r.bundleRead([]string{"netflix", "steam", "youtube"}, nil)); err != nil {
		r.t.Fatal(err)
	}
}

// tagRead is the read a route's save makes of geo for tags, each holding its own name.
func (r *rig) tagRead(tags ...string) map[domain.MatchSourceID]rulelist.SourceRead {
	got := map[string]rulelist.ListRead{}
	for _, tag := range tags {
		got[tag] = r.took(tag + ".example")
	}
	return map[domain.MatchSourceID]rulelist.SourceRead{"geo": withBasis(r.bundleRead(nil, got), "geo", r.c.state.lists["geo"].Revision)}
}

// loadTV puts slot tv on a route whose rule video refers to geo's netflix, which its save loads.
func (r *rig) loadTV() {
	r.t.Helper()
	if err := r.saveRoute("sr-tv", "tv", domain.DirectExit(), r.tagRead("netflix"), onRefs("video", domain.BlockExit(), tagRefs("netflix")...)); err != nil {
		r.t.Fatal(err)
	}
	r.putSplit("tv", domain.DirectExit(), onRefs("video", domain.BlockExit(), tagRefs("netflix")...))
}

func tagRefs(tags ...string) []domain.SliceRef {
	var out []domain.SliceRef
	for _, tag := range tags {
		out = append(out, domain.SliceRef{Source: "geo", Slice: tag})
	}
	return out
}

// A bundle is one list of no tag until a rule refers to one, which the route's save loads. A refresh
// reads every tag stored, once for all, and each takes its entries or keeps what it held, saying why:
// the bundle then reads partial and keeps no validator, so its next read is of the body. What it says
// outlives a restart. A tag no rule refers to any more goes with the save that drops it.
func TestABundlesTagsTakeAReadEachAlone(t *testing.T) {
	r := newRig(t, t.TempDir())
	r.geo()
	if len(r.c.state.slices) != 0 {
		t.Fatalf("a new bundle holds %v", r.c.state.slices)
	}
	if err := r.saveRoute("home", "Home", domain.DirectExit(), nil, onRefs("video", domain.BlockExit(), tagRefs("netflix")...)); err == nil {
		t.Fatal("a tag nothing read was saved")
	}
	if err := r.saveRoute("home", "Home", domain.DirectExit(), r.tagRead("netflix", "steam"), onRefs("video", domain.BlockExit(), tagRefs("netflix")...),
		onRefs("games", domain.DirectExit(), tagRefs("steam")...)); err != nil {
		t.Fatal(err)
	}
	if s, ok := r.slice("geo", "netflix"); !ok || !s.Loaded() || !slices.Equal(s.Entries.Domains, []string{"domain:netflix.example"}) {
		t.Fatalf("netflix is %+v", s)
	}
	r.clock = r.clock.Add(2 * time.Hour)
	job, due := r.listJob()
	if !due || !slices.Equal(job.req.Tags, []string{"netflix", "steam"}) || job.req.Holds != domain.HoldsGeoDat || job.req.Bundle != domain.BundleGeoSite {
		t.Fatalf("job %+v, due %t", job.req, due)
	}
	frozen, _ := r.slice("geo", "steam")
	r.answer(job, r.bundleRead([]string{"netflix", "youtube"}, map[string]rulelist.ListRead{"netflix": r.took("netflix.example\nnetflix.net"), "steam": lacked("steam")}))
	check := func(r *rig) {
		t.Helper()
		geo := r.c.state.lists["geo"]
		if geo.Fetch.Outcome != domain.OutcomeOK || geo.Fetch.ETag != `"bundle"` || geo.Fetch.Failure != "" || !geo.Fetch.WorkedAt.Equal(r.clock) || !geo.Fetch.UpdatedAt.Equal(r.clock) {
			t.Errorf("the bundle after a read missing one tag: %+v", geo.Fetch)
		}
		if _, catalog, _ := geo.feedHolds().GeoDat(); len(catalog) != 2 {
			t.Errorf("the catalog is %v", catalog)
		}
		if s, _ := r.slice("geo", "netflix"); len(s.Entries.Domains) != 2 || s.Failure != "" || !s.UpdatedAt.Equal(r.clock) {
			t.Errorf("the tag that took: %+v", s)
		}
		if s, _ := r.slice("geo", "steam"); s.Entries.Digest != frozen.Entries.Digest || s.Failure != string(rulelist.FailMissingTag) || !s.UpdatedAt.Equal(frozen.UpdatedAt) {
			t.Errorf("the tag the bundle lacked: %+v", s)
		}
	}
	check(r)
	r = r.reopened()
	check(r)
	if err := r.saveRoute("home", "Home", domain.DirectExit(), nil, onRefs("video", domain.BlockExit(), tagRefs("netflix")...)); err != nil {
		t.Fatal(err)
	}
	if _, kept := r.slice("geo", "steam"); kept {
		t.Error("a tag no rule refers to was kept")
	}
	refused := wantRefusal(t, "a tag the bundle lacks", r.saveRoute("home", "Home", domain.DirectExit(),
		map[domain.MatchSourceID]rulelist.SourceRead{"geo": withBasis(r.bundleRead(nil, map[string]rulelist.ListRead{"gone": lacked("gone")}), "geo", r.c.state.lists["geo"].Revision)},
		onRefs("video", domain.BlockExit(), tagRefs("netflix", "gone")...)), KindValidation, RefusedMissingTag)
	if refused.Rule == nil || refused.Rule.Index != 0 || refused.Ref == nil || refused.Ref.Slice != "gone" {
		t.Errorf("the refusal names %+v %+v", refused.Rule, refused.Ref)
	}
	if _, kept := r.slice("geo", "gone"); kept || r.c.world.routes["home"].Revision != 2 {
		t.Error("a refused save stored something")
	}
	stale := r.tagRead("youtube")
	r.putList("geo", PutList{Name: "Renamed", Feed: &ListFeedInput{RefreshEvery: time.Hour}})
	if err := r.saveRoute("home", "Home", domain.DirectExit(), stale, onRefs("video", domain.BlockExit(), tagRefs("netflix", "youtube")...)); !errors.Is(err, errReadOutrun) {
		t.Errorf("a read a write of its list outran: %v", err)
	}
}

// A profile is one list of cells, and a rule refers to each cell on its own. A cell the profile drops
// stays, frozen, while a rule refers to it, and goes with the save of its last rule's change. No rule
// newly refers to a frozen cell.
func TestAProfilesCellsFollowItsBuckets(t *testing.T) {
	r := newRig(t, t.TempDir())
	if err := r.makeFeed("roscom", "Roscom", "https://profiles.example/roscom.json",
		r.profileRead(map[domain.ProfileBucket]string{domain.BlockSites: "blocked.example", domain.ProxySites: "proxied.example", domain.DirectIP: "5.5.5.0/24"})); err != nil {
		t.Fatal(err)
	}
	cells := func() []string {
		var out []string
		for _, ref := range slicesOf(r.c.state.slices, "roscom") {
			out = append(out, ref.Slice)
		}
		return out
	}
	if got := cells(); !slices.Equal(got, []string{"block:domains", "direct:ips", "proxy:domains"}) {
		t.Fatalf("cells %v", got)
	}
	proxy, block := domain.SliceRef{Source: "roscom", Slice: "proxy:domains"}, domain.SliceRef{Source: "roscom", Slice: "block:domains"}
	r.putSplit("tv", domain.DirectExit(), onRefs("r-proxy", domain.BlockExit(), proxy), onRefs("r-block", domain.BlockExit(), block))
	if got := r.ruleTarget("tv", "r-proxy"); !slices.Equal(got.Domains, []string{"domain:proxied.example"}) || len(got.IPs) != 0 {
		t.Errorf("the cell matches %+v", got)
	}
	r.clock = r.clock.Add(time.Hour)
	r.applyRead("roscom", r.profileRead(map[domain.ProfileBucket]string{domain.ProxySites: "proxied.example", domain.ProxyIP: "198.51.100.0/24"}))
	if got := cells(); !slices.Equal(got, []string{"block:domains", "proxy:domains", "proxy:ips"}) {
		t.Errorf("after the profile moved, cells %v", got)
	}
	if got := r.ruleTarget("tv", "r-proxy"); !slices.Equal(got.Domains, []string{"domain:proxied.example"}) || len(got.IPs) != 0 {
		t.Errorf("a cell took in its sibling: %+v", got)
	}
	if s, _ := r.slice("roscom", "block:domains"); s.Failure != string(rulelist.FailMissingUpstream) || len(s.Entries.Domains) != 1 {
		t.Errorf("the dropped cell a rule refers to is %+v", s)
	}
	wantRefusal(t, "a new ref to a frozen cell", r.saveRoute("other", "Other", domain.DirectExit(), nil, onRefs("r-block", domain.BlockExit(), block)), KindValidation, RefusedBucketRemoved)
	wantRefusal(t, "a profile's action", r.saveRoute("other", "Other", domain.DirectExit(), nil,
		onRefs("r-proxy", domain.BlockExit(), domain.SliceRef{Source: "roscom", Slice: "proxy"})), KindValidation, RefusedBadSelection)
	r.putSplit("tv", domain.DirectExit(), onRefs("r-proxy", domain.BlockExit(), proxy))
	if got := cells(); !slices.Equal(got, []string{"proxy:domains", "proxy:ips"}) {
		t.Errorf("the frozen cell outlived its last rule: %v", got)
	}
	r.applyRead("roscom", r.failedRead("roscom", rulelist.FailMissingTag, "geosite:gone"))
	if got := cells(); !slices.Equal(got, []string{"proxy:domains", "proxy:ips"}) || r.c.state.lists["roscom"].Fetch.Outcome != domain.OutcomeFailed {
		t.Errorf("a failed read left %v, %+v", got, r.c.state.lists["roscom"].Fetch)
	}
}

// A read the controller handed out while a feed was paused is dropped, unless the owner pressed for
// it.
func TestAPausedFeedTakesAPressedReadAlone(t *testing.T) {
	r := newRig(t, t.TempDir())
	ctx := context.Background()
	r.single("ads", "Ads", "https://lists.example/ads.txt", "ads.example")
	r.clock = r.clock.Add(2 * time.Hour)
	job, due := r.listJob()
	if !due {
		t.Fatal("nothing due")
	}
	r.putList("ads", PutList{Name: "Ads", Feed: &ListFeedInput{RefreshEvery: time.Hour, Paused: true}})
	r.answer(job, r.singleRead("ads.example\nmore.example"))
	if s, _ := r.slice("ads", ""); len(s.Entries.Domains) != 1 {
		t.Error("a read of a feed paused since landed")
	}
	r.clock = r.clock.Add(24 * time.Hour)
	if _, due := r.listJob(); due {
		t.Error("a paused feed was read")
	}
	if _, err := r.c.accept(ctx, r.c.now(), RefreshList{ID: "ads"}); err != nil {
		t.Fatal(err)
	}
	pressed, due := r.listJob()
	if !due || !pressed.pressed {
		t.Fatalf("a press handed out %+v, %t", pressed, due)
	}
	r.answer(pressed, r.singleRead("ads.example\nmore.example"))
	if s, _ := r.slice("ads", ""); len(s.Entries.Domains) != 2 {
		t.Error("a pressed read of a paused feed didn't land")
	}
	wantRefusal(t, "a refresh of pasted text", func() error {
		r.paste("pasted", "a.example")
		_, err := r.c.accept(ctx, r.c.now(), RefreshList{ID: "pasted"})
		return err
	}(), KindNotFound, RefusedListGone)
}

// What the saved routes match shares the room the routing has, each union once: a route's save and a
// read alike are refused past it, and a list no route refers to takes none of it.
func TestTheRoutesShareTheRoom(t *testing.T) {
	t.Parallel()
	r := newRig(t, t.TempDir())
	big := manyEntries(MaxTotalRuleEntries * 2 / 5)
	r.single("one", "One", "https://lists.example/one.txt", big)
	r.single("two", "Two", "https://lists.example/two.txt", strings.ReplaceAll(big, "h", "x"))
	r.single("more", "More", "https://lists.example/more.txt", strings.ReplaceAll(big, "h", "y"))
	r.single("small", "Small", "https://lists.example/small.txt", "small.example")
	if err := r.saveRoute("home", "Home", domain.DirectExit(), nil, on("one", domain.BlockExit()), on("two", domain.BlockExit()), on("small", domain.BlockExit())); err != nil {
		t.Fatal(err)
	}
	if err := r.saveRoute("away", "Away", domain.DirectExit(), nil, on("one", domain.BlockExit()), on("two", domain.BlockExit())); err != nil {
		t.Errorf("a route of the same unions takes no more room: %v", err)
	}
	wantRefusal(t, "a route past the room", r.saveRoute("third", "Third", domain.DirectExit(), nil, on("more", domain.BlockExit())), KindValidation, RefusedBudgetExceeded)
	r.applyRead("small", r.singleRead(strings.ReplaceAll(big, "h", "z")))
	if l, s := r.c.state.lists["small"], r.c.state.slices[domain.SliceRef{Source: "small"}]; l.Fetch.Failure != string(rulelist.FailBudgetExceeded) || l.Fetch.ETag != "" || len(s.Entries.Domains) != 1 {
		t.Errorf("a read past the room: %+v", l.Fetch)
	}
	r.applyRead("more", r.singleRead("more.example"))
	if l := r.c.state.lists["more"]; l.Fetch.Failure != "" {
		t.Errorf("a list no route refers to took room: %+v", l.Fetch)
	}
}

// A URL one feed reads is no other's, however it is written.
func TestAURLIsOneFeeds(t *testing.T) {
	r := newRig(t, t.TempDir())
	r.single("ads", "Ads", "https://lists.example/ads.txt?a=1", "ads.example")
	refusal := wantRefusal(t, "a URL another feed reads", r.makeFeed("again", "Again", "HTTPS://Lists.Example:443/ads.txt?a=1#top", r.singleRead("ads.example")), KindConflict, RefusedDuplicateURL)
	if refusal.ExistingSource == nil || refusal.ExistingSource.ID != "ads" || refusal.answer().Status != 409 || !strings.Contains(string(refusal.answer().Body), `"existingSourceId":"ads"`) {
		t.Errorf("the refusal names %+v: %s", refusal.ExistingSource, refusal.answer().Body)
	}
	if err := r.makeFeed("other", "Other", "https://lists.example/ads.txt?a=2", r.singleRead("ads.example")); err != nil {
		t.Errorf("another query: %v", err)
	}
	wantRefusal(t, "a name another list has", r.makeFeed("third", " ADS ", "https://lists.example/third.txt", r.singleRead("ads.example")), KindValidation, RefusedNameTaken)
}

// A refresh read before a route's save loaded a tag is dropped, the tag's fresh entries stay, across a
// restart too, and the bundle is read again at once.
func TestARefreshNeverOutlivesATagsLoad(t *testing.T) {
	r := newRig(t, t.TempDir())
	r.geo()
	r.loadTV()
	r.clock = r.clock.Add(2 * time.Hour)
	job, due := r.listJob()
	if !due {
		t.Fatal("no refresh is due")
	}
	if err := r.saveRoute("sr-tv", "tv", domain.DirectExit(), r.tagRead("steam"), onRefs("video", domain.BlockExit(), tagRefs("netflix", "steam")...)); err != nil {
		t.Fatal(err)
	}
	r.answer(job, r.bundleRead([]string{"netflix", "steam"}, map[string]rulelist.ListRead{"netflix": r.took("stale.example")}))
	check := func(r *rig) {
		t.Helper()
		if s, _ := r.slice("geo", "netflix"); !slices.Equal(s.Entries.Domains, []string{"domain:netflix.example"}) {
			t.Errorf("the refresh left %v", s.Entries.Domains)
		}
	}
	check(r)
	if again, due := r.listJob(); !due || !slices.Equal(again.req.Tags, []string{"netflix", "steam"}) {
		t.Errorf("the dropped read is not read again: %+v %t", again.req, due)
	}
	check(r.reopened())
}

// A feed's new URL is read for every slice it holds, and refused when it gives one a rule stands for
// nothing: a tag the bundle there lacks, or a cell its profile dropped. A slice no rule stands for goes.
func TestAFeedsNewURLKeepsWhatRulesStandFor(t *testing.T) {
	r := newRig(t, t.TempDir())
	r.geo()
	r.loadTV()
	rotate := func(id domain.MatchSourceID, url string, read rulelist.SourceRead) error {
		u := mustURL(t, url)
		read = withBasis(read, id, r.c.state.lists[id].Revision)
		return r.tryList(id, PutList{Name: r.c.state.lists[id].Name, Feed: &ListFeedInput{URL: &u, RefreshEvery: time.Hour, Read: &read}})
	}
	wantRefusal(t, "a bundle without the tag", rotate("geo", "https://mirror.example/geosite.dat", r.bundleRead(nil, map[string]rulelist.ListRead{"netflix": lacked("netflix")})), KindValidation, RefusedMissingTag)
	wantRefusal(t, "a single list where a bundle was", rotate("geo", "https://mirror.example/list.txt", r.singleRead("a.example")), KindValidation, RefusedFormatChanged)
	if err := rotate("geo", "https://mirror.example/geosite.dat", r.bundleRead([]string{"netflix"}, map[string]rulelist.ListRead{"netflix": r.took("mirror.example")})); err != nil {
		t.Fatal(err)
	}
	if got := r.ruleTarget("tv", "video").Domains; !slices.Equal(got, []string{"domain:mirror.example"}) {
		t.Errorf("the rule after a new URL matches %v", got)
	}
	if err := r.makeFeed("roscom", "Roscom", "https://profiles.example/a.json", r.profileRead(map[domain.ProfileBucket]string{domain.BlockSites: "b.example", domain.ProxySites: "p.example"})); err != nil {
		t.Fatal(err)
	}
	r.putSplit("tv", domain.DirectExit(), onRefs("video", domain.BlockExit(), tagRefs("netflix")...), onRefs("r-block", domain.BlockExit(), domain.SliceRef{Source: "roscom", Slice: "block:domains"}))
	wantRefusal(t, "a profile without the cell", rotate("roscom", "https://profiles.example/b.json", r.profileRead(map[domain.ProfileBucket]string{domain.ProxySites: "p.example"})), KindValidation, RefusedBucketRemoved)
	if err := rotate("roscom", "https://profiles.example/c.json", r.profileRead(map[domain.ProfileBucket]string{domain.BlockSites: "c.example"})); err != nil {
		t.Fatal(err)
	}
	if _, kept := r.slice("roscom", "proxy:domains"); kept {
		t.Error("a cell no rule stands for outlived a URL that dropped it")
	}
	if f := r.c.state.lists["roscom"].Fetch; f.ETag != "" {
		t.Errorf("a new URL kept validators %+v", f)
	}
	_ = fetch.Updated
}

// Even when every used tag of a bundle disappears upstream, the 200 read stays successful, preserves
// validators, and marks the slices frozen; a never-loaded slice carrying a failure still allows a
// conditional next read instead of re-downloading the whole bundle forever.
func TestAMissingSoleTagKeepsFetchHealthyAndValidators(t *testing.T) {
	r := newRig(t, t.TempDir())
	r.geo()
	r.loadTV()
	frozen, _ := r.slice("geo", "netflix")
	r.clock = r.clock.Add(2 * time.Hour)
	job, due := r.listJob()
	if !due {
		t.Fatal("geo not due")
	}
	r.answer(job, r.bundleRead([]string{"youtube"}, map[string]rulelist.ListRead{"netflix": lacked("netflix")}))
	geo := r.c.state.lists["geo"]
	if geo.Fetch.Outcome != domain.OutcomeOK || geo.Fetch.Failures != 0 || geo.Fetch.Failure != "" || geo.Fetch.ETag != `"bundle"` || !geo.Fetch.WorkedAt.Equal(r.clock) {
		t.Fatalf("fetch after sole used tag went missing: %+v", geo.Fetch)
	}
	if s, _ := r.slice("geo", "netflix"); s.Failure != string(rulelist.FailMissingTag) || s.Entries.Digest != frozen.Entries.Digest {
		t.Fatalf("sole tag slice: %+v", s)
	}
	req := feedRequest(geo, 1, domain.NewSecret("https://lists.example/geosite.dat"), map[domain.SliceRef]domain.Slice{
		{Source: "geo", Slice: "never"}: {Failure: string(rulelist.FailMissingTag)},
	}, false)
	if !req.Conditional {
		t.Error("never-loaded slice with a body-decided failure disabled conditional requests")
	}
}

// throttled lands a read of id that the host refused with a week's Retry-After, its third failure. As
// rulelist's failed does, it keeps what the last body left: its validators, WorkedAt and UpdatedAt.
func (r *rig) throttled(id domain.MatchSourceID) domain.FeedFetch {
	r.t.Helper()
	next := r.c.state.lists[id].Fetch
	next.ETag, next.LastModified = `"old-host"`, "Mon, 07 Dec 2026 00:00:00 GMT"
	next.CheckedAt, next.Failures, next.Failure, next.Outcome = r.clock, 3, string(fetch.HTTPFailure(http.StatusServiceUnavailable)), domain.OutcomeFailed
	next.RetryAfter = r.clock.Add(7 * 24 * time.Hour)
	r.applyRead(id, rulelist.SourceRead{Outcome: fetch.FetchFailed, Next: next})
	f := r.c.state.lists[id].Fetch
	if f.Failures != 3 || !f.RetryAfter.Equal(next.RetryAfter) || f.ETag == "" || f.LastModified == "" || f.UpdatedAt.IsZero() || f.WorkedAt.IsZero() {
		r.t.Fatalf("the refusal left %+v", f)
	}
	return f
}

// What a host said holds for that host alone: a feed's new URL, written through the page or handed to
// the controller, is read and kept without the old host's Retry-After, failures or validators, while
// its entries keep when they last changed. An edit that keeps the URL, a name's or a schedule's, keeps
// all of it.
func TestAFeedsNewURLForgetsTheOldHostsWord(t *testing.T) {
	keeps := func(t *testing.T, r *rig, what string, was domain.FeedFetch) {
		t.Helper()
		if f := r.c.state.lists["ads"].Fetch; f.Failures != was.Failures || !f.RetryAfter.Equal(was.RetryAfter) || f.ETag != was.ETag ||
			f.LastModified != was.LastModified || !f.UpdatedAt.Equal(was.UpdatedAt) {
			t.Errorf("%s dropped the host's word: %+v", what, f)
		}
	}
	forgets := func(t *testing.T, r *rig, what string, updated time.Time, outcome domain.FetchOutcome) {
		t.Helper()
		f := r.c.state.lists["ads"].Fetch
		if f.Failures != 0 || !f.RetryAfter.IsZero() || f.ETag != "" || f.LastModified != "" {
			t.Errorf("%s kept the old host's word: %+v", what, f)
		}
		if f.UpdatedAt.IsZero() || !f.UpdatedAt.Equal(updated) || f.Outcome != outcome {
			t.Errorf("%s says its entries changed at %v (%s), not %v (%s)", what, f.UpdatedAt, f.Outcome, updated, outcome)
		}
	}
	t.Run("page", func(t *testing.T) {
		r := newRig(t, t.TempDir())
		r.single("ads", "Ads", "https://lists.example/ads.txt", "ads.example")
		was := r.throttled("ads")
		r.clock = r.clock.Add(time.Hour)
		var asked []rulelist.SourceRequest
		r.app.sourceRead = func(_ context.Context, req rulelist.SourceRequest) rulelist.SourceRead {
			asked = append(asked, req)
			read := r.singleRead("ads.example")
			read.Basis, read.Next.RetryAfter = req.Basis, fetch.Floor(req.State.RetryAfter, r.clock) // As rulelist's Fetcher keeps it.
			return read
		}
		put := func(key, body string) {
			t.Helper()
			if a := r.write(http.MethodPut, "api/lists/ads", key, at(r.c.state.lists["ads"].Revision), body); a.status != http.StatusOK {
				t.Fatalf("%s answered %d %s", key, a.status, a.body)
			}
		}
		put("rename", feedBody("Ad servers", "https://lists.example/ads.txt"))
		keeps(t, r, "a rename", was)
		put("schedule", `{"kind":"feed","name":"Ad servers","url":"https://lists.example/ads.txt","refreshEverySeconds":7200}`)
		keeps(t, r, "a new schedule", was)
		if len(asked) != 0 {
			t.Errorf("an edit that keeps the URL read it: %+v", asked)
		}
		put("rotate", feedBody("Ad servers", "https://mirror.example/ads.txt"))
		if len(asked) != 1 {
			t.Fatalf("the new URL was read %d times", len(asked))
		}
		if s := asked[0].State; s.Failures != 0 || !s.RetryAfter.IsZero() || s.ETag != "" || s.LastModified != "" || asked[0].Conditional {
			t.Errorf("the new URL was read on the old host's word: %+v", asked[0])
		}
		forgets(t, r, "a new URL with the same entries", was.UpdatedAt, domain.OutcomeUnchanged)
	})
	t.Run("controller", func(t *testing.T) {
		r := newRig(t, t.TempDir())
		r.single("ads", "Ads", "https://lists.example/ads.txt", "ads.example")
		was := r.throttled("ads")
		r.clock = r.clock.Add(time.Hour)
		same := mustURL(t, "https://lists.example/ads.txt")
		r.putList("ads", PutList{Name: "Ad servers", Feed: &ListFeedInput{URL: &same, RefreshEvery: time.Hour}})
		keeps(t, r, "a rename", was)
		r.putList("ads", PutList{Name: "Ad servers", Feed: &ListFeedInput{URL: &same, RefreshEvery: 2 * time.Hour}})
		keeps(t, r, "a new schedule", was)
		// A read handed in still on the old host's word.
		rotate := func(url, text string) {
			t.Helper()
			moved := mustURL(t, url)
			read := withBasis(r.singleRead(text), "ads", r.c.state.lists["ads"].Revision)
			read.Next.RetryAfter, read.Next.Failures = was.RetryAfter, was.Failures
			r.putList("ads", PutList{Name: "Ad servers", Feed: &ListFeedInput{URL: &moved, RefreshEvery: 2 * time.Hour, Read: &read}})
		}
		rotate("https://mirror.example/ads.txt", "ads.example")
		forgets(t, r, "a new URL with the same entries", was.UpdatedAt, domain.OutcomeUnchanged)
		if due := r.c.state.lists["ads"].due(); !due.Before(was.RetryAfter) {
			t.Errorf("a new URL is next read at %v, after the old host's Retry-After", due)
		}
		r.clock = r.clock.Add(time.Hour)
		rotate("https://other.example/ads.txt", "ads.example\ntracker.example")
		forgets(t, r, "a new URL with new entries", r.clock, domain.OutcomeOK)
	})
}
