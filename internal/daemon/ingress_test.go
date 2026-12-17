package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/netip"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"sidegate/internal/domain"
	gateway "sidegate/internal/runtime"
	"sidegate/internal/unifi"
)

const deskProxy = `{"kind":"proxy","interfaces":["br0"],"port":1080,"allow":[],"username":"desk","udp":true,"password":"unique-desk-credential"}`
const gameForward = `{"kind":"forward","interfaces":["br0"],"port":3000,"allow":["192.168.1.0/24"],"target":"play.example","targetPort":4567,"network":"tcp,udp"}`

func newListenerRig(t *testing.T) *rig {
	r := newRig(t, t.TempDir())
	r.c.lans = []LANView{{Name: "br0", Address: "192.168.1.1", Prefix: "192.168.1.0/24"}}
	return r
}
func listenerBody(name, ingress string) string {
	return `{"name":"` + name + `","exit":{"kind":"direct"},"ingress":` + ingress + `}`
}
func changeListener(in string) string { return `{"kind":"setIngress","ingress":` + in + `}` }

func TestListenerSlotsNeedNoVPNClientAndKeepTheirRoute(t *testing.T) {
	r := newListenerRig(t)
	r.c.key.syncer = &recordingSyncer{routes: map[domain.SlotID][]unifi.Route{}}
	r.c.clientsKnown = true
	r.c.wants = make(chan []unifi.Want, 1)
	got := r.putSlotBody("desk", "new", creates, listenerBody("Desktop", deskProxy))
	v := slotAnswered(t, got)
	if v.Unifi != nil || v.Ingress.Kind != "proxy" || v.Ingress.UDP == nil || !*v.Ingress.UDP || strings.Contains(got.body, "password") || strings.Contains(got.body, "unique-desk-credential") {
		t.Fatalf("unexpected listener view: %s", got.body)
	}
	if again := r.putSlotBody("desk", "new", creates, listenerBody("Desktop", deskProxy)); again.body != got.body {
		t.Fatal("create replay changed")
	}
	v = slotAnswered(t, r.putSlotBody("game", "next", creates, listenerBody("Game", gameForward)))
	if v.Unifi != nil || v.Ingress.Network != "tcp,udp" || v.Ingress.Target != "play.example" {
		t.Fatal(v.Ingress)
	}
	r.c.sendWants()
	select {
	case wants := <-r.c.wants:
		if len(wants) != 0 {
			t.Fatalf("listener requested VPN client %+v", wants)
		}
	default:
	}
	if len(*r.c.clients.Load()) != 0 {
		t.Fatal("listener was given a VPN configuration")
	}
	for _, id := range []domain.SlotID{"desk", "game"} {
		row := r.c.state.slots[id]
		if r.c.unplumbed(row) || !row.Slot.Allocation.IsListener() || row.Slot.Allocation.Ordinal <= domain.HostOrdinal || row.Slot.Allocation.Tunnel.IsValid() {
			t.Fatalf("%s has wrong allocation %+v", id, row.Slot.Allocation)
		}
	}
	if _, err := r.c.desired(); err != nil {
		t.Fatal(err)
	}
	v = slotAnswered(t, r.putSlotBody("desk", "hold", at(1), `{"kind":"setExit","exit":{"kind":"block"},"duration":{"seconds":3600}}`))
	if v.Revert == nil || v.Exit.Kind != "block" {
		t.Fatal(v)
	}
	keep := strings.Replace(strings.Replace(deskProxy, `,"password":"unique-desk-credential"`, "", 1), ":1080", ":1081", 1)
	v = slotAnswered(t, r.putSlotBody("desk", "port", at(2), changeListener(keep)))
	if v.Version != 3 || v.Revert == nil || v.Ingress.Port != 1081 {
		t.Fatal(v)
	}
	r = r.reopened()
	a := r.c.state.slots["desk"].Slot.Allocation
	if a.Ingress.Port != 1081 || r.c.state.secrets[a.Ingress.Password].Reveal() != "unique-desk-credential" {
		t.Fatal("restart lost listener settings or credential")
	}
	if _, err := r.c.desired(); err != nil {
		t.Fatal(err)
	}
}

