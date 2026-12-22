package runtime

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"testing"

	"sidegate/internal/catalogue"
	"sidegate/internal/domain"
)

// B05 (C12, W08, W11): the root core's server sockets carry an egress mark the kernel filters after
// DNS on both families, hot apply keeps only what the plan holds, and spiderX reaches the core as a
// path alone.

var (
	outputV4 = chainRef{"iptables", "filter", "OUTPUT", "sidegate-output"}
	outputV6 = chainRef{"ip6tables", "filter", "OUTPUT", "sidegate-output"}
)

// sockMark is the sockopt mark an outbound dials with, or nil.
func sockMark(o map[string]any) any {
	stream, _ := o["streamSettings"].(map[string]any)
	sockopt, _ := stream["sockopt"].(map[string]any)
	return sockopt["mark"]
}

// W08/C12: every hop that opens a socket carries a mark, and a hop dialing through another doesn't. A
// loopback literal and a hostname alike get one, so the kernel judges where either lands after DNS.
func TestB05EveryPhysicalHopCarriesAnEgressMark(t *testing.T) {
	chain, single := testRef("chain"), testRef("single")
	plan := corePlan{Servers: map[domain.ServerRef]domain.Server{
		chain:  testServer(t, vlessHop(t, "exit", "exit.example", "entry"), vlessHop(t, "entry", "127.0.0.1", "")),
		single: testServer(t, vlessHop(t, "root", "localhost", "")),
	}, Probes: []domain.ServerRef{chain, single}}
	cfg := decode(t, must(render(plan, testSockets)))
	marks := map[string]any{}
	for _, raw := range cfg["outbounds"].([]any) {
		o := raw.(map[string]any)
		marks[o["tag"].(string)] = sockMark(o)
	}
	for _, tag := range []string{"h." + refTag(chain) + ".entry", outboundTag(single)} {
		if mark, ok := marks[tag].(float64); !ok || mark == 0 {
			t.Errorf("physical hop %s dials with mark %v, want an egress mark", tag, marks[tag])
		}
	}
	for _, tag := range []string{outboundTag(chain), blockTag} {
		if marks[tag] != nil {
			t.Errorf("%s dials with mark %v, want none", tag, marks[tag])
		}
	}
	if marks[directTag] != float64(directMark) {
		t.Errorf("%s dials with mark %v, want %#x for the kernel's guard", directTag, marks[directTag], directMark)
	}
	if _, ok := cfg["dns"]; ok {
		t.Errorf("config has a dns section %v; the core resolves through the system, unmarked", cfg["dns"])
	}
}

// W08: an IPv6 OUTPUT chain is owned, and both families reject a marked socket's dial to private space.
func TestB05BothFamiliesOwnAnEgressChain(t *testing.T) {
	if !slices.Contains(ownedChains, outputV6) {
		t.Fatalf("owned chains %v hold no ip6tables OUTPUT chain", ownedChains)
	}
	slot := workerSlot("slot1", 1)
	spec := (&kernel{}).render(kernelWant{
		slots: []plumbing{{Slot: slot.ID, Allocation: slot.Allocation, HostKey: domain.NewSecret("host"), Open: true}},
		core:  true,
	})
	rejects := func(ref chainRef, cidr string) bool {
		return slices.ContainsFunc(spec.chains[ref], func(l string) bool {
			return strings.Contains(l, "-d "+cidr+" ") && strings.Contains(l, "-m mark --mark ") && strings.Contains(l, "-j REJECT")
		})
	}
	if !rejects(outputV4, "10.0.0.0/8") {
		t.Errorf("IPv4 output %v rejects no marked dial to 10.0.0.0/8", spec.chains[outputV4])
	}
	if !rejects(outputV6, "fc00::/7") {
		t.Errorf("IPv6 output %v rejects no marked dial to fc00::/7", spec.chains[outputV6])
	}
}

