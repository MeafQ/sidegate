package daemon

import (
	"encoding/json"
	"net/http"
	"slices"
	"testing"

	"sidegate/internal/domain"
	"sidegate/internal/hostcap"
)

func TestHostCapabilitiesExposeAndGateCreates(t *testing.T) {
	r := newSmartRig(t)

	// Default test rig exposes all features supported.
	def := r.app.Snapshot().Host.Capabilities
	if !def.Network.Supported || !def.VPNClient.Supported || !def.Gateway.Supported || !def.IPv6NAT {
		t.Fatalf("default capabilities = %+v", def)
	}

	// Simulate an older UDM Pro 4.19 console lacking xt_TPROXY, xt_owner, wireguard, and ip6table_nat.
	restricted := hostcap.Report{
		Kernel:          "4.19.152",
		IPTablesBackend: "legacy",
		Base:            hostcap.Feature{Supported: true},
		PolicyRouting:   hostcap.Feature{Supported: true},
		Network:         hostcap.Feature{Supported: false, Missing: []string{"xt_TPROXY"}},
		VPNClient:       hostcap.Feature{Supported: false, Missing: []string{"wireguard", "xt_TPROXY", "xt_owner"}},
		Gateway:         hostcap.Feature{Supported: false, Missing: []string{"xt_TPROXY", "xt_owner"}},
		IPv6NAT:         false,
	}
	r.app.SetCapabilities(restricted)

	got := r.app.Snapshot().Host.Capabilities
	if got.Kernel != "4.19.152" || got.IPTablesBackend != "legacy" || got.IPv6NAT ||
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

func TestExistingSlotsRemainEditableAndDeletableWhenCapabilityDrops(t *testing.T) {
	r := newSmartRig(t)

	// Create one Network slot, one VPN Client slot, and enable UniFi OS while supported.
	netSlot := r.addSmartDNS()
	vpnSlot := slotAnswered(t, r.putSlotBody("vpn1", "k-vpn", creates, `{"name":"VPN","exit":{"kind":"direct"},"ingress":{"kind":"vpnClient"}}`))
	if err := r.putGateway(domain.DirectExit(), domain.HostScope{}); err != nil {
		t.Fatalf("enable gateway: %v", err)
	}
	var gwVer domain.IntentRevision
	for _, s := range r.app.Snapshot().Slots {
		if s.ID == hostSlotID {
			gwVer = domain.IntentRevision(s.Version)
		}
	}

	// Drop capabilities afterwards.
	r.app.SetCapabilities(hostcap.Report{
		Base:          hostcap.Feature{Supported: true},
		PolicyRouting: hostcap.Feature{Supported: true},
		Network:       hostcap.Feature{Supported: false, Missing: []string{"ipset"}},
		VPNClient:     hostcap.Feature{Supported: false, Missing: []string{"wireguard"}},
		Gateway:       hostcap.Feature{Supported: false, Missing: []string{"xt_connmark"}},
	})

	// Existing slots remain editable and deletable.
	if _, err := r.take(EditSlot{ID: netSlot.ID, Request: "k-net-edit", Expected: domain.IntentRevision(netSlot.Version), Edit: RenameSlot("Home 2")}); err != nil {
		t.Fatalf("edit existing smartDns: %v", err)
	}
	if _, err := r.take(DeleteSlot{ID: netSlot.ID, Request: "k-net-del"}); err != nil {
		t.Fatalf("delete existing smartDns: %v", err)
	}
	if _, err := r.take(EditSlot{ID: vpnSlot.ID, Request: "k-vpn-edit", Expected: domain.IntentRevision(vpnSlot.Version), Edit: RenameSlot("VPN 2")}); err != nil {
		t.Fatalf("edit existing vpnClient: %v", err)
	}
	if _, err := r.take(DeleteSlot{ID: vpnSlot.ID, Request: "k-vpn-del"}); err != nil {
		t.Fatalf("delete existing vpnClient: %v", err)
	}
	if _, err := r.take(PutGateway{Request: "k-gw-off", Expected: gwVer, Enabled: false}); err != nil {
		t.Fatalf("disable existing gateway: %v", err)
	}
}
