package daemon

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"testing"
	"time"

	"sidegate/internal/domain"
)

// osRunsThrough is a read of unifi-core running in the exit's group.
var osRunsThrough = hostInspection{hostUnits: hostUnits{core: true}, placed: true, loaded: true, live: true}

// trialRig is the exit on server a, with b beside it in group g, UniFi OS running through it, and a
// monotonic clock the test moves on its own.
func trialRig(t *testing.T) (*rig, *time.Duration) {
	t.Helper()
	r := newRig(t, t.TempDir())
	r.seed(lineage(t, "a", "s", "DE", "a.example"), lineage(t, "b", "s", "DE", "b.example"))
	r.putPicked("g", "G", "a", "b")
	if err := r.putGateway(domain.ServerExit("a"), domain.HostScope{}); err != nil {
		t.Fatal(err)
	}
	r.c.host = osRunsThrough
	mono := new(time.Duration)
	r.c.mono = func() time.Duration { return *mono }
	return r, mono
}

func (r *rig) editGateway(edit SlotEdit) error {
	r.t.Helper()
	row, _ := r.c.gateway()
	_, err := r.take(EditGateway{Expected: row.Slot.Version, Edit: edit})
	return err
}

func (r *rig) gatewayIntent() domain.SlotIntent {
	row, _ := r.c.gateway()
	return row.Slot.Intent
}

// A trial returns when its monotonic clock runs out, whatever the wall clock does: a jump forward past
// its At keeps it, and a jump back doesn't hold it past five minutes. The page reads it as a revert marked
// trial, which an ordinary timed switch never is.
func TestATrialRunsOnTheMonotonicClock(t *testing.T) {
	r, mono := trialRig(t)
	if err := r.editGateway(TrySlotExit(domain.ServerExit("b"))); err != nil {
		t.Fatal(err)
	}
	started, _ := r.c.gateway()
	back, armed := started.Slot.Intent.Revert()
	if !armed || !back.Trial || back.Exit != domain.ServerExit("a") || !back.At.Equal(r.clock.Add(trialHold)) || started.Slot.Intent.Exit() != domain.ServerExit("b") {
		t.Fatalf("the trial: %+v", started.Slot.Intent)
	}
	view := r.c.gatewayView(started, true, r.c.host, r.c.state.owners, r.c.reportOf(hostSlotID), r.clock, r.c.world)
	if view.Revert == nil || !view.Revert.Trial || view.Revert.Exit.Server != "a" {
		t.Errorf("the view's revert: %+v", view.Revert)
	}
	encoded, _ := json.Marshal(view.Revert)
	if string(encoded) != `{"exit":{"kind":"server","server":"a"},"at":"`+back.At.Format(time.RFC3339Nano)+`","trial":true}` {
		t.Errorf("the revert on the wire: %s", encoded)
	}

	r.clock = r.clock.Add(time.Hour)
	*mono += time.Minute
	r.settle()
	if intent := r.gatewayIntent(); !intent.Trial() || intent.Exit() != domain.ServerExit("b") {
		t.Fatalf("a wall clock jump forward ended the trial: %+v", intent)
	}
	published := r.app.Snapshot()
	for _, left := range []time.Duration{4 * time.Minute, 3 * time.Minute} {
		fresh := r.app.pageSnapshot()
		if got := fresh.Slots[0].Revert.At.Sub(fresh.GeneratedAt); got != left || !fresh.GeneratedAt.Equal(r.clock) {
			t.Errorf("page shows %v at %v, want %v at %v", got, fresh.GeneratedAt, left, r.clock)
		}
		*mono += time.Minute
		r.clock = r.clock.Add(-time.Hour)
	}
	if !published.Slots[0].Revert.At.Equal(back.At) {
		t.Error("a page read mutated the published trial")
	}

	*mono = trialHold
	r.settle()
	ended, _ := r.c.gateway()
	if _, armed := ended.Slot.Intent.Revert(); armed || ended.Slot.Intent.Exit() != domain.ServerExit("a") || ended.Slot.Version != started.Slot.Version+1 {
		t.Fatalf("a wall clock jump back held the trial: %+v at %d", ended.Slot.Intent, ended.Slot.Version)
	}
	_, err := r.take(EditGateway{Expected: started.Slot.Version, Edit: KeepSlotExit()})
	wantRefusal(t, "a keep after the return", err, KindStale, RefusedStale)

	// An ordinary timed switch still runs on its wall-clock At, and carries no trial.
	if err := r.editGateway(SetSlotExit(domain.DirectExit(), time.Hour)); err != nil {
		t.Fatal(err)
	}
	if r.gatewayIntent().Trial() {
		t.Error("an hour's switch is a trial")
	}
	*mono += 2 * time.Hour
	r.settle()
	if r.gatewayIntent().Exit() != domain.DirectExit() {
		t.Error("an hour's switch ended on the monotonic clock")
	}
	r.clock = r.clock.Add(time.Hour)
	r.settle()
	if r.gatewayIntent().Exit() != domain.ServerExit("a") {
		t.Error("an hour's switch outlived its At")
	}
}

