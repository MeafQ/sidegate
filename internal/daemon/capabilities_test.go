package daemon

import (
	"context"
	"encoding/json"
	"net/http"
	"slices"
	"testing"
	"time"

	"sidegate/internal/domain"
	"sidegate/internal/hostcap"
	gateway "sidegate/internal/runtime"
)

func TestHostCapabilitiesExposeAndGateCreates(t *testing.T) {
	r := newSmartRig(t)

	// Default test rig exposes all features supported.
	def := r.app.Snapshot().Host.Capabilities
	if !def.Network.Supported || !def.VPNClient.Supported || !def.Gateway.Supported || !def.Base.Supported || !def.PolicyRouting.Supported {
		t.Fatalf("default capabilities = %+v", def)
	}

	// Simulate an older UDM Pro 4.19 console lacking xt_TPROXY, xt_owner, wireguard.
	restricted := hostcap.Report{
		Kernel:          "4.19.152",
		IPTablesBackend: "legacy",
		Base:            hostcap.Feature{Supported: true},
		PolicyRouting:   hostcap.Feature{Supported: true},
		Network:         hostcap.Feature{Supported: false, Missing: []string{"xt_TPROXY"}},
		VPNClient:       hostcap.Feature{Supported: false, Missing: []string{"wireguard", "xt_TPROXY", "xt_owner"}},
		Gateway:         hostcap.Feature{Supported: false, Missing: []string{"xt_TPROXY", "xt_owner"}},
	}
	r.app.SetCapabilities(restricted)

	got := r.app.Snapshot().Host.Capabilities
	if got.Kernel != "4.19.152" || got.IPTablesBackend != "legacy" || !got.Base.Supported || !got.PolicyRouting.Supported ||
		got.Network.Supported || !slices.Equal(got.Network.Missing, []string{"xt_TPROXY"}) ||
		got.VPNClient.Supported || got.Gateway.Supported {
		t.Fatalf("restricted capabilities = %+v", got)
	}

	assertUnsupported := func(name string, ans pageAnswer, wantDetail string) {
		t.Helper()
		var errBody errorBody
		if err := json.Unmarshal([]byte(ans.body), &errBody); err != nil {
			t.Fatalf("%s: decode %s: %v", name, ans.body, err)
		}
		if ans.status != http.StatusUnprocessableEntity || errBody.Kind != string(KindUnsupported) ||
			errBody.Reason != RefusedUnsupported || errBody.Detail != wantDetail {
			t.Fatalf("%s: HTTP %d %+v, want 422 unsupported (%q)", name, ans.status, errBody, wantDetail)
		}
	}

	// Network, VPN Client, and UniFi OS creation are refused with 422 unsupported.
	assertUnsupported("smartDns", r.putSlotBody("net1", "k-net", creates, smartBody("Home", domain.DirectExit(), smartIngress)), "xt_TPROXY")
	assertUnsupported("vpnClient", r.putSlotBody("vpn1", "k-vpn", creates, `{"name":"VPN","exit":{"kind":"direct"},"ingress":{"kind":"vpnClient"}}`), "wireguard, xt_TPROXY, xt_owner")
	assertUnsupported("gateway", r.write(http.MethodPut, "api/slots/gateway", "k-gw", creates, `{"enabled":true,"exit":{"kind":"direct"}}`), "xt_TPROXY, xt_owner")

	// Proxy and Port forward remain allowed on the same restricted console.
	if proxyAns := r.putSlotBody("p1", "k-proxy", creates, smartBody("Desk proxy", domain.DirectExit(), deskProxy)); proxyAns.status != http.StatusOK {
		t.Fatalf("proxy refused on restricted console: HTTP %d %s", proxyAns.status, proxyAns.body)
	}
	if fwdAns := r.putSlotBody("f1", "k-fwd", creates, smartBody("Forward", domain.DirectExit(),
		`{"kind":"forward","interfaces":["br0"],"port":8443,"allow":[],"network":"tcp","target":"example.com","targetPort":443}`)); fwdAns.status != http.StatusOK {
		t.Fatalf("forward refused on restricted console: HTTP %d %s", fwdAns.status, fwdAns.body)
	}
}

func restrictedCapabilities() hostcap.Report {
	caps := hostcap.AllSupported()
	caps.Network = hostcap.Feature{Missing: []string{"ipset"}}
	caps.VPNClient = hostcap.Feature{Missing: []string{"wireguard", "xt_owner"}}
	caps.Gateway = hostcap.Feature{Missing: []string{"xt_owner"}}
	return caps
}

