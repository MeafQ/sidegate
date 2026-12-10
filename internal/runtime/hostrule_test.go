package runtime

import (
	"encoding/binary"
	"encoding/hex"
	"errors"
	"slices"
	"syscall"
	"testing"
)

// ruleAttr is one netlink attribute, padded as the kernel pads it.
func ruleAttr(kind uint16, value []byte) []byte {
	order := binary.NativeEndian
	b := order.AppendUint16(nil, uint16(4+len(value)))
	b = append(order.AppendUint16(b, kind), value...)
	return append(b, make([]byte, align4(len(b))-len(b))...)
}

func u32(v uint32) []byte { return binary.NativeEndian.AppendUint32(nil, v) }

// ruleBody is an IPv4 fib_rule_hdr with action, flags, and attrs: what a rule dump holds of one rule.
func ruleBody(action byte, flags uint32, attrs ...[]byte) []byte {
	body := make([]byte, fibRuleHeader)
	body[0], body[4], body[7] = afInet, localTable, action
	binary.NativeEndian.PutUint32(body[8:], flags)
	return slices.Concat(append([][]byte{body}, attrs...)...)
}

// ourAttrs is hostRule's attributes in the kernel's dump order, with any extra appended.
func ourAttrs(extra ...[]byte) [][]byte {
	return append([][]byte{
		ruleAttr(fraTable, u32(localTable)), ruleAttr(fraPriority, u32(hostRulePref)), ruleAttr(fraFwmark, u32(hostRouteMark)),
		ruleAttr(fraFwmask, u32(markMask)), ruleAttr(fraProtocol, []byte{marker}),
	}, extra...)
}

// A request names the rule whole: an IPv4 table lookup with every attribute the kernel dumps of it, so
// a delete matches nothing but the rule carrying marker, and the dump reads it back as ours.
func TestAHostRuleRequestNamesTheRuleWhole(t *testing.T) {
	order := binary.NativeEndian
	msg := hostRuleMessage(rtmNewRule, nlmFRequest|nlmFAck|nlmFCreate|nlmFExcl, 7)
	if got := int(order.Uint32(msg)); got != len(msg) || got != nlmsgHeader+fibRuleHeader+4*8+8 {
		t.Fatalf("message of %d bytes says %d", len(msg), got)
	}
	if kind, flags, seq := order.Uint16(msg[4:]), order.Uint16(msg[6:]), order.Uint32(msg[8:]); kind != rtmNewRule ||
		flags != nlmFRequest|nlmFAck|nlmFCreate|nlmFExcl || seq != 7 {
		t.Fatalf("header kind %d flags %#x seq %d", kind, flags, seq)
	}
	body := msg[nlmsgHeader:]
	if body[0] != afInet || body[4] != localTable || body[7] != frActToTbl || order.Uint32(body[8:]) != 0 {
		t.Fatalf("fib_rule_hdr % x", body[:fibRuleHeader])
	}
	attrs := map[uint16][]byte{}
	for rest := body[fibRuleHeader:]; len(rest) > 0; {
		size := int(order.Uint16(rest))
		attrs[order.Uint16(rest[2:])] = rest[4:size]
		rest = rest[align4(size):]
	}
	for kind, want := range map[uint16][]byte{
		fraPriority: u32(98), fraFwmark: u32(0x1fd), fraFwmask: u32(0xffff), fraTable: u32(100), fraProtocol: {85},
	} {
		if !slices.Equal(attrs[kind], want) {
			t.Errorf("attribute %d = % x, want % x", kind, attrs[kind], want)
		}
	}
	if len(attrs) != 5 {
		t.Errorf("the request names %d attributes, want 5", len(attrs))
	}
	if !isHostRule(body) {
		t.Error("the request's own rule doesn't read back as hostRule")
	}
	if del := hostRuleMessage(rtmDelRule, nlmFRequest|nlmFAck, 8); !slices.Equal(del[nlmsgHeader:], body) {
		t.Error("the delete names another rule than the add")
	}
}

