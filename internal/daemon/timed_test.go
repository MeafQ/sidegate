package daemon

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"sidegate/internal/domain"
)

// edit runs one owner edit of a live slot at its stored version.
func (r *rig) edit(slot domain.SlotID, edit SlotEdit) error {
	r.t.Helper()
	_, err := r.c.accept(context.Background(), r.c.now(), EditSlot{ID: slot, Expected: r.c.state.slots[slot].Slot.Version, Edit: edit})
	return err
}

func (r *rig) mustEdit(slot domain.SlotID, edit SlotEdit) {
	r.t.Helper()
	if err := r.edit(slot, edit); err != nil {
		r.t.Fatal(err)
	}
}

// revertOf is where and when slot's timed switch returns, or false.
func (r *rig) revertOf(slot domain.SlotID) (domain.Revert, bool) {
	return r.c.state.slots[slot].Slot.Intent.Revert()
}

// leaves takes server id out of its source's feed, as a refresh that no longer lists it does.
func (r *rig) leaves(id domain.LineageID) {
	r.t.Helper()
	l, _ := r.c.world.catalogue.Lookup(id)
	l.Presence, l.MissingSince = domain.Missing, r.clock
	r.storeLineages(transaction{Lineages: []domain.Lineage{l}})
}

// putSlotBody writes a slot through the page's handler, as the page sends it.
func (r *rig) putSlotBody(id domain.SlotID, key string, headers map[string]string, body string) pressAnswer {
	r.t.Helper()
	return r.write(http.MethodPut, "api/slots/"+string(id), key, headers, body)
}

// write sends one page write through the handler and runs the controller's turns until it answers.
func (r *rig) write(method, path, key string, headers map[string]string, body string) pressAnswer {
	r.t.Helper()
	rec, done := r.requestWith(method, path, key, headers, body)
	for {
		select {
		case e := <-r.app.commands:
			if err := r.c.take(context.Background(), e); err != nil {
				r.t.Fatal(err)
			}
		case <-done:
			return rec.answer()
		}
	}
}

func slotAnswered(t *testing.T, a pressAnswer) SlotView {
	t.Helper()
	var view SlotView
	if err := json.Unmarshal([]byte(a.body), &view); err != nil || a.status != http.StatusOK {
		t.Fatalf("answered %d %s: %v", a.status, a.body, err)
	}
	return view
}

// A timed switch returns to the Exit the slot is on for good, however many are stacked on it. Picking that
// Exit goes back at once, picking the Exit it is on again starts the hold over, and Always ends it.
func TestATimedSwitchReturnsToTheExitTheSlotIsOnForGood(t *testing.T) {
	r := newRig(t, t.TempDir())
	electA(t, r)
	home := domain.GroupExit(sourceGroup("good"))
	version := func() domain.IntentRevision { return r.c.state.slots["eu"].Slot.Version }
	want := func(what string, exit domain.Exit, back *domain.Revert) {
		t.Helper()
		intent := r.c.state.slots["eu"].Slot.Intent
		got, armed := intent.Revert()
		if intent.Exit() != exit || armed != (back != nil) || back != nil && (got.Exit != back.Exit || !got.At.Equal(back.At)) {
			t.Fatalf("%s: on %s returning %+v (%v), want %s returning %+v", what, intent.Exit().Kind(), got, armed, exit.Kind(), back)
		}
	}

	r.mustEdit("eu", SetSlotExit(domain.DirectExit(), 4*time.Hour))
	want("a 4h switch", domain.DirectExit(), &domain.Revert{Exit: home, At: r.clock.Add(4 * time.Hour)})
	r.clock = r.clock.Add(time.Minute)
	r.mustEdit("eu", SetSlotExit(domain.BlockExit(), time.Hour))
	want("a 1h switch stacked on it", domain.BlockExit(), &domain.Revert{Exit: home, At: r.clock.Add(time.Hour)})

	before, op := version(), r.c.state.slots["eu"].RoutingOp
	memory := r.memory("eu")
	r.clock = r.clock.Add(time.Minute)
	r.mustEdit("eu", SetSlotExit(domain.BlockExit(), 4*time.Hour))
	want("the hold started again", domain.BlockExit(), &domain.Revert{Exit: home, At: r.clock.Add(4 * time.Hour)})
	if version() != before+1 || r.c.state.slots["eu"].RoutingOp != op || !sameDurable(r.memory("eu"), memory) {
		t.Fatalf("the hold started again moved version %d → %d, its flows or its owner", before, version())
	}

	r.mustEdit("eu", RenameSlot("Europe"))
	want("a rename", domain.BlockExit(), &domain.Revert{Exit: home, At: r.clock.Add(4 * time.Hour)})

	r.mustEdit("eu", SetSlotExit(home, time.Hour))
	want("home picked for an hour", home, nil)
	r.mustEdit("eu", SetSlotExit(home, time.Hour))
	want("home picked again for an hour", home, nil)

	r.mustEdit("eu", SetSlotExit(domain.DirectExit(), time.Hour))
	r.mustEdit("eu", SetSlotExit(domain.BlockExit(), 0))
	want("Always", domain.BlockExit(), nil)

	r.mustEdit("eu", SetSlotExit(home, 24*time.Hour))
	want("a day away from Block", home, &domain.Revert{Exit: domain.BlockExit(), At: r.clock.Add(24 * time.Hour)})
	r.mustEdit("eu", SetSlotExit(home, 0))
	want("Always on the Exit it is on keeps it", home, nil)

	r.mustEdit("eu", SetSlotExit(domain.BlockExit(), time.Hour))
	r.mustEdit("eu", SetSlotExit(domain.DirectExit(), 0))
	want("Always elsewhere", domain.DirectExit(), nil)

	stored := version()
	r.mustEdit("eu", KeepSlotExit())
	r.mustEdit("eu", RevertSlotNow())
	if version() != stored {
		t.Errorf("a keep and a return of a switch for good moved its version %d → %d", stored, version())
	}
	for _, hold := range []time.Duration{-time.Hour, time.Minute, 2 * time.Hour, 48 * time.Hour} {
		r.wantRefused(r.edit("eu", SetSlotExit(home, hold)), KindValidation, RefusedMalformed)
	}
}

