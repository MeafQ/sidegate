package runtime

import (
	"context"
	"errors"
	"fmt"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"

	"sidegate/internal/domain"
	"sidegate/internal/durable"
)

// A Network whose default isn't Direct is held off the WAN by routing as well as by mangle PREROUTING, so
// a firewall rewrite that takes the chain, or a boot before the daemon runs, leaks nothing. A policy rule
// sends the Network's packets to wanGuardTable, which throws private and LAN destinations back to UniFi's
// rules and refuses the rest. TPROXY's packets match markPref first. What else the chain lets out carries
// nativeMark, which the rule passes: a forwarded port's replies, and the addresses in the set of
// what Direct IP rules take, which can be too many for routes of their own.
//
// IPv4 is refused by wanSink. UniFi's loose rp_filter takes a packet in from the WAN only while its source
// has a unicast route from the host it is for, and that lookup matches the rule too, so an unreachable
// default alone would drop what a forwarded port and a Direct address send in. One stands behind the
// sink's route for when the link is gone.
//
// A whole Network's global IPv6 is refused in filter FORWARD, whose TCP reset sends a client to IPv4 at
// once. ip6tables' mangle marks it past the rule to that refusal, and drops in POSTROUTING, in the same
// table, what a filter without the refusal let through.
const (
	// nativeMark is one bit, so UniFi's route marks above markMask stand beside it.
	nativeMark    = 0x800
	wanGuardPref  = 101
	wanGuardTable = 8585
	// wanSink is a WireGuard link with no peer, which answers each packet routed to it with a host
	// unreachable. It is no slot's, so it doesn't have linkPrefix.
	wanSink = "sidegate0"
	// wanGuardLink groups the guard's changes as a link's name groups its own: one that fails holds back
	// the ones after it, and no gate.
	wanGuardLink = "wan guard"
	// wanPingsLink is stopPings' own, while the guard it stops them for isn't on its way out.
	wanPingsLink = "wan guard pings"

	sinkRoute     = "unicast default dev " + wanSink
	fallbackRoute = "unreachable default metric 1"
)

// ipFamilies are the `ip` options for IPv4 and IPv6, by the index of a wanGuard.
var ipFamilies = [2][]string{nil, {"-6"}}

func ipTool(family int) string {
	return strings.Join(append([]string{"ip"}, ipFamilies[family]...), " ")
}

// wanGuard is one address family's half of the guard.
type wanGuard struct {
	rules  []string // `ip rule show` lines at wanGuardPref.
	routes []string // wanGuardTable as `ip route add` takes it, sorted: what throws is before what refuses.

	// Of a readback only.
	sink    bool  // wanSink is there and ours, which IPv4 alone uses.
	foreign bool  // wanGuardTable has someone else's route too, which may let out what ours refuse.
	err     error // Why it couldn't be read.
}

func (g wanGuard) empty() bool { return len(g.rules) == 0 && len(g.routes) == 0 && !g.sink }

// holds says the guard, as read back, refuses what in's clients on bridge send to the WAN.
func (g wanGuard) holds(bridge string, in domain.Ingress) bool {
	return !slices.ContainsFunc(smartSources(in, bridge), func(src netip.Prefix) bool { return !g.refuses(wanGuardRule(bridge, routePrefix(src))) })
}

// refuses says the guard, as read back, refuses what rule sends it.
func (g wanGuard) refuses(rule string) bool {
	return g.err == nil && !g.foreign && (slices.Contains(g.routes, sinkRoute) || slices.Contains(g.routes, fallbackRoute)) && slices.Contains(g.rules, rule)
}

