package runtime

import (
	"bytes"
	"context"
	"fmt"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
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
func rulesCore(t *testing.T, want corePlan) (coreAPI, string, string) {
	t.Helper()
	geoDir := filepath.Join(t.TempDir(), "geo")
	if _, err := (&xray{geoDir: geoDir}).provide(want, nil); err != nil {
		t.Fatal(err)
	}
	socket := filepath.Join(shortDir(t), apiSocket)
	outbounds := []obj{{"tag": blockTag, "protocol": "blackhole"}, directOutbound()}
	for _, ref := range want.installed() {
		outbounds = append(outbounds, obj{"tag": outboundTag(ref), "protocol": "freedom"})
	}
	startXrayEnv(t, obj{"log": obj{"loglevel": "warning"}, "api": obj{"tag": "api", "listen": listenOn(socket), "services": []string{"HandlerService", "RoutingService"}},
		"outbounds": outbounds, "routing": renderRouting(want)}, []string{"XRAY_LOCATION_ASSET=" + geoDir})
	return newCoreAPI(socket), socket, geoDir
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
	api, _, geoDir := rulesCore(t, want)
	test := exec.Command(xrayBin(t), "run", "-test", "-config", "stdin:", "-format", "json")
	test.Env = append(os.Environ(), "XRAY_LOCATION_ASSET="+geoDir)
	test.Stdin = bytes.NewReader(must(render(want, testSockets)))
	if out, err := test.CombinedOutput(); err != nil {
		t.Fatalf("the core refuses the config: %v: %s", err, out)
	}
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

// Large .dat-backed lists shared across every slot bypass gRPC's 4 MiB message limit and land fast.
func TestLargeSharedListsLandLive(t *testing.T) {
	bin := xrayBin(t)
	var domains, ips []string
	for n := range 50_000 {
		domains = append(domains, fmt.Sprintf("domain:h%d.ex", n))
	}
	for n := range 10_000 {
		ips = append(ips, fmt.Sprintf("8.%d.%d.0/24", n>>8&255, n&255))
	}
	var slots []SlotTarget
	for i := range domain.MaxSlots {
		target := workerTarget(workerSlot(domain.SlotID(fmt.Sprintf("slot%d", i)), uint8(i+1)), domain.Direct(), Passage{})
		target.Rules = []RuleTarget{{ID: "r1", ListDigest: digestOf("aa"), Domains: domains, IPs: ips, Selection: domain.Blocked()}}
		slots = append(slots, target)
	}
	want := (&Worker{}).corePlan(Plan{slots: slots}, time.Now(), nil)
	api, socket, geoDir := rulesCore(t, corePlan{})
	if _, err := (&xray{geoDir: geoDir}).provide(want, nil); err != nil {
		t.Fatal(err)
	}
	began := time.Now()
	cmd := exec.Command(bin, "api", "adrules", "--server=unix://"+socket, rulesTimeout, "stdin:")
	cmd.Env = append(os.Environ(), "XRAY_LOCATION_ASSET="+geoDir)
	cmd.Stdin = bytes.NewReader(marshal(obj{"routing": renderRouting(want)}))
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	t.Logf("%d shared entries across %d slots landed in %s", len(domains)+len(ips), domain.MaxSlots, time.Since(began))
	if rules, err := api.listRules(context.Background()); err != nil || !slices.Equal(rules, want.rules()) {
		t.Fatalf("read back %d rules, error %v", len(rules), err)
	}
	if got := decision(t, api, "s.slot0.tcp.s", "h49999.ex", ""); got != blockTag {
		t.Errorf("last domain went to %s, want %s", got, blockTag)
	}
	if got := decision(t, api, "s.slot7.tcp.s", "", "8.39.15.7"); got != blockTag {
		t.Errorf("last CIDR on slot7 went to %s, want %s", got, blockTag)
	}
}
