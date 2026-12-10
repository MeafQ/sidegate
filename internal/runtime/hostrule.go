package runtime

import (
	"encoding/binary"
	"errors"
	"fmt"
	"syscall"
)

// The host slot's gate is one policy rule, hostRule: packets the host's mangle OUTPUT marked with
// hostRouteMark route to table 100 and so to the core's TPROXY on loopback. Without it they route as
// they would with no slot, out the WAN, so a closed gate fails open. It is opened and closed by
// RTM_NEWRULE and RTM_DELRULE alone, never by the pass's `ip rule` diff, and read by RTM_GETRULE, so
// no tool runs under the gate lock and nothing wedged can keep it open.
//
// readHostRule and writeHostRule are what the Worker and close-gates read and write it with. Tests
// wrap them.
var readHostRule, writeHostRule = getHostRule, setHostRule

// Netlink's numbers the host rule's messages use (linux/netlink.h, linux/rtnetlink.h, linux/fib_rules.h).
const (
	rtmNewRule    = 32
	rtmDelRule    = 33
	nlmFRequest   = 0x1
	nlmFAck       = 0x4
	nlmFExcl      = 0x200
	nlmFCreate    = 0x400
	fibRuleHeader = 12 // struct fib_rule_hdr.
	frActToTbl    = 1
	fraPriority   = 6
	fraFwmark     = 10
	fraSuppressPL = 14 // FRA_SUPPRESS_PREFIXLEN.
	fraTable      = 15
	fraFwmask     = 16
	fraProtocol   = 21
	afInet        = 2
)

// hostRuleAttrs is every attribute the kernel dumps of hostRule that a request can name, and so every
// one it names: a delete then removes only a rule that carries marker.
var hostRuleAttrs = []struct {
	kind  uint16
	value uint32
	size  int
}{
	{fraPriority, hostRulePref, 4},
	{fraFwmark, hostRouteMark, 4},
	{fraFwmask, markMask, 4},
	{fraTable, localTable, 4},
	{fraProtocol, marker, 1},
}

// hostRuleMessage is one request about hostRule: an IPv4 fib_rule_hdr whose action is the table
// lookup, and hostRuleAttrs.
func hostRuleMessage(kind, flags uint16, seq uint32) []byte {
	order := binary.NativeEndian
	b := make([]byte, nlmsgHeader+fibRuleHeader)
	rule := b[nlmsgHeader:]
	rule[0], rule[4], rule[7] = afInet, localTable, frActToTbl
	for _, a := range hostRuleAttrs {
		attr := make([]byte, align4(4+a.size))
		order.PutUint16(attr, uint16(4+a.size))
		order.PutUint16(attr[2:], a.kind)
		if a.size == 1 {
			attr[4] = byte(a.value)
		} else {
			order.PutUint32(attr[4:], a.value)
		}
		b = append(b, attr...)
	}
	order.PutUint32(b, uint32(len(b)))
	order.PutUint16(b[4:], kind)
	order.PutUint16(b[6:], flags)
	order.PutUint32(b[8:], seq)
	return b
}

// suppressNone is FRA_SUPPRESS_PREFIXLEN when nothing is suppressed. fib_nl_fill_rule dumps it on every
// rule, set or not, at this value when unset: mainline Linux does, not 5.4 alone.
const suppressNone = 0xffffffff

// isHostRule says one RTM_NEWRULE body is hostRule exactly: IPv4, no source, destination or tos, not
// inverted, a table lookup, and hostRuleAttrs with nothing else but, at most once, a suppressNone the
// kernel added. A rule with any other selector is another rule, whoever wrote it.
func isHostRule(body []byte) bool {
	order := binary.NativeEndian
	if len(body) < fibRuleHeader {
		return false
	}
	if body[0] != afInet || body[1] != 0 || body[2] != 0 || body[3] != 0 || body[7] != frActToTbl || order.Uint32(body[8:]) != 0 {
		return false
	}
	seen := map[uint16]bool{}
	for attrs := body[fibRuleHeader:]; len(attrs) >= 4; {
		size, kind := int(order.Uint16(attrs)), order.Uint16(attrs[2:])
		if size < 4 || size > len(attrs) {
			return false
		}
		value := attrs[4:size]
		matched := kind == fraSuppressPL && len(value) == 4 && order.Uint32(value) == suppressNone
		for _, a := range hostRuleAttrs {
			if a.kind != kind || len(value) != a.size {
				continue
			}
			got := uint32(value[0])
			if a.size == 4 {
				got = order.Uint32(value)
			}
			matched = got == a.value
		}
		if !matched || seen[kind] {
			return false
		}
		seen[kind] = true
		attrs = attrs[min(align4(size), len(attrs)):]
	}
	delete(seen, fraSuppressPL)
	return len(seen) == len(hostRuleAttrs)
}