func TestSavedSlotCapabilityIsolation(t *testing.T) {
	r := newSmartRig(t)
	r.addSmartDNS()
	r.putSlot("vpn", exitIntent(t, "Office", domain.DirectExit()))
	if err := r.putGateway(domain.DirectExit(), domain.HostScope{Protect: true}); err != nil {
		t.Fatal(err)
	}
	for id, config := range map[domain.SlotID]string{"proxy": deskProxy, "forward": gameForward} {
		slotAnswered(t, r.putSlotBody(id, "add-"+string(id), creates, listenerBody(string(id), config)))
	}
	r.reportApplied("vpn", hostSlotID, "proxy", "forward")
	before := r.desired()
	if len(before.Slots()) != 5 || !before.HostScope().Protect {
		t.Fatalf("incomplete initial plan: %v", before.Slots())
	}
	r.app.SetCapabilities(restrictedCapabilities())
	plan := r.desired()
	if len(plan.Slots()) != 2 || !plan.NeedsCore(r.clock) || plan.HostScope() != (domain.HostScope{}) {
		t.Fatalf("remaining plan: slots=%v scope=%+v", plan.Slots(), plan.HostScope())
	}
	for _, target := range plan.Slots() {
		if !target.Slot.Allocation.IsListener() || !target.Selection.IsDirect() {
			t.Fatalf("unexpected target %+v", target)
		}
	}
	view := r.app.Snapshot()
	if len(view.Slots) != 5 {
		t.Fatalf("lost saved slots: %v", view.Slots)
	}
	for _, slot := range view.Slots {
		if slot.ID == "proxy" || slot.ID == "forward" {
			if slot.Runtime.ErrorCode != nil || slot.Runtime.Applied.Kind != "direct" {
				t.Errorf("listener lost service: %+v", slot)
			}
			continue
		}
		if slot.Runtime.ErrorCode == nil || *slot.Runtime.ErrorCode != gateway.ErrorCodeUnsupported || slot.Runtime.Applied.Kind == "direct" {
			t.Errorf("saved %s: %+v", slot.ID, slot.Runtime)
		}
	}
	r.c.goalKey = ""
	r.c.sendWants()
	select {
	case goal := <-r.c.clientGoals:
		if len(goal.wants) != 1 || goal.wants[0].Slot != "vpn" || goal.wants[0].Bound != "net-vpn" {
			t.Fatalf("lost client binding: %+v", goal.wants)
		}
	default:
		t.Fatal("no UniFi wants")
	}
	r.app.SetCapabilities(hostcap.AllSupported())
	if !samePlan(before, r.desired()) {
		t.Fatal("restoring support did not restore saved plan")
	}
}

func TestUnsupportedCapabilityAllowsOnlyRenameDeleteAndDisable(t *testing.T) {
	r := newSmartRig(t)
	r.addSmartDNS()
	r.putSlot("vpn", exitIntent(t, "Office", domain.DirectExit()))
	r.mustEdit("vpn", SetSlotExit(domain.BlockExit(), time.Hour))
	if err := r.putGateway(domain.DirectExit(), domain.HostScope{Protect: true}); err != nil {
		t.Fatal(err)
	}
	r.app.SetCapabilities(restrictedCapabilities())
	for _, id := range []domain.SlotID{"dns", "vpn"} {
		before := r.c.state.slots[id].Slot
		for _, edit := range []SlotEdit{SetSlotExit(domain.RouteExit("policy"), 0), SetSlotExit(domain.DirectExit(), time.Hour), KeepSlotExit(), RevertSlotNow()} {
			r.wantRefused(r.edit(id, edit), KindUnsupported, RefusedUnsupported)
		}
		if id == "dns" {
			change := changeListener(`{"kind":"smartDns","interfaces":["br0"],"allow":["192.168.1.2/32"]}`)
			wantAnswer(t, "ingress", r.putSlotBody(id, "change", at(before.Version), change), 422, RefusedUnsupported)
		}
		r.mustEdit(id, RenameSlot("New "+string(id)))
		after := r.c.state.slots[id].Slot
		want, err := RenameSlot("New "+string(id)).next(before.Intent, r.clock)
		if err != nil || after.Intent != want || before.Allocation != after.Allocation || after.Version != before.Version+1 {
			t.Fatalf("rename changed slot: %+v", after)
		}
		if _, err := r.take(DeleteSlot{ID: id, Expected: after.Version}); err != nil {
			t.Fatalf("delete %s: %v", id, err)
		}
	}
	row, _ := r.c.gateway()
	_, err := r.take(PutGateway{Enabled: true, Expected: row.Slot.Version})
	r.wantRefused(err, KindUnsupported, RefusedUnsupported)
	_, err = r.take(EditGateway{Expected: row.Slot.Version, Edit: SetSlotExit(domain.DirectExit(), 0)})
	r.wantRefused(err, KindUnsupported, RefusedUnsupported)
	r.gatewayOff()
	if len(r.app.Snapshot().Slots) != 0 {
		t.Fatal("slots remained after deletion")
	}
}

