package install

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"sidegate/internal/daemon"
	gateway "sidegate/internal/runtime"
)

// C19: the switch keeps state.db as the release it replaces left it before current names the candidate.
// A start systemd had pending that lands once current moves runs the candidate, which migrates the file,
// and the copy a rollback gives back must be the one from before.
func TestTheSwitchKeepsTheStateBeforeItSelectsTheCandidate(t *testing.T) {
	r := newInstallRig(t)
	r.mustRun(r.request(Install, r.release("one")))
	one := daemon.CurrentRelease(r.data)
	r.writeMark(1)
	plan, err := PlanLifecycle(context.Background(), r.request(Upgrade, r.release("broken")))
	if err != nil {
		t.Fatal(err)
	}
	at := stepAt(t, plan, "make release")
	selects := plan.steps[at].do
	plan.steps[at].do = func(ctx context.Context) error {
		if _, err := os.Stat(journalState(r.data)); err != nil {
			t.Errorf("current moves before the copy of state.db is kept: %v", err)
		}
		if r.runningDaemon() != "" {
			t.Errorf("current moves while %s runs", r.runningDaemon())
		}
		if err := selects(ctx); err != nil {
			return err
		}
		r.writeMark(2)
		return nil
	}
	err = applyLifecycle(context.Background(), plan, &strings.Builder{})
	if err == nil || !strings.Contains(err.Error(), "Release "+one+" is back and answers") {
		t.Fatalf("upgrade to a daemon that doesn't answer: %v", err)
	}
	if got := r.mark(); got != 1 {
		t.Errorf("release %s is back on state.db marked %d, want the 1 it left", one, got)
	}
}

// answeredSwitch is an upgrade from one to two whose candidate answered, and that a kill or a failed
// write left before it kept the release: its record still says switching.
func (r *installRig) answeredSwitch() (one, two string) {
	r.t.Helper()
	r.mustRun(r.request(Install, r.release("one")))
	one = daemon.CurrentRelease(r.data)
	r.writeMark(1)
	request := r.request(Upgrade, r.release("two"))
	request.Outcome = r.outcomeFile()
	r.cutAfter(request, "restart the core onto core")
	two = daemon.CurrentRelease(r.data)
	if two == one || r.journalGone() {
		r.t.Fatalf("setup: current %s, journal gone %v", two, r.journalGone())
	}
	return one, two
}

// C20: once the candidate's daemon answers it keeps its own switch, so a later start never puts the
// release or state.db back over what was written under it.
func TestAnAnsweredSwitchIsKeptByTheReleaseThatAnswers(t *testing.T) {
	for _, how := range []string{"killed after the answer", "keep step fails"} {
		t.Run(how, func(t *testing.T) {
			r := newInstallRig(t)
			r.mustRun(r.request(Install, r.release("one")))
			r.writeMark(1)
			request := r.request(Upgrade, r.release("two"))
			request.Outcome = r.outcomeFile()
			switch how {
			case "killed after the answer":
				r.cutAfter(request, "restart the core onto core")
			case "keep step fails":
				plan, err := PlanLifecycle(context.Background(), request)
				if err != nil {
					t.Fatal(err)
				}
				keep := stepAt(t, plan, "keep release")
				for _, s := range plan.steps[:keep] {
					if err := s.do(context.Background()); err != nil {
						t.Fatal(err)
					}
				}
				os.Chmod(journalDir(r.data), 0o500)
				err = applyLifecycle(context.Background(), LifecyclePlan{Action: Upgrade, Release: plan.Release, steps: plan.steps[keep:], rollback: plan.rollback}, &bytes.Buffer{})
				os.Chmod(journalDir(r.data), 0o700)
				if outcomeOf(err) != outcomeLandedWithError {
					t.Fatalf("want landedWithError, got %v", err)
				}
			}
			two := daemon.CurrentRelease(r.data)
			running := two
			if err := confirmPutBack(r.data, r.lockPath(), &running); err != nil {
				t.Fatal(err)
			}
			if !r.journalGone() {
				t.Fatal("the release that answers left its switch open")
			}
			if ended := r.readOutcome(); ended.Outcome != outcomeLanded {
				t.Errorf("the kept switch said %+v", ended)
			}
			r.writeMark(7)
			os.Remove(r.daemonRuns())
			if out, err := r.recover(); err != nil {
				t.Fatalf("recover: %v\n%s", err, out)
			}
			if got := daemon.CurrentRelease(r.data); got != two || r.mark() != 7 {
				t.Errorf("a later start left release %s on state.db marked %d, want %s on 7", got, r.mark(), two)
			}
		})
	}
}

