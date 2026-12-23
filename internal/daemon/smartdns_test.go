package daemon

import (
	"cmp"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"sidegate/internal/domain"
	"sidegate/internal/fetch"
	gateway "sidegate/internal/runtime"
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
	if domains, networks, servers := dnsmasqMeta(filepath.Join(dir, "absent")); len(domains)+len(networks)+len(servers) != 0 {
		t.Fatal("found metadata without a configuration")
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
	suffix, networks, _ := dnsmasqMeta(dir)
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

func TestDHCPDNSDiscovery(t *testing.T) {
	const tag = "net_Default_br10_10-0-10-0-24"
	const unifi = "no-dhcp-interface=lo\ninterface=br10\ndhcp-range=set:" + tag + ",10.0.10.10,10.0.10.254,255.255.255.0,86400\n" +
		"dhcp-option=tag:" + tag + ",option:router,10.0.10.1\n"
	const option = "dhcp-option=tag:" + tag + ","
	for _, c := range []struct{ name, file, body, want string }{
		{"the gateway", "", unifi + option + "option:dns-server,10.0.10.1\n", ""},
		{"another server", "", unifi + option + "option:dns-server,1.1.1.1\n", "1.1.1.1"},
		{"the option's number", "", unifi + option + "6,1.1.1.1,8.8.8.8\n", "1.1.1.1,8.8.8.8"},
		{"a second server past the gateway", "", unifi + option + "option:dns-server,10.0.10.1,9.9.9.9\n", "9.9.9.9"},
		{"the bridge's second address", "", unifi + option + "option:dns-server,10.0.11.1\n", ""},
		{"another network's gateway", "", unifi + option + "option:dns-server,10.0.20.1\n", "10.0.20.1"},
		{"repeats", "", unifi + option + "option:dns-server,8.8.8.8,1.1.1.1,8.8.8.8\n" + option + "6,1.1.1.1\n", "8.8.8.8,1.1.1.1"},
		{"this interface", "", unifi + option + "option:dns-server,0.0.0.0\n", ""},
		{"no IPv4", "", unifi + option + "option:dns-server,fd00::1,resolver,\n", ""},
		{"no DNS option", "", unifi, ""},
		{"no value", "", unifi + option + "option:dns-server\ndhcp-option=tag:" + tag + "\ndhcp-option=\n", ""},
		{"other options", "", unifi + option + "option:ntp-server,1.1.1.1\n" + option + "66,1.1.1.1\n" + option + "encap:6,6,1.1.1.1\n" + option + "vi-encap:6,6,1.1.1.1\n", ""},
		{"no tag", "", unifi + "dhcp-option=option:dns-server,1.1.1.1\n", "1.1.1.1"},
		{"a host's tag", "", unifi + "dhcp-option=tag:printer,option:dns-server,1.1.1.1\n" + option + "tag:printer,6,8.8.8.8\n", ""},
		{"a comment and spaces", "", unifi + " " + option + " option:dns-server , 1.1.1.1 # 8.8.8.8\r\n#" + option + "6,9.9.9.9\n", "1.1.1.1"},
		{"options ahead of the range", "", option + "6,1.1.1.1\n" + unifi, "1.1.1.1"},
		{"the bridge from the file's name", "", strings.Replace(unifi, "interface=br10\n", "", 1) + option + "6,1.1.1.1\n", "1.1.1.1"},
		{"the bridge from the file", "custom.conf", unifi + option + "6,1.1.1.1\n", "1.1.1.1"},
		{"no bridge", "shared.conf", "dhcp-option=6,1.1.1.1\n", ""},
	} {
		dir := t.TempDir()
		if err := os.WriteFile(filepath.Join(dir, cmp.Or(c.file, "dhcp.dhcpServers-"+tag+".conf")), []byte(c.body), 0600); err != nil {
			t.Fatal(err)
		}
		_, _, servers := dnsmasqMeta(dir)
		lans := []LANView{{Name: "br10", Address: "10.0.10.1"}, {Name: "br10", Address: "10.0.11.1"}}
		if got := externalDNS(servers["br10"], lans); got != c.want || len(servers) > 1 {
			t.Errorf("%s: %q, want %q, of %v", c.name, got, c.want, servers)
		}
	}
	dir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, "dhcp.dhcpServers-"+tag+".conf"), 0700); err != nil {
		t.Fatal(err)
	}
	if _, networks, servers := dnsmasqMeta(dir); networks["br10"] != "Default" || len(servers) != 0 {
		t.Errorf("an unreadable file gave %v and %v", networks, servers)
	}
}

