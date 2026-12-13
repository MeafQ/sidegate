package install

import (
	"context"
	"errors"
	"io"
	"os"

	"path/filepath"

	"strings"
	"testing"
	"time"

	"sidegate/internal/daemon"
	"sidegate/internal/lifecycle"
)

func quickSettle(t *testing.T) {
	old := settlePause
	settlePause = 10 * time.Millisecond
	t.Cleanup(func() { settlePause = old })
}

// putBack is an upgrade, as the update job runs it, that a kill cut short in its switch, and the recovery
// before the daemon's next start then put back.
func (r *installRig) putBack() string {
	r.t.Helper()
	r.mustRun(r.request(Install, r.release("one")))
	one := lifecycle.CurrentRelease(r.data)
	request := r.request(Upgrade, r.release("broken"))
	request.Outcome = r.outcomeFile()
	r.cutAfter(request, "restart "+daemonUnitName)
	if _, err := r.recover(); err != nil {
		r.t.Fatal(err)
	}
	return one
}

// An upgrade that dies in its switch says nothing, and leaves its journal. The stop-post restarts the
// daemon, whose recovery puts the switch back, and the put-back daemon says rolledBack once it answers.
func TestAnUpgradeThatDiesInItsSwitchIsSaidByThePutBack(t *testing.T) {
	quickSettle(t)
	r := newInstallRig(t)
	r.mustRun(r.request(Install, r.release("one")))
	one := lifecycle.CurrentRelease(r.data)
	request := r.request(Upgrade, r.release("broken"))
	request.Outcome = r.outcomeFile()
	r.cutAfter(request, "restart "+daemonUnitName)
	if _, err := os.Stat(r.outcomeFile()); !os.IsNotExist(err) {
		t.Fatalf("a cut upgrade said how it ended: %v", err)
	}
	if err := settleUpdate(context.Background(), r.data, r.lockPath(), io.Discard); err == nil {
		t.Error("the stub systemctl runs no pre-start, so the switch is still owed")
	}
	if !strings.Contains(r.callLog(), "systemctl restart "+daemonUnitName) {
		t.Errorf("the stop-post didn't restart the daemon:\n%s", r.callLog())
	}
	if _, err := r.recover(); err != nil {
		t.Fatal(err)
	}
	r.clearCalls()
	if err := settleUpdate(context.Background(), r.data, r.lockPath(), io.Discard); err != nil || r.callLog() != "" {
		t.Errorf("a put-back release that only has to answer: %v %s", err, r.callLog())
	}
	if err := confirmPutBack(r.data, r.lockPath(), &one); err != nil {
		t.Fatal(err)
	}
	if ended := r.readOutcome(); ended.Outcome != outcomeRolledBack {
		t.Errorf("it ended %+v", ended)
	}
}

// The put-back release's daemon says rolledBack whatever it met first: the stop-post holding the lock on its
// next look at the record, or an outcome it couldn't write. One that stops meanwhile doesn't wait for either,
// and one whose switch another command ended says nothing.
func TestAPutBackIsSaidOnceNothingStandsInItsWay(t *testing.T) {
	// confirm runs as the daemon runs it once its socket listens, until the daemon stops.
	confirm := func(t *testing.T, r *installRig, one string) {
		ctx, stop := context.WithCancel(context.Background())
		done := make(chan struct{})
		go func() {
			defer close(done)
			Installer{}.ConfirmPutBack(ctx, r.data, r.lockPath(), &one)
		}()
		t.Cleanup(func() {
			stop()
			<-done
		})
	}
	said := func(t *testing.T, r *installRig) {
		t.Helper()
		for until := time.Now().Add(5 * time.Second); time.Now().Before(until); time.Sleep(20 * time.Millisecond) {
			if raw, _ := os.ReadFile(r.outcomeFile()); strings.Contains(string(raw), string(outcomeRolledBack)) {
				break
			}
		}
		if ended := r.readOutcome(); ended.Outcome != outcomeRolledBack {
			t.Errorf("it ended %+v", ended)
		}
	}
	t.Run("the stop-post holds the lock", func(t *testing.T) {
		r := newInstallRig(t)
		one := r.putBack()
		lock := r.holdLock()
		confirm(t, r, one)
		time.Sleep(200 * time.Millisecond)
		if _, err := os.Stat(r.outcomeFile()); !os.IsNotExist(err) {
			t.Errorf("it was said under the lock: %v", err)
		}
		lifecycle.Drop(lock, r.lockPath())
		said(t, r)
		for until := time.Now().Add(5 * time.Second); (!r.journalGone() || !r.lockIsFree()) && time.Now().Before(until); time.Sleep(20 * time.Millisecond) {
		}
		if !r.journalGone() || !r.lockIsFree() {
			t.Error("its journal or its lock stayed")
		}
	})
	t.Run("its outcome can't be written", func(t *testing.T) {
		r := newInstallRig(t)
		one := r.putBack()
		// A directory takes no file's place.
		blocked := filepath.Join(r.outcomeFile(), "held")
		if err := os.MkdirAll(blocked, 0o700); err != nil {
			t.Fatal(err)
		}
		confirm(t, r, one)
		time.Sleep(200 * time.Millisecond)
		if r.journalGone() {
			t.Fatal("the journal went unsaid")
		}
		os.RemoveAll(r.outcomeFile())
		said(t, r)
	})
	t.Run("another command holds the lock and ends its switch", func(t *testing.T) {
		r := newInstallRig(t)
		one := r.putBack()
		lock := r.holdLock()
		confirm(t, r, one)
		if err := removeJournal(r.data); err != nil {
			t.Fatal(err)
		}
		lifecycle.Drop(lock, r.lockPath())
		time.Sleep(confirmPause + 200*time.Millisecond)
		if _, err := os.Stat(r.outcomeFile()); !os.IsNotExist(err) {
			t.Errorf("the daemon said something over that command's switch: %v", err)
		}
	})
	t.Run("the daemon stops while the lock is held", func(t *testing.T) {
		r := newInstallRig(t)
		one := r.putBack()
		r.holdLock()
		confirm(t, r, one)
	})
}