// C12: hot apply drops every inbound, outbound and routing rule neither the plan nor the core's own
// config holds, whatever its tag, and keeps what they do.
func TestB05HotApplyDropsWhatThePlanDoesNotHold(t *testing.T) {
	r := newCoreRig(t)
	p := r.plan(1, Passage{}, Passage{})
	r.healthy(p)
	r.setInbounds(append(r.inbounds(), "evil-in", "api")...)
	r.write("outbounds", "block\n"+bootTag+"\n"+directTag+"\n"+outboundTag(testRef("srv"))+"\n"+outboundTag(testRef("next"))+"\nevil-out\nfreedom\n")
	r.write("rules", "b.slot1\nb.slot2\nevil\n")

	c := r.w.corePass()
	ctx := context.Background()
	cp := r.w.corePlan(*p, backoffStart, nil)
	obs := c.read(ctx, cp)
	if obs.readErr != nil {
		t.Fatal(obs.readErr)
	}
	steps, err := c.hotApply(ctx, cp, obs, false)
	if err != nil {
		t.Fatalf("hot apply: %v (steps %v)", err, steps)
	}
	var removed []string
	for _, step := range steps {
		if strings.HasPrefix(step, "core remove ") {
			removed = append(removed, step)
		}
	}
	want := []string{"core remove inbound evil-in", "core remove outbound evil-out", "core remove outbound freedom", "core remove rule evil"}
	if slices.Sort(removed); !slices.Equal(removed, want) {
		t.Errorf("removed %v, want %v", removed, want)
	}
	if slices.Contains(r.inbounds(), "evil-in") || !slices.Contains(r.inbounds(), "api") {
		t.Errorf("inbounds after hot apply %v", r.inbounds())
	}
}

// W11: the core gets spiderX's path alone, so no query can set the spider's padding, and a value that
// is no path is left out. The server keeps what it was parsed with, which its identity hashes.
func TestB05SpiderXRendersItsPathAlone(t *testing.T) {
	for _, c := range []struct{ parsed, rendered string }{
		{"/?p=4611686018427387904", "/"},
		{"/?p=1073741824&c=100000&t=100000&i=0&r=600000", "/"},
		{"/search?q=x", "/search"},
		{"/plain", "/plain"},
		{"?p=4611686018427387904", ""},
		{"spider?p=1", ""},
	} {
		t.Run(c.parsed, func(t *testing.T) {
			link := "vless://6f1c1e52-0d3c-4b8e-9a51-2c1f7c0a5e11@198.51.100.10:443?security=reality&sni=example.com&pbk=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA&sid=01020304&spx=" +
				strings.NewReplacer("/", "%2F", "?", "%3F", "=", "%3D", "&", "%26").Replace(c.parsed) + "#spider"
			doc, err := catalogue.Parse([]byte(link), catalogue.ShareLinks, catalogue.DefaultLimits())
			if err != nil || len(doc.Entries()) != 1 {
				t.Fatalf("parse: err=%v entries=%d", err, len(doc.Entries()))
			}
			_, hops := doc.Entries()[0].Server.Closure()
			if got := hops[0].TLS.Reality.SpiderX; got != c.parsed {
				t.Fatalf("parsed spiderX %q, want %q kept as given", got, c.parsed)
			}
			stream, err := renderStream(hops[0], true)
			if err != nil {
				t.Fatal(err)
			}
			got, set := stream["realitySettings"].(obj)["spiderX"]
			if c.rendered == "" && set || c.rendered != "" && got != c.rendered {
				t.Errorf("rendered spiderX %v (set %v), want %q", got, set, c.rendered)
			}
			if hops[0].TLS.Reality.SpiderX != c.parsed {
				t.Errorf("rendering changed the server's spiderX to %q", hops[0].TLS.Reality.SpiderX)
			}
		})
	}
}

