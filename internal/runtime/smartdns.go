package runtime

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"maps"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"

	"sidegate/internal/domain"
	"sidegate/internal/durable"
	"sidegate/internal/ingress"
	"sidegate/internal/netdiag"
	"sidegate/internal/smartdns"
)

// DNSReady and ProxyReady report service on at least one bridge. An inert
// policy is ready once the bridge's interception is gone.
type SmartDNSStatus struct {
	DNSEnabled, IPEnabled bool
	DNSReady, ProxyReady  bool
	IPv6NAT               bool
	Bridges               []SmartDNSBridgeStatus
}

type SmartDNSBridgeStatus struct {
	Bridge                            string
	Addresses                         []netip.Addr
	DNSReady, ProxyReady              bool
	IPv6Bridge, IPv6NAT, IPv6Redirect bool
	IPv6Blocked, ContentFiltering     bool
	ErrorCode                         string
}

func (s SmartDNSStatus) Equal(other SmartDNSStatus) bool {
	return s.DNSEnabled == other.DNSEnabled && s.IPEnabled == other.IPEnabled &&
		s.DNSReady == other.DNSReady && s.ProxyReady == other.ProxyReady && s.IPv6NAT == other.IPv6NAT &&
		slices.EqualFunc(s.Bridges, other.Bridges, func(a, b SmartDNSBridgeStatus) bool {
			return a.Bridge == b.Bridge && slices.Equal(a.Addresses, b.Addresses) &&
				a.DNSReady == b.DNSReady && a.ProxyReady == b.ProxyReady &&
				a.IPv6Bridge == b.IPv6Bridge && a.IPv6NAT == b.IPv6NAT && a.IPv6Redirect == b.IPv6Redirect &&
				a.IPv6Blocked == b.IPv6Blocked && a.ContentFiltering == b.ContentFiltering && a.ErrorCode == b.ErrorCode
		})
}

const (
	ErrorCodeSmartDNSOverlap = "smart_dns_overlap"
	ErrorCodeSmartDNSRouting = "smart_dns_routing"
	ErrorCodeSmartDNSPool    = "smart_dns_pool"
)

// dnsTarget is one authorized direction of a DNS redirect. An invalid dst
// denotes IPv6 LOCAL. The same description generates and recognizes the two
// rules, including when a crash left only one table committed.
type dnsTarget struct {
	bridge, proto string
	src           netip.Prefix
	dst           netip.Addr
	port          uint16
}

func sourceMatch(src netip.Prefix) string {
	if cidr := sourceCIDR(src); cidr != "" {
		return " -s " + cidr
	}
	return ""
}

// Match iptables-save's ordering of address, interface, protocol and modules.
// xt_conntrack prints a single IPv4 address without its /32.
func (t dnsTarget) rules() (nat, input string) {
	dst, local, original := "", " -m addrtype --dst-type LOCAL", ""
	if t.dst.IsValid() {
		dst, local, original = " -d "+t.dst.String()+"/32", "", " --ctorigdst "+t.dst.String()
	}
	src := sourceMatch(t.src)
	match := " -i " + t.bridge + " -p " + t.proto + local + " -m " + t.proto + " --dport "
	port := strconv.Itoa(int(t.port))
	return "-A sidegate-prerouting" + src + dst + match + "53 -j REDIRECT --to-ports " + port,
		"-A sidegate-input" + src + match + port + " -m conntrack" + original + " --ctorigdstport 53 --ctdir ORIGINAL -j ACCEPT"
}

func (t SlotTarget) hasDomains() bool {
	return slices.ContainsFunc(t.Rules, func(r RuleTarget) bool { return len(r.Domains) > 0 })
}

// Project only routes that need an authenticated socket. A Direct domain
// must be relayed if a later IP decision could otherwise take its traffic.
type smartProjection struct {
	core    map[domain.RuleID]route
	mirrors bool
}

func (t SlotTarget) projectSmartDNS() smartProjection {
	def := smartAction(t.Selection)
	p := smartProjection{core: make(map[domain.RuleID]route)}
	if def == smartdns.ActionProxy {
		p.core[""] = route{selection: t.Selection, passage: t.Passage}
	}
	later := def != smartdns.ActionDirect
	for i := len(t.Rules) - 1; i >= 0; i-- {
		r := t.Rules[i]
		mirror := later && r.Selection.IsDirect() && len(r.Domains) != 0
		if mirror || !r.Selection.OffVPN() && (len(r.Domains) != 0 || len(r.IPs) != 0) {
			p.core[r.ID] = route{rule: r.ID, selection: r.Selection, passage: r.Passage}
		}
		p.mirrors = p.mirrors || mirror
		later = later || !r.Selection.IsDirect() && len(r.IPs) != 0
	}
	return p
}

func (t SlotTarget) needsCore() bool { return len(t.smart.core) != 0 }

func (t SlotTarget) ipEnabled() bool {
	return !t.Selection.IsDirect() || slices.ContainsFunc(t.Rules, func(r RuleTarget) bool {
		return !r.Selection.IsDirect() && len(r.IPs) > 0
	})
}

func (t SlotTarget) inert() bool {
	return !t.hasDomains() && !t.ipEnabled()
}

func smartTPROXY(domains bool, ips *smartdns.IPMatcher) bool {
	return domains || !ips.Empty()
}

// The kernel omits -s for /0. Like the empty list it cannot share
// its bridge with another IPv4 source.
type smartSource struct{ bridge, cidr string }

func sourceCIDR(src netip.Prefix) string {
	if src.Bits() <= 0 {
		return ""
	}
	return src.String()
}

// smartSources are in's clients on bridge, in IPv4. Everyone there renders one rule without a source
// restriction, which a subnet UniFi adds or renumbers can't get out of. NewPlan validates every ingress.
func smartSources(in domain.Ingress, bridge string) []netip.Prefix {
	if in.Allow == "" || in.HasWhole(bridge) {
		return []netip.Prefix{{}}
	}
	prefixes, err := in.AllowPrefixes()
	if err != nil {
		return nil
	}
	return prefixes
}

func smartFence(name string, in domain.Ingress, lan []netip.Prefix) []string {
	var lines []string
	bridge := " -i " + name
	for _, src := range smartSources(in, name) {
		pre := "-A sidegate-prerouting" + sourceMatch(src)
		lines = append(lines, pre+bridge+" -m addrtype --dst-type LOCAL -j RETURN")
		for _, cidr := range privateIPv4 {
			lines = append(lines, pre+" -d "+cidr+bridge+" -j RETURN")
		}
		for _, prefix := range lan {
			lines = append(lines, pre+" -d "+prefix.String()+bridge+" -j RETURN")
		}
		lines = append(lines, pre+bridge+" -j DROP")
	}
	return lines
}

// namesBridge says p's Network has everyone on the bridge beside a list for others, so its run has no source.
func (p plumbing) namesBridge() bool { return p.Allocation.Ingress.HasWhole(p.bridge.Bridge) }

// leavesNative says some of what p's clients open goes to the WAN with no rule of p's to say so.
func (p plumbing) leavesNative() bool {
	return !p.nonDirect || p.ipMatcher != nil && p.ipMatcher.Empty()
}

// passClients keeps the clients others list on the bridge out of whole's run there, which has no source to
// tell them by, and so goes last: their own runs come first, and what those let by returns here. The WAN
// guard's rule for everyone has none either, so the ones their Network leaves on Direct are marked past it.
func passClients(whole plumbing, all []plumbing) (pass, native []string) {
	if !whole.namesBridge() {
		return nil, nil
	}
	name := whole.bridge.Bridge
	for _, p := range all {
		if p.bridge.Bridge != name || !p.Allocation.IsSmartDNS() || p.namesBridge() {
			continue
		}
		for _, src := range smartSources(p.Allocation.Ingress, name) {
			if whole.nonDirect && p.leavesNative() {
				native = append(native, passNative(name, src))
			}
			pass = append(pass, passClient(name, src))
		}
	}
	return pass, append(native, pass...)
}

func passClient(bridge string, src netip.Prefix) string {
	return "-A sidegate-prerouting" + sourceMatch(src) + " -i " + bridge + " -j RETURN"
}

func passNative(bridge string, src netip.Prefix) string {
	return "-A sidegate-prerouting" + sourceMatch(src) + " -i " + bridge + markNative
}

// passesClient says line is one of passClients', by the shape no other of ours has.
func passesClient(bridge, line string) bool {
	src, err := netip.ParsePrefix(field(strings.Fields(line), "-s"))
	return err == nil && (line == passClient(bridge, src) || line == passNative(bridge, src))
}

var smartServiceChains = []chainRef{rawPrerouting, manglePrerouting, natPrerouting}

func smartServiceReturn(bridge string) string {
	return "-A sidegate-prerouting -d " + smartdns.ServicePrefix.String() + " -i " + bridge + " -j RETURN"
}

// The service exception precedes every FakeIP run on the bridge. Siblings
// can sit between the exception and this slot's contiguous run.
func smartRunsInPlace(bridge string, domains bool, runs map[chainRef][]string, have kernelObs) bool {
	for ref, run := range runs {
		chain := have.chains[ref]
		if domains && slices.Contains(smartServiceChains, ref) {
			i := slices.Index(chain, smartServiceReturn(bridge))
			if i < 0 {
				return false
			}
			chain = chain[i+1:]
		}
		if !slices.Equal(have.jumps[ref], []int{0}) || !containsRun(chain, run) {
			return false
		}
	}
	return true
}

var wan6Prefix = netip.MustParsePrefix("2000::/3")

func rejectWAN6(bridge string) []string {
	pre := "-A sidegate-forward -d " + wan6Prefix.String() + " -i " + bridge + " ! -o br+"
	return []string{pre + " -p tcp -j REJECT --reject-with tcp-reset", pre + " -j REJECT --reject-with icmp6-adm-prohibited"}
}

func (o kernelObs) blocksWAN6(bridge string) bool {
	return slices.Equal(o.jumps[filterForward6], []int{0}) && containsRun(o.chains[filterForward6], rejectWAN6(bridge))
}

