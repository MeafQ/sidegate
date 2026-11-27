package daemon

import (
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"sidegate/internal/catalogue"
	"sidegate/internal/domain"
	"sidegate/internal/fetch"
	"sidegate/internal/metrics"
	"sidegate/internal/rulelist"
	gateway "sidegate/internal/runtime"
	"sidegate/internal/unifi"
)

var updateWire = flag.Bool("update", false, "rewrite web/tests/wire from what the views produce")

const wireDir = "../../web/tests/wire"

// wireRig builds one of everything the page can read, through the real view functions.
func wireRig(t *testing.T) *rig {
	t.Helper()
	r := newRig(t, t.TempDir())
	r.c.evidence.epoch = "e1"
	r.seed(lineage(t, "a", "s", "DE", "a.example"), lineage(t, "b", "s", "DE", "b.example"), lineage(t, "c", "s", "NL", "c.example"), lineage(t, "d", "s", "NL", "d.example"))
	r.putPicked("mine", "Mine", "a", "b")
	r.putGroup("rule", "Rule", ruleMembers(t, rule{Sources: []domain.SourceID{"s"}, Countries: []string{"DE"}, Names: mustFilter(t, "a", "z")}))
	r.putSlot("serving", exitIntent(t, "Serving", domain.GroupExit("mine")))
	r.putSlot("assigned", exitIntent(t, "Assigned", domain.ServerExit("c")))
	r.putSlot("source", exitIntent(t, "Source", domain.SourceExit("s")))
	r.putSlot("direct", exitIntent(t, "Direct", domain.DirectExit()))
	r.putSlot("block", exitIntent(t, "Block", domain.BlockExit()))
	r.putSlot("all", exitIntent(t, "All", domain.AllExit()))
	r.putSlot("dead", exitIntent(t, "Dead", domain.ServerExit("d")))
	r.paste("streaming", "video.example\nfull:cdn.example.net\n203.0.113.0/24")
	r.paste("community", "news.example")
	r.paste("ads", "ads.example")
	r.single("feed", "feed-list", "Ad feed", "https://raw.githubusercontent.com/org/repo/main/ads.txt", "feed.example\n198.51.100.0/24")
	r.putSplit("split", domain.AllExit(), on("streaming", domain.GroupExit("mine")), on("community", domain.ServerExit("d")), on("ads", domain.BlockExit()))
	r.frame(domain.WANUp, r.probe("a", domain.Succeeded, 10), r.probe("b", domain.Succeeded, 20), r.probe("d", domain.Failed, 0))
	r.reportApplied("block")
	r.reportApplied("direct")
	applied := appliedReport(r.targetOf("split"))
	applied.NetworkEstablished, applied.CoreEpoch = true, "e1"
	r.paste("community", "news.example\nmore.example")
	report := gateway.Report{Generation: r.c.state.runtimeGeneration, Topology: gateway.Topology{Epoch: "e1"}, Slots: []gateway.SlotReport{{Slot: "serving", Phase: gateway.Ready,
		Applied: r.c.state.slots["serving"].Selection, Operation: r.operation("serving"), NetworkEstablished: true, CoreEpoch: "e1"},
		{Slot: "direct", Phase: gateway.Ready, Applied: domain.Direct(), NetworkEstablished: true, CoreEpoch: "e1"}, applied},
		Core: gateway.CoreVersions{Release: "26.10.31", Running: "25.12.8"}}
	if err := r.c.applyReport(t.Context(), report); err != nil {
		t.Fatal(err)
	}
	yes := true
	r.c.clientsKnown, r.c.key.answered = true, r.clock
	r.c.foreign = []unifi.ForeignClient{{ID: "n-theirs", Name: "Theirs", Enabled: true}}
	no := false
	r.c.owned["serving"] = unifi.Owned{NetworkID: "n1", Slot: "serving", Name: "Serving", Enabled: &yes, Routes: []unifi.Route{{ID: "r1", Name: "To serving", Kind: unifi.TrafficRoute, Target: "n1", Enabled: true, KillSwitch: &yes}}}
	r.c.owned["direct"] = unifi.Owned{NetworkID: "n2", Slot: "direct", Name: "Direct", Enabled: &no}
	for _, id := range []domain.SlotID{"assigned", "source", "all", "dead", "split"} {
		r.c.owned[id] = unifi.Owned{Slot: id, Name: string(id)}
	}
	r.c.owned["gone"] = unifi.Owned{NetworkID: "n-kept", Slot: "gone", Name: "Kept", Enabled: &yes}
	r.c.clientTroubles = map[domain.SlotID]ClientTrouble{"assigned": clientNameTaken, "gone": clientRouted}
	row := r.c.state.slots["block"]
	row.Slot.Allocation.NetworkID = "n-gone"
	r.c.state.slots["block"] = row
	r.c.publish(r.clock)
	return r
}