func TestListenerCredentialRotationAndRemoval(t *testing.T) {
	r := newListenerRig(t)
	slotAnswered(t, r.putSlotBody("desk", "create", creates, listenerBody("Desktop", deskProxy)))
	ref := func() domain.SecretRef { return r.c.state.slots["desk"].Slot.Allocation.Ingress.Password }
	old := ref()
	replacement := strings.Replace(deskProxy, "unique-desk-credential", "new-credential", 1)
	slotAnswered(t, r.putSlotBody("desk", "rotate", at(1), changeListener(replacement)))
	next := ref()
	if next == old || next == "" || !r.c.state.secrets[old].IsZero() || r.c.state.secrets[next].Reveal() != "new-credential" {
		t.Fatal("rotation did not replace the reference")
	}
	if n := count(t, r.c.store.writer, "SELECT count(*) FROM secrets WHERE ref=?", string(old)); n != 0 {
		t.Fatal("previous secret persisted")
	}
	encoded, _ := json.Marshal(r.app.Snapshot())
	if strings.Contains(string(encoded), "credential") || strings.Contains(string(encoded), string(next)) {
		t.Fatal("secret or ref leaked in public view")
	}
	if _, err := r.take(DeleteSlot{ID: "desk", Expected: 2}); err != nil {
		t.Fatal(err)
	}
	if err := r.c.applyReport(t.Context(), gateway.Report{Deleted: []domain.SlotID{"desk"}}); err != nil {
		t.Fatal(err)
	}
	if !r.c.state.secrets[next].IsZero() || r.c.store.owes == nothingOwed {
		t.Fatal("deletion did not retire password and record cleanup")
	}
}

func TestRecreatingADeletingProxyCannotReuseItsSignIn(t *testing.T) {
	r := newListenerRig(t)
	slotAnswered(t, r.putSlotBody("desk", "create", creates, listenerBody("Desktop", deskProxy)))
	old := r.c.state.slots["desk"].Slot.Allocation.Ingress.Password
	if _, err := r.take(DeleteSlot{ID: "desk", Expected: 1}); err != nil {
		t.Fatal(err)
	}
	without := strings.Replace(deskProxy, `,"password":"unique-desk-credential"`, "", 1)
	wantAnswer(t, "no password", r.putSlotBody("desk", "recreate", creates, listenerBody("Desktop", without)), 422, RefusedMalformed)
	slotAnswered(t, r.putSlotBody("desk", "fresh", creates, listenerBody("Desktop", deskProxy)))
	if r.c.state.slots["desk"].Slot.Allocation.Ingress.Password == old || !r.c.state.secrets[old].IsZero() {
		t.Fatal("new proxy kept the old sign-in")
	}
}

func TestListenerAdmission(t *testing.T) {
	r := newListenerRig(t)
	slotAnswered(t, r.putSlotBody("game", "create", creates, listenerBody("Game", gameForward)))
	for _, tc := range []struct {
		label, body string
		status      int
		reason      Reason
	}{
		{"collision", gameForward, 409, RefusedPortBusy},
		{"missing", strings.Replace(gameForward, "br0", "br2", 1), 409, RefusedInterfaceDown},
		{"wan", strings.Replace(gameForward, "br0", "eth0", 1), 422, RefusedMalformed},
		{"cidr", strings.Replace(gameForward, "192.168.1.0/24", "invalid", 1), 422, RefusedMalformed},
		{"noauth", strings.Replace(deskProxy, `,"password":"unique-desk-credential"`, "", 1), 422, RefusedMalformed},
	} {
		wantAnswer(t, tc.label, r.putSlotBody("two", tc.label, creates, listenerBody("Two", tc.body)), tc.status, tc.reason)
	}
}

func TestBridgeDiscoveryKeepsSnapshotOnFailure(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		reads := make(chan []LANView, 1)
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		calls := 0
		go watchLAN(ctx, reads, func() ([]LANView, error) {
			calls++
			switch calls {
			case 1:
				return []LANView{{Name: "br0", Address: "10.0.0.1"}}, nil
			case 2:
				return nil, errors.New("interfaces unavailable")
			default:
				return []LANView{}, nil
			}
		})
		synctest.Wait()
		time.Sleep(2 * lanInspectEvery)
		synctest.Wait()
		if got := <-reads; len(got) != 1 || got[0].Name != "br0" {
			t.Fatal("failed discovery replaced live bridges", got)
		}
		time.Sleep(lanInspectEvery)
		synctest.Wait()
		if got := <-reads; len(got) != 0 {
			t.Fatal("successful empty discovery lost", got)
		}
	})
}

