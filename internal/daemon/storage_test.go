package daemon

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"sidegate/internal/catalogue"
	"sidegate/internal/domain"
	gateway "sidegate/internal/runtime"
)

// refuseWrites has state.db refuse every write, as a disk remounted read-only does, until allowed.
func (r *rig) refuseWrites(on bool) {
	r.t.Helper()
	mustExec(r.t, r.c.store.writer, fmt.Sprintf("PRAGMA query_only=%d", boolInt(on)))
}

// turn is settle on whatever disk there is.
func (r *rig) turn() {
	r.t.Helper()
	if err := r.c.settle(context.Background()); err != nil {
		r.t.Fatal(err)
	}
}

// wantStored fails unless memory holds what a start on state.db would.
func (r *rig) wantStored() {
	r.t.Helper()
	stored, world, err := r.c.store.recover(context.Background(), r.clock, r.c.timings)
	if err != nil {
		r.t.Fatal(err)
	}
	if stored.revision != r.c.state.revision || stored.catalogueRevision != r.c.state.catalogueRevision {
		r.t.Errorf("revisions %d/%d in memory, %d/%d stored", r.c.state.revision, r.c.state.catalogueRevision, stored.revision, stored.catalogueRevision)
	}
	if a, b := len(world.catalogue.All()), len(r.c.world.catalogue.All()); a != b {
		r.t.Errorf("%d servers in memory, %d stored", b, a)
	}
	for id, row := range r.c.state.slots {
		was := stored.slots[id]
		if row.Selection != was.Selection || row.LastServed != was.LastServed || row.Slot.Version != was.Slot.Version || row.Slot.Allocation.NetworkID != was.Slot.Allocation.NetworkID {
			r.t.Errorf("slot %s is %+v in memory, %+v stored", id, row, was)
		}
	}
	for o, m := range r.c.state.owners {
		if !sameDurable(m, stored.owners[o]) {
			r.t.Errorf("owner %s is %+v in memory, %+v stored", o, m, stored.owners[o])
		}
	}
	if !maps.EqualFunc(stored.pending, r.c.state.pending, func(a, b domain.Switch) bool { return a.ID == b.ID && (a.AppliedAt == nil) == (b.AppliedAt == nil) }) {
		r.t.Errorf("pending %v in memory, %v stored", r.c.state.pending, stored.pending)
	}
}

func (r *rig) wantFault(kind StorageFault) {
	r.t.Helper()
	switch shown := r.app.Snapshot().StorageFault; {
	case kind == "" && (shown != nil || r.c.fault != nil):
		r.t.Fatalf("the view shows storage fault %+v", shown)
	case kind != "" && (shown == nil || shown.Kind != kind || shown.Since.IsZero()):
		r.t.Fatalf("the view shows storage fault %+v, want %s", shown, kind)
	}
}