// Keep confirms the trial at its version, and the clock then ends nothing. A retry of the same write
// answers what it answered and doesn't start the clock again; another write at the version before is stale.
func TestAKeptTrialStaysAndARetryNeverRestartsIt(t *testing.T) {
	r, mono := trialRig(t)
	row, _ := r.c.gateway()
	try := EditGateway{Request: "try-1", Expected: row.Slot.Version, Edit: TrySlotExit(domain.ServerExit("b"))}
	first, err := r.take(try)
	if err != nil {
		t.Fatal(err)
	}
	clock := r.c.trial
	*mono += 4 * time.Minute
	again, err := r.take(try)
	if after, _ := r.c.gateway(); err != nil || again.Revision != first.Revision || r.c.trial != clock || after.Slot.Version != row.Slot.Version+1 {
		t.Fatalf("the retry: %+v, %v; clock %+v → %+v", again, err, clock, r.c.trial)
	}
	try.Request = "try-2"
	_, err = r.take(try)
	wantRefusal(t, "the same trial under a new key", err, KindStale, RefusedStale)
	*mono += time.Minute
	r.settle()
	if r.gatewayIntent().Trial() {
		t.Fatal("a retried trial outlived its first five minutes")
	}

	if err := r.editGateway(TrySlotExit(domain.ServerExit("b"))); err != nil {
		t.Fatal(err)
	}
	if err := r.editGateway(KeepSlotExit()); err != nil {
		t.Fatal(err)
	}
	*mono += time.Hour
	r.settle()
	if intent := r.gatewayIntent(); intent.Exit() != domain.ServerExit("b") || intent.Trial() {
		t.Fatalf("the kept trial: %+v", intent)
	}
	if err := r.editGateway(TrySlotExit(domain.ServerExit("a"))); err != nil {
		t.Fatal(err)
	}
	if err := r.editGateway(RevertSlotNow()); err != nil {
		t.Fatal(err)
	}
	if intent := r.gatewayIntent(); intent.Exit() != domain.ServerExit("b") || intent.Trial() {
		t.Fatalf("the reverted trial: %+v", intent)
	}
}