// IPv6 DNS interception requires domain rules, IPv6 NAT and everyone on the bridge, as an allow list
// can't name an IPv6 client.
func redirectIPv6(in domain.Ingress, binding BridgeBinding, domains, nat bool) bool {
	return domains && nat && binding.whole(in)
}

// blocksIPv6 says t refuses the bridge's global IPv6.
func (t SlotTarget) blocksIPv6(bridge string) bool {
	return t.Slot.Allocation.IsSmartDNS() && !t.Selection.IsDirect() && t.binding(bridge).whole(t.Slot.Allocation.Ingress)
}

func smartDNSLines(a domain.Allocation, binding BridgeBinding, domains, open, ipv6NAT bool, mark string, ips *smartdns.IPMatcher) map[chainRef][]string {
	in, setName := a.Ingress, ipSetName(ips)
	bridge := " -i " + binding.Bridge
	out := map[chainRef][]string{}
	if !domains && setName == "" {
		return out
	}
	// Both legs of relayed UDP bypass conntrack. QUIC stays tracked so
	// reverse NAT returns the ICMP error from the original destination.
	const udp = " -p udp -m udp ! --dport 443"
	const quic = " -p udp -m udp --dport 443"
	flow := markMatch(flowMark(a))
	out[rawOutput] = []string{"-A sidegate-output -p udp " + flow + " -j CT --notrack"}
	out[filterOutput] = []string{"-A sidegate-output -o " + binding.Bridge + " -p udp " + flow + " -j ACCEPT"}
	tproxy := fmt.Sprintf(" -j TPROXY --on-port %d --on-ip 0.0.0.0 --tproxy-mark %s", a.TPROXYPort, mark)
	redirect := fmt.Sprintf(" -j REDIRECT --to-ports %d", domain.SmartDNSRejectUDPPort)
	for _, src := range smartSources(in, binding.Bridge) {
		pre := "-A sidegate-prerouting" + sourceMatch(src)
		input := "-A sidegate-input" + sourceMatch(src) + bridge
		if setName != "" {
			set := " -m set --match-set " + setName + " dst"
			tcp := bridge + " -p tcp" + set
			out[rawPrerouting] = append(out[rawPrerouting], pre+bridge+udp+set+" -j CT --notrack")
			out[manglePrerouting] = append(out[manglePrerouting], pre+tcp+tproxy,
				pre+bridge+udp+set+tproxy, pre+bridge+quic+set+" -j RETURN", pre+bridge+set+" -j DROP")
			// Named one by one, and not as what the set above missed: one that lost its addresses would
			// send them out by the WAN.
			if direct := directSetName(ips); direct != "" {
				out[manglePrerouting] = append(out[manglePrerouting], pre+bridge+" -m set --match-set "+direct+" dst"+markNative)
			}
			out[natPrerouting] = append(out[natPrerouting], pre+tcp+" -j ACCEPT", pre+bridge+quic+set+redirect)
			out[filterInput] = append(out[filterInput],
				fmt.Sprintf("%s -p tcp%s -m mark --mark %#x -j ACCEPT", input, set, smartTproxyMark),
				fmt.Sprintf("%s%s%s -m mark --mark %#x -j ACCEPT", input, udp, set, smartTproxyMark))
		}
		out[filterInput] = append(out[filterInput],
			fmt.Sprintf("%s -p udp -m udp --dport %d -m conntrack --ctorigdstport 443 --ctdir ORIGINAL -j REJECT --reject-with icmp-port-unreachable", input, domain.SmartDNSRejectUDPPort))
		if !domains {
			continue
		}
		fake := pre + " -d " + smartdns.ReservedPrefix.String() + bridge
		out[rawPrerouting] = append(out[rawPrerouting], fake+udp+" -j CT --notrack")
		out[manglePrerouting] = append(out[manglePrerouting], fake+" -p tcp"+tproxy, fake+udp+tproxy)
		// ACCEPT keeps later DNS NAT rules from stealing synthetic TCP/53.
		out[natPrerouting] = append(out[natPrerouting], fake+" -p tcp -j ACCEPT", fake+quic+redirect)
		if open {
			for _, proto := range []string{"udp", "tcp"} {
				t := dnsTarget{bridge: binding.Bridge, proto: proto, src: src, port: a.DNSPort}
				for _, addr := range binding.Addresses {
					t.dst = addr
					nat, accept := t.rules()
					out[natPrerouting] = append(out[natPrerouting], nat)
					out[filterInput] = append(out[filterInput], accept)
				}
			}
		}
		out[filterInput] = append(out[filterInput],
			fmt.Sprintf("%s -p tcp -m iprange --dst-range 198.18.1.0-198.19.255.254 -m mark --mark %#x -j ACCEPT", input, smartTproxyMark),
			fmt.Sprintf("%s%s -m iprange --dst-range 198.18.1.0-198.19.255.254 -m mark --mark %#x -j ACCEPT", input, udp, smartTproxyMark))
	}
	// Once for the bridge: an IPv4 source names no IPv6 client.
	if open && redirectIPv6(in, binding, domains, ipv6NAT) {
		for _, proto := range []string{"udp", "tcp"} {
			nat, accept := dnsTarget{bridge: binding.Bridge, proto: proto, port: a.DNSPort}.rules()
			out[natPrerouting6] = append(out[natPrerouting6], nat)
			out[filterInput6] = append(out[filterInput6], accept)
		}
	}
	return out
}

// guardPings lets pings to setName through to the WAN guard, whose host unreachable a client hears at
// once. They stand ahead of the slot's run, whose DROP takes them while the guard doesn't read back: past
// it with no guard they would leave by the WAN. They aren't of the run, so the Network is up either way.
func guardPings(in domain.Ingress, bridge, setName string) []string {
	var lines []string
	for _, src := range smartSources(in, bridge) {
		lines = append(lines, "-A sidegate-prerouting"+sourceMatch(src)+" -i "+bridge+" -p icmp -m icmp --icmp-type 8 -m set --match-set "+setName+" dst -j RETURN")
	}
	return lines
}

func field(words []string, name string) string {
	if i := slices.Index(words, name); i >= 0 && i+1 < len(words) {
		return words[i+1]
	}
	return ""
}

func readDNSTarget(ref chainRef, line string) (dnsTarget, bool) {
	if !strings.Contains(line, "--dport 53 ") && !strings.Contains(line, "--ctorigdstport 53 ") {
		return dnsTarget{}, false
	}
	words := strings.Fields(line)
	var t dnsTarget
	t.bridge, t.proto = field(words, "-i"), field(words, "-p")
	if !domain.LANBridge(t.bridge) || t.proto != "tcp" && t.proto != "udp" {
		return dnsTarget{}, false
	}
	port, addr := "--to-ports", "-d"
	if ref.table == "filter" {
		port, addr = "--dport", "--ctorigdst"
	}
	n, err := strconv.ParseUint(field(words, port), 10, 16)
	t.port = uint16(n)
	if err != nil || t.port < domain.SmartDNSPort(domain.FirstListenerOrdinal) || t.port > domain.SmartDNSPort(domain.LastListenerOrdinal) {
		return dnsTarget{}, false
	}
	if ref.tool == "iptables" {
		t.dst, _ = netip.ParseAddr(strings.TrimSuffix(field(words, addr), "/32"))
		if !t.dst.Is4() || !t.dst.IsGlobalUnicast() {
			return dnsTarget{}, false
		}
		if s := field(words, "-s"); s != "" {
			t.src, err = netip.ParsePrefix(s)
			if err != nil || !t.src.Addr().Is4() || t.src != t.src.Masked() {
				return dnsTarget{}, false
			}
		}
	}
	nat, input := t.rules()
	return t, (ref == natPrerouting || ref == natPrerouting6) && nat == line ||
		(ref == filterInput || ref == filterInput6) && input == line
}

type dnsObservation struct {
	ipv6NAT  bool
	filters  []filterPath
	forwards []forward
	conflict map[smartBridgeKey]bool
	overlap  bool
	err      error
}

// filterPath holds the -i matches on the way from PREROUTING to one redirect of UniFi's DNS filter, a negated one
// behind "!". Traffic takes the path if it meets them all.
type filterPath []string

func (p filterPath) takes(bridge string) bool {
	return !slices.ContainsFunc(p, func(match string) bool {
		name, negated := strings.CutPrefix(match, "!")
		prefix, wildcard := strings.CutSuffix(name, "+")
		return (name == bridge || wildcard && strings.HasPrefix(bridge, prefix)) == negated
	})
}

func (d *dnsObservation) filtersDNS(bridge string) bool {
	return slices.ContainsFunc(d.filters, func(p filterPath) bool { return p.takes(bridge) })
}

// inspectFilter follows one table's jumps from PREROUTING through a DNSFILTER chain to a rule that takes the packet.
// UniFi keeps those chains, and may keep the jumps, while its filter is off.
func (d *dnsObservation) inspectFilter(rules map[string][]string) {
	isFilter := func(chain string) bool { return strings.Contains(chain, "DNSFILTER") }
	if !slices.ContainsFunc(slices.Collect(maps.Keys(rules)), isFilter) {
		return
	}
	var walk func(chain string, filter bool, path filterPath)
	walk = func(chain string, filter bool, path filterPath) {
		filter = filter || isFilter(chain)
		for _, line := range rules[chain] {
			words, path := saveWords(line), path
			if i := slices.Index(words, "-i"); i > 0 {
				match := field(words, "-i")
				if words[i-1] == "!" {
					match = "!" + match
				}
				path = append(slices.Clip(path), match)
			}
			switch target := cmp.Or(field(words, "-j"), field(words, "-g")); target {
			case "DNAT", "REDIRECT", "TPROXY":
				if filter {
					d.filters = append(d.filters, path)
				}
			default:
				walk(target, filter, path)
			}
		}
	}
	walk("PREROUTING", false, nil)
}

