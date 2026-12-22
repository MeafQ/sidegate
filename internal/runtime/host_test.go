package runtime

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"sidegate/internal/domain"
)

func hostPlumbing(open bool) plumbing {
	return plumbing{Slot: "host", Allocation: domain.HostAllocation(), Open: open}
}

// observedHost is what inspection would read back after spec was applied exactly, the host's gate with it.
func observedHost(spec kernelSpec) kernelObs {
	obs := observed(spec)
	obs.hostRead, obs.hostUp = true, spec.hostUp
	return obs
}

// The host slot alone needs what every slot shares: table 100's route, rule 99, and the core's guards on
// its listener. It has no link and no tunnel, and raw holds only the core's untracked UDP.
func TestTheHostSlotAloneHasTheSharedPlumbing(t *testing.T) {
	spec := (&kernel{}).render(kernelWant{slots: []plumbing{hostPlumbing(true)}, core: true})
	if !slices.Equal(spec.rules, []string{markRule()}) || !slices.Equal(spec.routes, []string{localRoute}) {
		t.Errorf("rules %q, routes %q", spec.rules, spec.routes)
	}
	if len(spec.links) != 0 {
		t.Errorf("links %v", spec.links)
	}
	if len(spec.chains[rawPrerouting]) != 0 ||
		!slices.Equal(spec.chains[rawOutput], []string{"-A sidegate-output -p udp -m mark --mark 0x172/0xffff -j CT --notrack"}) {
		t.Errorf("raw PREROUTING %q, raw OUTPUT %q", spec.chains[rawPrerouting], spec.chains[rawOutput])
	}
	if spec.host != "host" || !spec.hostUp {
		t.Errorf("host gate %q up %t", spec.host, spec.hostUp)
	}
	guard := strings.Join(spec.chains[filterOutput], "\n")
	for _, want := range []string{
		"-A sidegate-output -d 127.0.0.1/32 -o lo -p tcp -m multiport --dports 12349 -m owner --uid-owner 1-4294967294 -j REJECT --reject-with tcp-reset",
		"-A sidegate-output -o lo -p tcp -m mark --mark 0xc000/0xc000 -m multiport --dports 12349 -j REJECT --reject-with tcp-reset",
	} {
		if !strings.Contains(guard, want) {
			t.Errorf("the core's guard lacks %q:\n%s", want, guard)
		}
	}
	if _, held := spec.chains[mangleOutput]; held {
		t.Error("a host slot that takes no one has a mangle OUTPUT chain")
	}
}