// heldOffWAN says a rule of the guard may still refuse what t's clients on bridge send to the WAN. Only a
// Network whose default is Direct asks, and it has none of its own, so any that covers it is one a failed
// delete left, unless it is that of the Network that has everyone on the bridge: IPv6's, or IPv4's while the
// chain marks t's clients past it. A guard that can't be read may hold one.
func (w *Worker) heldOffWAN(t SlotTarget, bridge string, have kernelObs) bool {
	in := t.Slot.Allocation.Ingress
	for i, g := range have.wan {
		if g.err != nil {
			return true
		}
		held := slices.ContainsFunc(g.rules, func(line string) bool {
			r, _, err := parseRule(line)
			if err != nil {
				return true
			}
			if r.iif != bridge || i == 0 && r.from == "all" && have.passesNative(in, bridge) && w.siblingHasWhole(t.Slot.ID, bridge) {
				return false
			}
			return slices.ContainsFunc(smartSources(in, bridge), func(src netip.Prefix) bool { return !src.IsValid() || r.reaches(src) })
		})
		if held && (i == 0 || !w.siblingBlocksIPv6(t.Slot.ID, bridge)) {
			return true
		}
	}
	return false
}

// passesNative says the chain marks each of in's clients on bridge past the WAN guard.
func (o kernelObs) passesNative(in domain.Ingress, bridge string) bool {
	return slices.Equal(o.jumps[manglePrerouting], []int{0}) && !slices.ContainsFunc(smartSources(in, bridge), func(src netip.Prefix) bool {
		return !slices.Contains(o.chains[manglePrerouting], passNative(bridge, src))
	})
}

// reaches says the rule's source can be one of src's.
func (r ipRule) reaches(src netip.Prefix) bool {
	if from, err := netip.ParsePrefix(r.from); err == nil {
		return from.Overlaps(src)
	}
	from, err := netip.ParseAddr(r.from)
	return err != nil || src.Contains(from) // "all" is no address.
}

// wanGuardLeft says a guard want doesn't have may still refuse someone, now or from the next boot: a rule or
// an IPv6 line of ours stands, or one is in the boot files, or can't be read. No rule names the Network it was
// for, and an edit may have changed what that Network's was, so any one of them counts.
func wanGuardLeft(dataDir string, want kernelSpec, have kernelObs) bool {
	left := func(have, want []string) bool {
		return slices.ContainsFunc(have, func(line string) bool { return !slices.Contains(want, line) })
	}
	for i, path := range WANGuardFiles(dataDir) {
		boot, err := os.ReadFile(path)
		if err != nil && !errors.Is(err, os.ErrNotExist) || have.wan[i].err != nil || left(have.wan[i].rules, want.wan[i].rules) {
			return true
		}
		kept := slices.DeleteFunc(lines(boot), func(line string) bool { return !strings.HasPrefix(line, "rule ") })
		if left(kept, bootRules(want.wan[i].rules)) {
			return true
		}
	}
	return slices.ContainsFunc([]chainRef{filterForward6, manglePrerouting6, manglePostrouting6}, func(ref chainRef) bool {
		return left(have.chains[ref], want.chains[ref])
	})
}

// bootRules are rules as the boot files have them.
func bootRules(rules []string) []string {
	var out []string
	for _, r := range rules {
		out = append(out, strings.Join(ruleCommand("add", r), " "))
	}
	return out
}

// strayPings are guardPings' lines in have that no guard will answer: want has none for them, or the one
// there doesn't refuse. Past them a ping leaves by the WAN.
func strayPings(want kernelSpec, have kernelObs) (stray []string, leaving bool) {
	for _, line := range have.chains[manglePrerouting] {
		words := strings.Fields(line)
		if field(words, "--icmp-type") == "" || field(words, "-j") != "RETURN" {
			continue
		}
		from := "all"
		if src, err := netip.ParsePrefix(field(words, "-s")); err == nil {
			from = routePrefix(src)
		}
		rule := wanGuardRule(field(words, "-i"), from)
		wanted := slices.Contains(want.wan[0].rules, rule)
		if !wanted || !have.wan[0].refuses(rule) {
			stray, leaving = append(stray, line), leaving || !wanted
		}
	}
	return stray, leaving
}