// Keep makes a timed switch's Exit the slot's for good and leaves its flows and owner alone, even when that
// Exit can't serve now. Revert now goes back at once, to an Exit that can't serve now too.
func TestKeepAndRevertNowNeverStrandASlot(t *testing.T) {
	r := newRig(t, t.TempDir())
	electA(t, r)
	r.seed(lineage(t, "x", "other", "NL", "198.51.100.30"))
	home := domain.GroupExit(sourceGroup("good"))
	r.mustEdit("eu", SetSlotExit(domain.ServerExit("x"), time.Hour))
	r.settle()
	op, memory, moves := r.c.state.slots["eu"].RoutingOp, r.memory("eu"), len(r.switches())
	r.leaves("x")
	r.mustEdit("eu", KeepSlotExit())
	r.settle()
	if _, armed := r.revertOf("eu"); armed || r.c.state.slots["eu"].Slot.Intent.Exit() != domain.ServerExit("x") {
		t.Fatalf("kept: %+v", r.c.state.slots["eu"].Slot.Intent)
	}
	if r.c.state.slots["eu"].RoutingOp != op || !sameDurable(r.memory("eu"), memory) {
		t.Error("a keep ended the slot's flows or changed its owner")
	}
	if got := len(r.switches()); got != moves {
		t.Errorf("%d moves after a keep, were %d", got, moves)
	}

	r.mustEdit("eu", SetSlotExit(home, 0))
	r.mustEdit("eu", SetSlotExit(domain.DirectExit(), time.Hour))
	r.settle()
	r.leaves("a")
	r.leaves("b")
	r.wantRefused(r.edit("eu", SetSlotExit(domain.SourceExit("good"), time.Hour)), KindValidation, RefusedEmpty)
	r.mustEdit("eu", RevertSlotNow())
	r.settle()
	if intent := r.c.state.slots["eu"].Slot.Intent; intent.Exit() != home {
		t.Fatalf("returned now to %s", intent.Exit().Kind())
	}
	wantState(t, r.slotViewOf("eu"), "failed", "noUsableServer")
}

// At its time the switch returns on the controller's turn, as the owner's revert now would, and moves the
// slot's version once. An editor holding the version before gets 412.
func TestATimedSwitchReturnsOnTime(t *testing.T) {
	r := newRig(t, t.TempDir())
	electA(t, r)
	home := domain.GroupExit(sourceGroup("good"))
	r.mustEdit("eu", SetSlotExit(domain.DirectExit(), time.Hour))
	r.settle()
	r.reportApplied("eu")
	held := r.c.state.slots["eu"].Slot.Version
	r.clock = r.clock.Add(time.Hour - time.Second)
	r.settle()
	if r.c.state.slots["eu"].Slot.Version != held {
		t.Fatal("a switch returned before its time")
	}
	r.clock = r.clock.Add(time.Second)
	_, err := r.take(EditSlot{ID: "eu", Expected: held, Edit: RenameSlot("Late")})
	r.wantRefused(err, KindStale, RefusedStale)
	row := r.c.state.slots["eu"]
	if row.Slot.Intent.Exit() != home || row.Slot.Version != held+1 || row.Slot.Intent.Name() != "EU" {
		t.Fatalf("after its time: on %s at %d named %s", row.Slot.Intent.Exit().Kind(), row.Slot.Version, row.Slot.Intent.Name())
	}
	if _, armed := row.Slot.Intent.Revert(); armed {
		t.Fatal("a returned switch is still armed")
	}
	view := r.slotViewOf("eu")
	if view.Revert != nil || view.Exit != exitDTO(home) || view.Version != held+1 {
		t.Fatalf("the view after the return: %+v", view)
	}
	events := r.switches()
	if last := events[0]; last.Reason != "exitChanged" {
		t.Errorf("the return moved for %s", last.Reason)
	}
}