func TestBridgeBindings(t *testing.T) {
	lans := []LANView{
		{Name: "br20", Address: "10.0.0.12", Prefix: "10.0.0.12/24", LocalDomain: "office.test"},
		{Name: "br20", Address: "10.0.0.2", Prefix: "10.0.0.0/24", IPv6: true},
		{Name: "br20", Address: "10.0.0.2", Prefix: "10.0.0.0/24"},
		{Name: "br20", Address: "10.0.1.1", Prefix: "10.0.1.0/24"},
		{Name: "br20", Address: "10.0.1.1", Prefix: "fd00::/64"},
		{Name: "br0", Address: "127.0.0.1", Prefix: "127.0.0.0/8"},
		{Name: "br0", Address: "169.254.0.1", Prefix: "169.254.0.0/16"},
		{Name: "br0", Address: "fd00::1", Prefix: "fd00::/64"},
		{Name: "br1", Address: "192.168.1.1", Prefix: "192.168.1.0/24"},
	}
	got := bridgeBindings(lans, []string{"br20", "br2", "br0", "br20"})
	want := []gateway.BridgeBinding{{Bridge: "br0"}, {Bridge: "br2"}, {Bridge: "br20", LocalDomain: "office.test", IPv6: true,
		Addresses: []netip.Addr{netip.MustParseAddr("10.0.0.2"), netip.MustParseAddr("10.0.0.12"), netip.MustParseAddr("10.0.1.1")},
		Prefixes:  []netip.Prefix{netip.MustParsePrefix("10.0.0.0/24"), netip.MustParsePrefix("10.0.1.0/24")}}}
	if !slices.EqualFunc(got, want, gateway.BridgeBinding.Equal) {
		t.Fatalf("bindings %+v, want %+v", got, want)
	}
}

func TestListenerBridgeAdmissionAndDiscovery(t *testing.T) {
	r := newListenerRig(t)
	const single = `"interfaces":["br0"]`
	tooMany := make([]string, 65)
	for i := range tooMany {
		tooMany[i] = fmt.Sprintf("br%d", i)
	}
	names, _ := json.Marshal(tooMany)
	for i, replacement := range []string{`"interface":"br0","address":"192.168.1.1"`, `"interfaces":null`, `"interfaces":[]`,
		`"interfaces":["br0","br0"]`, `"interfaces":["br0,br1"]`, `"interfaces":` + string(names)} {
		body := strings.Replace(deskProxy, single, replacement, 1)
		a := r.putSlotBody("desk", fmt.Sprintf("bad%d", i), creates, listenerBody("Desk", body))
		if a.status != 400 && a.status != 422 {
			t.Fatalf("invalid bridge selection accepted: %s", a.body)
		}
		wantAnswer(t, replacement, a, a.status, RefusedMalformed)
	}
	r.c.lans = append(r.c.lans, LANView{Name: "br20", Address: "10.0.20.1", Prefix: "10.0.20.0/24"})
	multi := strings.Replace(gameForward, single, `"interfaces":["br20","br0"]`, 1)
	v := slotAnswered(t, r.putSlotBody("game", "new", creates, listenerBody("Game", multi)))
	if !slices.Equal(v.Ingress.Interfaces, []string{"br0", "br20"}) || len(v.Endpoints) != 2 || v.Endpoints[0].Bridge != "br0" ||
		v.Endpoints[0].Ready || !slices.Equal(v.Endpoints[1].Addresses, []string{"10.0.20.1"}) || v.SmartDNS != nil {
		t.Fatalf("before readback %+v", v)
	}
	if got := r.targetOf("game").Bridges; len(got) != 2 || got[1].Prefixes[0].String() != "10.0.20.0/24" {
		t.Fatal(got)
	}
	// A display name alone doesn't trigger a plan. Every binding field does.
	for i, change := range []func(*LANView){
		func(l *LANView) { l.Network = "Work" },
		func(l *LANView) { l.Address = "10.0.20.2" },
		func(l *LANView) { l.Prefix = "10.0.20.0/25" },
		func(l *LANView) { l.IPv6 = true },
		func(l *LANView) { l.LocalDomain = "work.test" },
	} {
		old := r.desired()
		r.c.asked = old.Identity()
		lans := slices.Clone(r.c.lans)
		change(&lans[1])
		r.c.updateLAN(lans)
		if r.c.asked.Covers(old) != (i == 0) || samePlan(old, r.desired()) != (i == 0) {
			t.Fatalf("plan after change %d: %+v", i, lans[1])
		}
	}
	r.c.updateLAN(r.c.lans[:1])
	multi = strings.Replace(multi, ":3000", ":3001", 1)
	v = slotAnswered(t, r.putSlotBody("game", "edit", at(1), changeListener(multi)))
	if v.Endpoints[1].Addresses == nil || len(v.Endpoints[1].Addresses) != 0 || v.Endpoints[1].Ready {
		t.Fatalf("missing bridge %+v", v.Endpoints)
	}
	add := strings.Replace(multi, `"br20"`, `"br20","br30"`, 1)
	wantAnswer(t, "new missing bridge", r.putSlotBody("game", "add", at(2), changeListener(add)), 409, RefusedInterfaceDown)
	r = r.reopened()
	if a := r.targetOf("game"); a.Slot.Allocation.Ingress.Interfaces != "br0,br20" || len(a.Bridges) != 2 || len(a.Bridges[1].Addresses) != 0 {
		t.Fatalf("restart lost selection %+v", a)
	}
}

