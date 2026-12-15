package domain

import (
	"errors"
	"slices"
	"strconv"
	"strings"
	"testing"
)

func ref(source MatchSourceID, slice string) SliceRef { return SliceRef{Source: source, Slice: slice} }

func TestRouteAdmission(t *testing.T) {
	many := func(n int) []RouteRule {
		var rules []RouteRule
		for i := range n {
			id := strconv.Itoa(i)
			rules = append(rules, RouteRule{ID: RuleID(id), Refs: []SliceRef{ref(MatchSourceID(id), "")}, Exit: DirectExit()})
		}
		return rules
	}
	entries := func(n, size int) []string {
		var out []string
		for i := range n {
			out = append(out, "full:"+strings.Repeat("a", size)+strconv.Itoa(i)+".example")
		}
		return out
	}
	for _, c := range []struct {
		name  string
		rules []RouteRule
		ok    bool
		is    error
	}{
		{"none", nil, true, nil},
		{"two in order", []RouteRule{{ID: "b", Refs: []SliceRef{ref("l2", "")}, Exit: GroupExit("g")}, {ID: "a", Inline: []string{"domain:a.example"}, Exit: AllExit()}}, true, nil},
		{"as many as a route takes", many(MaxRules), true, nil},
		{"one too many", many(MaxRules + 1), false, ErrTooManyRules},
		{"one ref twice in a route", []RouteRule{{ID: "a", Refs: []SliceRef{ref("l1", "")}, Exit: DirectExit()}, {ID: "b", Refs: []SliceRef{ref("l1", "")}, Exit: BlockExit()}}, false, ErrRepeatedRef},
		{"two tags of one bundle", []RouteRule{{ID: "a", Refs: []SliceRef{ref("geo", "netflix"), ref("geo", "youtube")}, Exit: DirectExit()}}, true, nil},
		{"two cells of one profile", []RouteRule{{ID: "a", Refs: []SliceRef{ref("p", "proxy:domains")}, Exit: DirectExit()}, {ID: "b", Refs: []SliceRef{ref("p", "proxy:ips"), ref("p", "block:ips")}, Exit: BlockExit()}}, true, nil},
		{"one ID twice", []RouteRule{{ID: "a", Refs: []SliceRef{ref("l1", "")}, Exit: DirectExit()}, {ID: "a", Refs: []SliceRef{ref("l2", "")}, Exit: BlockExit()}}, false, nil},
		{"no ID", []RouteRule{{Refs: []SliceRef{ref("l1", "")}, Exit: DirectExit()}}, false, nil},
		{"an ID no owner key can hold", []RouteRule{{ID: "a/b", Refs: []SliceRef{ref("l1", "")}, Exit: DirectExit()}}, false, nil},
		{"nothing to match", []RouteRule{{ID: "a", Exit: DirectExit()}}, false, ErrEmptyRule},
		{"as many entries as a rule holds", []RouteRule{{ID: "a", Inline: entries(MaxInline, 40), Exit: DirectExit()}}, true, nil},
		{"one entry too many", []RouteRule{{ID: "a", Inline: entries(MaxInline+1, 1), Exit: DirectExit()}}, false, ErrTooManyInline},
		{"entries too long together", []RouteRule{{ID: "a", Inline: entries(MaxInline, 60), Exit: DirectExit()}}, false, ErrTooManyInline},
		{"an entry twice", []RouteRule{{ID: "a", Inline: []string{"domain:a.example", "domain:a.example"}, Exit: DirectExit()}}, false, ErrRepeatedEntry},
		{"no Exit", []RouteRule{{ID: "a", Refs: []SliceRef{ref("l1", "")}}}, false, nil},
	} {
		t.Run(c.name, func(t *testing.T) {
			route, err := NewRoute("sr", 1, "EU", DirectExit(), c.rules)
			if (err == nil) != c.ok || c.is != nil && !errors.Is(err, c.is) {
				t.Fatalf("err = %v", err)
			}
			if c.ok && !slices.EqualFunc(route.Rules, c.rules, func(a, b RouteRule) bool {
				return a.ID == b.ID && slices.Equal(a.Inline, b.Inline) && slices.Equal(a.Refs, b.Refs) && a.Exit == b.Exit
			}) {
				t.Fatalf("rules = %+v", route.Rules)
			}
		})
	}
	var refused RuleError
	if _, err := NewRoute("sr", 1, "EU", DirectExit(), append(many(2), RouteRule{ID: "x", Exit: DirectExit()})); !errors.As(err, &refused) || refused.Index != 2 {
		t.Errorf("the empty rule's refusal = %v", err)
	}
	if _, err := NewRoute("sr", 1, strings.Repeat("a", MaxNameLength), DirectExit(), nil); err != nil {
		t.Errorf("max-length name err = %v", err)
	}
	if _, err := NewRoute("sr", 1, strings.Repeat("a", MaxNameLength+1), DirectExit(), nil); !errors.Is(err, ErrNameTooLong) {
		t.Errorf("too-long name err = %v", err)
	}
	if _, err := NewRoute("sr", 1, "Nested", RouteExit("other"), nil); !errors.Is(err, ErrNestedRoute) {
		t.Errorf("nested default err = %v", err)
	}
	if _, err := NewRoute("sr", 1, "Nested", DirectExit(), []RouteRule{{ID: "a", Refs: []SliceRef{ref("l1", "")}, Exit: RouteExit("other")}}); !errors.Is(err, ErrNestedRoute) {
		t.Errorf("nested rule err = %v", err)
	}
	if intent, err := NewIntent("EU", RouteExit("sr"), nil); err != nil || intent.Exit().Kind() != "route" {
		t.Errorf("route intent = %+v, %v", intent, err)
	}
}

