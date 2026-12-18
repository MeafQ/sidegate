package daemon

import (
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"sidegate/internal/domain"
	"sidegate/internal/fetch"
	gateway "sidegate/internal/runtime"
	"sidegate/internal/smartdns"
)

const smartIngress = `{"kind":"smartDns","interfaces":["br0"],"allow":[]}`

func smartBody(name string, exit domain.Exit, ingress string) string {
	body, _ := json.Marshal(exitDTO(exit))
	return fmt.Sprintf(`{"name":%q,"exit":%s,"ingress":%s}`, name, body, ingress)
}

func newSmartRig(t *testing.T) *rig {
	t.Helper()
	r := newListenerRig(t)
	r.c.lans[0].IPv6, r.c.lans[0].LocalDomain = true, "house.test"
	r.single("feed", "Block list", "https://lists.example/block", "ads.example\n203.0.113.0/24")
	if err := r.saveRoute("policy", "Policy", domain.DirectExit(), nil, on("feed", domain.BlockExit())); err != nil {
		t.Fatal(err)
	}
	return r
}

func (r *rig) addSmartDNS() SlotView {
	r.t.Helper()
	return slotAnswered(r.t, r.putSlotBody("dns", "new-dns", creates, smartBody("Home", domain.RouteExit("policy"), smartIngress)))
}

func TestSmartDNSDiscovery(t *testing.T) {
	dir := t.TempDir()
	if len(localDomains(filepath.Join(dir, "absent"))) != 0 {
		t.Fatal("found a suffix without a configuration")
	}
	if err := os.Mkdir(filepath.Join(dir, "bad.conf"), 0700); err != nil {
		t.Fatal(err)
	}
	for name, body := range map[string]string{
		"dhcp.dhcpServers-net_Management_br0_10-0-1-0-24.conf": "#domain=wrong,br0\ndomain=localdomain,br0\ndomain=global\ndomain=other,eth0\n",
		"dhcp.dhcpServers-net_Home_LAN_br10_10-0-10-0-24.conf": " domain=home.test,br10 \r\ndomain=bad,br0,br10",
		"c.bak":       "domain=bad,br0",
		"extras.conf": "domain=guest.lan, br20\ndomain= home.lan , br30 # comment\ndomain=work.lan,br40#office\ndomain= , br50\n",
	} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
	}
	suffix, networks := dnsmasqMeta(dir)
	if len(suffix) != 5 || suffix["br10"] != "home.test" || suffix["br0"] != "localdomain" ||
		suffix["br20"] != "guest.lan" || suffix["br30"] != "home.lan" || suffix["br40"] != "work.lan" {
		t.Fatal(suffix)
	}
	if len(networks) != 2 || networks["br0"] != "Management" || networks["br10"] != "Home LAN" {
		t.Fatal(networks)
	}
	for addr, want := range map[string]bool{"fd10::1": true, "2001:db8::1": true, "fe80::1": false, "::1": false, "ff02::1": false} {
		lan := bridgeLAN("br10", suffix["br10"], []net.Addr{
			&net.IPNet{IP: net.ParseIP("10.0.10.1"), Mask: net.CIDRMask(24, 32)},
			&net.IPNet{IP: net.ParseIP(addr), Mask: net.CIDRMask(64, 128)},
		})
		if len(lan) != 1 || lan[0].IPv6 != want || lan[0].LocalDomain != "home.test" || lan[0].Prefix != "10.0.10.0/24" {
			t.Fatalf("%s: %+v", addr, lan)
		}
	}
	r := newSmartRig(t)
	r.c.lans[0].Network = "Fallback"
	r.c.publish(r.clock)
	if got := r.app.Snapshot().Host.Interfaces[0].Network; got != "Fallback" {
		t.Fatalf("fallback network = %q", got)
	}
	r.c.lanNetworks = map[string]string{r.c.lans[0].Prefix: "Office VLAN"}
	r.c.publish(r.clock)
	if got := r.app.Snapshot().Host.Interfaces[0].Network; got != "Office VLAN" {
		t.Fatalf("unifi override network = %q", got)
	}
}

