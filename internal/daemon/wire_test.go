package daemon

import (
	"bytes"
	"cmp"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"maps"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"sidegate/internal/catalogue"
	"sidegate/internal/domain"
	"sidegate/internal/fetch"
	"sidegate/internal/hostcap"
	"sidegate/internal/metrics"
	"sidegate/internal/rulelist"
	gateway "sidegate/internal/runtime"
	"sidegate/internal/smartdns"
	"sidegate/internal/unifi"
)

var updateWire = flag.Bool("update", false, "rewrite web/tests/wire and wire-enums.ts from what the views produce")

const (
	wireDir    = "../../web/tests/wire"
	wireModule = "../../web/src/lib/wire-enums.ts"
)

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
	r.single("feed", "Ad feed", "https://raw.githubusercontent.com/org/repo/main/ads.txt", "feed.example\n198.51.100.0/24")
	ads := on("ads", domain.BlockExit())
	ads.Inline = []string{"full:tracker.example", "192.0.2.0/24"}
	r.putSplit("split", domain.AllExit(), on("streaming", domain.GroupExit("mine")), on("community", domain.ServerExit("d")), ads)
	hostExit, hostScope := domain.GroupExit("mine"), domain.HostScope{Protect: true}
	if _, err := r.take(PutGateway{Enabled: true, Exit: &hostExit, Scope: &hostScope}); err != nil {
		t.Fatal(err)
	}
	r.c.hostname = "gateway"
	r.c.lans = []LANView{{Name: "br0", Address: "192.168.1.1", Prefix: "192.168.1.0/24", IPv6: true, Network: "Default", LocalDomain: "house.test"}}
	r.c.host = hostInspection{hostUnits: hostUnits{available: domain.HostScope{Protect: true, Access: true}, core: true}, placed: true, loaded: true}
	r.frame(domain.WANUp, r.probe("a", domain.Succeeded, 10), r.probe("b", domain.Succeeded, 20), r.probe("d", domain.Failed, 0))
	r.reportApplied("block")
	r.reportApplied("direct")
	applied := appliedReport(r.targetOf("split"))
	applied.NetworkEstablished, applied.CoreEpoch = true, "e1"
	r.paste("community", "news.example\nmore.example")
	report := gateway.Report{Generation: r.c.state.runtimeGeneration, Topology: gateway.Topology{Epoch: "e1"}, Slots: []gateway.SlotReport{{Slot: "serving", Phase: gateway.Ready,
		Applied: r.c.state.slots["serving"].Selection, Operation: r.operation("serving"), NetworkEstablished: true, CoreEpoch: "e1"},
		{Slot: "direct", Phase: gateway.Ready, Applied: domain.Direct(), NetworkEstablished: true, CoreEpoch: "e1"}, applied,
		{Slot: hostSlotID, Phase: gateway.Ready, Applied: r.c.state.slots[hostSlotID].Selection, Operation: r.operation(hostSlotID), NetworkEstablished: true, CoreEpoch: "e1"}},
		Core: gateway.CoreVersions{Release: "26.10.31", Running: "25.12.8"}}
	if err := r.c.applyReport(t.Context(), report); err != nil {
		t.Fatal(err)
	}
	yes := true
	r.c.clientsKnown, r.c.key.answered = true, r.clock
	r.c.foreign = []unifi.ForeignClient{{ID: "n-theirs", Name: "Theirs", Enabled: true}}
	no := false
	r.c.owned["serving"] = unifi.Owned{NetworkID: "net-serving", Slot: "serving", Name: "Serving", Enabled: &yes, Routes: []unifi.Route{{ID: "r1", Name: "To serving", Kind: unifi.TrafficRoute, Target: "net-serving", Enabled: true, KillSwitch: &yes}}}
	r.c.owned["direct"] = unifi.Owned{NetworkID: "net-direct", Slot: "direct", Name: "Direct", Enabled: &no}
	for _, id := range []domain.SlotID{"assigned", "source", "all", "dead", "split"} {
		r.c.owned[id] = unifi.Owned{Slot: id, Name: string(id)}
	}
	r.c.owned["gone"] = unifi.Owned{NetworkID: "n-kept", Slot: "gone", Name: "Kept", Enabled: &yes}
	r.c.clientTroubles = map[domain.SlotID]ClientTrouble{"assigned": clientNameTaken, "gone": clientRouted}
	serving, _ := r.c.state.slots["serving"].withClient("net-serving", false)
	r.c.state.slots["serving"] = serving
	r.c.clientRoutes = map[domain.NetworkID][]unifi.Route{"net-serving": r.c.owned["serving"].Routes, "n-kept": {{Name: "To kept", Kind: unifi.PolicyRoute}}}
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
	samples["UniFiClientsView"] = unifiClientsView(sampleClients())
	limited := newRig(t, t.TempDir())
	limited.putSlot("vpn", exitIntent(t, "Office", domain.DirectExit()))
	caps := restrictedCapabilities()
	caps.Network = hostcap.Feature{Indeterminate: true, Missing: []string{"conntrack dump: operation not permitted"}}
	limited.app.SetCapabilities(caps)
	samples["View.capabilities"] = limited.app.Snapshot()
	full := limited.app.Snapshot()
	full.StorageFault = (&storageFault{kind: storageFull, since: limited.clock}).shown()
	samples["View.storage"] = full
	for _, s := range view.Slots {
		samples["SlotView."+string(s.ID)] = s
	}
	for _, fixture := range []struct{ id, config string }{{"proxy", deskProxy}, {"forward", gameForward}} {
		var in ingressInput
		if err := json.Unmarshal([]byte(fixture.config), &in); err != nil {
			t.Fatal(err)
		}
		samples["SlotInput."+fixture.id] = SlotInputDTO{Ingress: in, Name: fixture.id, Exit: ExitDTO{Kind: "direct"}}
		samples["SlotEdit."+fixture.id] = SlotEditDTO{Kind: "setIngress", Ingress: &in}
		slot := slotAnswered(t, r.putSlotBody(domain.SlotID(fixture.id), "sample-"+fixture.id, creates, listenerBody(fixture.id, fixture.config)))
		samples["SlotView."+fixture.id] = slot
	}
	for _, g := range view.Groups {
		samples["GroupView."+string(g.ID)] = g
	}
	for _, route := range view.Routes {
		samples["RouteView."+string(route.ID)] = route
	}
	for _, l := range view.Lists {
		samples["MatchSourceView."+string(l.ID)] = l
	}
	for _, b := range view.BuiltIns {
		samples["BuiltInExitView."+string(b.ID)] = b
	}
	gatewayRow, enabled := r.c.gateway()
	samples["GatewayView.on"] = r.c.gatewayView(gatewayRow, enabled, r.c.host, r.c.state.owners, r.c.reportOf(hostSlotID), view.GeneratedAt, r.c.world)
	samples["GatewayView.off"] = GatewayView{Available: HostScopeDTO{Protect: true, Talk: true}, OSStatus: osInactive}
	samples["GatewayInput.on"] = GatewayInputDTO{Enabled: ptr(true), Exit: &ExitDTO{Kind: "group", Group: "mine"}, Scope: &HostScopeDTO{Protect: true, Drive: true}}
	samples["GatewayInput.off"] = GatewayInputDTO{Enabled: ptr(false)}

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
			{Place: 4, Name: "🚨 Subscription expired", Skipped: []domain.Skip{{Index: 1, Reason: domain.SkipPlaceholder}}},
		}}, Added: at.Add(-72 * time.Hour)}
	var fetchState catalogue.FetchState
	body := fmt.Sprintf(`{"checked_at":%q,"updated_at":%q,"failures":2,"failure":"http_503"}`, at.Format(time.RFC3339), at.Format(time.RFC3339))
	if err := fetchState.UnmarshalBinary([]byte(body)); err != nil {
		t.Fatal(err)
	}
	diff := refreshEvent{Added: 1, Missing: 2, Changed: 3, Diagnostics: []catalogue.Diagnostic{{Entry: 4, Code: catalogue.CodeUnsupportedProtocol, Field: "field"}}}
	world := r.c.world
	facts := ownerFacts{Moves7d: 2, FirstChoice: ptr(domain.LineageID("a")), Order: []domain.LineageID{"a", "b"}}
	samples["SourceView.remote"] = sourceView(remote, "Remote", fetchState, world, at.Add(time.Hour), &diff, facts)
	samples["SourceView.manual"] = sourceView(domain.Source{ID: "s", Revision: 1, Name: "Manual",
		Origin: domain.ManualOrigin(domain.Manual{Items: []domain.ManualItem{{Lineage: "l", Text: "ref"}}})}, "Manual", catalogue.FetchState{}, world, at, nil, ownerFacts{})
	samples["SourceView.unread"] = sourceView(domain.Source{ID: "new", Revision: 1, Name: "New", Origin: domain.ManualOrigin(domain.Manual{})}, "New", catalogue.FetchState{}, world, at, nil, ownerFacts{})

	hosts := map[string]bool{fetch.HostKey("Sub.Provider.example"): true}
	single := listState{MatchSource: domain.FeedSource("single", 2, "Ads", domain.ListFeed{Location: "ref", RefreshEvery: 6 * time.Hour, Holds: domain.SingleHolds()}),
		Fetch: domain.FeedFetch{ETag: "e", CheckedAt: at, WorkedAt: at, UpdatedAt: at.Add(-time.Hour), Outcome: domain.OutcomeUnchanged}}
	catalog := []domain.TagInfo{{Name: "netflix", Domains: 40, Skipped: domain.Skipped{Pattern: 3}}, {Name: "steam", Domains: 12}, {Name: "youtube", Domains: 120, Skipped: domain.Skipped{Pattern: 7, Invalid: 2}}}
	bundle := listState{MatchSource: domain.FeedSource("bundle", 4, "geosite.dat", domain.ListFeed{Location: "ref", RefreshEvery: 24 * time.Hour, Holds: domain.GeoDatHolds(domain.BundleGeoSite, catalog)}),
		Fetch: domain.FeedFetch{CheckedAt: at, WorkedAt: at, UpdatedAt: at, Outcome: domain.OutcomeOK}}
	profile := listState{MatchSource: domain.FeedSource("profile", 1, "Roscom", domain.ListFeed{Location: "ref", RefreshEvery: 24 * time.Hour,
		Holds: domain.ProfileHeld(domain.ProfileHolds{Name: "RoscomVPN", Order: [3]domain.ProfileAction{domain.ActionBlock, domain.ActionProxy, domain.ActionDirect}, Default: domain.ActionProxy})}),
		Fetch: domain.FeedFetch{CheckedAt: at, WorkedAt: at.Add(-time.Hour), UpdatedAt: at.Add(-time.Hour), Failures: 1, Failure: string(rulelist.FailMissingTag), RetryAfter: at.Add(time.Hour),
			Outcome: domain.OutcomeFailed, MissingTags: []string{"geosite:twitch-ads"}}}
	entries := func(digest string, domains ...string) domain.EntrySet {
		return domain.EntrySet{Digest: digest, Domains: domains, Skipped: domain.Skipped{Pattern: 2}}
	}
	stored := map[domain.SliceRef]domain.Slice{
		{Source: "single"}:                          {Entries: domain.EntrySet{Digest: "d", Domains: []string{"domain:a.example"}, IPs: []string{"203.0.113.0/24"}, Skipped: domain.Skipped{IPv6: 1, Pattern: 1, Invalid: 1}}, UpdatedAt: at.Add(-time.Hour)},
		{Source: "bundle", Slice: "netflix"}:        {Entries: entries("n", "domain:netflix.com"), UpdatedAt: at.Add(-24 * time.Hour)},
		{Source: "bundle", Slice: "youtube"}:        {Entries: entries("y", "domain:youtube.com"), UpdatedAt: at.Add(-24 * time.Hour), Failure: string(rulelist.FailMissingTag)},
		{Source: "bundle", Slice: "gone"}:           {Entries: entries("g", "domain:gone.example")},
		{Source: "profile", Slice: "block:domains"}: {Entries: entries("p", "domain:ads.example", "domain:torrent.example"), UpdatedAt: at},
		{Source: "profile", Slice: "proxy:ips"}:     {Entries: domain.EntrySet{Digest: "q", IPs: []string{"198.51.100.0/24"}}, UpdatedAt: at, Failure: string(rulelist.FailMissingUpstream)},
	}
	samples["MatchSourceView.single"] = listView(single, domain.NewSecret("https://raw.githubusercontent.com/org/repo/main/ads.txt"), hosts, stored, world)
	samples["MatchSourceView.bundle"] = listView(bundle, domain.NewSecret("https://cdn.example/geosite.dat?key=secret"), hosts, stored, world)
	samples["MatchSourceView.profile"] = listView(profile, domain.NewSecret("https://sub.provider.example/routing/TOKEN.json"), hosts, stored, world)
	_, held, _ := bundle.feedHolds().GeoDat()
	samples["CatalogView.bundle"] = catalogView(bundle, held, stored)
	inspect := func(found rulelist.Inspection) ListInspection {
		out := ListInspection{Kind: "inspection"}
		inspected(&out, found)
		return out
	}
	samples["ListInspection.single"] = inspect(rulelist.Inspection{Format: rulelist.FormatSingle, Entries: rulelist.Counts{Domains: 2, IPs: 1, Skipped: domain.Skipped{IPv6: 1}}})
	samples["ListInspection.geosite"] = inspect(rulelist.Inspection{Format: rulelist.FormatGeoSite,
		Tags: []rulelist.TagInfo{{Name: "netflix", Domains: 40, Skipped: domain.Skipped{Pattern: 3}}, {Name: "youtube", Domains: 120, Skipped: domain.Skipped{Pattern: 7, Invalid: 2}}}})
	samples["ListInspection.geoip"] = inspect(rulelist.Inspection{Format: rulelist.FormatGeoIP,
		Tags: []rulelist.TagInfo{{Name: "cn", IPs: 8000, Skipped: domain.Skipped{IPv6: 1190, Invalid: 10}}, {Name: "telegram", IPs: 10}}})
	samples["ListInspection.profile"] = inspect(rulelist.Inspection{Format: rulelist.FormatProfile, Profile: &rulelist.ProfileInspection{
		Name: "RoscomVPN", DefaultExit: domain.ActionProxy, RouteOrder: "block-proxy-direct", DomainStrategy: "IPIfNonMatch",
		Fingerprint: "5f2b0c3a9d6e4f1b8a7c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d1e2f3a", Ignored: []string{"DnsHosts", "FakeDNS", "UseChunkFiles"},
		Buckets: []rulelist.BucketInfo{
			{Bucket: domain.BlockSites, Entries: rulelist.Counts{Domains: 743, Skipped: domain.Skipped{Pattern: 12}}},
			{Bucket: domain.ProxySites, Entries: rulelist.Counts{Domains: 1210, Skipped: domain.Skipped{Pattern: 3}}, Missing: []string{"geosite:twitch-ads"}},
			{Bucket: domain.DirectSites, Entries: rulelist.Counts{Domains: 50211, Skipped: domain.Skipped{Pattern: 38, Invalid: 2}}},
			{Bucket: domain.DirectIP, Entries: rulelist.Counts{IPs: 9012, Skipped: domain.Skipped{IPv6: 18}}},
		}}})
	storedID := domain.MatchSourceID("bundle")
	samples["ListInspection.stored"] = func() ListInspection {
		out := inspect(rulelist.Inspection{Format: rulelist.FormatGeoSite, Tags: []rulelist.TagInfo{{Name: "netflix", Domains: 40}}})
		out.ExistingSourceID = &storedID
		return out
	}()
	samples["ListInspection.existing"] = ListInspection{Kind: "existing", ExistingSourceID: &storedID, Name: "geosite.dat", Holds: ptr(holdsDTO(bundle.feedHolds()))}
	samples["ListText.manual"] = ListText{Revision: 2, Text: "video.example\n"}
	samples["ListURL.feed"] = ListURL{Revision: 2, URL: "https://lists.example/ads.txt?token=secret"}
	samples["SourceText.manual"] = SourceText{Text: "trojan://secret@a.example.net:443?sni=a.example.net#A"}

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
	pub := r.app.published.Load()
	draft := &MatchDraftDTO{Rules: []MatchDraftRuleDTO{{ID: "r-new", Inline: []string{"video.example", "not an entry", "10.0.0.1"}, Refs: []SliceRefDTO{{Source: "streaming"}, {Source: "nowhere"}}},
		{Inline: []string{"203.0.113.0/24"}, Refs: []SliceRefDTO{}}}}
	for name, c := range map[string]struct {
		query string
		draft *MatchDraftDTO
	}{"domain": {"www.video.example", draft}, "ipv4": {"203.0.113.7", draft}, "none": {"nothing.example", nil}, "inline": {"tracker.example", nil}} {
		dest, fault := rulelist.ParseDestination(c.query)
		if fault != 0 {
			t.Fatalf("%s: %v", c.query, fault)
		}
		samples["MatchResponse."+name] = matchOf(dest, c.draft, pub.lists, pub.slices, pub.world.routes)
	}

	up := domain.Serving(present.Ref)
	samples["SwitchEvent.down"] = switchEvent(domain.Switch{ID: "e1", Owner: domain.SlotOwner("serving"), Slots: []domain.SlotID{"serving"}, Intent: 1, From: domain.Closed(domain.Unselected), To: up, Reason: domain.InitialSelection, RequestedAt: at})
	samples["SwitchEvent.group"] = switchEvent(domain.Switch{ID: "e3", Owner: domain.GroupOwner("mine"), Slots: []domain.SlotID{"serving", "other"}, Intent: 2, From: up, To: domain.Serving(ref("b")), Reason: domain.ImprovementMove, RequestedAt: at, AppliedAt: &at})
	samples["SwitchEvent.builtin"] = switchEvent(domain.Switch{ID: "e6", Owner: domain.AllOwner(), Slots: []domain.SlotID{"split"}, Intent: 3, From: domain.Serving(ref("b")), To: up, Reason: domain.FailureMove, RequestedAt: at, AppliedAt: &at, AllowUntil: at.Add(30 * time.Second)})
	samples["SwitchEvent.rule"] = switchEvent(domain.Switch{ID: "e7", Owner: domain.RuleOwner("split", "r-ads"), Slots: []domain.SlotID{"split"}, Intent: 2, From: up, To: domain.Blocked(), Reason: domain.ExitChanged, RequestedAt: at})
	samples["SwitchEvent.source"] = switchEvent(domain.Switch{ID: "e4", Owner: domain.SourceOwner("s"), Slots: []domain.SlotID{"source"}, Intent: 1, From: domain.Direct(), To: up, Reason: domain.ExitChanged, RequestedAt: at})
	samples["SwitchEvent.up"] = switchEvent(domain.Switch{ID: "e2", Owner: domain.SlotOwner("serving"), Slots: []domain.SlotID{"serving"}, Intent: 2, From: up, To: domain.Closed(domain.ConfirmedDead), Reason: domain.FailureMove, RequestedAt: at, AppliedAt: &at, AllowUntil: at,
		Evidence: []domain.EvidenceSummary{{Server: present.Ref, Kind: domain.ActiveProbe, Verdict: domain.Failed, Target: "t1", Round: 1, At: at, NewConn: ms(10), Ping: ms(5)}}})
	samples["ReplacedEvent.moved"] = ReplacedEvent{Source: "s", Server: "a", Label: "Deutschland", PreviousLabel: "Germany", At: at}
	samples["ProbeResult.ok"] = ProbeResult{Lineage: "a", Verdict: "succeeded", PingMs: millis(ms(5)), NewConnectionMs: millis(ms(9)), At: at}
	samples["ProbeResult.failed"] = ProbeResult{Lineage: "a", Verdict: "failed", At: at}
	samples["SettingsView.defaults"] = SettingsView{Settings: DefaultSettings(), Revision: 1}
	cpu, coreCPU, rss, coreRSS, uptime, mem, free := 1.4, 0.3, uint64(37_548_032), uint64(28_413_952), uint64(18_240), uint64(3_221_225_472), uint64(12_456_789_012)
	storage := StorageResources{StateDBBytes: 5_749_728, MetricsDBBytes: 1_922_136, DataDirBytes: 81_920_000, DiskFreeBytes: &free}
	samples["ResourcesView.running"] = ResourcesView{Daemon: ProcessResources{Running: true, CPUPercent: &cpu, RSSBytes: &rss, UptimeSeconds: &uptime},
		Core: ProcessResources{Running: true, CPUPercent: &coreCPU, RSSBytes: &coreRSS, UptimeSeconds: &uptime}, Host: HostResources{CPUs: 4, MemTotalBytes: &mem}, Storage: storage}
	samples["RecordingView.idle"] = emptyRecording("idle")
	samples["RecordingView.active"] = recordingSample(at)
	samples["CloseFlowsView"] = CloseFlowsView{TCPClosed: 3, TCPSkipped: 1, TCPSupported: true}
	samples["ResourcesView.first"] = ResourcesView{Daemon: ProcessResources{Running: true}, Host: HostResources{CPUs: 1}, Storage: StorageResources{DataDirBytes: 4096}}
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
	samples["ChangeEvent.list"] = ChangeEvent{ID: "4", At: at, Revision: 1, Kind: "list"}
	samples["ChangeEvent.route"] = ChangeEvent{ID: "6", At: at, Revision: 1, Kind: "route"}
	samples["ChangeEvent.builtIn"] = ChangeEvent{ID: "5", At: at, Revision: 1, Kind: "builtIn"}

	dims := map[domain.LineageID]dimension{"a": {Source: "s", Country: "DE"}}
	series := metrics.Series{Buckets: []metrics.Bucket{{Start: at, Lineage: "a", Target: "t1", Purpose: domain.Heartbeat, Attempts: 4, Successes: 4, PingMedian: ms(100), PingP95: ms(140), PingSamples: 4}}, CoveredUntil: at}
	onPresent.AppliedAt = &at
	week := usageOf([]domain.Switch{onPresent}, shown(onPresent), at.Add(time.Minute))
	samples["AnalyticsReport.one"], _ = analyticsReport(series, dims, eventCounts{}, week, AnalyticsQuery{From: at, To: at.Add(5 * time.Minute), Bucket: 5 * time.Minute})
	failovers := eventCounts{ForcedSwitchAways: map[eventKey[domain.LineageID]]uint64{{at.UnixMilli(), "a"}: 2}}
	samples["SourceReport.week"], _ = sourceReport(dims, failovers, week, AnalyticsQuery{From: at, To: at.Add(15 * time.Minute), Bucket: 15 * time.Minute})

	samples["SlotUnifi.unknown"] = SlotUnifi{Routes: []PolicyRouteDTO{}, Name: "Client", Interface: "pxa1", Client: "none"}
	samples["VpnClients.unknown"] = vpnClientsDTO()
	samples["VpnClients.known"] = VpnClients{Known: true, Limit: 8, Foreign: []ForeignClientDTO{{Routes: []PolicyRouteDTO{}, ID: "n", Name: "Theirs", Enabled: true}}}

	samples["SlotInput.group"] = SlotInputDTO{Ingress: ingressInput{IngressDTO: IngressDTO{Kind: "vpnClient"}}, Name: "S", Exit: ExitDTO{Kind: "group", Group: "mine"}}
	samples["SlotInput.server"] = SlotInputDTO{Ingress: ingressInput{IngressDTO: IngressDTO{Kind: "vpnClient"}}, Name: "S", Exit: ExitDTO{Kind: "server", Server: "a"}}
	samples["SlotInput.source"] = SlotInputDTO{Ingress: ingressInput{IngressDTO: IngressDTO{Kind: "vpnClient"}}, Name: "S", Exit: ExitDTO{Kind: "source", Source: "s"}}
	samples["SlotInput.route"] = SlotInputDTO{Ingress: ingressInput{IngressDTO: IngressDTO{Kind: "vpnClient"}}, Name: "S", Exit: ExitDTO{Kind: "route", Route: "sr-split"}}
	samples["SlotInput.direct"] = SlotInputDTO{Ingress: ingressInput{IngressDTO: IngressDTO{Kind: "vpnClient"}}, Name: "S", Exit: ExitDTO{Kind: "direct"}}
	samples["SlotInput.block"] = SlotInputDTO{Ingress: ingressInput{IngressDTO: IngressDTO{Kind: "vpnClient"}}, Name: "S", Exit: ExitDTO{Kind: "block"}}
	samples["SlotInput.all"] = SlotInputDTO{Ingress: ingressInput{IngressDTO: IngressDTO{Kind: "vpnClient"}}, Name: "S", Exit: ExitDTO{Kind: "all"}}
	samples["RouteInput.rules"] = RouteInputDTO{Name: "Home", Default: ExitDTO{Kind: "direct"}, Rules: []RouteRuleInputDTO{
		{ID: "r1", Inline: []string{}, Refs: []SliceRefDTO{{Source: "streaming"}}, Exit: ExitDTO{Kind: "group", Group: "mine"}},
		{Inline: []string{"Tracker.Example", "192.0.2.0/24"}, Refs: []SliceRefDTO{{Source: "bundle", Slice: "netflix"}, {Source: "bundle", Slice: "youtube"}}, Exit: ExitDTO{Kind: "all"}},
		{Inline: []string{}, Refs: []SliceRefDTO{{Source: "profile", Slice: "proxy:domains"}, {Source: "profile", Slice: "block:ips"}}, Exit: ExitDTO{Kind: "block"}}}}
	text, newURL, every, paused := "video.example\n", "https://lists.example/ads.txt", 21600.0, true
	samples["MatchSourceInput.manual"] = MatchSourceInputDTO{Kind: "manual", Name: "L", Text: &text}
	samples["MatchSourceInput.keepText"] = MatchSourceInputDTO{Kind: "manual", Name: "L"}
	samples["MatchSourceInput.feed"] = MatchSourceInputDTO{Kind: "feed", Name: "Ads", URL: &newURL, RefreshEverySeconds: &every}
	samples["MatchSourceInput.keepURL"] = MatchSourceInputDTO{Kind: "feed", Name: "Ads", Paused: &paused}
	samples["MatchInput.draft"] = MatchInputDTO{Query: "www.video.example", Draft: &MatchDraftDTO{Rules: []MatchDraftRuleDTO{{ID: "r1", Inline: []string{"video.example"}, Refs: []SliceRefDTO{{Source: "streaming"}}}}}}
	samples["GroupInput.rule"] = GroupInputDTO{Name: "G", Members: MembersDTO{Sources: AmongDTO[domain.SourceID]{Values: []domain.SourceID{"s"}}, Countries: AmongDTO[string]{Not: true, Values: []string{"DE"}},
		Protocols: AmongDTO[string]{Values: []string{"vless"}}, Include: "a", Exclude: "b", Box: boxDTO(domain.BoxUnticked)}, Ticked: []domain.LineageID{"a"}}
	samples["GroupInput.list"] = GroupInputDTO{Name: "G", Members: MembersDTO{Sources: AmongDTO[domain.SourceID]{Values: []domain.SourceID{}}, Countries: AmongDTO[string]{Values: []string{}},
		Protocols: AmongDTO[string]{Values: []string{}}, Box: boxDTO(domain.BoxTicked)}, Ticked: []domain.LineageID{"a", "b"}}
	samples["GroupInput.none"] = GroupInputDTO{Name: "G", Members: MembersDTO{Sources: AmongDTO[domain.SourceID]{Values: []domain.SourceID{"s"}}, Countries: AmongDTO[string]{Values: []string{}},
		Protocols: AmongDTO[string]{Values: []string{}}}, Ticked: []domain.LineageID{}}
	samples["UpdatePreferences.both"] = UpdatePreferencesDTO{CheckForUpdates: ptr(true), ReleaseCandidates: ptr(true)}
	samples["UpdatePreferences.neither"] = UpdatePreferencesDTO{CheckForUpdates: ptr(false), ReleaseCandidates: ptr(false)}
	living := "Living room"
	samples["SlotEdit.rename"] = SlotEditDTO{Kind: "rename", Name: &living}
	samples["SlotEdit.setExitPermanent"] = SlotEditDTO{Kind: "setExit", Exit: &ExitDTO{Kind: "group", Group: "mine"}, Duration: &HoldDTO{}}
	samples["SlotEdit.setExitTimed"] = SlotEditDTO{Kind: "setExit", Exit: &ExitDTO{Kind: "server", Server: "a"}, Duration: &HoldDTO{Seconds: 3600}}
	samples["SlotEdit.keep"] = SlotEditDTO{Kind: "keep"}
	samples["SlotEdit.revertNow"] = SlotEditDTO{Kind: "revertNow"}

	refusalSamples(t, samples)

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
	for _, route := range timed.Routes {
		samples["RouteView.reverting"] = route
	}
	smartDNSSamples(t, samples)
	multiBridgeSamples(t, samples)
	return samples
}