func (k *kernel) inspectDNS(ctx context.Context, want kernelSpec, d *dnsObservation, addrs map[string][]netip.Prefix, rules []ipRule) {
	if want.probeIPv6NAT && !d.ipv6NAT && !k.missingIPv6NAT {
		// A full save omits an unloaded table. The targeted probe can load it.
		out, err := k.run(ctx, nil, "ip6tables-save", "-t", "nat")
		d.ipv6NAT = err == nil && slices.Contains(lines(out), "*nat")
		k.missingIPv6NAT = !d.ipv6NAT
	}
	checkOverlap := false
	for key, p := range want.bridges {
		checkOverlap = checkOverlap || p.domains
		bridge := p.bridge.Bridge
		_, foreign := sortRules(rules, map[string]ruleReach{bridge: {ips: p.ips}}, nil)
		if len(foreign) > 0 {
			if d.conflict == nil {
				d.conflict = map[smartBridgeKey]bool{}
			}
			d.conflict[key] = true
		}
	}
	if !checkOverlap {
		return
	}
	routes, err := k.run(ctx, nil, "ip", "-4", "route", "show", "table", "all")
	d.err = err
	d.overlap = overlapsSmartDNS(addrs, routes)
}

func overlapsSmartDNS(addrs map[string][]netip.Prefix, routes []byte) bool {
	for name, prefixes := range addrs {
		if domain.LANBridge(name) && slices.ContainsFunc(prefixes, smartdns.ReservedPrefix.Overlaps) {
			return true
		}
	}
	for _, line := range lines(routes) {
		f := strings.Fields(line)
		if field(f, "table") == strconv.Itoa(wanGuardTable) {
			continue // It throws the range back to these.
		}
		if len(f) > 1 && slices.Contains(ruleTypes, f[0]) {
			f = f[1:]
		}
		// Default routes, including Sidegate's local table 100, reserve no subnet.
		if p, err := netip.ParsePrefix(f[0]); err == nil && p.Bits() > 0 && p.Overlaps(smartdns.ReservedPrefix) {
			return true
		}
		if ip, err := netip.ParseAddr(f[0]); err == nil && smartdns.ReservedPrefix.Contains(ip) {
			return true
		}
	}
	return false
}

func (o kernelObs) bridgeRouting(bridge string, domains bool) bool {
	return o.readErr == nil && (!domains || slices.Contains(o.rules, smartDNSGuardRule())) &&
		slices.Contains(o.rules, smartDNSMarkRule(bridge)) && slices.Contains(o.routes, localRoute)
}

func (o kernelObs) bridgesRouting(rules []string, guard bool) bool {
	if o.readErr != nil || !slices.Contains(o.routes, localRoute) || guard && !slices.Contains(o.rules, smartDNSGuardRule()) {
		return false
	}
	for _, r := range rules {
		if !slices.Contains(o.rules, r) {
			return false
		}
	}
	return true
}

func (o kernelObs) smartRouting(a domain.Allocation, bridge string, domains bool, ips *smartdns.IPMatcher) bool {
	if smartTPROXY(domains, ips) {
		return o.bridgeRouting(bridge, domains)
	}
	return o.readErr == nil && !o.hasInterception(a, bridge)
}

func (o kernelObs) hasForward6(bridge string) bool {
	return slices.ContainsFunc(o.chains[filterForward6], func(line string) bool {
		return field(strings.Fields(line), "-i") == bridge
	})
}

// takesWhole says in takes everyone on the bridge, by the subnets read off it.
func (o kernelObs) takesWhole(in domain.Ingress, bridge string) bool {
	return in.CoversBridge(bridge, slices.DeleteFunc(slices.Clone(o.addrs[bridge]), func(p netip.Prefix) bool { return !p.Addr().Is4() }))
}

func (o kernelObs) hasSmartDNS(a domain.Allocation) bool {
	flow := markMatch(flowMark(a))
	if slices.ContainsFunc(o.chains[rawOutput], func(line string) bool { return strings.Contains(line, flow) }) {
		return true
	}
	return slices.ContainsFunc(a.Ingress.BridgeList(), func(name string) bool {
		return o.hasInterception(a, name) || o.takesWhole(a.Ingress, name) && o.hasForward6(name)
	})
}

// Slot ports and reply marks survive edits. Rules without either are
// identified by their source match, unique on a shared bridge. The service
// exception, the forwarded ports' answers, what passes a whole Network by and the iif routing rule belong
// to the bridge itself.
func ownsSmartLine(a domain.Allocation, bridge, line string) bool {
	if line == smartServiceReturn(bridge) || slices.Contains(passForwards(bridge), line) || passesClient(bridge, line) {
		return false
	}
	words := strings.Fields(line)
	if field(words, "-o") == bridge {
		return strings.Contains(line, markMatch(flowMark(a)))
	}
	if field(words, "-i") != bridge {
		return false
	}
	if port := field(words, "--on-port"); port != "" {
		return port == strconv.Itoa(int(a.TPROXYPort))
	}
	if field(words, "--dport") == "53" {
		return field(words, "--to-ports") == strconv.Itoa(int(a.DNSPort))
	}
	if field(words, "--ctorigdstport") == "53" {
		return field(words, "--dport") == strconv.Itoa(int(a.DNSPort))
	}
	src := field(words, "-s")
	return slices.ContainsFunc(smartSources(a.Ingress, bridge), func(p netip.Prefix) bool { return sourceCIDR(p) == src })
}

func (o kernelObs) hasInterception(a domain.Allocation, bridge string) bool {
	for _, ref := range []chainRef{rawPrerouting, natPrerouting, natPrerouting6, manglePrerouting, filterInput, filterInput6, filterOutput} {
		for _, line := range o.chains[ref] {
			if ref == rawPrerouting && strings.HasSuffix(line, " -j RETURN") {
				continue // trackForwards names a host, not a slot's clients.
			}
			if ownsSmartLine(a, bridge, line) {
				return true
			}
		}
	}
	return false
}

// The conntrack dump carries tuples, not ingress interfaces. Restrict whole
// bridges to their connected networks and exclude every local source. A
// redirected answer can originate on the bridge's primary address even if
// the query was for a secondary (or another LOCAL IPv6) address.
type dnsNetworks struct {
	local map[netip.Addr]bool
	addrs map[string][]netip.Prefix
}

func dnsClients(addrs map[string][]netip.Prefix) dnsNetworks {
	n := dnsNetworks{local: map[netip.Addr]bool{}, addrs: addrs}
	for _, prefixes := range addrs {
		for _, p := range prefixes {
			n.local[p.Addr().Unmap()] = true
		}
	}
	return n
}

func (n dnsNetworks) onBridge(bridge string, ip netip.Addr) bool {
	return slices.ContainsFunc(n.addrs[bridge], func(p netip.Prefix) bool { return p.Addr() == ip })
}

func (n dnsNetworks) connectedLAN(ip netip.Addr, except string) bool {
	for name, prefixes := range n.addrs {
		if name != except && domain.LANBridge(name) && slices.ContainsFunc(prefixes, func(p netip.Prefix) bool { return p.Contains(ip) }) {
			return true
		}
	}
	return false
}

func (n dnsNetworks) selects(t dnsTarget, o netdiag.ConntrackTuple) bool {
	if t.proto == "udp" && o.Proto != syscall.IPPROTO_UDP || t.proto == "tcp" && o.Proto != syscall.IPPROTO_TCP {
		return false
	}
	if t.dst.IsValid() {
		if o.DstIP != t.dst {
			return false
		}
	} else if !o.DstIP.Is6() || !n.local[o.DstIP] {
		return false
	}
	if t.src.IsValid() && !t.src.Contains(o.SrcIP) {
		return false
	}
	connected := func(p netip.Prefix) bool { return p.Contains(o.SrcIP) }
	onBridge := slices.ContainsFunc(n.addrs[t.bridge], connected)
	if !t.src.IsValid() && !onBridge {
		return false
	}
	// Several VLANs can have the same link-local source prefix. A native
	// reply has no translated port identifying the bridge. In that case
	// require its resolver address to name this bridge too.
	return !n.connectedLAN(o.SrcIP, t.bridge) || onBridge && n.onBridge(t.bridge, o.DstIP)
}

type dnsTargets map[dnsTarget]bool

func redirects(o kernelObs) dnsTargets {
	var targets dnsTargets
	for _, ref := range []chainRef{natPrerouting, natPrerouting6} {
		if len(o.jumps[ref]) == 0 {
			continue
		}
		for _, line := range o.chains[ref] {
			if t, ok := readDNSTarget(ref, line); ok {
				if targets == nil {
					targets = dnsTargets{}
				}
				targets[t] = true
			}
		}
	}
	return targets
}

// pending maps each changed target to the redirect state just read back.
// Retain it on netlink failure so a steady-state pass retries the deletion.
type dnsTransitions struct {
	initialized   bool
	live, pending dnsTargets
	path          string
	loaded, saved bool
	remove        removeConntrack
}

func newDNSTransitions(runDir string) dnsTransitions {
	return dnsTransitions{path: filepath.Join(runDir, "dns-cleanup"), pending: dnsTargets{}, remove: netdiag.DeleteConntrack}
}

// Store the canonical NAT rules so recovery validates the same narrow set
// of targets as fail-open. Never pass the file's contents to a tool.
func (d *dnsTransitions) load() error {
	if d.loaded {
		return nil
	}
	data, err := os.ReadFile(d.path)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	pending := dnsTargets{}
	for line := range strings.Lines(string(data)) {
		line = strings.TrimSuffix(line, "\n")
		t, ok := readDNSTarget(natPrerouting, line)
		if !ok {
			t, ok = readDNSTarget(natPrerouting6, line)
		}
		if !ok {
			return fmt.Errorf("invalid DNS cleanup target in %s", d.path)
		}
		pending[t] = false
	}
	// A failed read must not prevent fail-open from retiring new targets.
	// Keep those in memory and retry the read before replacing the file.
	maps.Copy(pending, d.pending)
	d.pending, d.saved, d.loaded = pending, err == nil, true
	return nil
}