func TestSmartDNSIngress(t *testing.T) {
	r := newSmartRig(t)
	for i, field := range []string{`"scope":{}`, `"port":53`, `"username":""`, `"password":""`, `"udp":false`, `"target":"host"`, `"targetPort":443`, `"network":"tcp"`} {
		body := smartBody("Home", domain.RouteExit("policy"), strings.TrimSuffix(smartIngress, "}")+","+field+"}")
		wantAnswer(t, field, r.putSlotBody("dns", fmt.Sprint("field", i), creates, body), 400, RefusedMalformed)
	}
	for _, tc := range []struct {
		name, old, replacement string
		status                 int
		reason                 Reason
	}{
		{"no-allow", `,"allow":[]`, "", 400, RefusedMalformed},
		{"unmasked", "[]", `["192.168.1.3/24"]`, 422, RefusedMalformed},
		{"ipv6", "[]", `["fd01::/64"]`, 422, RefusedMalformed},
		{"wan", "br0", "eth0", 422, RefusedMalformed},
		{"gone", "br0", "br10", 409, RefusedInterfaceDown},
	} {
		body := smartBody("Home", domain.RouteExit("policy"), strings.Replace(smartIngress, tc.old, tc.replacement, 1))
		wantAnswer(t, tc.name, r.putSlotBody("dns", tc.name, creates, body), tc.status, tc.reason)
	}
	v := r.addSmartDNS()
	body, _ := json.Marshal(v.Ingress)
	if string(body) != smartIngress || v.SmartDNS == nil || len(v.SmartDNS.Bridges) != 1 || v.SmartDNS.Bridges[0].Bridge != "br0" ||
		!v.SmartDNS.DNSEnabled || !v.SmartDNS.IPEnabled || v.SmartDNS.IPv6Blocked ||
		!v.SmartDNS.IPv6Bridge || v.SmartDNS.DNSReady || v.Unifi != nil || len(*r.c.clients.Load()) != 0 {
		t.Fatalf("ingress %s, status %+v", body, v.SmartDNS)
	}
	old := r.c.state.slots["dns"].Slot.Allocation
	other := smartBody("Other", domain.RouteExit("policy"), smartIngress)
	wantAnswer(t, "shared bridge", r.putSlotBody("other", "other", creates, other), 409, RefusedBridgeBusy)
	wantAnswer(t, "port", r.putSlotBody("other", "port", creates, listenerBody("Other", strings.Replace(deskProxy, "1080", fmt.Sprint(old.DNSPort), 1))), 409, RefusedPortBusy)
	wantAnswer(t, "change kind", r.putSlotBody("dns", "kind", at(1), changeListener(gameForward)), 422, RefusedMalformed)
	r.c.lans = nil
	allowed := strings.Replace(smartIngress, "[]", `["192.168.1.3","192.168.1.2/32","192.168.1.3/32"]`, 1)
	v = slotAnswered(t, r.putSlotBody("dns", "allow", at(1), changeListener(allowed)))
	if v.Version != 2 || !slices.Equal(*v.Ingress.Allow, []string{"192.168.1.2/32", "192.168.1.3/32"}) {
		t.Fatal(v)
	}
	move := changeListener(strings.Replace(allowed, "br0", "br1", 1))
	wantAnswer(t, "move", r.putSlotBody("dns", "move", at(2), move), 409, RefusedInterfaceDown)
	r.c.lans = []LANView{{Name: "br0", Address: "192.168.1.1"}, {Name: "br1", Address: "192.168.2.1"}}
	both := changeListener(`{"kind":"smartDns","interfaces":["br1","br0"],"allow":["192.168.1.2","192.168.2.5/32"]}`)
	v = slotAnswered(t, r.putSlotBody("dns", "multi-allow", at(2), both))
	if v.Version != 3 || !slices.Equal(v.Ingress.Interfaces, []string{"br0", "br1"}) ||
		!slices.Equal(*v.Ingress.Allow, []string{"192.168.1.2/32", "192.168.2.5/32"}) {
		t.Fatal(v)
	}
	slotAnswered(t, r.putSlotBody("dns", "move-again", at(3), move))
	r = r.reopened()
	a := r.c.state.slots["dns"].Slot.Allocation
	if !a.IsSmartDNS() || a.Ingress.Interfaces != "br1" || a.Ordinal != old.Ordinal || a.DNSPort != old.DNSPort || a.TPROXYPort != old.TPROXYPort {
		t.Fatal(a)
	}
	if _, err := r.take(DeleteSlot{ID: "dns", Expected: 4}); err != nil {
		t.Fatal(err)
	}
	other = strings.Replace(other, "br0", "br1", 1)
	wantAnswer(t, "recreate on absent bridge", r.putSlotBody("dns", "remake", creates, other), 409, RefusedInterfaceDown)
	wantAnswer(t, "reserved through removal", r.putSlotBody("other", "during", creates, other), 409, RefusedBridgeBusy)
	if err := r.c.applyReport(t.Context(), gateway.Report{Deleted: []domain.SlotID{"dns"}}); err != nil {
		t.Fatal(err)
	}
	r.c.lans = []LANView{{Name: "br1", Address: "192.168.1.1"}}
	slotAnswered(t, r.putSlotBody("other", "after", creates, other))
}

// A verified bridge stays open even when its only server is down.
func (r *rig) readySmartDNS(bridge gateway.SmartDNSBridgeStatus) SlotView {
	r.t.Helper()
	target := r.targetOf("dns")
	report := appliedReport(target)
	if reason, down := target.Selection.Down(); down {
		report.Applied = domain.DownBlocked(reason)
	}
	report.Phase, report.NetworkEstablished = gateway.Ready, true
	b := target.Bridges[0]
	bridge.Bridge, bridge.Addresses, bridge.IPv6Bridge = b.Bridge, b.Addresses, b.IPv6
	bridge.DNSReady, bridge.ProxyReady = true, true
	dns := r.app.Snapshot().Slots[0].SmartDNS
	report.SmartDNS = &gateway.SmartDNSStatus{DNSEnabled: dns.DNSEnabled, IPEnabled: dns.IPEnabled, DNSReady: true,
		ProxyReady: true, IPv6NAT: bridge.IPv6NAT, Bridges: []gateway.SmartDNSBridgeStatus{bridge}}
	if err := r.c.applyReport(r.t.Context(), gateway.Report{Slots: []gateway.SlotReport{report}}); err != nil {
		r.t.Fatal(err)
	}
	return r.app.Snapshot().Slots[0]
}

