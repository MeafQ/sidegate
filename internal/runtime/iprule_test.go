package runtime

import (
	"net/netip"
	"testing"
)

// A rule's fwmark matches as the kernel's fib_rule_match does: (mark ^ rule mark) & mask. A rule
// whose mark has bits outside its mask still matches on the masked bits alone.
func TestARuleMarkMatchesUnderItsMask(t *testing.T) {
	for _, c := range []struct {
		rule string
		mark uint32
		want match
	}{
		{"100: from all fwmark 0x3/0x1 lookup 5", 0x1, always},
		{"100: from all fwmark 0x3/0x1 lookup 5", 0x2, never},
		{"100: from all fwmark 0x10/0xf0 lookup 5", 0x1f, always},
		{"100: from all fwmark 0x10/0xf0 lookup 5", 0x20, never},
		{"100: from all fwmark 0x5 lookup 5", 0x5, always},
		{"100: from all fwmark 0x5 lookup 5", 0x7, never},
	} {
		r, _, err := parseRule(c.rule)
		if err != nil {
			t.Fatal(err)
		}
		if got := r.selects("wg0", netip.Prefix{}, c.mark); got != c.want {
			t.Errorf("%q with mark %#x: got %d, want %d", c.rule, c.mark, got, c.want)
		}
	}
}
