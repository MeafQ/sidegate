package daemon

import (
	"slices"
	"testing"

	"sidegate/internal/domain"
	gateway "sidegate/internal/runtime"
)

// wantUnplannable asserts which slots the view says no plan could hold.
func (r *rig) wantUnplannable(ids ...domain.SlotID) {
	r.t.Helper()
	r.settle()
	r.c.publish(r.clock)
	var got []domain.SlotID
	for _, s := range r.app.Snapshot().Slots {
		if code := s.Runtime.ErrorCode; code != nil {
			if *code != gateway.ErrorCodeSlotRefused || s.Runtime.Phase != "closed" {
				r.t.Errorf("%s: %+v", s.ID, s.Runtime)
			}
			got = append(got, s.ID)
		}
	}
	if !slices.Equal(got, ids) {
		r.t.Fatalf("refused %v, want %v", got, ids)
	}
}

func (r *rig) plannedSlot(id domain.SlotID) (gateway.SlotTarget, bool) {
	r.t.Helper()
	slots := r.desired().Slots()
	i := slices.IndexFunc(slots, func(t gateway.SlotTarget) bool { return t.Slot.ID == id })
	if i < 0 {
		return gateway.SlotTarget{}, false
	}
	return slots[i], true
}

func TestASlotNoPlanCanHoldFailsAlone(t *testing.T) {
	r := newSmartRig(t)
	r.putSlot("tv", exitIntent(t, "TV", domain.DirectExit()))
	r.putSlot("desk", exitIntent(t, "Desk", domain.DirectExit()))
	r.wantUnplannable()

	key := r.c.state.slots["tv"].Slot.Allocation.Keys.HostPrivate
	secret := r.c.state.secrets[key]
	delete(r.c.state.secrets, key)
	r.wantUnplannable("tv")
	if _, held := r.plannedSlot("tv"); held {
		t.Fatal("planned a VPN Client with no key")
	}
	if desk, held := r.plannedSlot("desk"); !held || !desk.Selection.IsDirect() {
		t.Fatalf("the other slot lost its plan: %+v", desk)
	}

	r.c.state.secrets[key] = secret
	r.wantUnplannable()
	if _, held := r.plannedSlot("tv"); !held {
		t.Fatal("a repaired slot isn't planned")
	}
}

func TestARefusedNetworkStaysOffTheWAN(t *testing.T) {
	r := newSmartRig(t)
	if err := r.saveRoute("closed", "Closed", domain.BlockExit(), nil, on("feed", domain.DirectExit())); err != nil {
		t.Fatal(err)
	}
	slotAnswered(t, r.putSlotBody("dns", "new-dns", creates, smartBody("Home", domain.RouteExit("closed"), smartIngress)))
	r.wantUnplannable()

	feed := domain.SliceRef{Source: "feed"}
	held := r.c.state.slices[feed]
	r.c.state.slices[feed] = domain.Slice{}
	r.wantUnplannable("dns")
	target, planned := r.plannedSlot("dns")
	if _, down := target.Selection.Down(); !planned || !down || len(target.Rules) != 0 || len(target.Bridges) != 1 {
		t.Fatalf("a Network off the WAN is planned %v as %+v", planned, target)
	}

	r.c.state.slices[feed] = held
	r.wantUnplannable()

	// One on Direct goes out the WAN by itself, so it is left to.
	r.setExit("dns", domain.RouteExit("policy"))
	r.c.state.slices[feed] = domain.Slice{}
	r.wantUnplannable("dns")
	if target, planned := r.plannedSlot("dns"); planned {
		t.Fatalf("a Network on Direct is planned as %+v", target)
	}
}