func TestSmartDNSLeafExits(t *testing.T) {
	for _, exit := range []domain.Exit{domain.DirectExit(), domain.BlockExit(), domain.ServerExit("de"),
		domain.GroupExit(sourceGroup("servers")), domain.SourceExit("servers"), domain.AllExit()} {
		t.Run(exit.Kind(), func(t *testing.T) {
			r := newListenerRig(t)
			r.seed(lineage(t, "de", "servers", "DE", "198.51.100.10"))
			v := slotAnswered(t, r.putSlotBody("dns", "new", creates, smartBody("Home", exit, smartIngress)))
			if v.Exit != exitDTO(exit) || len(v.Rules) != 0 || v.SmartDNS == nil || v.SmartDNS.DNSEnabled ||
				v.SmartDNS.IPEnabled != !exit.Direct() || v.SmartDNS.DNSReady || v.SmartDNS.IPv6Blocked {
				t.Fatalf("create %+v, status %+v", v, v.SmartDNS)
			}
			const path = "api/slots/dns/dns-probe"
			wantAnswer(t, "start", r.write(http.MethodPost, path, "", nil, "{}"), 400, RefusedBadQuery)
			wantAnswer(t, "result", r.write(http.MethodGet, path+"/test", "", nil, ""), 400, RefusedBadQuery)

			r.frame(domain.WANUp, r.probe("de", domain.Succeeded, 10))
			status := gateway.SmartDNSBridgeStatus{IPv6Blocked: !exit.Direct()}
			v = r.readySmartDNS(status)
			if v.Pending || v.Runtime.Phase != "ready" || !v.Runtime.NetworkEstablished || !v.SmartDNS.DNSReady ||
				!v.SmartDNS.ProxyReady || v.SmartDNS.IPv6Blocked != status.IPv6Blocked {
				t.Fatalf("landing %+v, status %+v", v, v.SmartDNS)
			}
			if exit.Direct() || exit.Block() {
				wantState(t, v, exit.Kind(), "")
				if v.Runtime.Applied.Kind != exit.Kind() || v.AppliedServer != nil {
					t.Fatalf("applied %+v", v)
				}
				return
			}
			wantState(t, v, "serving", "")
			if v.Runtime.Applied.Kind != "up" || v.AppliedServer == nil || *v.AppliedServer != "de" {
				t.Fatalf("applied %+v", v)
			}

			r.failAlone("de")
			if v := r.app.Snapshot().Slots[0]; v.Status != "failed" || !v.Pending {
				t.Fatalf("unverified failure %+v", v)
			}
			v = r.readySmartDNS(status)
			if v.Pending || v.Status != "failed" || v.DownReason == nil || v.Runtime.Applied.Kind != "down" || v.AppliedServer != nil ||
				!v.SmartDNS.DNSReady || !v.SmartDNS.ProxyReady || v.SmartDNS.DNSEnabled || !v.SmartDNS.IPEnabled {
				t.Fatalf("verified failure %+v, status %+v", v, v.SmartDNS)
			}
		})
	}
}

func TestSmartDNSRouteChangesAndReturn(t *testing.T) {
	r := newSmartRig(t)
	r.seed(lineage(t, "de", "servers", "DE", "198.51.100.10"))
	r.paste("manual", "cdn.example")
	direct := on("manual", domain.DirectExit())
	save := func(def domain.Exit, rules ...domain.RouteRule) {
		t.Helper()
		if err := r.saveRoute("policy", "Policy", def, nil, rules...); err != nil {
			t.Fatal(err)
		}
		r.settle()
	}
	save(domain.BlockExit(), direct)
	v := r.addSmartDNS()
	if !v.SmartDNS.DNSEnabled || !v.SmartDNS.IPEnabled || v.SmartDNS.IPv6Blocked {
		t.Fatalf("before readback %+v", v.SmartDNS)
	}
	status := gateway.SmartDNSBridgeStatus{IPv6Blocked: true}
	v = r.readySmartDNS(status)
	if v.Pending || v.Runtime.Applied.Kind != "block" || !v.SmartDNS.IPv6Blocked || len(v.Rules) != 1 ||
		v.Rules[0].ID != direct.ID || v.Rules[0].Pending || v.Rules[0].Applied.Kind != "direct" {
		t.Fatalf("Block with mirrored Direct %+v", v)
	}

	save(domain.ServerExit("de"), direct)
	r.frame(domain.WANUp, r.probe("de", domain.Succeeded, 10))
	v = r.readySmartDNS(status)
	if v.Pending || v.Runtime.Applied.Kind != "up" || v.AppliedServer == nil || *v.AppliedServer != "de" ||
		!v.SmartDNS.IPEnabled || !v.SmartDNS.DNSEnabled || v.Rules[0].Applied.Kind != "direct" {
		t.Fatalf("server default %+v", v)
	}

	wantRefusal(t, "missing server", r.edit("dns", SetSlotExit(domain.ServerExit("gone"), 0)), KindValidation, RefusedServerGone)
	v = slotAnswered(t, r.putSlotBody("dns", "hold", at(1), `{"kind":"setExit","exit":{"kind":"direct"},"duration":{"seconds":3600}}`))
	if v.Revert == nil || v.Revert.Exit.Route != "policy" || v.SmartDNS.DNSEnabled || v.SmartDNS.IPEnabled || !v.SmartDNS.IPv6Blocked {
		t.Fatalf("timed Direct before removal of the IPv6 block %+v, status %+v", v, v.SmartDNS)
	}
	save(domain.DirectExit(), direct)
	r.paste("manual", "203.0.113.2/32")
	r.mustEdit("dns", RevertSlotNow())
	r.settle()
	v = r.readySmartDNS(gateway.SmartDNSBridgeStatus{})
	if v.Exit.Route != "policy" || v.Revert != nil || v.Pending || v.Runtime.Applied.Kind != "direct" ||
		v.SmartDNS.DNSEnabled || v.SmartDNS.IPEnabled || v.SmartDNS.IPv6Blocked || len(v.Rules) != 1 || v.Rules[0].Pending {
		t.Fatalf("inert return %+v, status %+v", v, v.SmartDNS)
	}

	r.paste("manual", "cdn.example")
	save(domain.DirectExit(), direct, on("feed", domain.BlockExit()))
	if dns := r.app.Snapshot().Slots[0].SmartDNS; !dns.DNSEnabled || !dns.IPEnabled {
		t.Fatalf("Direct domain before Block IP %+v", dns)
	}
	save(domain.DirectExit())
	v = r.readySmartDNS(gateway.SmartDNSBridgeStatus{})
	if v.Pending || len(v.Rules) != 0 || v.Runtime.Applied.Kind != "direct" || v.SmartDNS.DNSEnabled || v.SmartDNS.IPEnabled {
		t.Fatalf("empty route %+v, status %+v", v, v.SmartDNS)
	}
}