func TestExternalDNSFollowsDHCP(t *testing.T) {
	r := newMultiSmartRig(t)
	rows := func() [][]string {
		var out [][]string
		for _, b := range r.app.Snapshot().Slots[0].SmartDNS.Bridges {
			out = append(out, b.ExternalDNS)
		}
		return out
	}
	set := func(servers string) {
		lans := slices.Clone(r.c.lans)
		lans[1].ExternalDNS = servers
		r.c.updateLAN(lans)
	}
	want := func(when string, br20 ...string) {
		t.Helper()
		if got := rows(); len(got) != 2 || got[0] != nil || !slices.Equal(got[1], br20) {
			t.Fatalf("%s: %v, want %v", when, got, br20)
		}
	}
	want("at first")
	set("1.1.1.1,8.8.8.8")
	want("before readback", "1.1.1.1", "8.8.8.8")
	target := r.targetOf("dns")
	report := appliedReport(target)
	report.SmartDNS = &gateway.SmartDNSStatus{DNSEnabled: true, DNSReady: true, ProxyReady: true,
		Bridges: []gateway.SmartDNSBridgeStatus{{Bridge: "br0", DNSReady: true}, {Bridge: "br20", DNSReady: true}}}
	if err := r.c.applyReport(t.Context(), gateway.Report{Slots: []gateway.SlotReport{report}}); err != nil {
		t.Fatal(err)
	}
	want("once ready", "1.1.1.1", "8.8.8.8")
	set("")
	want("back on Auto")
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
	report := appliedReport(r.targetOf("dns"))
	report.SmartDNS = &gateway.SmartDNSStatus{DNSEnabled: true, IPEnabled: true, DNSReady: true, ProxyReady: true, IPv6NAT: true,
		Bridges: []gateway.SmartDNSBridgeStatus{{Bridge: "br0", IPv6Bridge: true, IPv6NAT: true, IPv6Redirect: true,
			ContentFiltering: true}}}
	if err := r.c.applyReport(t.Context(), gateway.Report{Slots: []gateway.SlotReport{report}}); err != nil {
		t.Fatal(err)
	}
	if v := r.app.Snapshot().Slots[0].SmartDNS; !v.IPv6Redirect || !v.ContentFiltering {
		t.Fatalf("DNS status before refresh %+v", v)
	}
	ipOnly := r.singleRead("203.0.113.0/24")
	r.applyRead("feed", ipOnly)
	target := r.targetOf("dns").Rules[0]
	if f := r.c.state.lists["feed"].Fetch; f.Failure != "" || f.ETag != ipOnly.Next.ETag || len(target.Domains) != 0 || !slices.Equal(target.IPs, ipOnly.Single.IPs) {
		t.Fatalf("IP-only refresh %+v, rule %+v", f, target)
	}
	if v := r.app.Snapshot().Slots[0].SmartDNS; v.DNSEnabled || !v.IPEnabled || !v.DNSReady || !v.ProxyReady ||
		!v.IPv6NAT || v.IPv6Redirect || v.ContentFiltering {
		t.Fatalf("IP-only status %+v", v)
	}
	before, _ := r.slice("feed", "")
	r.applyRead("feed", r.failedRead("feed", fetch.FailNoUsableEntries))
	after, _ := r.slice("feed", "")
	if f := r.c.state.lists["feed"].Fetch; f.Failure != string(fetch.FailNoUsableEntries) || before.Entries.Digest != after.Entries.Digest {
		t.Fatalf("failed refresh %+v %+v", f, after)
	}
	r.applyRead("feed", r.singleRead("cdn.example"))
	if v := r.app.Snapshot().Slots[0].SmartDNS; !v.DNSEnabled || v.IPEnabled {
		t.Fatalf("domain-only refresh %+v", v)
	}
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
		{Bridge: "br0", DNSReady: true, IPv6Bridge: true, IPv6NAT: true, IPv6Redirect: true, ContentFiltering: true}}}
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
	status.Bridges[0].IPv6Blocked = true
	if v := apply(status); v.Runtime.Applied.Kind != "down" || !v.SmartDNS.DNSReady || !v.SmartDNS.IPv6Blocked {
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
		IPv6Bridge: true, IPv6NAT: true, IPv6Redirect: true}
	b := gateway.SmartDNSBridgeStatus{Bridge: "br20", IPv6NAT: true, IPv6Blocked: true, ContentFiltering: true,
		ErrorCode: gateway.ErrorCodeInterfaceDown}
	for _, stale := range [][]gateway.SmartDNSBridgeStatus{{a}, {a, a}, {a, {Bridge: "br2"}}} {
		if v := apply(stale...); !v.Pending || v.SmartDNS.DNSReady {
			t.Fatalf("stale selection landed %+v", v)
		}
	}
	v := apply(a, b)
	dns := v.SmartDNS
	if v.Pending || v.Runtime.ErrorCode != nil || !dns.DNSReady || !dns.ProxyReady || !dns.IPv6Bridge || !dns.IPv6NAT ||
		!dns.IPv6Redirect || !dns.IPv6Blocked || !dns.ContentFiltering ||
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
	r.setExit("dns", domain.DirectExit())
	r.settle()
	if v := r.app.Snapshot().Slots[0].SmartDNS; v.DNSEnabled || v.ContentFiltering || v.Bridges[1].ContentFiltering || v.Bridges[1].IPv6Redirect {
		t.Fatal("DNS-only flags survived a switch to Direct", v)
	}
}

