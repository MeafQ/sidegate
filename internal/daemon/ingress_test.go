package daemon

import (
	"encoding/json"
	"strings"
	"testing"

	"sidegate/internal/domain"
	gateway "sidegate/internal/runtime"
	"sidegate/internal/unifi"
)

const deskProxy = `{"kind":"proxy","interface":"br0","address":"192.168.1.1","port":1080,"allow":[],"username":"desk","udp":true,"password":"unique-desk-credential"}`
const gameForward = `{"kind":"forward","interface":"br0","address":"192.168.1.1","port":3000,"allow":["192.168.1.0/24"],"target":"play.example","targetPort":4567,"network":"tcp,udp"}`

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
		{"missing", strings.Replace(gameForward, "192.168.1.1", "192.168.1.2", 1), 409, RefusedInterfaceDown},
		{"wan", strings.Replace(gameForward, "br0", "eth0", 1), 422, RefusedMalformed},
		{"cidr", strings.Replace(gameForward, "192.168.1.0/24", "invalid", 1), 422, RefusedMalformed},
		{"noauth", strings.Replace(deskProxy, `,"password":"unique-desk-credential"`, "", 1), 422, RefusedMalformed},
	} {
		wantAnswer(t, tc.label, r.putSlotBody("two", tc.label, creates, listenerBody("Two", tc.body)), tc.status, tc.reason)
	}
}