func TestSmartDNSRouteRefresh(t *testing.T) {
	r := newSmartRig(t)
	r.addSmartDNS()
	const path = "api/slots/dns/dns-probe"
	probe := r.app.dnsProbes.start(r.app.Snapshot().Slots[0], time.Now().UTC())
	result := func() pageAnswer { return r.write(http.MethodGet, path+"/"+probe.Nonce, "", nil, "") }
	hit := smartdns.ProbeHit{Slot: "dns", Bridge: "br0", Nonce: probe.Nonce, Family: 4, ClientIP: netip.MustParseAddr("192.168.1.23"), At: time.Now()}
	r.app.dnsProbes.observe(hit)
	report := appliedReport(r.targetOf("dns"))
	report.SmartDNS = &gateway.SmartDNSStatus{DNSEnabled: true, IPEnabled: true, DNSReady: true, ProxyReady: true, IPv6NAT: true,
		Bridges: []gateway.SmartDNSBridgeStatus{{Bridge: "br0", IPv6Bridge: true, IPv6NAT: true, IPv6Redirect: true,
			ContentFiltering: true, IPv4Packets: 42, IPv6Probe: smartdns.ProbeHit{Family: 6, ClientIP: netip.MustParseAddr("fd10::23"), At: r.clock}}}}
	if err := r.c.applyReport(t.Context(), gateway.Report{Slots: []gateway.SlotReport{report}}); err != nil {
		t.Fatal(err)
	}
	if v := r.app.Snapshot().Slots[0].SmartDNS; v.Bridges[0].IPv4Probe == nil || v.Bridges[0].IPv6Probe == nil {
		t.Fatalf("missing probes before refresh %+v", v)
	}
	ipOnly := r.singleRead("203.0.113.0/24")
	r.applyRead("feed", ipOnly)
	target := r.targetOf("dns").Rules[0]
	if f := r.c.state.lists["feed"].Fetch; f.Failure != "" || f.ETag != ipOnly.Next.ETag || len(target.Domains) != 0 || !slices.Equal(target.IPs, ipOnly.Single.IPs) {
		t.Fatalf("IP-only refresh %+v, rule %+v", f, target)
	}
	if v := r.app.Snapshot().Slots[0].SmartDNS; v.DNSEnabled || !v.IPEnabled || !v.DNSReady || !v.ProxyReady ||
		!v.IPv6NAT || v.IPv6Redirect || v.ContentFiltering || v.IPv4Packets != 42 || v.Bridges[0].IPv4Probe != nil || v.Bridges[0].IPv6Probe != nil {
		t.Fatalf("IP-only status %+v", v)
	}
	for _, a := range []pageAnswer{r.write(http.MethodPost, path, "", nil, "{}"), result()} {
		wantAnswer(t, "IP-only probe", a, 400, RefusedBadQuery)
		if !strings.Contains(a.body, "DNS checks require a route with domain rules.") {
			t.Fatal(a.body)
		}
	}
	before, _ := r.slice("feed", "")
	r.applyRead("feed", r.failedRead("feed", fetch.FailNoUsableEntries))
	after, _ := r.slice("feed", "")
	if f := r.c.state.lists["feed"].Fetch; f.Failure != string(fetch.FailNoUsableEntries) || before.Entries.Digest != after.Entries.Digest {
		t.Fatalf("failed refresh %+v %+v", f, after)
	}
	r.applyRead("feed", r.singleRead("cdn.example"))
	if v := r.app.Snapshot().Slots[0].SmartDNS; !v.DNSEnabled || v.IPEnabled || v.Bridges[0].IPv4Probe != nil {
		t.Fatalf("domain-only refresh %+v", v)
	}
	wantAnswer(t, "old probe after DNS resumes", result(), 404, RefusedNoRoute)
}