// refusalSamples are the bodies of refusals that say more than a reason, one of each part the page reads.
func refusalSamples(t *testing.T, samples map[string]any) {
	t.Helper()
	body := func(err error) json.RawMessage {
		var refusal *CommandError
		if !errors.As(err, &refusal) {
			t.Fatal(err)
		}
		return refusal.answer().Body
	}
	used := []Reference{{Slot: "serving"}, {Route: "sr-split"}, {Route: "sr-split", Rule: "ads"}, {Slot: "direct", Revert: true}}
	samples["ErrorBody.stale"] = body(stale(3))
	samples["ErrorBody.replacementImpact"] = body(&CommandError{Kind: KindConflict, Reason: RefusedReplacementImpact, UsedBy: usageRefs(used), Confirmation: "Rg3ZpMpjubz9Ls5ABA6vNa1H",
		Message: "The new URL lists no server for Serving. Confirm to change it anyway."})
	samples["ErrorBody.fetchFailed"] = body(fetchFailed("http_404"))
	samples["ErrorBody.duplicateUrl"] = json.RawMessage(duplicateRefused(ExistingSource{ID: "feed", Name: "Ad feed"}).Body)
	samples["ErrorBody.badLine"] = json.RawMessage(entriesRefused(rulelist.LineError{Line: 2, Fault: rulelist.Private}).Body)
	samples["ErrorBody.badEntry"] = body(&CommandError{Kind: KindValidation, Reason: RefusedBadEntry, Message: "10.0.0.1 is no public range.",
		Rule: &RuleFault{Index: 1, Entry: &EntryFault{Index: 0, Entry: "10.0.0.1", Fault: faultNames[rulelist.Private]}}})
	missing := fetchRefusal(rulelist.FailMissingTag, []string{"netflix"})
	missing.Rule, missing.Ref = &RuleFault{Index: 0}, &SliceRefDTO{Source: "bundle", Slice: "netflix"}
	samples["ErrorBody.missingTag"] = body(missing)
}

