package runtime

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"maps"
	"math/bits"
	"net/netip"
	"os"
	"os/exec"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"syscall"

	"sidegate/internal/domain"
	"sidegate/internal/netdiag"
	"sidegate/internal/smartdns"
)

const smartIPSetPrefix = "sg4_"

// nextIPSet ends the name of a set being filled, which no rule names: one a killed restore left goes with
// the sweep.
const nextIPSet = "_next"

var ownedIPSet = regexp.MustCompile("^" + smartIPSetPrefix + "[0-9a-f]{12}(" + nextIPSet + ")?$")

func ipSetName(m *smartdns.IPMatcher) string {
	if m.Empty() {
		return ""
	}
	return smartIPSetPrefix + m.CandidateDigest()
}

// directSetName is the set of what m's Direct rules take from a default that isn't Direct.
func directSetName(m *smartdns.IPMatcher) string {
	if m.DirectDigest() == "" {
		return ""
	}
	return smartIPSetPrefix + m.DirectDigest()
}

// ipSets are the kernel sets m's rules match, by name.
func ipSets(m *smartdns.IPMatcher) map[string][]netip.Prefix {
	sets := map[string][]netip.Prefix{}
	if name := ipSetName(m); name != "" {
		sets[name] = m.CandidateCIDRs()
	}
	if name := directSetName(m); name != "" {
		sets[name] = m.DirectCIDRs()
	}
	return sets
}

type ipSetHeader struct {
	references, entries int
}

type ipSetHeaders map[string]ipSetHeader

// A missing field must never be interpreted as zero references. Other sets
// can have entirely different headers and are outside our ownership.
func parseIPSets(out []byte) (ipSetHeaders, error) {
	sets := ipSetHeaders{}
	var name string
	for _, line := range lines(out) {
		key, value, _ := strings.Cut(line, ": ")
		if key == "Name" {
			name = value
			if ownedIPSet.MatchString(name) {
				sets[name] = ipSetHeader{-1, -1}
			}
			continue
		}
		h, owned := sets[name]
		if !owned || key != "References" && key != "Number of entries" {
			continue
		}
		n, err := strconv.Atoi(value)
		if err != nil || n < 0 {
			return nil, fmt.Errorf("ipset %s: invalid %s", name, line)
		}
		if key == "References" {
			h.references = n
		} else {
			h.entries = n
		}
		sets[name] = h
	}
	for name, h := range sets {
		if h.references < 0 || h.entries < 0 {
			return nil, fmt.Errorf("ipset %s: incomplete header", name)
		}
	}
	return sets, nil
}

// timeout returns 127 for a missing binary. Some kernels without ip_set
// reject the protocol query with EINVAL, which alone is ambiguous.
var ipSetKernelError = regexp.MustCompile(`^ipset v[0-9]+(?:\.[0-9]+)+: Kernel error received: (Protocol not supported|Operation not supported|Invalid argument)$`)

func ipSetUnavailable(err error) bool {
	if errors.Is(err, os.ErrNotExist) {
		return true
	}
	exit, ok := errors.AsType[*exec.ExitError](err)
	if !ok {
		return false
	}
	if exit.ExitCode() == 127 {
		return true
	}
	match := ipSetKernelError.FindSubmatch(bytes.TrimSpace(exit.Stderr))
	if exit.ExitCode() != 1 || match == nil {
		return false
	}
	if string(match[1]) == "Invalid argument" {
		if _, err := os.Stat("/sys/module"); err != nil {
			return false
		}
		_, err := os.Stat("/sys/module/ip_set")
		return errors.Is(err, os.ErrNotExist)
	}
	return true
}

func (k *kernel) observeIPSets(ctx context.Context, required bool) (ipSetHeaders, error) {
	out, err := k.run(ctx, nil, "ipset", "list", "-t")
	if err != nil {
		if !required && ipSetUnavailable(err) {
			return nil, nil
		}
		return nil, err
	}
	return parseIPSets(out)
}

func ipSetSize(n int) int {
	return 1 << bits.Len(uint(max(n, 64)-1))
}

// ensureIPSets puts each of sets that isn't in the kernel whole there, and into have.
func (k *kernel) ensureIPSets(ctx context.Context, sets map[string][]netip.Prefix, have *kernelObs) (steps []string, err error) {
	for _, name := range slices.Sorted(maps.Keys(sets)) {
		live, ok := have.ipsets[name]
		if live.entries == len(sets[name]) {
			continue
		}
		if err := k.replaceIPSet(ctx, name, sets[name], ok); err != nil {
			return steps, err
		}
		if have.ipsets == nil {
			have.ipsets = ipSetHeaders{}
		}
		have.ipsets[name] = ipSetHeader{live.references, len(sets[name])}
		steps = append(steps, "ipset restore "+name)
	}
	return steps, nil
}