func TestSmartDNSPlanAndTwoGates(t *testing.T) {
	r := newSmartRig(t)
	r.seed(lineage(t, "de", "servers", "DE", "198.51.100.10"))
	r.paste("video", "video.example")
	if err := r.saveRoute("policy", "Policy", domain.DirectExit(), nil, on("feed", domain.BlockExit()), on("video", domain.ServerExit("de"))); err != nil {
		t.Fatal(err)
	}
	r.addSmartDNS()
	r.frame(domain.WANUp, r.probe("de", domain.Succeeded, 10))
	target := r.targetOf("dns")
	if target.Bridges[0].LocalDomain != "house.test" || !target.Selection.IsDirect() || target.Passage != (gateway.Passage{}) ||
		len(target.Rules) != 2 || target.Rules[1].Selection != domain.Serving(r.ref("de")) || !target.Rules[0].Selection.IsBlocked() || len(target.Rules[0].IPs) != 1 || len(target.Rules[0].Domains) != 1 {
		t.Fatalf("target %+v", target)
	}
	changed := slices.Clone(r.c.lans)
	changed[0].LocalDomain = "changed.lan"
	r.c.updateLAN(changed)
	r.settle()
	select {
	case p := <-r.c.goals:
		if p.Slots()[0].Bridges[0].LocalDomain != "changed.lan" {
			t.Fatal("suffix change missed by plan")
		}
	default:
		t.Fatal("no new plan")
	}
	row := r.c.state.slots["dns"]
	row.Selection = domain.Closed(domain.NoUsableServer)
	row.Rules = nil
	if r.c.closes(row) {
		t.Fatal("rule outage closed DNS")
	}
	report := appliedReport(target)
	apply := func(status gateway.SmartDNSStatus) SlotView {
		t.Helper()
		report.SmartDNS = &status
		report.NetworkEstablished = status.DNSReady
		if err := r.c.applyReport(t.Context(), gateway.Report{Slots: []gateway.SlotReport{report}}); err != nil {
			t.Fatal(err)
		}
		return r.app.Snapshot().Slots[0]
	}
	status := gateway.SmartDNSStatus{DNSReady: true, IPv6NAT: true, Bridges: []gateway.SmartDNSBridgeStatus{
		{Bridge: "br0", DNSReady: true, IPv6Bridge: true, IPv6NAT: true, IPv6Redirect: true, ContentFiltering: true, IPv4Packets: 2}}}
	if v := apply(status); !v.Pending || v.Runtime.Applied.Kind != "down" || !v.SmartDNS.DNSReady || v.SmartDNS.ProxyReady {
		t.Fatalf("premature landing %+v", v)
	}
	status.ProxyReady = true
	v := apply(status)
	if v.Pending || v.Runtime.Applied.Kind != "direct" || v.Rules[0].Applied.Kind != "block" || v.Rules[1].Applied.Kind != "up" || v.Rules[1].Pending || !v.SmartDNS.ProxyReady || !v.SmartDNS.IPv6Redirect || !v.SmartDNS.IPv6NAT || !v.SmartDNS.ContentFiltering {
		t.Fatalf("landing %+v %+v", v, v.SmartDNS)
	}
	status.ProxyReady = false
	status.Bridges = slices.Clone(status.Bridges)
	status.Bridges[0].IPv6Packets = 25
	if v := apply(status); v.Runtime.Applied.Kind != "down" || !v.SmartDNS.DNSReady || v.SmartDNS.IPv6Packets != 25 {
		t.Fatal("missed status-only update")
	}
	report.ErrorCode = gateway.ErrorCodeSmartDNSOverlap
	if v := apply(status); v.Runtime.ErrorCode == nil || *v.Runtime.ErrorCode != report.ErrorCode {
		t.Fatal("missed error-only update")
	}
	report.Phase = gateway.Closed
	if v := apply(status); v.Runtime.Phase != "closed" {
		t.Fatal("missed phase-only update")
	}
}