// A trial needs UniFi OS running through the exit and an Exit for good to try from that isn't the one
// it tries. While it runs, every other Exit write is refused, and a scope or turning the exit off isn't.
func TestATrialRefusesWhatConflictsWithIt(t *testing.T) {
	r, mono := trialRig(t)
	for _, status := range []hostInspection{{}, {hostUnits: hostUnits{core: true}}, {hostUnits: hostUnits{core: true}, placed: true, loaded: true}} {
		r.c.host = status
		wantRefusal(t, "OS "+status.osStatus(true), r.editGateway(TrySlotExit(domain.ServerExit("b"))), KindConflict, RefusedTrialConflict)
	}
	r.c.host = osRunsThrough
	wantRefusal(t, "the Exit it is on", r.editGateway(TrySlotExit(domain.ServerExit("a"))), KindConflict, RefusedTrialConflict)
	wantRefusal(t, "Block", r.editGateway(TrySlotExit(domain.BlockExit())), KindValidation, RefusedGatewayBlock)
	wantRefusal(t, "a server not there", r.editGateway(TrySlotExit(domain.ServerExit("zz"))), KindValidation, RefusedServerGone)

	if err := r.editGateway(SetSlotExit(domain.DirectExit(), time.Hour)); err != nil {
		t.Fatal(err)
	}
	wantRefusal(t, "on a timed switch", r.editGateway(TrySlotExit(domain.ServerExit("b"))), KindConflict, RefusedTrialConflict)
	if err := r.editGateway(RevertSlotNow()); err != nil {
		t.Fatal(err)
	}

	if err := r.editGateway(TrySlotExit(domain.ServerExit("b"))); err != nil {
		t.Fatal(err)
	}
	trial := r.gatewayIntent()
	for what, edit := range map[string]SlotEdit{"another trial": TrySlotExit(domain.DirectExit()), "a switch for good": SetSlotExit(domain.DirectExit(), 0),
		"a timed switch": SetSlotExit(domain.DirectExit(), time.Hour), "the trial's Exit for good": SetSlotExit(domain.ServerExit("b"), 0)} {
		wantRefusal(t, what, r.editGateway(edit), KindConflict, RefusedTrialConflict)
	}
	row, _ := r.c.gateway()
	_, err := r.take(PutGateway{Expected: row.Slot.Version, Enabled: true, Exit: ptr(domain.ServerExit("b"))})
	wantRefusal(t, "a PUT naming an Exit", err, KindConflict, RefusedTrialConflict)
	wantRefusal(t, "a VPN Client's trial", func() error {
		r.putSlot("eu", exitIntent(t, "EU", domain.ServerExit("a")))
		return r.edit("eu", TrySlotExit(domain.ServerExit("b")))
	}(), KindValidation, RefusedMalformed)

	if _, err := r.take(PutGateway{Expected: row.Slot.Version, Enabled: true, Scope: &domain.HostScope{Protect: true}}); err != nil {
		t.Fatal(err)
	}
	if after, _ := r.c.gateway(); after.Slot.Intent != trial || !after.Scope.Protect {
		t.Fatalf("a scope during the trial: %+v", after)
	}
	*mono += trialHold
	r.settle()
	if r.gatewayIntent().Exit() != domain.ServerExit("a") {
		t.Fatal("a scope change lost the trial's clock")
	}

	if err := r.editGateway(TrySlotExit(domain.ServerExit("b"))); err != nil {
		t.Fatal(err)
	}
	r.gatewayOff()
	if err := r.putGateway(domain.ServerExit("a"), domain.HostScope{}); err != nil {
		t.Fatal(err)
	}
	if r.gatewayIntent().Trial() {
		t.Error("on again kept the trial")
	}
}

// What a trial returns to stays in use: its group can't be deleted, and a server that leaves the group's
// feed meanwhile leaves the return on the group, which serves what is left.
func TestATrialsReturnIsInUse(t *testing.T) {
	r, mono := trialRig(t)
	row, _ := r.c.gateway()
	if _, err := r.take(EditGateway{Expected: row.Slot.Version, Edit: SetSlotExit(domain.GroupExit("g"), 0)}); err != nil {
		t.Fatal(err)
	}
	if err := r.editGateway(TrySlotExit(domain.DirectExit())); err != nil {
		t.Fatal(err)
	}
	group := r.c.world.groups["g"]
	_, err := r.take(DeleteGroup{Expected: domain.IntentRevision(group.Revision), ID: "g"})
	wantRefusal(t, "deleting the return's group", err, KindReferenced, RefusedInUse)
	r.leaves("a")
	*mono += trialHold
	r.settle()
	if r.gatewayIntent().Exit() != domain.GroupExit("g") || r.gatewayIntent().Trial() {
		t.Fatalf("the return: %+v", r.gatewayIntent())
	}
}