// The stop-post does nothing where no journal is left, and never restarts the daemon under another command
// that holds the lock and owns its own switch.
func TestTheStopPostLeavesAnotherCommandsSwitchAlone(t *testing.T) {
	quickSettle(t)
	r := newInstallRig(t)
	r.mustRun(r.request(Install, r.release("one")))
	r.clearCalls()
	if err := settleUpdate(context.Background(), r.data, r.lockPath(), io.Discard); err != nil || r.callLog() != "" {
		t.Errorf("with no journal: %v %s", err, r.callLog())
	}
	r.cutAfter(r.request(Upgrade, r.release("two")), "restart "+daemonUnitName)
	r.clearCalls()
	lock := r.holdLock()
	ended := make(chan error, 1)
	go func() { ended <- settleUpdate(context.Background(), r.data, r.lockPath(), io.Discard) }()
	time.Sleep(250 * time.Millisecond)
	if strings.Contains(r.callLog(), "restart") {
		t.Errorf("it restarted the daemon under the lock:\n%s", r.callLog())
	}
	// That command ends its switch.
	if err := removeJournal(r.data); err != nil {
		t.Fatal(err)
	}
	lifecycle.Drop(lock, r.lockPath())
	if err := <-ended; err != nil || strings.Contains(r.callLog(), "restart") {
		t.Errorf("after it: %v %s", err, r.callLog())
	}

	// One that ended without finishing it leaves it to the stop-post.
	r.cutAfter(r.request(Upgrade, r.release("three")), "restart "+daemonUnitName)
	r.clearCalls()
	lock = r.holdLock()
	time.AfterFunc(200*time.Millisecond, func() { lifecycle.Drop(lock, r.lockPath()) })
	settleUpdate(context.Background(), r.data, r.lockPath(), io.Discard)
	if !strings.Contains(r.callLog(), "systemctl restart "+daemonUnitName) {
		t.Errorf("a switch another command left wasn't taken up:\n%s", r.callLog())
	}
}

// A switch whose outcome file's directory is gone, as a later attempt or a reboot removes one, still ends.
func TestASwitchWhoseOutcomeHasNoPlaceLeftEnds(t *testing.T) {
	r := newInstallRig(t)
	r.mustRun(r.request(Install, r.release("one")))
	one := lifecycle.CurrentRelease(r.data)
	gone := filepath.Join(r.root, "gone")
	os.Mkdir(gone, 0o700)
	request := r.request(Upgrade, r.release("broken"))
	request.Outcome = filepath.Join(gone, "outcome.json")
	r.cutAfter(request, "restart "+daemonUnitName)
	os.RemoveAll(gone)
	if _, err := r.recover(); err != nil {
		t.Fatal(err)
	}
	if err := confirmPutBack(r.data, r.lockPath(), &one); err != nil {
		t.Fatal(err)
	}
	if !r.journalGone() {
		t.Error("the journal stayed")
	}
}