// A return to an Exit whose server left the feed, or whose group emptied, closes the slot as that Exit
// would. It never stays on the timed one.
func TestATimedSwitchReturnsToAnExitThatCantServe(t *testing.T) {
	t.Run("a server that left", func(t *testing.T) {
		r := newRig(t, t.TempDir())
		electA(t, r)
		r.mustEdit("eu", SetSlotExit(domain.ServerExit("b"), 0))
		r.mustEdit("eu", SetSlotExit(domain.DirectExit(), time.Hour))
		r.settle()
		r.leaves("b")
		r.clock = r.clock.Add(time.Hour)
		r.settle()
		if exit := r.c.state.slots["eu"].Slot.Intent.Exit(); exit != domain.ServerExit("b") {
			t.Fatalf("returned to %s", exit.Kind())
		}
		wantState(t, r.slotViewOf("eu"), "failed", "serverMissing")
		back := lineage(t, "b", "good", "DE", "198.51.100.20")
		r.storeLineages(transaction{Lineages: []domain.Lineage{back}})
		r.frame(domain.WANUp, r.probe("a", domain.Succeeded, 10), r.probe("b", domain.Succeeded, 20))
		if got := r.server("eu"); got != "b" {
			t.Errorf("the server came back and the slot is on %q", got)
		}
	})
	t.Run("a group that emptied", func(t *testing.T) {
		r := newRig(t, t.TempDir())
		electA(t, r)
		r.putPicked("mine", "Mine", "a")
		r.mustEdit("eu", SetSlotExit(domain.GroupExit("mine"), 0))
		r.mustEdit("eu", SetSlotExit(domain.BlockExit(), 4*time.Hour))
		r.settle()
		r.tick("mine")
		r.clock = r.clock.Add(4 * time.Hour)
		r.settle()
		if exit := r.c.state.slots["eu"].Slot.Intent.Exit(); exit != domain.GroupExit("mine") {
			t.Fatalf("returned to %s", exit.Kind())
		}
		wantState(t, r.slotViewOf("eu"), "failed", "noUsableServer")
	})
}

// A switch to the server the slot's group has it on, timed, returns with no move: the version moves once and
// nothing switches.
func TestAReturnToTheSameServerMovesNothing(t *testing.T) {
	r := newRig(t, t.TempDir())
	electA(t, r)
	r.mustEdit("eu", SetSlotExit(domain.ServerExit("a"), time.Hour))
	r.settle()
	r.reportApplied("eu")
	moves, version := len(r.switches()), r.c.state.slots["eu"].Slot.Version
	r.clock = r.clock.Add(time.Hour)
	r.settle()
	r.reportApplied("eu")
	r.settle()
	if got := r.c.state.slots["eu"]; got.Slot.Version != version+1 || got.Slot.Intent.Exit() != domain.GroupExit(sourceGroup("good")) || r.server("eu") != "a" {
		t.Fatalf("returned at %d on %s, server %s", got.Slot.Version, got.Slot.Intent.Exit().Kind(), r.server("eu"))
	}
	if got := len(r.switches()); got != moves {
		t.Errorf("%d switches after a return to the same server, were %d", got, moves)
	}
}

// Two slots whose switches fall due together return one after the other, each from what the other left: the
// owner they share is made once, and the one they both leave goes.
func TestTwoReturnsDueTogetherShareTheirOwners(t *testing.T) {
	r := newRig(t, t.TempDir())
	electA(t, r)
	group := domain.GroupOwner(sourceGroup("good"))
	r.putSlot("us", electedAs(t, "US", "good"))
	r.settle()
	r.mustEdit("eu", SetSlotExit(domain.DirectExit(), time.Hour))
	r.mustEdit("us", SetSlotExit(domain.BlockExit(), time.Hour))
	r.settle()
	if _, followed := r.c.state.owners[group]; followed {
		t.Fatal("the group both left still has an owner")
	}
	r.clock = r.clock.Add(time.Hour)
	r.frame(domain.WANUp, r.probe("a", domain.Succeeded, 10), r.probe("b", domain.Succeeded, 20))
	fs := followings(r.c.state.slots, r.c.world.splits)
	i := slices.IndexFunc(fs, func(f following) bool { return f.owner == group })
	if i < 0 || len(fs[i].routes) != 2 {
		t.Fatalf("followings after both returned: %+v", fs)
	}
	if r.server("eu") == "" || r.server("eu") != r.server("us") {
		t.Errorf("the slots of one group are on %q and %q", r.server("eu"), r.server("us"))
	}
	again := r.reopened()
	if _, stored := again.c.state.owners[group]; !stored || len(again.c.state.owners) != 1 {
		t.Errorf("owners stored: %v", again.c.state.owners)
	}

	again.mustEdit("eu", SetSlotExit(domain.DirectExit(), 0))
	again.mustEdit("us", SetSlotExit(domain.DirectExit(), 0))
	again.mustEdit("eu", SetSlotExit(domain.GroupExit(sourceGroup("good")), time.Hour))
	again.mustEdit("us", SetSlotExit(domain.GroupExit(sourceGroup("good")), time.Hour))
	again.settle()
	again.clock = again.clock.Add(time.Hour)
	again.settle()
	if len(again.c.state.owners) != 2 {
		t.Errorf("owners after both left their group: %v", again.c.state.owners)
	}
	if _, stored := again.reopened().c.state.owners[group]; stored {
		t.Error("the group both left is still stored as an owner")
	}
}

