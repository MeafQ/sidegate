package runtime

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"net/netip"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"sidegate/internal/domain"
	"sidegate/internal/ingress"
	"sidegate/internal/netdiag"
	"sidegate/internal/smartdns"
)

// SmartDNSStatus separates the daemon's DNS gate from admission to the core.
// DNSReady reports a live bridge with verified kernel interception, including
// IP-only bridges. DNSEnabled indicates whether the bridge serves DNS.
// Packets count first packets of DNS connections, as reported by the NAT table.
type SmartDNSStatus struct {
	Bridge                                  string
	DNSEnabled, IPEnabled                   bool
	DNSReady, ProxyReady                    bool
	IPv6NAT, IPv6Redirect, ContentFiltering bool
	IPv6Blocked                             bool
	IPv4Packets, IPv6Packets                uint64
	IPv4Probe, IPv6Probe                    smartdns.ProbeHit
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
	if src.Bits() <= 0 {
		return ""
	}
	return " -s " + src.String()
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

func (t SlotTarget) hasIPs() bool {
	return slices.ContainsFunc(t.Rules, func(r RuleTarget) bool { return len(r.IPs) > 0 })
}

// Project only routes that need an authenticated socket. A Direct domain
// must be relayed if a later IP decision could otherwise take its traffic.
type smartProjection struct {
	def     smartdns.Action
	core    map[domain.RuleID]route
	mirrors bool
}

func (t SlotTarget) projectSmartDNS() smartProjection {
	p := smartProjection{def: smartAction(t.Selection), core: make(map[domain.RuleID]route)}
	if p.def == smartdns.ActionProxy {
		p.core[""] = route{selection: t.Selection, passage: t.Passage}
	}
	later := p.def != smartdns.ActionDirect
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

func (t SlotTarget) needsCore() bool { return len(t.projectSmartDNS().core) != 0 }

func (t SlotTarget) ipEnabled() bool { return !t.Selection.IsDirect() || t.hasIPs() }

func (t SlotTarget) inert() bool {
	return t.Selection.IsDirect() && !slices.ContainsFunc(t.Rules, func(r RuleTarget) bool {
		return len(r.Domains) != 0 || !r.Selection.IsDirect()
	})
}

func smartTPROXY(domains bool, ips *smartdns.IPMatcher) bool {
	return domains || !ips.Empty()
}

func smartFence(in domain.Ingress, lan []netip.Prefix) []string {
	const pre = "-A sidegate-prerouting"
	bridge := " -i " + in.Interface
	lines := []string{pre + bridge + " -m addrtype --dst-type LOCAL -j RETURN"}
	for _, cidr := range privateIPv4 {
		lines = append(lines, pre+" -d "+cidr+bridge+" -j RETURN")
	}
	for _, prefix := range lan {
		lines = append(lines, pre+" -d "+prefix.String()+bridge+" -j RETURN")
	}
	for cidr := range strings.SplitSeq(in.Allow, ",") {
		src, _ := netip.ParsePrefix(cidr)
		lines = append(lines, pre+sourceMatch(src)+bridge+" -j DROP")
	}
	return lines
}

func rejectWAN6(bridge string) []string {
	pre := "-A sidegate-forward -d 2000::/3 -i " + bridge + " ! -o br+"
	return []string{pre + " -p tcp -j REJECT --reject-with tcp-reset", pre + " -j REJECT --reject-with icmp6-adm-prohibited"}
}

func (o kernelObs) blocksWAN6(bridge string) bool {
	return slices.Equal(o.jumps[filterForward6], []int{0}) && containsRun(o.chains[filterForward6], rejectWAN6(bridge))
}

func smartDNSLines(a domain.Allocation, domains, open, ipv6NAT bool, mark, setName string) map[chainRef][]string {
	in := a.Ingress
	bridge := " -i " + in.Interface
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
	out[filterOutput] = []string{"-A sidegate-output -o " + in.Interface + " -p udp " + flow + " -j ACCEPT"}
	if domains {
		reserved := "-A sidegate-prerouting -d " + smartdns.ServicePrefix.String() + bridge + " -j RETURN"
		for _, ref := range []chainRef{rawPrerouting, manglePrerouting, natPrerouting} {
			out[ref] = []string{reserved}
		}
	}
	tproxy := fmt.Sprintf(" -j TPROXY --on-port %d --on-ip %s --tproxy-mark %s", a.TPROXYPort, in.Address, mark)
	redirect := fmt.Sprintf(" -j REDIRECT --to-ports %d", domain.SmartDNSRejectUDPPort)
	for cidr := range strings.SplitSeq(in.Allow, ",") {
		src, _ := netip.ParsePrefix(cidr)
		pre := "-A sidegate-prerouting" + sourceMatch(src)
		input := "-A sidegate-input" + sourceMatch(src) + bridge
		if setName != "" {
			set := " -m set --match-set " + setName + " dst"
			tcp := bridge + " -p tcp" + set
			out[rawPrerouting] = append(out[rawPrerouting], pre+bridge+udp+set+" -j CT --notrack")
			out[manglePrerouting] = append(out[manglePrerouting], pre+tcp+tproxy,
				pre+bridge+udp+set+tproxy, pre+bridge+quic+set+" -j RETURN", pre+bridge+set+" -j DROP")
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
				t := dnsTarget{bridge: in.Interface, proto: proto, src: src, dst: in.Address, port: a.DNSPort}
				nat, accept := t.rules()
				out[natPrerouting] = append(out[natPrerouting], nat)
				out[filterInput] = append(out[filterInput], accept)
				if ipv6NAT && in.Allow == "" {
					t.dst = netip.Addr{}
					nat, accept = t.rules()
					out[natPrerouting6] = append(out[natPrerouting6], nat)
					out[filterInput6] = append(out[filterInput6], accept)
				}
			}
		}
		out[filterInput] = append(out[filterInput],
			fmt.Sprintf("%s -p tcp -m iprange --dst-range 198.18.1.0-198.19.255.254 -m mark --mark %#x -j ACCEPT", input, smartTproxyMark),
			fmt.Sprintf("%s%s -m iprange --dst-range 198.18.1.0-198.19.255.254 -m mark --mark %#x -j ACCEPT", input, udp, smartTproxyMark))
	}
	return out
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
	ipv6NAT   bool
	filtering map[string]bool
	packets   map[string][2]uint64
	conflict  map[string]bool
	overlap   bool
	err       error
}

func (d *dnsObservation) count(ref chainRef, line string, n uint64) {
	t, ok := readDNSTarget(ref, line)
	if !ok {
		return
	}
	if d.packets == nil {
		d.packets = map[string][2]uint64{}
	}
	p := d.packets[t.bridge]
	if ref == natPrerouting6 {
		p[1] += n
	} else {
		p[0] += n
	}
	d.packets[t.bridge] = p
}

func (d *dnsObservation) inspectFilter(line string) {
	words := strings.Fields(line)
	if !strings.Contains(field(words, "-j"), "DNSFILTER") && !strings.Contains(field(words, "-A"), "DNSFILTER") {
		return
	}
	if d.filtering == nil {
		d.filtering = map[string]bool{}
	}
	d.filtering[field(words, "-i")] = true
}

func (k *kernel) inspectDNS(ctx context.Context, want kernelSpec, d *dnsObservation, addrs map[string][]netip.Prefix, rules []ipRule) {
	if want.probeIPv6NAT && !d.ipv6NAT && !k.missingIPv6NAT {
		// A full save omits an unloaded table. The targeted probe can load it.
		out, err := k.run(ctx, nil, "ip6tables-save", "-t", "nat")
		d.ipv6NAT = err == nil && slices.Contains(lines(out), "*nat")
		k.missingIPv6NAT = !d.ipv6NAT
	}
	checkOverlap := false
	for _, p := range want.bridges {
		checkOverlap = checkOverlap || p.domains
		bridge := p.Allocation.Ingress.Interface
		_, foreign := sortRules(rules, map[string]ruleReach{bridge: {ips: p.ips}}, nil)
		if len(foreign) > 0 {
			if d.conflict == nil {
				d.conflict = map[string]bool{}
			}
			d.conflict[bridge] = true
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

func (o kernelObs) smartRouting(a domain.Allocation, domains bool, ips *smartdns.IPMatcher) bool {
	if smartTPROXY(domains, ips) {
		return o.bridgeRouting(a.Ingress.Interface, domains)
	}
	return o.readErr == nil && !slices.Contains(o.rules, smartDNSMarkRule(a.Ingress.Interface)) && !o.hasInterception(a)
}

func (o kernelObs) hasForward6(bridge string) bool {
	return slices.ContainsFunc(o.chains[filterForward6], func(line string) bool {
		return field(strings.Fields(line), "-i") == bridge
	})
}

func (o kernelObs) hasSmartDNS(a domain.Allocation) bool {
	return o.hasInterception(a) || o.hasForward6(a.Ingress.Interface)
}

func (o kernelObs) hasInterception(a domain.Allocation) bool {
	if slices.Contains(o.chains[rawOutput], "-A sidegate-output -p udp "+markMatch(flowMark(a))+" -j CT --notrack") {
		return true
	}
	for _, ref := range []chainRef{rawPrerouting, natPrerouting, natPrerouting6, manglePrerouting, filterInput, filterInput6, filterOutput} {
		for _, line := range o.chains[ref] {
			if words := strings.Fields(line); field(words, "-i") == a.Ingress.Interface || field(words, "-o") == a.Ingress.Interface {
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
	for name, prefixes := range n.addrs {
		if name != t.bridge && domain.LANBridge(name) && slices.ContainsFunc(prefixes, connected) {
			return onBridge && n.onBridge(t.bridge, o.DstIP)
		}
	}
	return true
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
}

func (d *dnsTransitions) observe(o kernelObs) error {
	if !o.chainsRead {
		return nil
	}
	next := redirects(o)
	if !d.initialized {
		d.live, d.initialized = next, true
		return nil
	}
	if !maps.Equal(next, d.live) {
		if d.pending == nil {
			d.pending = dnsTargets{}
		}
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
		d.live = next
	}
	return d.cleanup()
}

func (d *dnsTransitions) cleanup() error {
	if len(d.pending) == 0 {
		return nil
	}
	addrs, err := interfaceAddrs()
	if err != nil {
		return err
	}
	n := dnsClients(addrs)
	var errs []error
	for _, family := range []uint8{netdiag.AFInet, netdiag.AFInet6} {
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
		_, err := netdiag.DeleteConntrack(family, func(e netdiag.ConntrackEntry) bool { return d.obsolete(n, e) })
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
func FailOpenDNS(ctx context.Context) error {
	return failOpenAfterLock(ctx, "/run/xtables.lock", commandTimeout)
}

func failOpenAfterLock(ctx context.Context, path string, wait time.Duration) error {
	lock, err := lockWithin(ctx, path, wait)
	if lock != nil {
		lock.Close()
	}
	// Even after a timeout, each restore gets its own wait for the lock.
	return errors.Join(err, (&kernel{}).failOpenDNS(ctx, nil))
}

func (k *kernel) failOpenDNS(ctx context.Context, remove func(string) bool) error {
	var errs []error
	// Commit and verify both families before walking either conntrack table.
	removed, remaining := dnsTargets{}, dnsTargets{}
	for _, tool := range []string{"iptables", "ip6tables"} {
		save, err := k.run(ctx, nil, tool+"-save")
		if err != nil {
			errs = append(errs, err)
			continue
		}
		chains, _ := parseSave(save, tool)
		var payload strings.Builder
		selected := dnsTargets{}
		for _, ref := range []chainRef{natPrerouting, natPrerouting6, filterInput, filterInput6} {
			if ref.tool != tool {
				continue
			}
			started := false
			for _, line := range chains[ref] {
				t, ok := readDNSTarget(ref, line)
				if !ok || remove != nil && !remove(t.bridge) {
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
		if len(selected) == 0 {
			continue
		}
		_, err = k.run(ctx, []byte(payload.String()), tool+"-restore", "-w", "5", "--noflush")
		errs = append(errs, err)
		save, err = k.run(ctx, nil, tool+"-save")
		if err != nil {
			errs = append(errs, err)
			continue
		}
		chains, jumps := parseSave(save, tool)
		after := kernelObs{chainsRead: true, chains: chains, jumps: jumps}
		for ref, lines := range chains {
			for _, line := range lines {
				if t, ok := readDNSTarget(ref, line); ok && selected[t] {
					errs = append(errs, fmt.Errorf("Smart DNS rule remains on %s in %s", t.bridge, ref.table))
				}
			}
		}
		maps.Copy(remaining, redirects(after))
		for t := range selected {
			if !remaining[t] {
				removed[t] = false
			}
		}
	}
	transition := dnsTransitions{live: remaining, pending: removed}
	return errors.Join(append(errs, transition.cleanup())...)
}

// Only the Worker actor changes these bindings. The shared server handles
// queries concurrently and the relay publishes each admission policy atomically.
type smartRuntime struct {
	options    Options
	pool       *smartdns.Pool
	server     *smartdns.Server
	cache      smartdns.MatcherCache
	ipCache    smartdns.IPMatcherCache
	ips        map[domain.SlotID]*smartdns.IPMatcher // Desired interception survives a failed socket bind.
	bound      map[domain.SlotID]*smartBinding
	failed     map[domain.SlotID]string
	quic       map[string]quicScope // Observed REDIRECTs retained until obsolete mappings are gone.
	flushed6   map[string]bool      // First verified IPv6 reject since the last drift.
	guardUntil time.Time
	probes     sync.Map // bridge -> *bridgeProbes
}

type bridgeProbes struct {
	mu     sync.Mutex
	v4, v6 smartdns.ProbeHit
}

type smartRelay interface {
	socketListener
	SetPolicy(ingress.SmartDNSPolicy) error
}

type smartBinding struct {
	a           domain.Allocation
	ipv6        bool
	listener    *smartdns.Listener
	relay       smartRelay
	ipMatcher   *smartdns.IPMatcher
	matcher     *smartdns.Matcher
	localDomain string
	selection   domain.Selection
	policy      ingress.SmartDNSPolicy
	flushed     string      // Last candidate set whose scoped conntrack cleanup succeeded.
	verified    *SlotTarget // Nil until the current relay routes are verified.
}

func newSmartRuntime(opts Options) smartRuntime {
	return smartRuntime{options: opts, ips: map[domain.SlotID]*smartdns.IPMatcher{}, bound: map[domain.SlotID]*smartBinding{}, failed: map[domain.SlotID]string{}}
}

func (d *smartRuntime) recordProbe(hit smartdns.ProbeHit) {
	if value, ok := d.probes.Load(hit.Bridge); ok {
		p := value.(*bridgeProbes)
		p.mu.Lock()
		if hit.Family == 4 {
			p.v4 = hit
		} else {
			p.v6 = hit
		}
		p.mu.Unlock()
	}
	if hook := d.options.OnSmartDNSProbe; hook != nil {
		hook(hit)
	}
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
	d.server = smartdns.NewServer(pool, smartdns.ServerOptions{OnProbe: d.recordProbe, OnBlock: d.options.OnSmartDNSBlock})
	return nil
}

func (w *Worker) bindSmartDNS(t SlotTarget, ipv6 bool) error {
	id, a := t.Slot.ID, t.Slot.Allocation
	bridge := a.Ingress.Interface
	opts := ingress.SmartDNSOptions{Mark: flowMark(a), Dial: smartDNSDial(w.core.sockets, id)}
	if t.hasDomains() {
		opts.Pin = w.dns.pool.Pin
	}
	if hook := w.dns.options.OnSmartDNSBlock; hook != nil {
		opts.OnBlock = func(client netip.Addr, dst netip.AddrPort, network string, rule domain.RuleID) {
			hook(smartdns.BlockEvent{Slot: id, Bridge: bridge, ClientIP: client, Network: network, Domain: dst.String(), RuleID: rule, At: time.Now()})
		}
	}
	relay, err := w.recording.lan.OpenSmartDNS(id, a, opts)
	if err != nil {
		return err
	}
	// Enforce Block immediately and refuse Proxy until the core proves this revision.
	b := &smartBinding{a: a, ipv6: ipv6, relay: relay}
	if err := w.publishSmartDNS(b, t, unclaimed); err != nil {
		return errors.Join(err, relay.Close())
	}
	if t.hasDomains() {
		b.listener, err = w.dns.server.Listen(bridge, a.DNSPort, ipv6)
		if err != nil {
			w.dns.server.SetPolicy(bridge, smartdns.Policy{})
			return errors.Join(err, relay.Close())
		}
		w.dns.probes.Store(bridge, &bridgeProbes{})
	}
	w.dns.bound[id] = b
	// Activity copies this registry under the gate lock. Only the daemon's
	// DNS teardown may remove the relay, even while the core is stopped.
	g := w.gates
	g.mu.Lock()
	if g.listeners == nil {
		g.listeners = map[string]listening{}
	}
	g.listeners[gateName(a)] = listening{slot: id, ingress: a.Ingress, l: relay}
	g.mu.Unlock()
	return nil
}

func (w *Worker) unbindSmartDNS(id domain.SlotID) error {
	b := w.dns.bound[id]
	delete(w.dns.bound, id)
	w.gates.mu.Lock()
	delete(w.gates.listeners, gateName(b.a))
	w.gates.mu.Unlock()
	var err error
	if b.listener != nil {
		bridge := b.a.Ingress.Interface
		w.dns.probes.Delete(bridge)
		err = b.listener.Close()
		w.dns.server.SetPolicy(bridge, smartdns.Policy{})
	}
	return errors.Join(err, b.relay.Close())
}

func (w *Worker) stopSmartDNS() error {
	if w.dns.pool == nil && len(w.dns.bound) == 0 {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*commandTimeout)
	defer cancel()
	var errs []error
	if w.dns.pool != nil {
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
	if b := w.dns.bound[req.slot]; b != nil {
		r := CloseFlowsReport{TCPSupported: true}
		if err := req.ctx.Err(); err != nil {
			return r, err
		}
		if req.clientIP.IsValid() {
			r.LANClosed = b.relay.CloseClient(req.clientIP.Unmap())
		} else {
			r.LANClosed = b.relay.CloseSessions()
		}
		return r, nil
	}
	return w.closeSlotFlows(req.ctx, req.slot, req.clientIP)
}

func (b *smartBinding) alive() bool {
	return b != nil && (b.listener == nil || b.listener.Alive()) && b.relay.Alive()
}

func (o kernelObs) dnsError(t SlotTarget, b *smartBinding) string {
	bridge := t.Slot.Allocation.Ingress.Interface
	switch {
	case t.hasDomains() && o.dns.overlap:
		return ErrorCodeSmartDNSOverlap
	case o.readErr != nil || o.dns.conflict[bridge] || len(o.foreignRoutes) > 0:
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
	for i, p := range want.slots {
		if !p.Allocation.IsSmartDNS() {
			continue
		}
		want.slots[i].Open = false
		want.slots[i].fence = p.nonDirect && (w.dns.failed[p.Slot] != "" || w.dns.ips[p.Slot] == nil || have.ipsetErr != nil || have.readErr != nil ||
			have.dns.conflict[p.Allocation.Ingress.Interface] || len(have.foreignRoutes) != 0 || p.domains && have.dns.overlap)
		if want.slots[i].fence {
			if want.lan == nil {
				want.lan = lanPrefixes(have.addrs)
			}
			want.slots[i].ipMatcher, want.slots[i].omitDNS = nil, true
			continue
		}
		want.slots[i].omitDNS = p.domains && (have.dns.overlap || have.dns.err != nil)
		if p.ips {
			want.slots[i].ipMatcher = w.dns.ips[p.Slot]
		}
		b := w.dns.bound[p.Slot]
		if b == nil || b.a != p.Allocation || p.domains != (b.listener != nil) || !b.alive() {
			continue
		}
		if b.ipv6 != (p.domains && want.ipv6NAT && p.Allocation.Ingress.Allow == "") {
			continue
		}
		latest := w.gates.newest()
		if latest == nil {
			continue
		}
		target, planned := latest.target(p.Slot)
		if !planned || target.Slot.Allocation != b.a || !have.smartRouting(b.a, p.domains, b.ipMatcher) || have.dnsError(target, b) != "" {
			continue
		}
		want.slots[i].omitDNS = false
		// Only prepareSmartDNS may activate a redirect. Other passes must
		// first see that this binding's complete rules are already active.
		want.slots[i].Open = opening || b.plumbed(have)
	}
	return want
}

func (b *smartBinding) plumbed(have kernelObs) bool {
	lines := smartDNSLines(b.a, b.listener != nil, true, b.ipv6, fmt.Sprintf("%#x/0xffffffff", smartTproxyMark), ipSetName(b.ipMatcher))
	return have.hasIPSet(b.ipMatcher) && runsInPlace(lines, have) && (len(lines) > 0 || !have.hasInterception(b.a))
}

func (w *Worker) smartStatus(t SlotTarget, have kernelObs) (*SmartDNSStatus, string) {
	a, id := t.Slot.Allocation, t.Slot.ID
	bridge := a.Ingress.Interface
	d := have.dns
	p := d.packets[bridge]
	s := &SmartDNSStatus{Bridge: bridge, DNSEnabled: t.hasDomains(), IPEnabled: t.ipEnabled(), IPv6NAT: d.ipv6NAT, ContentFiltering: d.filtering[bridge] || d.filtering[""] || d.filtering["br+"],
		IPv4Packets: p[0], IPv6Packets: p[1], IPv6Blocked: have.blocksWAN6(bridge)}
	if value, ok := w.dns.probes.Load(bridge); ok {
		probes := value.(*bridgeProbes)
		probes.mu.Lock()
		s.IPv4Probe, s.IPv6Probe = probes.v4, probes.v6
		probes.mu.Unlock()
	}
	b := w.dns.bound[id]
	if s.IPv6Blocked != (!t.Selection.IsDirect() && a.Ingress.Allow == "") || w.dns.cleanupPending(have, bridge) {
		return s, ErrorCodeSmartDNSRouting
	}
	if t.inert() && w.dns.failed[id] == "" {
		if !have.chainsRead || !have.smartRouting(a, false, nil) || b != nil || have.ipsetErr != nil || have.hasForward6(bridge) {
			return s, ErrorCodeSmartDNSRouting
		}
		s.DNSReady, s.ProxyReady = true, true
		return s, ""
	}
	if code := have.dnsError(t, b); code != "" {
		return s, code
	}
	if s.IPEnabled && have.ipsetErr != nil {
		return s, ErrorCodeSmartDNSRouting
	}
	if code := w.dns.failed[id]; code != "" {
		return s, code
	}
	if !b.alive() || b.a != a || (b.listener != nil) != s.DNSEnabled {
		return s, ErrorCodeListenerFailed
	}
	if !have.smartRouting(a, s.DNSEnabled, b.ipMatcher) || !b.plumbed(have) || s.IPEnabled && b.ipMatcher == nil {
		return s, ErrorCodeSmartDNSRouting
	}
	s.DNSReady, s.ProxyReady, s.IPv6Redirect = true, b.verified != nil, b.ipv6
	return s, ""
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
	for id := range s.bridges {
		lines := s.slotLines[id]
		if len(lines[rawPrerouting]) > 0 && !runsInPlace(map[chainRef][]string{manglePrerouting: lines[manglePrerouting]}, have) {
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
		if !have.smartRouting(b.a, b.listener != nil, b.ipMatcher) || !b.plumbed(have) {
			b.flushed = ""
		}
	}
	var errs []error
	if have.dns.err != nil {
		errs = append(errs, have.dns.err)
	}
	// Revoke a departed or changed binding before closing its sockets. This
	// also covers a previous process killed between table commits.
	retain := map[string]bool{}
	for id, b := range d.bound {
		t, ok := plan.target(id)
		in := b.a.Ingress
		if b.listener != nil {
			d.guardUntil = time.Now().Add(smartdns.DefaultTTL + smartdns.DefaultGrace)
		}
		if ok && b.a == t.Slot.Allocation && (b.listener != nil) == t.hasDomains() &&
			b.ipv6 == (t.hasDomains() && in.Allow == "" && have.dns.ipv6NAT) && b.alive() && have.dnsError(t, b) == "" {
			retain[in.Interface] = true
		}
	}
	remove := func(bridge string) bool { return !retain[bridge] || !have.bridgeRouting(bridge, true) }
	if have.needsFailOpen(remove) {
		err := k.failOpenDNS(ctx, remove)
		have = k.observe(ctx, spec)
		if err != nil || have.readErr != nil {
			return have, errors.Join(err, have.readErr)
		}
		report.Steps = append(report.Steps, "Smart DNS fail-open")
		k.transitions.live = redirects(have)
	}
	for id, b := range d.bound {
		if !retain[b.a.Ingress.Interface] {
			errs = append(errs, w.unbindSmartDNS(id))
		}
	}
	clear(d.failed)
	clear(d.ips)
	if len(spec.bridges) == 0 {
		return have, errors.Join(errs...)
	}
	for _, t := range plan.slots {
		a, id := t.Slot.Allocation, t.Slot.ID
		if !a.IsSmartDNS() {
			continue
		}
		b := d.bound[id]
		if t.inert() {
			if b != nil {
				errs = append(errs, w.unbindSmartDNS(id))
			}
			continue
		}
		if code := have.dnsError(t, b); code != "" {
			d.failed[id] = code
			continue
		}
		if t.ipEnabled() {
			if have.ipsetErr != nil && (!t.Selection.IsDirect() || b == nil && !have.hasSmartDNS(a)) {
				// Avoid references to an unavailable set in chains shared
				// with other bridges and VPN clients.
				d.failed[id] = ErrorCodeSmartDNSRouting
				continue
			}
			ips, err := d.compileIPs(t, have.addrs)
			if err != nil {
				if b != nil {
					b.suspend()
					d.ips[id] = b.ipMatcher
				}
				d.failed[id] = ErrorCodeSmartDNSRouting
				errs = append(errs, err)
				continue
			}
			d.ips[id] = ips
			// A failed restore must select the same set-free fence as a
			// failed compile, before any shared chain can reference this set.
			if !t.Selection.IsDirect() && !have.hasIPSet(ips) {
				h, err := k.ensureIPSet(ctx, ips)
				if err != nil {
					d.failed[id] = ErrorCodeSmartDNSRouting
					errs = append(errs, err)
					continue
				}
				have.ipsets[ipSetName(ips)] = h
				report.Steps = append(report.Steps, "ipset restore "+ipSetName(ips))
			}
		}
		if b != nil {
			// Enforce changed IP winners before the first table switches,
			// independently of core availability.
			if b.ipMatcher == d.ips[id] && b.selection == t.Selection {
				continue
			}
			if err := w.publishSmartDNS(b, t, unclaimed); err != nil {
				b.suspend()
				d.failed[id] = ErrorCodeSmartDNSRouting
				errs = append(errs, err)
			}
			continue
		}
		if t.hasDomains() {
			if err := d.start(); err != nil {
				d.failed[id] = ErrorCodeSmartDNSPool
				errs = append(errs, err)
				continue
			}
		}
		if err := w.bindSmartDNS(t, t.hasDomains() && have.dns.ipv6NAT && a.Ingress.Allow == ""); err != nil {
			d.failed[id] = bindCode(err)
			if d.failed[id] == ErrorCodeListenerFailed {
				errs = append(errs, err)
			}
		}
	}
	conflict := len(conflicts(have)) > 0
	if conflict {
		for id, p := range spec.bridges {
			if p.nonDirect {
				d.failed[id] = ErrorCodeSmartDNSRouting
			}
		}
	}
	if len(d.failed) > 0 && plan == w.gates.newest() {
		fenced := k.render(w.dnsShape(want, have, false))
		after, steps, err := k.applyAll(ctx, fenceWrites(fenced, have), fenced, have, nil)
		have = after
		report.Steps = append(report.Steps, steps...)
		errs = append(errs, err, have.readErr)
	}
	if conflict || have.readErr != nil {
		return have, errors.Join(errs...)
	}
	// A successful ip command alone isn't proof. Read the complete routing
	// decision back before rendering any redirect or high-port exception.
	var routing []change
	guard := slices.Contains(spec.rules, smartDNSGuardRule()) && !have.dns.overlap && have.dns.err == nil
	var rules []string
	for _, t := range plan.slots {
		a := t.Slot.Allocation
		if !a.IsSmartDNS() || d.failed[t.Slot.ID] != "" {
			continue
		}
		if b := d.bound[t.Slot.ID]; b != nil && smartTPROXY(b.listener != nil, d.ips[t.Slot.ID]) {
			rules = append(rules, smartDNSMarkRule(a.Ingress.Interface))
		}
	}
	if guard {
		rules = append(rules, smartDNSGuardRule())
	}
	for _, r := range rules {
		if !slices.Contains(have.rules, r) {
			routing = append(routing, change{kind: ruleAdd, text: r})
		}
	}
	if len(rules) > 0 && !slices.Contains(have.routes, localRoute) {
		routing = append(routing, change{kind: routeAdd, text: localRoute})
	}
	have, steps, err := k.applyAll(ctx, routing, spec, have, nil)
	report.Steps = append(report.Steps, steps...)
	errs = append(errs, err, have.readErr)
	if len(rules) == 0 || !have.bridgesRouting(rules, guard) || plan != w.gates.newest() {
		return have, errors.Join(errs...)
	}
	want.local = have.local
	want.core = false
	spec = k.render(w.dnsShape(want, have, true))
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
		have, steps, err = k.applyWithIPSets(ctx, changes, spec, have, nil)
		report.Steps = append(report.Steps, steps...)
		errs = append(errs, err, have.readErr)
		if !have.bridgesRouting(rules, guard) || guard && (have.dns.overlap || have.dns.err != nil) || plan != w.gates.newest() {
			break
		}
		if slices.ContainsFunc(refs, func(ref chainRef) bool { _, changed := chainChange(spec, have, ref); return changed }) {
			break
		}
	}
	errs = append(errs, k.transitions.observe(have), d.flushIPs(have))
	return have, errors.Join(errs...)
}

func (o kernelObs) needsFailOpen(remove func(string) bool) bool {
	for ref, lines := range o.chains {
		if ref.table != "nat" && ref.builtin != "INPUT" {
			continue
		}
		for _, line := range lines {
			if t, ok := readDNSTarget(ref, line); ok && remove(t.bridge) {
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
	p := t.projectSmartDNS()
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
	exclude := lanPrefixes(addrs)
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
func lanPrefixes(addrs map[string][]netip.Prefix) []netip.Prefix {
	var out []netip.Prefix
	for name, prefixes := range addrs {
		if domain.LANBridge(name) {
			for _, p := range prefixes {
				if p.Addr().Is4() {
					out = append(out, p.Masked())
				}
			}
		}
	}
	slices.SortFunc(out, netip.Prefix.Compare)
	return slices.Compact(out)
}

// Join verified relay decisions to local decisions without mutating the claim.
func (t SlotTarget) smartApplied(s slotShown) slotShown {
	applied := slotShown{routes: map[domain.RuleID]domain.Selection{"": t.Selection}, mode: s.mode}
	for _, r := range t.Rules {
		applied.routes[r.ID] = r.Selection
		applied.lists = append(applied.lists, shownList{rule: r.ID, digest: r.ListDigest})
	}
	for id := range t.projectSmartDNS().core {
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
func (t SlotTarget) currentSmartDNS(plan *Plan) bool {
	if plan == nil {
		return false
	}
	next, ok := plan.target(t.Slot.ID)
	return ok && next.Slot.Allocation == t.Slot.Allocation && next.LocalDomain == t.LocalDomain &&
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
		projection := t.projectSmartDNS()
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

// Publish admission before DNS can issue new answers. During an edit keep
// the last DNS policy until verified, but enforce the new IP blocks at once.
func (w *Worker) publishSmartDNS(b *smartBinding, t SlotTarget, shown slotShown) error {
	ips := w.dns.ips[t.Slot.ID]
	ready := shown.routes != nil
	fresh := w.dns.bound[t.Slot.ID] != b
	var matcher *smartdns.Matcher
	if t.hasDomains() && (fresh || ready) {
		var err error
		matcher, err = w.dns.matcher(t)
		if err != nil {
			return err
		}
	}
	projection := t.projectSmartDNS()
	canDial := func(rule domain.RuleID) bool {
		path, cored := projection.core[rule]
		if !ready || !cored || !t.currentSmartDNS(w.gates.newest()) {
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
	policy := ingress.SmartDNSPolicy{Allow: b.a.Ingress.Allow, ProxyReady: ready}
	if matcher != nil && ready {
		policy.Match = func(name string) (domain.RuleID, bool) {
			hit, ok := matcher.Match(name)
			return hit.RuleID, ok && (hit.Action == smartdns.ActionProxy || hit.Mirror) && canDial(hit.RuleID)
		}
	}
	if ips != nil {
		policy.MatchIP = func(ip netip.Addr) (domain.RuleID, bool, bool) {
			hit, ok := ips.Match(ip)
			return hit.RuleID, ok && hit.Action == smartdns.ActionBlock, ok && hit.Action == smartdns.ActionProxy && canDial(hit.RuleID)
		}
	}
	if err := b.relay.SetPolicy(policy); err != nil {
		return err
	}
	domainsChanged := matcher != nil && (b.matcher != matcher || b.localDomain != t.LocalDomain)
	if !fresh && (ips != b.ipMatcher || b.selection != t.Selection || domainsChanged) {
		if ipSetName(ips) != ipSetName(b.ipMatcher) {
			b.flushed = ""
		}
		b.relay.CloseSessions()
	}
	b.ipMatcher, b.policy, b.verified, b.selection = ips, policy, nil, t.Selection
	if matcher != nil {
		b.matcher, b.localDomain = matcher, t.LocalDomain
		w.dns.server.SetPolicy(b.a.Ingress.Interface, smartdns.Policy{Slot: t.Slot.ID, Matcher: matcher, LocalDomain: t.LocalDomain,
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
	for id, b := range w.dns.bound {
		t, ok := plan.target(id)
		if !ok || b.a != t.Slot.Allocation || w.dns.failed[id] != "" || t.hasDomains() && w.dns.server == nil ||
			!t.currentSmartDNS(w.gates.newest()) {
			b.suspend()
			continue
		}
		projection := t.projectSmartDNS()
		if projection.mirrors && !outputGuardsVerified {
			b.suspend()
			continue
		}
		if len(projection.core) == 0 {
			// Local decisions need no Xray user or readback.
			if b.verified == nil || !b.verified.currentSmartDNS(plan) {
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
			if b.verified != nil && (time.Since(w.coreRead.at) >= readBound || !b.verified.currentSmartDNS(plan) ||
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