func TestGatewayCapabilityRefusesReapplyBeforeWritingDropIn(t *testing.T) {
	r, fake := gatewayRig(t)
	on := gatewayAnswered(t, "on", r.write(http.MethodPut, "api/slots/gateway", "on", creates, onBody))
	r.app.SetCapabilities(restrictedCapabilities())
	fake.calls = nil
	a := r.write(http.MethodPut, "api/slots/gateway", "reapply", at(on.Version), `{"enabled":true}`)
	wantAnswer(t, "reapply", a, 422, RefusedUnsupported)
	var body errorBody
	if err := json.Unmarshal([]byte(a.body), &body); err != nil || body.Message != "This console doesn't support the UniFi OS exit (missing xt_owner)." || len(fake.calls) != 0 || !onDisk(r.app.dropIn) {
		t.Fatalf("reapply: %s calls=%v", a.body, fake.calls)
	}
	off := gatewayAnswered(t, "off", r.write(http.MethodPut, "api/slots/gateway", "off", at(on.Version), `{"enabled":false}`))
	if off.Enabled || onDisk(r.app.dropIn) || !slices.Contains(fake.calls, reload) {
		t.Fatal("exit disabled without removing drop-in")
	}
}

const createVPN = `{"name":"Office","exit":{"kind":"direct"},"ingress":{"kind":"vpnClient"}}`

func TestIndeterminateCapabilitiesAllowCreatesAndPreservePlans(t *testing.T) {
	r := newSmartRig(t)
	r.app.SetCapabilities(hostcap.Pending())
	r.addSmartDNS()
	slotAnswered(t, r.putSlotBody("vpn", "vpn", creates, createVPN))
	if err := r.putGateway(domain.DirectExit(), domain.HostScope{Protect: true}); err != nil {
		t.Fatal(err)
	}
	before := r.desired()
	unknown := hostcap.Pending()
	unknown.Network.Missing = []string{"unshare -n: operation not permitted"}
	r.app.SetCapabilities(unknown)
	caps := r.app.Snapshot().Host.Capabilities
	if !caps.Network.Indeterminate || caps.Network.Supported || !caps.VPNClient.Indeterminate || !caps.Gateway.Indeterminate ||
		!caps.Base.Indeterminate || !caps.PolicyRouting.Indeterminate || !slices.Equal(caps.Network.Missing, unknown.Network.Missing) ||
		len(before.Slots()) != 3 || !samePlan(before, r.desired()) || !before.HostScope().Protect {
		t.Fatalf("indeterminate: %+v", caps)
	}
	if reason, down := r.targetOf("vpn").Selection.Down(); !down || reason != domain.PlumbingUnavailable {
		t.Fatal("VPN opened before a binding arrived")
	}
	r.mustEdit("dns", SetSlotExit(domain.DirectExit(), 0))
}

func TestVPNClientCreationRequiresAPIKey(t *testing.T) {
	r := newSmartRig(t)
	r.c.key.syncer = nil
	a := r.putSlotBody("vpn", "no-key", creates, createVPN)
	wantAnswer(t, "no key", a, 409, RefusedNoKey)
	var body errorBody
	if err := json.Unmarshal([]byte(a.body), &body); err != nil || body.Kind != string(KindConflict) ||
		body.Message != "Add a UniFi Network API key in Settings before creating a VPN Client." || len(r.c.state.slots) != 0 {
		t.Fatalf("no key: %s", a.body)
	}
	r.addSmartDNS()
	r.c.key.syncer = &recordingSyncer{}
	slotAnswered(t, r.putSlotBody("vpn", "key", creates, createVPN))
}

func TestCapabilityProbeReplansWithoutBlockingStartup(t *testing.T) {
	r := newRig(t, t.TempDir())
	r.putSlot("vpn", exitIntent(t, "Office", domain.DirectExit()))
	release := make(chan struct{})
	r.app.SetCapabilityProber(func(ctx context.Context) hostcap.Report {
		select {
		case <-ctx.Done():
			return hostcap.Pending()
		case <-release:
			return restrictedCapabilities()
		}
	})
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan error, 1)
	go func() { done <- r.c.run(ctx, nil, nil, nil, nil, nil) }()
	defer func() {
		cancel()
		if err := <-done; err != nil {
			t.Error(err)
		}
	}()
	next := func() gateway.Plan {
		t.Helper()
		select {
		case plan := <-r.c.goals:
			return plan
		case <-time.After(3 * time.Second):
			t.Fatal("no plan")
		}
		return gateway.Plan{}
	}
	first := next()
	if len(first.Slots()) != 1 || !r.app.Snapshot().Host.Capabilities.VPNClient.Indeterminate {
		t.Fatal("probe blocked startup plan")
	}
	close(release)
	after := next()
	view := r.app.Snapshot()
	if after.Generation() <= first.Generation() || len(after.Slots()) != 0 || view.Host.Capabilities.VPNClient.Indeterminate ||
		len(view.Slots) != 1 || view.Slots[0].Runtime.ErrorCode == nil || *view.Slots[0].Runtime.ErrorCode != "unsupported" {
		t.Fatalf("after probe: generation %d slots=%v view=%+v", after.Generation(), after.Slots(), view.Slots)
	}
}