// What a timed switch returns to can't be deleted from under it, and the refusal and usedBy say so.
func TestADeleteRefusesWhatATimedSwitchReturnsTo(t *testing.T) {
	ctx := context.Background()
	t.Run("a group", func(t *testing.T) {
		r := newRig(t, t.TempDir())
		electA(t, r)
		r.putPicked("mine", "Mine", "a")
		r.mustEdit("eu", SetSlotExit(domain.GroupExit("mine"), 0))
		r.mustEdit("eu", SetSlotExit(domain.DirectExit(), time.Hour))
		_, err := r.c.accept(ctx, r.c.now(), DeleteGroup{ID: "mine"})
		if refusal := r.wantRefused(err, KindReferenced, RefusedInUse); !strings.Contains(refusal.Message, "EU (when its timed switch ends)") {
			t.Errorf("refused with %q", refusal.Message)
		}
		r.c.publish(r.clock)
		g := r.app.Snapshot().Groups[slices.IndexFunc(r.app.Snapshot().Groups, func(g GroupView) bool { return g.ID == "mine" })]
		if !slices.Equal(g.UsedBy, []UsageRef{{Kind: "slotRevert", Slot: "eu"}}) {
			t.Errorf("usedBy %+v", g.UsedBy)
		}
		r.mustEdit("eu", KeepSlotExit())
		if _, err := r.c.accept(ctx, r.c.now(), DeleteGroup{ID: "mine"}); err != nil {
			t.Errorf("a group nothing returns to: %v", err)
		}
	})
	t.Run("a split route", func(t *testing.T) {
		r := newTV(t)
		r.putSplit("tv", domain.DirectExit(), on("streaming", domain.ServerExit("u2")))
		sr, _ := r.c.state.slots["tv"].Slot.Intent.Exit().Split()
		r.mustEdit("tv", SetSlotExit(domain.BlockExit(), time.Hour))
		_, err := r.c.accept(ctx, r.c.now(), DeleteSplitRoute{ID: sr})
		r.wantRefused(err, KindReferenced, RefusedInUse)
		r.c.publish(r.clock)
		for _, v := range r.app.Snapshot().SplitRoutes {
			if v.ID == sr && !slices.Equal(v.UsedBy, []UsageRef{{Kind: "slotRevert", Slot: "tv"}}) {
				t.Errorf("usedBy %+v", v.UsedBy)
			}
		}
		r.mustEdit("tv", SetSlotExit(domain.SplitExit(sr), time.Hour))
		r.c.publish(r.clock)
		for _, v := range r.app.Snapshot().SplitRoutes {
			if v.ID == sr && !slices.Equal(v.UsedBy, []UsageRef{{Kind: "slot", Slot: "tv"}}) {
				t.Errorf("usedBy back on it %+v", v.UsedBy)
			}
		}
	})
	t.Run("a source, on both ends", func(t *testing.T) {
		r := newRig(t, t.TempDir())
		electA(t, r)
		r.mustEdit("eu", SetSlotExit(domain.SourceExit("good"), 0))
		r.mustEdit("eu", SetSlotExit(domain.ServerExit("a"), time.Hour))
		_, err := r.c.accept(ctx, r.c.now(), DeleteSource{ID: "good"})
		r.wantRefused(err, KindReferenced, RefusedInUse)
		r.c.publish(r.clock)
		want := []UsageRef{{Kind: "slot", Slot: "eu"}, {Kind: "slotRevert", Slot: "eu"}}
		if got := r.app.Snapshot().Sources[0].UsedBy; !slices.Equal(got, want) {
			t.Errorf("usedBy %+v, want %+v", got, want)
		}
	})
	t.Run("a server only a return names", func(t *testing.T) {
		r := newRig(t, t.TempDir())
		electA(t, r)
		r.mustEdit("eu", SetSlotExit(domain.ServerExit("b"), 0))
		r.mustEdit("eu", SetSlotExit(domain.DirectExit(), time.Hour))
		mustExec(t, r.c.store.writer, `DELETE FROM switch_events`)
		mustExec(t, r.c.store.writer, `DELETE FROM owners`)
		named, err := r.c.store.named(ctx, []domain.LineageID{"b", "nobody"})
		if err != nil || !named["b"] || named["nobody"] {
			t.Errorf("named %v, %v", named, err)
		}
	})
}