// The host's lines, as iptables-save 1.8.7 prints each, so a pass reads back what it wrote.
func TestTheHostSlotsLinesAreCanonical(t *testing.T) {
	spec := (&kernel{}).render(kernelWant{slots: []plumbing{hostPlumbing(false)}, core: true,
		owners: hostOwners{uids: []uint32{1000, 999}, gid: osGID}})
	want := map[chainRef][]string{
		rawOutput: {"-A sidegate-output -p udp -m mark --mark 0x172/0xffff -j CT --notrack"},
		manglePrerouting: {
			"-A sidegate-prerouting -i lo -m mark --mark 0x1fd/0xffff -m addrtype --dst-type LOCAL -j RETURN",
			"-A sidegate-prerouting -i lo -p tcp -m mark --mark 0x1fd/0xffff -j TPROXY --on-port 12349 --on-ip 127.0.0.1 --tproxy-mark 0x169/0xffffffff",
			"-A sidegate-prerouting -i lo -p udp -m mark --mark 0x1fd/0xffff -j TPROXY --on-port 12349 --on-ip 127.0.0.1 --tproxy-mark 0x169/0xffffffff",
		},
		filterInput: {
			"-A sidegate-input -i lo -m mark --mark 0x169 -j ACCEPT",
			"-A sidegate-input -i lo -m mark --mark 0x172/0xffff -j ACCEPT",
		},
		mangleOutput: {
			"-A sidegate-output -m addrtype --dst-type LOCAL -j RETURN",
			"-A sidegate-output -o br+ -j RETURN",
			"-A sidegate-output -d 0.0.0.0/8 -j RETURN",
			"-A sidegate-output -d 10.0.0.0/8 -j RETURN",
			"-A sidegate-output -d 100.64.0.0/10 -j RETURN",
			"-A sidegate-output -d 127.0.0.0/8 -j RETURN",
			"-A sidegate-output -d 169.254.0.0/16 -j RETURN",
			"-A sidegate-output -d 172.16.0.0/12 -j RETURN",
			"-A sidegate-output -d 192.168.0.0/16 -j RETURN",
			"-A sidegate-output -d 198.18.0.0/15 -j RETURN",
			"-A sidegate-output -d 224.0.0.0/4 -j RETURN",
			"-A sidegate-output -d 240.0.0.0/4 -j RETURN",
			"-A sidegate-output -m conntrack --ctstate NEW -m owner --uid-owner 999 -j CONNMARK --set-xmark 0x400/0x400",
			"-A sidegate-output -m conntrack --ctstate NEW -m owner --uid-owner 1000 -j CONNMARK --set-xmark 0x400/0x400",
			"-A sidegate-output -m conntrack --ctstate NEW -m owner --gid-owner 998 -j CONNMARK --set-xmark 0x400/0x400",
			"-A sidegate-output -p tcp -m connmark --mark 0x400/0x400 -m conntrack --ctdir ORIGINAL -j MARK --set-xmark 0x1fd/0xffff",
			"-A sidegate-output -p udp -m connmark --mark 0x400/0x400 -m conntrack --ctdir ORIGINAL -j MARK --set-xmark 0x1fd/0xffff",
		},
	}
	for ref, lines := range want {
		if !slices.Equal(spec.chains[ref], lines) {
			t.Errorf("%s %s %s:\n%s\nwant:\n%s", ref.tool, ref.table, ref.chain, strings.Join(spec.chains[ref], "\n"), strings.Join(lines, "\n"))
		}
	}
	v6 := spec.chains[filterOutput6]
	rejects := []string{
		"-A sidegate-output -d 2000::/3 ! -o lo -p tcp -m owner --uid-owner 999 -j REJECT --reject-with tcp-reset",
		"-A sidegate-output -d 2000::/3 ! -o lo -m owner --uid-owner 999 -j REJECT --reject-with icmp6-port-unreachable",
		"-A sidegate-output -d 2000::/3 ! -o lo -p tcp -m owner --uid-owner 1000 -j REJECT --reject-with tcp-reset",
		"-A sidegate-output -d 2000::/3 ! -o lo -m owner --uid-owner 1000 -j REJECT --reject-with icmp6-port-unreachable",
		"-A sidegate-output -d 2000::/3 ! -o lo -p tcp -m owner --gid-owner 998 -j REJECT --reject-with tcp-reset",
		"-A sidegate-output -d 2000::/3 ! -o lo -m owner --gid-owner 998 -j REJECT --reject-with icmp6-port-unreachable",
	}
	if !slices.Equal(v6[len(v6)-len(rejects):], rejects) || !slices.Equal(v6[:len(v6)-len(rejects)], markGuard("ip6tables", []plumbing{hostPlumbing(false)})) {
		t.Errorf("ip6tables OUTPUT:\n%s", strings.Join(v6, "\n"))
	}
	for _, line := range v6 {
		if strings.HasSuffix(line, "-j RETURN") {
			t.Errorf("the IPv6 guard chain returns early: %s", line)
		}
	}
	for _, line := range spec.chains[mangleOutput] {
		if strings.Contains(line, "ACCEPT") {
			t.Errorf("mangle OUTPUT ends UniFi's own marking: %s", line)
		}
	}

	// The chains read back as written, so a pass after the write changes nothing.
	have := kernelObs{chains: map[chainRef][]string{}, jumps: map[chainRef][]int{}}
	for _, tool := range []string{"iptables", "ip6tables"} {
		chains, jumps := parseSave([]byte(saveOf(spec, tool)), tool)
		for ref, lines := range chains {
			have.chains[ref], have.jumps[ref] = lines, jumps[ref]
		}
	}
	for _, c := range diff(spec, have) {
		if c.kind == chainWrite {
			t.Errorf("written chains read back changed: %s", c)
		}
	}
}