// Expiry restores an exit reference. A group can still use its other provider,
// but a pin cannot use a different member just because it still works.
func TestTrialWhenTheOriginalServerDisappears(t *testing.T) {
	for _, tc := range []struct {
		name string
		base domain.Exit
	}{
		{"independent providers", domain.GroupExit("management")},
		{"single server", domain.ServerExit("a")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := newRig(t, t.TempDir())
			r.c.evidence.epoch = "e1"
			r.seed(lineage(t, "a", "one", "DE", "a.example"), lineage(t, "b", "two", "NL", "b.example"))
			r.putPicked("management", "Management", "a", "b")
			if err := r.putGateway(tc.base, domain.HostScope{}); err != nil {
				t.Fatal(err)
			}
			r.c.host = osRunsThrough
			var elapsed time.Duration
			r.c.mono = func() time.Duration { return elapsed }
			r.frame(domain.WANUp, r.probe("a", domain.Succeeded, 10), r.probe("b", domain.Succeeded, 90))
			if r.server(hostSlotID) != "a" {
				t.Fatal("expected the original connection through A")
			}
			r.reportApplied(hostSlotID)
			if err := r.editGateway(TrySlotExit(domain.ServerExit("b"))); err != nil {
				t.Fatal(err)
			}
			r.settle()
			r.reportApplied(hostSlotID)
			r.leaves("a")
			elapsed = trialHold - time.Second
			r.clock = r.clock.Add(elapsed)
			r.frame(domain.WANUp, r.probe("b", domain.Succeeded, 10))
			if !r.gatewayIntent().Trial() || r.server(hostSlotID) != "b" {
				t.Fatal("the working trial must run to its deadline")
			}
			elapsed += time.Second
			r.clock = r.clock.Add(time.Second)
			r.settle()
			if got := r.gatewayIntent(); got.Trial() || got.Exit() != tc.base {
				t.Fatal("the trial did not restore the original selection")
			}
			// Allow the normal handover window to close.
			r.clock = r.clock.Add(time.Minute)
			r.frame(domain.WANUp, r.probe("b", domain.Succeeded, 10))
			target := r.targetOf(hostSlotID).Selection
			if tc.base == domain.ServerExit("a") {
				if !target.IsDirect() {
					t.Fatalf("wanted WAN for the missing pin, got %s", describe(target))
				}
			} else if server, ok := target.Server(); !ok || server.Lineage != "b" {
				t.Fatalf("wanted the surviving provider, got %s", describe(target))
			}
		})
	}
}

// A daemon that starts on a trial it didn't start returns it before its first view, and an editor
// holding the trial's version gets 412. An ordinary timed switch still runs to its At across a restart.
func TestATrialEndsWhenTheDaemonStarts(t *testing.T) {
	dir := t.TempDir()
	r := newRig(t, dir)
	r.seed(lineage(t, "a", "s", "DE", "a.example"), lineage(t, "b", "s", "DE", "b.example"))
	if err := r.putGateway(domain.ServerExit("a"), domain.HostScope{}); err != nil {
		t.Fatal(err)
	}
	r.c.host = osRunsThrough
	if err := r.editGateway(TrySlotExit(domain.ServerExit("b"))); err != nil {
		t.Fatal(err)
	}
	trial, _ := r.c.gateway()
	stored, err := encodeIntent(trial.Slot.Intent)
	if err != nil || !json.Valid(stored) || !trialStored(t, stored) {
		t.Fatalf("stored as %s, %v", stored, err)
	}
	r.close()
	open := func() *App {
		t.Helper()
		app, err := Open(context.Background(), Bootstrap{DataDir: dir, RunDir: dir + "/run", BasePath: DefaultBasePath, ClientDNS: "1.1.1.1",
			ProbeTargets: []TargetSpec{{URL: "https://target.example/", Status: 204}}, BaselineTargets: []TargetSpec{{URL: "http://target.example/", Status: 204}}})
		if err != nil {
			t.Fatal(err)
		}
		return app
	}
	if err := os.WriteFile(ProofPath(dir), []byte(harnessProof), 0o600); err != nil {
		t.Fatal(err)
	}
	app := open()
	view := app.Snapshot().Slots[0]
	if view.ID != hostSlotID || view.Exit != exitDTO(domain.ServerExit("a")) || view.Revert != nil || view.Version != trial.Slot.Version+1 {
		t.Fatalf("the first view: %+v", view)
	}
	_, err = app.control.accept(context.Background(), app.control.now(), EditGateway{Expected: trial.Slot.Version, Edit: KeepSlotExit()})
	wantRefusal(t, "a keep from before the start", err, KindStale, RefusedStale)

	ordinary := SetSlotExit(domain.ServerExit("b"), time.Hour)
	if _, err := app.control.accept(context.Background(), app.control.now(), EditGateway{Expected: view.Version, Edit: ordinary}); err != nil {
		t.Fatal(err)
	}
	app.Close()
	app = open()
	defer app.Close()
	if view := app.Snapshot().Slots[0]; view.Revert == nil || view.Revert.Trial || view.Exit != exitDTO(domain.ServerExit("b")) {
		t.Errorf("an hour's switch across a restart: %+v", view)
	}
}