// A slot deleted with a timed switch never returns, and one made again at its ID is on its Exit for good.
func TestADeletedSlotsSwitchNeverReturns(t *testing.T) {
	r := newRig(t, t.TempDir())
	electA(t, r)
	r.mustEdit("eu", SetSlotExit(domain.DirectExit(), time.Hour))
	if _, err := r.c.accept(context.Background(), r.c.now(), DeleteSlot{ID: "eu"}); err != nil {
		t.Fatal(err)
	}
	deleted := r.c.state.slots["eu"].Slot.Version
	r.clock = r.clock.Add(time.Hour)
	r.settle()
	if row := r.c.state.slots["eu"]; !row.Deleting || row.Slot.Version != deleted {
		t.Fatalf("a deleted slot returned: %+v", row.Slot)
	}
	r.putSlot("eu", exitIntent(t, "EU", domain.BlockExit()))
	if _, armed := r.revertOf("eu"); armed {
		t.Fatal("a slot made again inherited a return")
	}
}

// The page's edits are one arm each, and the answer of a timed one keeps the time it was given: a resend
// under its key gets the same answer after the switch returned.
func TestASlotsEditsOverHTTP(t *testing.T) {
	r := newRig(t, t.TempDir())
	electA(t, r)
	put := func(key string, headers map[string]string, body string) pressAnswer {
		t.Helper()
		return r.putSlotBody("eu", key, headers, body)
	}
	version := func() string { return fmt.Sprint(r.c.state.slots["eu"].Slot.Version) }
	timed := `{"kind":"setExit","exit":{"kind":"direct"},"duration":{"seconds":3600}}`
	sent := at(version())
	first := put("timed", sent, timed)
	view := slotAnswered(t, first)
	at1h := t0.Add(6 * time.Minute).Add(time.Hour)
	if view.Exit.Kind != "direct" || view.Revert == nil || view.Revert.Exit != exitDTO(domain.GroupExit(sourceGroup("good"))) || !view.Revert.At.Equal(at1h) {
		t.Fatalf("a timed switch answered %s", first.body)
	}
	if !strings.Contains(first.body, `"at":"`+at1h.Format(time.RFC3339)+`"`) {
		t.Errorf("at isn't RFC 3339 in UTC: %s", first.body)
	}
	r.clock = r.clock.Add(time.Hour)
	r.settle()
	if again := put("timed", sent, timed); again.status != first.status || again.body != first.body {
		t.Errorf("a resend after the return answered %d %s, first %s", again.status, again.body, first.body)
	}
	if v := slotAnswered(t, put("rename", at(version()), `{"kind":"rename","name":"Europe"}`)); v.Name != "Europe" || v.Revert != nil {
		t.Errorf("renamed %+v", v)
	}
	slotAnswered(t, put("always", at(version()), `{"kind":"setExit","exit":{"kind":"block"},"duration":"always"}`))
	slotAnswered(t, put("day", at(version()), `{"kind":"setExit","exit":{"kind":"direct"},"duration":{"seconds":86400}}`))
	slotAnswered(t, put("four", at(version()), `{"kind":"setExit","exit":{"kind":"all"},"duration":{"seconds":14400}}`))
	if v := slotAnswered(t, put("keep", at(version()), `{"kind":"keep"}`)); v.Exit.Kind != "all" || v.Revert != nil {
		t.Errorf("kept %+v", v)
	}
	slotAnswered(t, put("away", at(version()), `{"kind":"setExit","exit":{"kind":"direct"},"duration":{"seconds":3600}}`))
	if v := slotAnswered(t, put("back", at(version()), `{"kind":"revertNow"}`)); v.Exit.Kind != "all" || v.Revert != nil {
		t.Errorf("returned now %+v", v)
	}
	for _, c := range []struct {
		body   string
		status int
	}{
		{`{"name":"EU","exit":{"kind":"direct"}}`, http.StatusBadRequest},
		{`{"kind":"rename","name":"EU","exit":{"kind":"direct"}}`, http.StatusBadRequest},
		{`{"kind":"rename"}`, http.StatusBadRequest},
		{`{"kind":"setExit","exit":{"kind":"direct"}}`, http.StatusBadRequest},
		{`{"kind":"setExit","exit":{"kind":"direct"},"duration":null}`, http.StatusBadRequest},
		{`{"kind":"setExit","exit":{"kind":"direct"},"duration":"forever"}`, http.StatusBadRequest},
		{`{"kind":"setExit","exit":{"kind":"direct"},"duration":{"seconds":3600.5}}`, http.StatusBadRequest},
		{`{"kind":"setExit","exit":{"kind":"direct"},"duration":{"seconds":"3600"}}`, http.StatusBadRequest},
		{`{"kind":"setExit","exit":{"kind":"direct"},"duration":{"seconds":3600,"at":"2026-11-27T00:00:00Z"}}`, http.StatusBadRequest},
		{`{"kind":"setExit","exit":{"kind":"direct"},"duration":{"seconds":0}}`, http.StatusBadRequest},
		{`{"kind":"setExit","exit":{"kind":"direct"},"duration":{"seconds":7200}}`, http.StatusUnprocessableEntity},
		{`{"kind":"setExit","exit":{"kind":"direct"},"duration":{"seconds":3600},"at":"2026-11-27T00:00:00Z"}`, http.StatusBadRequest},
		{`{"kind":"setExit","exit":{"kind":"direct"},"duration":{"seconds":3600},"revert":{"kind":"block"}}`, http.StatusBadRequest},
		{`{"kind":"keep","name":"EU"}`, http.StatusBadRequest},
		{`{"kind":"revertNow","duration":"always"}`, http.StatusBadRequest},
		{`{"kind":"expire"}`, http.StatusBadRequest},
	} {
		got := put("bad "+c.body, at(version()), c.body)
		wantReason(t, c.body, answer{status: got.status, body: got.body}, c.status, RefusedMalformed)
	}
	wantReason(t, "a blank rename", answer2(put("blank", at(version()), `{"kind":"rename","name":" "}`)), http.StatusUnprocessableEntity, RefusedNoName)
	wantReason(t, "a stale edit", answer2(put("stale", at(1), `{"kind":"keep"}`)), http.StatusPreconditionFailed, RefusedStale)
	made := r.putSlotBody("new", "create", creates, `{"name":"New","exit":{"kind":"block"}}`)
	if v := slotAnswered(t, made); v.Revert != nil || v.Version != 1 {
		t.Errorf("created %s", made.body)
	}
	wantReason(t, "a create as an edit", answer2(r.putSlotBody("other", "create edit", creates, `{"kind":"keep"}`)), http.StatusBadRequest, RefusedMalformed)
}

