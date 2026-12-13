package install

import (
	"bytes"
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"sidegate/internal/daemon"
	"sidegate/internal/lifecycle"
)

// internal/daemon's update tests run a stand-in candidate. These run the real one: a bundle whose own
// sidegated is this test binary, which the job unpacks with Installer, asks its version, and runs as the
// upgrade under the job's lock on fd 3 and with its outcome file. daemon.ApplyUpdate itself takes the
// lock in /run and the release over HTTPS with the system's roots, so the job's side here is
// daemon.runUpgrade's, from the bundle on disk.

const candidateReleases = "https://example.test/OWNER/sidegate/releases"

// candidateHead starts each candidate's sidegated. The rig's daemon reads the name after it, and one
// named broken never answers.
const candidateHead = "#!/bin/sh\n# "

// candidate is the bundle of release name at version, beside the rig's core. Its sidegated answers
// version, and runs every other command as TestUpgradeChild, in this rig.
func (r *installRig) candidate(name, version string) string {
	r.t.Helper()
	self, err := os.Executable()
	if err != nil {
		r.t.Fatal(err)
	}
	script := fmt.Sprintf(`%s%s
case "$1" in
version) printf '%%s\n%%s\n' %q %q;;
*) UPGRADE_CHILD_ROOT=%q UPGRADE_CHILD_PIN=%q exec %q -test.run='^TestUpgradeChild$' "$@";;
esac
`, candidateHead, name, version, candidateReleases, r.root, pinnedCore, self)
	return r.bundle(name, map[string][]byte{bundleDaemon: []byte(script), bundleCore: r.coreBytes})
}

// job is internal/daemon's update job from its downloaded bundle on: under the lifecycle lock it unpacks
// the bundle's own sidegated, checks its version and whether it restarts the core, and readies its
// upgrade with the lock on fd 3, as daemon.runUpgrade does. The job's lock and what it staged go at
// the test's end.
func (r *installRig) job(bundle, version string, out io.Writer) (*exec.Cmd, *os.File) {
	r.t.Helper()
	ctx := context.Background()
	lock, err := lifecycle.Hold(r.lockPath(), 0)
	if err != nil {
		r.t.Fatal(err)
	}
	r.t.Cleanup(func() { lock.Close() })
	staged := filepath.Join(r.root, "staged")
	if err := os.MkdirAll(staged, 0o700); err != nil {
		r.t.Fatal(err)
	}
	candidate := filepath.Join(staged, lifecycle.BinaryName)
	if err := (Installer{}).UnpackDaemon(bundle, candidate); err != nil {
		r.t.Fatal(err)
	}
	if said, err := daemon.VersionOf(ctx, candidate); err != nil || said != (daemon.Build{Version: version, Releases: candidateReleases}) {
		r.t.Fatalf("the bundle's own sidegated says %+v: %v", said, err)
	}
	if restarts, err := (Installer{}).RestartsCore(ctx, r.data, filepath.Join(r.root, "proc"), pinnedCore); err != nil || restarts {
		r.t.Fatalf("a release with the running core restarts it: %v", err)
	}
	cmd := exec.Command(candidate, "upgrade", "--data-dir", r.data, "--bundle", bundle, "--yes", "--lock-fd", "3",
		"--expect", lifecycle.CurrentRelease(r.data), "--restarts-core=no", "--outcome", r.outcomeFile())
	cmd.ExtraFiles = []*os.File{lock}
	cmd.Stdout, cmd.Stderr = out, out
	return cmd, lock
}

// applied runs the job's upgrade to its end, and the job then lets go of its lock and what it staged. It
// returns what the upgrade wrote to its outcome.
func (r *installRig) applied(bundle, version string) (endedAs, string, error) {
	r.t.Helper()
	var out bytes.Buffer
	cmd, lock := r.job(bundle, version, &out)
	err := cmd.Run()
	if derr := lifecycle.Drop(lock, r.lockPath()); derr != nil {
		r.t.Fatal(derr)
	}
	os.RemoveAll(filepath.Join(r.root, "staged"))
	return r.readOutcome(), out.String(), err
}

// saysRolledBack is whether the attempt's outcome says rolledBack yet.
func (r *installRig) saysRolledBack() bool {
	raw, err := os.ReadFile(r.outcomeFile())
	return err == nil && strings.Contains(string(raw), `"`+string(outcomeRolledBack)+`"`)
}