func TestARoutesRulesCantBeChangedBehindIt(t *testing.T) {
	given := []RouteRule{{ID: "a", Inline: []string{"domain:a.example"}, Refs: []SliceRef{ref("l1", "")}, Exit: DirectExit()}}
	route, err := NewRoute("sr", 1, "EU", DirectExit(), given)
	if err != nil {
		t.Fatal(err)
	}
	given[0].Exit, given[0].Inline[0], given[0].Refs[0] = BlockExit(), "domain:b.example", ref("l2", "")
	if r := route.Rules[0]; !r.Exit.Direct() || r.Inline[0] != "domain:a.example" || r.Refs[0] != ref("l1", "") {
		t.Errorf("the route's rule changed under it: %+v", r)
	}
}

func TestAMatchSourceIsExactlyOneArm(t *testing.T) {
	manual := ManualSource("m", 1, "M", "t")
	if text, ok := manual.Text(); !ok || text != "t" {
		t.Errorf("text = %q, %v", text, ok)
	}
	if _, ok := manual.Feed(); ok {
		t.Error("a pasted list reads as a feed")
	}
	feed := FeedSource("f", 1, "F", ListFeed{Location: "ref", Holds: SingleHolds()})
	if f, ok := feed.Feed(); !ok || f.Location != "ref" {
		t.Errorf("feed = %+v, %v", f, ok)
	}
	if _, ok := feed.Text(); ok {
		t.Error("a feed reads as pasted text")
	}
}

func TestAFeedHoldsExactlyOneKind(t *testing.T) {
	catalog := []TagInfo{{Name: "netflix", Domains: 3}}
	if kind, got, ok := GeoDatHolds(BundleGeoIP, catalog).GeoDat(); !ok || kind != BundleGeoIP || !slices.Equal(got, catalog) {
		t.Errorf("bundle = %s %v, %v", kind, got, ok)
	}
	if _, ok := SingleHolds().Profile(); ok {
		t.Error("a single list reads as a profile")
	}
	p := ProfileHolds{Name: "P", Order: [3]ProfileAction{ActionBlock, ActionProxy, ActionDirect}, Default: ActionDirect}
	if got, ok := ProfileHeld(p).Profile(); !ok || got != p {
		t.Errorf("profile = %+v, %v", got, ok)
	}
	if (Holds{}).Kind() != "" {
		t.Error("no holds has a kind")
	}
}

func TestWhatASliceNames(t *testing.T) {
	validTag := func(s string) bool { return s != "" && !strings.ContainsAny(s, ": ") }
	profile := FeedSource("p", 1, "P", ListFeed{Holds: ProfileHeld(ProfileHolds{})})
	bundle := FeedSource("g", 1, "G", ListFeed{Holds: GeoDatHolds(BundleGeoSite, nil)})
	single := FeedSource("s", 1, "S", ListFeed{Holds: SingleHolds()})
	manual := ManualSource("m", 1, "M", "x")
	for _, c := range []struct {
		source MatchSource
		slice  string
		want   bool
	}{
		{manual, "", true}, {manual, "x", false}, {single, "", true}, {single, "x", false},
		{bundle, "netflix", true}, {bundle, "", false}, {bundle, "proxy:ips", false},
		{profile, "proxy", false}, {profile, "block", false}, {profile, "block:domains", true}, {profile, "proxy:hosts", false}, {profile, "", false}, {profile, "netflix", false},
	} {
		if got := c.source.ValidSlice(c.slice, validTag); got != c.want {
			t.Errorf("%s holds %q: %v", c.source.ID, c.slice, got)
		}
	}
	if b, ok := BucketOfCell("direct:ips"); !ok || b != DirectIP || b.Cell() != "direct:ips" {
		t.Errorf("direct:ips is %s, %v", b, ok)
	}
}

func TestSmartDNSKinds(t *testing.T) {
	name, subnet := ref("names", ""), ref("networks", "")
	lists := map[SliceRef]Slice{
		name:   {Entries: EntrySet{Domains: []string{"full:example.net"}}},
		subnet: {Entries: EntrySet{IPs: []string{"203.0.113.0/24"}}},
	}
	direct, block, server := DirectExit(), BlockExit(), ServerExit("de")
	directIP := RouteRule{Exit: direct, Refs: []SliceRef{subnet}}
	directName := RouteRule{Exit: direct, Refs: []SliceRef{name}}
	for _, c := range []struct {
		name    string
		def     Exit
		rules   []RouteRule
		dns, ip bool
	}{
		{"empty", direct, nil, false, false},
		{"unresolved", direct, []RouteRule{{Exit: block, Refs: []SliceRef{ref("missing", "")}}}, false, false},
		{"Direct IP only", direct, []RouteRule{directIP}, false, false},
		{"Direct domain and IP", direct, []RouteRule{directName, directIP}, true, false},
		{"suffix", direct, []RouteRule{{Exit: server, Inline: []string{"domain:example.org"}}}, true, false},
		{"host", direct, []RouteRule{{Exit: block, Inline: []string{"203.0.113.1/32"}}}, false, true},
		{"mixed rule", direct, []RouteRule{{Exit: server, Inline: []string{"full:example.org"}, Refs: []SliceRef{subnet}}}, true, true},
		{"Direct before Block IP", direct, []RouteRule{directName, {Exit: block, Refs: []SliceRef{subnet}}}, true, true},
		{"Block default", block, nil, false, true},
		{"server default", server, []RouteRule{directName}, true, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			r := Route{Default: c.def, Rules: c.rules}
			if dns, ip := r.SmartDNSKinds(lists); dns != c.dns || ip != c.ip {
				t.Errorf("got DNS=%v IP=%v, want DNS=%v IP=%v", dns, ip, c.dns, c.ip)
			}
		})
	}
}