func smartDNSSamples(t *testing.T, samples map[string]any) {
	t.Helper()
	smart := newSmartRig(t)
	smart.addSmartDNS()
	slot := smart.readySmartDNS(gateway.SmartDNSBridgeStatus{IPv6NAT: true, IPv6Redirect: true})
	in := ingressInput{IngressDTO: slot.Ingress}
	samples["SlotInput.smartDns"] = SlotInputDTO{Ingress: in, Name: slot.Name, Exit: slot.Exit}
	samples["SlotEdit.smartDns"] = SlotEditDTO{Kind: "setIngress", Ingress: &in}
	samples["SlotView.smartDns"] = slot

	smart.applyRead("feed", smart.singleRead("203.0.113.0/24"))
	samples["SlotView.smartDnsIPOnly"] = smart.readySmartDNS(gateway.SmartDNSBridgeStatus{IPv6NAT: true})

	mirror := domain.RouteRule{ID: "cdn", Inline: []string{"full:cdn.example"}, Exit: domain.DirectExit()}
	if err := smart.saveRoute("policy", "Policy", domain.BlockExit(), nil, mirror); err != nil {
		t.Fatal(err)
	}
	smart.settle()
	samples["SlotView.smartDnsMirror"] = smart.readySmartDNS(gateway.SmartDNSBridgeStatus{IPv6NAT: true, IPv6Redirect: true, IPv6Blocked: true})

	smart.setExit("dns", domain.DirectExit())
	smart.settle()
	samples["SlotView.smartDnsDirect"] = smart.readySmartDNS(gateway.SmartDNSBridgeStatus{})

	smart.seed(lineage(t, "de", "servers", "DE", "198.51.100.10"))
	smart.setExit("dns", domain.ServerExit("de"))
	smart.frame(domain.WANUp, smart.probe("de", domain.Succeeded, 10))
	server := smart.readySmartDNS(gateway.SmartDNSBridgeStatus{IPv6Blocked: true})
	samples["SlotInput.smartDnsServer"] = SlotInputDTO{Ingress: in, Name: server.Name, Exit: server.Exit}
	samples["SlotView.smartDnsServer"] = server
}