// afterTheJob is what every job leaves: its lock free, nothing staged, no journal, and a stop-post with
// nothing to do.
func (r *installRig) afterTheJob() {
	r.t.Helper()
	if !r.lockIsFree() {
		r.t.Error("the lock stayed held")
	}
	if _, err := os.Stat(filepath.Join(r.root, "staged")); !errors.Is(err, os.ErrNotExist) {
		r.t.Errorf("what the job staged stayed: %v", err)
	}
	if _, err := os.Stat(lifecycle.JournalDir(r.data)); !errors.Is(err, os.ErrNotExist) {
		r.t.Errorf("the journal stayed: %v", err)
	}
	r.clearCalls()
	if err := settleUpdate(context.Background(), r.data, r.lockPath(), io.Discard); err != nil || r.callLog() != "" {
		r.t.Errorf("the stop-post: %v\n%s", err, r.callLog())
	}
}

func TestTheUpdateJobsCandidateLandsItsRelease(t *testing.T) {
	r := newInstallRig(t)
	r.mustRun(r.request(Install, r.candidate("one", "v0.0.1")))
	bundle := r.candidate("two", "v0.0.2")
	ended, out, err := r.applied(bundle, "v0.0.2")
	if err != nil || ended.Outcome != outcomeLanded || ended.Message != nil {
		t.Fatalf("ended %q %v: %v\n%s", ended.Outcome, ended.Message, err, out)
	}
	b, err := inspectBundle(bundle, r.own(bundle))
	if err != nil {
		t.Fatal(err)
	}
	if now := lifecycle.CurrentRelease(r.data); now != b.release() || !strings.HasSuffix(r.runningDaemon(), filepath.Join("releases", now, bundleDaemon)) {
		t.Errorf("current names %s, and %s runs", now, r.runningDaemon())
	}
	r.afterTheJob()
}

func TestTheUpdateJobsCandidateThatDoesntAnswerIsRolledBack(t *testing.T) {
	r := newInstallRig(t)
	r.mustRun(r.request(Install, r.candidate("one", "v0.0.1")))
	one := lifecycle.CurrentRelease(r.data)
	ended, out, err := r.applied(r.candidate("broken", "v0.0.2"), "v0.0.2")
	if err == nil || ended.Outcome != outcomeRolledBack || ended.Message == nil || !strings.Contains(*ended.Message, "is back and answers") {
		t.Fatalf("ended %q %v: %v\n%s", ended.Outcome, ended.Message, err, out)
	}
	if now := lifecycle.CurrentRelease(r.data); now != one || !strings.HasSuffix(r.runningDaemon(), filepath.Join("releases", one, bundleDaemon)) {
		t.Errorf("current names %s, and %s runs", now, r.runningDaemon())
	}
	r.afterTheJob()
}

// A candidate killed in its switch, once its release is current and its daemon restarted, says nothing:
// it held the job's lock on fd 3 to its end, and left its journal. The stop-post restarts the daemon,
// whose pre-start recovery puts the old release back, and the switch is rolledBack only once that
// release's daemon answers.
func TestTheUpdateJobsCandidateCutShortInItsSwitchIsRolledBackOnceTheOldReleaseAnswers(t *testing.T) {
	quickSettle(t)
	r := newInstallRig(t)
	r.mustRun(r.request(Install, r.candidate("one", "v0.0.1")))
	one := lifecycle.CurrentRelease(r.data)
	bundle := r.candidate("two", "v0.0.2")
	b, err := inspectBundle(bundle, r.own(bundle))
	if err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	cmd, lock := r.job(bundle, "v0.0.2", &out)
	cut := filepath.Join(r.root, "cut")
	cmd.Env = append(os.Environ(), "UPGRADE_CHILD_CUT=restart "+daemonUnitName, "UPGRADE_CHILD_MARK="+cut)
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	for until := time.Now().Add(30 * time.Second); ; time.Sleep(10 * time.Millisecond) {
		if _, err := os.Stat(cut); err == nil {
			break
		}
		if time.Now().After(until) {
			cmd.Process.Kill()
			cmd.Wait()
			t.Fatalf("the candidate never reached its cut:\n%s", out.String())
		}
	}
	if now := lifecycle.CurrentRelease(r.data); now != b.release() {
		t.Fatalf("current names %s at the cut, so this proves nothing", now)
	}
	lock.Close()
	if r.lockIsFree() {
		t.Error("the job let go of its copy, and the candidate's fd 3 held no lock")
	}
	cmd.Process.Kill()
	cmd.Wait()
	os.RemoveAll(filepath.Join(r.root, "staged"))
	if !r.lockIsFree() {
		t.Error("the lock outlived the candidate")
	}
	if _, err := os.Stat(r.outcomeFile()); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("a candidate cut short wrote an outcome: %v", err)
	}
	if r.journalGone() {
		t.Fatal("a switch cut short left no journal")
	}

	r.clearCalls()
	if err := settleUpdate(context.Background(), r.data, r.lockPath(), io.Discard); err == nil {
		t.Error("the stand-in systemctl runs no pre-start, so the switch is still owed")
	}
	if !strings.Contains(r.callLog(), "systemctl restart "+daemonUnitName) {
		t.Errorf("the stop-post didn't restart the daemon:\n%s", r.callLog())
	}
	if _, err := r.recover(); err != nil {
		t.Fatal(err)
	}
	if now := lifecycle.CurrentRelease(r.data); now != one {
		t.Errorf("the recovery left %s current", now)
	}
	if r.saysRolledBack() {
		t.Error("rolledBack before the old release's daemon answered")
	}
	r.clearCalls()
	if err := settleUpdate(context.Background(), r.data, r.lockPath(), io.Discard); err != nil || r.callLog() != "" {
		t.Errorf("a put-back release that only has to answer: %v\n%s", err, r.callLog())
	}
	two := b.release()
	Installer{}.ConfirmPutBack(context.Background(), r.data, r.lockPath(), &two)
	if r.saysRolledBack() || r.journalGone() {
		t.Error("a daemon of another release said the put-back")
	}
	Installer{}.ConfirmPutBack(context.Background(), r.data, r.lockPath(), &one)
	if ended := r.readOutcome(); ended.Outcome != outcomeRolledBack {
		t.Errorf("ended %q once the old release answered", ended.Outcome)
	}
	if !r.journalGone() || !r.lockIsFree() {
		t.Error("its journal or its lock stayed")
	}
}

