package domain

import (
	"errors"
	"testing"
)

func TestRuleListOriginIsExactlyOneArm(t *testing.T) {
	from, manual := FromSource(FromRuleSource{SourceID: "s", Pick: WholePick()}), ManualRuleList(RuleListManual{Text: "t"})
	if f, ok := from.From(); !ok || f.SourceID != "s" || f.Pick.Kind() != PickWhole {
		t.Errorf("from = %+v, %v", f, ok)
	}
	if _, ok := from.Manual(); ok {
		t.Error("a picked list reads as manual")
	}
	if m, ok := manual.Manual(); !ok || m.Text != "t" {
		t.Errorf("manual = %+v, %v", m, ok)
	}
	if _, ok := manual.From(); ok {
		t.Error("a manual list reads as picked")
	}
	if _, ok := (RuleListOrigin{}).From(); ok {
		t.Error("no origin reads as picked")
	}
}

func TestASourceHoldsExactlyOneShape(t *testing.T) {
	if kind, ok := BundleHolds(BundleGeoIP).Bundle(); !ok || kind != BundleGeoIP {
		t.Errorf("bundle = %s, %v", kind, ok)
	}
	if _, ok := SingleHolds().Profile(); ok {
		t.Error("a single list reads as a profile")
	}
	p := ProfileHolds{Name: "P", Order: [3]ProfileAction{ActionBlock, ActionProxy, ActionDirect}, Default: ActionDirect}
	if got, ok := ProfileHeld(p).Profile(); !ok || got != p {
		t.Errorf("profile = %+v, %v", got, ok)
	}
	if (RuleSourceHolds{}).Shape() != "" {
		t.Error("no holds has a shape")
	}
}

func TestATagsPickIsSortedAndOnceEach(t *testing.T) {
	for _, bad := range [][]string{nil, {}, {"b", "a"}, {"a", "a"}, {""}, make([]string, MaxSelectedTags+1)} {
		if _, err := TagsPick(bad); !errors.Is(err, ErrBadTags) {
			t.Errorf("%q picked: %v", bad, err)
		}
	}
	tags := []string{"a", "b"}
	p, err := TagsPick(tags)
	if err != nil || p.Kind() != PickTags {
		t.Fatalf("%+v, %v", p, err)
	}
	tags[0] = "z"
	if p.Tags()[0] != "a" {
		t.Error("the pick shares the caller's slice")
	}
	q, _ := TagsPick([]string{"a", "b"})
	if !p.Equal(q) || p.Equal(WholePick()) || BucketPick(ProxyIP).Equal(BucketPick(ProxySites)) {
		t.Error("picks compare wrong")
	}
}

func TestASnapshotWithEitherKindOfEntryIsntEmpty(t *testing.T) {
	for _, c := range []struct {
		s    RuleListSnapshot
		want bool
	}{
		{RuleListSnapshot{}, true},
		{RuleListSnapshot{Skipped: 3}, true},
		{RuleListSnapshot{Domains: []string{"domain:example.com"}}, false},
		{RuleListSnapshot{IPs: []string{"1.1.1.1/32"}}, false},
	} {
		if got := c.s.Empty(); got != c.want {
			t.Errorf("%+v is empty: %v", c.s, got)
		}
	}
}

func TestEveryBucketHasALabel(t *testing.T) {
	for _, b := range ProfileBuckets {
		if b.Label() == "" {
			t.Errorf("%s has no label", b)
		}
	}
}