func TestSmartDNSBrowserProbe(t *testing.T) {
	r := newSmartRig(t)
	r.addSmartDNS()
	r.putSlot("vpn", exitIntent(t, "VPN", domain.DirectExit()))
	slotAnswered(t, r.putSlotBody("lan", "proxy", creates, listenerBody("Proxy", deskProxy)))
	r.c.lans = append(r.c.lans, LANView{Name: "br10", Address: "192.168.1.1"})
	slotAnswered(t, r.putSlotBody("other", "other", creates, smartBody("Other", domain.RouteExit("policy"), strings.Replace(smartIngress, "br0", "br10", 1))))
	report := appliedReport(r.targetOf("dns"))
	status := gateway.SmartDNSStatus{DNSReady: true, Bridges: []gateway.SmartDNSBridgeStatus{{Bridge: "br0", DNSReady: true, ContentFiltering: true, IPv4Packets: 42}}}
	report.SmartDNS = &status
	if err := r.c.applyReport(t.Context(), gateway.Report{Slots: []gateway.SlotReport{report}}); err != nil {
		t.Fatal(err)
	}
	const path = "api/slots/dns/dns-probe"
	get := func(url string) pageAnswer { return r.write(http.MethodGet, url, "", nil, "") }
	post := func(url, body string) pageAnswer { return r.write(http.MethodPost, url, "", nil, body) }
	for _, tc := range []struct {
		id     string
		code   int
		reason Reason
	}{{"gone", 404, RefusedSlotGone}, {"vpn", 400, RefusedBadQuery}, {"lan", 400, RefusedBadQuery}} {
		url := "api/slots/" + tc.id + "/dns-probe"
		wantAnswer(t, "start", post(url, "{}"), tc.code, tc.reason)
		wantAnswer(t, "result", get(url+"/test"), tc.code, tc.reason)
	}
	for _, bad := range []string{"null", `{"nonce":"fake"}`, "[]", "{}{}"} {
		wantAnswer(t, bad, post(path, bad), 400, RefusedMalformed)
	}
	start := func(body string) SmartDNSProbeStart {
		t.Helper()
		answer := post(path, body)
		var s SmartDNSProbeStart
		if answer.status != 200 || answer.revision != "" || json.Unmarshal([]byte(answer.body), &s) != nil {
			t.Fatal(answer)
		}
		b, err := hex.DecodeString(s.Nonce)
		if err != nil || len(b) != 8 || s.Nonce != strings.ToLower(s.Nonce) || s.Hostname != s.Nonce+".check.sidegate.internal" || !slices.Equal(s.Bridges, []string{"br0"}) || !s.ExpiresAt.After(time.Now()) {
			t.Fatal(s)
		}
		return s
	}
	one, two := start("{}"), start("")
	if one.Nonce == two.Nonce {
		t.Fatal("nonce reused")
	}
	wantAnswer(t, "wrong slot", get("api/slots/other/dns-probe/"+one.Nonce), 404, RefusedNoRoute)
	wantAnswer(t, "unknown", get(path+"/not-issued"), 404, RefusedNoRoute)
	result := func(nonce string) SmartDNSProbeResult {
		t.Helper()
		a := get(path + "/" + nonce)
		var v SmartDNSProbeResult
		if a.status != 200 || a.revision != "" || json.Unmarshal([]byte(a.body), &v) != nil || v.Nonce != nonce || !v.ContentFiltering || !v.DNSReady || v.IPv4Packets != 42 {
			t.Fatal(a)
		}
		return v
	}
	hit := smartdns.ProbeHit{Slot: "dns", Bridge: "br10", Nonce: one.Nonce, Family: 4, ClientIP: netip.MustParseAddr("192.168.1.23"), At: time.Now()}
	r.app.dnsProbes.observe(hit)
	if v := result(one.Nonce); v.IPv4.Observed || v.IPv4.ClientIP != "" || v.IPv4.At != nil {
		t.Fatal(v)
	}
	hit.Bridge = "br0"
	before := r.app.Snapshot()
	r.app.dnsProbes.observe(hit)
	if v := result(one.Nonce); !v.IPv4.Observed || v.IPv4.Bridge != "br0" || v.IPv4.ClientIP != "192.168.1.23" || !v.IPv4.At.Equal(hit.At) || v.IPv6.Observed || result(two.Nonce).IPv4.Observed {
		t.Fatal(v)
	}
	hit.Family, hit.ClientIP = 6, netip.MustParseAddr("fd10::23")
	r.app.dnsProbes.observe(hit)
	if v := result(one.Nonce); !v.IPv6.Observed || v.IPv6.Bridge != "br0" || v.IPv6.ClientIP != "fd10::23" || !v.IPv4.Observed {
		t.Fatal(v)
	}
	if v := r.app.Snapshot().Slots[0].SmartDNS; v.Bridges[0].IPv4Probe == nil || v.Bridges[0].IPv6Probe == nil || v.Bridges[0].IPv6Probe.Nonce != one.Nonce || before.Slots[0].SmartDNS.Bridges[0].IPv4Probe != nil {
		t.Fatalf("live state %+v", v)
	}
	next := status
	hit.At = hit.At.Add(time.Second)
	hit.ClientIP = netip.MustParseAddr("fd10::33")
	next.Bridges = slices.Clone(status.Bridges)
	next.Bridges[0].IPv6Probe = hit
	report.SmartDNS = &next
	if err := r.c.applyReport(t.Context(), gateway.Report{Slots: []gateway.SlotReport{report}}); err != nil {
		t.Fatal(err)
	}
	if got := r.app.Snapshot().Slots[0].SmartDNS.Bridges[0].IPv6Probe.ClientIP; got != "fd10::33" || result(one.Nonce).IPv6.ClientIP != got {
		t.Fatal("older hit displaced newer report")
	}
	edit := r.putSlotBody("dns", "rename", at(1), `{"kind":"rename","name":"Renamed"}`)
	if edit.status != 200 || strings.Contains(edit.body, one.Nonce) || strings.Contains(edit.body, "fd10::33") {
		t.Fatalf("probe in durable receipt %s", edit.body)
	}
	if v := result(one.Nonce); !v.IPv4.Observed || !v.IPv6.Observed {
		t.Fatal("rename lost the probe")
	}
}

func TestSmartDNSProbeBoundsAndCSRF(t *testing.T) {
	recordingTest(t, func(t *testing.T, f *recordingRig) {
		req := httptest.NewRequest(http.MethodPost, DefaultBasePath+"api/slots/dns/dns-probe", nil)
		req.Header.Set(AuthHeader, "owner")
		req.Header.Set(RoleHeader, "owner")
		req.Header.Set(ProofHeader, "proof")
		rw := httptest.NewRecorder()
		f.h.ServeHTTP(rw, req)
		if rw.Code != 403 || len(f.app.dnsProbes.issued) != 0 {
			t.Fatal(rw.Code)
		}
	})
	var d smartDNSProbes
	slot := SlotView{ID: "dns", SmartDNS: &SmartDNSDTO{Bridges: []SmartDNSBridgeDTO{{Bridge: "br0"}}, DNSEnabled: true}}
	first := d.start(slot, t0)
	second := d.start(slot, t0.Add(time.Second))
	for i := 2; i <= dnsProbeLimit; i++ {
		d.start(slot, t0.Add(time.Duration(i)*time.Second))
	}
	if _, ok := d.lookup(slot, first.Nonce, t0.Add(time.Minute)); ok || len(d.issued) != dnsProbeLimit {
		t.Fatal("oldest probe retained")
	}
	if _, ok := d.lookup(slot, second.Nonce, second.ExpiresAt.Add(-time.Second)); !ok {
		t.Fatal("lost live probe")
	}
	if _, ok := d.lookup(slot, second.Nonce, second.ExpiresAt); ok {
		t.Fatal("expired probe accepted")
	}
	slot.SmartDNS.Bridges[0].Bridge = "br10"
	if _, ok := d.lookup(slot, second.Nonce, t0.Add(time.Minute)); ok {
		t.Fatal("probe followed a bridge move")
	}
}