// dumpTries is how many RTM_GETRULE dumps getHostRule takes before an interrupted one is its answer:
// UniFi rewrites its own rules while it runs, and a dump that spans a rewrite says so by NLM_F_DUMP_INTR.
const dumpTries = 3

// getHostRule says whether hostRule is in place, from one whole RTM_GETRULE dump of the IPv4 rules, by
// ruleDump. It dumps again on an interrupted one, up to dumpTries in all.
func getHostRule() (bool, error) {
	var err error
	for range dumpTries {
		var dump []byte
		if dump, err = ruleDump(); err != nil {
			return false, err
		}
		var open bool
		if open, err = parseHostRuleDump(dump); !errors.Is(err, errDumpInterrupted) {
			return open, err
		}
	}
	return false, err
}

// parseHostRuleDump says whether an RTM_GETRULE dump of IPv4 rules holds hostRule, by walkDump's rules.
func parseHostRuleDump(dump []byte) (bool, error) {
	found := false
	err := walkDump("rule dump", dump, rtmNewRule, func(body []byte) error {
		found = found || isHostRule(body)
		return nil
	})
	return found && err == nil, err
}

// parseAck reads the kernel's answer to request seq among messages: done once it is there, with the
// errno it carries, if any. Messages for other requests are skipped.
func parseAck(messages []byte, seq uint32) (bool, error) {
	order := binary.NativeEndian
	for len(messages) >= nlmsgHeader {
		size := int(order.Uint32(messages))
		if size < nlmsgHeader || size > len(messages) {
			return true, fmt.Errorf("netlink: a message of %d bytes in %d", size, len(messages))
		}
		kind, got := order.Uint16(messages[4:]), order.Uint32(messages[8:])
		body := messages[nlmsgHeader:size]
		switch {
		case got != seq:
		case kind == nlmsgError && len(body) < 4:
			return true, errors.New("netlink: a short error message")
		case kind == nlmsgError:
			if code := int32(order.Uint32(body)); code < 0 {
				return true, syscall.Errno(-code)
			}
			return true, nil
		case kind == nlmsgDone:
			return true, nil
		}
		messages = messages[min(align4(size), len(messages)):]
	}
	return false, nil
}

// setHostRule opens the host's gate by adding hostRule, or closes it by deleting every copy of it, and
// says whether it changed anything. Both are idempotent: an add that finds it in place and a delete that
// finds none succeed, changing nothing.
func setHostRule(open bool) (bool, error) {
	if open {
		err := ruleRequest(rtmNewRule, nlmFCreate|nlmFExcl)
		if errors.Is(err, syscall.EEXIST) {
			return false, nil
		}
		return err == nil, wrapRule("add", err)
	}
	// An add made with NLM_F_EXCL never duplicates the rule, but a delete removes one copy, so it repeats
	// until none is left.
	for i := range 8 {
		err := ruleRequest(rtmDelRule, 0)
		if errors.Is(err, syscall.ENOENT) {
			return i > 0, nil
		}
		if err != nil {
			return i > 0, wrapRule("delete", err)
		}
	}
	return true, errors.New(hostRule() + ": still in place after 8 deletes")
}

func wrapRule(verb string, err error) error {
	if err == nil {
		return nil
	}
	return fmt.Errorf("ip rule %s %s: %w", verb, hostRule(), err)
}
