package daemon

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"sidegate/internal/catalogue"
	"sidegate/internal/domain"
	"sidegate/internal/rulelist"
)

// sourceJob is the read the controller hands out next, if one is due.
func (r *rig) sourceJob() (sourceJob, bool) {
	r.t.Helper()
	if r.c.sourceJobs == nil {
		r.c.sourceJobs = make(chan sourceJob, 8)
	}
	r.c.startSourceFetches(r.clock)
	select {
	case job := <-r.c.sourceJobs:
		return job, true
	default:
		return sourceJob{}, false
	}
}

// answer lands read as the answer to job.
func (r *rig) answer(job sourceJob, read rulelist.SourceRead) {
	r.t.Helper()
	read.Basis = job.req.Basis
	if err := r.c.applySourceRead(context.Background(), sourceResult{read: read, pressed: job.pressed}); err != nil {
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

// tagsOfList is a bundle list's write with tags, as its handler makes it once it has read the bundle.
func (r *rig) tagsWrite(id domain.RuleListID, name string, source domain.RuleSourceID, read func(edited []ruleListState) rulelist.SourceRead, tags ...string) PutRuleList {
	r.t.Helper()
	pick, err := domain.TagsPick(tags)
	if err != nil {
		r.t.Fatal(err)
	}
	src := r.c.state.ruleSources[source]
	edited := slices.DeleteFunc(childrenOf(r.c.state.lists, source), func(l ruleListState) bool { return l.ID == id })
	next := r.c.state.lists[id]
	next.ID, next.Origin = id, domain.FromSource(domain.FromRuleSource{SourceID: source, Pick: pick})
	edited = append(edited, next)
	got := read(edited)
	got.Basis = rulelist.SourceBasis{Source: source, Revision: src.Revision, Members: membersOf(edited), FetchGen: r.c.fetchGens[source]}
	cmd := PutRuleList{ID: id, Name: name, From: &RuleListFromInput{SourceID: source, Pick: pick, Read: &got}}
	if l, ok := r.c.state.lists[id]; ok {
		cmd.Expected = domain.IntentRevision(l.Revision)
	}
	return cmd
}

// A bundle is read once for all its lists. A list that lacks a tag keeps all it held and says why,
// while the rest move on; the source reads partial and keeps no validator, so the next read is of the
// body, and what it says outlives a restart. New tags read the bundle for the body and clear it.
func TestABundlesListsTakeAReadEachAlone(t *testing.T) {
	r := newRig(t, t.TempDir())
	ctx := context.Background()
	if err := r.makeSource("geo", "geosite.dat", "https://lists.example/geosite.dat", SourceInitial{Shape: domain.ShapeBundle, ListID: "video", ListName: "Video", Tags: []string{"netflix"}},
		r.bundleRead(map[domain.RuleListID]rulelist.ListRead{"video": r.took("netflix.example")})); err != nil {
		t.Fatal(err)
	}
	add := r.tagsWrite("games", "Games", "geo", func([]ruleListState) rulelist.SourceRead {
		return r.bundleRead(map[domain.RuleListID]rulelist.ListRead{"video": r.took("netflix.example"), "games": r.took("steam.example")})
	}, "steam")
	if _, err := r.c.accept(ctx, r.c.now(), add); err != nil {
		t.Fatal(err)
	}
	if src := r.c.state.ruleSources["geo"]; src.Fetch.ETag != "" || src.Fetch.Outcome != domain.OutcomeOK {
		t.Errorf("a new list's read left the source %+v", src.Fetch)
	}
	r.clock = r.clock.Add(2 * time.Hour)
	job, due := r.sourceJob()
	if !due || job.req.Conditional || !slices.Equal(job.req.Picks["games"], []string{"steam"}) || !slices.Equal(job.req.Picks["video"], []string{"netflix"}) {
		t.Fatalf("job %+v, due %t", job.req, due)
	}
	r.answer(job, r.bundleRead(map[domain.RuleListID]rulelist.ListRead{"video": r.took("netflix.example"), "games": r.took("steam.example")}))
	if src := r.c.state.ruleSources["geo"]; src.Fetch.ETag == "" || src.Fetch.Outcome != domain.OutcomeUnchanged {
		t.Errorf("a whole read that changed nothing left %+v", src.Fetch)
	}
	r.clock = r.clock.Add(2 * time.Hour)
	if job, _ = r.sourceJob(); !job.req.Conditional {
		t.Error("a read after a whole one sent no validator")
	}
	frozen := r.c.state.lists["games"].Snapshot
	r.answer(job, r.bundleRead(map[domain.RuleListID]rulelist.ListRead{"video": r.took("netflix.example\nnetflix.net"), "games": lacked("deadtag", "steam")}))
	check := func(r *rig) {
		t.Helper()
		src, video, games := r.c.state.ruleSources["geo"], r.c.state.lists["video"], r.c.state.lists["games"]
		if src.Fetch.Outcome != domain.OutcomePartial || src.Fetch.ETag != "" || src.Fetch.Failure != "" || !src.Fetch.UpdatedAt.Equal(r.clock) {
			t.Errorf("the source after a partial read: %+v", src.Fetch)
		}
		if len(video.Snapshot.Domains) != 2 || video.State.Failure != "" || !video.State.UpdatedAt.Equal(r.clock) {
			t.Errorf("the list that took: %+v %+v", video.Snapshot, video.State)
		}
		if games.Snapshot.Digest != frozen.Digest || games.State.Failure != string(catalogue.FailMissingTag) || !slices.Equal(games.State.MissingTags, []string{"deadtag", "steam"}) {
			t.Errorf("the list that lacked: %+v %+v", games.Snapshot, games.State)
		}
	}
	check(r)
	r = r.reopened()
	check(r)
	view := ruleListView(r.c.state.lists["games"], r.c.world)
	if view.State == nil || view.State.FailureCode == nil || *view.State.FailureCode != catalogue.FailMissingTag || !slices.Equal(view.State.MissingTags, []string{"deadtag", "steam"}) {
		t.Errorf("the view says %+v", view.State)
	}
	r.clock = r.clock.Add(2 * time.Hour)
	if job, _ = r.sourceJob(); job.req.Conditional {
		t.Error("a read after a partial one sent a validator")
	}
	var asked []ruleListState
	edit := r.tagsWrite("games", "Games", "geo", func(edited []ruleListState) rulelist.SourceRead {
		asked = edited
		return r.bundleRead(map[domain.RuleListID]rulelist.ListRead{"video": r.took("netflix.example\nnetflix.net"), "games": r.took("epic.example")})
	}, "epic")
	if _, err := r.c.accept(ctx, r.c.now(), edit); err != nil {
		t.Fatal(err)
	}
	if req := sourceRequest(r.c.state.ruleSources["geo"], 0, domain.Secret{}, asked, true); req.Conditional || !slices.Equal(req.Picks["games"], []string{"epic"}) {
		t.Errorf("an edit of tags reads %+v", req)
	}
	if games := r.c.state.lists["games"]; games.State.Failure != "" || games.State.MissingTags != nil || games.Revision != 2 || !slices.Equal(games.Snapshot.Domains, []string{"domain:epic.example"}) {
		t.Errorf("an edit of tags left %+v %+v", games.Snapshot, games.State)
	}
	// The job read before the edit asked of other tags: it is dropped, and the source read again.
	r.answer(job, r.bundleRead(map[domain.RuleListID]rulelist.ListRead{"video": lacked("netflix"), "games": lacked("steam")}))
	if games := r.c.state.lists["games"]; games.State.Failure != "" {
		t.Error("a read of the old tags landed")
	}
	if again, due := r.sourceJob(); !due || again.req.Basis.Members != membersOf(childrenOf(r.c.state.lists, "geo")) {
		t.Errorf("the dropped read is not read again: %+v %t", again.req, due)
	}
	refused := r.tagsWrite("games", "Games", "geo", func([]ruleListState) rulelist.SourceRead {
		return r.bundleRead(map[domain.RuleListID]rulelist.ListRead{"video": r.took("netflix.example"), "games": lacked("nope")})
	}, "nope")
	_, err := r.c.accept(ctx, r.c.now(), refused)
	if body := wantRefusal(t, "tags a bundle lacks", err, KindValidation, RefusedMissingTag); body.Detail != "nope" {
		t.Errorf("the refusal names %q", body.Detail)
	}
}

// A bundle none of whose lists took a read, a bundle that holds none of their tags among them, fails it
// whole: each list keeps what it held and names the tags it lacked, and the source keeps no validator.
func TestABundleNoListTookFails(t *testing.T) {
	r := newRig(t, t.TempDir())
	if err := r.makeSource("geo", "geosite.dat", "https://lists.example/geosite.dat", SourceInitial{Shape: domain.ShapeBundle, ListID: "video", ListName: "Video", Tags: []string{"netflix"}},
		r.bundleRead(map[domain.RuleListID]rulelist.ListRead{"video": r.took("netflix.example")})); err != nil {
		t.Fatal(err)
	}
	add := r.tagsWrite("games", "Games", "geo", func([]ruleListState) rulelist.SourceRead {
		return r.bundleRead(map[domain.RuleListID]rulelist.ListRead{"video": r.took("netflix.example"), "games": r.took("steam.example")})
	}, "epic", "steam")
	if _, err := r.c.accept(context.Background(), r.c.now(), add); err != nil {
		t.Fatal(err)
	}
	r.clock = r.clock.Add(time.Hour)
	r.applyRead("geo", r.bundleRead(map[domain.RuleListID]rulelist.ListRead{"video": r.took("netflix.example"), "games": r.took("steam.example")}))
	if src := r.c.state.ruleSources["geo"]; src.Fetch.ETag == "" {
		t.Fatalf("a read of the body kept no validator: %+v", src.Fetch)
	}
	r.applyRead("geo", r.bundleRead(map[domain.RuleListID]rulelist.ListRead{"video": lacked("netflix"), "games": lacked("epic", "steam")}))
	check := func(r *rig) {
		t.Helper()
		if src := r.c.state.ruleSources["geo"]; src.Fetch.Outcome != domain.OutcomeFailed || src.Fetch.Failure != string(catalogue.FailMissingTag) || src.Fetch.Failures != 1 ||
			src.Fetch.ETag != "" || src.Fetch.LastModified != "" {
			t.Errorf("%+v", src.Fetch)
		}
		for id, want := range map[domain.RuleListID][]string{"video": {"netflix"}, "games": {"epic", "steam"}} {
			if l := r.c.state.lists[id]; l.Snapshot.Empty() || l.State.Failure != string(catalogue.FailMissingTag) || !slices.Equal(l.State.MissingTags, want) {
				t.Errorf("%s: %+v %+v", id, l.Snapshot, l.State)
			}
		}
	}
	check(r)
	check(r.reopened())
}

// A profile's lists follow its buckets: a new one adds a list named after the source and the bucket,
// with the first free name, which is new until a rule matches it. A bucket gone takes its list away
// unless a rule matches it; then the list keeps what it held, removed upstream, so no new rule may
// match it, though one that did still may, and it goes once no rule does. A bucket back moves the same
// list on.
func TestAProfilesListsFollowItsBuckets(t *testing.T) {
	r := newTV(t)
	ctx := context.Background()
	made := r.clock
	if err := r.makeSource("roscom", "Roscom", "https://profiles.example/roscom.json", SourceInitial{Shape: domain.ShapeProfile},
		r.profileRead(map[domain.ProfileBucket]string{domain.BlockSites: "ads.example", domain.ProxySites: "video.example"})); err != nil {
		t.Fatal(err)
	}
	block, _ := r.listOf("roscom", domain.BlockSites)
	proxy, _ := r.listOf("roscom", domain.ProxySites)
	if block.Name != "Roscom · Block sites" || proxy.Name != "Roscom · Proxy sites" || !block.State.AddedAt.IsZero() || !block.State.UpdatedAt.Equal(made) {
		t.Fatalf("made %+v and %+v", block, proxy)
	}
	r.paste("taken", "taken.example")
	r.putList("taken", PutRuleList{Name: "Roscom · Direct IPs", Manual: &RuleListManualInput{}})
	r.clock = r.clock.Add(time.Hour)
	r.applyRead("roscom", r.profileRead(map[domain.ProfileBucket]string{domain.BlockSites: "ads.example", domain.ProxySites: "video.example", domain.DirectIP: "5.5.5.0/24"}))
	direct, ok := r.listOf("roscom", domain.DirectIP)
	if !ok || direct.Name != "Roscom · Direct IPs (2)" || !direct.State.AddedAt.Equal(r.clock) || direct.Revision != 1 {
		t.Fatalf("a new bucket made %+v", direct)
	}
	if view := ruleListView(direct, r.c.world); view.State.AddedAt == nil {
		t.Error("the view doesn't say the list is new")
	}
	us := domain.GroupExit(sourceGroup("us"))
	r.putSplit("tv", domain.DirectExit(), on(direct.ID, us), on("streaming", us))
	if l := r.c.state.lists[direct.ID]; !l.State.AddedAt.IsZero() {
		t.Error("a list a rule matches is still new")
	}
	r.clock = r.clock.Add(time.Hour)
	r.applyRead("roscom", r.profileRead(map[domain.ProfileBucket]string{domain.ProxySites: "video.example"}))
	if _, kept := r.c.state.lists[block.ID]; kept || r.c.state.retired[retiredList(block.ID)] != 1 {
		t.Error("a bucket gone that no rule matches kept its list")
	}
	frozen := r.c.state.lists[direct.ID]
	if !frozen.State.RemovedUpstream || frozen.Snapshot.Digest != direct.Snapshot.Digest {
		t.Errorf("a bucket gone that a rule matches: %+v", frozen.State)
	}
	if src := r.c.state.ruleSources["roscom"]; src.Fetch.Outcome != domain.OutcomeOK {
		t.Errorf("the source after a bucket went: %+v", src.Fetch)
	}
	_, err := r.c.accept(ctx, r.c.now(), PutSplitRoute{ID: "sr-other", Name: "Other", Default: domain.DirectExit(), Rules: []domain.SlotRule{on(direct.ID, us)}})
	wantRefusal(t, "a new rule on a removed list", err, KindValidation, RefusedBucketRemoved)
	r.putSplit("tv", domain.BlockExit(), on(direct.ID, domain.DirectExit()), on("streaming", us))
	if _, kept := r.c.state.lists[direct.ID]; !kept {
		t.Fatal("a split route that kept its rule on a removed list lost the list")
	}
	// The same rule keeps its removed list, but a new rule in its place is new on the list.
	err = r.split("tv", domain.BlockExit(), domain.SlotRule{ID: "r-fresh", List: direct.ID, Exit: domain.DirectExit()}, on("streaming", us))
	wantRefusal(t, "a new rule in a split route on its removed list", err, KindValidation, RefusedBucketRemoved)
	if rules := r.c.world.splits["sr-tv"].Rules; len(rules) != 2 || rules[0].ID != on(direct.ID, us).ID {
		t.Errorf("the refused edit left %+v", rules)
	}
	r.clock = r.clock.Add(time.Hour)
	r.applyRead("roscom", r.profileRead(map[domain.ProfileBucket]string{domain.ProxySites: "video.example", domain.DirectIP: "5.5.5.0/24\n6.6.6.0/24"}))
	back := r.c.state.lists[direct.ID]
	if back.State.RemovedUpstream || len(back.Snapshot.IPs) != 2 {
		t.Errorf("a bucket back: %+v %+v", back.State, back.Snapshot)
	}
	r.clock = r.clock.Add(time.Hour)
	r.applyRead("roscom", r.profileRead(map[domain.ProfileBucket]string{domain.ProxySites: "video.example"}))
	r.putSplit("tv", domain.BlockExit(), on("streaming", us))
	if _, kept := r.c.state.lists[direct.ID]; kept || r.c.state.retired[retiredList(direct.ID)] != 1 {
		t.Error("a removed list no rule matches any more is still there")
	}
	r.putSplit("tv", domain.BlockExit(), on(proxy.ID, us), on("streaming", us))
	r.clock = r.clock.Add(time.Hour)
	r.applyRead("roscom", r.profileRead(map[domain.ProfileBucket]string{}))
	if l := r.c.state.lists[proxy.ID]; !l.State.RemovedUpstream {
		t.Error("a profile that holds nothing took a list a rule matches")
	}
	if _, kept := r.c.state.ruleSources["roscom"]; !kept {
		t.Error("a profile that holds nothing is gone")
	}
	r.putSplit("tv", domain.BlockExit(), on("streaming", us))
	if children := childrenOf(r.c.state.lists, "roscom"); len(children) != 0 {
		t.Errorf("lists left %v", children)
	}
	if due := r.c.state.ruleSources["roscom"].due(); due.Equal(catalogue.Never) {
		t.Error("a profile of no lists is read no more")
	}
}

// A profile that fails, for a tag its bundles lack, a bucket written wrong, or any other reason, keeps
// every list as it was and says why, across a restart.
func TestAFailedProfileKeepsEveryList(t *testing.T) {
	r := newRig(t, t.TempDir())
	if err := r.makeSource("roscom", "Roscom", "https://profiles.example/roscom.json", SourceInitial{Shape: domain.ShapeProfile},
		r.profileRead(map[domain.ProfileBucket]string{domain.BlockSites: "ads.example", domain.ProxySites: "video.example"})); err != nil {
		t.Fatal(err)
	}
	lists := r.c.state.lists
	r.clock = r.clock.Add(time.Hour)
	r.applyRead("roscom", r.failedRead("roscom", catalogue.FailMissingTag, "geoip:gone", "geosite:deadtag"))
	r = r.reopened()
	src := r.c.state.ruleSources["roscom"]
	if src.Fetch.Outcome != domain.OutcomeFailed || src.Fetch.Failure != string(catalogue.FailMissingTag) || !slices.Equal(src.Fetch.MissingTags, []string{"geoip:gone", "geosite:deadtag"}) {
		t.Errorf("%+v", src.Fetch)
	}
	view := ruleSourceView(src, r.c.state.secrets[src.Location], nil, childrenOf(r.c.state.lists, "roscom"), r.c.world)
	if !slices.Equal(view.Fetch.MissingTags, []string{"geoip:gone", "geosite:deadtag"}) || view.Fetch.FailureCode == nil {
		t.Errorf("the view says %+v", view.Fetch)
	}
	r.applyRead("roscom", r.failedRead("roscom", catalogue.FailMalformed))
	for id, l := range lists {
		if got := r.c.state.lists[id]; got.Snapshot.Digest != l.Snapshot.Digest || got.State.RemovedUpstream {
			t.Errorf("%s: %+v", id, got)
		}
	}
	r.applyRead("roscom", r.profileRead(map[domain.ProfileBucket]string{domain.BlockSites: "ads.example", domain.ProxySites: "video.example"}))
	if src := r.c.state.ruleSources["roscom"]; src.Fetch.Outcome != domain.OutcomeUnchanged || src.Fetch.MissingTags != nil || src.Fetch.Failures != 0 {
		t.Errorf("a read after the failure: %+v", src.Fetch)
	}
}

// A profile's list goes as its bucket does, so deleting it is refused. A source's rename renames the
// lists still named after it, and a single source's list is its name.
func TestASourcesListsAreNamedAfterIt(t *testing.T) {
	r := newRig(t, t.TempDir())
	ctx := context.Background()
	if err := r.makeSource("roscom", "Roscom", "https://profiles.example/roscom.json", SourceInitial{Shape: domain.ShapeProfile},
		r.profileRead(map[domain.ProfileBucket]string{domain.BlockSites: "ads.example", domain.ProxySites: "video.example"})); err != nil {
		t.Fatal(err)
	}
	block, _ := r.listOf("roscom", domain.BlockSites)
	proxy, _ := r.listOf("roscom", domain.ProxySites)
	_, err := r.c.accept(ctx, r.c.now(), DeleteRuleList{ID: block.ID})
	wantRefusal(t, "a profile's list deleted", err, KindValidation, RefusedProfileManaged)
	r.putList(proxy.ID, PutRuleList{Name: "Mine", From: &RuleListFromInput{SourceID: "roscom", Pick: domain.BucketPick(domain.ProxySites)}})
	if _, err := r.c.accept(ctx, r.c.now(), PutRuleSource{ID: "roscom", Expected: 1, Name: "Roscom VPN", RefreshEvery: time.Hour}); err != nil {
		t.Fatal(err)
	}
	if got := r.c.state.lists[block.ID]; got.Name != "Roscom VPN · Block sites" || got.Revision != 2 {
		t.Errorf("a list named after the source: %+v", got.RuleList)
	}
	if got := r.c.state.lists[proxy.ID]; got.Name != "Mine" {
		t.Errorf("a list the owner named: %+v", got.RuleList)
	}
	_, err = r.c.accept(ctx, r.c.now(), PutRuleList{ID: proxy.ID, Expected: 2, Name: "Mine", From: &RuleListFromInput{SourceID: "roscom", Pick: domain.BucketPick(domain.DirectIP)}})
	wantRefusal(t, "a list moved to another bucket", err, KindValidation, RefusedOriginFixed)

	r.single("ads", "ads-list", "Ads", "https://lists.example/ads.txt", "ads.example")
	if _, err := r.c.accept(ctx, r.c.now(), PutRuleSource{ID: "ads", Expected: 1, Name: "Adverts", RefreshEvery: time.Hour}); err != nil {
		t.Fatal(err)
	}
	if got := r.c.state.lists["ads-list"]; got.Name != "Adverts" || got.Revision != 2 {
		t.Errorf("a single source's list: %+v", got.RuleList)
	}
	r.putList("ads-list", PutRuleList{Name: "Banners", From: &RuleListFromInput{SourceID: "ads", Pick: domain.WholePick()}})
	if got := r.c.state.ruleSources["ads"]; got.Name != "Banners" || got.Revision != 3 {
		t.Errorf("a single list's source: %+v", got.RuleSource)
	}
	r.paste("pasted", "p.example")
	_, err = r.c.accept(ctx, r.c.now(), PutRuleSource{ID: "ads", Expected: 3, Name: "pasted", RefreshEvery: time.Hour})
	wantRefusal(t, "a single source named as another list", err, KindValidation, RefusedNameTaken)
}

// A source's last list takes the source with it, on the source's revision too, and its URL with it.
func TestALastListTakesItsSource(t *testing.T) {
	r := newTV(t)
	ctx := context.Background()
	if err := r.makeSource("geo", "geosite.dat", "https://lists.example/geosite.dat?key=bundle-token", SourceInitial{Shape: domain.ShapeBundle, ListID: "video", ListName: "Video", Tags: []string{"netflix"}},
		r.bundleRead(map[domain.RuleListID]rulelist.ListRead{"video": r.took("netflix.example")})); err != nil {
		t.Fatal(err)
	}
	add := r.tagsWrite("games", "Games", "geo", func([]ruleListState) rulelist.SourceRead {
		return r.bundleRead(map[domain.RuleListID]rulelist.ListRead{"video": r.took("netflix.example"), "games": r.took("steam.example")})
	}, "steam")
	if _, err := r.c.accept(ctx, r.c.now(), add); err != nil {
		t.Fatal(err)
	}
	us := domain.GroupExit(sourceGroup("us"))
	r.putSplit("tv", domain.DirectExit(), on("video", us))
	_, err := r.c.accept(ctx, r.c.now(), DeleteRuleSource{ID: "geo"})
	wantRefusal(t, "a source whose list a rule matches", err, KindReferenced, RefusedInUse)
	if _, err := r.c.accept(ctx, r.c.now(), DeleteRuleList{ID: "games"}); err != nil {
		t.Fatalf("a list of two: %v", err)
	}
	r.putSplit("tv", domain.DirectExit(), on("streaming", us))
	_, err = r.c.accept(ctx, r.c.now(), DeleteRuleList{ID: "video"})
	if refusal := wantRefusal(t, "the last list with no source revision", err, KindPrecondition, RefusedSourceRevision); refusal.answer().Status != 428 {
		t.Errorf("answered %d", refusal.answer().Status)
	}
	stale := domain.RuleSourceRevision(7)
	_, err = r.c.accept(ctx, r.c.now(), DeleteRuleList{ID: "video", SourceRevision: &stale})
	wantRefusal(t, "the last list on a stale source revision", err, KindStale, RefusedStale)
	revision := r.c.state.ruleSources["geo"].Revision
	if _, err := r.c.accept(ctx, r.c.now(), DeleteRuleList{ID: "video", SourceRevision: &revision}); err != nil {
		t.Fatal(err)
	}
	r.settle()
	if _, kept := r.c.state.ruleSources["geo"]; kept || countRows(t, r, `SELECT count(*) FROM rule_sources`) != 0 || countRows(t, r, `SELECT count(*) FROM secrets WHERE ref LIKE 'rule-source/%'`) != 0 {
		t.Error("the source or its URL outlived its last list")
	}
	if containsBytes(secretsOnDisk(t, r.dir), "bundle-token") {
		t.Error("the file holds the deleted source's URL")
	}
	r.single("one", "one-list", "One", "https://lists.example/one.txt", "one.example")
	_, err = r.c.accept(ctx, r.c.now(), DeleteRuleList{ID: "one-list"})
	wantRefusal(t, "a single source's list", err, KindPrecondition, RefusedSourceRevision)
	one := r.c.state.ruleSources["one"].Revision
	if _, err := r.c.accept(ctx, r.c.now(), DeleteRuleList{ID: "one-list", SourceRevision: &one}); err != nil {
		t.Fatal(err)
	}
	if _, kept := r.c.state.ruleSources["one"]; kept {
		t.Error("a single source outlived its list")
	}
}

// A read the controller handed out while a source was paused is dropped, unless the owner pressed for
// it.
func TestAPausedSourceTakesAPressedReadAlone(t *testing.T) {
	r := newRig(t, t.TempDir())
	ctx := context.Background()
	r.single("ads", "ads-list", "Ads", "https://lists.example/ads.txt", "ads.example")
	r.clock = r.clock.Add(2 * time.Hour)
	job, due := r.sourceJob()
	if !due {
		t.Fatal("nothing due")
	}
	if _, err := r.c.accept(ctx, r.c.now(), PutRuleSource{ID: "ads", Expected: 1, Name: "Ads", RefreshEvery: time.Hour, Paused: true}); err != nil {
		t.Fatal(err)
	}
	r.answer(job, r.singleRead("ads.example\nmore.example"))
	if l := r.c.state.lists["ads-list"]; len(l.Snapshot.Domains) != 1 {
		t.Error("a read of a source paused since landed")
	}
	r.clock = r.clock.Add(24 * time.Hour)
	if _, due := r.sourceJob(); due {
		t.Error("a paused source was read")
	}
	if _, err := r.c.accept(ctx, r.c.now(), RefreshRuleSource{ID: "ads"}); err != nil {
		t.Fatal(err)
	}
	pressed, due := r.sourceJob()
	if !due || !pressed.pressed {
		t.Fatalf("a press handed out %+v, %t", pressed, due)
	}
	r.answer(pressed, r.singleRead("ads.example\nmore.example"))
	if l := r.c.state.lists["ads-list"]; len(l.Snapshot.Domains) != 2 {
		t.Error("a pressed read of a paused source didn't land")
	}
}

// Every list's snapshot shares the room the routing has, a new source's and a read's alike.
func TestRuleSourcesShareTheRoom(t *testing.T) {
	r := newRig(t, t.TempDir())
	big := manyEntries(MaxTotalRuleEntries * 2 / 5)
	r.single("one", "one-list", "One", "https://lists.example/one.txt", big)
	err := r.makeSource("ads", "Ads", "https://lists.example/ads.txt", SourceInitial{Shape: domain.ShapeSingle, ListID: "ads-list"}, r.singleRead(strings.ReplaceAll(big, "h", "x")+"more.example"))
	if err != nil {
		t.Fatal(err)
	}
	err = r.makeSource("more", "More", "https://lists.example/more.txt", SourceInitial{Shape: domain.ShapeSingle, ListID: "more-list"}, r.singleRead(strings.ReplaceAll(big, "h", "y")))
	wantRefusal(t, "a source past the room", err, KindValidation, RefusedBudgetExceeded)
	r.single("more", "more-list", "More", "https://lists.example/more.txt", "more.example")
	r.applyRead("more", r.singleRead(strings.ReplaceAll(big, "h", "y")))
	if src := r.c.state.ruleSources["more"]; src.Fetch.Failure != string(catalogue.FailBudgetExceeded) || src.Fetch.ETag != "" || len(r.c.state.lists["more-list"].Snapshot.Domains) != 1 {
		t.Errorf("a read past the room: %+v", src.Fetch)
	}
}

// A URL one source reads is no other's, however it is written.
func TestAURLIsOneSources(t *testing.T) {
	r := newRig(t, t.TempDir())
	r.single("ads", "ads-list", "Ads", "https://lists.example/ads.txt?a=1", "ads.example")
	err := r.makeSource("again", "Again", "HTTPS://Lists.Example:443/ads.txt?a=1#top", SourceInitial{Shape: domain.ShapeSingle, ListID: "again-list"}, r.singleRead("ads.example"))
	refusal := wantRefusal(t, "a URL another source reads", err, KindConflict, RefusedDuplicateURL)
	if refusal.ExistingSource == nil || refusal.ExistingSource.ID != "ads" || refusal.answer().Status != 409 || !containsBytes(string(refusal.answer().Body), `"existingSourceId":"ads"`) {
		t.Errorf("the refusal names %+v: %s", refusal.ExistingSource, refusal.answer().Body)
	}
	if err := r.makeSource("other", "Other", "https://lists.example/ads.txt?a=2", SourceInitial{Shape: domain.ShapeSingle, ListID: "other-list"}, r.singleRead("ads.example")); err != nil {
		t.Errorf("another query: %v", err)
	}
}

func containsBytes(haystack, needle string) bool { return strings.Contains(haystack, needle) }

// A new list's read is of the bundle as it stood when the handler began. A refresh that lands while it
// reads outruns it: the write stores nothing, and the one made of a fresh read never puts a sibling back
// to what it held before.
func TestANewListNeverPutsItsSiblingsBack(t *testing.T) {
	r := newRig(t, t.TempDir())
	ctx := context.Background()
	if err := r.makeSource("geo", "geosite.dat", "https://lists.example/geosite.dat", SourceInitial{Shape: domain.ShapeBundle, ListID: "video", ListName: "Video", Tags: []string{"netflix"}},
		r.bundleRead(map[domain.RuleListID]rulelist.ListRead{"video": r.took("old.example")})); err != nil {
		t.Fatal(err)
	}
	add := r.tagsWrite("games", "Games", "geo", func([]ruleListState) rulelist.SourceRead {
		return r.bundleRead(map[domain.RuleListID]rulelist.ListRead{"video": r.took("old.example"), "games": r.took("steam.example")})
	}, "steam")
	r.clock = r.clock.Add(2 * time.Hour)
	job, due := r.sourceJob()
	if !due {
		t.Fatal("no refresh is due")
	}
	r.answer(job, r.bundleRead(map[domain.RuleListID]rulelist.ListRead{"video": r.took("new.example")}))
	if video := r.c.state.lists["video"]; !slices.Equal(video.Snapshot.Domains, []string{"domain:new.example"}) {
		t.Fatalf("the refresh left %v", video.Snapshot.Domains)
	}
	if _, err := r.c.accept(ctx, r.c.now(), add); !errors.Is(err, errReadOutrun) {
		t.Fatalf("a read the refresh outran: %v", err)
	}
	if _, made := r.c.state.lists["games"]; made {
		t.Fatal("an outrun read made a list")
	}
	add = r.tagsWrite("games", "Games", "geo", func([]ruleListState) rulelist.SourceRead {
		return r.bundleRead(map[domain.RuleListID]rulelist.ListRead{"video": r.took("new.example"), "games": r.took("steam.example")})
	}, "steam")
	if _, err := r.c.accept(ctx, r.c.now(), add); err != nil {
		t.Fatal(err)
	}
	check := func(r *rig) {
		t.Helper()
		if video := r.c.state.lists["video"]; !slices.Equal(video.Snapshot.Domains, []string{"domain:new.example"}) {
			t.Errorf("the new list put its sibling back to %v", video.Snapshot.Domains)
		}
		if games := r.c.state.lists["games"]; games.State == nil || games.State.Failure != "" || !slices.Equal(games.Snapshot.Domains, []string{"domain:steam.example"}) {
			t.Errorf("the new list holds %v, %+v", games.Snapshot.Domains, games.State)
		}
		if src := r.c.state.ruleSources["geo"]; src.Fetch.ETag != "" || src.Fetch.LastModified != "" {
			t.Errorf("the source kept validators %+v", src.Fetch)
		}
	}
	check(r)
	check(r.reopened())
	r.clock = r.clock.Add(2 * time.Hour)
	if job, due := r.sourceJob(); !due || job.req.Conditional {
		t.Errorf("the next refresh is %+v, due %t", job.req, due)
	}
}

// New tags of a list read the bundle as it stood when the handler began. A refresh of the tags the list
// already picks that lands meanwhile outruns the read, so the edit never puts them back to what they held
// before: it takes a fresh read, and holds the refreshed entries with the new ones, across a restart too.
func TestNewTagsNeverPutARefreshBack(t *testing.T) {
	r := newRig(t, t.TempDir())
	ctx := context.Background()
	if err := r.makeSource("geo", "geosite.dat", "https://lists.example/geosite.dat", SourceInitial{Shape: domain.ShapeBundle, ListID: "video", ListName: "Video", Tags: []string{"netflix"}},
		r.bundleRead(map[domain.RuleListID]rulelist.ListRead{"video": r.took("old.example")})); err != nil {
		t.Fatal(err)
	}
	edit := r.tagsWrite("video", "Video", "geo", func([]ruleListState) rulelist.SourceRead {
		return r.bundleRead(map[domain.RuleListID]rulelist.ListRead{"video": r.took("old.example\nhulu.example")})
	}, "hulu", "netflix")
	r.clock = r.clock.Add(2 * time.Hour)
	job, due := r.sourceJob()
	if !due {
		t.Fatal("no refresh is due")
	}
	r.answer(job, r.bundleRead(map[domain.RuleListID]rulelist.ListRead{"video": r.took("new.example")}))
	if _, err := r.c.accept(ctx, r.c.now(), edit); !errors.Is(err, errReadOutrun) {
		t.Fatalf("a read the refresh outran: %v", err)
	}
	if video := r.c.state.lists["video"]; video.Revision != 1 || !slices.Equal(video.Snapshot.Domains, []string{"domain:new.example"}) {
		t.Fatalf("an outrun edit left %d %v", video.Revision, video.Snapshot.Domains)
	}
	edit = r.tagsWrite("video", "Video", "geo", func([]ruleListState) rulelist.SourceRead {
		return r.bundleRead(map[domain.RuleListID]rulelist.ListRead{"video": r.took("new.example\nhulu.example")})
	}, "hulu", "netflix")
	if _, err := r.c.accept(ctx, r.c.now(), edit); err != nil {
		t.Fatal(err)
	}
	check := func(r *rig) {
		t.Helper()
		video := r.c.state.lists["video"]
		if domains := video.Snapshot.Domains; len(domains) != 2 || !slices.Contains(domains, "domain:new.example") || !slices.Contains(domains, "domain:hulu.example") {
			t.Errorf("the edit holds %v", domains)
		}
		if from, _ := video.pick(); !slices.Equal(from.Pick.Tags(), []string{"hulu", "netflix"}) {
			t.Errorf("the edit picks %v", from.Pick.Tags())
		}
	}
	check(r)
	check(r.reopened())
}

// A refresh read for a list's tags is dropped once the owner edits them away and back, though the list
// then picks what the read asked: its fresh entries stay, across a restart too, and the source is read
// again at once.
func TestARefreshNeverOutlivesAnEditAwayAndBack(t *testing.T) {
	r := newRig(t, t.TempDir())
	ctx := context.Background()
	if err := r.makeSource("geo", "geosite.dat", "https://lists.example/geosite.dat", SourceInitial{Shape: domain.ShapeBundle, ListID: "video", ListName: "Video", Tags: []string{"netflix"}},
		r.bundleRead(map[domain.RuleListID]rulelist.ListRead{"video": r.took("old.example")})); err != nil {
		t.Fatal(err)
	}
	r.clock = r.clock.Add(2 * time.Hour)
	job, due := r.sourceJob()
	if !due {
		t.Fatal("no refresh is due")
	}
	for _, step := range []struct{ tag, text string }{{"hulu", "hulu.example"}, {"netflix", "fresh.example"}} {
		edit := r.tagsWrite("video", "Video", "geo", func([]ruleListState) rulelist.SourceRead {
			return r.bundleRead(map[domain.RuleListID]rulelist.ListRead{"video": r.took(step.text)})
		}, step.tag)
		if _, err := r.c.accept(ctx, r.c.now(), edit); err != nil {
			t.Fatal(err)
		}
	}
	r.answer(job, r.bundleRead(map[domain.RuleListID]rulelist.ListRead{"video": r.took("stale.example")}))
	check := func(r *rig) {
		t.Helper()
		video := r.c.state.lists["video"]
		if from, _ := video.pick(); video.Revision != 3 || !slices.Equal(from.Pick.Tags(), []string{"netflix"}) || !slices.Equal(video.Snapshot.Domains, []string{"domain:fresh.example"}) {
			t.Errorf("the refresh left %d %v %v", video.Revision, from.Pick.Tags(), video.Snapshot.Domains)
		}
	}
	check(r)
	if again, due := r.sourceJob(); !due || again.req.Basis.Members != membersOf(childrenOf(r.c.state.lists, "geo")) {
		t.Errorf("the dropped read is not read again: %+v %t", again.req, due)
	}
	check(r.reopened())
}

// A profile's list the profile named follows the source's new name, numbered afresh: one that took a
// number from a name in use loses it once the new name is free. One the owner named keeps its name,
// across a restart too.
func TestAProfilesNumberedListFollowsItsSourcesName(t *testing.T) {
	r := newRig(t, t.TempDir())
	ctx := context.Background()
	r.putList("pasted", pastedList(t, "Old · Block sites", "taken.example"))
	if err := r.makeSource("roscom", "Old", "https://profiles.example/roscom.json", SourceInitial{Shape: domain.ShapeProfile},
		r.profileRead(map[domain.ProfileBucket]string{domain.BlockSites: "ads.example", domain.ProxySites: "video.example"})); err != nil {
		t.Fatal(err)
	}
	block, _ := r.listOf("roscom", domain.BlockSites)
	proxy, _ := r.listOf("roscom", domain.ProxySites)
	if block.Name != "Old · Block sites (2)" || !block.AutoNamed {
		t.Fatalf("the profile named its list %q, auto %t", block.Name, block.AutoNamed)
	}
	r.putList(proxy.ID, PutRuleList{Name: "Old · Proxy sites mine", From: &RuleListFromInput{SourceID: "roscom", Pick: domain.BucketPick(domain.ProxySites)}})
	r = r.reopened()
	if _, err := r.c.accept(ctx, r.c.now(), PutRuleSource{ID: "roscom", Expected: 1, Name: "New", RefreshEvery: time.Hour}); err != nil {
		t.Fatal(err)
	}
	check := func(r *rig) {
		t.Helper()
		if got := r.c.state.lists[block.ID]; got.Name != "New · Block sites" || !got.AutoNamed || got.Revision != block.Revision+1 {
			t.Errorf("the numbered list became %+v", got.RuleList)
		}
		if got := r.c.state.lists[proxy.ID]; got.Name != "Old · Proxy sites mine" || got.AutoNamed {
			t.Errorf("the list the owner named became %+v", got.RuleList)
		}
		if got := r.c.state.lists["pasted"]; got.Name != "Old · Block sites" {
			t.Errorf("the pasted list became %+v", got.RuleList)
		}
	}
	check(r)
	check(r.reopened())
}
