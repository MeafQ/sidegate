package daemon

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"

	"sidegate/internal/domain"
	"sidegate/internal/unifi"
)

// A slot's name is refused at once, made or renamed, when another slot, a VPN Client of the owner's or any
// other UniFi network has it, however it is cased or spaced.
func TestASlotsNameIsItsOwn(t *testing.T) {
	ctx := context.Background()
	r := newRig(t, t.TempDir())
	r.seed(lineage(t, "a", "s", "DE", "a.example"))
	block := func(name string) domain.SlotIntent { return exitIntent(t, name, domain.BlockExit()) }
	put := func(id domain.SlotID, name string) error {
		if row, ok := r.c.state.slots[id]; ok && !row.Deleting {
			_, err := r.c.accept(ctx, r.c.now(), EditSlot{ID: id, Expected: row.Slot.Version, Edit: RenameSlot(name)})
			return err
		}
		_, err := r.c.accept(ctx, r.c.now(), PutSlot{ID: id, Intent: block(name)})
		return err
	}
	r.putSlot("eu", block("EU"))
	r.putSlot("us", block("US"))
	for _, name := range []string{"Default", "Theirs"} {
		r.putSlot("early", block(name))
		if _, err := r.c.accept(ctx, r.c.now(), DeleteSlot{ID: "early"}); err != nil {
			t.Fatalf("%q before any pass read UniFi: %v", name, err)
		}
	}
	syncer := &recordingSyncer{}
	passFound(t, r, syncer, unifi.Inventory{TakenNames: []string{"Default", "Kids VLAN", "Theirs"}})

	for _, name := range []string{"EU", "eu", " Eu ", "Default", "DEFAULT", "kids vlan", "theirs"} {
		refusal := r.wantRefused(put("new", name), KindValidation, RefusedNameTaken)
		if got := refusal.answer().Status; got != http.StatusUnprocessableEntity {
			t.Errorf("a new slot named %q answers %d, want 422", name, got)
		}
		if name != "EU" && name != "eu" && name != " Eu " {
			r.wantRefused(put("eu", name), KindValidation, RefusedNameTaken)
		}
		r.wantRefused(put("us", name), KindValidation, RefusedNameTaken)
	}
	if r.c.state.slots["eu"].Slot.Intent.Name() != "EU" || len(r.c.state.slots) != 3 {
		t.Fatalf("a refused name changed the slots: %+v", r.c.state.slots)
	}
	for _, name := range []string{"EU", "eu", "Europe", "EU"} {
		if err := put("eu", name); err != nil {
			t.Errorf("eu renamed to %q: %v", name, err)
		}
	}

	// A failed pass says nothing, so what the last one read stands.
	if err := r.c.applyClients(ctx, clientReport{From: syncer, Err: &unifi.Error{Kind: unifi.Unavailable}}); err != nil {
		t.Fatal(err)
	}
	r.wantRefused(put("new", "default"), KindValidation, RefusedNameTaken)
	passFound(t, r, syncer, unifi.Inventory{TakenNames: []string{"LAN"}})
	if err := put("new", "default"); err != nil {
		t.Errorf("a name UniFi freed: %v", err)
	}
	r.wantRefused(put("us", "lan"), KindValidation, RefusedNameTaken)

	// A slot being deleted has let its name go.
	if _, err := r.c.accept(ctx, r.c.now(), DeleteSlot{ID: "eu"}); err != nil {
		t.Fatal(err)
	}
	if err := put("us", "EU"); err != nil {
		t.Errorf("a deleted slot's name: %v", err)
	}
}

// A slot already under a name UniFi gave another network keeps it: its Exit changes, its casing changes,
// and the pass that found the collision is what says so. A foreign client's name is refused to the rest.
func TestASlotKeepsANameTakenSince(t *testing.T) {
	ctx := context.Background()
	r := newRig(t, t.TempDir())
	r.seed(lineage(t, "a", "s", "DE", "a.example"))
	r.putSlot("eu", exitIntent(t, "EU", domain.BlockExit()))
	r.c.foreign = []unifi.ForeignClient{{ID: "n", Name: "eu"}}
	r.c.takenNames = map[string]struct{}{"eu": {}}
	for _, edit := range []SlotEdit{SetSlotExit(domain.DirectExit(), 0), RenameSlot("Eu"), SetSlotExit(domain.ServerExit("a"), 0)} {
		if _, err := r.c.accept(ctx, r.c.now(), EditSlot{ID: "eu", Expected: r.c.state.slots["eu"].Slot.Version, Edit: edit}); err != nil {
			t.Fatal(err)
		}
	}
	r.c.takenNames = nil
	_, err := r.c.accept(ctx, r.c.now(), PutSlot{ID: "us", Intent: exitIntent(t, "EU ", domain.BlockExit())})
	r.wantRefused(err, KindValidation, RefusedNameTaken)
	r.putSlot("us", exitIntent(t, "US", domain.BlockExit()))
	_, err = r.c.accept(ctx, r.c.now(), EditSlot{ID: "us", Expected: 1, Edit: RenameSlot("eU")})
	r.wantRefused(err, KindValidation, RefusedNameTaken)
}

// A name is checked when it is given. One stored before Go checked its length stays, whatever else of
// its slot is edited, until it is renamed.
func TestAConnectionsNameIsCheckedWhenItIsGiven(t *testing.T) {
	r := newRig(t, t.TempDir())
	quoted := func(name string) string { b, _ := json.Marshal(name); return string(b) }
	made := func(id domain.SlotID, name string) pageAnswer {
		return r.putSlotBody(id, "make "+name, creates, `{"ingress":{"kind":"vpnClient"},"exit":{"kind":"direct"},"name":`+quoted(name)+`}`)
	}
	renamed := func(name string) pageAnswer {
		return r.putSlotBody("eu", "rename "+name, at(r.c.state.slots["eu"].Slot.Version), `{"kind":"rename","name":`+quoted(name)+`}`)
	}
	long := strings.Repeat("я", domain.MaxNameLength)
	if v := slotAnswered(t, made("eu", "  "+long+"\n")); v.Name != long {
		t.Fatalf("made as %q", v.Name)
	}
	for name, reason := range map[string]Reason{long + "я": RefusedNameTooLong, "TV\x00": RefusedBadName, "Living\troom": RefusedBadName, " \t": RefusedNoName} {
		wantReason(t, fmt.Sprintf("a slot made as %q", name), answer2(made("new", name)), http.StatusUnprocessableEntity, reason)
		wantReason(t, fmt.Sprintf("a slot renamed %q", name), answer2(renamed(name)), http.StatusUnprocessableEntity, reason)
	}
	if v := slotAnswered(t, renamed(" Europe ")); v.Name != "Europe" {
		t.Errorf("renamed %q", v.Name)
	}

	old := strings.Repeat("Old\t", 20) + "name"
	r.mustEdit("eu", RenameSlot(old))
	r = r.reopened()
	direct := r.putSlotBody("eu", "block", at(r.c.state.slots["eu"].Slot.Version), `{"kind":"setExit","exit":{"kind":"block"},"duration":"always"}`)
	if v := slotAnswered(t, direct); v.Name != old || v.Exit.Kind != "block" {
		t.Errorf("an old name's slot is %+v after its Exit changed", v)
	}
	if v := slotAnswered(t, renamed("Europe")); v.Name != "Europe" {
		t.Errorf("an old name's slot renamed %q", v.Name)
	}
}