// The core's host UDP is untracked in raw OUTPUT, and stays so across lo, so its full-cone replies never
// make a peer the ORIGINAL side of a user's flow. Its TCP stays tracked. raw PREROUTING holds the pxa
// links alone, and without the host slot raw OUTPUT is gone.
func TestTheCoresHostUDPIsUntracked(t *testing.T) {
	k := &kernel{}
	spec := k.render(kernelWant{slots: []plumbing{labPlumbing(1, true), hostPlumbing(true)}, core: true, owners: hostOwners{gid: osGID}})
	if want := []string{"-A sidegate-prerouting -i pxa1 -j CT --notrack"}; !slices.Equal(spec.chains[rawPrerouting], want) {
		t.Errorf("raw PREROUTING:\n%s", strings.Join(spec.chains[rawPrerouting], "\n"))
	}
	for _, ref := range []chainRef{rawPrerouting, rawOutput} {
		for _, line := range spec.chains[ref] {
			if strings.Contains(line, "-p tcp") {
				t.Errorf("raw %s leaves TCP untracked: %s", ref.builtin, line)
			}
		}
	}
	save := saveOf(spec, "iptables")
	for _, want := range []string{"-A OUTPUT -j sidegate-output", "-A sidegate-output -p udp -m mark --mark 0x172/0xffff -j CT --notrack"} {
		if !strings.Contains(save, want) {
			t.Errorf("iptables-save lacks %q:\n%s", want, save)
		}
	}
	have := kernelObs{chains: map[chainRef][]string{}, jumps: map[chainRef][]int{}}
	chains, jumps := parseSave([]byte(save), "iptables")
	for ref, lines := range chains {
		have.chains[ref], have.jumps[ref] = lines, jumps[ref]
	}
	if c, ok := chainChange(spec, have, rawOutput); ok {
		t.Errorf("raw OUTPUT read back changed: %s", c)
	}
	if c, ok := chainChange(spec, have, rawPrerouting); ok {
		t.Errorf("raw PREROUTING read back changed: %s", c)
	}

	pxaOnly := k.render(kernelWant{slots: []plumbing{labPlumbing(1, true)}, core: true})
	if _, held := pxaOnly.chains[rawOutput]; held {
		t.Errorf("no host slot, yet raw OUTPUT %q", pxaOnly.chains[rawOutput])
	}
	if !slices.Equal(pxaOnly.chains[rawPrerouting], []string{"-A sidegate-prerouting -i pxa1 -j CT --notrack"}) {
		t.Errorf("no host slot, raw PREROUTING %q", pxaOnly.chains[rawPrerouting])
	}
	if got := diff(pxaOnly, observedHost(spec)); !slices.ContainsFunc(got, func(c change) bool {
		return c.kind == chainWrite && c.chain == rawOutput && c.text == "*raw\n-D OUTPUT -j sidegate-output\n-F sidegate-output\n-X sidegate-output\nCOMMIT\n"
	}) {
		t.Errorf("dropping the host slot leaves raw OUTPUT: %v", kinds(got))
	}
}

// Root's connections are the daemon's, the core's, and the gateway's own: no claim ever names uid 0
// or gid 0, whatever the owners hold.
func TestNoClaimEverNamesRoot(t *testing.T) {
	k := &kernel{}
	spec := k.render(kernelWant{slots: []plumbing{hostPlumbing(true)}, core: true, owners: hostOwners{uids: []uint32{0, 1000, 7, 1000, 0}}})
	var claims []string
	for ref, lines := range spec.chains {
		for _, line := range lines {
			if strings.Contains(line, "-owner 0 ") || strings.Contains(line, "-owner 0\n") {
				t.Errorf("%s %s names root: %s", ref.tool, ref.chain, line)
			}
			if strings.Contains(line, "CONNMARK") {
				claims = append(claims, line)
			}
		}
	}
	if !slices.Equal(claims, []string{
		"-A sidegate-output -m conntrack --ctstate NEW -m owner --uid-owner 7 -j CONNMARK --set-xmark 0x400/0x400",
		"-A sidegate-output -m conntrack --ctstate NEW -m owner --uid-owner 1000 -j CONNMARK --set-xmark 0x400/0x400",
	}) {
		t.Errorf("claims:\n%s", strings.Join(claims, "\n"))
	}
	rootOnly := k.render(kernelWant{slots: []plumbing{hostPlumbing(true)}, core: true, owners: hostOwners{uids: []uint32{0}, gid: 0}})
	if _, held := rootOnly.chains[mangleOutput]; held {
		t.Error("owners of root alone made a mangle OUTPUT chain")
	}
	if !slices.Equal(rootOnly.chains[filterOutput6], markGuard("ip6tables", []plumbing{hostPlumbing(true)})) {
		t.Errorf("owners of root alone refuse IPv6: %q", rootOnly.chains[filterOutput6])
	}
}