// replaceIPSet fills a set beside name and gives it the name once it holds every address, so no packet
// meets a set that is part full. A swap leaves the rules that name it in place.
func (k *kernel) replaceIPSet(ctx context.Context, name string, cidrs []netip.Prefix, live bool) error {
	next := name + nextIPSet
	if !ownedIPSet.MatchString(next) || len(cidrs) > smartdns.MaxCompiledIPSetEntries {
		return fmt.Errorf("invalid ipset %q (%d entries)", name, len(cidrs))
	}
	var payload bytes.Buffer
	payload.Grow(100 + len(cidrs)*45)
	// With -! a set a killed restore left is taken as it is, and filled anew.
	fmt.Fprintf(&payload, "create %s hash:net family inet hashsize %d maxelem %d\nflush %s\n", next,
		ipSetSize(len(cidrs)/2), min(ipSetSize(len(cidrs)), smartdns.MaxCompiledIPSetEntries), next)
	for _, p := range cidrs {
		payload.WriteString("add ")
		payload.WriteString(next)
		payload.WriteByte(' ')
		payload.Write(append(p.AppendTo(payload.AvailableBuffer()), '\n'))
	}
	k.ipsetsClean = false
	if _, err := k.exec(ctx, toolCall{changes: true, timeout: ipsetRestoreTimeout, stdin: payload.Bytes(), name: "ipset", args: []string{"restore", "-!"}}); err != nil {
		return err
	}
	out, err := k.run(ctx, nil, "ipset", "list", "-t", next)
	if err != nil {
		return err
	}
	sets, err := parseIPSets(out)
	if err != nil {
		return err
	}
	if h := sets[next]; h.entries != len(cidrs) {
		return fmt.Errorf("ipset %s: got %d entries, want %d", name, h.entries, len(cidrs))
	}
	if !live {
		_, err := k.change(ctx, nil, "ipset", "rename", next, name)
		return err
	}
	if _, err := k.change(ctx, nil, "ipset", "swap", next, name); err != nil {
		return err
	}
	// The name holds every address now. One that stays under the other goes with the sweep.
	k.change(ctx, nil, "ipset", "destroy", next)
	return nil
}

// Both the early DNS gate and normal convergence write the same chains.
// Prepare every digest before publishing any reference. On failure we can
// still close gates and repair independent chains such as the core guards.
func (k *kernel) applyWithIPSets(ctx context.Context, changes []change, want kernelSpec, have kernelObs, open openFunc) (kernelObs, []string, error) {
	var steps []string
	var setErr error
	if len(want.ipsets) > 0 {
		if setErr = have.ipsetErr; setErr == nil {
			steps, setErr = k.ensureIPSets(ctx, want.ipsets, &have)
		}
	}
	if setErr != nil {
		changes = slices.DeleteFunc(changes, func(c change) bool {
			return c.kind == linkUp || c.kind == chainWrite && strings.Contains(c.text, "--match-set "+smartIPSetPrefix)
		})
	}
	after, done, err := k.applyAll(ctx, changes, want, have, open)
	steps = append(steps, done...)
	if setErr != nil {
		return after, steps, errors.Join(err, setErr)
	}
	if after.readErr != nil || after.ipsetErr != nil {
		return after, steps, errors.Join(err, after.ipsetErr)
	}
	// applyAll rereads references after the table commits, including on a
	// partial failure. No write means the original snapshot is still current.
	for _, name := range slices.Sorted(maps.Keys(after.ipsets)) {
		if !ownedIPSet.MatchString(name) || want.ipsets[name] != nil || after.ipsets[name].references != 0 {
			continue
		}
		if _, dropErr := k.change(ctx, nil, "ipset", "destroy", name); dropErr != nil &&
			!errors.Is(dropErr, os.ErrNotExist) && !strings.Contains(dropErr.Error(), "set with the given name does not exist") {
			err = errors.Join(err, dropErr)
			continue
		}
		delete(after.ipsets, name)
		steps = append(steps, "ipset destroy "+name)
	}
	k.ipsetsClean = len(after.ipsets) == 0
	return after, steps, err
}

func (o kernelObs) hasIPSet(m *smartdns.IPMatcher) bool {
	for name, cidrs := range ipSets(m) {
		if o.ipsetErr != nil || o.ipsets[name].entries != len(cidrs) {
			return false
		}
	}
	return true
}