// stopPings takes strayPings out of the chain ahead of everything else, and by themselves, so neither a
// guard's removal nor a chain that can't be written whole leaves them. A guard that leaves waits for it.
func stopPings(want kernelSpec, have kernelObs) (change, bool) {
	stray, leaving := strayPings(want, have)
	if len(stray) == 0 {
		return change{}, false
	}
	text := "*" + manglePrerouting.table + "\n"
	for _, line := range stray {
		text += "-D" + strings.TrimPrefix(line, "-A") + "\n"
	}
	c := change{kind: pingStop, link: wanPingsLink, chain: manglePrerouting, text: text + "COMMIT\n"}
	if leaving {
		c.link = wanGuardLink
	}
	return c, true
}

func wanGuardRule(bridge, from string) string {
	return fmt.Sprintf("%d: from %s fwmark 0/%#x iif %s lookup %d proto %d", wanGuardPref, from, nativeMark, bridge, wanGuardTable, marker)
}

// routePrefix is a prefix as `ip` prints it.
func routePrefix(p netip.Prefix) string {
	switch {
	case p.Bits() <= 0:
		return "all"
	case p.IsSingleIP():
		return p.Addr().String()
	}
	return p.String()
}

// guardWAN adds p, a Network with a non-Direct default, to the guard. An empty matcher means its Direct
// rules took every IPv4 address, so there is nothing of IPv4 to hold.
func (s *kernelSpec) guardWAN(p plumbing, lan, lan6 []netip.Prefix) {
	bridge := p.bridge.Bridge
	if p.ipMatcher == nil || !p.ipMatcher.Empty() {
		for _, src := range smartSources(p.Allocation.Ingress, bridge) {
			s.wan[0].rules = append(s.wan[0].rules, wanGuardRule(bridge, routePrefix(src)))
		}
		private := domain.RoutingExclusions()
		public := slices.DeleteFunc(slices.Clone(lan), func(p netip.Prefix) bool { return slices.ContainsFunc(private, p.Overlaps) })
		s.wan[0].routes = wanGuardRoutes(append(private, public...), sinkRoute, fallbackRoute)
	}
	if p.bridge.whole(p.Allocation.Ingress) {
		s.wan[1].rules = append(s.wan[1].rules, wanGuardRule(bridge, "all"))
		public := slices.DeleteFunc(slices.Clone(lan6), func(p netip.Prefix) bool { return !p.Overlaps(wan6Prefix) })
		s.wan[1].routes = wanGuardRoutes(public, "unreachable "+wan6Prefix.String())
		s.chains[manglePrerouting6] = append(s.chains[manglePrerouting6], passWAN6(bridge))
		s.chains[manglePostrouting6] = []string{dropWAN6}
	}
}

func wanGuardRoutes(throw []netip.Prefix, refuse ...string) []string {
	for _, p := range throw {
		refuse = append(refuse, "throw "+routePrefix(p))
	}
	slices.Sort(refuse)
	return refuse
}

func passWAN6(bridge string) string {
	return "-A sidegate-prerouting -d " + wan6Prefix.String() + " -i " + bridge + markNative
}

var (
	markNative = fmt.Sprintf(" -j MARK --set-xmark %#x/%#x", nativeMark, nativeMark)
	dropWAN6   = "-A sidegate-postrouting -d " + wan6Prefix.String() + " ! -o br+ " + markMatch(nativeMark) + " -j DROP"
)