// Owner Question 1: a feed's servers and the owner's pasted ones dial with two classes of mark, apart
// from each other and from every mark the gateway already routes by: tproxyMark, each slot's flowMark,
// UniFi's 0x7e0000 route marks and its 0x10000 kill-switch bit. Each server's mark carries its own ID.
func TestB05FeedAndPastedHopsDialWithTwoMarksClearOfEveryOther(t *testing.T) {
	for _, pasted := range []bool{false, true} {
		for id := uint16(1); id <= maxMarkID; id++ {
			mark := serverMark(id, pasted)
			if mark&^markMask != 0 || mark&0x3c00 != 0 || mark&serverClassMask == 0 {
				t.Fatalf("mark %#x is beyond markMask, sets bits 10 to 13, or has no class", mark)
			}
			if got, wasPasted, ok := markID(mark); !ok || got != id || wasPasted != pasted {
				t.Fatalf("mark %#x reads back as %d pasted %t ok %t", mark, got, wasPasted, ok)
			}
			for o := uint8(1); o <= domain.MaxSlots; o++ {
				if mark == flowMark(domain.Allocation{Ordinal: o})&markMask || mark == tproxyMark || mark == smartTproxyMark || mark == hostRouteMark {
					t.Fatalf("mark %#x is one the gateway routes by", mark)
				}
			}
		}
	}
	feed, pasted := testRef("feed"), testRef("pasted")
	plan := corePlan{Servers: map[domain.ServerRef]domain.Server{
		feed:   testServer(t, vlessHop(t, "exit", "exit.example", "entry"), vlessHop(t, "entry", "entry.example", "")),
		pasted: testServer(t, vlessHop(t, "exit", "192.168.1.10", "entry"), vlessHop(t, "entry", "nas.lan", "")),
	}, Probes: []domain.ServerRef{feed, pasted}, Marks: map[domain.ServerRef]uint32{feed: serverMark(1, false), pasted: serverMark(2, true)}}
	marks := map[string]any{}
	for _, raw := range decode(t, must(render(plan, testSockets)))["outbounds"].([]any) {
		o := raw.(map[string]any)
		marks[o["tag"].(string)] = sockMark(o)
	}
	want := map[string]any{
		outboundTag(feed): nil, "h." + refTag(feed) + ".entry": float64(0x8001),
		outboundTag(pasted): nil, "h." + refTag(pasted) + ".entry": float64(0xc002),
		blockTag: nil, directTag: float64(directMark),
	}
	for tag, mark := range want {
		if marks[tag] != mark {
			t.Errorf("%s dials with mark %v, want %v", tag, marks[tag], mark)
		}
	}
	text, err := ServerOutbounds(plan.Servers[pasted])
	if err != nil {
		t.Fatal(err)
	}
	for _, o := range text {
		if sockMark(o) != nil {
			t.Errorf("the owner's editable text carries a mark: %v", o)
		}
	}
}

// The plan carries which servers are pasted to the core plan's marks, and a pasted server keeps its mark
// while it drains, so its last connections dial where they did.
func TestB05PastedOriginReachesTheCorePlanAndOutlivesTheDrain(t *testing.T) {
	feed, pasted := testRef("feed"), testRef("pasted")
	servers := map[domain.ServerRef]domain.Server{
		feed:   testServer(t, vlessHop(t, "root", "198.51.100.1", "")),
		pasted: testServer(t, vlessHop(t, "root", "192.168.1.10", "")),
	}
	first, err := NewPlan(1, nil, servers, nil)
	if err != nil {
		t.Fatal(err)
	}
	first = first.WithPasted(map[domain.ServerRef]bool{pasted: true})
	if got := first.Pasted(); !slices.Equal(got, []domain.ServerRef{pasted}) {
		t.Fatalf("plan reads back pasted %v", got)
	}
	w := &Worker{}
	cp := w.corePlan(first, backoffStart, nil)
	if cp.Marks[pasted]&pastedMarkBit == 0 || cp.Marks[feed]&pastedMarkBit != 0 {
		t.Fatalf("core plan marks %v", cp.Marks)
	}
	was := cp.Marks[pasted]
	second, err := NewPlan(2, nil, map[domain.ServerRef]domain.Server{feed: servers[feed]}, nil)
	if err != nil {
		t.Fatal(err)
	}
	cp = w.corePlan(second, backoffStart.Add(drainInterval/2), nil)
	if !slices.Contains(cp.Draining, pasted) || cp.Marks[pasted] != was {
		t.Fatalf("draining %v marks %v, want the pasted server draining on %#x", cp.Draining, cp.Marks, was)
	}
}

