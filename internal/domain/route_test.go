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
	domains, ips, empty := ref("a", ""), ref("b", ""), ref("c", "")
	names := map[SliceRef]Slice{
		domains: {Entries: EntrySet{Domains: []string{"full:example.net"}}},
		empty:   {},
	}
	networks := map[SliceRef]Slice{ips: {Entries: EntrySet{IPs: []string{"203.0.113.0/24"}}}}
	for _, c := range []struct {
		name                 string
		def                  Exit
		rules                []RouteRule
		direct, domains, ips bool
	}{
		{"empty route", DirectExit(), nil, true, false, false},
		{"empty and unresolved", DirectExit(), []RouteRule{{Refs: []SliceRef{empty, ref("missing", "")}}}, true, false, false},
		{"suffix", DirectExit(), []RouteRule{{Inline: []string{"domain:example.org"}}}, true, true, false},
		{"host", DirectExit(), []RouteRule{{Inline: []string{"203.0.113.1/32"}}}, true, false, true},
		{"domain list", DirectExit(), []RouteRule{{Refs: []SliceRef{domains}}}, true, true, false},
		{"IP list", DirectExit(), []RouteRule{{Refs: []SliceRef{ips}}}, true, false, true},
		{"mixed rule", DirectExit(), []RouteRule{{Inline: []string{"full:example.org"}, Refs: []SliceRef{ips}}}, true, true, true},
		{"mixed lists", BlockExit(), []RouteRule{{Refs: []SliceRef{domains}}, {Refs: []SliceRef{ips}}}, false, true, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			r := Route{Default: c.def, Rules: c.rules}
			direct, domains, ips := r.SmartDNSKinds(names, networks)
			if direct != c.direct || domains != c.domains || ips != c.ips {
				t.Errorf("got %v, %v, %v, want %v, %v, %v", direct, domains, ips, c.direct, c.domains, c.ips)
			}
		})
	}
}

func TestSmartDNSCompatible(t *testing.T) {
	const ip = "203.0.113.1/32"
	for _, c := range []struct {
		def    Exit
		inline []string
		ok     bool
	}{
		{DirectExit(), nil, false},
		{DirectExit(), []string{"domain:example.org"}, true},
		{DirectExit(), []string{ip}, true},
		{DirectExit(), []string{ip, "full:example.org"}, true},
		{BlockExit(), []string{"domain:example.org", ip}, false},
		{AllExit(), []string{"full:example.org"}, false},
		{ServerExit("de"), []string{ip}, false},
	} {
		r := Route{Default: c.def}
		if c.inline != nil {
			r.Rules = []RouteRule{{Inline: c.inline}}
		}
		if ok := r.SmartDNSCompatible(); ok != c.ok {
			t.Errorf("default %s, %v: got %v, want %v", c.def.Kind(), c.inline, ok, c.ok)
		}
	}
	a, b := ref("a", ""), ref("b", "")
	r := Route{Default: DirectExit(), Rules: []RouteRule{{Refs: []SliceRef{a}}, {Refs: []SliceRef{b}}}}
	all := map[SliceRef]Slice{a: {}, ref("unrelated", ""): {Entries: EntrySet{Domains: []string{"domain:example.org"}}}}
	if r.SmartDNSCompatible(all) {
		t.Fatal("empty and unresolved lists qualified")
	}
	all[a] = Slice{Entries: EntrySet{IPs: []string{ip}}}
	if !r.SmartDNSCompatible(all) {
		t.Fatal("IP list missed")
	}
	all[b] = Slice{Entries: EntrySet{Domains: []string{"full:example.net"}}}
	if !r.SmartDNSCompatible(all) {
		t.Fatal("mixed lists missed")
	}
}

func TestSmartDNSMixedPrecedence(t *testing.T) {
	name, subnet := ref("feed", "direct:domains"), ref("feed", "block:ips")
	names := map[SliceRef]Slice{name: {Entries: EntrySet{Domains: []string{"full:cdn.example"}}}}
	networks := map[SliceRef]Slice{subnet: {Entries: EntrySet{IPs: []string{"203.0.113.0/24"}}}}
	domain := func(exit Exit) RouteRule { return RouteRule{Exit: exit, Inline: []string{"domain:example.org"}} }
	ip := func(exit Exit) RouteRule { return RouteRule{Exit: exit, Inline: []string{"203.0.113.1/32"}} }
	directName := RouteRule{Exit: DirectExit(), Refs: []SliceRef{name}}
	blockSubnet := RouteRule{Exit: BlockExit(), Refs: []SliceRef{subnet}}
	for _, c := range []struct {
		name  string
		rules []RouteRule
		want  bool
	}{
		{"Direct domain before Proxy IP", []RouteRule{domain(DirectExit()), ip(AllExit())}, true},
		{"Direct domain before Block IP", []RouteRule{domain(DirectExit()), ip(BlockExit())}, true},
		{"resolved lists", []RouteRule{directName, blockSubnet}, true},
		{"intervening rules", []RouteRule{directName, ip(DirectExit()), domain(BlockExit()), ip(ServerExit("de"))}, true},
		{"Proxy domain before Direct IP", []RouteRule{domain(AllExit()), ip(DirectExit())}, false},
		{"Block domain before Proxy IP", []RouteRule{domain(BlockExit()), ip(AllExit())}, false},
		{"Direct IP before Proxy domain", []RouteRule{ip(DirectExit()), domain(AllExit())}, false},
		{"Proxy IP before Direct domain", []RouteRule{ip(AllExit()), domain(DirectExit())}, false},
		{"Direct domain before Direct IP", []RouteRule{directName, ip(DirectExit())}, false},
		{"one mixed rule", []RouteRule{{Exit: DirectExit(), Refs: []SliceRef{name, subnet}}}, false},
		{"unresolved domain", []RouteRule{{Exit: DirectExit(), Refs: []SliceRef{ref("missing", "")}}, blockSubnet}, false},
		{"unresolved IP", []RouteRule{directName, {Exit: BlockExit(), Refs: []SliceRef{ref("missing", "")}}}, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			r := Route{Default: DirectExit(), Rules: c.rules}
			if got := r.SmartDNSMixedPrecedence(names, networks); got != c.want {
				t.Errorf("got %v, want %v", got, c.want)
			}
		})
	}
}