func wireSamples(t *testing.T) map[string]any {
	t.Helper()
	r := wireRig(t)
	view := r.app.Snapshot()
	samples := map[string]any{"View.board": view}
	for _, s := range view.Slots {
		samples["SlotView."+string(s.ID)] = s
	}
	for _, g := range view.Groups {
		samples["GroupView."+string(g.ID)] = g
	}
	for _, sr := range view.SplitRoutes {
		samples["SplitRouteView."+string(sr.ID)] = sr
	}
	for _, l := range view.RuleLists {
		samples["RuleListView."+string(l.ID)] = l
	}
	for _, b := range view.BuiltIns {
		samples["BuiltInExitView."+string(b.ID)] = b
	}

	ms := func(n int) *time.Duration {
		d := time.Duration(n) * time.Millisecond
		return &d
	}
	at := r.clock
	remote := domain.Source{ID: "remote", Revision: 2, Name: "Remote",
		Origin: domain.RemoteOrigin(domain.Remote{Location: "ref", Host: "Sub.Provider.example", UserAgent: "Happ/3.0.0", HWID: "hwid", RefreshEvery: time.Hour}),
		Feed: &domain.Feed{Configs: []domain.FeedConfig{
			{Key: "a", Place: 1, Name: "Sweden 🇸🇪", Servers: 2, Skipped: []domain.Skip{{Index: 2, Tag: "relay", Reason: domain.SkipHop}, {Index: 4, Tag: "DIRECT", Reason: domain.SkipHelper, Protocol: "freedom"}}},
			{Place: 3, Name: "Warsaw", Skipped: []domain.Skip{{Index: 1, Tag: "proxy", Reason: domain.SkipRefused, Position: 1, Code: string(catalogue.CodeInsecureTLS), Field: "allowInsecure"}}},
		}}, Added: at.Add(-72 * time.Hour)}
	var fetchState catalogue.FetchState
	body := fmt.Sprintf(`{"checked_at":%q,"updated_at":%q,"failures":2,"failure":"http_503"}`, at.Format(time.RFC3339), at.Format(time.RFC3339))
	if err := fetchState.UnmarshalBinary([]byte(body)); err != nil {
		t.Fatal(err)
	}
	diff := refreshEvent{Added: 1, Missing: 2, Changed: 3, Diagnostics: []catalogue.Diagnostic{{Entry: 4, Code: catalogue.CodeUnsupportedProtocol, Field: "field"}}}
	world := r.c.world
	facts := ownerFacts{Moves7d: 2, FirstChoice: ptr(domain.LineageID("a")), Order: []domain.LineageID{"a", "b"},
		Preferred: &PreferredDTO{Server: "a", EndsAt: at.Add(21 * time.Hour)}}
	samples["SourceView.remote"] = sourceView(remote, "Remote", fetchState, world, at.Add(time.Hour), &diff, facts)
	samples["GroupView.preferred"] = groupView(world.groups["mine"], world, facts)
	samples["SourceView.manual"] = sourceView(domain.Source{ID: "s", Revision: 1, Name: "Manual",
		Origin: domain.ManualOrigin(domain.Manual{Text: "ref"})}, "Manual", catalogue.FetchState{}, world, at, nil, ownerFacts{})
	samples["SourceView.unread"] = sourceView(domain.Source{ID: "new", Revision: 1, Name: "New", Origin: domain.ManualOrigin(domain.Manual{})}, "New", catalogue.FetchState{}, world, at, nil, ownerFacts{})

	samples["BuiltInExitView.preferred"] = allView(world, facts)
	hosts := map[string]bool{fetch.HostKey("Sub.Provider.example"): true}
	single := ruleSourceState{RuleSource: domain.RuleSource{ID: "single", Revision: 2, Name: "Ads", Location: "ref", RefreshEvery: 6 * time.Hour, Holds: domain.SingleHolds()},
		Fetch: domain.RuleSourceFetchState{ETag: "e", CheckedAt: at, UpdatedAt: at.Add(-time.Hour), Outcome: domain.OutcomeUnchanged}}
	whole := ruleListState{RuleList: domain.RuleList{ID: "ads-list", Revision: 2, Name: "Ads", Origin: domain.FromSource(domain.FromRuleSource{SourceID: "single", Pick: domain.WholePick()})},
		Snapshot: domain.RuleListSnapshot{Digest: "d", Domains: []string{"domain:a.example"}, IPs: []string{"203.0.113.0/24"}, Skipped: 3}, State: &domain.RuleListState{UpdatedAt: at.Add(-time.Hour)}}
	samples["RuleSourceView.single"] = ruleSourceView(single, domain.NewSecret("https://raw.githubusercontent.com/org/repo/main/ads.txt"), hosts, []ruleListState{whole}, world)
	samples["RuleListView.whole"] = ruleListView(whole, world)
	tags, _ := domain.TagsPick([]string{"netflix", "youtube"})
	bundle := ruleSourceState{RuleSource: domain.RuleSource{ID: "bundle", Revision: 4, Name: "geosite.dat", Location: "ref", RefreshEvery: 24 * time.Hour, Holds: domain.BundleHolds(domain.BundleGeoSite)},
		Fetch: domain.RuleSourceFetchState{CheckedAt: at, UpdatedAt: at, Outcome: domain.OutcomePartial}}
	picked := ruleListState{RuleList: domain.RuleList{ID: "streaming", Revision: 3, Name: "Streaming", Origin: domain.FromSource(domain.FromRuleSource{SourceID: "bundle", Pick: tags})},
		Snapshot: domain.RuleListSnapshot{Digest: "g", Domains: []string{"domain:netflix.com", "domain:youtube.com"}, Skipped: 12},
		State:    &domain.RuleListState{UpdatedAt: at.Add(-24 * time.Hour), Failure: string(rulelist.FailMissingTag), MissingTags: []string{"youtube"}}}
	samples["RuleSourceView.bundle"] = ruleSourceView(bundle, domain.NewSecret("https://cdn.example/geosite.dat?key=secret"), hosts, []ruleListState{picked}, world)
	samples["RuleListView.tags"] = ruleListView(picked, world)
	profile := ruleSourceState{RuleSource: domain.RuleSource{ID: "profile", Revision: 1, Name: "Roscom", Location: "ref", RefreshEvery: 24 * time.Hour,
		Holds: domain.ProfileHeld(domain.ProfileHolds{Name: "RoscomVPN", Order: [3]domain.ProfileAction{domain.ActionBlock, domain.ActionProxy, domain.ActionDirect}, Default: domain.ActionProxy})},
		Fetch: domain.RuleSourceFetchState{CheckedAt: at, UpdatedAt: at.Add(-time.Hour), Failures: 1, Failure: string(rulelist.FailMissingTag), RetryAfter: at.Add(time.Hour),
			Outcome: domain.OutcomeFailed, MissingTags: []string{"geosite:twitch-ads"}}}
	bucket := ruleListState{RuleList: domain.RuleList{ID: "profiled", Revision: 1, Name: "Roscom · Block sites", Origin: domain.FromSource(domain.FromRuleSource{SourceID: "profile", Pick: domain.BucketPick(domain.BlockSites)})},
		Snapshot: domain.RuleListSnapshot{Digest: "p", Domains: []string{"domain:ads.example", "domain:torrent.example"}, Skipped: 4},
		State:    &domain.RuleListState{UpdatedAt: at, AddedAt: at, RemovedUpstream: true}}
	samples["RuleSourceView.profile"] = ruleSourceView(profile, domain.NewSecret("https://sub.provider.example/routing/TOKEN.json"), hosts, []ruleListState{bucket}, world)
	samples["RuleListView.bucket"] = ruleListView(bucket, world)
	answered := samples["RuleSourceView.single"].(RuleSourceView)
	answered.Address, answered.HasHidden = hostAddress(domain.NewSecret("https://raw.githubusercontent.com/org/repo/main/ads.txt"))
	samples["RuleSourceCreated.single"] = CreatedRuleSource{Source: answered, Lists: []RuleListView{ruleListView(whole, world)}}
	inspect := func(found rulelist.Inspection) RuleSourceInspection {
		out := RuleSourceInspection{Kind: "inspection"}
		inspected(&out, found)
		return out
	}
	samples["RuleSourceInspection.single"] = inspect(rulelist.Inspection{Format: rulelist.FormatSingle, Entries: rulelist.Counts{Domains: 2, IPs: 1, Skipped: 1}})
	samples["RuleSourceInspection.geosite"] = inspect(rulelist.Inspection{Format: rulelist.FormatGeoSite,
		Tags: []rulelist.TagInfo{{Name: "netflix", Domains: 40, Skipped: 3}, {Name: "youtube", Domains: 120, Skipped: 9}}})
	samples["RuleSourceInspection.geoip"] = inspect(rulelist.Inspection{Format: rulelist.FormatGeoIP,
		Tags: []rulelist.TagInfo{{Name: "cn", IPs: 8000, Skipped: 1200}, {Name: "telegram", IPs: 10}}})
	samples["RuleSourceInspection.profile"] = inspect(rulelist.Inspection{Format: rulelist.FormatProfile, Profile: &rulelist.ProfileInspection{
		Name: "RoscomVPN", DefaultExit: domain.ActionProxy, RouteOrder: "block-proxy-direct", DomainStrategy: "IPIfNonMatch",
		Fingerprint: "5f2b0c3a9d6e4f1b8a7c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d1e2f3a", Ignored: []string{"DnsHosts", "FakeDNS", "UseChunkFiles"},
		Buckets: []rulelist.BucketInfo{
			{Bucket: domain.BlockSites, Entries: rulelist.Counts{Domains: 743, Skipped: 12}},
			{Bucket: domain.ProxySites, Entries: rulelist.Counts{Domains: 1210, Skipped: 3}, Missing: []string{"geosite:twitch-ads"}},
			{Bucket: domain.DirectSites, Entries: rulelist.Counts{Domains: 50211, Skipped: 40}},
			{Bucket: domain.DirectIP, Entries: rulelist.Counts{IPs: 9012, Skipped: 18}},
		}}})
	stored := domain.RuleSourceID("bundle")
	samples["RuleSourceInspection.stored"] = func() RuleSourceInspection {
		out := inspect(rulelist.Inspection{Format: rulelist.FormatGeoSite, Tags: []rulelist.TagInfo{{Name: "netflix", Domains: 40}}})
		out.ExistingSourceID = &stored
		return out
	}()
	samples["RuleSourceInspection.existing"] = RuleSourceInspection{Kind: "existing", ExistingSourceID: &stored, Name: "geosite.dat", Holds: ptr(holdsDTO(bundle.Holds))}
	samples["RuleListText.manual"] = RuleListText{Revision: 2, Text: "video.example\n"}

	present, _ := world.catalogue.Lookup("a")
	missing := present
	missing.Presence, missing.MissingSince, missing.Country = domain.Missing, at, domain.Country{}
	flagged := present
	flagged.Country = domain.Country{Code: "NL", Source: domain.CountryRule}
	flagged.Presence = domain.Tombstone
	homed, _ := domain.NewName("Sweden 🇸🇪", "proxy")
	tagged, _ := domain.NewName("", "EDGE-Sweden 🇸🇪")
	present.Label, present.Naming = "Sweden 🇸🇪 · proxy", domain.Naming{Name: homed, Home: "k1"}
	present.Country = domain.Country{Code: "SE", Source: domain.CountryConfigFlag}
	missing.Label, missing.Naming = "EDGE-Sweden 🇸🇪", domain.Naming{Name: tagged}
	byTag := missing
	byTag.Presence, byTag.MissingSince, byTag.Country = domain.Present, time.Time{}, domain.Country{Code: "SE", Source: domain.CountryTagFlag}
	flagged.Label, flagged.Naming = "Server 2", domain.Naming{Number: 2}
	onPresent := domain.Switch{Owner: domain.GroupOwner("mine"), Slots: []domain.SlotID{"serving"}, From: domain.Closed(domain.Unselected), To: domain.Serving(present.Ref), AppliedAt: ptr(at.Add(-time.Hour))}
	measured := record{FirstSeen: at.Add(-3 * 24 * time.Hour), WorkedFrom: at.Add(-3 * 24 * time.Hour)}
	for i, ping := range []int{70, 90} {
		when := at.Add(-time.Duration(1-i) * 24 * time.Hour)
		measured, _ = measured.measured(when, &sample{At: when, Ping: *ms(ping), NewConn: *ms(210)}, true).credited(when, time.Hour).heard(result{At: when, Passed: true})
	}
	measured, _ = measured.charged(at.Add(-30 * time.Minute))
	failed, _ := record{}.measured(at.Add(-time.Hour), nil, false).heard(result{At: at.Add(-time.Hour)})
	withHealth := func(l domain.Lineage, r record) ServerView {
		v := serverView(l)
		v.Health = healthOf(r, "", at)
		return v
	}
	samples["ServerPage.mixed"] = ServerPage{Items: []ServerView{withHealth(present, measured), withHealth(missing, record{}), withHealth(byTag, record{}), withHealth(flagged, failed)}, Next: "a"}
	samples["ServerPage.last"] = ServerPage{Items: []ServerView{}}
	unnamed := present
	unnamed.Label, unnamed.Naming = "Server", domain.Naming{Home: "k1"}
	unnamed.Country = domain.Country{Code: "SE", Source: domain.CountryTagFlag}
	unnamed.Seen = []domain.Occurrence{{Config: "k1", ConfigName: "🇸🇪", ConfigPlace: 1, Tag: "🇸🇪", Position: 1}}
	samples["ServerPage.unnamed"] = ServerPage{Items: []ServerView{withHealth(unnamed, record{})}}

	samples["GroupPreview.matched"] = GroupPreview{Matched: []domain.LineageID{"a"}}

	up := domain.Serving(present.Ref)
	samples["SwitchEvent.down"] = switchEvent(domain.Switch{ID: "e1", Owner: domain.SlotOwner("serving"), Slots: []domain.SlotID{"serving"}, Intent: 1, From: domain.Closed(domain.Unselected), To: up, Reason: domain.InitialSelection, RequestedAt: at})
	samples["SwitchEvent.group"] = switchEvent(domain.Switch{ID: "e3", Owner: domain.GroupOwner("mine"), Slots: []domain.SlotID{"serving", "other"}, Intent: 2, From: up, To: domain.Serving(ref("b")), Reason: domain.ImprovementMove, RequestedAt: at, AppliedAt: &at})
	samples["SwitchEvent.preferred"] = switchEvent(domain.Switch{ID: "e5", Owner: domain.GroupOwner("mine"), Slots: []domain.SlotID{"serving", "other"}, Intent: 2, From: domain.Serving(ref("b")), To: up, Reason: domain.PreferredMove, RequestedAt: at, AppliedAt: &at, AllowUntil: at.Add(30 * time.Second)})
	samples["SwitchEvent.builtin"] = switchEvent(domain.Switch{ID: "e6", Owner: domain.AllOwner(), Slots: []domain.SlotID{"split"}, Intent: 3, From: domain.Serving(ref("b")), To: up, Reason: domain.FailureMove, RequestedAt: at, AppliedAt: &at, AllowUntil: at.Add(30 * time.Second)})
	samples["SwitchEvent.rule"] = switchEvent(domain.Switch{ID: "e7", Owner: domain.RuleOwner("split", "r-ads"), Slots: []domain.SlotID{"split"}, Intent: 2, From: up, To: domain.Blocked(), Reason: domain.ExitChanged, RequestedAt: at})
	samples["SwitchEvent.source"] = switchEvent(domain.Switch{ID: "e4", Owner: domain.SourceOwner("s"), Slots: []domain.SlotID{"source"}, Intent: 1, From: domain.Direct(), To: up, Reason: domain.ExitChanged, RequestedAt: at})
	samples["SwitchEvent.up"] = switchEvent(domain.Switch{ID: "e2", Owner: domain.SlotOwner("serving"), Slots: []domain.SlotID{"serving"}, Intent: 2, From: up, To: domain.Closed(domain.ConfirmedDead), Reason: domain.FailureMove, RequestedAt: at, AppliedAt: &at, AllowUntil: at,
		Evidence: []domain.EvidenceSummary{{Server: present.Ref, Kind: domain.ActiveProbe, Verdict: domain.Failed, Target: "t1", Round: 1, At: at, NewConn: ms(10), Ping: ms(5)}}})
	samples["ReplacedEvent.moved"] = ReplacedEvent{Source: "s", Server: "a", Label: "Deutschland", PreviousLabel: "Germany", At: at}
	samples["ProbeResult.ok"] = ProbeResult{Lineage: "a", Verdict: "succeeded", PingMs: millis(ms(5)), NewConnectionMs: millis(ms(9)), At: at}
	samples["ProbeResult.failed"] = ProbeResult{Lineage: "a", Verdict: "failed", At: at}
	samples["SettingsView.defaults"] = SettingsView{Settings: DefaultSettings(), Revision: 1}
	release := "0123456789ab"
	noStart, unreachable, message := ReasonNoStart, CheckUnreachable, "the update didn't start"
	offer := &UpdateOffer{Version: "v0.2.0", Notes: "https://example.test/OWNER/sidegate/releases/tag/v0.2.0"}
	guide := Build{Version: "v0.1.0", Releases: "https://example.test/OWNER/sidegate/releases"}.guide()
	samples["UpdateView.dev"] = UpdateView{Version: "dev-7990743"}
	samples["UpdateView.running"] = UpdateView{Version: "v0.1.0", Releases: true, Guide: &guide, Check: UpdateCheck{At: &at}, Offer: offer, Running: &UpdateRunning{Attempt: "0123456789abcdef", Version: "v0.2.0"}}
	samples["UpdateView.failed"] = UpdateView{Version: "v0.1.0", Releases: true, Guide: &guide, Check: UpdateCheck{At: &at, Failure: &unreachable}, Offer: offer,
		Last: &UpdateLast{Attempt: "0123456789abcdef", Version: "v0.2.0", At: at, Outcome: UpdateFailed, Reason: &noStart, Message: &message}}
	samples["UpdateView.landed"] = UpdateView{Version: "v0.2.0", Releases: true, Guide: &guide, Check: UpdateCheck{At: &at},
		Last: &UpdateLast{Attempt: "0123456789abcdef", Version: "v0.2.0", At: at, Outcome: UpdateLanded}}
	samples["Session.owner"] = Session{User: "owner", CSRF: "token", Version: "v0.1.0", Release: &release}
	samples["Session.dev"] = Session{User: "owner", CSRF: "token", Version: "dev-7990743"}
	slot, source := domain.SlotID("serving"), domain.SourceID("s")
	samples["ChangeEvent.slot"] = ChangeEvent{ID: "1", At: at, Revision: 1, Kind: "slot", Slot: &slot}
	samples["ChangeEvent.source"] = ChangeEvent{ID: "2", At: at, Revision: 1, Kind: "source", Source: &source}
	samples["ChangeEvent.group"] = ChangeEvent{ID: "3", At: at, Revision: 1, Kind: "group"}
	samples["ChangeEvent.ruleList"] = ChangeEvent{ID: "4", At: at, Revision: 1, Kind: "ruleList"}
	samples["ChangeEvent.builtIn"] = ChangeEvent{ID: "5", At: at, Revision: 1, Kind: "builtIn"}

	dims := map[domain.LineageID]dimension{"a": {Source: "s", Country: "DE"}}
	series := metrics.Series{Buckets: []metrics.Bucket{{Start: at, Lineage: "a", Target: "t1", Purpose: domain.Heartbeat, Attempts: 4, Successes: 4, PingMedian: ms(100), PingP95: ms(140), PingSamples: 4}}, CoveredUntil: at}
	onPresent.AppliedAt = &at
	week := usageOf([]domain.Switch{onPresent}, shown(onPresent), at.Add(time.Minute))
	samples["AnalyticsReport.one"] = analyticsReport(series, dims, eventCounts{}, week, AnalyticsQuery{From: at, To: at.Add(5 * time.Minute), Bucket: 5 * time.Minute})

	samples["SlotUnifi.unknown"] = SlotUnifi{Name: "Client", Interface: "pxa1", Client: "none"}
	samples["VpnClients.unknown"] = vpnClientsDTO()
	samples["VpnClients.known"] = VpnClients{Known: true, Limit: 8, Foreign: []ForeignClientDTO{{ID: "n", Name: "Theirs", Enabled: true}}}

	samples["SlotInput.group"] = SlotInputDTO{Name: "S", Exit: ExitDTO{Kind: "group", Group: "mine"}}
	samples["SlotInput.server"] = SlotInputDTO{Name: "S", Exit: ExitDTO{Kind: "server", Server: "a"}}
	samples["SlotInput.source"] = SlotInputDTO{Name: "S", Exit: ExitDTO{Kind: "source", Source: "s"}}
	samples["SlotInput.split"] = SlotInputDTO{Name: "S", Exit: ExitDTO{Kind: "split", Split: "sr-split"}}
	samples["SlotInput.direct"] = SlotInputDTO{Name: "S", Exit: ExitDTO{Kind: "direct"}}
	samples["SlotInput.block"] = SlotInputDTO{Name: "S", Exit: ExitDTO{Kind: "block"}}
	samples["SlotInput.all"] = SlotInputDTO{Name: "S", Exit: ExitDTO{Kind: "all"}}
	samples["SplitRouteInput.rules"] = SplitRouteInputDTO{Name: "Home", Default: ExitDTO{Kind: "direct"}, Rules: []SlotRuleInputDTO{
		{ID: "r1", List: "streaming", Exit: ExitDTO{Kind: "group", Group: "mine"}}, {List: "community", Exit: ExitDTO{Kind: "all"}}}}
	text, sourceID := "video.example\n", domain.RuleSourceID("bundle")
	listName := "Streaming"
	samples["RuleListInput.manual"] = RuleListInputDTO{Name: "L", Origin: RuleListOriginInputDTO{Kind: "manual", Text: &text}}
	samples["RuleListInput.keepText"] = RuleListInputDTO{Name: "L", Origin: RuleListOriginInputDTO{Kind: "manual"}}
	samples["RuleListInput.tags"] = RuleListInputDTO{Name: "L", Origin: RuleListOriginInputDTO{Kind: "from", SourceID: &sourceID, Pick: &RuleListPickDTO{Kind: domain.PickTags, Tags: []string{"netflix"}}}}
	samples["RuleListInput.whole"] = RuleListInputDTO{Name: "L", Origin: RuleListOriginInputDTO{Kind: "from", SourceID: &sourceID, Pick: &RuleListPickDTO{Kind: domain.PickWhole}}}
	samples["RuleListInput.bucket"] = RuleListInputDTO{Name: "L", Origin: RuleListOriginInputDTO{Kind: "from", SourceID: &sourceID, Pick: &RuleListPickDTO{Kind: domain.PickBucket, Bucket: domain.ProxySites}}}
	samples["RuleSourceInput.single"] = RuleSourceInputDTO{Name: "Ads", URL: "https://lists.example/ads.txt", RefreshEverySeconds: 21600, Initial: SourceInitalDTO{Kind: domain.ShapeSingle}}
	samples["RuleSourceInput.bundle"] = RuleSourceInputDTO{Name: "geosite.dat", URL: "https://lists.example/geosite.dat", RefreshEverySeconds: 86400,
		Initial: SourceInitalDTO{Kind: domain.ShapeBundle, ListName: &listName, Tags: []string{"netflix", "youtube"}}}
	samples["RuleSourceInput.profile"] = RuleSourceInputDTO{Name: "Roscom", URL: "https://lists.example/roscom.json", RefreshEverySeconds: 86400, Paused: true, Initial: SourceInitalDTO{Kind: domain.ShapeProfile}}
	newURL := "https://lists.example/other.txt"
	samples["RuleSourceUpdate.keep"] = RuleSourceUpdateDTO{Name: "Ads", RefreshEverySeconds: 3600, Paused: true}
	samples["RuleSourceUpdate.url"] = RuleSourceUpdateDTO{Name: "Ads", URL: &newURL, RefreshEverySeconds: 3600}
	samples["GroupInput.rule"] = GroupInputDTO{Name: "G", Members: MembersDTO{Sources: AmongDTO[domain.SourceID]{Values: []domain.SourceID{"s"}}, Countries: AmongDTO[string]{Not: true, Values: []string{"DE"}},
		Protocols: AmongDTO[string]{Values: []string{"vless"}}, Include: "a", Exclude: "b", Box: boxDTO(domain.BoxUnticked)}}
	samples["GroupInput.list"] = GroupInputDTO{Name: "G", Members: MembersDTO{Sources: AmongDTO[domain.SourceID]{Values: []domain.SourceID{}}, Countries: AmongDTO[string]{Values: []string{}},
		Protocols: AmongDTO[string]{Values: []string{}}, Box: boxDTO(domain.BoxTicked)}}
	samples["GroupCreate.picked"] = GroupCreateDTO{GroupInputDTO: samples["GroupInput.list"].(GroupInputDTO), Ticked: []domain.LineageID{"a", "b"}}
	living := "Living room"
	samples["SlotEdit.rename"] = SlotEditDTO{Kind: "rename", Name: &living}
	samples["SlotEdit.setExitPermanent"] = SlotEditDTO{Kind: "setExit", Exit: &ExitDTO{Kind: "group", Group: "mine"}, Duration: &HoldDTO{}}
	samples["SlotEdit.setExitTimed"] = SlotEditDTO{Kind: "setExit", Exit: &ExitDTO{Kind: "server", Server: "a"}, Duration: &HoldDTO{Seconds: 3600}}
	samples["SlotEdit.keep"] = SlotEditDTO{Kind: "keep"}
	samples["SlotEdit.revertNow"] = SlotEditDTO{Kind: "revertNow"}
	samples["PreferInput.hour"] = PreferInputDTO{Seconds: 3600}

	// Timed switches, last, so every sample before is of slots on their Exits for good.
	r.mustEdit("serving", SetSlotExit(domain.DirectExit(), 4*time.Hour))
	r.mustEdit("split", SetSlotExit(domain.BlockExit(), time.Hour))
	r.c.publish(r.clock)
	timed := r.app.Snapshot()
	for _, s := range timed.Slots {
		if s.ID == "serving" {
			samples["SlotView.temporary"] = s
		}
	}
	for _, g := range timed.Groups {
		if g.ID == "mine" {
			samples["GroupView.reverting"] = g
		}
	}
	for _, sr := range timed.SplitRoutes {
		samples["SplitRouteView.reverting"] = sr
	}
	return samples
}