// A disk that turns read-only costs the changes and nothing else: the daemon runs on, its plan stays, memory
// stays at the last commit, and once the disk takes writes again what waited is decided and lands.
func TestADiskThatTakesNoWriteKeepsTheDaemonOnItsLastCommit(t *testing.T) {
	ctx := context.Background()
	r := newRig(t, t.TempDir())
	electA(t, r)
	r.settle()
	first := r.write(http.MethodPut, "api/slots/eu", "before", at(r.c.state.slots["eu"].Slot.Version), `{"kind":"rename","name":"Home"}`)
	if first.status != http.StatusOK {
		t.Fatalf("the edit before the fault answered %d %s", first.status, first.body)
	}
	served, records := r.desired(), r.c.evidence.book.snapshot()

	// The failover's own commit is the one the disk refuses first.
	r.frame(domain.WANUp, r.probe("b", domain.Succeeded, 20), r.probe("a", domain.Failed, 0))
	r.refuseWrites(true)
	for range 2 {
		if c := r.memory("eu").Campaign; c != nil {
			failed, passed := r.probe("a", domain.Failed, 0), r.probe("b", domain.Succeeded, 20)
			failed.Campaign, failed.Round, passed.Campaign, passed.Round = c.ID, c.Round, c.ID, c.Round
			r.wan.Observe(domain.WANUp, r.clock, r.clock)
			r.c.ingest(signalFrame{Signals: []domain.Signal{failed, passed}, WAN: r.wan})
		}
		r.turn()
	}
	if r.c.fault == nil {
		t.Fatal("no write was refused, so this test proves nothing")
	}
	r.wantFault(storageReadOnly)
	if got := r.server("eu"); got != "a" {
		t.Fatalf("a move the disk refused took the slot to %v", got)
	}
	if got := r.desired(); !samePlan(got, served) {
		t.Errorf("the plan changed with nothing committed:\n%+v\nwant\n%+v", got.Slots(), served.Slots())
	}
	if a := r.c.evidence.book.records["a"]; len(a.Outages) != len(records["a"].Outages) {
		t.Errorf("a move that never landed left its charge: %+v", a.Outages)
	}
	r.wantStored()

	// Nothing else that writes stops the daemon either.
	if err := r.c.applyReport(ctx, gateway.Report{Topology: gateway.Topology{Epoch: "e1"}, Slots: []gateway.SlotReport{{Slot: "eu", Phase: gateway.Ready, Applied: domain.Serving(r.ref("b"))}}}); err != nil {
		t.Error(err)
	}
	if err := r.c.applyRefresh(ctx, catalogue.Refresh{Basis: catalogue.Basis{Source: "good", Revision: 1}}); err != nil {
		t.Error(err)
	}
	r.c.lastTrim, r.c.recordsAt, r.c.store.owes = time.Time{}, r.clock.Add(-2*recordFlushEvery), vacuumOwed
	r.turn()
	r.c.store.owes = nothingOwed
	r.wantStored()

	// A change is refused by the storage's name. A replay and a refusal need no write, and are answered.
	version := at(r.c.state.slots["eu"].Slot.Version)
	wantReason(t, "a change", answerOfPage(r.write(http.MethodPut, "api/slots/eu", "during", version, `{"kind":"rename","name":"Away"}`)), http.StatusServiceUnavailable, RefusedStorage)
	if again := r.write(http.MethodPut, "api/slots/eu", "before", at(r.c.state.slots["eu"].Slot.Version-1), `{"kind":"rename","name":"Home"}`); again.status != http.StatusOK || again.body != first.body {
		t.Errorf("a replay answered %d %s, want %s", again.status, again.body, first.body)
	}
	wantReason(t, "a malformed change", answerOfPage(r.write(http.MethodPut, "api/slots/eu", "bad", version, `{"kind":"nonsense"}`)), http.StatusBadRequest, RefusedMalformed)
	r.wantStored()

	// Still refused at the next try, and over at the one after the disk is back.
	r.clock = r.clock.Add(storageRetryEvery)
	r.turn()
	r.wantFault(storageReadOnly)
	r.refuseWrites(false)
	r.turn()
	r.wantFault(storageReadOnly)
	r.clock = r.clock.Add(storageRetryEvery)
	r.turn()
	r.wantFault("")
	if got := r.server("eu"); got != "b" {
		t.Fatalf("with the disk back the slot is on %v, want the server that passed", got)
	}
	r.wantStored()
	if a := r.write(http.MethodPut, "api/slots/eu", "during", at(r.c.state.slots["eu"].Slot.Version), `{"kind":"rename","name":"Away"}`); a.status != http.StatusOK {
		t.Errorf("a resend once the disk is back answered %d %s", a.status, a.body)
	}
}

func answerOfPage(a pageAnswer) answer { return answer{status: a.status, body: a.body} }

