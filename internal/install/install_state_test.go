package install

import (
	"bytes"
	"context"
	"database/sql"
	"os"
	"path/filepath"
	"strings"
	"testing"

	_ "modernc.org/sqlite"

	"sidegate/internal/daemon"
	"sidegate/internal/lifecycle"

	gateway "sidegate/internal/runtime"
)

// state opens state.db as a daemon does, in WAL mode. What a release keeps in it is internal/daemon's: here
// it holds only what the tests mark.
func (r *installRig) state(dataDir string) *sql.DB {
	r.t.Helper()
	db, err := sql.Open("sqlite", "file:"+daemon.StatePath(dataDir)+"?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)")
	if err != nil {
		r.t.Fatal(err)
	}
	if _, err := db.Exec(`CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value)`); err != nil {
		r.t.Fatal(err)
	}
	return db
}

// writeMark gives state.db a mark, as a daemon writes it.
func (r *installRig) writeMark(value int) {
	r.t.Helper()
	db := r.state(r.data)
	defer db.Close()
	if _, err := db.Exec(`INSERT INTO meta VALUES('mark',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, value); err != nil {
		r.t.Fatal(err)
	}
}

func (r *installRig) mark() int {
	r.t.Helper()
	db := r.state(r.data)
	defer db.Close()
	var value int
	if err := db.QueryRow(`SELECT value FROM meta WHERE key='mark'`).Scan(&value); err != nil {
		r.t.Fatal(err)
	}
	return value
}

// migrating is the upgrade's plan, with its candidate's daemon rewriting state.db once it starts, as a
// release that migrates the file does.
func (r *installRig) migrating(bundle string) LifecyclePlan {
	r.t.Helper()
	plan, err := PlanLifecycle(context.Background(), r.request(Upgrade, bundle))
	if err != nil {
		r.t.Fatal(err)
	}
	at := stepAt(r.t, plan, "restart "+daemonUnitName)
	starts := plan.steps[at].do
	plan.steps[at].do = func(ctx context.Context) error {
		if err := starts(ctx); err != nil {
			return err
		}
		r.writeMark(2)
		return nil
	}
	return plan
}

// An upgrade whose daemon migrated state.db and then didn't answer gives the release it puts back the
// file that release left, and one that lands keeps what its daemon wrote.
func TestARollbackPutsBackTheStateItsReleaseLeft(t *testing.T) {
	r := newInstallRig(t)
	r.mustRun(r.request(Install, r.release("one")))
	one := lifecycle.CurrentRelease(r.data)
	units := r.earlierUnits()
	r.writeMark(1)

	err := applyLifecycle(context.Background(), r.migrating(r.release("broken")), &strings.Builder{})
	if err == nil || !strings.Contains(err.Error(), "Release "+one+" is back and answers") {
		t.Fatalf("upgrade to a daemon that doesn't answer: %v", err)
	}
	r.wantReleaseBack(one, units)
	if got := r.mark(); got != 1 {
		t.Errorf("release %s is back on state.db marked %d, want the 1 it left", one, got)
	}
	if !r.journalGone() {
		t.Error("the journal and its copy of state.db outlived the rollback")
	}

	if err := applyLifecycle(context.Background(), r.migrating(r.release("two")), &strings.Builder{}); err != nil {
		t.Fatal(err)
	}
	if got := r.mark(); got != 2 {
		t.Errorf("the release that landed has state.db marked %d, want the 2 its daemon wrote", got)
	}
	if !r.journalGone() {
		t.Error("the journal and its copy of state.db outlived the upgrade")
	}
}

// A switch cut short after its daemon migrated state.db goes back with the file the put-back release
// left, but only while no daemon holds it: one that runs leaves it to the recovery before its next start.
func TestRecoverPutsBackTheStateItsReleaseLeft(t *testing.T) {
	r := newInstallRig(t)
	r.mustRun(r.request(Install, r.release("one")))
	one := lifecycle.CurrentRelease(r.data)
	r.writeMark(1)
	request := r.request(Upgrade, r.release("broken"))
	r.cutAfter(request, "restart "+daemonUnitName)
	r.writeMark(2)

	if out, err := r.recover(); err != nil {
		t.Fatalf("recover while the candidate's daemon runs: %v\n%s", err, out)
	}
	if got := lifecycle.CurrentRelease(r.data); got != one {
		t.Fatalf("release %s is current, want %s back", got, one)
	}
	if got := r.mark(); got != 2 {
		t.Errorf("recover replaced state.db under a daemon that runs: marked %d", got)
	}
	if _, err := os.Stat(journalState(r.data)); err != nil {
		t.Fatalf("the copy of state.db went before it was put back: %v", err)
	}

	os.Remove(r.daemonRuns())
	if out, err := r.recover(); err != nil {
		t.Fatalf("recover before the put-back release's start: %v\n%s", err, out)
	}
	if got := r.mark(); got != 1 {
		t.Errorf("release %s starts on state.db marked %d, want the 1 it left", one, got)
	}
	if _, err := os.Stat(journalState(r.data)); !os.IsNotExist(err) {
		t.Errorf("the copy of state.db is still owed after it was put back: %v", err)
	}
	r.writeMark(3)
	if out, err := r.recover(); err != nil || r.mark() != 3 {
		t.Errorf("a later start put state.db back again: %v\n%s", err, out)
	}
}

// An upgrade that keeps the core restarts it all the same when an older unit started it without the
// environment the core unit gives it now, and its plan says so. One started with it keeps running.
func TestAnUpgradeRestartsACoreAnOlderUnitStarted(t *testing.T) {
	for _, stale := range []bool{true, false} {
		t.Run(map[bool]string{true: "stale", false: "current"}[stale], func(t *testing.T) {
			r := newInstallRig(t)
			r.mustRun(r.request(Install, r.release("one")))
			r.runCore()
			b, err := daemon.LoadBootstrap(r.data)
			if err != nil {
				t.Fatal(err)
			}
			environ := "PATH=/usr/bin\x00"
			if !stale {
				environ += gateway.CoreAssetEnv(b.RunDir) + "\x00"
			}
			if err := os.WriteFile(filepath.Join(r.root, "proc", "4242", "environ"), []byte(environ), 0o644); err != nil {
				t.Fatal(err)
			}
			r.clearCalls()

			plan, out := r.mustRun(r.request(Upgrade, r.release("two")))
			if plan.RestartsCore != stale {
				t.Errorf("the plan restarts the core %v, want %v", plan.RestartsCore, stale)
			}
			if restarted := strings.Contains(r.callLog(), "try-restart "+gateway.CoreUnitName); restarted != stale {
				t.Errorf("the core restarted %v, want %v:\n%s\n%s", restarted, stale, r.callLog(), out)
			}
			if stale {
				inOrder(t, r.callLog(), "systemctl daemon-reload", "systemctl restart sidegated.service", "systemctl try-restart "+gateway.CoreUnitName)
			}
		})
	}
}

// schema is the version state.db is at, and how many rows its table of lists holds.
func (r *installRig) schema() (version, lists int) {
	r.t.Helper()
	db := r.state(r.data)
	defer db.Close()
	if err := db.QueryRow(`PRAGMA user_version`).Scan(&version); err != nil {
		r.t.Fatal(err)
	}
	if err := db.QueryRow(`SELECT count(*) FROM meta WHERE key LIKE 'list/%'`).Scan(&lists); err != nil {
		r.t.Fatal(err)
	}
	return version, lists
}

// An upgrade's plan reads state.db without changing it, so a preview leaves the file as it was and the
// copy the switch keeps is the one the release it replaces left: a rollback gives that release back its
// schema and its lists, whatever the candidate's daemon migrated. What a plan reads of the file is
// internal/daemon's CoreNeeded, which reads a copy.
func TestAnUpgradeKeepsTheStateAnOlderReleaseLeft(t *testing.T) {
	r := newInstallRig(t)
	r.mustRun(r.request(Install, r.release("one")))
	one := lifecycle.CurrentRelease(r.data)
	units := r.earlierUnits()
	r.runCore()

	db := r.state(r.data)
	for _, q := range []string{`PRAGMA user_version = 16`, `INSERT INTO meta VALUES('list/streaming', 'abcd')`} {
		if _, err := db.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	db.Close()
	before, err := os.ReadFile(daemon.StatePath(r.data))
	if err != nil {
		t.Fatal(err)
	}

	request := r.request(Upgrade, r.release("broken"))
	request.coreNeeded = daemon.CoreNeeded
	plan, err := PlanLifecycle(context.Background(), request)
	if err != nil {
		t.Fatal(err)
	}
	if after, err := os.ReadFile(daemon.StatePath(r.data)); err != nil || !bytes.Equal(before, after) {
		t.Fatalf("planning the upgrade changed state.db: %v", err)
	}

	// The candidate's daemon migrates state.db once it starts.
	at := stepAt(t, plan, "restart "+daemonUnitName)
	starts := plan.steps[at].do
	plan.steps[at].do = func(ctx context.Context) error {
		if err := starts(ctx); err != nil {
			return err
		}
		db := r.state(r.data)
		defer db.Close()
		for _, q := range []string{`PRAGMA user_version = 17`, `DELETE FROM meta WHERE key LIKE 'list/%'`} {
			if _, err := db.Exec(q); err != nil {
				return err
			}
		}
		return nil
	}
	err = applyLifecycle(context.Background(), plan, &strings.Builder{})
	if err == nil || !strings.Contains(err.Error(), "Release "+one+" is back and answers") {
		t.Fatalf("upgrade to a daemon that doesn't answer: %v", err)
	}
	r.wantReleaseBack(one, units)
	if version, lists := r.schema(); version != 16 || lists != 1 {
		t.Errorf("release %s is back on version %d with %d lists, want 16 and 1", one, version, lists)
	}
}