// The host's gate is rule 98, written by its gate alone and never by the rule diff: it opens last and
// closes first like a link, and the rule read back is neither ours to delete nor a conflict.
func TestTheHostGateIsItsRuleAlone(t *testing.T) {
	k := &kernel{}
	spec := k.render(kernelWant{slots: []plumbing{labPlumbing(1, true), hostPlumbing(true)}, owners: hostOwners{gid: osGID}})
	changes := diff(spec, kernelObs{allRPFilter: "0", hostRead: true})
	last := changes[len(changes)-1]
	if last.kind != linkUp || last.link != hostGate || last.String() != "ip rule add "+hostRule() {
		t.Errorf("the last change is %s", last)
	}
	for _, c := range changes {
		if (c.kind == ruleAdd || c.kind == ruleDelete) && strings.HasPrefix(c.text, "98:") {
			t.Errorf("the rule diff writes the host's gate: %s", c)
		}
	}
	if got := diff(spec, observedHost(spec)); len(got) != 0 {
		t.Errorf("applied spec diffs: %v", kinds(got))
	}
	closing := k.render(kernelWant{slots: []plumbing{labPlumbing(1, true), hostPlumbing(false)}, owners: hostOwners{gid: osGID}})
	if got := kinds(diff(closing, observedHost(spec))); !slices.Equal(got, []string{"ip rule delete " + hostRule()}) {
		t.Errorf("closing the host's gate: %v", got)
	}
	if got := kinds(diff(k.render(kernelWant{}), observedHost(spec)))[0]; got != "link pxa1 down" {
		t.Errorf("teardown begins with %s", got)
	}
	if !slices.Contains(kinds(diff(k.render(kernelWant{}), observedHost(spec))), "ip rule delete "+hostRule()) {
		t.Error("teardown leaves the host's gate open")
	}

	if hostRule() != "98: from all fwmark 0x1fd/0xffff lookup 100 proto 85" {
		t.Errorf("hostRule = %q", hostRule())
	}
	ours, foreign := classify(t, hostRule(), markRule())
	if !slices.Equal(ours, []string{markRule()}) || len(foreign) != 0 {
		t.Errorf("ours %q, foreign %q", ours, foreign)
	}
}

// The host slot is ready once table 100, rule 99 and its runs read back; it has no link to wait for.
func TestTheHostSlotIsReadyOnItsRuns(t *testing.T) {
	spec := (&kernel{}).render(kernelWant{slots: []plumbing{hostPlumbing(true)}, core: true, owners: hostOwners{uids: []uint32{1000}}})
	have := observedHost(spec)
	if !ready(spec, have, "host") {
		t.Fatal("the host slot isn't ready on its applied spec")
	}
	for name, broken := range map[string]func(*kernelObs){
		"no TPROXY":     func(o *kernelObs) { o.chains[manglePrerouting] = nil },
		"no claim":      func(o *kernelObs) { o.chains[mangleOutput] = o.chains[mangleOutput][:3] },
		"no rule 99":    func(o *kernelObs) { o.rules = nil },
		"no route":      func(o *kernelObs) { o.routes = nil },
		"a second jump": func(o *kernelObs) { o.jumps[filterInput] = []int{0, 4} },
	} {
		o := observedHost(spec)
		broken(&o)
		if ready(spec, o, "host") {
			t.Errorf("the host slot is ready with %s", name)
		}
	}
}

// Every mark this product sets on a packet is its own under markMask, and the host's connmark bit is
// clear of all of them.
func TestTheMarksStayApart(t *testing.T) {
	marks := []uint32{tproxyMark, smartTproxyMark, serverMark(1, false), serverMark(maxMarkID, false), serverMark(1, true), serverMark(maxMarkID, true), hostRouteMark}
	for ordinal := uint8(1); ordinal <= domain.MaxSlots; ordinal++ {
		marks = append(marks, flowMark(domain.Allocation{Ordinal: ordinal}))
	}
	marks = append(marks, hostFlowMark)
	seen := map[uint32]bool{}
	for _, m := range marks {
		if seen[m&markMask] {
			t.Errorf("mark %#x is taken twice", m)
		}
		seen[m&markMask] = true
		if m&hostConntrackMark != 0 {
			t.Errorf("mark %#x overlaps the host's connmark bit", m)
		}
	}
	if hostFlowMark != 0x172 {
		t.Errorf("hostFlowMark = %#x", hostFlowMark)
	}
}