func (d *dnsTransitions) save() error {
	if !d.loaded {
		return nil
	}
	var rules []string
	for t, opening := range d.pending {
		if !opening {
			nat, _ := t.rules()
			rules = append(rules, nat)
		}
	}
	if len(rules) == 0 {
		if d.saved {
			if err := durable.RemoveIfPresent(d.path); err != nil {
				return err
			}
			d.saved = false
		}
		return nil
	}
	slices.Sort(rules)
	if err := os.MkdirAll(filepath.Dir(d.path), 0700); err != nil {
		return err
	}
	d.saved = true
	return durable.WriteFileAtomic(d.path, []byte(strings.Join(rules, "\n")+"\n"), 0600)
}

func (d *dnsTransitions) observe(o kernelObs) error {
	if !o.chainsRead {
		return nil
	}
	if err := d.load(); err != nil {
		return err
	}
	next := redirects(o)
	if d.initialized && !maps.Equal(next, d.live) {
		for t := range d.live {
			if !next[t] {
				d.pending[t] = false
			}
		}
		for t := range next {
			if !d.live[t] {
				d.pending[t] = true
			}
		}
	}
	d.live, d.initialized = next, true
	err := d.cleanup(netdiag.AFInet, netdiag.AFInet6)
	if d.saved || err != nil {
		return errors.Join(err, d.save())
	}
	return nil
}

func (d *dnsTransitions) cleanup(families ...uint8) error {
	if len(d.pending) == 0 {
		return nil
	}
	addrs, err := interfaceAddrs()
	if err != nil {
		return err
	}
	n := dnsClients(addrs)
	var errs []error
	for _, family := range families {
		needed := false
		for t := range d.pending {
			if t.dst.Is4() == (family == netdiag.AFInet) {
				needed = true
				break
			}
		}
		if !needed {
			continue
		}
		_, err := d.remove(family, func(e netdiag.ConntrackEntry) bool { return d.obsolete(n, e) })
		if err != nil {
			errs = append(errs, fmt.Errorf("Smart DNS conntrack family %d: %w", family, err))
			continue
		}
		maps.DeleteFunc(d.pending, func(t dnsTarget, _ bool) bool { return t.dst.Is4() == (family == netdiag.AFInet) })
	}
	return errors.Join(errs...)
}

func (d *dnsTransitions) obsolete(n dnsNetworks, e netdiag.ConntrackEntry) bool {
	o, r := e.Orig, e.Reply
	if o.DstPort != 53 || o.SrcPort == 0 || o.SrcIP.IsLoopback() || n.local[o.SrcIP] ||
		!o.SrcIP.IsGlobalUnicast() && !o.SrcIP.IsLinkLocalUnicast() ||
		o.Proto != r.Proto || o.SrcIP != r.DstIP || o.SrcPort != r.DstPort {
		return false
	}
	for t, opening := range d.pending {
		if !n.selects(t, o) {
			continue
		}
		if opening {
			// Only a native resolver mapping can be stale on recovery.
			if r.SrcPort == 53 && r.SrcIP == o.DstIP {
				return true
			}
			continue
		}
		if r.SrcPort != t.port || !n.onBridge(t.bridge, r.SrcIP) {
			continue
		}
		// An Allow edit can leave clients covered by a different prefix.
		for active := range d.live {
			if active.bridge == t.bridge && active.port == t.port && n.selects(active, o) {
				return false
			}
		}
		return true
	}
	return false
}

// FailOpenDNS is the daemon's crash hook. It needs no bootstrap, plan, core
// or journal. Wait out an orphaned restore before taking the first snapshot.
// Each exact deletion also takes the xtables lock, without flushing a chain.
func FailOpenDNS(ctx context.Context, runDir string) error {
	if runDir == "" {
		return errors.New("dns-failopen requires --run-dir")
	}
	k := kernel{transitions: newDNSTransitions(runDir)}
	return k.failOpenAfterLock(ctx, "/run/xtables.lock", commandTimeout)
}

func (k *kernel) failOpenAfterLock(ctx context.Context, path string, wait time.Duration) error {
	lock, err := lockWithin(ctx, path, wait)
	if lock != nil {
		lock.Close()
	}
	// Even after a timeout, each restore gets its own wait for the lock.
	return errors.Join(err, k.failOpenDNS(ctx, nil))
}

func (k *kernel) failOpenDNS(ctx context.Context, remove func(dnsTarget) bool) error {
	d := &k.transitions
	errs := []error{d.load()}
	// Commit and verify both families before walking either conntrack table.
	var verified []uint8
	if d.live == nil {
		d.live = dnsTargets{}
	}
	for _, tool := range []string{"iptables", "ip6tables"} {
		save, err := k.run(ctx, nil, tool+"-save")
		if err != nil {
			errs = append(errs, err)
			continue
		}
		chains, jumps := parseSave(save, tool)
		var payload strings.Builder
		selected := dnsTargets{}
		for _, ref := range []chainRef{natPrerouting, natPrerouting6, filterInput, filterInput6} {
			if ref.tool != tool {
				continue
			}
			started := false
			for _, line := range chains[ref] {
				t, ok := readDNSTarget(ref, line)
				if !ok || remove != nil && !remove(t) {
					continue
				}
				if !started {
					fmt.Fprintf(&payload, "*%s\n", ref.table)
					started = true
				}
				fmt.Fprintln(&payload, "-D"+line[2:])
				selected[t] = true
			}
			if started {
				payload.WriteString("COMMIT\n")
			}
		}
		if len(selected) > 0 {
			// A crash or failed readback after restore can leave no rules to rediscover.
			for t := range selected {
				d.pending[t] = false
			}
			errs = append(errs, d.save())
			_, err = k.change(ctx, []byte(payload.String()), tool+"-restore", "-w", "5", "--noflush")
			errs = append(errs, err)
			save, err = k.run(ctx, nil, tool+"-save")
			if err != nil {
				errs = append(errs, err)
				continue
			}
			chains, jumps = parseSave(save, tool)
		}
		after := kernelObs{chainsRead: true, chains: chains, jumps: jumps}
		for ref, lines := range chains {
			for _, line := range lines {
				if t, ok := readDNSTarget(ref, line); ok && selected[t] {
					errs = append(errs, fmt.Errorf("Smart DNS rule remains on %s in %s", t.bridge, ref.table))
				}
			}
		}
		family := uint8(netdiag.AFInet)
		if tool == "ip6tables" {
			family = netdiag.AFInet6
		}
		verified = append(verified, family)
		maps.DeleteFunc(d.live, func(t dnsTarget, _ bool) bool { return t.dst.Is4() == (family == netdiag.AFInet) })
		for t := range redirects(after) {
			d.live[t] = true
			if !d.pending[t] {
				delete(d.pending, t)
			}
		}
	}
	err := d.retryCleanup(ctx, verified)
	return errors.Join(append(errs, err, d.save())...)
}

func (d *dnsTransitions) retryCleanup(ctx context.Context, verified []uint8) error {
	err := d.cleanup(verified...)
	for _, delay := range []time.Duration{50 * time.Millisecond, 150 * time.Millisecond} {
		if err == nil {
			break
		}
		select {
		case <-ctx.Done():
			return errors.Join(err, ctx.Err())
		case <-time.After(delay):
			err = d.cleanup(verified...)
		}
	}
	return err
}

type smartBridgeKey struct {
	slot   domain.SlotID
	bridge string
}

func (d *smartRuntime) forSlot(slot domain.SlotID) []*smartBinding {
	var out []*smartBinding
	for key, b := range d.bound {
		if key.slot == slot {
			out = append(out, b)
		}
	}
	return out
}

// Only the Worker actor changes these bindings. The shared server handles
// queries concurrently and the relay publishes each admission policy atomically.
type smartRuntime struct {
	options    Options
	onDrop     func(slot domain.SlotID, what string)
	pool       *smartdns.Pool
	server     *smartdns.Server
	cache      smartdns.MatcherCache
	ipCache    smartdns.IPMatcherCache
	ips        map[domain.SlotID]*smartdns.IPMatcher // Desired interception survives a failed socket bind.
	bound      map[smartBridgeKey]*smartBinding
	failed     map[smartBridgeKey]string
	quic       map[string]quicScope // Observed REDIRECTs retained until obsolete mappings are gone.
	flushed6   map[string]bool      // First verified IPv6 reject since the last drift.
	guardUntil time.Time
}

type smartRelay interface {
	socketListener
	SetPolicy(ingress.SmartDNSPolicy) error
	CloseTo(moved func(ip netip.Addr, hostname string) bool) int
}

type smartBinding struct {
	bridge      BridgeBinding
	a           domain.Allocation
	ipv6        bool
	listener    *smartdns.Listener
	relay       smartRelay
	ipMatcher   *smartdns.IPMatcher
	ipNames     *smartdns.Matcher // Domain rules the relay sets against ipMatcher.
	localDomain string            // Last published DNS suffix, retained during a core outage.
	matcher     *smartdns.Matcher // Domain rules DNS answers and FakeIPs go by.
	selection   domain.Selection
	policy      ingress.SmartDNSPolicy
	flushedFor  domain.Ingress // Whose clients that cleanup was of.
	flushed     string         // Last candidate set whose scoped conntrack cleanup succeeded.
	verified    *SlotTarget    // Nil until the current relay routes are verified.
}

func newSmartRuntime(opts Options) smartRuntime {
	return smartRuntime{options: opts, ips: map[domain.SlotID]*smartdns.IPMatcher{}, bound: map[smartBridgeKey]*smartBinding{}, failed: map[smartBridgeKey]string{}}
}

func (d *smartRuntime) start() error {
	if d.pool != nil {
		return nil
	}
	pool, err := smartdns.OpenPool(filepath.Join(d.options.RunDir, "fakeip.wal"), smartdns.PoolOptions{})
	if err != nil {
		return err
	}
	d.pool = pool
	d.server = smartdns.NewServer(pool, smartdns.ServerOptions{OnBlock: d.options.OnSmartDNSBlock, OnDrop: d.onDrop})
	return nil
}