func multiBridgeSamples(t *testing.T, samples map[string]any) {
	t.Helper()
	r := newSmartRig(t)
	r.c.lans = append(r.c.lans, LANView{Name: "br20", Address: "192.168.20.1", Prefix: "192.168.20.0/24", IPv6: true, ExternalDNS: "1.1.1.1,8.8.8.8"},
		LANView{Name: "br30", Address: "192.168.30.1", Prefix: "192.168.30.0/24"}, LANView{Name: "br40", Address: "192.168.40.1", Prefix: "192.168.40.0/24"})
	for _, sample := range []struct {
		id     domain.SlotID
		config string
		exit   domain.Exit
	}{
		{"proxyMulti", deskProxy, domain.DirectExit()},
		{"smartDnsMulti", smartIngress, domain.RouteExit("policy")},
		{"smartDnsWhole", strings.Replace(smartIngress, `[]`, `["192.168.40.9/32"],"whole":["br30"]`, 1), domain.RouteExit("policy")},
	} {
		bridges := `["br0","br20"]`
		if sample.id == "smartDnsWhole" {
			bridges = `["br30","br40"]`
		}
		config := strings.Replace(sample.config, `["br0"]`, bridges, 1)
		var in ingressInput
		if err := json.Unmarshal([]byte(config), &in); err != nil {
			t.Fatal(err)
		}
		name := string(sample.id)
		slot := slotAnswered(t, r.putSlotBody(sample.id, "sample-"+name, creates, smartBody(name, sample.exit, config)))
		samples["SlotInput."+name] = SlotInputDTO{Ingress: in, Name: name, Exit: slot.Exit}
		samples["SlotEdit."+name] = SlotEditDTO{Kind: "setIngress", Ingress: &in}
		target := r.targetOf(sample.id)
		report := appliedReport(target)
		report.NetworkEstablished = true
		home, work := target.Bridges[0], target.Bridges[1]
		if slot.SmartDNS == nil {
			report.ListenerBridges = []gateway.ListenerBridgeStatus{
				{Bridge: home.Bridge, Addresses: home.Addresses, Ready: true},
				{Bridge: work.Bridge, Addresses: work.Addresses, ErrorCode: gateway.ErrorCodePortBusy},
			}
		} else {
			report.SmartDNS = &gateway.SmartDNSStatus{DNSEnabled: true, IPEnabled: true, DNSReady: true, ProxyReady: true, IPv6NAT: true,
				Bridges: []gateway.SmartDNSBridgeStatus{
					{Bridge: home.Bridge, Addresses: home.Addresses, DNSReady: true, ProxyReady: true, IPv6Bridge: true, IPv6NAT: true,
						IPv6Redirect: true},
					{Bridge: work.Bridge, Addresses: work.Addresses, IPv6Bridge: true, IPv6NAT: true, ContentFiltering: true,
						ErrorCode: gateway.ErrorCodeSmartDNSRouting},
				}}
		}
		if err := r.c.applyReport(t.Context(), gateway.Report{Slots: []gateway.SlotReport{report}}); err != nil {
			t.Fatal(err)
		}
		samples["SlotView."+name] = r.slotViewOf(sample.id)
	}
}