func hostSlot() domain.Slot { return domain.Slot{ID: "host", Allocation: domain.HostAllocation()} }

func TestAPlanHoldsOneHostSlotOfItsOwnShape(t *testing.T) {
	client := workerTarget(workerSlot("slot1", 1), domain.Direct(), Passage{})
	host := SlotTarget{Slot: hostSlot(), Selection: domain.Direct()}
	if _, err := NewPlan(1, []SlotTarget{client, host}, nil, nil); err != nil {
		t.Fatalf("a host slot beside a client: %v", err)
	}
	if _, err := NewPlan(1, []SlotTarget{host}, nil, nil); err != nil {
		t.Fatalf("a host slot alone: %v", err)
	}
	second := host
	second.Slot.ID = "host2"
	unrouted := host
	unrouted.Slot.Allocation.Unrouted = true
	if _, err := NewPlan(1, []SlotTarget{unrouted}, nil, nil); err != nil {
		t.Errorf("a host slot a pass read as unrouted: %v", err)
	}
	clash := client
	clash.Slot.Allocation.TPROXYPort = domain.HostTPROXYPort
	for name, slots := range map[string][]SlotTarget{
		"two host slots":            {host, second},
		"a client on the host port": {clash, host},
		"a host with keys": {func() SlotTarget {
			t := host
			t.Keys.Host = domain.NewSecret("k")
			return t
		}()},
		"a host with a tunnel": {func() SlotTarget {
			t := host
			t.Slot.Allocation.Tunnel = workerSlot("x", 1).Allocation.Tunnel
			return t
		}()},
		"a host with a peer port": {func() SlotTarget {
			t := host
			t.Slot.Allocation.PeerListenPort = 51839
			return t
		}()},
		"a host on another ordinal": {func() SlotTarget {
			t := host
			t.Slot.Allocation.Ordinal = 3
			return t
		}()},
	} {
		if _, err := NewPlan(1, slots, nil, nil); err == nil {
			t.Errorf("%s was planned", name)
		}
	}
}

// osGID is unifi-core's gid in these tests, as UniFi OS ships it.
const osGID = 998

// writeTestFile writes body to a new file in a test's directory, and names it.
func writeTestFile(t *testing.T, name, body string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), name)
	if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
	return path
}