// TestUpgradeChild is a candidate's sidegated past its version: it parses upgrade's flags as
// cmd/sidegated does and runs the upgrade in the rig that wrote the candidate.
func TestUpgradeChild(t *testing.T) {
	root := os.Getenv("UPGRADE_CHILD_ROOT")
	if root == "" {
		t.Skip("a candidate's sidegated runs this in a process of its own")
	}
	pinnedCore = os.Getenv("UPGRADE_CHILD_PIN")
	args := flag.Args()
	if len(args) == 0 || args[0] != "upgrade" {
		t.Fatalf("the candidate runs only upgrade, not %q", args)
	}
	flags := flag.NewFlagSet("upgrade", flag.ContinueOnError)
	dataDir := flags.String("data-dir", "", "")
	bundle := flags.String("bundle", "", "")
	yes := flags.Bool("yes", false, "")
	expect := flags.String("expect", "", "")
	var restartsCore *bool
	flags.Func("restarts-core", "", func(answer string) error {
		if answer != "yes" && answer != "no" {
			return errors.New("want yes or no")
		}
		yes := answer == "yes"
		restartsCore = &yes
		return nil
	})
	lockFD := flags.Int("lock-fd", 0, "")
	outcome := flags.String("outcome", "", "")
	if err := flags.Parse(args[1:]); err != nil || flags.NArg() > 0 || !*yes {
		t.Fatalf("upgrade %q: %v", args[1:], err)
	}
	r := rigAt(t, root)
	if *dataDir != r.data {
		t.Fatalf("the job names data dir %s, not the rig's %s", *dataDir, r.data)
	}
	request := r.request(Upgrade, *bundle)
	request.Expect, request.RestartsCore, request.LockFD, request.Outcome, request.Out = *expect, restartsCore, *lockFD, *outcome, os.Stdout
	if say := os.Getenv("UPGRADE_CHILD_CUT"); say != "" {
		cutShort(r, request, say)
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM)
	defer stop()
	if err := RunLifecycle(ctx, request); err != nil {
		t.Fatal(err)
	}
}

// cutShort is the upgrade up to the step that starts with say, under the lock it was handed. It then
// marks UPGRADE_CHILD_MARK and waits a minute to be killed.
func cutShort(r *installRig, request LifecycleRequest, say string) {
	lock, err := lifecycle.Hold(request.lockPath, request.LockFD)
	if err != nil {
		r.t.Fatal(err)
	}
	defer lock.Close()
	r.cutAfter(request, say)
	if err := os.WriteFile(os.Getenv("UPGRADE_CHILD_MARK"), nil, 0o600); err != nil {
		r.t.Fatal(err)
	}
	time.Sleep(time.Minute)
	r.t.Fatal("the job never killed its candidate")
}