// The kernel rejects a feed mark's dial to anything local, private, link-local or multicast on both
// families, and a pasted mark's only to the core's own listeners, so a pasted LAN server still works.
func TestB05EgressRulesForFeedAndPastedMarks(t *testing.T) {
	slot := workerSlot("slot1", 1)
	spec := (&kernel{}).render(kernelWant{
		slots: []plumbing{{Slot: slot.ID, Allocation: slot.Allocation, HostKey: domain.NewSecret("host"), Open: true}},
		core:  true,
	})
	feed, pasted := "-m mark --mark 0x8000/0xc000", "-m mark --mark 0xc000/0xc000"
	v4 := "-j REJECT --reject-with icmp-port-unreachable"
	v6 := "-j REJECT --reject-with icmp6-port-unreachable"
	wantV4 := []string{
		"-A sidegate-output -o lo " + feed + " " + v4,
		"-A sidegate-output " + feed + " -m addrtype --dst-type LOCAL " + v4,
	}
	for _, cidr := range []string{"0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.168.0.0/16", "224.0.0.0/4", "240.0.0.0/4"} {
		wantV4 = append(wantV4, "-A sidegate-output -d "+cidr+" "+feed+" "+v4)
	}
	port := slot.Allocation.TPROXYPort
	wantV4 = append(wantV4,
		fmt.Sprintf("-A sidegate-output -o lo -p tcp %s -m multiport --dports %d -j REJECT --reject-with tcp-reset", pasted, port),
		fmt.Sprintf("-A sidegate-output -o lo -p udp %s -m multiport --dports %d %s", pasted, port, v4))
	wantV6 := []string{
		"-A sidegate-output -o lo " + feed + " " + v6,
		"-A sidegate-output " + feed + " -m addrtype --dst-type LOCAL " + v6,
	}
	for _, cidr := range []string{"::1/128", "fc00::/7", "fe80::/10", "ff00::/8"} {
		wantV6 = append(wantV6, "-A sidegate-output -d "+cidr+" "+feed+" "+v6)
	}
	wantV6 = append(wantV6,
		fmt.Sprintf("-A sidegate-output -o lo -p tcp %s -m multiport --dports %d -j REJECT --reject-with tcp-reset", pasted, port),
		fmt.Sprintf("-A sidegate-output -o lo -p udp %s -m multiport --dports %d %s", pasted, port, v6))

	for ref, want := range map[chainRef][]string{outputV4: wantV4, outputV6: wantV6} {
		got := spec.chains[ref]
		for _, line := range want {
			if !slices.Contains(got, line) {
				t.Errorf("%s %s lacks %q; has:\n%s", ref.tool, ref.chain, line, strings.Join(got, "\n"))
			}
		}
		for _, line := range got {
			if strings.Contains(line, pasted) && !strings.Contains(line, "--dports") {
				t.Errorf("%s rejects a pasted server beyond the core's listeners: %s", ref.tool, line)
			}
		}
	}

	// The chains read back as written, so a pass after the write changes nothing.
	have := kernelObs{chains: map[chainRef][]string{}, jumps: map[chainRef][]int{}}
	for _, tool := range []string{"iptables", "ip6tables"} {
		chains, jumps := parseSave([]byte(saveOf(spec, tool)), tool)
		for ref, lines := range chains {
			have.chains[ref] = lines
		}
		for ref, at := range jumps {
			have.jumps[ref] = at
		}
	}
	for _, c := range diff(spec, have) {
		if c.kind == chainWrite {
			t.Errorf("written chains read back changed: %s", c)
		}
	}
	if !slices.ContainsFunc(diff(spec, kernelObs{}), func(c change) bool { return c.String() == "ip6tables filter sidegate-output write" }) {
		t.Errorf("an empty kernel isn't given the IPv6 output chain")
	}

	// With no core running there are no core sockets to filter.
	idle := (&kernel{}).render(kernelWant{slots: []plumbing{{Slot: slot.ID, Allocation: slot.Allocation, HostKey: domain.NewSecret("host")}}})
	for _, ref := range []chainRef{outputV4, outputV6} {
		for _, line := range idle.chains[ref] {
			if strings.Contains(line, "--mark") {
				t.Errorf("no core, yet %s holds %s", ref.tool, line)
			}
		}
	}
}