// Each pass names the core's users and the scope's apps' from passwd, and unifi-core's gid from group: a
// user the gateway lacks is skipped and root never taken.
func TestTheHostSlotsOwnersComeFromPasswdAndGroup(t *testing.T) {
	passwd := writeTestFile(t, "passwd", "root:x:0:0:root:/root:/bin/sh\n_apt:x:0:65534::/nonexistent:/usr/sbin/nologin\n"+
		"unifi:x:999:999::/var/lib/unifi:/usr/sbin/nologin\nunifi-protect:x:1001:1001::/srv:/bin/false\n"+
		"unifi-drive:x:1002:1002::/srv:/bin/false\nnobody:x:65534:65534::/:/bin/false\n")
	group := writeTestFile(t, "group", "root:x:0:\nunifi:x:999:\nunifi-core:x:998:\n")
	savedPasswd, savedGroup := passwdFile, groupFile
	t.Cleanup(func() { passwdFile, groupFile = savedPasswd, savedGroup })
	passwdFile, groupFile = passwd, group
	plan, err := NewPlan(1, []SlotTarget{{Slot: hostSlot(), Selection: domain.Direct()}}, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if owners, err := plan.hostOwners(); err != nil || !slices.Equal(owners.uids, []uint32{999}) || owners.gid != osGID {
		t.Errorf("the core alone takes %+v, error %v", owners, err)
	}
	owners, err := plan.WithHost(domain.HostScope{Protect: true, Drive: true}).hostOwners()
	if err != nil || !slices.Equal(owners.uids, []uint32{999, 1001, 1002}) || owners.gid != osGID {
		t.Errorf("owners %+v, error %v", owners, err)
	}
	if owners, _ := plan.WithHost(domain.HostScope{Protect: true}).hostOwners(); !slices.Equal(owners.uids, []uint32{999, 1001}) {
		t.Errorf("protect takes %+v", owners)
	}
	none, err := NewPlan(1, nil, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if owners, err := none.WithHost(domain.HostScope{Protect: true}).hostOwners(); !owners.empty() || err != nil {
		t.Errorf("a plan with no host slot takes %+v, error %v", owners, err)
	}
	passwdFile = filepath.Join(t.TempDir(), "missing")
	if owners, err := plan.hostOwners(); err == nil || owners.gid != osGID || len(owners.uids) != 0 {
		t.Errorf("an unread passwd: %+v, %v", owners, err)
	}

	// A group missing, root's, or unread takes nothing by gid, says why, and leaves the users taken.
	passwdFile = passwd
	for name, body := range map[string]string{
		"missing": "root:x:0:\nunifi:x:999:\n",
		"root's":  "root:x:0:\nunifi-core:x:0:\n",
		"garbled": "unifi-core:x:core:\n",
	} {
		groupFile = writeTestFile(t, "group", body)
		owners, err := plan.WithHost(domain.HostScope{Protect: true}).hostOwners()
		if !errors.Is(err, ErrHostOSGroup) || owners.gid != 0 || !slices.Equal(owners.uids, []uint32{999, 1001}) {
			t.Errorf("a group %s: owners %+v, error %v", name, owners, err)
		}
	}
	groupFile = filepath.Join(t.TempDir(), "missing")
	if owners, err := plan.hostOwners(); err == nil || owners.gid != 0 || !slices.Equal(owners.uids, []uint32{999}) {
		t.Errorf("an unread group: owners %+v, error %v", owners, err)
	}
}

// unifi-core's gid is UniFi OS's own unifi-core group, read by name: never a number of ours, never root's.
func TestHostOSGIDReadsUniFiOSsGroup(t *testing.T) {
	if gid, err := HostOSGID(writeTestFile(t, "group", "# comment\nroot:x:0:\nunifi-core:x:998:\n")); gid != 998 || err != nil {
		t.Errorf("gid %d, %v", gid, err)
	}
	if gid, err := HostOSGID(writeTestFile(t, "group", "unifi-core:x:0:\n")); gid != 0 || !errors.Is(err, ErrHostOSGroup) {
		t.Errorf("root's gid: %d, %v", gid, err)
	}
	if gid, err := HostOSGID(writeTestFile(t, "group", "unifi-core-extra:x:5:\n")); gid != 0 || !errors.Is(err, ErrHostOSGroup) {
		t.Errorf("a group with a longer name: %d, %v", gid, err)
	}
}

// The gates write the host's gate as its rule, never as a link flag, and close it with every other.
func TestTheGatesWriteTheHostsRule(t *testing.T) {
	var rules []bool
	var links []string
	g := &gates{rule: func(up bool) (bool, error) { rules = append(rules, up); return true, nil },
		write: func(link string, up bool) error { links = append(links, link); return nil }}
	if _, err := g.set(hostGate, true); err != nil || !slices.Equal(rules, []bool{true}) || len(links) != 0 {
		t.Fatalf("rules %v, links %v, error %v", rules, links, err)
	}
	removal, err := NewPlan(2, nil, nil, []domain.Slot{hostSlot()})
	if err != nil {
		t.Fatal(err)
	}
	g.take(&removal)
	if !slices.Equal(rules, []bool{true, false}) || len(links) != 0 {
		t.Errorf("removing the host slot wrote rules %v, links %v", rules, links)
	}
}

// close-gates deletes the host's rule with the links, so a core that dies leaves the gateway's own
// traffic on the WAN.
func TestCloseGatesDeletesTheHostRule(t *testing.T) {
	saved := sysNet
	sysNet = t.TempDir()
	t.Cleanup(func() { sysNet = saved })
	if _, err := writeHostRule(true); err != nil {
		t.Fatal(err)
	}
	if err := CloseGates(context.Background(), t.TempDir()); err != nil {
		t.Fatal(err)
	}
	if open, err := readHostRule(); open || err != nil {
		t.Errorf("the host rule outlived close-gates: %t, %v", open, err)
	}
	if err := CloseGates(context.Background(), t.TempDir()); err != nil {
		t.Errorf("a second close-gates: %v", err)
	}
}

// newHostPassRig is a passRig whose slot1 is the host slot, taking unifi-core: no pxa link, and its
// chains, rule 99 and table 100 already in place, and unifi-core's group at osGID.
func newHostPassRig(t *testing.T) *passRig {
	savedGroup, savedPasswd := groupFile, passwdFile
	t.Cleanup(func() { groupFile, passwdFile = savedGroup, savedPasswd })
	groupFile = writeTestFile(t, "group", "root:x:0:\nunifi-core:x:998:\n")
	passwdFile = writeTestFile(t, "passwd", "root:x:0:0:root:/root:/bin/sh\n")
	r := newPassRig(t, false)
	if err := os.RemoveAll(filepath.Join(r.dir, "sys", "pxa1")); err != nil {
		t.Fatal(err)
	}
	p := r.hostPlan(1, domain.Serving(testRef("srv")))
	want := p.kernel(func(SlotTarget) bool { return false }, true)
	want.owners, _ = p.hostOwners()
	spec := (&kernel{}).render(want)
	r.write("kernel/iptables", saveOf(spec, "iptables"))
	r.write("kernel/ip6tables", saveOf(spec, "ip6tables"))
	r.write("kernel/rules", strings.Join(spec.rules, "\n")+"\n")
	return r
}

func (r *passRig) hostPlan(generation uint64, selection domain.Selection) *Plan {
	r.t.Helper()
	slot := domain.Slot{ID: "slot1", Allocation: domain.HostAllocation()}
	p, err := NewPlan(generation, []SlotTarget{{Slot: slot, Selection: selection}}, r.servers, nil)
	if err != nil {
		r.t.Fatal(err)
	}
	return &p
}

// A pass opens the host's gate on the core's readback alone, with no link, peer or handshake, and reports
// it Ready and established; a plan that closes it deletes the rule at once.
func TestAPassOpensTheHostGateOnItsRule(t *testing.T) {
	r := newHostPassRig(t)
	report, err := r.pass(r.hostPlan(1, domain.Serving(testRef("srv"))))
	if err != nil {
		t.Fatal(err)
	}
	if open, _ := readHostRule(); !open || !slices.Contains(report.Steps, "ip rule add "+hostRule()) {
		t.Fatalf("the host's gate: open %t, steps %v", open, report.Steps)
	}
	if s := report.Slots[0]; s.Phase != Ready || !s.NetworkEstablished {
		t.Errorf("the host slot reports %v, established %t", s.Phase, s.NetworkEstablished)
	}
	if rules, _ := os.ReadFile(filepath.Join(r.dir, "kernel", "rules")); strings.Contains(string(rules), "98:") {
		t.Errorf("the rule diff wrote the host's gate:\n%s", rules)
	}
	if report, err := r.pass(r.hostPlan(1, domain.Serving(testRef("srv")))); err != nil || len(report.Steps) != 0 {
		t.Errorf("a pass over an open host gate: steps %v, error %v", report.Steps, err)
	}

	closed := r.hostPlan(2, domain.Closed(domain.ConfirmedDead))
	r.w.gates.take(closed)
	if open, _ := readHostRule(); open {
		t.Fatal("intake left a closed host slot's rule in place")
	}
	report, _ = r.w.pass(context.Background(), closed)
	if s := report.Slots[0]; s.Phase != Closed || s.NetworkEstablished {
		t.Errorf("the closed host slot reports %v, established %t", s.Phase, s.NetworkEstablished)
	}
}

// The core serves the host slot as any other: its two inbounds on 127.0.0.1:12349, carrying hostFlowMark.
func TestTheCoreServesTheHostSlotOnItsPort(t *testing.T) {
	plan, err := NewPlan(1, []SlotTarget{{Slot: hostSlot(), Selection: domain.Direct()}}, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	cp := plan.core(time.Now(), nil, nil)
	if len(cp.Slots) != 1 || cp.Slots[0].Port != 12349 || cp.Slots[0].Mark != hostFlowMark {
		t.Fatalf("core slots %+v", cp.Slots)
	}
	config, err := render(cp, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	var parsed struct {
		Inbounds []struct {
			Listen         string
			Port           int
			StreamSettings struct{ Sockopt struct{ Mark uint32 } }
		}
	}
	if err := json.Unmarshal(config, &parsed); err != nil {
		t.Fatal(err)
	}
	served := 0
	for _, in := range parsed.Inbounds {
		if in.Port == 12349 {
			served++
			if in.Listen != "127.0.0.1" || in.StreamSettings.Sockopt.Mark != 0x172 {
				t.Errorf("host inbound %+v", in)
			}
		}
	}
	if served != 2 {
		t.Errorf("%d inbounds on 12349, want tcp and udp", served)
	}
}

// failHostRead makes every read of the host's rule fail until the test ends.
func failHostRead(t *testing.T) {
	saved := readHostRule
	readHostRule = func() (bool, error) { return false, errors.New("netlink: wedged") }
	t.Cleanup(func() { readHostRule = saved })
}

// A host rule that can't be read still leaves the chains read, so the core's guard is judged and put back,
// and a VPN Client slot alone never waits on the host's gate.
func TestAnUnreadHostRuleLeavesTheGuardJudged(t *testing.T) {
	k, spec, dir := guardKernel(t)
	k.gates.rule = func(bool) (bool, error) { return false, nil }
	failHostRead(t)
	have := k.observe(context.Background(), spec)
	if have.readErr != nil || have.unread[hostGate] == nil || have.hostRead || !have.chainsRead {
		t.Fatalf("read error %v, unread %v, host read %t, chains read %t", have.readErr, have.unread, have.hostRead, have.chainsRead)
	}
	_, steps, _ := k.converge(context.Background(), spec, have, nil)
	if restored, _ := os.ReadFile(filepath.Join(dir, "restored")); !slices.Contains(steps, "iptables filter sidegate-output write") ||
		!strings.Contains(string(restored), ":sidegate-output - [0:0]\n") {
		t.Errorf("the core runs with no owner guard: steps %q, restored %q", steps, restored)
	}
}

// A kernel read that misses the host's rule within readBound leaves its gate as it is, as an unread link
// stays: one dump UniFi interrupts must not drop the host's open flows to the WAN. Past the bound it
// closes unless it is to be open.
func TestAnUnreadHostGateClosesOnlyWhenBlind(t *testing.T) {
	for _, c := range []struct {
		blind, wantUp, closes bool
	}{
		{blind: false, wantUp: false, closes: false},
		{blind: true, wantUp: false, closes: true},
		{blind: true, wantUp: true, closes: false},
	} {
		k, spec, _ := guardKernel(t)
		var rules []bool
		k.gates.rule = func(up bool) (bool, error) { rules = append(rules, up); return true, nil }
		failHostRead(t)
		spec.hostUp, spec.blind = c.wantUp, c.blind
		have := k.observe(context.Background(), spec)
		_, steps, _ := k.converge(context.Background(), spec, have, nil)
		closed := slices.Contains(steps, "ip rule delete "+hostRule())
		if c.closes && (!closed || !slices.Equal(rules, []bool{false})) || !c.closes && (closed || len(rules) != 0) {
			t.Errorf("an unread host gate, blind %t, wanted up %t: rule writes %v, steps %q", c.blind, c.wantUp, rules, steps)
		}
	}
}

// A close that finds no rule to delete is no step, so a blind pass over a gateway with no host rule
// changes nothing it reports and never hurries the next pass.
func TestANoOpHostCloseIsNoStep(t *testing.T) {
	k, spec, _ := guardKernel(t)
	var rules []bool
	k.gates.rule = func(up bool) (bool, error) { rules = append(rules, up); return false, nil }
	failHostRead(t)
	spec.blind = true
	have := k.observe(context.Background(), spec)
	_, steps, err := k.converge(context.Background(), spec, have, nil)
	if !slices.Equal(rules, []bool{false}) || slices.Contains(steps, "ip rule delete "+hostRule()) {
		t.Errorf("a delete that found nothing: rule writes %v, steps %q, error %v", rules, steps, err)
	}
}

// A Worker holds an open host gate over a host rule it can't read until that rule is unread past
// readBound, and closes it then.
func TestAnOpenHostGateRidesOutAnUnreadRule(t *testing.T) {
	r := newHostPassRig(t)
	if _, err := r.pass(r.hostPlan(1, domain.Serving(testRef("srv")))); err != nil {
		t.Fatal(err)
	}
	failHostRead(t)
	report, _ := r.pass(r.hostPlan(1, domain.Serving(testRef("srv"))))
	if open, _ := sysHostRule(); !open || slices.Contains(report.Steps, "ip rule delete "+hostRule()) {
		t.Fatalf("one unread host rule closed the gate: open %t, steps %q", open, report.Steps)
	}
	r.w.gateReads[hostGate] = readClock{time.Now().Add(-readBound - time.Second)}
	report, _ = r.pass(r.hostPlan(1, domain.Serving(testRef("srv"))))
	if open, _ := sysHostRule(); open || !slices.Contains(report.Steps, "ip rule delete "+hostRule()) {
		t.Errorf("a host rule unread past readBound stayed: open %t, steps %q", open, report.Steps)
	}
}