func names[K comparable](m map[K]string) []string {
	return slices.Sorted(maps.Values(m))
}

// constsOf reads the values of every constant the package in dir declares with the named type, from
// its source, so a new code reaches the page's word tables without a list to keep.
func constsOf(t *testing.T, dir, typeName string) []string {
	t.Helper()
	files, err := filepath.Glob(filepath.Join(dir, "*.go"))
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, file := range files {
		if strings.HasSuffix(file, "_test.go") {
			continue
		}
		f, err := parser.ParseFile(token.NewFileSet(), file, nil, parser.SkipObjectResolution)
		if err != nil {
			t.Fatal(err)
		}
		for _, decl := range f.Decls {
			if gen, ok := decl.(*ast.GenDecl); ok && gen.Tok == token.CONST {
				for _, spec := range gen.Specs {
					value := spec.(*ast.ValueSpec)
					if typeOf(value.Type) != typeName {
						continue
					}
					for _, v := range value.Values {
						s, err := strconv.Unquote(v.(*ast.BasicLit).Value)
						if err != nil {
							t.Fatal(err)
						}
						out = append(out, s)
					}
				}
			}
		}
	}
	if len(out) == 0 {
		t.Fatalf("%s declares no %s constants", dir, typeName)
	}
	slices.Sort(out)
	return out
}