func newMultiSmartRig(t *testing.T) *rig {
	t.Helper()
	r := newSmartRig(t)
	r.c.lans = append(r.c.lans, LANView{Name: "br20", Address: "10.0.20.1", Prefix: "10.0.20.0/24", LocalDomain: "office.test"})
	multi := strings.Replace(smartIngress, `["br0"]`, `["br20","br0"]`, 1)
	v := slotAnswered(t, r.putSlotBody("dns", "new", creates, smartBody("DNS", domain.RouteExit("policy"), multi)))
	if !slices.Equal(v.Ingress.Interfaces, []string{"br0", "br20"}) || len(v.Endpoints) != 0 || len(v.SmartDNS.Bridges) != 2 ||
		v.SmartDNS.Bridges[0].Bridge != "br0" || !v.SmartDNS.IPv6Bridge || !slices.Equal(v.SmartDNS.Bridges[1].Addresses, []string{"10.0.20.1"}) {
		t.Fatalf("before readback %+v", v)
	}
	return r
}

func TestSmartDNSMultiBridgeReadback(t *testing.T) {
	r := newMultiSmartRig(t)
	target := r.targetOf("dns")
	if len(target.Bridges) != 2 || target.Bridges[0].LocalDomain != "house.test" || target.Bridges[1].LocalDomain != "office.test" {
		t.Fatal(target.Bridges)
	}
	report := appliedReport(target)
	report.NetworkEstablished = true
	apply := func(bridges ...gateway.SmartDNSBridgeStatus) SlotView {
		t.Helper()
		report.SmartDNS = &gateway.SmartDNSStatus{DNSEnabled: true, IPEnabled: true, DNSReady: true, ProxyReady: true,
			IPv6NAT: true, Bridges: bridges}
		if err := r.c.applyReport(t.Context(), gateway.Report{Slots: []gateway.SlotReport{report}}); err != nil {
			t.Fatal(err)
		}
		return r.app.Snapshot().Slots[0]
	}
	a := gateway.SmartDNSBridgeStatus{Bridge: "br0", Addresses: target.Bridges[0].Addresses, DNSReady: true, ProxyReady: true,
		IPv6Bridge: true, IPv6NAT: true, IPv6Redirect: true, IPv4Packets: 10, IPv6Packets: 21}
	b := gateway.SmartDNSBridgeStatus{Bridge: "br20", IPv6NAT: true, IPv6Blocked: true, ContentFiltering: true,
		IPv4Packets: 4, IPv6Packets: 6, ErrorCode: gateway.ErrorCodeInterfaceDown}
	for _, stale := range [][]gateway.SmartDNSBridgeStatus{{a}, {a, a}, {a, {Bridge: "br2"}}} {
		if v := apply(stale...); !v.Pending || v.SmartDNS.DNSReady || v.SmartDNS.IPv4Packets != 0 {
			t.Fatalf("stale selection landed %+v", v)
		}
	}
	v := apply(a, b)
	dns := v.SmartDNS
	if v.Pending || v.Runtime.ErrorCode != nil || !dns.DNSReady || !dns.ProxyReady || !dns.IPv6Bridge || !dns.IPv6NAT ||
		!dns.IPv6Redirect || !dns.IPv6Blocked || !dns.ContentFiltering || dns.IPv4Packets != 14 || dns.IPv6Packets != 27 ||
		dns.Bridges[1].ErrorCode != "interface_down" || dns.Bridges[1].Addresses == nil || len(dns.Bridges[1].Addresses) != 0 {
		t.Fatalf("partial readiness %+v", dns)
	}
	b.IPv6Bridge = true
	if apply(a, b).SmartDNS.IPv6Redirect {
		t.Fatal("missing IPv6 redirect masked by another bridge")
	}
	b.IPv6Redirect = true
	if !apply(a, b).SmartDNS.IPv6Redirect {
		t.Fatal("all IPv6 bridges redirected")
	}
	a.IPv6Bridge, b.IPv6Bridge = false, false
	if v := apply(a, b).SmartDNS; v.IPv6Bridge || v.IPv6Redirect {
		t.Fatal("IPv4-only selection reported a redirect")
	}
	b.IPv4Packets++
	if v := apply(a, b).SmartDNS; v.IPv4Packets != 15 || v.Bridges[1].IPv4Packets != 5 {
		t.Fatal("counter-only update lost")
	}
	r.setExit("dns", domain.DirectExit())
	r.settle()
	if v := r.app.Snapshot().Slots[0].SmartDNS; v.DNSEnabled || v.ContentFiltering || v.Bridges[1].ContentFiltering || v.Bridges[1].IPv6Redirect {
		t.Fatal("DNS-only flags survived a switch to Direct", v)
	}
}