// C20: a candidate that answered while something else held the lock leaves word of it, and the next
// start keeps the switch instead of putting state.db back over what was written since.
func TestAnAnsweredSwitchIsNeverPutBack(t *testing.T) {
	r := newInstallRig(t)
	_, two := r.answeredSwitch()
	lock := r.holdLock()
	running := two
	if err := confirmPutBack(r.data, r.lockPath(), &running); err == nil {
		t.Fatal("the confirm passed under a lock held elsewhere")
	}
	if err := daemon.DropLifecycle(lock, r.lockPath()); err != nil {
		t.Fatal(err)
	}
	r.writeMark(7)
	os.Remove(r.daemonRuns())
	if out, err := r.recover(); err != nil {
		t.Fatalf("recover: %v\n%s", err, out)
	}
	if got := daemon.CurrentRelease(r.data); got != two || r.mark() != 7 {
		t.Errorf("a later start left release %s on state.db marked %d, want %s on 7", got, r.mark(), two)
	}
	if !r.journalGone() {
		t.Error("the kept switch's journal stayed")
	}
	if ended := r.readOutcome(); ended.Outcome != outcomeLanded {
		t.Errorf("the kept switch said %+v", ended)
	}
}

// C20: an upgrade over a switch whose candidate answered starts from that release, so its rollback puts
// back the release that answered last, with what was written under it.
func TestAnUpgradeOverAnAnsweredSwitchGoesBackToTheReleaseThatAnswered(t *testing.T) {
	r := newInstallRig(t)
	_, two := r.answeredSwitch()
	lock := r.holdLock()
	running := two
	confirmPutBack(r.data, r.lockPath(), &running)
	if err := daemon.DropLifecycle(lock, r.lockPath()); err != nil {
		t.Fatal(err)
	}
	r.writeMark(7)
	if _, out, err := r.run(r.request(Upgrade, r.release("broken"))); outcomeOf(err) != outcomeRolledBack {
		t.Fatalf("an upgrade that doesn't answer: %v\n%s", err, out)
	}
	if got := daemon.CurrentRelease(r.data); got != two || r.mark() != 7 {
		t.Errorf("the rollback left release %s on state.db marked %d, want %s on 7", got, r.mark(), two)
	}
}

// C20: status says what the journal holds.
func TestStatusSaysWhatTheJournalHolds(t *testing.T) {
	r := newInstallRig(t)
	r.mustRun(r.request(Install, r.release("one")))
	one := daemon.CurrentRelease(r.data)
	r.cutAfter(r.request(Upgrade, r.release("two")), "restart "+daemonUnitName)
	var out bytes.Buffer
	Status(context.Background(), r.data, &out)
	for _, want := range []string{r.releaseOf("two"), one, string(phaseSwitching)} {
		if !strings.Contains(out.String(), want) {
			t.Errorf("status doesn't say %q:\n%s", want, out.String())
		}
	}
}

// C21: a recovery gives the put-back release its state.db before it touches or waits for the core, so a
// core that can't stay up never leaves that release on the file the candidate migrated.
func TestRecoverPutsTheStateBackBeforeTheCore(t *testing.T) {
	r := newInstallRig(t)
	r.mustRun(r.request(Install, r.release("one")))
	one := daemon.CurrentRelease(r.data)
	r.runCore()
	r.needCore()
	db := r.state(r.data)
	if _, err := db.Exec(`PRAGMA user_version = 15`); err != nil {
		t.Fatal(err)
	}
	db.Close()
	r.cutAfter(r.request(Upgrade, r.release("broken")), "restart "+daemonUnitName)
	db = r.state(r.data)
	if _, err := db.Exec(`PRAGMA user_version = 20`); err != nil {
		t.Fatal(err)
	}
	db.Close()
	os.WriteFile(filepath.Join(r.root, "core-flaps"), nil, 0o644)
	os.Remove(r.daemonRuns())

	plan := r.planRecover()
	restores := stepAt(t, plan, "put back state.db")
	for _, say := range []string{"put the core back", "wait for"} {
		for i, s := range plan.steps {
			if strings.HasPrefix(s.say, say) && i < restores {
				t.Errorf("step %d %q comes before the state is put back", i, s.say)
			}
		}
	}
	r.recover()
	if got := daemon.CurrentRelease(r.data); got != one {
		t.Fatalf("current = %s, want %s", got, one)
	}
	if version, _ := r.schema(); version != 15 {
		t.Errorf("release %s starts on schema %d, want the 15 it left", one, version)
	}
	if _, err := os.Stat(journalState(r.data)); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("the copy of state.db is still owed: %v", err)
	}
}