// readWANGuard reads the guard, whose IPv4 rules are in what `ip rule show` said. Once it is known to be
// gone, it isn't looked for again until one is wanted. Until then a failed read is a fault even with none
// wanted, since a guard left behind goes on refusing. Someone else's route is one only beside a guard.
func (k *kernel) readWANGuard(ctx context.Context, want kernelSpec, rules4 []byte, obs *kernelObs) {
	rules, err := readWANGuardRules(rules4)
	obs.wan = [2]wanGuard{{rules: rules, err: err}}
	wanted := !want.wan[0].empty() || !want.wan[1].empty()
	if k.wanGuardGone && !wanted && err == nil && len(rules) == 0 {
		return
	}
	obs.wan[0].sink = linkOwned(wanSink)
	if out, err := k.run(ctx, nil, "ip", "-6", "-N", "rule", "show"); err != nil {
		obs.wan[1].err = err
	} else {
		obs.wan[1].rules, obs.wan[1].err = readWANGuardRules(out)
	}
	k.wanGuardGone = true
	for i, family := range ipFamilies {
		g := &obs.wan[i]
		var foreign []string
		if g.err == nil {
			out, err := k.run(ctx, nil, "ip", append(slices.Clone(family), "-N", "route", "show", "table", strconv.Itoa(wanGuardTable))...)
			if err != nil && !strings.Contains(err.Error(), "FIB table does not exist") {
				g.err = err
			}
			g.routes, foreign = readWANGuardRoutes(out)
			g.foreign = len(foreign) > 0
		}
		k.wanGuardGone = k.wanGuardGone && g.err == nil && g.empty()
		if g.err != nil {
			obs.wanErr = errors.Join(obs.wanErr, fmt.Errorf("reading the IPv%d WAN guard: %w", 4+2*i, g.err))
		} else if wanted && g.foreign {
			obs.wanErr = errors.Join(obs.wanErr, fmt.Errorf("foreign route %q in table %d", foreign[0], wanGuardTable))
		}
	}
}

func readWANGuardRules(out []byte) ([]string, error) {
	var ours []string
	for _, line := range lines(out) {
		r, pref, err := parseRule(line)
		if err != nil {
			return nil, err
		}
		if pref == wanGuardPref && domain.LANBridge(r.iif) && r.text == wanGuardRule(r.iif, r.from) {
			ours = append(ours, r.text)
		}
	}
	return ours, nil
}

// readWANGuardRoutes splits the table into ours, as wanGuardRoutes writes them, and anyone else's. `ip -N`
// prints a route's type as a number and leaves a unicast one's out.
func readWANGuardRoutes(out []byte) (ours, foreign []string) {
	types := map[string]string{rtnThrow: "throw", rtnUnreachable: "unreachable"}
	for _, line := range lines(out) {
		f := strings.Fields(line)
		route := "unicast " + f[0] + " dev " + field(f, "dev")
		if kind := types[f[0]]; kind != "" && len(f) > 1 {
			route = kind + " " + f[1]
			if metric := field(f, "metric"); metric != "" && metric != "1024" { // IPv6 prints its default.
				route += " metric " + metric
			}
		}
		if field(f, "proto") == strconv.Itoa(marker) {
			ours = append(ours, route)
		} else {
			foreign = append(foreign, line)
		}
	}
	slices.Sort(ours)
	return ours, foreign
}

// wanGuardChanges take the guard in have to want's. The rules nothing wants go before any chain is
// written, so a Network set to Direct is never held by what its last exit needed. The table is whole
// before a rule looks it up: `ip -batch` stops at the first line that fails, and that holds back the
// rules after it too.
func wanGuardChanges(want kernelSpec, have kernelObs) []change {
	var out []change
	if c, ok := stopPings(want, have); ok {
		out = append(out, c)
	}
	for i := range ipFamilies {
		out = append(out, want.wan[i].changes(have.wan[i], i)...)
	}
	return out
}

func (g wanGuard) changes(have wanGuard, family int) []change {
	if have.err != nil {
		return nil
	}
	var out []change
	add := func(kind changeKind, text string) {
		out = append(out, change{kind: kind, link: wanGuardLink, family: family, text: text})
	}
	for _, r := range have.rules {
		if !slices.Contains(g.rules, r) {
			add(ruleDelete, r)
		}
	}
	table := addRoutes(slices.DeleteFunc(slices.Clone(g.routes), func(r string) bool { return slices.Contains(have.routes, r) }), have.sink)
	for _, r := range slices.Backward(have.routes) {
		if !slices.Contains(g.routes, r) {
			table += wanGuardRoute("del", r)
		}
	}
	if have.sink && len(g.routes) == 0 {
		table += "link del dev " + wanSink + "\n"
	}
	if table != "" {
		add(wanTableWrite, table)
	}
	for _, r := range g.rules {
		if !slices.Contains(have.rules, r) {
			add(ruleAdd, r)
		}
	}
	return out
}