func (w *Worker) bindSmartDNS(t SlotTarget, binding BridgeBinding, ipv6NAT bool) error {
	ipv6 := redirectIPv6(t.Slot.Allocation.Ingress, binding, t.hasDomains(), ipv6NAT)
	id, a := t.Slot.ID, t.Slot.Allocation
	bridge := binding.Bridge
	opts := ingress.SmartDNSOptions{Mark: flowMark(a), Dial: smartDNSDial(w.core.sockets, id)}
	if t.hasDomains() {
		opts.Pin = w.dns.pool.Pin
	}
	relay, err := w.recording.lan.OpenSmartDNS(id, a, binding.config(), opts)
	if err != nil {
		return err
	}
	// Enforce Block immediately and refuse Proxy until the core proves this revision.
	b := &smartBinding{a: a, bridge: binding, ipv6: ipv6, relay: relay}
	if err := w.publishSmartDNS(b, t, unclaimed); err != nil {
		return errors.Join(err, relay.Close())
	}
	key := smartBridgeKey{id, bridge}
	if t.hasDomains() {
		b.listener, err = w.dns.server.Listen(bridge, a.DNSPort, ipv6)
		if err != nil {
			w.dns.server.ClearPolicy(b.endpoint())
			return errors.Join(err, relay.Close())
		}
	}
	w.dns.bound[key] = b
	// Activity copies this registry under the gate lock. Only the daemon's
	// DNS teardown may remove the relay, even while the core is stopped.
	g := w.gates
	g.mu.Lock()
	if g.listeners == nil {
		g.listeners = map[string]listening{}
	}
	g.listeners[gateName(a)+":"+bridge] = listening{slot: id, ingress: a.Ingress, l: relay}
	g.mu.Unlock()
	return nil
}

func (w *Worker) unbindSmartDNS(id smartBridgeKey) error {
	b := w.dns.bound[id]
	delete(w.dns.bound, id)
	w.gates.mu.Lock()
	delete(w.gates.listeners, gateName(b.a)+":"+id.bridge)
	w.gates.mu.Unlock()
	var err error
	if b.listener != nil {
		err = b.listener.Close()
		w.dns.server.ClearPolicy(b.endpoint())
	}
	return errors.Join(err, b.relay.Close())
}

func (w *Worker) stopSmartDNS() error {
	if w.dns.pool == nil && len(w.dns.bound) == 0 && !w.kernel.transitions.saved {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*commandTimeout)
	defer cancel()
	var errs []error
	if w.dns.pool != nil || w.kernel.transitions.saved {
		errs = append(errs, w.kernel.failOpenDNS(ctx, nil))
	}
	for id := range w.dns.bound {
		errs = append(errs, w.unbindSmartDNS(id))
	}
	if w.dns.pool != nil {
		errs = append(errs, w.dns.server.Close(), w.dns.pool.Close())
		w.dns.pool, w.dns.server = nil, nil
	}
	return errors.Join(errs...)
}

func (w *Worker) closeRequested(req closeRequest) (CloseFlowsReport, error) {
	if bindings := w.dns.forSlot(req.slot); len(bindings) > 0 {
		r := CloseFlowsReport{TCPSupported: true}
		if err := req.ctx.Err(); err != nil {
			return r, err
		}
		for _, b := range bindings {
			if req.clientIP.IsValid() {
				r.LANClosed += b.relay.CloseClient(req.clientIP.Unmap())
			} else {
				r.LANClosed += b.relay.CloseSessions()
			}
		}
		return r, nil
	}
	return w.closeSlotFlows(req.ctx, req.slot, req.clientIP)
}

// Allow changes update admission in place. Only the socket identity matters here.
func (b *smartBinding) matches(a domain.Allocation) bool {
	return a.IsSmartDNS() && a.Ingress.HasBridge(b.bridge.Bridge) && a.Ordinal == b.a.Ordinal &&
		a.DNSPort == b.a.DNSPort && a.TPROXYPort == b.a.TPROXYPort
}

func (b *smartBinding) endpoint() smartdns.Endpoint {
	return smartdns.Endpoint{Bridge: b.bridge.Bridge, Port: b.a.DNSPort}
}

func (b *smartBinding) alive() bool {
	return b != nil && (b.listener == nil || b.listener.Alive()) && b.relay.Alive()
}

func (o kernelObs) dnsError(t SlotTarget, bridge string, b *smartBinding) string {
	switch {
	case t.hasDomains() && o.dns.overlap:
		return ErrorCodeSmartDNSOverlap
	case o.readErr != nil || o.dns.conflict[smartBridgeKey{t.Slot.ID, bridge}] || len(o.foreignRoutes) > 0:
		return ErrorCodeSmartDNSRouting
	case t.hasDomains() && o.dns.err != nil && (b == nil || !b.plumbed(o)):
		// A failed overlap check can maintain a previously checked redirect
		// only while that binding's complete rules are still in place.
		return ErrorCodeSmartDNSRouting
	}
	return ""
}

// dnsShape keeps the DNS gate independent of every core check, including a
// failed read or a restart. A collision must not install interception over
// somebody else's network. Existing answers retain their guard through grace.
func (w *Worker) dnsShape(want kernelWant, have kernelObs, opening bool) kernelWant {
	want.ipv6NAT = have.dns.ipv6NAT
	want.guardDNS = want.guardDNS || time.Now().Before(w.dns.guardUntil)
	if w.dns.options.Teardown {
		// Uninstall retires the guard only once interception is gone.
		want.guardDNS = slices.Contains(have.rules, smartDNSGuardRule()) && (len(have.chains[natPrerouting]) > 0 || len(have.chains[natPrerouting6]) > 0)
	}
	want.lan, want.lan6 = lanPrefixes(have.addrs)
	networks := dnsClients(have.addrs)
	for i, p := range want.slots {
		if !p.Allocation.IsSmartDNS() {
			continue
		}
		key := smartBridgeKey{p.Slot, p.bridge.Bridge}
		want.slots[i].forwards = networks.forwardsOn(p.bridge.Bridge, have.dns.forwards)
		want.slots[i].Open = false
		want.slots[i].fence = p.nonDirect && (w.dns.failed[key] != "" || w.dns.ips[p.Slot] == nil || have.ipsetErr != nil || have.readErr != nil ||
			have.dns.conflict[key] || len(have.foreignRoutes) != 0 || p.domains && have.dns.overlap)
		if want.slots[i].fence {
			want.slots[i].ipMatcher, want.slots[i].omitDNS = nil, true
			continue
		}
		if w.dns.failed[key] != "" && w.dns.bound[key] == nil {
			want.slots[i].omitDNS = true
			want.slots[i].ipMatcher = nil
			continue
		}
		want.slots[i].omitDNS = p.domains && (have.dns.overlap || have.dns.err != nil)
		want.slots[i].guarded = p.nonDirect && have.wan[0].holds(p.bridge.Bridge, p.Allocation.Ingress)
		if p.ips {
			want.slots[i].ipMatcher = w.dns.ips[p.Slot]
		}
		b := w.dns.bound[key]
		if b == nil || b.a != p.Allocation || p.domains != (b.listener != nil) || !b.alive() {
			continue
		}
		if b.ipv6 != redirectIPv6(p.Allocation.Ingress, p.bridge, p.domains, want.ipv6NAT) {
			continue
		}
		latest := w.gates.newest()
		if latest == nil {
			continue
		}
		target, planned := latest.target(p.Slot)
		if !planned || target.Slot.Allocation != b.a || !have.smartRouting(b.a, b.bridge.Bridge, p.domains, b.ipMatcher) || have.dnsError(target, key.bridge, b) != "" {
			continue
		}
		want.slots[i].omitDNS = false
		// Only prepareSmartDNS may activate a redirect. Other passes must
		// first see that this binding's complete rules are already active.
		want.slots[i].Open = opening || b.plumbed(have)
	}
	return want
}

// shape renders want as have lets it stand: each Network in its dnsShape, and nothing new on a link
// someone else holds.
func (w *Worker) shape(want kernelWant, have kernelObs, opening bool) kernelSpec {
	spec := w.kernel.render(w.dnsShape(want, have, opening))
	spec.withhold(have)
	return spec
}

func (b *smartBinding) plumbed(have kernelObs) bool {
	lines := smartDNSLines(b.a, b.bridge, b.listener != nil, true, b.ipv6, fmt.Sprintf("%#x/0xffffffff", smartTproxyMark), b.ipMatcher)
	return have.hasIPSet(b.ipMatcher) && smartRunsInPlace(b.bridge.Bridge, b.listener != nil, lines, have) && (len(lines) > 0 || !have.hasInterception(b.a, b.bridge.Bridge))
}

func (w *Worker) smartStatus(t SlotTarget, have kernelObs) (*SmartDNSStatus, string) {
	s := &SmartDNSStatus{DNSEnabled: t.hasDomains(), IPEnabled: t.ipEnabled(), IPv6NAT: have.dns.ipv6NAT}
	var code string
	for _, binding := range t.Bridges {
		bridge := binding.Bridge
		d := have.dns
		row := SmartDNSBridgeStatus{Bridge: bridge, Addresses: slices.Clone(binding.Addresses),
			IPv6Bridge: binding.IPv6, IPv6NAT: d.ipv6NAT, ContentFiltering: d.filtersDNS(bridge),
			IPv6Blocked: have.blocksWAN6(bridge)}
		row.ErrorCode = w.bridgeStatus(t, have, &row)
		s.Bridges = append(s.Bridges, row)
		s.DNSReady = s.DNSReady || row.DNSReady
		s.ProxyReady = s.ProxyReady || row.ProxyReady
		if code == "" {
			code = row.ErrorCode
		}
	}
	if s.DNSReady {
		code = ""
	}
	return s, code
}

// siblingBlocksIPv6 says another Network, which has everyone on the bridge, refuses its IPv6. A list of
// clients behind another router can share the bridge with it.
func (w *Worker) siblingBlocksIPv6(id domain.SlotID, bridge string) bool {
	return w.sibling(id, func(t SlotTarget) bool { return t.blocksIPv6(bridge) })
}