func answer2(a pressAnswer) answer { return answer{status: a.status, body: a.body} }

// A daemon that was down when a switch fell due returns it before its first view: the slot shows its Exit
// for good at the next version, and an editor holding the version before gets 412.
func TestAReturnDueAtStartLandsBeforeTheFirstView(t *testing.T) {
	dir := t.TempDir()
	r := newRig(t, dir)
	electA(t, r)
	r.mustEdit("eu", SetSlotExit(domain.BlockExit(), time.Hour))
	r.settle()
	held := r.c.state.slots["eu"].Slot.Version
	r.close()
	if err := os.WriteFile(ProofPath(dir), []byte(harnessProof), 0o600); err != nil {
		t.Fatal(err)
	}
	app, err := Open(context.Background(), Bootstrap{DataDir: dir, RunDir: dir + "/run", BasePath: DefaultBasePath, ClientDNS: "1.1.1.1",
		ProbeTargets: []TargetSpec{{URL: "https://target.example/", Status: 204}}, BaselineTargets: []TargetSpec{{URL: "http://target.example/"}}})
	if err != nil {
		t.Fatal(err)
	}
	defer app.Close()
	view := app.Snapshot().Slots[0]
	if view.Exit != exitDTO(domain.GroupExit(sourceGroup("good"))) || view.Revert != nil || view.Version != held+1 {
		t.Fatalf("the first view: %+v", view)
	}
	_, err = app.control.accept(context.Background(), app.control.now(), EditSlot{ID: "eu", Expected: held, Edit: KeepSlotExit()})
	var refusal *CommandError
	if !asCommand(err, &refusal) || refusal.Kind != KindStale {
		t.Errorf("an editor from before the return: %v", err)
	}
}

// A slot stored before timed switches loads on its Exit for good, and one that is timed round-trips.
func TestATimedIntentIsStored(t *testing.T) {
	permanent, err := decodeIntent([]byte(`{"name":"EU","exit":{"group":"g"}}`))
	if _, armed := permanent.Revert(); err != nil || armed || permanent.Exit() != domain.GroupExit("g") {
		t.Fatalf("an intent from before: %+v, %v", permanent, err)
	}
	at := time.Date(2026, 11, 27, 13, 0, 0, 0, time.UTC)
	timed, err := domain.NewIntent("EU", domain.DirectExit(), &domain.Revert{Exit: domain.ServerExit("a"), At: at})
	if err != nil {
		t.Fatal(err)
	}
	body, err := encodeIntent(timed)
	if err != nil || string(body) != `{"name":"EU","exit":{"direct":true},"revert":{"exit":{"server":"a"},"at":"2026-11-27T13:00:00Z"}}` {
		t.Fatalf("stored as %s, %v", body, err)
	}
	if back, err := decodeIntent(body); err != nil || back != timed {
		t.Errorf("came back %+v, %v", back, err)
	}
	for _, bad := range []string{
		`{"name":"EU","exit":{"group":"g","server":"a"}}`,
		`{"name":"EU","exit":{"direct":true,"block":true}}`,
		`{"name":"EU","exit":{"direct":true},"revert":{"exit":{"direct":true},"at":"2026-11-27T13:00:00Z"}}`,
		`{"name":"EU","exit":{"direct":true},"revert":{"exit":{"server":"a"}}}`,
		`{"name":"EU","exit":{"direct":true},"revert":{"exit":{"server":"a","all":true},"at":"2026-11-27T13:00:00Z"}}`,
	} {
		if got, err := decodeIntent([]byte(bad)); err == nil {
			t.Errorf("%s decoded as %+v", bad, got)
		}
	}
}