func TestListenerBridgeReadback(t *testing.T) {
	r := newListenerRig(t)
	r.c.lans = append(r.c.lans, LANView{Name: "br20", Address: "10.0.20.1", Prefix: "10.0.20.0/24"})
	multi := strings.Replace(deskProxy, `["br0"]`, `["br0","br20"]`, 1)
	slotAnswered(t, r.putSlotBody("desk", "create", creates, listenerBody("Desk", multi)))
	report := appliedReport(r.targetOf("desk"))
	report.NetworkEstablished = true
	apply := func(b gateway.ListenerBridgeStatus) SlotView {
		t.Helper()
		report.ListenerBridges = []gateway.ListenerBridgeStatus{{Bridge: "br0", Ready: true, Addresses: []netip.Addr{netip.MustParseAddr("192.168.1.1")}}, b}
		if err := r.c.applyReport(t.Context(), gateway.Report{Slots: []gateway.SlotReport{report}}); err != nil {
			t.Fatal(err)
		}
		return r.app.Snapshot().Slots[0]
	}
	b := gateway.ListenerBridgeStatus{Bridge: "br20", ErrorCode: gateway.ErrorCodePortBusy}
	if v := apply(b); !v.Endpoints[0].Ready || v.Endpoints[1].Ready || v.Endpoints[1].ErrorCode != "port_busy" || v.Runtime.ErrorCode != nil {
		t.Fatal(v)
	}
	b.Ready, b.ErrorCode = true, ""
	b.Addresses = []netip.Addr{netip.MustParseAddr("10.0.20.2")}
	if v := apply(b); !v.Endpoints[1].Ready || v.Endpoints[1].ErrorCode != "" {
		t.Fatal(v)
	}
	b.Addresses = []netip.Addr{netip.MustParseAddr("10.0.20.3")}
	if v := apply(b); !slices.Equal(v.Endpoints[1].Addresses, []string{"10.0.20.3"}) {
		t.Fatal("address-only report lost", v)
	}
	if err := r.c.applyReport(t.Context(), gateway.Report{}); err != nil {
		t.Fatal(err)
	}
	if got := r.app.Snapshot().Slots[0].Endpoints[1]; got.Ready || !slices.Equal(got.Addresses, []string{"10.0.20.1"}) {
		t.Fatal("removed report retained", got)
	}
}

func TestIngressApplyingTracksOnlyTheConfiguration(t *testing.T) {
	r := newListenerRig(t)
	initial := slotAnswered(t, r.putSlotBody("game", "new", creates, listenerBody("Game", gameForward)))
	if !initial.IngressApplying || initial.Runtime.Phase != "unknown" {
		t.Fatal("create ended before readback")
	}
	report := appliedReport(r.targetOf("game"))
	report.ListenerBridges = []gateway.ListenerBridgeStatus{{Bridge: "br0", Ready: true}}
	apply := func(want bool) {
		t.Helper()
		if err := r.c.applyReport(t.Context(), gateway.Report{Slots: []gateway.SlotReport{report}}); err != nil {
			t.Fatal(err)
		}
		if got := r.app.Snapshot().Slots[0].IngressApplying; got != want {
			t.Fatalf("report %d applying %t, want %t", report.Intent, got, want)
		}
	}
	apply(false)
	if v := slotAnswered(t, r.putSlotBody("game", "name", at(1), `{"kind":"rename","name":"Play"}`)); v.IngressApplying {
		t.Fatal("rename began applying")
	}
	port := strings.Replace(gameForward, "3000", "3001", 1)
	for i, in := range []string{port, strings.Replace(port, "192.168.1.0/24", "192.168.1.5/32", 1)} {
		v := slotAnswered(t, r.putSlotBody("game", fmt.Sprint("edit", i), at(i+2), changeListener(in)))
		if !v.IngressApplying {
			t.Fatal("old bridge readback accepted")
		}
		apply(true)
		report.Intent = v.Version
		apply(false) // Same addresses, phase and readiness still require a publication.
	}
}

func TestNetworkApplyingWaitsForTheSelectedBridge(t *testing.T) {
	r := newSmartRig(t)
	if !r.addSmartDNS().IngressApplying {
		t.Fatal("no readback yet")
	}
	if r.readySmartDNS(gateway.SmartDNSBridgeStatus{}).IngressApplying {
		t.Fatal("ready")
	}
	r.c.lans = append(r.c.lans, LANView{Name: "br1", Address: "192.168.2.1"})
	v := slotAnswered(t, r.putSlotBody("dns", "move", at(1), changeListener(strings.Replace(smartIngress, "br0", "br1", 1))))
	if !v.IngressApplying || v.Runtime.Phase != "unknown" || v.SmartDNS.DNSReady {
		t.Fatalf("old report: %+v", v)
	}
	if r.readySmartDNS(gateway.SmartDNSBridgeStatus{}).IngressApplying {
		t.Fatal("new bridge report missed")
	}
}
