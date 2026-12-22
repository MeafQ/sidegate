package runtime

import (
	"cmp"
	"fmt"
	"net/netip"
	"slices"
	"strconv"
	"strings"
)

// A port UniFi forwards, or UPnP opens, is a DNAT rule. The LAN host's answers arrive on its bridge for an
// address the Network there may intercept, and have to leave as if there were no Network, so that
// conntrack can put the gateway's address back in them.

// forward is UDP ports of a LAN host that a DNAT rule leads to, or all of them when last is 0.
type forward struct {
	host        netip.Addr
	first, last uint16
}

// maxForwardRanges bounds the raw rules one host gets, since UPnP opens ports for whoever asks.
const maxForwardRanges = 8

// passForwards takes a forwarded port's answers past bridge's interception and the WAN guard. They are
// replies to a connection conntrack changed the destination of, which nothing a client opens can be.
func passForwards(bridge string) []string {
	pre := "-A sidegate-prerouting -i " + bridge
	return []string{
		pre + " -m conntrack --ctstate DNAT --ctdir REPLY" + markNative,
		pre + " " + markMatch(nativeMark) + " -j RETURN",
	}
}

// trackForwards leaves forwarded hosts' UDP tracked. raw runs before conntrack and can't tell an answer,
// so it goes by host and port. mangle still intercepts what turns out not to be one.
func trackForwards(bridge string, forwards []forward) []string {
	var out []string
	for _, f := range forwards {
		ports := ""
		if f.last != 0 {
			ports = fmt.Sprintf(" -m udp --sport %d", f.first)
			if f.last != f.first {
				ports += fmt.Sprintf(":%d", f.last)
			}
		}
		out = append(out, fmt.Sprintf("-A sidegate-prerouting -s %s/32 -i %s -p udp%s -j RETURN", f.host, bridge, ports))
	}
	return out
}

// forwardsOn are the ones whose host answers over bridge, sorted and joined where they touch: not the
// gateway's own, nor those of a host on another LAN bridge. A host with too many ranges gets all its
// ports, which costs it conntrack entries and nothing else.
func (n dnsNetworks) forwardsOn(bridge string, all []forward) []forward {
	all = slices.DeleteFunc(slices.Clone(all), func(f forward) bool {
		here := slices.ContainsFunc(n.addrs[bridge], func(p netip.Prefix) bool { return p.Contains(f.host) })
		return n.local[f.host] || !here && n.connectedLAN(f.host, bridge)
	})
	slices.SortFunc(all, func(a, b forward) int {
		return cmp.Or(a.host.Compare(b.host), cmp.Compare(a.first, b.first), cmp.Compare(a.last, b.last))
	})
	var out []forward
	ranges := map[netip.Addr]int{}
	for _, f := range all {
		if i := len(out) - 1; i >= 0 && out[i].host == f.host && (out[i].last == 0 || int(f.first) <= int(out[i].last)+1) {
			if out[i].last != 0 {
				out[i].last = max(out[i].last, f.last)
			}
			continue
		}
		out = append(out, f)
		ranges[f.host]++
	}
	for i, f := range out {
		if ranges[f.host] > maxForwardRanges {
			out[i] = forward{host: f.host}
		}
	}
	return slices.Compact(out)
}

// readForwards reads the UDP ports one line of iptables-save's nat table forwards. The target's own port
// is what the host answers from, and without one it is the port the rule matches.
func readForwards(line string) []forward {
	words := saveWords(line)
	if field(words, "-j") != "DNAT" {
		return nil
	}
	proto := matched(words, "-p")
	if proto != "" && proto != "udp" {
		return nil
	}
	addr, ports, _ := strings.Cut(field(words, "--to-destination"), ":")
	host, err := netip.ParseAddr(addr)
	if err != nil || !host.Is4() {
		return nil
	}
	ports, _, _ = strings.Cut(ports, "/") // A shifted range's base.
	ports = cmp.Or(strings.Replace(ports, "-", ":", 1), matched(words, "--dport"), matched(words, "--dports"))
	var out []forward
	for ports := range strings.SplitSeq(ports, ",") {
		from, to, ranged := strings.Cut(ports, ":")
		if !ranged {
			to = from
		}
		first, err := strconv.ParseUint(from, 10, 16)
		last, err2 := strconv.ParseUint(to, 10, 16)
		if proto == "" || err != nil || err2 != nil || first == 0 || last < first {
			return []forward{{host: host}}
		}
		out = append(out, forward{host, uint16(first), uint16(last)})
	}
	return out
}

// matched is the value of a match the line makes, and empty for one it negates.
func matched(words []string, name string) string {
	if i := slices.Index(words, name); i > 0 && words[i-1] != "!" {
		return field(words, name)
	}
	return ""
}

// saveWords splits a line of iptables-save. A quoted comment is one word, whatever it says.
func saveWords(line string) []string {
	var words []string
	var word strings.Builder
	began, quoted, escaped := false, false, false
	for _, r := range line + " " {
		switch {
		case escaped:
			word.WriteRune(r)
			escaped = false
		case quoted && r == '\\':
			escaped = true
		case r == '"':
			quoted, began = !quoted, true
		case r == ' ' && !quoted:
			if began {
				words = append(words, word.String())
			}
			word.Reset()
			began = false
		default:
			word.WriteRune(r)
			began = true
		}
	}
	return words
}