func trialStored(t *testing.T, stored []byte) bool {
	t.Helper()
	var w struct {
		Revert struct {
			Trial bool `json:"trial"`
		} `json:"revert"`
	}
	return json.Unmarshal(stored, &w) == nil && w.Revert.Trial
}

// PATCH api/slots/gateway takes {"kind":"tryExit","exit":Exit} with exactly those keys, and its retry
// under the same key replays its answer without starting the clock again; a VPN Client's slot never takes one.
func TestTryExitOnTheWire(t *testing.T) {
	r, _ := gatewayRig(t)
	r.seed(lineage(t, "b", "s", "DE", "b.example"))
	gatewayAnswered(t, "on", r.write(http.MethodPut, "api/slots/gateway", "k1", creates, onBody))
	r.c.host = osRunsThrough
	wantAnswer(t, "a duration", r.write(http.MethodPatch, "api/slots/gateway", "k2", at(1), `{"kind":"tryExit","exit":{"kind":"server","server":"b"},"duration":"always"}`),
		http.StatusBadRequest, RefusedMalformed)
	wantAnswer(t, "no Exit", r.write(http.MethodPatch, "api/slots/gateway", "k3", at(1), `{"kind":"tryExit"}`), http.StatusBadRequest, RefusedMalformed)
	tried := gatewayAnswered(t, "a trial", r.write(http.MethodPatch, "api/slots/gateway", "k4", at(1), `{"kind":"tryExit","exit":{"kind":"server","server":"b"}}`))
	if tried.Revert == nil || !tried.Revert.Trial || tried.Exit.Server != "b" || tried.Revert.Exit.Server != "a" || tried.Version != 2 {
		t.Fatalf("a trial answered %+v", tried)
	}
	clock := r.c.trial
	retry := r.write(http.MethodPatch, "api/slots/gateway", "k4", at(1), `{"kind":"tryExit","exit":{"kind":"server","server":"b"}}`)
	if again := gatewayAnswered(t, "the retry", retry); again.Version != 2 || !again.Revert.At.Equal(tried.Revert.At) || r.c.trial != clock {
		t.Errorf("the retry answered %+v", again)
	}
	wantAnswer(t, "another", r.write(http.MethodPatch, "api/slots/gateway", "k5", at(2), `{"kind":"tryExit","exit":{"kind":"direct"}}`), http.StatusConflict, RefusedTrialConflict)
	kept := gatewayAnswered(t, "keep", r.write(http.MethodPatch, "api/slots/gateway", "k6", at(2), `{"kind":"keep"}`))
	if kept.Revert != nil || kept.Exit.Server != "b" {
		t.Errorf("keep answered %+v", kept)
	}

	r.putSlot("eu", exitIntent(t, "EU", domain.ServerExit("a")))
	version := r.c.state.slots["eu"].Slot.Version
	wantAnswer(t, "a VPN Client's trial", r.write(http.MethodPut, "api/slots/eu", "k7", at(version), `{"kind":"tryExit","exit":{"kind":"direct"}}`),
		http.StatusUnprocessableEntity, RefusedMalformed)
}