// W14: before the put-back release's daemon writes the core's configuration, the core runs what the
// candidate left: rules on ext: lists, under a unit that no longer gives it XRAY_LOCATION_ASSET. The
// recovery neither starts a core that runs no more on it, nor fails the put-back over one that keeps
// exiting on it: that core is stopped, and the daemon starts the core it needs.
func TestRecoverLeavesTheCoreToTheDaemonOfTheReleaseItPutsBack(t *testing.T) {
	for name, core := range map[string]func(r *installRig){
		"it keeps exiting": func(r *installRig) { os.WriteFile(filepath.Join(r.root, "core-flaps"), nil, 0o644) },
		"it runs no more":  func(r *installRig) { os.Remove(filepath.Join(r.root, "core-pid")) },
	} {
		t.Run(name, func(t *testing.T) {
			r := newInstallRig(t)
			r.mustRun(r.request(Install, r.release("one")))
			r.needCore()
			r.runCore()
			v010 := "[Unit]\nDescription=sidegate proxy core (Xray)\n\n[Service]\nType=simple\nExecStart=:" + filepath.Join(r.data, "current", "xray") + " run -c " + filepath.Join(r.root, "run", "sidegate", "xray.json") + "\n"
			if err := os.WriteFile(filepath.Join(r.units, gateway.CoreUnitName), []byte(v010), 0o644); err != nil {
				t.Fatal(err)
			}
			os.WriteFile(filepath.Join(r.root, "proc", "4242", "environ"), []byte("PATH=/usr/bin\x00"), 0o644)
			request := r.request(Upgrade, r.release("broken"))
			request.Outcome = r.outcomeFile()
			r.cutAfter(request, "restart "+daemonUnitName)
			runDir := filepath.Join(r.root, "run", "sidegate")
			os.MkdirAll(runDir, 0o700)
			os.WriteFile(filepath.Join(runDir, "xray.json"), []byte(`{"routing":{"rules":[{"domain":["ext:abcd.site.dat:L"]}]}}`), 0o600)
			core(r)
			os.Remove(r.daemonRuns())
			r.clearCalls()

			if out, err := r.recover(); err != nil {
				t.Errorf("recover: %v\n%s", err, out)
			}
			if strings.Contains(r.callLog(), "systemctl start "+gateway.CoreUnitName) {
				t.Errorf("recover started the core on the candidate's configuration:\n%s", r.callLog())
			}
			if raw, _ := os.ReadFile(r.outcomeFile()); strings.Contains(string(raw), string(outcomePutBackFailed)) {
				t.Errorf("recover said %s", raw)
			}
			if record, err := readRecord(r.data); err != nil || record.Phase != phaseRestored {
				t.Errorf("the record after recover: %+v %v", record, err)
			}
		})
	}
}

// W12: an upgrade or an install is the bundle's own sidegated's. Another one would write its own units
// and put itself in the journal as the binary that puts the switch back.
func TestABundleIsOnlyItsOwnSidegateds(t *testing.T) {
	foreign := func(r *installRig, request LifecycleRequest) LifecycleRequest {
		request.recoveryBinary = filepath.Join(r.root, "old-sidegated")
		if err := os.WriteFile(request.recoveryBinary, []byte("an older sidegated"), 0o755); err != nil {
			r.t.Fatal(err)
		}
		return request
	}
	t.Run("upgrade", func(t *testing.T) {
		r := newInstallRig(t)
		r.mustRun(r.request(Install, r.release("one")))
		one := daemon.CurrentRelease(r.data)
		before := r.tree()
		r.clearCalls()
		err := RunLifecycle(context.Background(), foreign(r, r.request(Upgrade, r.release("two"))))
		if outcomeOf(err) != outcomeRefused || !strings.Contains(fmtErr(err), "own sidegated") {
			t.Errorf("an upgrade run by another sidegated: %v", err)
		}
		if change := r.changed(before); change != "" || daemon.CurrentRelease(r.data) != one {
			t.Errorf("a refusal changed the host: %s", change)
		}
	})
	t.Run("install", func(t *testing.T) {
		r := newInstallRig(t)
		err := RunLifecycle(context.Background(), foreign(r, r.request(Install, r.release("one"))))
		if outcomeOf(err) != outcomeRefused || !strings.Contains(fmtErr(err), "own sidegated") || daemon.CurrentRelease(r.data) != "" {
			t.Errorf("an install run by another sidegated: %v", err)
		}
	})
}

