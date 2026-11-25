package domain

import "testing"

func TestRuleListOriginIsExactlyOneArm(t *testing.T) {
	remote, manual := RemoteRuleList(RuleListRemote{Location: "l"}), ManualRuleList(RuleListManual{Text: "t"})
	if r, ok := remote.Remote(); !ok || r.Location != "l" {
		t.Errorf("remote = %+v, %v", r, ok)
	}
	if _, ok := remote.Manual(); ok {
		t.Error("a remote list reads as manual")
	}
	if m, ok := manual.Manual(); !ok || m.Text != "t" {
		t.Errorf("manual = %+v, %v", m, ok)
	}
	if _, ok := manual.Remote(); ok {
		t.Error("a manual list reads as remote")
	}
	if _, ok := (RuleListOrigin{}).Remote(); ok {
		t.Error("no origin reads as remote")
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