// siblingHasWhole says another Network holds everyone on the bridge off the WAN, by its name.
func (w *Worker) siblingHasWhole(id domain.SlotID, bridge string) bool {
	return w.sibling(id, func(t SlotTarget) bool { return t.blocksIPv6(bridge) && t.Slot.Allocation.Ingress.HasWhole(bridge) })
}

func (w *Worker) sibling(id domain.SlotID, is func(SlotTarget) bool) bool {
	plan := w.gates.newest()
	return plan != nil && slices.ContainsFunc(plan.slots, func(t SlotTarget) bool { return t.Slot.ID != id && is(t) })
}

func (w *Worker) bridgeStatus(t SlotTarget, have kernelObs, s *SmartDNSBridgeStatus) string {
	a, bridge := t.Slot.Allocation, s.Bridge
	key := smartBridgeKey{t.Slot.ID, bridge}
	b := w.dns.bound[key]
	if blocks := t.blocksIPv6(bridge); s.IPv6Blocked != blocks && (blocks || !w.siblingBlocksIPv6(t.Slot.ID, bridge)) || w.dns.cleanupPending(have, key, a.Ingress) {
		return ErrorCodeSmartDNSRouting
	}
	if t.Selection.IsDirect() && w.heldOffWAN(t, bridge, have) {
		return ErrorCodeSmartDNSRouting
	}
	if t.inert() && w.dns.failed[key] == "" {
		if !have.chainsRead || !have.smartRouting(a, bridge, false, nil) || b != nil || have.hasForward6(bridge) && !w.siblingBlocksIPv6(t.Slot.ID, bridge) {
			return ErrorCodeSmartDNSRouting
		}
		s.DNSReady, s.ProxyReady = true, true
		return ""
	}
	if code := have.dnsError(t, bridge, b); code != "" {
		return code
	}
	if t.ipEnabled() && have.ipsetErr != nil {
		return ErrorCodeSmartDNSRouting
	}
	if code := w.dns.failed[key]; code != "" {
		return code
	}
	if !b.alive() || b.a != a || (b.listener != nil) != t.hasDomains() {
		return ErrorCodeListenerFailed
	}
	if !have.smartRouting(a, bridge, t.hasDomains(), b.ipMatcher) || !b.plumbed(have) || t.ipEnabled() && b.ipMatcher == nil {
		return ErrorCodeSmartDNSRouting
	}
	s.DNSReady, s.ProxyReady, s.IPv6Redirect = true, b.verified != nil, b.ipv6
	return ""
}

// The early pass owns only the bridge reply exceptions in filter OUTPUT.
// Keep the exact observed guards (including their old control ports) until
// the core inventory is known. Bridge ordinals sort after the other slots.
func smartDNSOutput(have, want []string) []string {
	reply := func(line string) bool {
		return strings.HasSuffix(line, " -j ACCEPT") && strings.Contains(line, " -p udp -m mark --mark ") &&
			domain.LANBridge(field(strings.Fields(line), "-o"))
	}
	lines := slices.DeleteFunc(slices.Clone(have), reply)
	for _, line := range want {
		if reply(line) {
			lines = append(lines, line)
		}
	}
	return lines
}

// Normal convergence can retry a failed early mangle write. Its batch
// writes raw first, so withhold untracking until TPROXY reads back.
func (s kernelSpec) deferSmartNotrack(have kernelObs) {
	for _, p := range s.bridges {
		lines := p.runs
		if len(lines[rawPrerouting]) > 0 && !smartRunsInPlace(p.bridge.Bridge, p.domains && !p.omitDNS, map[chainRef][]string{manglePrerouting: lines[manglePrerouting]}, have) {
			s.chains[rawPrerouting] = slices.DeleteFunc(s.chains[rawPrerouting], func(line string) bool {
				return slices.Contains(lines[rawPrerouting], line)
			})
		}
	}
}

// prepareSmartDNS runs before even the core inventory read. Repair only the
// shared routing prerequisites and the chains DNS uses here. Link flags,
// host routing and the core's guards remain with the normal pass.
func (w *Worker) prepareSmartDNS(ctx context.Context, plan *Plan, report *Report, want kernelWant, spec kernelSpec) (kernelObs, error) {
	d, k := &w.dns, w.kernel
	k.missingIPv6NAT = false
	// An interrupted read must not pair an old matcher with a new plan
	// when the later core read succeeds.
	for id, b := range d.bound {
		if p, ok := spec.bridges[id]; ok && b.matches(p.Allocation) {
			if err := w.updateSmartClients(b, p.Allocation.Ingress); err != nil {
				return kernelObs{readErr: err}, err
			}
		}
		if b.ipMatcher != nil || spec.bridges[id].ips {
			d.failed[id] = ErrorCodeSmartDNSRouting
		}
	}
	have := k.observe(ctx, spec)
	if have.readErr != nil {
		return have, have.readErr
	}
	d.observeScopes(have)
	if len(redirects(have)) != 0 {
		d.guardUntil = time.Now().Add(smartdns.DefaultTTL + smartdns.DefaultGrace)
	}
	// If UniFi OS reprovisioning or firewall drift removed a bridge's plumbing,
	// re-arm conntrack flushing so WAN flows opened during the gap are evicted.
	for _, b := range d.bound {
		if !have.smartRouting(b.a, b.bridge.Bridge, b.listener != nil, b.ipMatcher) || !b.plumbed(have) {
			b.flushed = ""
		}
	}
	var errs []error
	if have.dns.err != nil {
		errs = append(errs, have.dns.err)
	}
	// Revoke a departed or changed binding before closing its sockets. This
	// also covers a previous process killed between table commits.
	retain := map[smartBridgeKey]bool{}
	keepDNS := map[smartdns.Endpoint]BridgeBinding{}
	for id, b := range d.bound {
		t, ok := plan.target(id.slot)
		in := t.Slot.Allocation.Ingress
		binding := t.binding(id.bridge)
		if b.listener != nil {
			d.guardUntil = time.Now().Add(smartdns.DefaultTTL + smartdns.DefaultGrace)
		}
		if ok && !t.inert() && len(binding.Addresses) > 0 && b.matches(t.Slot.Allocation) && (b.listener != nil) == t.hasDomains() &&
			b.ipv6 == redirectIPv6(in, binding, t.hasDomains(), have.dns.ipv6NAT) && b.alive() && have.dnsError(t, id.bridge, b) == "" {
			retain[id] = true
			if b.listener != nil && have.bridgeRouting(id.bridge, true) {
				keepDNS[b.endpoint()] = binding
			}
		}
	}
	remove := func(t dnsTarget) bool {
		binding, ok := keepDNS[smartdns.Endpoint{Bridge: t.bridge, Port: t.port}]
		// A retained listener switches its source rules in one NAT commit.
		// transitions.observe then retires only uncovered conntrack tuples.
		return !ok || t.dst.IsValid() && !slices.Contains(binding.Addresses, t.dst)
	}
	if have.needsFailOpen(remove) {
		err := k.failOpenDNS(ctx, remove)
		have = k.observe(ctx, spec)
		if err != nil || have.readErr != nil {
			return have, errors.Join(err, have.readErr)
		}
		report.Steps = append(report.Steps, "Smart DNS fail-open")
	}
	for id := range d.bound {
		if !retain[id] {
			errs = append(errs, w.unbindSmartDNS(id))
		}
	}
	clear(d.failed)
	clear(d.ips)
	if len(spec.bridges) == 0 {
		return have, errors.Join(errs...)
	}
	for _, t := range plan.slots {
		if t.Slot.Allocation.IsSmartDNS() && !t.inert() {
			errs = append(errs, w.prepareSmartSlot(ctx, report, have, t))
		}
	}
	have, err := w.applySmartDNS(ctx, plan, report, want, spec, have)
	return have, errors.Join(append(errs, err)...)
}

func (d *smartRuntime) eligibleBindings(t SlotTarget, have kernelObs) []BridgeBinding {
	id := t.Slot.ID
	var eligible []BridgeBinding
	for _, binding := range t.Bridges {
		key := smartBridgeKey{id, binding.Bridge}
		b := d.bound[key]
		if code := have.dnsError(t, key.bridge, b); code != "" {
			d.failed[key] = code
		} else if len(binding.Addresses) == 0 {
			d.failed[key] = ErrorCodeInterfaceDown
		} else if t.ipEnabled() && have.ipsetErr != nil && (!t.Selection.IsDirect() || b == nil && !have.hasInterception(t.Slot.Allocation, key.bridge)) {
			d.failed[key] = ErrorCodeSmartDNSRouting
		} else {
			eligible = append(eligible, binding)
		}
	}
	return eligible
}

func (w *Worker) prepareSmartSlot(ctx context.Context, report *Report, have kernelObs, t SlotTarget) error {
	d, k, id := &w.dns, w.kernel, t.Slot.ID
	eligible := d.eligibleBindings(t, have)
	if len(eligible) == 0 {
		return nil
	}
	// The matcher, ipset and pool are shared. Propagate their failures only
	// to bridges that passed their own routing and link checks.
	failSlot := func(code string, err error) error {
		for _, binding := range eligible {
			key := smartBridgeKey{id, binding.Bridge}
			d.failed[key] = code
			if b := d.bound[key]; b != nil {
				b.suspend()
			}
		}
		return err
	}
	if t.ipEnabled() {
		ips, err := d.compileIPs(t, have.addrs)
		if err != nil {
			for _, b := range d.forSlot(id) {
				d.ips[id] = b.ipMatcher
				break
			}
			return failSlot(ErrorCodeSmartDNSRouting, err)
		}
		d.ips[id] = ips
		if !t.Selection.IsDirect() && !have.hasIPSet(ips) {
			steps, err := k.ensureIPSets(ctx, ipSets(ips), &have)
			report.Steps = append(report.Steps, steps...)
			if err != nil {
				return failSlot(ErrorCodeSmartDNSRouting, err)
			}
		}
	}
	if t.hasDomains() {
		if err := d.start(); err != nil {
			return failSlot(ErrorCodeSmartDNSPool, err)
		}
	}

	var errs []error
	for _, binding := range eligible {
		key := smartBridgeKey{id, binding.Bridge}
		if b := d.bound[key]; b != nil {
			if err := w.updateSmartBinding(b, t, binding); err != nil {
				b.suspend()
				d.failed[key] = ErrorCodeSmartDNSRouting
				errs = append(errs, err)
			}
		} else if err := w.bindSmartDNS(t, binding, have.dns.ipv6NAT); err != nil {
			d.failed[key] = bindCode(err)
			if d.failed[key] == ErrorCodeListenerFailed {
				errs = append(errs, err)
			}
		}
	}
	return errors.Join(errs...)
}

