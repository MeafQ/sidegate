package runtime

import (
	"bytes"
	"context"
	"fmt"
	"net/netip"
	"os/exec"
	"slices"
	"testing"
	"time"

	"sidegate/internal/domain"
)

// decision is where the core's router sends a connection on inbound to domain and addr, each when set.
func decision(t *testing.T, api coreAPI, inbound, domain string, addr string) string {
	t.Helper()
	routing := pbVarint(pbVarint(pbString(nil, 1, inbound), 2<<3), networkTCP)
	if addr != "" {
		routing = pbBytes(routing, 4, netip.MustParseAddr(addr).AsSlice())
	}
	routing = pbString(pbVarint(pbVarint(routing, 6<<3), 443), 7, domain)
	resp, err := api.call(context.Background(), routingService+"TestRoute", pbString(pbBytes(nil, 1, routing), 2, "outbound"))
	if err != nil {
		return err.Error()
	}
	tag := ""
	pbFields(resp, func(num int, v []byte) error {
		if num == 12 {
			tag = string(v)
		}
		return nil
	})
	return tag
}

// rulesCore starts a core with want's routing and no listener but its API.
func rulesCore(t *testing.T, want corePlan) (coreAPI, netip.AddrPort) {
	t.Helper()
	addr := netip.MustParseAddrPort(fmt.Sprintf("127.0.0.1:%d", freeTCPPort(t)))
	outbounds := []obj{{"tag": blockTag, "protocol": "blackhole"}, directOutbound()}
	for _, ref := range want.installed() {
		outbounds = append(outbounds, obj{"tag": outboundTag(ref), "protocol": "freedom"})
	}
	startXray(t, obj{"log": obj{"loglevel": "warning"}, "api": obj{"tag": "api", "listen": addr.String(), "services": []string{"HandlerService", "RoutingService"}},
		"outbounds": outbounds, "routing": renderRouting(want)})
	return newCoreAPI(addr), addr
}

// The pinned core reads a slot's rules as the plan means them: the first that matches a name or an
// address wins, on each of the slot's inbounds, and a connection to neither, as the gate's check asks
// about, is the default's. Its override of a rule moves that rule alone, and ListRule reads back the
// rules in order.
func TestRulesRouteOnTheRealCoreLive(t *testing.T) {
	xrayBin(t)
	a, b := testRef("srvA"), testRef("srvB")
	want := corePlan{Slots: []coreSlot{
		{ID: "slot1", Port: 12341, Selection: domain.Direct(), Rules: []coreRule{
			{ID: "r1", Digest: digestOf("aabbccdd"), Domains: []string{"full:www.example.com", "domain:ru"}, IPs: []string{"1.1.1.0/24"}, Selection: domain.Serving(a)},
			{ID: "r2", Digest: digestOf("11223344"), Domains: []string{"domain:example.com"}, IPs: []string{"1.1.0.0/16"}, Selection: domain.Serving(b)},
			{ID: "r3", Digest: digestOf("55667788"), Domains: []string{"domain:example.net"}, Selection: dropped},
		}},
		{ID: "slot2", Port: 12342, Selection: domain.Serving(a)},
	}}
	hop := vlessHop(t, "root", "198.51.100.1", "")
	hop.TLS.PinnedCertSHA256 = nil
	want.Servers = map[domain.ServerRef]domain.Server{a: testServer(t, hop), b: testServer(t, hop)}
	test := exec.Command(xrayBin(t), "run", "-test", "-config", "stdin:", "-format", "json")
	test.Stdin = bytes.NewReader(must(render(want)))
	if out, err := test.CombinedOutput(); err != nil {
		t.Fatalf("the core refuses the config: %v: %s", err, out)
	}
	api, _ := rulesCore(t, want)
	rules, err := api.listRules(context.Background())
	if err != nil || !slices.Equal(rules, want.rules()) {
		t.Fatalf("rules %v, want %v, error %v", rules, want.rules(), err)
	}
	onA, onB := outboundTag(a), outboundTag(b)
	for _, c := range []struct{ domain, addr, want string }{
		{"www.example.com", "", onA},
		{"sub.www.example.com", "", onB},
		{"example.com", "", onB},
		{"yandex.ru", "", onA},
		{"", "1.1.1.9", onA},
		{"", "1.1.9.9", onB},
		{"www.example.com", "1.1.9.9", onA},
		{"www.example.net", "", blockTag},
		{"www.example.net", "1.1.1.9", onA},
		{"example.org", "9.9.9.9", directTag},
		{"", "", directTag},
	} {
		for _, inbound := range matchedInbounds("slot1") {
			if got := decision(t, api, inbound, c.domain, c.addr); got != c.want {
				t.Errorf("%s to %q %q goes to %s, want %s", inbound, c.domain, c.addr, got, c.want)
			}
		}
	}
	if got := decision(t, api, "s.slot2.tcp", "www.example.net", ""); got != onA {
		t.Errorf("slot2 meets slot1's rules: %s", got)
	}
	c := passOn(&xray{api: api})
	if err := c.override(context.Background(), keyOf("r3"), onB); err != nil {
		t.Fatal(err)
	}
	for name, want := range map[string]string{"www.example.net": onB, "example.com": onB, "www.example.com": onA, "example.org": directTag} {
		if got := decision(t, api, "s.slot1.tcp.s", name, ""); got != want {
			t.Errorf("after the override %s goes to %s, want %s", name, got, want)
		}
	}
	if info, err := c.balancer(context.Background(), keyOf("r9")); !isNotFound(err) {
		t.Errorf("a balancer the core lacks: %+v, %v", info, err)
	}
}

// A routing at the cap fits the core's API and `xray api adrules` within the timeout this package gives it.
func TestARoutingAtTheCapLandsLive(t *testing.T) {
	bin := xrayBin(t)
	slots := func(entries int) []SlotTarget {
		var out []SlotTarget
		for i := range domain.MaxSlots {
			target := workerTarget(workerSlot(domain.SlotID(fmt.Sprintf("slot%d", i)), uint8(i+1)), domain.Direct(), Passage{})
			rule := RuleTarget{ID: "r1", ListDigest: digestOf("aa"), Selection: domain.Blocked()}
			for n := range entries {
				rule.Domains = append(rule.Domains, fmt.Sprintf("domain:h%d.s%d.ex", n, i))
				rule.IPs = append(rule.IPs, fmt.Sprintf("8.%d.%d.%d/32", n>>16, n>>8&255, n&255))
			}
			target.Rules = []RuleTarget{rule}
			out = append(out, target)
		}
		return out
	}
	entries := 1000
	for RoutingWireEstimate(slots(entries+250)) <= MaxRoutingBytes {
		entries += 250
	}
	want := (&Worker{}).corePlan(Plan{slots: slots(entries)}, time.Now(), nil)
	api, addr := rulesCore(t, corePlan{})
	began := time.Now()
	cmd := exec.Command(bin, "api", "adrules", "--server="+addr.String(), rulesTimeout, "stdin:")
	cmd.Stdin = bytes.NewReader(marshal(obj{"routing": renderRouting(want)}))
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	t.Logf("%d entries, estimate %d, landed in %s", 2*entries*domain.MaxSlots, RoutingWireEstimate(slots(entries)), time.Since(began))
	if rules, err := api.listRules(context.Background()); err != nil || !slices.Equal(rules, want.rules()) {
		t.Fatalf("read back %d rules, error %v", len(rules), err)
	}
}