// Only the exact rule is ours: any other selector, value, or action makes it another rule.
func TestOnlyTheExactHostRuleIsOurs(t *testing.T) {
	if !isHostRule(ruleBody(frActToTbl, 0, ourAttrs()...)) {
		t.Fatal("hostRule as the kernel dumps it isn't ours")
	}
	attrs := ourAttrs()
	for name, body := range map[string][]byte{
		"another preference":  ruleBody(frActToTbl, 0, slices.Concat(ruleAttr(fraPriority, u32(97)), attrs[0], attrs[2], attrs[3], attrs[4])),
		"another protocol":    ruleBody(frActToTbl, 0, slices.Concat(attrs[0], attrs[1], attrs[2], attrs[3], ruleAttr(fraProtocol, []byte{4}))),
		"no protocol":         ruleBody(frActToTbl, 0, attrs[:4]...),
		"a full mask":         ruleBody(frActToTbl, 0, slices.Concat(attrs[0], attrs[1], attrs[2], ruleAttr(fraFwmask, u32(0xffffffff)), attrs[4])),
		"an iif":              ruleBody(frActToTbl, 0, ourAttrs(ruleAttr(3, []byte("lo\x00")))...),
		"inverted":            ruleBody(frActToTbl, 0x2, ourAttrs()...),
		"unreachable":         ruleBody(7, 0, ourAttrs()...),
		"a repeated mark":     ruleBody(frActToTbl, 0, slices.Concat(attrs[0], attrs[1], attrs[2], attrs[2], attrs[4])),
		"cut inside its attr": ruleBody(frActToTbl, 0, ourAttrs()...)[:fibRuleHeader+6],
	} {
		if isHostRule(body) {
			t.Errorf("a rule with %s reads as ours", name)
		}
	}
	v6 := ruleBody(frActToTbl, 0, ourAttrs()...)
	v6[0] = 10
	if isHostRule(v6) {
		t.Error("an IPv6 rule reads as ours")
	}
	src := ruleBody(frActToTbl, 0, ourAttrs()...)
	src[2] = 24
	if isHostRule(src) {
		t.Error("a rule with a source reads as ours")
	}
}

// Linux 5.4 (5.4.213-ui-ipq5322) dumps FRA_SUPPRESS_PREFIXLEN on every rule, unasked. This is the body
// a UniFi OS gateway dumped of `98: from all fwmark 0x1fd/0xffff lookup 100 proto 85`, little-endian as the
// gateway and every test host are.
func TestA54DumpOfTheHostRuleIsOurs(t *testing.T) {
	body, err := hex.DecodeString("02000000640000010000000008000f006400000008000e00ffffffff0500150055000000" +
		"080006006200000008000a00fd01000008001000ffff0000")
	if err != nil {
		t.Fatal(err)
	}
	if !isHostRule(body) {
		t.Error("the host rule as Linux 5.4 dumps it isn't ours")
	}
	if open, err := parseHostRuleDump(slices.Concat(netlinkMessage(rtmNewRule, 0, body), doneMessage(0))); !open || err != nil {
		t.Errorf("a 5.4 dump of the host rule read open %t, error %v", open, err)
	}
}

// FRA_SUPPRESS_PREFIXLEN is the kernel's own only while it suppresses nothing, and only once.
func TestASuppressingRuleIsNotOurs(t *testing.T) {
	if !isHostRule(ruleBody(frActToTbl, 0, ourAttrs(ruleAttr(fraSuppressPL, u32(suppressNone)))...)) {
		t.Fatal("hostRule with the kernel's suppress_prefixlength -1 isn't ours")
	}
	for name, extra := range map[string][][]byte{
		"suppress_prefixlength 0":  {ruleAttr(fraSuppressPL, u32(0))},
		"suppress_prefixlength 24": {ruleAttr(fraSuppressPL, u32(24))},
		"a repeated suppress_prefixlength": {
			ruleAttr(fraSuppressPL, u32(suppressNone)), ruleAttr(fraSuppressPL, u32(suppressNone)),
		},
		"a short suppress_prefixlength": {ruleAttr(fraSuppressPL, []byte{0xff})},
	} {
		if isHostRule(ruleBody(frActToTbl, 0, ourAttrs(extra...)...)) {
			t.Errorf("a rule with %s reads as ours", name)
		}
	}
}