// names are a name table's words in its constants' order, each once.
func names[K cmp.Ordered](m map[K]string) []string {
	var out []string
	for _, k := range slices.Sorted(maps.Keys(m)) {
		if !slices.Contains(out, m[k]) {
			out = append(out, m[k])
		}
	}
	return out
}

// constsOf reads the values of every constant the package in dir declares with the named type, in
// its source's order, so a new code reaches the page's word tables without a list to keep.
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

// wireEnums are the codes Go sends, each enum in the order Go declares it, which the page's filters keep.
func wireEnums(t *testing.T) map[string][]string {
	t.Helper()
	failures := append(constsOf(t, "../fetch", "FailureCode"), constsOf(t, "../rulelist", "fetch.FailureCode")...)
	sliceFailures := []string{string(rulelist.FailMissingTag), string(rulelist.FailMissingUpstream), string(fetch.FailNoUsableEntries), string(fetch.FailTooManyEntries)}
	return map[string][]string{"DownReason": names(downNames), "SwitchReason": names(reasonNames), "SignalKind": names(kindNames),
		"Verdict": names(verdictNames), "RuntimePhase": names(phaseNames), "UDPState": names(udpNames), "CountrySource": names(countrySources),
		"FailureCode": failures, "SliceFailureCode": sliceFailures, "DiagnosticCode": constsOf(t, "../catalogue", "DiagnosticCode"), "EntryFault": names(faultNames),
		"RefusalReason": constsOf(t, ".", "Reason"), "StorageFault": constsOf(t, ".", "StorageFault"),
		"UpdateOutcome": constsOf(t, ".", "UpdateOutcome"), "UpdateReason": constsOf(t, ".", "UpdateReason"), "CheckFailure": constsOf(t, ".", "CheckFailure")}
}