// One reading of the clock decides what fell due and when the command runs: a switch never stacks on a
// return its turn missed by a tick.
func TestATurnReadsTheClockOnce(t *testing.T) {
	r := newRig(t, t.TempDir())
	electA(t, r)
	home := domain.GroupExit(sourceGroup("good"))
	r.mustEdit("eu", SetSlotExit(domain.DirectExit(), time.Hour))
	r.settle()
	due, _ := r.revertOf("eu")
	held := r.c.state.slots["eu"].Slot.Version
	readings := 0
	r.c.now = func() time.Time {
		readings++
		if readings == 1 {
			return due.At.Add(-time.Nanosecond)
		}
		return due.At
	}
	_, err := r.take(EditSlot{ID: "eu", Expected: held, Edit: SetSlotExit(domain.BlockExit(), time.Hour)})
	if err != nil {
		r.wantRefused(err, KindStale, RefusedStale)
		return
	}
	back, armed := r.revertOf("eu")
	if !armed || back.Exit != home || !back.At.Equal(due.At.Add(-time.Nanosecond).Add(time.Hour)) {
		t.Fatalf("the switch landed returning %+v (%v), want home at %s: it ran at a time its turn's returns didn't reach", back, armed, due.At.Add(-time.Nanosecond).Add(time.Hour))
	}
}

// A refused edit in take must not read the clock a second time or expire a slot in the same turn.
func TestARefusedEditDoesNotExpireTheSlotInTheSameTurn(t *testing.T) {
	r := newRig(t, t.TempDir())
	electA(t, r)
	r.mustEdit("eu", SetSlotExit(domain.DirectExit(), time.Hour))
	r.settle()
	due, _ := r.revertOf("eu")
	held := r.c.state.slots["eu"].Slot.Version
	readings := 0
	r.c.now = func() time.Time {
		readings++
		if readings == 1 {
			return due.At.Add(-time.Nanosecond)
		}
		return due.At
	}
	_, err := r.take(EditSlot{ID: "eu", Expected: held - 1, Edit: KeepSlotExit()})
	r.wantRefused(err, KindStale, RefusedStale)
	if got := r.c.state.slots["eu"].Slot.Version; got != held {
		t.Fatalf("slot version moved to %d on a refused edit, want %d", got, held)
	}
	if back, armed := r.revertOf("eu"); !armed || !back.At.Equal(due.At) {
		t.Fatalf("timer changed on a refused edit: %+v (%v)", back, armed)
	}
	if exit := r.c.state.slots["eu"].Slot.Intent.Exit(); !exit.Direct() {
		t.Fatalf("slot exit moved to %+v on a refused edit, want direct", exit)
	}
}

// A return due at start is decided before the first view, as the daemon's first turn would decide it: a
// return from a server to one that left the feed bridges on the server the core is still on, leaving it by
// the handover, and closes once that ends. The first view never shows the timed server as the slot's for good.
func TestAReturnDueAtStartShowsWhatItReturnedTo(t *testing.T) {
	dir := t.TempDir()
	r := newRig(t, dir)
	electA(t, r)
	r.mustEdit("eu", SetSlotExit(domain.ServerExit("b"), 0))
	r.settle()
	r.mustEdit("eu", SetSlotExit(domain.ServerExit("a"), time.Hour))
	r.settle()
	r.reportApplied("eu")
	r.settle()
	if view := r.slotViewOf("eu"); view.Server == nil || *view.Server != "a" || view.Status != "serving" || view.LeavingBy != nil {
		t.Fatalf("before the restart: %+v", view)
	}
	r.leaves("b")
	r.close()
	if err := os.WriteFile(ProofPath(dir), []byte(harnessProof), 0o600); err != nil {
		t.Fatal(err)
	}
	app, err := Open(context.Background(), Bootstrap{DataDir: dir, RunDir: dir + "/run", BasePath: DefaultBasePath, ClientDNS: "1.1.1.1",
		ProbeTargets: []TargetSpec{{URL: "https://target.example/", Status: 204}}, BaselineTargets: []TargetSpec{{URL: "http://target.example/"}}})
	if err != nil {
		t.Fatal(err)
	}
	defer app.Close()
	view := app.Snapshot().Slots[0]
	if view.Exit != exitDTO(domain.ServerExit("b")) || view.Revert != nil {
		t.Fatalf("the first view: %+v", view)
	}
	if view.LeavingBy == nil {
		t.Fatalf("the first view shows %s %s with no handover: the return wasn't decided before it", lineageText(view.Server), view.Status)
	}
	c := app.control
	end := *view.LeavingBy
	c.now = func() time.Time { return end }
	if err := c.evaluate(context.Background(), end); err != nil {
		t.Fatal(err)
	}
	c.publish(end)
	wantState(t, app.Snapshot().Slots[0], "failed", "serverMissing")
}