// typeOf is a declared type's name, qualified by its package's when it has one.
func typeOf(e ast.Expr) string {
	switch e := e.(type) {
	case *ast.Ident:
		return e.Name
	case *ast.SelectorExpr:
		if pkg, ok := e.X.(*ast.Ident); ok {
			return pkg.Name + "." + e.Sel.Name
		}
	}
	return ""
}

func wireEnums(t *testing.T) map[string][]string {
	failures := append(constsOf(t, "../fetch", "FailureCode"), constsOf(t, "../rulelist", "fetch.FailureCode")...)
	slices.Sort(failures)
	return map[string][]string{"DownReason": names(downNames), "SwitchReason": names(reasonNames), "SignalKind": names(kindNames),
		"Verdict": names(verdictNames), "RuntimePhase": names(phaseNames), "UDPState": names(udpNames),
		"FailureCode": failures, "DiagnosticCode": constsOf(t, "../catalogue", "DiagnosticCode"),
		"RefusalReason": constsOf(t, ".", "Reason"),
		"UpdateOutcome": constsOf(t, ".", "UpdateOutcome"), "UpdateReason": constsOf(t, ".", "UpdateReason"), "CheckFailure": constsOf(t, ".", "CheckFailure")}
}

// wireLimits are the caps Go enforces that the page and web/tests/e2e/fake-daemon.mjs repeat.
func wireLimits() map[string]any {
	holds := make([]int64, len(Holds))
	for i, d := range Holds {
		holds[i] = int64(d / time.Second)
	}
	return map[string]any{
		"maxRules": domain.MaxRules, "maxSelectedTags": domain.MaxSelectedTags,
		"maxRuleEntries": rulelist.MaxEntries, "maxManualRuleBytes": rulelist.MaxManualBytes,
		"minRefreshSeconds": int64(fetch.MinRefresh / time.Second), "maxRefreshSeconds": int64(fetch.MaxRefresh / time.Second),
		"holdSeconds": holds, "minRetentionDays": MinRetentionDays, "maxRetentionDays": MaxRetentionDays,
	}
}

