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

const smartIngress = `{"kind":"smartDns","interface":"br0","address":"192.168.1.1","allow":[]}`

func smartBody(name, route, ingress string) string {
	return fmt.Sprintf(`{"name":%q,"exit":{"kind":"route","route":%q},"ingress":%s}`, name, route, ingress)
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
	return slotAnswered(r.t, r.putSlotBody("dns", "new-dns", creates, smartBody("Home", "policy", smartIngress)))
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
		"c.bak":                                                "domain=bad,br0",
	} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
	}
	suffix, networks := dnsmasqMeta(dir)
	if len(suffix) != 2 || suffix["br10"] != "home.test" || suffix["br0"] != "localdomain" {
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
		body := smartBody("Home", "policy", strings.TrimSuffix(smartIngress, "}")+","+field+"}")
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
		body := smartBody("Home", "policy", strings.Replace(smartIngress, tc.old, tc.replacement, 1))
		wantAnswer(t, tc.name, r.putSlotBody("dns", tc.name, creates, body), tc.status, tc.reason)
	}
	v := r.addSmartDNS()
	body, _ := json.Marshal(v.Ingress)
	if string(body) != smartIngress || v.SmartDNS == nil || v.SmartDNS.Bridge != "br0" || !v.SmartDNS.HasIPRules ||
		!v.SmartDNS.IPv6Bridge || v.SmartDNS.DNSReady || v.Unifi != nil || len(*r.c.clients.Load()) != 0 {
		t.Fatalf("ingress %s, status %+v", body, v.SmartDNS)
	}
	old := r.c.state.slots["dns"].Slot.Allocation
	other := smartBody("Other", "policy", smartIngress)
	wantAnswer(t, "shared bridge", r.putSlotBody("other", "other", creates, other), 409, RefusedBridgeBusy)
	wantAnswer(t, "port", r.putSlotBody("other", "port", creates, listenerBody("Other", strings.Replace(deskProxy, "1080", fmt.Sprint(old.DNSPort), 1))), 409, RefusedPortBusy)
	wantAnswer(t, "change kind", r.putSlotBody("dns", "kind", at(1), changeListener(gameForward)), 422, RefusedMalformed)
	r.c.lans = nil
	allowed := strings.Replace(smartIngress, "[]", `["192.168.1.3/32","192.168.1.2/32","192.168.1.3/32"]`, 1)
	v = slotAnswered(t, r.putSlotBody("dns", "allow", at(1), changeListener(allowed)))
	if v.Version != 2 || !slices.Equal(*v.Ingress.Allow, []string{"192.168.1.2/32", "192.168.1.3/32"}) {
		t.Fatal(v)
	}
	move := changeListener(strings.Replace(allowed, "br0", "br1", 1))
	wantAnswer(t, "move", r.putSlotBody("dns", "move", at(2), move), 409, RefusedInterfaceDown)
	r.c.lans = []LANView{{Name: "br1", Address: "192.168.1.1"}}
	slotAnswered(t, r.putSlotBody("dns", "move-again", at(2), move))
	r = r.reopened()
	a := r.c.state.slots["dns"].Slot.Allocation
	if !a.IsSmartDNS() || a.Ingress.Interface != "br1" || a.Ordinal != old.Ordinal || a.DNSPort != old.DNSPort || a.TPROXYPort != old.TPROXYPort {
		t.Fatal(a)
	}
	if _, err := r.take(DeleteSlot{ID: "dns", Expected: 3}); err != nil {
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

func TestSmartDNSRouteAdmissionAndRefresh(t *testing.T) {
	r := newSmartRig(t)
	r.paste("manual", "example.org")
	r.paste("ip", "203.0.113.10/32")
	for _, tc := range []struct {
		id   domain.RouteID
		def  domain.Exit
		list domain.MatchSourceID
	}{{"wrong", domain.BlockExit(), "manual"}, {"addresses", domain.DirectExit(), "ip"}, {"second", domain.DirectExit(), "manual"}} {
		if err := r.saveRoute(tc.id, string(tc.id), tc.def, nil, on(tc.list, domain.BlockExit())); err != nil {
			t.Fatal(err)
		}
	}
	for i, body := range []string{listenerBody("Home", smartIngress), smartBody("Home", "wrong", smartIngress), smartBody("Home", "addresses", smartIngress)} {
		wantAnswer(t, body, r.putSlotBody("dns", fmt.Sprint("bad", i), creates, body), 422, RefusedSmartDNSRoute)
	}
	r.addSmartDNS()
	for _, exit := range []domain.Exit{domain.BlockExit(), domain.DirectExit(), domain.RouteExit("addresses"), domain.RouteExit("wrong")} {
		wantRefusal(t, "exit", r.edit("dns", SetSlotExit(exit, 0)), KindValidation, RefusedSmartDNSRoute)
	}
	change := func() error {
		return r.saveRoute("policy", "Policy", domain.BlockExit(), nil, on("feed", domain.BlockExit()))
	}
	wantRefusal(t, "current", change(), KindValidation, RefusedSmartDNSRoute)
	r.mustEdit("dns", SetSlotExit(domain.RouteExit("second"), time.Hour))
	wantRefusal(t, "return", change(), KindValidation, RefusedSmartDNSRoute)
	wantRefusal(t, "last domain", r.saveRoute("second", "second", domain.DirectExit(), nil, on("ip", domain.BlockExit())), KindValidation, RefusedSmartDNSRoute)
	wantRefusal(t, "paste", r.tryList("manual", pastedList(t, "manual", "203.0.113.2/32")), KindValidation, RefusedSmartDNSRoute)
	ipOnly := r.singleRead("203.0.113.0/24")
	before, _ := r.slice("feed", "")
	r.applyRead("feed", ipOnly)
	after, _ := r.slice("feed", "")
	if f := r.c.state.lists["feed"].Fetch; f.Failure != string(fetch.FailNoUsableEntries) || f.ETag != "" || before.Entries.Digest != after.Entries.Digest {
		t.Fatalf("incompatible refresh %+v %+v", f, after)
	}
	r.mustEdit("dns", RevertSlotNow())
	r.applyRead("feed", ipOnly)
	if got := r.targetOf("dns").Rules[0].Domains; !slices.Equal(got, []string{"domain:ads.example"}) {
		t.Fatalf("lost domains %v", got)
	}
	if err := r.saveRoute("policy", "Policy", domain.DirectExit(), nil, on("feed", domain.BlockExit()), on("manual", domain.DirectExit())); err != nil {
		t.Fatal(err)
	}
	r.applyRead("feed", ipOnly)
	if f := r.c.state.lists["feed"].Fetch; f.Failure != "" || len(r.targetOf("dns").Rules[0].Domains) != 0 {
		t.Fatalf("compatible refresh refused %+v", f)
	}
	r.putSlot("other", exitIntent(t, "Other", domain.DirectExit()))
	delete(r.c.state.slices, domain.SliceRef{Source: "manual"})
	if slots := r.desired().Slots(); len(slots) != 1 || slots[0].Slot.ID != "other" {
		t.Fatalf("broken DNS policy affected sibling %+v", slots)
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
	if target.LocalDomain != "house.test" || !target.Selection.IsBlocked() || target.Passage != (gateway.Passage{}) ||
		len(target.Rules) != 2 || target.Rules[1].Selection != domain.Serving(r.ref("de")) || !target.Rules[0].Selection.IsBlocked() || len(target.Rules[0].IPs) != 1 || len(target.Rules[0].Domains) != 1 {
		t.Fatalf("target %+v", target)
	}
	changed := slices.Clone(r.c.lans)
	changed[0].LocalDomain = "changed.lan"
	r.c.updateLAN(changed)
	r.settle()
	select {
	case p := <-r.c.goals:
		if p.Slots()[0].LocalDomain != "changed.lan" {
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
	status := gateway.SmartDNSStatus{Bridge: "br0", DNSReady: true, IPv6NAT: true, IPv6Redirect: true, ContentFiltering: true, IPv4Packets: 2}
	if v := apply(status); !v.Pending || v.Runtime.Applied.Kind != "down" || !v.SmartDNS.DNSReady || v.SmartDNS.ProxyReady {
		t.Fatalf("premature landing %+v", v)
	}
	status.ProxyReady = true
	v := apply(status)
	if v.Pending || v.Runtime.Applied.Kind != "direct" || v.Rules[0].Applied.Kind != "block" || v.Rules[1].Applied.Kind != "up" || v.Rules[1].Pending || !v.SmartDNS.ProxyReady || !v.SmartDNS.IPv6Redirect || !v.SmartDNS.IPv6NAT || !v.SmartDNS.ContentFiltering {
		t.Fatalf("landing %+v %+v", v, v.SmartDNS)
	}
	status.ProxyReady = false
	status.IPv6Packets = 25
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
	r.c.lans = append(r.c.lans, LANView{Name: "br10", Address: "192.168.1.1"})
	slotAnswered(t, r.putSlotBody("other", "other", creates, smartBody("Other", "policy", strings.Replace(smartIngress, "br0", "br10", 1))))
	report := appliedReport(r.targetOf("dns"))
	status := gateway.SmartDNSStatus{Bridge: "br0", DNSReady: true, ContentFiltering: true, IPv4Packets: 42}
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
	}{{"gone", 404, RefusedSlotGone}, {"vpn", 400, RefusedBadQuery}} {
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
		if err != nil || len(b) != 8 || s.Nonce != strings.ToLower(s.Nonce) || s.Hostname != s.Nonce+".check.sidegate.internal" || s.Bridge != "br0" || !s.ExpiresAt.After(time.Now()) {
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
	hit := smartdns.ProbeHit{Bridge: "br10", Nonce: one.Nonce, Family: 4, ClientIP: netip.MustParseAddr("192.168.1.23"), At: time.Now()}
	r.app.dnsProbes.observe(hit)
	if v := result(one.Nonce); v.IPv4.Observed || v.IPv4.ClientIP != "" || v.IPv4.At != nil {
		t.Fatal(v)
	}
	hit.Bridge = "br0"
	before := r.app.Snapshot()
	r.app.dnsProbes.observe(hit)
	if v := result(one.Nonce); !v.IPv4.Observed || v.IPv4.ClientIP != "192.168.1.23" || !v.IPv4.At.Equal(hit.At) || v.IPv6.Observed || result(two.Nonce).IPv4.Observed {
		t.Fatal(v)
	}
	hit.Family, hit.ClientIP = 6, netip.MustParseAddr("fd10::23")
	r.app.dnsProbes.observe(hit)
	if v := result(one.Nonce); !v.IPv6.Observed || v.IPv6.ClientIP != "fd10::23" || !v.IPv4.Observed {
		t.Fatal(v)
	}
	if v := r.app.Snapshot().Slots[0].SmartDNS; v.IPv4Probe == nil || v.IPv6Probe == nil || v.IPv6Probe.Nonce != one.Nonce || before.Slots[0].SmartDNS.IPv4Probe != nil {
		t.Fatalf("live state %+v", v)
	}
	next := status
	hit.At = hit.At.Add(time.Second)
	hit.ClientIP = netip.MustParseAddr("fd10::33")
	next.IPv6Probe = hit
	report.SmartDNS = &next
	if err := r.c.applyReport(t.Context(), gateway.Report{Slots: []gateway.SlotReport{report}}); err != nil {
		t.Fatal(err)
	}
	if got := r.app.Snapshot().Slots[0].SmartDNS.IPv6Probe.ClientIP; got != "fd10::33" || result(one.Nonce).IPv6.ClientIP != got {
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
	slot := SlotView{ID: "dns", SmartDNS: &SmartDNSDTO{Bridge: "br0"}}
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
	slot.SmartDNS.Bridge = "br10"
	if _, ok := d.lookup(slot, second.Nonce, t0.Add(time.Minute)); ok {
		t.Fatal("probe followed a bridge move")
	}
}