// addRoutes is the `ip -batch` input that adds routes to the table, and wanSink unless it is there.
func addRoutes(routes []string, sink bool) string {
	var b strings.Builder
	for _, r := range routes {
		if r == sinkRoute {
			if !sink {
				fmt.Fprintf(&b, "link add dev %s group %d type wireguard\n", wanSink, linkGroup)
			}
			fmt.Fprintf(&b, "link set dev %s up\n", wanSink)
		}
		b.WriteString(wanGuardRoute("add", r))
	}
	return b.String()
}

func wanGuardRoute(verb, route string) string {
	return fmt.Sprintf("route %s %s table %d proto %d\n", verb, route, wanGuardTable, marker)
}

// WANGuardFiles are where the guard is kept for the next boot: `ip -batch` input for IPv4 and for IPv6.
func WANGuardFiles(dataDir string) [2]string {
	return [2]string{filepath.Join(dataDir, "wan-guard"), filepath.Join(dataDir, "wan-guard6")}
}

// keepWANGuard leaves the guard that stands where the boot unit reads it, once have shows it as want has
// it, and nothing where there is none.
func keepWANGuard(dataDir string, want kernelSpec, have kernelObs) error {
	var errs []error
	for i, path := range WANGuardFiles(dataDir) {
		g := want.wan[i]
		if have.wan[i].err != nil || len(g.changes(have.wan[i], i)) > 0 {
			continue
		}
		batch := addRoutes(g.routes, false)
		for _, r := range bootRules(g.rules) {
			batch += r + "\n"
		}
		if batch == "" {
			errs = append(errs, durable.RemoveIfPresent(path))
		} else if kept, err := os.ReadFile(path); err != nil || string(kept) != batch {
			errs = append(errs, durable.WriteFileAtomic(path, []byte(batch), 0o600))
		}
	}
	return errors.Join(errs...)
}

// DropWANGuard takes the guard, its boot files and its ip6tables chains away, and what refuses for the VPN
// Clients, for a daemon that doesn't know them and could never lift them. No daemon runs meanwhile.
func DropWANGuard(ctx context.Context, dataDir, runDir string) error {
	if err := os.MkdirAll(runDir, 0o700); err != nil {
		return err
	}
	lock, err := lockWithin(ctx, filepath.Join(runDir, "runtime.lock"), commandTimeout)
	if err != nil {
		return err
	}
	defer lock.Close()
	k := &kernel{tools: newTools(lock)}
	have := k.observe(ctx, kernelSpec{})
	changes := wanGuardChanges(kernelSpec{}, have)
	for _, ref := range []chainRef{manglePrerouting6, manglePostrouting6, filterForward} {
		if c, ok := chainChange(kernelSpec{}, have, ref); ok {
			changes = append(changes, c)
		}
	}
	have, _, err = k.applyAll(ctx, changes, kernelSpec{}, have, nil)
	return errors.Join(have.readErr, have.wan[0].err, have.wan[1].err, err, keepWANGuard(dataDir, kernelSpec{}, have), wanGuardGone(dataDir, have))
}

// wanGuardGone is what have still shows of the guard, or the boot files would bring back. A tool that
// answered is no proof: the daemon that comes next can't lift what stayed.
func wanGuardGone(dataDir string, have kernelObs) error {
	var errs []error
	for i, path := range WANGuardFiles(dataDir) {
		for _, rule := range have.wan[i].rules {
			errs = append(errs, fmt.Errorf("the IPv%d WAN guard is still there: %s", 4+2*i, rule))
		}
		if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
			errs = append(errs, fmt.Errorf("the IPv%d WAN guard's boot file is still there: %s", 4+2*i, path))
		}
	}
	return errors.Join(errs...)
}