func encodedSample(t *testing.T, value any) []byte {
	t.Helper()
	var buf bytes.Buffer
	e := json.NewEncoder(&buf)
	e.SetIndent("", "  ")
	if err := e.Encode(value); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

// TestWireSamples holds the views to the committed samples, so a Go change without new samples
// fails here, and web/src/lib/wire.test.ts holds the samples to schema.ts, so new samples without
// a schema change fail there. -update rewrites them.
func TestWireSamples(t *testing.T) {
	want := map[string][]byte{"enums": encodedSample(t, wireEnums(t)), "limits": encodedSample(t, wireLimits())}
	for name, value := range wireSamples(t) {
		want[name] = encodedSample(t, value)
	}
	if *updateWire {
		if err := os.RemoveAll(wireDir); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(wireDir, 0o755); err != nil {
			t.Fatal(err)
		}
		for name, body := range want {
			if err := os.WriteFile(filepath.Join(wireDir, name+".json"), body, 0o644); err != nil {
				t.Fatal(err)
			}
		}
		return
	}
	for name, body := range want {
		got, err := os.ReadFile(filepath.Join(wireDir, name+".json"))
		if err != nil {
			t.Errorf("%s: %v. Run go test ./internal/daemon -run TestWireSamples -update", name, err)
			continue
		}
		if !bytes.Equal(got, body) {
			t.Errorf("%s differs from what the view produces. Run with -update, and change schema.ts to match.\ncommitted:\n%s\nnow:\n%s", name, got, body)
		}
	}
	files, err := filepath.Glob(filepath.Join(wireDir, "*.json"))
	if err != nil {
		t.Fatal(err)
	}
	for _, file := range files {
		if _, ok := want[filepath.Base(file[:len(file)-len(".json")])]; !ok {
			t.Errorf("%s is a sample nothing produces", file)
		}
	}
}

// The inputs the page sends must admit on the Go side, one arm each.
func TestWireInputsAdmit(t *testing.T) {
	samples := wireSamples(t)
	for name, value := range samples {
		body := encodedSample(t, value)
		switch value.(type) {
		case SlotInputDTO:
			var dto SlotInputDTO
			if refused := decode(body, &dto); refused != nil {
				t.Errorf("%s: %s", name, refused.Body)
			}
			intent, err := dto.admit()
			if err != nil {
				t.Errorf("%s: %v", name, err)
				continue
			}
			back := SlotInputDTO{Name: intent.Name(), Exit: exitDTO(intent.Exit())}
			if got := encodedSample(t, back); !bytes.Equal(got, body) {
				t.Errorf("%s doesn't round-trip:\n%s\n%s", name, body, got)
			}
		case SlotEditDTO:
			var dto SlotEditDTO
			if refused := decode(body, &dto); refused != nil {
				t.Errorf("%s: %s", name, refused.Body)
				continue
			}
			edit, refused := dto.admit()
			if refused != nil {
				t.Errorf("%s: %s", name, refused.Body)
				continue
			}
			if got := encodedSample(t, slotEditDTO(edit)); !bytes.Equal(got, body) {
				t.Errorf("%s doesn't round-trip:\n%s\n%s", name, body, got)
			}
		case SplitRouteInputDTO:
			var dto SplitRouteInputDTO
			if refused := decode(body, &dto); refused != nil {
				t.Errorf("%s: %s", name, refused.Body)
			}
			def, err := dto.Default.admit()
			if err != nil {
				t.Errorf("%s: %v", name, err)
				continue
			}
			var rules []domain.SlotRule
			for _, r := range dto.Rules {
				id := r.ID
				if id == "" {
					id = "tmp"
				}
				ex, err := r.Exit.admit()
				if err != nil {
					t.Errorf("%s: %v", name, err)
					continue
				}
				rules = append(rules, domain.SlotRule{ID: id, List: r.List, Exit: ex})
			}
			sr, err := domain.NewSplitRoute("sr", 1, dto.Name, def, rules)
			if err != nil {
				t.Errorf("%s: %v", name, err)
				continue
			}
			back := SplitRouteInputDTO{Name: sr.Name, Default: exitDTO(sr.Default), Rules: []SlotRuleInputDTO{}}
			for i, rule := range sr.Rules {
				if dto.Rules[i].ID == "" {
					rule.ID = ""
				}
				back.Rules = append(back.Rules, SlotRuleInputDTO{ID: rule.ID, List: rule.List, Exit: exitDTO(rule.Exit)})
			}
			if got := encodedSample(t, back); !bytes.Equal(got, body) {
				t.Errorf("%s doesn't round-trip:\n%s\n%s", name, body, got)
			}
		case RuleListInputDTO:
			var dto RuleListInputDTO
			if refused := decode(body, &dto); refused != nil {
				t.Errorf("%s: %s", name, refused.Body)
				continue
			}
			if p := dto.Origin.Pick; p != nil {
				if _, refused := p.admit(); refused != nil {
					t.Errorf("%s: %s", name, refused.Body)
				}
			}
			if got := encodedSample(t, dto); !bytes.Equal(got, body) {
				t.Errorf("%s doesn't round-trip:\n%s\n%s", name, body, got)
			}
		case RuleSourceInputDTO:
			var dto RuleSourceInputDTO
			if refused := decode(body, &dto); refused != nil {
				t.Errorf("%s: %s", name, refused.Body)
				continue
			}
			if _, refused := sourceURL(dto.URL); refused != nil {
				t.Errorf("%s: %s", name, refused.Body)
			}
			if dto.Initial.Kind == domain.ShapeBundle {
				if _, refused := pickedTags(dto.Initial.Tags); refused != nil {
					t.Errorf("%s: %s", name, refused.Body)
				}
			}
		case PreferInputDTO:
			var dto PreferInputDTO
			if refused := decode(body, &dto); refused != nil {
				t.Errorf("%s: %s", name, refused.Body)
				continue
			}
			if _, refused := dto.admit(); refused != nil {
				t.Errorf("%s: %s", name, refused.Body)
			}
		case RuleSourceUpdateDTO:
			var dto RuleSourceUpdateDTO
			if refused := decode(body, &dto); refused != nil {
				t.Errorf("%s: %s", name, refused.Body)
			}
		case GroupInputDTO:
			var dto GroupInputDTO
			if refused := decode(body, &dto); refused != nil {
				t.Errorf("%s: %s", name, refused.Body)
			}
			members, err := dto.Members.admit()
			if err != nil {
				t.Errorf("%s: %v", name, err)
				continue
			}
			if got := encodedSample(t, GroupInputDTO{Name: dto.Name, Members: membersDTO(members)}); !bytes.Equal(got, body) {
				t.Errorf("%s doesn't round-trip:\n%s\n%s", name, body, got)
			}
		case GroupCreateDTO:
			var dto GroupCreateDTO
			if refused := decode(body, &dto); refused != nil {
				t.Errorf("%s: %s", name, refused.Body)
			}
			members, err := dto.Members.admit()
			if err != nil {
				t.Errorf("%s: %v", name, err)
				continue
			}
			ticked, err := domain.AdmitTicked(dto.Ticked)
			if err != nil {
				t.Errorf("%s: %v", name, err)
				continue
			}
			if got := encodedSample(t, GroupCreateDTO{GroupInputDTO{Name: dto.Name, Members: membersDTO(members)}, ticked}); !bytes.Equal(got, body) {
				t.Errorf("%s doesn't round-trip:\n%s\n%s", name, body, got)
			}
		}
	}
}

// slotEditDTO is what the page sends for edit.
func slotEditDTO(edit SlotEdit) SlotEditDTO {
	switch edit.kind {
	case editRename:
		return SlotEditDTO{Kind: "rename", Name: &edit.name}
	case editSetExit:
		exit := exitDTO(edit.exit)
		return SlotEditDTO{Kind: "setExit", Exit: &exit, Duration: &HoldDTO{Seconds: int64(edit.hold / time.Second)}}
	case editKeep:
		return SlotEditDTO{Kind: "keep"}
	}
	return SlotEditDTO{Kind: "revertNow"}
}

func TestStateCodecRoundTrips(t *testing.T) {
	for _, intent := range []domain.SlotIntent{exitIntent(t, "S", domain.ServerExit("a")), exitIntent(t, "G", domain.GroupExit("g")), exitIntent(t, "R", domain.SourceExit("s")),
		exitIntent(t, "P", domain.SplitExit("sr")), exitIntent(t, "D", domain.DirectExit()), exitIntent(t, "B", domain.BlockExit())} {
		body, err := encodeIntent(intent)
		if err != nil {
			t.Fatal(err)
		}
		got, err := decodeIntent(body)
		if err != nil || got.Name() != intent.Name() || got.Exit() != intent.Exit() {
			t.Errorf("intent %+v came back %+v, %v", intent, got, err)
		}
	}
	if got, err := decodeIntent([]byte(`{"name":"S","exit":{}}`)); err == nil {
		t.Errorf("an intent with no Exit decoded: %+v", got)
	}
	for _, g := range []domain.Group{
		{ID: "r", Revision: 2, Name: "Rule", Members: ruleMembers(t, rule{Sources: []domain.SourceID{"s"}, Countries: []string{"de"}, Names: mustFilter(t, "a", "b")})},
		{ID: "l", Revision: 3, Name: "List", Members: picked, Ticked: []domain.LineageID{"a", "b"}},
		{ID: "u", Revision: 4, Name: "Unticked", Members: boxed(ruleMembers(t, rule{Countries: []string{"DE"}}), domain.BoxUnticked), Ticked: []domain.LineageID{"a"}},
	} {
		body, err := encodeGroup(g)
		if err != nil {
			t.Fatal(err)
		}
		got, err := decodeGroup(g.ID, g.Revision, body)
		if err != nil {
			t.Fatal(err)
		}
		again, _ := encodeGroup(got)
		if !bytes.Equal(body, again) || got.Name != g.Name {
			t.Errorf("group %+v came back %+v", g, got)
		}
	}
	if _, err := decodeGroup("x", 1, []byte(`{"members":{"include":"("}}`)); err == nil {
		t.Error("a group with a broken pattern decoded")
	}
	memory := policyMemory{Selection: domain.Closed(domain.NoExit), LastServed: ref("a"), LeaveBy: t0, KeepOut: map[domain.LineageID]time.Time{"b": t0}}
	body, err := encodeMemory(memory)
	if err != nil {
		t.Fatal(err)
	}
	got, err := decodeMemory(body)
	if err != nil || got.Selection != memory.Selection || got.LastServed != memory.LastServed || !got.LeaveBy.Equal(t0) || !got.KeepOut["b"].Equal(t0) {
		t.Errorf("memory came back %+v, %v", got, err)
	}
	sw := domain.Switch{From: domain.Serving(ref("a")), To: domain.Serving(ref("b")), AllowUntil: t0}
	encoded, err := encodeSwitch(sw)
	if err != nil {
		t.Fatal(err)
	}
	var back domain.Switch
	if err := decodeSwitch(encoded, &back); err != nil || !back.AllowUntil.Equal(t0) || back.From != sw.From || back.To != sw.To {
		t.Errorf("switch came back %+v, %v", back, err)
	}
}

func TestAnOwnersPickLoadsInEachShapeAReleaseWrote(t *testing.T) {
	a, err := json.Marshal(refToWire(ref("a")))
	if err != nil {
		t.Fatal(err)
	}
	held := `{"server":"a","at":"2026-11-04T12:00:00Z","for":86400000000000}`
	// A release before holds had a length wrote none, and one that faded a boost its size too. Both load as
	// a hold of no length, which holds nothing, and store as one.
	lengthless := `{"server":"a","at":"2026-11-04T12:00:00Z"}`
	boosted := `{"server":"a","at":"2026-11-04T12:00:00Z","size":12.5}`
	none := `{"server":"a","at":"2026-11-04T12:00:00Z","for":0}`
	for _, c := range []struct {
		name, fields, state string
		hold                *preference
		stores              string // How "preferred" is stored again, when not as it was read.
	}{
		{"a held hold", `"preferred":` + held, "held", &preference{Server: "a", hold: hold{At: t0, For: pinFor}}, ""},
		{"a move with its hold", `"preferred":` + held + `,"pick":` + string(a), "queued", &preference{Server: "a", hold: hold{At: t0, For: pinFor}}, ""},
		{"a move with no hold", `"pick":` + string(a), "queued", nil, ""},
		{"a held hold with no length", `"preferred":` + lengthless, "held", &preference{Server: "a", hold: hold{At: t0}}, none},
		{"a move with a hold of no length", `"preferred":` + lengthless + `,"pick":` + string(a), "queued", &preference{Server: "a", hold: hold{At: t0}}, none},
		{"a held boost", `"preferred":` + boosted, "held", &preference{Server: "a", hold: hold{At: t0}}, none},
		{"a move with its boost", `"preferred":` + boosted + `,"pick":` + string(a), "queued", &preference{Server: "a", hold: hold{At: t0}}, none},
	} {
		t.Run(c.name, func(t *testing.T) {
			row := `{"selection":{"server":` + string(a) + `},"lastServed":` + string(a) + `,"leaveBy":"0001-01-01T00:00:00Z",` + c.fields + `}`
			m, err := decodeMemory([]byte(row))
			if err != nil {
				t.Fatal(err)
			}
			if got := pickState(m.Hand); got != c.state {
				t.Errorf("loads %s, want %s", got, c.state)
			}
			if move, queued := m.Hand.queued(); queued && move != ref("a") {
				t.Errorf("loads the move %+v, want a", move)
			}
			if got := storedHold(m.Hand); (got == nil) != (c.hold == nil) || got != nil && (got.Server != c.hold.Server || !got.same(c.hold.hold)) {
				t.Errorf("loads the hold %+v, want %+v", got, c.hold)
			}
			body, err := encodeMemory(m)
			if err != nil {
				t.Fatal(err)
			}
			var stored, want map[string]json.RawMessage
			if err := json.Unmarshal(body, &stored); err != nil {
				t.Fatal(err)
			}
			if err := json.Unmarshal([]byte(row), &want); err != nil {
				t.Fatal(err)
			}
			if c.stores != "" {
				want["preferred"] = json.RawMessage(c.stores)
			}
			for _, key := range []string{"pick", "preferred"} {
				if !bytes.Equal(stored[key], want[key]) {
					t.Errorf("stores %s as %s, want %s", key, stored[key], want[key])
				}
			}
		})
	}
}