// Conntrack has no ingress interface. Use the same allowlist and connected
// subnets of the bridge as the relay and spare all gateway endpoints.
func ipSetClients(n dnsNetworks, in domain.Ingress, bridge BridgeBinding, matcher *smartdns.IPMatcher) netdiag.ConntrackMatcher {
	listed, err := in.AllowPrefixes()
	if err != nil {
		return func(netdiag.ConntrackEntry) bool { return false }
	}
	var connected []netip.Prefix
	if in.Allow == "" || in.HasWhole(bridge.Bridge) {
		connected = bridge.Prefixes
	}
	return func(e netdiag.ConntrackEntry) bool {
		o := e.Orig
		if !o.SrcIP.Is4() || !o.SrcIP.IsGlobalUnicast() || n.local[o.SrcIP] || n.local[o.DstIP] {
			return false
		}
		if _, ok := matcher.Match(o.DstIP); !ok {
			return false
		}
		from := func(p netip.Prefix) bool { return p.Contains(o.SrcIP) }
		return slices.ContainsFunc(connected, from) || slices.ContainsFunc(listed, from) && !n.connectedLAN(o.SrcIP, bridge.Bridge)
	}
}

type removeConntrack func(uint8, netdiag.ConntrackMatcher) (int, error)

// Wait for all three tables to reference the new set. A failed netlink
// sweep stays due even if the next reconciliation has no writes.
func (d *smartRuntime) flushIPv4(have kernelObs, remove removeConntrack) error {
	var pending []*smartBinding
	for _, b := range d.bound {
		name := ipSetName(b.ipMatcher)
		if name == "" || !have.bridgeRouting(b.bridge.Bridge, b.listener != nil) || !b.plumbed(have) {
			b.flushed = ""
		} else if b.flushed != name || !sameClients(b.flushedFor, b.a.Ingress, b.bridge.Bridge) {
			pending = append(pending, b)
		}
	}
	if len(pending) == 0 {
		return nil
	}
	n := dnsClients(have.addrs)
	var matches []netdiag.ConntrackMatcher
	for _, b := range pending {
		match := ipSetClients(n, b.a.Ingress, b.bridge, b.ipMatcher)
		if b.flushed == ipSetName(b.ipMatcher) {
			// Only newly covered sources need eviction on an allow-list edit.
			kept := ipSetClients(n, b.flushedFor, b.bridge, b.ipMatcher)
			matches = append(matches, func(e netdiag.ConntrackEntry) bool { return match(e) && !kept(e) })
		} else {
			matches = append(matches, match)
		}
	}
	_, err := remove(netdiag.AFInet, func(e netdiag.ConntrackEntry) bool {
		return slices.ContainsFunc(matches, func(match netdiag.ConntrackMatcher) bool { return match(e) })
	})
	if err != nil {
		return fmt.Errorf("Smart DNS IPv4 conntrack: %w", err)
	}
	for _, b := range pending {
		b.flushed = ipSetName(b.ipMatcher)
		b.flushedFor = b.a.Ingress
	}
	return nil
}

// Record the previous NAT scope before a binding, its Allow, or its set
// disappears. A rule read after a restart may no longer have a live matcher.
type quicScope struct {
	slot   domain.SlotID
	bridge string
	src    netip.Prefix
	fake   bool
	ips    *smartdns.IPMatcher
}

func (d *smartRuntime) observeScopes(have kernelObs) {
	maps.DeleteFunc(d.flushed6, func(bridge string, _ bool) bool { return !have.blocksWAN6(bridge) })
	owners := map[smartSource]domain.SlotID{}
	for key, b := range d.bound {
		for _, src := range smartSources(b.a.Ingress, key.bridge) {
			owners[smartSource{key.bridge, sourceCIDR(src)}] = key.slot
		}
	}
	for _, line := range have.chains[natPrerouting] {
		if !strings.Contains(line, "--dport 443 ") || !strings.HasSuffix(line, fmt.Sprintf(" -j REDIRECT --to-ports %d", domain.SmartDNSRejectUDPPort)) {
			continue
		}
		words := strings.Fields(line)
		q := quicScope{bridge: field(words, "-i"), fake: field(words, "-d") == smartdns.ReservedPrefix.String()}
		set := field(words, "--match-set")
		if !domain.LANBridge(q.bridge) || !q.fake && !ownedIPSet.MatchString(set) {
			continue
		}
		if src := field(words, "-s"); src != "" {
			var err error
			if q.src, err = netip.ParsePrefix(src); err != nil {
				continue
			}
		}
		q.slot = owners[smartSource{q.bridge, field(words, "-s")}]
		if q.slot == "" {
			q.slot = d.quic[line].slot
		}
		if !q.fake {
			for _, m := range d.ips {
				if ipSetName(m) == set {
					q.ips = m
					break
				}
			}
		}
		if d.quic == nil {
			d.quic = make(map[string]quicScope)
		}
		if q.ips != nil || d.quic[line].ips == nil {
			d.quic[line] = q
		}
	}
}