// An install over another release names the versions and the command that works.
func TestAnInstallOverAnotherReleaseSaysHowToMove(t *testing.T) {
	const address = "https://example.test/OWNER/sidegate/releases"
	for name, c := range map[string]struct {
		installed, this string
		own             bool
		says            string
	}{
		"newer":           {"v0.0.1\n" + address, "v0.0.2", true, "sidegate v0.0.1 is installed, and this is v0.0.2. Update it: %s update --yes"},
		"older":           {"v0.0.2\n" + address, "v0.0.1", true, "sidegate v0.0.2 is installed, and this is v0.0.1. To switch versions, run ./sidegate upgrade --bundle FILE --yes from the downloaded release."},
		"over a checkout": {"dev-1234", "v0.0.1", true, "sidegate dev-1234 is installed, and this is v0.0.1. To switch versions, run ./sidegate upgrade --bundle FILE --yes from the downloaded release."},
		// A release's updater never offers a candidate, so moving to one is always the explicit upgrade.
		"a candidate over a release": {"v0.3.0\n" + address, "v0.4.0-rc.1", true, "sidegate v0.3.0 is installed, and this is v0.4.0-rc.1. To switch versions, run ./sidegate upgrade --bundle FILE --yes from the downloaded release."},
		"not the bundle's own":       {"v0.0.1\n" + address, "v0.0.2", false, "Run ./sidegate from this bundle"},
		"a daemon that says nothing": {"", "v0.0.2", true, "sidegate release "},
	} {
		t.Run(name, func(t *testing.T) {
			r := newInstallRig(t)
			script := "#!/bin/sh\n[ -z '" + c.installed + "' ] || echo '" + c.installed + "'\n"
			r.mustRun(r.request(Install, r.bundle("installed", map[string][]byte{bundleDaemon: []byte(script), bundleCore: r.coreBytes})))
			request := r.request(Install, r.release("next"))
			request.Build = daemon.Build{Version: c.this, Releases: address}
			if !c.own {
				request.recoveryBinary = r.recoveryBinary()
			}
			before := r.tree()
			err := RunLifecycle(context.Background(), request)
			if want := strings.ReplaceAll(c.says, "%s", lifecycle.CurrentCommand(r.data)); err == nil || !strings.Contains(err.Error(), want) {
				t.Errorf("it says %v, want %s", err, want)
			}
			if !sameTree(before, r.tree()) {
				t.Error("it changed a file")
			}
			if other, ok := errors.AsType[*OtherReleaseError](err); ok != c.own || ok && other.UseUpdater != strings.Contains(c.says, "update --yes") {
				t.Errorf("wrong installer handoff: %#v", err)
			}
		})
	}
}

func TestInstallOverAReleaseWithoutTheCommand(t *testing.T) {
	const address = "https://example.test/OWNER/sidegate/releases"
	r := newInstallRig(t)
	script := "#!/bin/sh\necho v0.3.0\necho " + address + "\n"
	r.mustRun(r.request(Install, r.bundle("installed", map[string][]byte{bundleDaemon: []byte(script), bundleCore: r.coreBytes})))
	if err := os.Remove(lifecycle.CurrentCommand(r.data)); err != nil {
		t.Fatal(err)
	}
	request := r.request(Install, r.release("next"))
	request.Build = daemon.Build{Version: "v0.4.0", Releases: address}
	err := RunLifecycle(t.Context(), request)
	if other, ok := errors.AsType[*OtherReleaseError](err); !ok || !other.UseUpdater || !strings.Contains(err.Error(), "Settings → Updates") {
		t.Fatalf("expected instructions for updating through Settings, got %v", err)
	}
}

// What RestartsCore tells the updater of a release's core is what an upgrade to it would say.
func TestRestartsCoreIsTheUpgradesOwnAnswer(t *testing.T) {
	r := newInstallRig(t)
	r.mustRun(r.request(Install, r.release("one")))
	r.runCore()
	for _, core := range []string{"", "another core"} {
		bundle := r.release("two")
		if core != "" {
			r.coreBytes = []byte(core)
			r.pinCore()
			bundle = r.release("three")
		}
		plan, err := PlanLifecycle(context.Background(), r.request(Upgrade, bundle))
		if err != nil {
			t.Fatal(err)
		}
		restarts, err := Installer{}.RestartsCore(context.Background(), r.data, filepath.Join(r.root, "proc"), pinnedCore)
		if err != nil || restarts != plan.RestartsCore || restarts != (core != "") {
			t.Errorf("core %q: RestartsCore says %t, %v, the upgrade %t", core, restarts, err, plan.RestartsCore)
		}
	}
}

// UnpackDaemon takes the bundle's own sidegated, and refuses a bundle without one.
func TestUnpackDaemon(t *testing.T) {
	r := newInstallRig(t)
	to := filepath.Join(r.root, "candidate")
	if err := (Installer{}).UnpackDaemon(r.release("one"), to); err != nil {
		t.Fatal(err)
	}
	if raw, err := os.ReadFile(to); err != nil || string(raw) != "one" || r.mode(to) != 0o755 {
		t.Errorf("unpacked %q, %v", raw, err)
	}
	if err := (Installer{}).UnpackDaemon(r.bundle("coreonly", map[string][]byte{bundleCore: r.coreBytes}), to); err == nil || !strings.Contains(err.Error(), "has no "+bundleDaemon) {
		t.Errorf("a bundle with no sidegated: %v", err)
	}
}