// sameClients says a and b have the same clients on bridge.
func sameClients(a, b domain.Ingress, bridge string) bool {
	return a.Allow == b.Allow && a.HasWhole(bridge) == b.HasWhole(bridge)
}

// dnsAllow is who may ask the bridge's DNS listener: in's clients, and every IPv6 one where in has the
// whole bridge. None is everyone.
func (b *smartBinding) dnsAllow(in domain.Ingress) []netip.Prefix {
	if in.HasWhole(b.bridge.Bridge) {
		return nil
	}
	allow, _ := in.AllowPrefixes()
	if len(allow) != 0 && b.bridge.whole(in) {
		allow = append(allow, netip.PrefixFrom(netip.IPv6Unspecified(), 0))
	}
	return allow
}

// Revoke removed clients before any kernel write or matcher preparation,
// even when publishing the next verified route has to wait.
func (w *Worker) updateSmartClients(b *smartBinding, in domain.Ingress) error {
	whole := in.HasWhole(b.bridge.Bridge)
	if b.policy.Allow == in.Allow && b.policy.Whole == whole {
		return nil
	}
	policy := b.policy
	policy.Allow, policy.Whole = in.Allow, whole
	if err := b.relay.SetPolicy(policy); err != nil {
		return err
	}
	b.policy = policy
	if b.listener != nil {
		dns := w.dns.server.Policy(b.endpoint())
		dns.Allow = b.dnsAllow(in)
		w.dns.server.SetPolicy(b.endpoint(), dns)
	}
	return nil
}

func (w *Worker) updateSmartBinding(b *smartBinding, t SlotTarget, binding BridgeBinding) error {
	if err := w.updateSmartClients(b, t.Slot.Allocation.Ingress); err != nil {
		return err
	}
	b.a = t.Slot.Allocation
	if !slices.Equal(b.bridge.Prefixes, binding.Prefixes) {
		b.flushed = ""
	}
	b.bridge = binding
	var names *smartdns.Matcher
	if t.hasDomains() {
		var err error
		if names, err = w.dns.matcher(t); err != nil {
			return err
		}
	}
	if b.ipMatcher != w.dns.ips[t.Slot.ID] || b.ipNames != names || b.selection != t.Selection {
		// Enforce changed winners, by address or by name, before the first table switches and whether or
		// not the core can be read. DNS and FakeIPs keep their rules until it verifies the new ones.
		return w.publishSmartDNS(b, t, unclaimed)
	}
	if !slices.Equal(b.policy.Prefixes, binding.Prefixes) {
		b.policy.Prefixes = binding.Prefixes
		return b.relay.SetPolicy(b.policy)
	}
	return nil
}

func (w *Worker) applySmartDNS(ctx context.Context, plan *Plan, report *Report, want kernelWant, spec kernelSpec, have kernelObs) (kernelObs, error) {
	d, k := &w.dns, w.kernel
	var errs []error
	_, shared := conflicts(have)
	conflict := len(shared) > 0
	if conflict {
		for id, p := range spec.bridges {
			if p.nonDirect {
				d.failed[id] = ErrorCodeSmartDNSRouting
			}
		}
	}
	if len(d.failed) > 0 && plan == w.gates.newest() {
		fenced := w.shape(want, have, false)
		after, steps, err := k.applyAll(ctx, fenceWrites(fenced, have), fenced, have, nil)
		have = after
		report.Steps = append(report.Steps, steps...)
		errs = append(errs, err, have.readErr)
	}
	if conflict || have.readErr != nil {
		return have, errors.Join(errs...)
	}
	// Which bridges failed is known now, so what the pass ends with is too. Anything more would be written
	// here and taken back by the normal convergence, on every pass while a bridge is gone.
	spec = w.shape(want, have, false)
	// A Network now Direct is let out before its new rules stop marking what they let past the guard, and
	// after the pings its guard answers.
	routing := slices.DeleteFunc(wanGuardChanges(spec, have), func(c change) bool { return c.kind != pingStop && c.kind != ruleDelete })
	// A successful ip command alone isn't proof. Read the complete routing
	// decision back before rendering any redirect or high-port exception.
	guard := slices.Contains(spec.rules, smartDNSGuardRule()) && !have.dns.overlap && have.dns.err == nil
	var rules []string
	for _, p := range want.slots {
		key := smartBridgeKey{p.Slot, p.bridge.Bridge}
		if b := d.bound[key]; b != nil && d.failed[key] == "" && smartTPROXY(b.listener != nil, d.ips[p.Slot]) {
			rules = appendBridgeRule(rules, key.bridge)
		}
	}
	intercepts := len(rules) > 0
	if guard {
		rules = append(rules, smartDNSGuardRule())
	}
	for _, r := range rules {
		if !slices.Contains(have.rules, r) {
			routing = append(routing, change{kind: ruleAdd, text: r})
		}
	}
	if intercepts && !slices.Contains(have.routes, localRoute) {
		routing = append(routing, change{kind: routeAdd, text: localRoute})
	}
	have, steps, err := k.applyAll(ctx, routing, spec, have, nil)
	report.Steps = append(report.Steps, steps...)
	errs = append(errs, err, have.readErr)
	if !intercepts || !have.bridgesRouting(rules, guard) || plan != w.gates.newest() {
		return have, errors.Join(errs...)
	}
	have, err = w.applySmartTables(ctx, plan, report, want, have, rules, guard)
	return have, errors.Join(append(errs, err)...)
}

func (w *Worker) applySmartTables(ctx context.Context, plan *Plan, report *Report, want kernelWant, have kernelObs, rules []string, guard bool) (kernelObs, error) {
	k := w.kernel
	var errs []error
	want.local = have.local
	want.core = false
	spec := w.shape(want, have, true)
	spec.chains[filterOutput] = smartDNSOutput(have.chains[filterOutput], spec.chains[filterOutput])
	errs = append(errs, k.transitions.observe(have))
	// applyAll continues after a failed write. Verify TPROXY before
	// untracking requests, then both relay directions before redirecting DNS.
	for _, refs := range [][]chainRef{
		{manglePrerouting, filterForward6, filterInput, filterInput6, filterOutput},
		{rawPrerouting, rawOutput},
		{natPrerouting, natPrerouting6},
	} {
		var changes []change
		for _, ref := range refs {
			if c, ok := chainChange(spec, have, ref); ok {
				changes = append(changes, c)
			}
		}
		after, steps, err := k.applyWithIPSets(ctx, changes, spec, have, nil)
		have = after
		report.Steps = append(report.Steps, steps...)
		errs = append(errs, err, have.readErr)
		if !have.bridgesRouting(rules, guard) || guard && (have.dns.overlap || have.dns.err != nil) || plan != w.gates.newest() {
			break
		}
		if slices.ContainsFunc(refs, func(ref chainRef) bool { _, changed := chainChange(spec, have, ref); return changed }) {
			break
		}
	}
	errs = append(errs, k.transitions.observe(have), w.dns.flushIPs(have))
	return have, errors.Join(errs...)
}

func (o kernelObs) needsFailOpen(remove func(dnsTarget) bool) bool {
	for ref, lines := range o.chains {
		if ref.table != "nat" && ref.builtin != "INPUT" {
			continue
		}
		for _, line := range lines {
			if t, ok := readDNSTarget(ref, line); ok && remove(t) {
				return true
			}
		}
	}
	return false
}

func smartAction(sel domain.Selection) smartdns.Action {
	switch {
	case sel.IsDirect():
		return smartdns.ActionDirect
	case sel.IsBlocked():
		return smartdns.ActionBlock
	default:
		return smartdns.ActionProxy
	}
}

func (d *smartRuntime) matcher(t SlotTarget) (*smartdns.Matcher, error) {
	var key strings.Builder
	p := t.smart
	rules := make([]smartdns.Rule, len(t.Rules))
	for i, r := range t.Rules {
		action := smartAction(r.Selection)
		_, cored := p.core[r.ID]
		mirror := cored && r.Selection.IsDirect()
		fmt.Fprintf(&key, "%s %s %d %t\n", r.ID, r.ListDigest, action, mirror)
		rules[i] = smartdns.Rule{ID: r.ID, Action: action, Domains: r.Domains, Mirror: mirror}
	}
	return d.cache.Compile(key.String(), rules)
}

// Preserve rule positions, including the default's position after all
// explicit rules. Domain-only edits can reuse the IPv4 matcher.
func (d *smartRuntime) compileIPs(t SlotTarget, addrs map[string][]netip.Prefix) (*smartdns.IPMatcher, error) {
	var key strings.Builder
	def := smartAction(t.Selection)
	fmt.Fprintf(&key, "%d %d\n", def, len(t.Rules))
	rules := make([]smartdns.IPRule, len(t.Rules))
	for i, r := range t.Rules {
		if len(r.IPs) == 0 {
			continue
		}
		action := smartAction(r.Selection)
		fmt.Fprintf(&key, "%d %s %s %d\n", i, r.ID, r.ListDigest, action)
		rules[i] = smartdns.IPRule{ID: r.ID, Action: action, CIDRs: r.IPs}
	}
	exclude, _ := lanPrefixes(addrs)
	for _, prefixes := range addrs {
		for _, p := range prefixes {
			if ip := p.Addr().Unmap(); ip.Is4() {
				exclude = append(exclude, netip.PrefixFrom(ip, 32))
			}
		}
	}
	return d.ipCache.Compile(key.String(), rules, def, exclude)
}