func fmtErr(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}

// C38: an upgrade needs room for its binaries and three times state.db with its WAL, and finds out
// before it touches anything.
func TestAnUpgradeWithoutRoomForTheStateIsRefused(t *testing.T) {
	r := newInstallRig(t)
	r.mustRun(r.request(Install, r.release("one")))
	one := daemon.CurrentRelease(r.data)
	state, err := os.OpenFile(daemon.StatePath(r.data), os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	// Sparse: only its size counts, and three of it is more than any disk a test runs on has free.
	if err := state.Truncate(4 << 40); err != nil {
		state.Close()
		t.Skipf("this filesystem holds no sparse file that large: %v", err)
	}
	state.Close()
	r.clearCalls()
	_, out, err := r.run(r.request(Upgrade, r.release("two")))
	if outcomeOf(err) != outcomeRefused || !strings.Contains(fmtErr(err), "free") {
		t.Errorf("an upgrade with no room for state.db: %v\n%s", err, out)
	}
	if daemon.CurrentRelease(r.data) != one || !r.journalGone() || strings.Contains(r.callLog(), "systemctl stop") {
		t.Errorf("a refusal changed the host: current %s, journal gone %v\n%s", daemon.CurrentRelease(r.data), r.journalGone(), r.callLog())
	}
	if entries, _ := os.ReadDir(filepath.Join(r.data, "releases")); len(entries) != 1 {
		t.Errorf("releases left: %v", entries)
	}
}

// W13, binding: the retake after an SSH hangup reruns the same bundle. Its daemon boots on the file it
// already migrated and that the owner edited since (mark 2), and the landed release keeps those edits.
func TestAuditRW3SameBundleRetakeKeepsCandidateEdits(t *testing.T) {
	r := newInstallRig(t)
	r.mustRun(r.request(Install, r.release("one")))
	r.writeMark(1)
	bundle := r.release("two")
	r.cutAfter(r.request(Upgrade, bundle), "restart "+daemonUnitName)
	r.writeMark(2)

	plan, err := PlanLifecycle(context.Background(), r.request(Upgrade, bundle))
	if err != nil {
		t.Fatal(err)
	}
	if err := applyLifecycle(context.Background(), plan, &strings.Builder{}); err != nil {
		t.Fatalf("same-bundle retake: %v", err)
	}
	if got := r.mark(); got != 2 {
		t.Fatalf("landed release has state.db marked %d, want the owner's 2", got)
	}
	if _, err := os.Stat(journalState(r.data)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("rollback/state.db outlived the commit: %v", err)
	}
}

// W13: when the second candidate of a taken-over switch fails too, the rollback still puts back the copy
// the prior release left.
func TestAuditRW3TakeoverRollbackStillRestoresPriorState(t *testing.T) {
	r := newInstallRig(t)
	r.mustRun(r.request(Install, r.release("one")))
	one := daemon.CurrentRelease(r.data)
	r.writeMark(1)
	r.cutAfter(r.request(Upgrade, r.release("broken")), "restart "+daemonUnitName)
	r.writeMark(2)

	err := applyLifecycle(context.Background(), r.migrating(r.release("broken-again")), &strings.Builder{})
	if err == nil || !strings.Contains(err.Error(), "Release "+one+" is back and answers") {
		t.Fatalf("takeover by a second candidate that doesn't answer: %v", err)
	}
	if got := daemon.CurrentRelease(r.data); got != one {
		t.Fatalf("current = %s, want %s", got, one)
	}
	if got := r.mark(); got != 1 {
		t.Fatalf("prior is back on state.db marked %d, want the 1 it left", got)
	}
}

// C20: a keep cut after the record says committed, and before landed is said and the journal goes, is
// finished by the release that answers: it says landed and forgets the switch.
func TestAKeepCutAfterItsRecordIsFinishedByTheReleaseThatAnswers(t *testing.T) {
	r := newInstallRig(t)
	_, two := r.answeredSwitch()
	record, err := readRecord(r.data)
	if err != nil {
		t.Fatal(err)
	}
	if err := record.enter(r.data, phaseCommitted); err != nil {
		t.Fatal(err)
	}
	running := two
	if err := confirmPutBack(r.data, r.lockPath(), &running); err != nil {
		t.Fatal(err)
	}
	if !r.journalGone() {
		t.Error("the committed switch's journal stayed")
	}
	if ended := r.readOutcome(); ended.Outcome != outcomeLanded {
		t.Errorf("the kept switch said %+v", ended)
	}
}

// C20: an upgrade over an answered switch that stops before it has kept that switch leaves its journal,
// so the switch is still kept and said later, not forgotten unsaid.
func TestAnUpgradeStoppedBeforeItKeptAnAnsweredSwitchLeavesIt(t *testing.T) {
	for name, stop := range map[string]func(plan LifecyclePlan, at int) context.Context{
		"a term before it": func(LifecyclePlan, int) context.Context {
			ctx, term := context.WithCancel(context.Background())
			term()
			return ctx
		},
		"its keep fails": func(plan LifecyclePlan, at int) context.Context {
			plan.steps[at].do = func(context.Context) error { return errors.New("a disk fault") }
			return context.Background()
		},
	} {
		t.Run(name, func(t *testing.T) {
			r := newInstallRig(t)
			_, two := r.answeredSwitch()
			lock := r.holdLock()
			running := two
			confirmPutBack(r.data, r.lockPath(), &running)
			if err := daemon.DropLifecycle(lock, r.lockPath()); err != nil {
				t.Fatal(err)
			}
			plan, err := PlanLifecycle(context.Background(), r.request(Upgrade, r.release("three")))
			if err != nil {
				t.Fatal(err)
			}
			ctx := stop(plan, stepAt(t, plan, "keep release"))
			if err := applyLifecycle(ctx, plan, &strings.Builder{}); outcomeOf(err) != outcomeRefused {
				t.Fatalf("the upgrade: %v", err)
			}
			if record, err := readRecord(r.data); err != nil || !record.answered(r.data) {
				t.Fatalf("the answered switch's journal: %+v %v", record, err)
			}
			if out, err := r.recover(); err != nil {
				t.Fatalf("recover: %v\n%s", err, out)
			}
			if ended := r.readOutcome(); ended.Outcome != outcomeLanded || daemon.CurrentRelease(r.data) != two || !r.journalGone() {
				t.Errorf("the answered switch ended %+v with release %s current", ended, daemon.CurrentRelease(r.data))
			}
		})
	}
}

// An install that journals over a record whose switch never began takes nothing of that journal's: no
// copy of state.db to put back and no word of an answer.
func TestAnInstallJournalsNothingOfAnEarlierRecord(t *testing.T) {
	r := newInstallRig(t)
	r.mustRun(r.request(Install, r.release("one")))
	r.cutBeforeTheSwitch(r.request(Upgrade, r.release("two")))
	os.WriteFile(journalState(r.data), []byte("stale"), 0o600)
	os.WriteFile(answeredMark(r.data), []byte(r.releaseOf("broken")), 0o600)
	os.Remove(filepath.Join(r.data, "current", bundleDaemon))
	r.cutAfter(r.request(Install, r.release("broken")), "record what current names")
	for _, path := range []string{journalState(r.data), answeredMark(r.data)} {
		if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("the install's journal holds %s from the earlier one: %v", filepath.Base(path), err)
		}
	}
}

// Uninstall without --purge keeps the copies of state.db a daemon took before it migrated the file.
func TestUninstallKeepsTheStateBackups(t *testing.T) {
	r := newInstallRig(t)
	r.mustRun(r.request(Install, r.release("one")))
	backup := filepath.Join(r.data, daemon.StateName+".v15.bak")
	os.WriteFile(backup, []byte("saved"), 0o600)
	r.mustRun(r.request(Uninstall, ""))
	if _, err := os.Stat(backup); err != nil {
		t.Errorf("uninstall removed the backup: %v", err)
	}
}