// A command whose own commit landed is answered, though the disk refused the move it asks for. The move
// lands once the disk is back.
func TestACommandLandsWithoutItsMove(t *testing.T) {
	r := newRig(t, t.TempDir())
	electA(t, r)
	r.settle()
	mustExec(t, r.c.store.writer, `CREATE TRIGGER fail_move BEFORE INSERT ON switch_events BEGIN SELECT RAISE(ABORT,'the move fails'); END`)
	a := r.write(http.MethodPut, "api/slots/eu", "edit", at(r.c.state.slots["eu"].Slot.Version), `{"kind":"setExit","exit":{"kind":"direct"},"duration":"always"}`)
	if a.status != http.StatusOK || a.revision != fmt.Sprint(r.c.state.revision) {
		t.Fatalf("the edit answered %d at %s: %s", a.status, a.revision, a.body)
	}
	if a.view.Revision != r.c.state.revision || a.view.Slots[0].Exit.Kind != "direct" {
		t.Errorf("the view at the answer: revision %d, %+v", a.view.Revision, a.view.Slots[0].Exit)
	}
	r.wantFault(storageFailing)
	if got := r.server("eu"); got != "a" {
		t.Errorf("the slot left %v with no commit", got)
	}
	r.wantStored()
	mustExec(t, r.c.store.writer, `DROP TRIGGER fail_move`)
	r.clock = r.clock.Add(storageRetryEvery)
	r.settle()
	if got := r.c.state.slots["eu"].Selection; !got.IsDirect() {
		t.Errorf("with the disk back the slot is on %v", got)
	}
}

func TestAFullDiskIsNamed(t *testing.T) {
	r := newRig(t, t.TempDir())
	electA(t, r)
	r.settle()
	var pages int
	if err := r.c.store.writer.QueryRow("PRAGMA page_count").Scan(&pages); err != nil {
		t.Fatal(err)
	}
	mustExec(t, r.c.store.writer, fmt.Sprintf("PRAGMA max_page_count=%d", pages))
	big := transaction{Secrets: map[domain.SecretRef]domain.Secret{"big": domain.NewSecret(string(make([]byte, 1<<20)))}}
	if landed, err := r.c.land(context.Background(), big); landed || err != nil {
		t.Fatalf("a write past the disk's room landed=%t: %v", landed, err)
	}
	r.turn()
	r.wantFault(storageFull)
}

// touch has to reach the disk, or a fault would end on a disk that still takes nothing.
func TestTouchWritesTheDisk(t *testing.T) {
	r := newRig(t, t.TempDir())
	mustExec(t, r.c.store.writer, "PRAGMA wal_checkpoint(TRUNCATE)")
	size := func() int64 {
		info, err := os.Stat(StatePath(r.dir) + "-wal")
		if err != nil {
			t.Fatal(err)
		}
		return info.Size()
	}
	if n := size(); n != 0 {
		t.Fatalf("the WAL holds %d bytes after a checkpoint", n)
	}
	if err := r.c.store.touch(context.Background()); err != nil {
		t.Fatal(err)
	}
	if size() == 0 {
		t.Error("touch left the WAL empty")
	}
	if v := schemaVersion(t, r.c.store.writer); v != stateSchemaVersion {
		t.Errorf("touch left schema version %d", v)
	}
}

func TestStorageFaultsAreNamedByWhatTheDiskSays(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(lockPath(dir), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		err     error
		kind    StorageFault
		refused bool
	}{
		{&os.PathError{Op: "open", Path: "state.db", Err: syscall.ENOSPC}, storageFull, true},
		{fmt.Errorf("metrics.db: %w", syscall.EDQUOT), storageFull, true},
		{syscall.EIO, storageFailing, true},
		{errors.New("schema version 99, this build reads 28"), storageFailing, false},
	} {
		if got := storageFaultOf(dir, c.err); got != c.kind || diskRefused(c.err) != c.refused {
			t.Errorf("%v is %s, refused=%t, want %s, refused=%t", c.err, got, diskRefused(c.err), c.kind, c.refused)
		}
	}
	unprivileged(t)
	if err := os.Chmod(lockPath(dir), 0o400); err != nil {
		t.Fatal(err)
	}
	if got := storageFaultOf(dir, syscall.EIO); got != storageReadOnly {
		t.Errorf("an I/O error on a data dir that takes no write is %s", got)
	}
}

// unprivileged skips a test that takes a file's write permission away, which root doesn't need.
func unprivileged(t *testing.T) {
	t.Helper()
	if os.Geteuid() == 0 {
		t.Skip("root writes whatever a file's mode says")
	}
}