func TestSharedSmartDNSReservations(t *testing.T) {
	r := newSmartRig(t)
	makeSlot := func(id, key, allow string) pageAnswer {
		body := smartBody(id, domain.RouteExit("policy"), strings.Replace(smartIngress, "[]", `["`+allow+`"]`, 1))
		return r.putSlotBody(domain.SlotID(id), key, creates, body)
	}
	a := slotAnswered(t, makeSlot("east", "a", "192.168.1.0/25"))
	slotAnswered(t, makeSlot("west", "b", "192.168.1.128/25"))
	lans := r.c.lans
	r = r.reopened()
	r.c.lans = lans
	if _, err := r.take(DeleteSlot{ID: a.ID, Expected: 1}); err != nil {
		t.Fatal(err)
	}
	wantAnswer(t, "pending", makeSlot("new", "c", "192.168.1.3"), 409, RefusedAllowOverlap)
	if err := r.c.applyReport(t.Context(), gateway.Report{Deleted: []domain.SlotID{a.ID}}); err != nil {
		t.Fatal(err)
	}
	slotAnswered(t, makeSlot("new", "d", "192.168.1.3"))
}

func TestSmartDNSWholeNetworks(t *testing.T) {
	r := newSmartRig(t)
	r.c.lans = []LANView{{Name: "br0", Address: "192.168.1.1", Prefix: "192.168.1.0/24"}, {Name: "br20", Address: "192.168.20.1", Prefix: "192.168.20.0/24"}}
	put := func(id domain.SlotID, key string, version map[string]string, ingress string) pageAnswer {
		if version["If-None-Match"] != "" {
			ingress = smartBody(string(id), domain.BlockExit(), ingress)
		} else {
			ingress = changeListener(ingress)
		}
		return r.putSlotBody(id, key, version, ingress)
	}
	const family = `{"kind":"smartDns","interfaces":["br20","br0"],"allow":["192.168.20.9"],"whole":["br0"]}`
	for name, bad := range map[string]string{
		"off the connection": strings.Replace(family, `"whole":["br0"]`, `"whole":["br30"]`, 1),
		"twice":              strings.Replace(family, `"whole":["br0"]`, `"whole":["br0","br0"]`, 1),
	} {
		wantAnswer(t, name, put("family", "bad-"+strings.Fields(name)[0], creates, bad), 422, RefusedMalformed)
	}
	wantAnswer(t, "a proxy's", r.putSlotBody("desk", "desk", creates, listenerBody("Desk", strings.Replace(deskProxy, `"port"`, `"whole":["br0"],"port"`, 1))), 400, RefusedMalformed)
	v := slotAnswered(t, put("family", "family", creates, family))
	if body, _ := json.Marshal(v.Ingress); string(body) != `{"kind":"smartDns","interfaces":["br0","br20"],"allow":["192.168.20.9/32"],"whole":["br0"]}` {
		t.Fatalf("stored as %s", body)
	}
	list := func(allow string) string { return `{"kind":"smartDns","interfaces":["br0"],"allow":["` + allow + `"]}` }
	wantAnswer(t, "a client of the whole network", put("late", "inside", creates, list("192.168.1.7")), 409, RefusedAllowOverlap)
	wantAnswer(t, "the whole of it", put("late", "whole", creates, smartIngress), 409, RefusedBridgeBusy)
	slotAnswered(t, put("late", "behind", creates, list("10.9.0.0/24")))
	slotAnswered(t, put("family", "narrow", at(1), strings.Replace(family, `,"whole":["br0"]`, "", 1)))
	slotAnswered(t, put("late", "claim", at(1), list("192.168.1.7")))
	wantAnswer(t, "whole over a client taken", put("family", "again", at(2), family), 409, RefusedAllowOverlap)
	slotAnswered(t, put("late", "release", at(2), list("10.9.0.0/24")))
	slotAnswered(t, put("family", "whole-again", at(2), family))

	// UniFi can renumber the network onto a list already stored. The plan still stands, each write is held to it.
	r.c.lans[0].Prefix = "10.9.0.0/24"
	r = r.reopened()
	if in := r.targetOf("family").Slot.Allocation.Ingress; in.Whole != "br0" || in.Allow != "192.168.20.9/32" || len(r.desired().Slots()) != 2 {
		t.Fatalf("reopened as %+v", in)
	}
	// Without a list every network is whole and none is named.
	if _, err := r.take(DeleteSlot{ID: "late", Expected: 3}); err != nil {
		t.Fatal(err)
	}
	if err := r.c.applyReport(t.Context(), gateway.Report{Deleted: []domain.SlotID{"late"}}); err != nil {
		t.Fatal(err)
	}
	v = slotAnswered(t, put("family", "everyone", at(3), strings.Replace(family, `["192.168.20.9"]`, "[]", 1)))
	if v.Ingress.Whole != nil || r.c.state.slots["family"].Slot.Allocation.Ingress.Whole != "" {
		t.Fatalf("whole beside no list: %+v", v.Ingress)
	}
}