// wireLimits are the caps Go enforces that the page and web/tests/e2e/fake-daemon.mjs keep to.
func wireLimits() map[string]any {
	holds := make([]int64, len(Holds))
	for i, d := range Holds {
		holds[i] = int64(d / time.Second)
	}
	return map[string]any{
		"maxNameLength": domain.MaxNameLength, "maxListeners": domain.MaxListeners,
		"maxRules": domain.MaxRules, "maxInlineEntries": domain.MaxInline, "maxInlineBytes": domain.MaxInlineBytes, "maxRefs": domain.MaxRefs,
		"maxTotalRuleEntries": MaxTotalRuleEntries, "maxTotalRuleBytes": MaxTotalRuleBytes,
		"maxRuleEntries": rulelist.MaxEntries, "maxManualRuleBytes": rulelist.MaxManualBytes,
		"minRefreshSeconds": int64(fetch.MinRefresh / time.Second), "maxRefreshSeconds": int64(fetch.MaxRefresh / time.Second),
		"holdSeconds": holds, "minRetentionDays": MinRetentionDays, "maxRetentionDays": MaxRetentionDays, "maxServerPage": maxPage,
	}
}

// sortedEnums is what enums.json holds, so moving a constant leaves it alone.
func sortedEnums(enums map[string][]string) map[string][]string {
	out := make(map[string][]string, len(enums))
	for name, values := range enums {
		out[name] = slices.Sorted(slices.Values(values))
	}
	return out
}