func TestSmartDNSMultiBridgeProbe(t *testing.T) {
	r := newMultiSmartRig(t)
	const path = "api/slots/dns/dns-probe"
	var start SmartDNSProbeStart
	resp := r.write(http.MethodPost, path, "", nil, "{}")
	if resp.status != 200 || json.Unmarshal([]byte(resp.body), &start) != nil || !slices.Equal(start.Bridges, []string{"br0", "br20"}) {
		t.Fatal(resp)
	}
	get := func() pageAnswer { return r.write(http.MethodGet, path+"/"+start.Nonce, "", nil, "") }
	before := r.app.Snapshot()
	hit := smartdns.ProbeHit{Slot: "dns", Nonce: start.Nonce, Bridge: "br20", Family: 4, ClientIP: netip.MustParseAddr("10.0.20.32"), At: time.Now()}
	r.app.dnsProbes.observe(hit)
	hit.Bridge, hit.Family, hit.ClientIP = "br0", 6, netip.MustParseAddr("fd00::12")
	r.app.dnsProbes.observe(hit)
	resp = get()
	var result SmartDNSProbeResult
	if resp.status != 200 || json.Unmarshal([]byte(resp.body), &result) != nil || !slices.Equal(result.Bridges, start.Bridges) ||
		!result.IPv4.Observed || result.IPv4.Bridge != "br20" || result.IPv4.ClientIP != "10.0.20.32" ||
		!result.IPv6.Observed || result.IPv6.Bridge != "br0" || result.IPv6.ClientIP != "fd00::12" {
		t.Fatal(resp)
	}
	if b := before.Slots[0].SmartDNS.Bridges; b[0].IPv6Probe != nil || b[1].IPv4Probe != nil {
		t.Fatal("live hits changed published bridge rows")
	}
	answer := r.putSlotBody("dns", "rename", at(1), `{"kind":"rename","name":"Work"}`)
	receipt, _, ok, err := r.c.store.receipt(t.Context(), "rename")
	if !ok || err != nil || receipt.Answer == nil || string(receipt.Answer.Body) != answer.body || strings.Contains(answer.body, start.Nonce) ||
		strings.Contains(answer.body, "10.0.20.32") || strings.Contains(answer.body, "fd00::12") {
		t.Fatalf("stored probe details or missing receipt: %s (%v)", answer.body, err)
	}
	for _, b := range slotAnswered(t, answer).SmartDNS.Bridges {
		if b.IPv4Probe != nil || b.IPv6Probe != nil {
			t.Fatal("write retained probe", b)
		}
	}
	if b := r.app.Snapshot().Slots[0].SmartDNS.Bridges; b[0].IPv6Probe == nil || b[0].IPv4Probe != nil || b[1].IPv4Probe == nil || b[1].IPv6Probe != nil {
		t.Fatal("live probes lost or mixed", b)
	}
	slotAnswered(t, r.putSlotBody("dns", "remove", at(2), changeListener(smartIngress)))
	wantAnswer(t, "lost issued bridge", get(), 404, RefusedNoRoute)
	if len(r.app.dnsProbes.issued) != 0 || len(r.app.dnsProbes.live) != 1 {
		t.Fatal("old probe or bridge retained")
	}
	slot := r.app.Snapshot().Slots[0]
	r.app.dnsProbes.start(slot, r.clock)
	slot.CreatedAt = slot.CreatedAt.Add(time.Second)
	r.app.dnsProbes.track([]SlotView{slot})
	if len(r.app.dnsProbes.issued) != 0 || !r.app.dnsProbes.live[probeKey{slot.ID, "br0"}].IPv6.At.IsZero() {
		t.Fatal("probe followed a recreated slot")
	}
}

func TestSmartDNSProbeAfterBridgeReassignment(t *testing.T) {
	var probes smartDNSProbes
	slot := SlotView{ID: "old", SmartDNS: &SmartDNSDTO{DNSEnabled: true, Bridges: []SmartDNSBridgeDTO{{Bridge: "br0"}}}}
	probes.track([]SlotView{slot})
	old := smartdns.ProbeHit{Slot: slot.ID, Bridge: "br0", Family: 4, At: time.Now()}
	probes.observe(old)
	slot.ID = "new"
	probes.track([]SlotView{slot})
	start := probes.start(slot, old.At)
	old.Nonce = start.Nonce
	probes.observe(old)
	if !probes.live[probeKey{slot.ID, "br0"}].IPv4.At.IsZero() || !probes.issued[start.Nonce].IPv4.At.IsZero() {
		t.Fatal("a delayed hit followed the bridge to its new slot")
	}
	old.Slot = slot.ID
	probes.observe(old)
	if probes.live[probeKey{slot.ID, "br0"}].IPv4 != old || probes.issued[start.Nonce].IPv4 != old {
		t.Fatal("the current binding lost its hit")
	}
}

func TestSharedSmartDNSReservationsAndProbes(t *testing.T) {
	r := newSmartRig(t)
	makeSlot := func(id, key, allow string) pageAnswer {
		body := smartBody(id, domain.RouteExit("policy"), strings.Replace(smartIngress, "[]", `["`+allow+`"]`, 1))
		return r.putSlotBody(domain.SlotID(id), key, creates, body)
	}
	a := slotAnswered(t, makeSlot("east", "a", "192.168.1.0/25"))
	b := slotAnswered(t, makeSlot("west", "b", "192.168.1.128/25"))
	lans := r.c.lans
	r = r.reopened()
	r.c.lans = lans
	probes := &r.app.dnsProbes
	for _, slot := range []SlotView{a, b} {
		start := probes.start(slot, r.clock)
		probes.observe(smartdns.ProbeHit{Slot: slot.ID, Bridge: "br0", Nonce: start.Nonce, At: r.clock, Family: 4})
	}
	r.c.publish(r.clock)
	if len(probes.issued) != 2 || len(probes.live) != 2 {
		t.Fatal("lost sibling probes")
	}
	for _, slot := range r.app.Snapshot().Slots {
		hit := slot.SmartDNS.Bridges[0].IPv4Probe
		if hit == nil || probes.issued[hit.Nonce].slot != slot.ID {
			t.Fatal("mixed sibling probes", slot.ID)
		}
	}
	if _, err := r.take(DeleteSlot{ID: a.ID, Expected: 1}); err != nil {
		t.Fatal(err)
	}
	wantAnswer(t, "pending", makeSlot("new", "c", "192.168.1.3"), 409, RefusedAllowOverlap)
	if err := r.c.applyReport(t.Context(), gateway.Report{Deleted: []domain.SlotID{a.ID}}); err != nil {
		t.Fatal(err)
	}
	slotAnswered(t, makeSlot("new", "d", "192.168.1.3"))
}