func (q quicScope) selects(n dnsNetworks, e netdiag.ConntrackEntry) bool {
	o, r := e.Orig, e.Reply
	if o.Proto != syscall.IPPROTO_UDP || o.DstPort != 443 || r.Proto != o.Proto || r.SrcPort != domain.SmartDNSRejectUDPPort ||
		r.DstIP != o.SrcIP || r.DstPort != o.SrcPort || n.local[o.SrcIP] || !n.onBridge(q.bridge, r.SrcIP) {
		return false
	}
	if q.src.IsValid() {
		if !q.src.Contains(o.SrcIP) {
			return false
		}
	} else if !slices.ContainsFunc(n.addrs[q.bridge], func(p netip.Prefix) bool { return p.Contains(o.SrcIP) }) {
		return false
	}
	if q.fake {
		return smartdns.ReservedPrefix.Contains(o.DstIP) && !smartdns.ServicePrefix.Contains(o.DstIP)
	}
	if q.ips == nil {
		return !smartdns.ReservedPrefix.Contains(o.DstIP) && !n.local[o.DstIP]
	}
	_, hit := q.ips.Match(o.DstIP)
	return hit
}

func (d *smartRuntime) flushQUIC(have kernelObs) error {
	var retired, active []quicScope
	for line, scope := range d.quic {
		if slices.Contains(have.chains[natPrerouting], line) {
			active = append(active, scope)
		} else {
			retired = append(retired, scope)
		}
	}
	if len(retired) == 0 {
		return nil
	}
	n := dnsClients(have.addrs)
	_, err := netdiag.DeleteConntrack(netdiag.AFInet, func(e netdiag.ConntrackEntry) bool {
		covers := func(q quicScope) bool { return q.selects(n, e) }
		return slices.ContainsFunc(retired, covers) && !slices.ContainsFunc(active, covers)
	})
	if err != nil {
		return fmt.Errorf("Smart DNS QUIC conntrack: %w", err)
	}
	maps.DeleteFunc(d.quic, func(line string, _ quicScope) bool { return !slices.Contains(have.chains[natPrerouting], line) })
	return nil
}

func (d *smartRuntime) flushIPv6(have kernelObs, remove removeConntrack) error {
	var prefixes []netip.Prefix
	var bridges []string
	for bridge, addrs := range have.addrs {
		if !domain.LANBridge(bridge) || d.flushed6[bridge] || !have.blocksWAN6(bridge) {
			continue
		}
		bridges = append(bridges, bridge)
		for _, p := range addrs {
			if p.Addr().Is6() && !p.Addr().IsLinkLocalUnicast() {
				prefixes = append(prefixes, p.Masked())
			}
		}
	}
	if len(prefixes) > 0 {
		n := dnsClients(have.addrs)
		_, err := remove(netdiag.AFInet6, func(e netdiag.ConntrackEntry) bool {
			src, dst := e.Orig.SrcIP, e.Orig.DstIP
			return wan6Prefix.Contains(dst) && !n.local[dst] && !n.connectedLAN(dst, "") &&
				!src.IsLinkLocalUnicast() && !n.local[src] && slices.ContainsFunc(prefixes, func(p netip.Prefix) bool { return p.Contains(src) })
		})
		if err != nil {
			return fmt.Errorf("Smart DNS IPv6 conntrack: %w", err)
		}
	}
	for _, bridge := range bridges {
		if d.flushed6 == nil {
			d.flushed6 = make(map[string]bool)
		}
		d.flushed6[bridge] = true
	}
	return nil
}

func (d *smartRuntime) cleanupPending(have kernelObs, key smartBridgeKey, in domain.Ingress) bool {
	bridge := key.bridge
	if b := d.bound[key]; b != nil {
		if name := ipSetName(b.ipMatcher); name != "" && (b.flushed != name || !sameClients(b.flushedFor, in, bridge)) {
			return true
		}
	}
	// An absent bridge has no connected sources to flush. Its first
	// appearance will trigger flushIPv6, even if a fence is already up.
	if have.takesWhole(in, bridge) && len(have.addrs[bridge]) != 0 && have.blocksWAN6(bridge) && !d.flushed6[bridge] {
		return true
	}
	for line, q := range d.quic {
		if q.slot == key.slot && q.bridge == bridge && !slices.Contains(have.chains[natPrerouting], line) {
			return true
		}
	}
	return false
}

func (d *smartRuntime) flushIPs(have kernelObs) error {
	if have.readErr != nil {
		return have.readErr
	}
	d.observeScopes(have)
	return errors.Join(d.flushIPv4(have, netdiag.DeleteConntrack), d.flushQUIC(have), d.flushIPv6(have, netdiag.DeleteConntrack))
}