// Keep a stable order for the set-free fence as well as the matcher.
func lanPrefixes(addrs map[string][]netip.Prefix) (v4, v6 []netip.Prefix) {
	for name, prefixes := range addrs {
		if domain.LANBridge(name) {
			for _, p := range prefixes {
				if p.Addr().Is4() {
					v4 = append(v4, p.Masked())
				} else {
					v6 = append(v6, p.Masked())
				}
			}
		}
	}
	slices.SortFunc(v4, netip.Prefix.Compare)
	slices.SortFunc(v6, netip.Prefix.Compare)
	return slices.Compact(v4), slices.Compact(v6)
}

// Join verified relay decisions to local decisions without mutating the claim.
func (t SlotTarget) smartApplied(s slotShown) slotShown {
	applied := slotShown{routes: map[domain.RuleID]domain.Selection{"": t.Selection}, mode: s.mode}
	for _, r := range t.Rules {
		applied.routes[r.ID] = r.Selection
		applied.lists = append(applied.lists, shownList{rule: r.ID, digest: r.ListDigest})
	}
	for id := range t.smart.core {
		applied.routes[id] = s.routes[id]
	}
	return applied
}

func (b *smartBinding) suspend() {
	if b.verified != nil {
		b.verified = nil
		b.policy.ProxyReady, b.policy.Match = false, nil
		_ = b.relay.SetPolicy(b.policy)
	}
}

// Only this bridge's ordered rules and routing intent govern admission. A
// generation, operation acknowledgment or change to a sibling does not.
func (t SlotTarget) currentSmartDNS(plan *Plan, bridge string) bool {
	if plan == nil {
		return false
	}
	next, ok := plan.target(t.Slot.ID)
	a, b := t.Slot.Allocation, next.Slot.Allocation
	return ok && next.routeID() == t.routeID() && b.IsSmartDNS() && b.Ordinal == a.Ordinal && sameClients(a.Ingress, b.Ingress, bridge) &&
		b.Ingress.HasBridge(bridge) && next.binding(bridge).Equal(t.binding(bridge)) &&
		next.Selection == t.Selection && next.Passage == t.Passage &&
		slices.EqualFunc(t.Rules, next.Rules, func(a, b RuleTarget) bool {
			return a.ID == b.ID && a.ListDigest == b.ListDigest && a.Selection == b.Selection && a.Passage == b.Passage
		})
}

// An intentionally down exit can land. A pending server's temporary
// blackhole cannot verify either a rule or an authenticated default.
func verifiedSmartDNS(t SlotTarget, cp corePlan, s slotShown) bool {
	id := t.Slot.ID
	for _, slot := range cp.Slots {
		if slot.ID != id || !slot.SmartDNS {
			continue
		}
		if !slot.shown(slot.lists()).equal(s) {
			return false
		}
		projection := t.smart
		if len(projection.core) != len(s.routes) {
			return false
		}
		for rule, r := range projection.core {
			sel, held := s.routes[rule]
			if !held {
				return false
			}
			if server, ok := r.selection.Server(); ok && sel.IsDownBlocked() {
				if _, pending := cp.Waiting[server]; pending {
					return false
				}
			}
		}
		return true
	}
	return false
}

// moved says, by where a session of b's was going, whether another rule takes it now, or its own does
// something else with it. A new list or a new address of the gateway's leaves most sessions as they were.
// names is nil while FakeIPs keep the rules they had.
func (d *smartRuntime) moved(b *smartBinding, ips *smartdns.IPMatcher, ipNames, names *smartdns.Matcher) func(netip.Addr, string) bool {
	wasIPs, wasIPNames, wasNames := b.ipMatcher, b.ipNames, b.matcher
	return func(dst netip.Addr, hostname string) bool {
		if !smartdns.ReservedPrefix.Contains(dst) {
			was, _ := wasIPs.MatchNamed(wasIPNames, dst, hostname)
			is, _ := ips.MatchNamed(ipNames, dst, hostname)
			return was.RuleID != is.RuleID || was.Action != is.Action
		}
		if names == nil {
			return false
		}
		name, release, ok := d.pool.Pin(dst)
		if !ok {
			return true
		}
		defer release()
		was, _ := wasNames.Match(name)
		is, _ := names.Match(name)
		return was.RuleID != is.RuleID || was.Action != is.Action
	}
}

// Publish admission before DNS can issue new answers. During an edit keep
// the last DNS policy until verified, but enforce the new blocks at once on
// connections to real addresses.
func (w *Worker) publishSmartDNS(b *smartBinding, t SlotTarget, shown slotShown) error {
	ips := w.dns.ips[t.Slot.ID]
	ready := shown.routes != nil
	bridge := b.bridge.Bridge
	binding := t.binding(bridge)
	fresh := w.dns.bound[smartBridgeKey{t.Slot.ID, bridge}] != b
	var names, matcher *smartdns.Matcher
	if t.hasDomains() {
		var err error
		names, err = w.dns.matcher(t)
		if err != nil {
			return err
		}
		if fresh || ready {
			matcher = names
		}
	}
	projection := t.smart
	canDial := func(rule domain.RuleID) bool {
		path, cored := projection.core[rule]
		if !ready || !cored || !t.currentSmartDNS(w.gates.newest(), bridge) {
			return false
		}
		sel := shown.routes[rule]
		if path.selection.IsDirect() {
			// syncSmartDNS requires both OUTPUT guards for this proof.
			return sel.IsDirect()
		}
		_, serving := sel.Server()
		return serving && !path.forbids(time.Now(), sel)
	}
	policy := ingress.SmartDNSPolicy{Allow: b.a.Ingress.Allow, Whole: b.a.Ingress.HasWhole(bridge), Prefixes: binding.Prefixes, ProxyReady: ready}
	if hook := w.dns.options.OnSmartDNSBlock; hook != nil {
		policy.OnBlock = func(ev smartdns.BlockEvent) {
			ev.Slot, ev.RouteID, ev.Bridge, ev.At = t.Slot.ID, t.routeID(), bridge, time.Now()
			hook(ev)
		}
	}
	if matcher != nil && ready {
		policy.Match = func(name string) (domain.RuleID, bool) {
			hit, ok := matcher.Match(name)
			return hit.RuleID, ok && (hit.Action == smartdns.ActionProxy || hit.Mirror) && canDial(hit.RuleID)
		}
	}
	if ips != nil {
		policy.MatchIP = func(ip netip.Addr, hostname string) (domain.RuleID, bool, bool) {
			hit, ok := ips.MatchNamed(names, ip, hostname)
			return hit.RuleID, ok && hit.Action == smartdns.ActionBlock, ok && hit.Action != smartdns.ActionBlock && canDial(hit.RuleID)
		}
		policy.NameDecides = func(ip netip.Addr) bool { return ips.NameDecides(names, ip) }
	}
	if err := b.relay.SetPolicy(policy); err != nil {
		return err
	}
	if ipSetName(ips) != ipSetName(b.ipMatcher) {
		b.flushed = ""
	}
	switch {
	case fresh:
	case b.selection != t.Selection || matcher != nil && b.localDomain != binding.LocalDomain:
		b.relay.CloseSessions()
	case ips != b.ipMatcher || names != b.ipNames || matcher != nil && b.matcher != matcher:
		b.relay.CloseTo(w.dns.moved(b, ips, names, matcher))
	}
	b.ipMatcher, b.ipNames, b.policy, b.verified, b.selection = ips, names, policy, nil, t.Selection
	if matcher != nil {
		b.matcher, b.localDomain = matcher, binding.LocalDomain
		w.dns.server.SetPolicy(b.endpoint(), smartdns.Policy{Allow: b.dnsAllow(b.a.Ingress), Slot: t.Slot.ID, RouteID: t.routeID(), Matcher: matcher, LocalDomain: binding.LocalDomain,
			PassThrough: func(ip netip.Addr) bool {
				_, intercepted := ips.Match(ip)
				return !intercepted
			}})
	}
	if ready {
		b.verified = &t
	}
	return nil
}

// Gate two never tears a listener down. Keep the current DNS matcher during
// outages and live edits until the replacement revision reads back.
func (w *Worker) syncSmartDNS(plan *Plan, cp corePlan, v *view, readErr error, publish, outputGuardsVerified bool) error {
	var errs []error
	for key, b := range w.dns.bound {
		id, bridge := key.slot, key.bridge
		t, ok := plan.target(id)
		if !ok || b.a != t.Slot.Allocation || w.dns.failed[key] != "" || t.hasDomains() && w.dns.server == nil ||
			!t.currentSmartDNS(w.gates.newest(), bridge) {
			b.suspend()
			continue
		}
		projection := t.smart
		if projection.mirrors && !outputGuardsVerified {
			b.suspend()
			continue
		}
		if len(projection.core) == 0 {
			// Local decisions need no Xray user or readback.
			if b.verified == nil || !b.verified.currentSmartDNS(plan, bridge) {
				if err := w.publishSmartDNS(b, t, t.smartApplied(unclaimed)); err != nil {
					b.suspend()
					errs = append(errs, err)
				}
			}
			continue
		}
		if readErr != nil {
			// An incomplete read cannot open a gate. A previous proof survives
			// only within readBound and until a write, contrary answer or restart.
			if b.verified != nil && (time.Since(w.coreRead.at) >= readBound || !b.verified.currentSmartDNS(plan, bridge) ||
				!verifiedSmartDNS(t, cp, w.gates.vouches(id))) {
				b.suspend()
			}
			continue
		}
		if v.claim(id) != claimShown || !v.read.Running || !verifiedSmartDNS(t, cp, v.read.Applied[id]) {
			b.suspend()
			continue
		}
		if !publish {
			continue
		}
		if err := w.publishSmartDNS(b, t, v.read.Applied[id]); err != nil {
			b.suspend()
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}