func lineageText(id *domain.LineageID) string {
	if id == nil {
		return "no server"
	}
	return string(*id)
}

// An edit's keys are the wire's exactly: no null, no key in another case, nothing after the object.
func TestASlotEditIsReadStrictly(t *testing.T) {
	r := newRig(t, t.TempDir())
	electA(t, r)
	r.mustEdit("eu", SetSlotExit(domain.DirectExit(), time.Hour))
	r.settle()
	before, revert := r.c.state.slots["eu"], r.c.state.slots["eu"].Slot.Intent
	for _, body := range []string{
		`{"kind":"keep","name":null}`,
		`{"kind":"rename","name":"X","exit":null}`,
		`{"kind":"setExit","exit":{"kind":"block"},"duration":"always","name":null}`,
		`{"kind":"rename","name":null}`,
		`{"Kind":"keep"}`,
		`{"kind":"rename","Name":"X"}`,
		`{"kind":"rename","name":"X"}]`,
		`{"kind":"keep"} {"kind":"keep"}`,
		`null`,
	} {
		got := r.putSlotBody("eu", "bad "+body, at(before.Slot.Version), body)
		wantReason(t, body, answer2(got), http.StatusBadRequest, RefusedMalformed)
	}
	if row := r.c.state.slots["eu"]; row.Slot.Version != before.Slot.Version || row.Slot.Intent != revert || row.Selection != before.Selection {
		t.Errorf("a malformed edit moved the slot: %+v", row.Slot)
	}
}

// A slot is made on its Exit for good: a create never carries a return.
func TestACreateTakesNoReturn(t *testing.T) {
	r := newRig(t, t.TempDir())
	electA(t, r)
	timed, err := domain.NewIntent("New", domain.DirectExit(), &domain.Revert{Exit: domain.BlockExit(), At: r.clock.Add(time.Hour)})
	if err != nil {
		t.Fatal(err)
	}
	_, err = r.c.accept(context.Background(), r.c.now(), PutSlot{ID: "new", Intent: timed})
	r.wantRefused(err, KindValidation, RefusedMalformed)
	if _, made := r.c.state.slots["new"]; made {
		t.Error("a create with a return made the slot")
	}
}

// A 409 inUse lists what holds the thing as usedBy does, a timed switch's return included.
func TestAnInUseRefusalListsItsUses(t *testing.T) {
	r := newRig(t, t.TempDir())
	electA(t, r)
	r.putPicked("mine", "Mine", "a")
	r.mustEdit("eu", SetSlotExit(domain.GroupExit("mine"), 0))
	r.mustEdit("eu", SetSlotExit(domain.DirectExit(), time.Hour))
	got := answer2(r.write(http.MethodDelete, "api/groups/mine", "delete", nil, ""))
	body := wantReason(t, "a delete of a group a return names", got, http.StatusConflict, RefusedInUse)
	if want := []UsageRef{{Kind: "slotRevert", Slot: "eu"}}; !slices.Equal(body.UsedBy, want) {
		t.Errorf("usedBy %+v, want %+v", body.UsedBy, want)
	}
	if !strings.Contains(got.body, `"usedBy":[{"kind":"slotRevert","slot":"eu"}]`) {
		t.Errorf("answered %s", got.body)
	}
}

// A receipt a slot write took before edits were arms of SlotEdit replays nothing of what it answered then.
func TestASlotReceiptFromBeforeEditsReplaysNothing(t *testing.T) {
	r := newRig(t, t.TempDir())
	electA(t, r)
	version := fmt.Sprint(r.c.state.slots["eu"].Slot.Version)
	body := `{"name":"Old","exit":{"kind":"direct"}}`
	req := httptest.NewRequest(http.MethodPut, DefaultBasePath+"api/slots/eu", nil)
	req.Header.Set("If-Match", `"`+version+`"`)
	first, err := r.c.acceptPage(context.Background(), r.c.now(), pageWrite{Key: "old", Fingerprint: fingerprintWithoutQuery(req, []byte(body)),
		Decision: runs{EditSlot{ID: "eu", Expected: r.c.state.slots["eu"].Slot.Version, Edit: RenameSlot("Old")}}})
	if err != nil || first.Answer == nil || first.Answer.Status != http.StatusOK {
		t.Fatalf("the old write: %+v, %v", first, err)
	}
	again := r.putSlotBody("eu", "old", at(version), body)
	if again.status == first.Answer.Status && again.body == string(first.Answer.Body) {
		t.Fatalf("the old receipt replayed %d %s", again.status, again.body)
	}
	var refusal errorBody
	if err := json.Unmarshal([]byte(again.body), &refusal); err != nil || refusal.Reason != RefusedKeyReused {
		t.Errorf("the retry answered %d %s", again.status, again.body)
	}
}
