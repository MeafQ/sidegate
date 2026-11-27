package daemon

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	gateway "sidegate/internal/runtime"
)

// writeMark gives state.db a mark, as a daemon writes it: on a file whose WAL the next open reads.
func (r *installRig) writeMark(value int) {
	r.t.Helper()
	st, q, err := openStore(context.Background(), r.data)
	if err != nil {
		r.t.Fatal(err)
	}
	defer q.close()
	defer st.close()
	mustExec(r.t, st.writer, `INSERT INTO meta VALUES('mark',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`, value)
}

func (r *installRig) mark() int {
	r.t.Helper()
	st, q, err := openStore(context.Background(), r.data)
	if err != nil {
		r.t.Fatal(err)
	}
	defer q.close()
	defer st.close()
	var value int
	if err := st.writer.QueryRow(`SELECT value FROM meta WHERE key='mark'`).Scan(&value); err != nil {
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
	one := currentRelease(r.data)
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
	one := currentRelease(r.data)
	r.writeMark(1)
	request := r.request(Upgrade, r.release("broken"))
	r.cutAfter(request, "restart "+daemonUnitName)
	r.writeMark(2)

	if out, err := r.recover(); err != nil {
		t.Fatalf("recover while the candidate's daemon runs: %v\n%s", err, out)
	}
	if got := currentRelease(r.data); got != one {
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
			b, err := LoadBootstrap(r.data)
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

// oldRuleLists counts what a state.db an older release left holds of its rule lists, and the schema
// it is at. It reads the file without migrating it.
func oldRuleLists(t *testing.T, dataDir string) (version, lists int) {
	t.Helper()
	db, err := openState(statePath(dataDir), "mode=ro")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	version = schemaVersion(t, db)
	var exists bool
	if err := db.QueryRow(`SELECT EXISTS (SELECT 1 FROM sqlite_schema WHERE name='rule_lists' AND sql LIKE '%body%')`).Scan(&exists); err != nil {
		t.Fatal(err)
	}
	if exists {
		if err := db.QueryRow(`SELECT count(*) FROM rule_lists`).Scan(&lists); err != nil {
			t.Fatal(err)
		}
	}
	return version, lists
}

// An upgrade's plan reads state.db without migrating it, so a preview leaves the file as it was and the
// copy the switch keeps is the one the release it replaces left: a rollback gives that release back its
// schema and its rule lists.
func TestAnUpgradeKeepsTheStateAnOlderReleaseLeft(t *testing.T) {
	r := newInstallRig(t)
	r.mustRun(r.request(Install, r.release("one")))
	one := currentRelease(r.data)
	units := r.earlierUnits()
	r.runCore()

	old, err := os.ReadFile(statePath(v15State(t, oldList("streaming", "list/streaming/url/abcd", 2)...)))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(statePath(r.data), old, 0o600); err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(statePath(r.data))
	if err != nil {
		t.Fatal(err)
	}

	plan, err := PlanLifecycle(context.Background(), r.request(Upgrade, r.release("broken")))
	if err != nil {
		t.Fatal(err)
	}
	if after, err := os.ReadFile(statePath(r.data)); err != nil || !bytes.Equal(before, after) {
		t.Fatalf("planning the upgrade changed state.db: %v", err)
	}
	if version, lists := oldRuleLists(t, r.data); version != upgradableVersion || lists != 1 {
		t.Fatalf("after the plan: version %d, %d rule lists, want %d and 1", version, lists, upgradableVersion)
	}

	// The candidate's daemon upgrades state.db once it starts, as a boot of this release does.
	at := stepAt(t, plan, "restart "+daemonUnitName)
	starts := plan.steps[at].do
	plan.steps[at].do = func(ctx context.Context) error {
		if err := starts(ctx); err != nil {
			return err
		}
		newRig(t, r.data).close()
		if version, lists := oldRuleLists(t, r.data); version != stateSchemaVersion || lists != 0 {
			t.Errorf("the candidate's daemon left version %d and %d old rule lists, want it to upgrade them", version, lists)
		}
		return nil
	}
	err = applyLifecycle(context.Background(), plan, &strings.Builder{})
	if err == nil || !strings.Contains(err.Error(), "Release "+one+" is back and answers") {
		t.Fatalf("upgrade to a daemon that doesn't answer: %v", err)
	}
	r.wantReleaseBack(one, units)
	if version, lists := oldRuleLists(t, r.data); version != upgradableVersion || lists != 1 {
		t.Errorf("release %s is back on version %d with %d rule lists, want %d and 1", one, version, lists, upgradableVersion)
	}
}