// handReviewed are api/update's enums. A tab left open over an update rejects a value it doesn't know
// (docs/release.md#compatibility-contract), so schema.ts types them by hand, and a new one fails
// wire.test.ts until someone has weighed that. api/session has no enum or limit.
var handReviewed = []string{"UpdateOutcome", "UpdateReason", "CheckFailure"}

// wireEnumsModule is web/src/lib/wire-enums.ts, which schema.ts builds its schemas from. Each limit is a
// constant of its own, since one read off an `as const` object keeps its literal type where a const's widens.
func wireEnumsModule(t *testing.T, enums map[string][]string, limits map[string]any) []byte {
	t.Helper()
	encoded := func(value any, prefix string) []byte {
		body, err := json.MarshalIndent(value, prefix, "  ")
		if err != nil {
			t.Fatal(err)
		}
		return body
	}
	var buf bytes.Buffer
	buf.WriteString("// Generated by go test ./internal/daemon -run TestWireSamples -update. Do not edit by hand.\n\nexport const WIRE_ENUMS = {\n")
	for _, name := range slices.Sorted(maps.Keys(enums)) {
		if !slices.Contains(handReviewed, name) {
			fmt.Fprintf(&buf, "  %s: %s,\n", name, encoded(enums[name], "  "))
		}
	}
	buf.WriteString("} as const\n\n")
	capital := regexp.MustCompile("[A-Z]")
	for _, name := range slices.Sorted(maps.Keys(limits)) {
		suffix := ""
		if _, list := limits[name].([]int64); list {
			suffix = " as const"
		}
		fmt.Fprintf(&buf, "export const %s = %s%s\n", strings.ToUpper(capital.ReplaceAllString(name, "_$0")), encoded(limits[name], ""), suffix)
	}
	return buf.Bytes()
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
// a schema change fail there. It holds wire-enums.ts to Go the same way. -update rewrites them all.
func TestWireSamples(t *testing.T) {
	enums, limits := wireEnums(t), wireLimits()
	want := map[string][]byte{"enums": encodedSample(t, sortedEnums(enums)), "limits": encodedSample(t, limits)}
	module := wireEnumsModule(t, enums, limits)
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
		if err := os.WriteFile(wireModule, module, 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	if got, err := os.ReadFile(wireModule); err != nil {
		t.Errorf("%v. Run go test ./internal/daemon -run TestWireSamples -update", err)
	} else if !bytes.Equal(got, module) {
		t.Errorf("%s is stale. Run go test ./internal/daemon -run TestWireSamples -update.\ncommitted:\n%s\nnow:\n%s", wireModule, got, module)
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
			if _, refused := dto.Ingress.change(false); refused != nil {
				t.Errorf("%s: %s", name, refused.Body)
			}
			back := SlotInputDTO{Ingress: dto.Ingress, Name: intent.Name(), Exit: exitDTO(intent.Exit())}
			if got := encodedSample(t, back); !bytes.Equal(got, body) {
				t.Errorf("%s doesn't round-trip:\n%s\n%s", name, body, got)
			}
		case GatewayInputDTO:
			r := httptest.NewRequest(http.MethodPut, "/api/slots/gateway", nil)
			r.Header.Set("If-Match", `"1"`)
			if _, refused := parsePutGateway(r, body); refused != nil {
				t.Errorf("%s: %s", name, refused.Body)
			}
		case SlotEditDTO:
			var dto SlotEditDTO
			if refused := decode(body, &dto); refused != nil {
				t.Errorf("%s: %s", name, refused.Body)
				continue
			}
			if dto.Kind == "setIngress" {
				req := httptest.NewRequest(http.MethodPut, "/api/slots/desk", nil)
				req.Header.Set("If-Match", `"1"`)
				if _, refused := parsePutSlot(req, body); refused != nil {
					t.Errorf("%s: %s", name, refused.Body)
				}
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
		case RouteInputDTO:
			var dto RouteInputDTO
			if refused := decode(body, &dto); refused != nil {
				t.Errorf("%s: %s", name, refused.Body)
				continue
			}
			def, err := dto.Default.admit()
			if err != nil {
				t.Errorf("%s: %v", name, err)
				continue
			}
			rules, refused := dto.admitRules()
			if refused != nil {
				t.Errorf("%s: %s", name, refused.Body)
				continue
			}
			if _, err := domain.NewRoute("sr", 1, dto.Name, def, rules); err != nil {
				t.Errorf("%s: %v", name, err)
			}
			if got := encodedSample(t, dto); !bytes.Equal(got, body) {
				t.Errorf("%s doesn't round-trip:\n%s\n%s", name, body, got)
			}
		case MatchSourceInputDTO:
			var dto MatchSourceInputDTO
			if refused := decode(body, &dto); refused != nil {
				t.Errorf("%s: %s", name, refused.Body)
				continue
			}
			if dto.URL != nil {
				if _, refused := sourceURL(*dto.URL); refused != nil {
					t.Errorf("%s: %s", name, refused.Body)
				}
			}
			if dto.Text != nil {
				if _, err := rulelist.Parse(*dto.Text, true); err != nil {
					t.Errorf("%s: %v", name, err)
				}
			}
			if got := encodedSample(t, dto); !bytes.Equal(got, body) {
				t.Errorf("%s doesn't round-trip:\n%s\n%s", name, body, got)
			}
		case MatchInputDTO:
			var dto MatchInputDTO
			if refused := decode(body, &dto); refused != nil {
				t.Errorf("%s: %s", name, refused.Body)
				continue
			}
			if got := encodedSample(t, dto); !bytes.Equal(got, body) {
				t.Errorf("%s doesn't round-trip:\n%s\n%s", name, body, got)
			}
		case GroupInputDTO:
			req := httptest.NewRequest(http.MethodPut, "/api/groups/g", nil)
			req.Header.Set("If-Match", `"1"`)
			cmd, refused := parsePutGroup(req, body)
			if refused != nil {
				t.Errorf("%s: %s", name, refused.Body)
				continue
			}
			put := cmd.(PutGroup)
			ticked, err := domain.AdmitTicked(put.Ticked)
			if err != nil {
				t.Errorf("%s: %v", name, err)
				continue
			}
			if got := encodedSample(t, GroupInputDTO{Name: put.Name, Members: membersDTO(put.Members), Ticked: append([]domain.LineageID{}, ticked...)}); !bytes.Equal(got, body) {
				t.Errorf("%s doesn't round-trip:\n%s\n%s", name, body, got)
			}
		case UpdatePreferencesDTO:
			req := httptest.NewRequest(http.MethodPut, "/api/settings/updates", nil)
			req.Header.Set("If-Match", `"1"`)
			cmd, refused := parsePutUpdatePreferences(req, body)
			if refused != nil {
				t.Errorf("%s: %s", name, refused.Body)
				continue
			}
			put := cmd.(PutUpdatePreferences)
			if got := encodedSample(t, UpdatePreferencesDTO{CheckForUpdates: &put.CheckForUpdates, ReleaseCandidates: &put.ReleaseCandidates}); !bytes.Equal(got, body) || put.Expected != 1 {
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
		exitIntent(t, "P", domain.RouteExit("sr")), exitIntent(t, "D", domain.DirectExit()), exitIntent(t, "B", domain.BlockExit())} {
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

// recordingSample uses the session's event and sample handling. The old TCP
// socket shares the new connection's address but contributes no open flow.
func recordingSample(at time.Time) RecordingView {
	q := &gateway.RecordingQueue{Events: make(chan gateway.RecordingEvent, 8)}
	s := &recordingSession{RecordingView: emptyRecording("recording"), queue: q, lastRow: new(uint64), rows: map[recordingKey]*recordingRow{},
		names:  map[string]string{"192.168.1.23": "Living room TV"},
		meters: map[uint64]recordingMeter{}, lanNames: map[lanKey]map[*recordingRow]struct{}{}, pendingLAN: map[lanKey][]gateway.RecordingEvent{}}
	s.TCPDestroyAvailable = true
	s.Generation, s.Scope, s.StartedAt, s.ExpiresAt = "QZKPRHBGVXW4BTJ6", "", &at, ptrTo(at.Add(recordingDuration))
	old := gateway.Flow{Identity: "tcp:old", Slot: "serving", Network: "tcp", Destination: "203.0.113.5:443"}
	s.baseline(&activityRead{sampledAt: at, tcp: true, flows: []gateway.Flow{old}})
	s.event(gateway.RecordingEvent{Slot: "proxy", LAN: true, MeterID: 7, ClientIP: "192.168.1.42", Network: "tcp", Destination: "files.example:443", At: at.Add(time.Second)})
	s.event(gateway.RecordingEvent{Slot: "serving", ClientIP: "192.168.1.23", Network: "tcp", Destination: "video.example:443", OriginalDestination: "203.0.113.5:443",
		Protocol: "tls", Route: "sr-split", Rule: "media", OutboundTag: "o.a.5f2c", At: at.Add(2 * time.Second)})
	s.event(gateway.RecordingEvent{Slot: "serving", Network: "udp", Destination: "198.51.100.53:53", OutboundTag: "direct.2000", At: at.Add(3 * time.Second)})
	var recorder trafficRecorder
	recorder.dns.Store(&smartDNSRecordSink{queue: q})
	for _, block := range []smartdns.BlockEvent{
		{Network: "dns", Domain: "ads.example", RuleID: "r-feed"},
		{Network: "tcp", Domain: "203.0.113.12:8443", RuleID: "r-feed"},
		{Network: "udp", Domain: "203.0.113.12:5353"},
	} {
		block.Slot, block.RouteID, block.ClientIP, block.At = "dns", "policy", netip.MustParseAddr("192.168.1.23"), at.Add(4*time.Second)
		recorder.smartDNSBlock(block)
	}
	s.drain()
	up, down := uint64(1200), uint64(48000)
	s.reconcile(&activityRead{sampledAt: at.Add(4 * time.Second), tcp: true, flows: []gateway.Flow{
		old,
		{Identity: "tcp:new", Slot: "serving", Network: "tcp", Destination: "203.0.113.5:443"},
		{Identity: "lan:proxy:7", MeterID: 7, Slot: "proxy", Network: "tcp", Destination: "files.example:443", Up: &up, Down: &down},
	}})
	return s.snapshot()
}