// A rule dump says the gate is open only when it holds hostRule and is whole.
func TestARuleDumpIsReadWhole(t *testing.T) {
	ours := netlinkMessage(rtmNewRule, 0, ruleBody(frActToTbl, 0, ourAttrs()...))
	markRule := netlinkMessage(rtmNewRule, 0, ruleBody(frActToTbl, 0, ruleAttr(fraTable, u32(localTable)),
		ruleAttr(fraPriority, u32(markPref)), ruleAttr(fraFwmark, u32(tproxyMark)), ruleAttr(fraFwmask, u32(0xffffffff)),
		ruleAttr(fraProtocol, []byte{marker})))
	for name, c := range map[string]struct {
		dump []byte
		open bool
	}{
		"ours among others": {slices.Concat(markRule, ours, doneMessage(0)), true},
		"none of ours":      {slices.Concat(markRule, doneMessage(0)), false},
		"empty":             {doneMessage(0), false},
	} {
		open, err := parseHostRuleDump(c.dump)
		if err != nil || open != c.open {
			t.Errorf("a dump with %s read open %t, error %v", name, open, err)
		}
	}
	for name, dump := range map[string][]byte{
		"interrupted":       slices.Concat(netlinkMessage(rtmNewRule, nlmFDumpIntr, ruleBody(frActToTbl, 0, ourAttrs()...)), doneMessage(0)),
		"ended on an error": slices.Concat(ours, doneMessage(-4)),
		"with no done":      ours,
	} {
		if open, err := parseHostRuleDump(dump); err == nil || open {
			t.Errorf("a dump %s read open %t, error %v", name, open, err)
		}
	}
}

// ackMessage is the kernel's answer to request seq: an NLMSG_ERROR carrying code, then the request's header.
func ackMessage(seq uint32, code int32) []byte {
	order := binary.NativeEndian
	body := order.AppendUint32(nil, uint32(code))
	body = append(body, make([]byte, nlmsgHeader)...)
	msg := netlinkMessage(nlmsgError, 0, body)
	order.PutUint32(msg[8:], seq)
	return msg
}

// An ack is the answer to its own request alone, and its code is the errno setHostRule reads.
func TestAnAckAnswersItsOwnRequest(t *testing.T) {
	if done, err := parseAck(ackMessage(1, 0), 1); !done || err != nil {
		t.Errorf("a zero ack read done %t, error %v", done, err)
	}
	if done, err := parseAck(ackMessage(1, -int32(syscall.EEXIST)), 1); !done || !errors.Is(err, syscall.EEXIST) {
		t.Errorf("an EEXIST ack read done %t, error %v", done, err)
	}
	if done, err := parseAck(ackMessage(2, -int32(syscall.ENOENT)), 1); done || err != nil {
		t.Errorf("another request's ack read done %t, error %v", done, err)
	}
	if done, err := parseAck(slices.Concat(ackMessage(2, -1), ackMessage(1, -int32(syscall.ENOENT))), 1); !done || !errors.Is(err, syscall.ENOENT) {
		t.Errorf("an ack after another's read done %t, error %v", done, err)
	}
	if done, err := parseAck(ackMessage(1, 0)[:10], 1); done || err != nil {
		t.Errorf("a cut header read done %t, error %v", done, err)
	}
}

// UniFi edits its rules while a dump runs, and an interrupted dump is dumped again, up to dumpTries.
func TestAnInterruptedRuleDumpIsTakenAgain(t *testing.T) {
	saved := ruleDump
	t.Cleanup(func() { ruleDump = saved })
	ours := ruleBody(frActToTbl, 0, ourAttrs()...)
	interrupted := slices.Concat(netlinkMessage(rtmNewRule, nlmFDumpIntr, ours), doneMessage(0))
	whole := slices.Concat(netlinkMessage(rtmNewRule, 0, ours), doneMessage(0))
	for _, c := range []struct {
		interruptions, dumps int
		open                 bool
	}{
		{interruptions: 0, dumps: 1, open: true},
		{interruptions: 2, dumps: 3, open: true},
		{interruptions: 3, dumps: 3, open: false},
	} {
		dumps := 0
		ruleDump = func() ([]byte, error) {
			dumps++
			if dumps <= c.interruptions {
				return interrupted, nil
			}
			return whole, nil
		}
		open, err := getHostRule()
		if open != c.open || (err == nil) != c.open || dumps != c.dumps {
			t.Errorf("%d interruptions: open %t, error %v, after %d dumps", c.interruptions, open, err, dumps)
		}
		if !c.open && !errors.Is(err, errDumpInterrupted) {
			t.Errorf("%d interruptions read as %v", c.interruptions, err)
		}
	}
	ruleDump = func() ([]byte, error) { return nil, errors.New("netlink: wedged") }
	if open, err := getHostRule(); open || err == nil {
		t.Errorf("a failed dump read open %t, error %v", open, err)
	}
}