// freeze makes a directory and its files read-only, and returns what undoes it.
func freeze(t *testing.T, dir string) (thaw func()) {
	t.Helper()
	unprivileged(t)
	mode := func(file, directory os.FileMode) {
		files, err := filepath.Glob(filepath.Join(dir, "*"))
		if err != nil {
			t.Fatal(err)
		}
		os.Chmod(dir, 0o700)
		for _, f := range files {
			if err := os.Chmod(f, file); err != nil {
				t.Fatal(err)
			}
		}
		if err := os.Chmod(dir, directory); err != nil {
			t.Fatal(err)
		}
	}
	mode(0o400, 0o500)
	thaw = func() { mode(0o600, 0o700) }
	t.Cleanup(thaw)
	return thaw
}

// A start on a disk that takes no write serves the last commit, the WAL's included, from the run dir. It
// refuses every change, and ends once the disk is back, so the next start is on it.
func TestAStartOnAReadOnlyDiskServesTheLastCommit(t *testing.T) {
	ctx := context.Background()
	r := newRig(t, t.TempDir())
	electA(t, r)
	r.settle()
	want := r.desired()

	// The daemon was killed: its last commits are in the WAL alone.
	dir := t.TempDir()
	for _, suffix := range []string{"", "-wal"} {
		if err := copyFile(StatePath(r.dir)+suffix, StatePath(dir)+suffix); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(lockPath(dir), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	thaw := freeze(t, dir)

	b := Bootstrap{DataDir: dir, RunDir: t.TempDir(), ClientDNS: testClientDNS,
		ProbeTargets: []TargetSpec{{URL: "http://target.example/"}}, BaselineTargets: []TargetSpec{{URL: "http://target.example/", Status: 204}}}
	app, err := Open(ctx, b)
	if err != nil {
		t.Fatal(err)
	}
	c := app.control
	c.goals, c.plans = make(chan gateway.Plan, 1), make(chan observationPlan, 1)
	if fault := app.Snapshot().StorageFault; fault == nil || fault.Kind != storageReadOnly {
		t.Fatalf("the first view shows storage fault %+v", fault)
	}
	if err := c.settle(ctx); err != nil {
		t.Fatal(err)
	}
	if got := <-c.goals; !samePlan(got, want) {
		t.Fatalf("the plan off a read-only disk:\n%+v\nwant\n%+v", got.Slots(), want.Slots())
	}
	var refusal *CommandError
	if _, err := c.accept(ctx, c.now(), PutSettings{RetentionDays: 7}); !asCommand(err, &refusal) || refusal.Reason != RefusedStorage {
		t.Errorf("a change was not refused by the storage: %v", err)
	}
	if other, err := Open(ctx, b); err == nil {
		other.Close()
		t.Error("a second daemon started on a read-only data dir")
	}

	// Still read-only at the next check, then back.
	now := time.Now()
	c.now = func() time.Time { return now }
	for range 2 {
		now = now.Add(standbyCheckEvery)
		if err := c.settle(ctx); err != nil {
			t.Fatal(err)
		}
	}
	thaw()
	now = now.Add(standbyCheckEvery)
	if err := c.settle(ctx); !errors.Is(err, errStorageBack) {
		t.Fatalf("with the disk back the turn ended %v", err)
	}
	if err := app.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(standbyDir(b.RunDir)); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("the copies outlived their daemon: %v", err)
	}
	app, err = Open(ctx, b)
	if err != nil {
		t.Fatal(err)
	}
	defer app.Close()
	if view := app.Snapshot(); view.StorageFault != nil || len(view.Slots) != 1 || app.standby {
		t.Errorf("the start after shows %+v and %d slots", view.StorageFault, len(view.Slots))
	}
}

// A file only a newer release reads stays fatal, whatever the disk does.
func TestAStandbyIsNotForAFileThisBuildCantRead(t *testing.T) {
	r := newRig(t, t.TempDir())
	mustExec(t, r.c.store.writer, fmt.Sprintf("PRAGMA user_version=%d", stateSchemaVersion+1))
	r.close()
	b := Bootstrap{DataDir: r.dir, RunDir: t.TempDir(),
		ProbeTargets: []TargetSpec{{URL: "http://target.example/"}}, BaselineTargets: []TargetSpec{{URL: "http://target.example/", Status: 204}}}
	if app, err := Open(context.Background(), b); err == nil {
		app.Close()
		t.Fatal("opened a newer release's file")
	}
	if _, err := os.Stat(standbyDir(b.RunDir)); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("a file this build can't read was copied: %v", err)
	}
}
