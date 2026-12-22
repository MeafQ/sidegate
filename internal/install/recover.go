package install

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"sidegate/internal/daemon"
	"sidegate/internal/durable"
	"sidegate/internal/lifecycle"
	gateway "sidegate/internal/runtime"
)

// The journal of a switch is the directory rollback/ in the data dir. record.json says what the
// switch changes, as it was, and sidegated is the binary that wrote it. The daemon unit's pre-start
// runs that binary's recover at every start, so a release that doesn't start, or a prior release
// whose own binary is broken, can't stop it, and the code that reads the record is the code that
// wrote it. The directory is built under rollback.new and renamed into place, and goes by one rename
// to rollback.old, so a kill leaves it whole or gone. It exists only while a switch is unfinished.
func journalRecord(dataDir string) string {
	return filepath.Join(lifecycle.JournalDir(dataDir), "record.json")
}

// Where a journal whose record doesn't parse stays, out of the way, until a release answers.
func asideJournal(dataDir string) string { return lifecycle.JournalDir(dataDir) + ".unread" }

// answeredMark names the candidate whose daemon answered while its switch was open. The daemon writes it
// before it takes the lock to keep the switch, since a command that holds the lock may die without keeping
// it, so a start after that keeps the switch too, and never puts back the state.db written under it.
func answeredMark(dataDir string) string {
	return filepath.Join(lifecycle.JournalDir(dataDir), "answered")
}

// startedMark is there once systemd has started the daemon since the put-back was restored. The
// unit's main process makes it, since nothing that runs before that can say it happened.
func startedMark(dataDir string) string {
	return filepath.Join(lifecycle.JournalDir(dataDir), "started")
}

// phase is how far a switch got. Each is written before what it allows, so a kill leaves a phase whose
// steps, run again from the first, finish it, and nothing else says which of them ran.
type phase string

const (
	phasePlanned    phase = "planned"    // Nothing the gateway runs from changed. Nothing is owed.
	phaseSwitching  phase = "switching"  // The switch may have begun, and goes back unless it commits.
	phaseRestoring  phase = "restoring"  // Putting back began, and all of it is owed.
	phaseRestored   phase = "restored"   // All of it is back. Only the prior release's answer is owed.
	phaseRolledBack phase = "rolledBack" // The prior release answered. Saying so is owed.
	phaseCommitted  phase = "committed"  // The candidate answered, and stays. Saying so is owed.
)

var phases = []phase{phasePlanned, phaseSwitching, phaseRestoring, phaseRestored, phaseRolledBack, phaseCommitted}

// ended says the release the switch ended on answered, so nothing is owed but saying so.
func (p phase) ended() bool { return p == phaseRolledBack || p == phaseCommitted }

// was is what a path held: a link's target, a file's text, or nothing.
type was struct {
	Link *string `json:"link,omitempty"`
	Text *string `json:"text,omitempty"`
}

func readWas(path string) (was, error) {
	info, err := os.Lstat(path)
	switch {
	case errors.Is(err, os.ErrNotExist):
		return was{}, nil
	case err != nil:
		return was{}, err
	case info.Mode()&fs.ModeSymlink != 0:
		target, err := os.Readlink(path)
		return was{Link: &target}, err
	case info.Mode().IsRegular():
		raw, err := os.ReadFile(path)
		text := string(raw)
		return was{Text: &text}, err
	}
	return was{}, fmt.Errorf("%s is neither a link nor a file", path)
}

func (w was) same(other was) bool {
	equal := func(a, b *string) bool { return (a == nil) == (b == nil) && (a == nil || *a == *b) }
	return equal(w.Link, other.Link) && equal(w.Text, other.Text)
}

func (w was) putBack(path string) error {
	switch {
	case w.Link != nil:
		return symlinkAtomic(*w.Link, path)
	case w.Text != nil:
		return durable.WriteFileAtomic(path, []byte(*w.Text), 0o644)
	}
	return durable.RemoveIfPresent(path)
}

// rollbackRecord is record.json. Selected is the releases each switch under it selected: a
// switch cut short and tried again, perhaps to another bundle, adds its own, and puts back the same
// release, the one that last answered. CoreRequired is decided once, when the first of those switches
// was planned: the core ran then and the stored configuration needed it, so the switch, a retry over it
// and a put-back must each end with a core that stays up. A core that was already down is nobody's to
// wait for. Boot is the boot the last of them began in, the only one whose core a put-back touches. None
// of it binds anything until a switch under it began.
type rollbackRecord struct {
	Phase        phase          `json:"phase"`
	Selected     []string       `json:"selected"`
	Links        map[string]was `json:"links"`
	Units        map[string]was `json:"units"`
	Outcome      string         `json:"outcome,omitempty"`
	Boot         string         `json:"boot"`
	CoreRequired bool           `json:"coreRequired"`
}

// readJournal reads the record's bytes. A journal without one has none, and any other failure to
// read says nothing about what they are.
func readJournal(dataDir string) ([]byte, error) {
	raw, err := os.ReadFile(journalRecord(dataDir))
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	return raw, err
}

func parseRecord(dataDir string, raw []byte) (rollbackRecord, error) {
	var record rollbackRecord
	if err := json.Unmarshal(raw, &record); err != nil {
		return record, fmt.Errorf("the rollback record: %w", err)
	}
	if _, named := record.Links[filepath.Join(dataDir, "current")]; !named || len(record.Selected) == 0 || !slices.Contains(phases, record.Phase) {
		return record, errors.New("the rollback record is incomplete")
	}
	return record, nil
}

func readRecord(dataDir string) (rollbackRecord, error) {
	raw, err := readJournal(dataDir)
	if err != nil {
		return rollbackRecord{}, err
	}
	return parseRecord(dataDir, raw)
}

// prior is the release the record puts back, empty when nothing was current.
func (r rollbackRecord) prior(dataDir string) string {
	if link := r.Links[filepath.Join(dataDir, "current")].Link; link != nil {
		return filepath.Base(*link)
	}
	return ""
}

// began says a switch under the record may have changed what the gateway runs from. One to another
// release changes none of it before it selects that release, so until then the record is only a plan, as
// it is while planned, and a later command decides everything as if it weren't there.
func (r rollbackRecord) began(dataDir string) bool {
	switch r.Phase {
	case phasePlanned:
		return false
	case phaseSwitching:
		return slices.Contains(r.Selected, lifecycle.CurrentRelease(dataDir))
	}
	return true
}

// switchBegan says the journal holds a switch that began, or may: a record that doesn't read can say anything.
func switchBegan(dataDir string) bool {
	record, err := readRecord(dataDir)
	return err != nil || record.began(dataDir)
}

func (r rollbackRecord) candidate() string { return r.Selected[len(r.Selected)-1] }

// answered says the switch took: its candidate is current and its daemon answered, so keeping it is all
// that is owed.
func (r rollbackRecord) answered(dataDir string) bool {
	if r.Phase != phaseSwitching || lifecycle.CurrentRelease(dataDir) != r.candidate() {
		return false
	}
	raw, err := os.ReadFile(answeredMark(dataDir))
	return err == nil && string(raw) == r.candidate()
}

// back says current is what the record holds for it.
func (r rollbackRecord) back(dataDir string) bool {
	current := filepath.Join(dataDir, "current")
	now, err := readWas(current)
	return err == nil && now.same(r.Links[current])
}

// say writes how the switch ended where its upgrade was told to. A directory that is gone, as one a
// reboot or a later update removed, has nobody reading it, and the switch ends all the same.
func (r rollbackRecord) say(ended outcome, message string) error {
	if r.Outcome == "" {
		return nil
	}
	if _, err := os.Stat(filepath.Dir(r.Outcome)); errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if ended == outcomeLanded {
		return writeOutcome(r.Outcome, nil)
	}
	return writeOutcome(r.Outcome, outcomeError{ended, errors.New(message)})
}

func (r rollbackRecord) write(dataDir string) error {
	data, err := json.Marshal(r)
	if err != nil {
		return err
	}
	return durable.WriteFileAtomic(journalRecord(dataDir), append(data, '\n'), 0o600)
}

// enter writes that the switch is in p. A start counts for a put-back only once it is restored.
func (r *rollbackRecord) enter(dataDir string, p phase) error {
	if r.Phase == p {
		return nil
	}
	if p == phaseRestored {
		if err := durable.RemoveIfPresent(startedMark(dataDir)); err != nil {
			return err
		}
	}
	r.Phase = p
	return r.write(dataDir)
}

// end says how the switch ended and forgets it. A kill part way leaves the ended phase, and the next
// start says the same.
func (r *rollbackRecord) end(dataDir string, p phase) error {
	if err := r.enter(dataDir, p); err != nil {
		return err
	}
	ended, message := outcomeLanded, ""
	if p == phaseRolledBack {
		ended = outcomeRolledBack
		message = fmt.Sprintf("the switch to release %s didn't finish. Release %s is back and answers", r.candidate(), r.prior(dataDir))
	}
	if err := r.say(ended, message); err != nil {
		return err
	}
	return removeJournal(dataDir)
}

// remember adds what path holds now, unless into already holds what it was.
func remember(into map[string]was, path string) error {
	if _, held := into[path]; held {
		return nil
	}
	now, err := readWas(path)
	into[path] = now
	return err
}

// recordSwitch publishes the record with binary beside it, before a switch. A journal already there
// keeps its directory, and takes the binary and then the record, each by a rename.
func recordSwitch(dataDir, binary string, record rollbackRecord) error {
	dir := lifecycle.JournalDir(dataDir)
	if _, err := os.Stat(dir); err == nil {
		if err := copyFile(binary, lifecycle.JournalBinary(dataDir)); err != nil {
			return err
		}
		if err := linkCommand(dir); err != nil {
			return err
		}
		return record.write(dataDir)
	}
	staged := dir + ".new"
	if err := errors.Join(os.RemoveAll(staged), os.RemoveAll(dir+".old")); err != nil {
		return err
	}
	if err := os.Mkdir(staged, 0o700); err != nil {
		return err
	}
	if err := copyFile(binary, filepath.Join(staged, bundleDaemon)); err != nil {
		return err
	}
	if err := linkCommand(staged); err != nil {
		return err
	}
	data, err := json.Marshal(record)
	if err != nil {
		return err
	}
	if err := durable.WriteFileAtomic(filepath.Join(staged, "record.json"), append(data, '\n'), 0o600); err != nil {
		return err
	}
	if err := os.Rename(staged, dir); err != nil {
		return err
	}
	return durable.SyncDir(dataDir)
}

func copyFile(from, to string) error {
	file, err := os.Open(from)
	if err != nil {
		return err
	}
	defer file.Close()
	return durable.CopyAtomic(to, file, 0o755)
}

// begins is the first step past the boundary, with the record saying so before it changes anything.
func (r *rollbackRecord) begins(dataDir string, first lifecycleStep) lifecycleStep {
	return lifecycleStep{first.say + ", once the record says the switch began", func(ctx context.Context) error {
		if err := r.enter(dataDir, phaseSwitching); err != nil {
			return err
		}
		return first.do(ctx)
	}}
}

// removeJournal forgets a switch once a release has answered, and any journal set aside before it.
func removeJournal(dataDir string) error {
	if err := dropJournal(dataDir); err != nil {
		return err
	}
	return os.RemoveAll(asideJournal(dataDir))
}

// dropJournal takes the journal away in one rename, then deletes it.
func dropJournal(dataDir string) error {
	dir := lifecycle.JournalDir(dataDir)
	gone := dir + ".old"
	if err := os.RemoveAll(gone); err != nil {
		return err
	}
	if err := os.Rename(dir, gone); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := durable.SyncDir(dataDir); err != nil {
		return err
	}
	return os.RemoveAll(gone)
}

// setJournalAside moves a journal whose record doesn't parse out of the way of the next one, and says
// whether it moved.
func setJournalAside(dataDir string) (bool, error) {
	if err := os.RemoveAll(asideJournal(dataDir)); err != nil {
		return false, err
	}
	if err := os.Rename(lifecycle.JournalDir(dataDir), asideJournal(dataDir)); err != nil {
		return false, err
	}
	return true, durable.SyncDir(dataDir)
}

// bringJournalBack undoes setJournalAside. Only the command that moved it may, before its switch and
// under the lock it still holds: any other journal there is then that command's own, and no release
// has landed since.
func bringJournalBack(dataDir string) error {
	if err := dropJournal(dataDir); err != nil {
		return err
	}
	if err := os.Rename(asideJournal(dataDir), lifecycle.JournalDir(dataDir)); err != nil {
		return err
	}
	return durable.SyncDir(dataDir)
}

// putBack puts back all the record holds, whatever it looks like now and whatever an earlier run put
// back, and leaves the record saying all of it is owed. current goes first, so nothing that fails after
// it leaves a candidate selected. The candidate itself is left as it is: nothing runs from it then.
func putBack(dataDir string) error {
	record, err := readRecord(dataDir)
	if err != nil {
		return err
	}
	if err := record.enter(dataDir, phaseRestoring); err != nil {
		return err
	}
	current := filepath.Join(dataDir, "current")
	if err := record.Links[current].putBack(current); err != nil {
		return err
	}
	var errs []error
	for _, held := range []map[string]was{record.Units, record.Links} {
		for _, path := range slices.Sorted(maps.Keys(held)) {
			errs = append(errs, held[path].putBack(path))
		}
	}
	return errors.Join(errs...)
}

// journalState is state.db as the release a switch replaces left it. A put-back gives that release the
// file back, since the release that replaced it may have migrated the file into a form it can't read.
func journalState(dataDir string) string {
	return filepath.Join(lifecycle.JournalDir(dataDir), daemon.StateName)
}

// keepState copies state.db into the journal while no daemon holds it, unless the journal holds a copy
// already: a switch retried keeps the one of the release it puts back. VACUUM INTO reads through the WAL a
// kill may have left and writes one file whole, which goes into place by a rename.
func keepState(ctx context.Context, dataDir string) error {
	kept := journalState(dataDir)
	if _, err := os.Stat(kept); !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if _, err := os.Stat(daemon.StatePath(dataDir)); errors.Is(err, os.ErrNotExist) {
		return nil
	}
	staged := kept + ".new"
	if err := durable.RemoveIfPresent(staged); err != nil {
		return err
	}
	if err := daemon.CopyState(ctx, dataDir, staged); err != nil {
		return errors.Join(err, durable.RemoveIfPresent(staged))
	}
	file, err := os.OpenFile(staged, os.O_RDWR, 0)
	if err != nil {
		return err
	}
	err = errors.Join(file.Chmod(0o600), file.Sync(), file.Close())
	if err == nil {
		err = os.Rename(staged, kept)
	}
	if err != nil {
		return errors.Join(err, durable.RemoveIfPresent(staged))
	}
	return durable.SyncDir(lifecycle.JournalDir(dataDir))
}

// restoreState moves the journal's copy of state.db back into place, once, while sidegated runs no
// process that holds the file: one that runs leaves it owed to the recovery before its next start. The
// WAL and shared memory go first, since they belong to the file the copy replaces.
func restoreState(ctx context.Context, dataDir string) error {
	kept := journalState(dataDir)
	if _, err := os.Stat(kept); errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if running, err := daemonRunning(ctx); err != nil || running {
		return err
	}
	path := daemon.StatePath(dataDir)
	if err := errors.Join(durable.RemoveIfPresent(path+"-wal"), durable.RemoveIfPresent(path+"-shm")); err != nil {
		return err
	}
	if err := os.Rename(kept, path); err != nil {
		return err
	}
	return errors.Join(durable.SyncDir(dataDir), durable.SyncDir(lifecycle.JournalDir(dataDir)))
}

// daemonRunning says systemd holds a main process for sidegated. Its own pre-start runs before it has one.
func daemonRunning(ctx context.Context) (bool, error) {
	pid, err := mainPID(ctx, daemonUnitName)
	return pid != 0, err
}

func mainPID(ctx context.Context, unit string) (int, error) {
	out, err := daemon.RunTool(ctx, "systemctl", "show", unit, "-p", "MainPID")
	if err != nil {
		return 0, err
	}
	pid, err := strconv.Atoi(strings.TrimPrefix(strings.TrimSpace(out), "MainPID="))
	if err != nil {
		return 0, fmt.Errorf("systemd's MainPID %q: %w", strings.TrimSpace(out), err)
	}
	return pid, nil
}

func reloadUnits(ctx context.Context) error {
	_, err := daemon.RunTool(ctx, "systemctl", "daemon-reload")
	return err
}

// steadiness is how long a core must stay up, and how long it may take to.
type steadiness struct{ settle, limit time.Duration }

var coreSteadiness = steadiness{settle: 5 * time.Second, limit: 15 * time.Second}

// bootID is empty where the kernel doesn't say, as off Linux.
func bootID(proc string) string {
	raw, _ := os.ReadFile(filepath.Join(proc, "sys", "kernel", "random", "boot_id"))
	return strings.TrimSpace(string(raw))
}

// knowsGuard says the release the record puts back has the WAN guard's unit, and so a daemon that lifts it.
func (r rollbackRecord) knowsGuard(request LifecycleRequest) bool {
	return !r.Units[filepath.Join(request.unitDir, wanGuardUnitName)].same(was{})
}

// liftGuard takes away the guard a candidate raised, while no daemon runs. A failure is said and stops
// nothing: with its unit gone, the next boot has no guard.
func (r rollbackRecord) liftGuard(ctx context.Context, request LifecycleRequest) {
	b, err := daemon.LoadBootstrap(request.DataDir)
	if err == nil {
		err = request.liftGuard(ctx, b)
	}
	if err != nil {
		fmt.Fprintf(request.Out, "The WAN guard may hold Networks until the next boot: %v\n", err)
	}
}

// liftingGuard is that step of a recovery, none for a release that knows the guard.
func (r rollbackRecord) liftingGuard(request LifecycleRequest, prior string) []lifecycleStep {
	if r.knowsGuard(request) {
		return nil
	}
	return []lifecycleStep{{fmt.Sprintf("lift the WAN guard, which release %s doesn't know, unless %s runs: then its next start does", prior, daemonUnitName), func(ctx context.Context) error {
		running, err := daemonRunning(ctx)
		if err == nil && !running {
			r.liftGuard(ctx, request)
		}
		return err
	}}}
}

// coreProcess is the core's MainPID, 0 when nothing runs, and the digest of the core it runs.
func coreProcess(ctx context.Context, proc string) (int, liveCore, error) {
	pid, err := mainPID(ctx, gateway.CoreUnitName)
	if err != nil {
		return 0, coreUnknown, err
	}
	if pid == 0 {
		return 0, coreStopped, nil
	}
	exe, err := os.Readlink(filepath.Join(proc, strconv.Itoa(pid), "exe"))
	if err != nil {
		return pid, coreUnknown, nil
	}
	return pid, liveCore(filepath.Base(filepath.Dir(exe))), nil
}

// waitCoreSteady waits for one process of core digest to stay up for the settle time.
func waitCoreSteady(ctx context.Context, proc, digest string, steady steadiness) error {
	deadline := time.Now().Add(steady.limit)
	since, seen := time.Time{}, 0
	for {
		pid, runs, err := coreProcess(ctx, proc)
		switch {
		case err != nil || pid == 0 || string(runs) != digest:
			seen = 0
		case pid != seen:
			since, seen = time.Now(), pid
		}
		if seen != 0 && time.Since(since) >= steady.settle {
			return nil
		}
		if !time.Now().Before(deadline) {
			return fmt.Errorf("core %s didn't stay up %s within %s", short(digest), steady.settle, steady.limit)
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(min(250*time.Millisecond, time.Until(deadline))):
		}
	}
}

func short(digest string) string { return digest[:min(12, len(digest))] }

// coreOnto restarts a core that runs another binary than core digest, which current names by now, or
// one whose environment lacks env when env isn't empty: an older unit started it, and the restart puts it
// on the unit systemd holds now. One whose binary can't be read is most likely on its way out, and is left
// to the wait.
func coreOnto(ctx context.Context, proc, digest, env string) (liveCore, error) {
	pid, runs, err := coreProcess(ctx, proc)
	if err != nil || runs == coreStopped || runs == coreUnknown {
		return runs, err
	}
	if string(runs) == digest && (env == "" || !gateway.LacksEnv(proc, pid, env)) {
		return runs, nil
	}
	_, err = daemon.RunTool(ctx, "systemctl", "try-restart", gateway.CoreUnitName)
	return runs, err
}

// coreEnv is the environment the core unit a release writes gives the core, empty when bootstrap.json
// can't say where its run dir is.
func coreEnv(dataDir string) string {
	b, err := daemon.LoadBootstrap(dataDir)
	if err != nil {
		return ""
	}
	return gateway.CoreAssetEnv(b.RunDir)
}

// coreEnvStale says the core's process runs without the environment the core unit gives it now.
func coreEnvStale(ctx context.Context, dataDir, proc string) bool {
	pid, _, err := coreProcess(ctx, proc)
	env := coreEnv(dataDir)
	return err == nil && pid != 0 && env != "" && gateway.LacksEnv(proc, pid, env)
}

// switchCore puts the upgrade's core to work. A core the record requires must come to run it and stay
// up: the daemon, which answers by now, starts one that doesn't run. With none required nothing about
// what runs fails the upgrade, and a core that is new to the gateway must only be the pinned one on disk.
func switchCore(ctx context.Context, dataDir, proc, digest string, required, isNew bool, steady steadiness) error {
	_, err := coreOnto(ctx, proc, digest, coreEnv(dataDir))
	if required {
		if err != nil {
			return err
		}
		return waitCoreSteady(ctx, proc, digest, steady)
	}
	if got := fileSHA(filepath.Join(dataDir, "current", bundleCore)); isNew && got != digest {
		return fmt.Errorf("the core current names has digest %q, not %s", got, digest)
	}
	return nil
}

// coreRequired decides, before anything is touched, whether a core must be up once the switch is over:
// one runs now, and the stored configuration needs it. A core that runs over a configuration that can't
// be read is taken to be needed.
func coreRequired(ctx context.Context, coreNeeded func(context.Context, string) (bool, error), dataDir string, live liveCore) bool {
	if live == coreStopped {
		return false
	}
	needed, err := coreNeeded(ctx, dataDir)
	return needed || err != nil
}

// coreBack makes the core run the core current names again, within the boot the record was written in:
// one running another core restarts. A required one that runs no more may have failed into its start
// limit, which is cleared, and with start it starts. After a reboot nothing of then runs, and the daemon
// starts the one it needs.
func coreBack(ctx context.Context, dataDir, proc string, start bool) error {
	record, err := readRecord(dataDir)
	if err != nil || record.Boot != bootID(proc) {
		return err
	}
	runs, err := coreOnto(ctx, proc, currentCore(dataDir), "")
	if err != nil || runs != coreStopped || !record.CoreRequired {
		return err
	}
	daemon.RunTool(ctx, "systemctl", "reset-failed", gateway.CoreUnitName)
	if !start {
		return nil
	}
	_, err = daemon.RunTool(ctx, "systemctl", "start", gateway.CoreUnitName)
	return err
}

// waitCoreBack waits for a required core to stay up on the core current names, whatever it looks
// like now: one an earlier run restarted and didn't wait out is owed the wait again.
func waitCoreBack(ctx context.Context, dataDir, proc string, steady steadiness) error {
	record, err := readRecord(dataDir)
	if err != nil || record.Boot != bootID(proc) || !record.CoreRequired {
		return err
	}
	return waitCoreSteady(ctx, proc, currentCore(dataDir), steady)
}

// coreToDaemon is a recovery's wait for a required core. It runs before the put-back release's daemon
// has written the core's configuration, so the core runs on what the candidate left, which may be what
// keeps it from staying up: rules on lists the put-back unit gives it no way to find. One that doesn't
// stay up is stopped, as one that runs no more is left, for that daemon to start on its own.
func coreToDaemon(ctx context.Context, dataDir, proc string, steady steadiness) error {
	record, err := readRecord(dataDir)
	if err != nil || record.Boot != bootID(proc) || !record.CoreRequired {
		return err
	}
	if pid, _, err := coreProcess(ctx, proc); err != nil || pid == 0 {
		return err
	}
	if err := waitCoreSteady(ctx, proc, currentCore(dataDir), steady); err == nil || ctx.Err() != nil {
		return ctx.Err()
	}
	if _, err := daemon.RunTool(ctx, "systemctl", "stop", gateway.CoreUnitName); err != nil {
		return err
	}
	daemon.RunTool(ctx, "systemctl", "reset-failed", gateway.CoreUnitName)
	return nil
}

// planRecover is what the unit's pre-start runs at every start, and the owner over SSH: it finishes
// what the journal says an install or upgrade cut short left. It never restarts or waits for the
// daemon it runs before, and does nothing under a lifecycle command, which owns its own rollback.
//
//   - A switch that ended, on either release, says so again, and the record goes.
//   - A switch whose candidate answered took, and is kept: state.db holds what was written under it.
//   - A switch whose current names one of its candidates goes back: current first, then every link and
//     unit as it was, a reload, state.db as the put-back release left it, and the core back within the
//     same boot. That release's daemon hasn't written the core's configuration yet, so a core is neither
//     started nor waited out on the candidate's: one that doesn't stay up stops, for that daemon to start.
//     With nothing current before, no daemon comes, and neither the hook nor the runtime stays.
//     A put-back that began and didn't finish does all of it again, whatever current names, and is
//     restored only once all of it has run. The put-back release's daemon says rolledBack once it runs,
//     so the record stays for it.
//   - A restored release owes only its answer. Once systemd has started its daemon, another start
//     before that answer says putBackFailed. Until then nothing has failed, and nothing is said.
//   - A switch that never began changed nothing the gateway runs from: refused, and the record goes.
func planRecover(request LifecycleRequest) (LifecyclePlan, error) {
	dataDir := request.DataDir
	plan := LifecyclePlan{Action: Recover}
	if _, err := os.Stat(lifecycle.JournalDir(dataDir)); errors.Is(err, os.ErrNotExist) {
		return plan, nil
	}
	record, err := readRecord(dataDir)
	if err != nil {
		return plan, err
	}
	candidate, prior := record.candidate(), record.prior(dataDir)
	plan.Prior = prior
	forget := lifecycleStep{"forget the record", func(context.Context) error { return dropJournal(dataDir) }}
	tell := func(ended outcome, message string) lifecycleStep {
		return lifecycleStep{fmt.Sprintf("say %s: %s", ended, message), func(context.Context) error { return record.say(ended, message) }}
	}
	switch {
	case record.Phase.ended():
		plan.steps = []lifecycleStep{{fmt.Sprintf("say how the switch to release %s ended: %s. Then forget it", candidate, record.Phase), func(context.Context) error {
			return record.end(dataDir, record.Phase)
		}}}
	case record.answered(dataDir):
		plan.steps = []lifecycleStep{{fmt.Sprintf("keep release %s, which answered since its switch: say landed, then forget the switch and its copy of state.db", candidate), func(context.Context) error {
			return record.end(dataDir, phaseCommitted)
		}}}
	case !record.began(dataDir):
		plan.steps = []lifecycleStep{tell(outcomeRefused, fmt.Sprintf("the upgrade to release %s stopped before its switch, and changed nothing the gateway runs from", candidate)), forget}
	case record.Phase == phaseRestored && record.back(dataDir):
		if _, err := os.Stat(journalState(dataDir)); err == nil {
			plan.steps = []lifecycleStep{restoringState(dataDir, prior)}
		}
		plan.steps = append(plan.steps, record.liftingGuard(request, prior)...)
		if _, err := os.Stat(startedMark(dataDir)); err != nil {
			break
		}
		message := fmt.Sprintf("the switch to release %s didn't finish. Release %s is back and was started, but hasn't said it answers", candidate, prior)
		if said, _ := os.ReadFile(record.Outcome); !bytes.Contains(said, []byte(string(outcomePutBackFailed))) {
			plan.steps = append(plan.steps, tell(outcomePutBackFailed, message))
		}
	case slices.Contains(record.Selected, lifecycle.CurrentRelease(dataDir)), record.Phase == phaseRestoring && record.back(dataDir):
		goes := "nothing is current again"
		if prior != "" {
			goes = "release " + prior + " is current again"
		}
		plan.steps = []lifecycleStep{
			{fmt.Sprintf("put back all the record holds, current first: %s, with its core link and the units", goes), func(context.Context) error { return putBack(dataDir) }},
			{"reload systemd's units", reloadUnits},
		}
		if _, err := os.Stat(journalState(dataDir)); err == nil {
			plan.steps = append(plan.steps, restoringState(dataDir, prior))
		}
		if prior == "" {
			plan.steps = append(plan.steps, request.removeHook(), request.clearRuntime(), forget)
		} else {
			plan.steps = append(plan.steps,
				lifecycleStep{"put the core back on the core current names, in the boot of the switch: restart it if it runs another. One the switch required that runs no more is left for the daemon to start", func(ctx context.Context) error {
					return coreBack(ctx, dataDir, request.proc, false)
				}},
				lifecycleStep{"wait for a core the switch required to stay up. One that doesn't, on the configuration the candidate left, stops for the daemon to start", func(ctx context.Context) error {
					return coreToDaemon(ctx, dataDir, request.proc, request.steady)
				}},
			)
			plan.steps = append(plan.steps, record.liftingGuard(request, prior)...)
			plan.steps = append(plan.steps, lifecycleStep{fmt.Sprintf("record that all of it is back, for release %s's daemon to say so once it answers", prior), func(context.Context) error {
				record, err := readRecord(dataDir)
				if err != nil {
					return err
				}
				return record.enter(dataDir, phaseRestored)
			}})
		}
		for i, s := range plan.steps {
			plan.steps[i].do = func(ctx context.Context) error {
				err := s.do(ctx)
				if err != nil {
					err = errors.Join(err, record.say(outcomePutBackFailed, fmt.Sprintf("the switch to release %s didn't finish, and putting back failed at %s: %v", candidate, s.say, err)))
				}
				return err
			}
		}
	default:
		plan.steps = []lifecycleStep{tell(outcomePutBackFailed, fmt.Sprintf("current names release %s, which the switch to release %s neither selected nor put back", lifecycle.CurrentRelease(dataDir), candidate)), forget}
	}
	return plan, nil
}

// restoringState is the step that gives the put-back release its state.db again.
func restoringState(dataDir, prior string) lifecycleStep {
	return lifecycleStep{fmt.Sprintf("put back state.db as release %s left it, unless %s runs: then its next start does", prior, daemonUnitName), func(ctx context.Context) error {
		return restoreState(ctx, dataDir)
	}}
}

// ConfirmPutBack is a release's daemon saying it answers, once its socket listens: a switch recover put
// back is rolledBack only then, and a switch to this release took, and is kept. No other process says it,
// so it is owed until it is said or another command ends the switch: a try that met the lock held, as the
// update's stop-post holds it to look at the record, or that couldn't write, is made again until ctx ends.
func (Installer) ConfirmPutBack(ctx context.Context, dataDir, lockPath string, running *string) {
	for logged := ""; ; {
		err := confirmPutBack(dataDir, lockPath, running)
		if err != nil && outcomeOf(err) != outcomeBusy && err.Error() != logged {
			logged = err.Error()
			log.Printf("the put-back switch's record: %v", err)
		}
		if owed := (owedError{}); !errors.As(err, &owed) {
			return
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(confirmPause):
		}
	}
}

const confirmPause = time.Second

// owedError is a try that left the put-back still to be said.
type owedError struct{ err error }

func (e owedError) Error() string { return e.err.Error() }
func (e owedError) Unwrap() error { return e.err }

// confirmPutBack is one try. Under a lifecycle command it says nothing, since that command owns the record,
// but a candidate leaves word that it answered first.
func confirmPutBack(dataDir, lockPath string, running *string) (err error) {
	if _, err := os.Stat(lifecycle.JournalDir(dataDir)); err != nil {
		return nil
	}
	if err := markAnswered(dataDir, running); err != nil {
		return owedError{err}
	}
	lock, err := lifecycle.Hold(lockPath, 0)
	if err != nil {
		return owedError{err}
	}
	defer func() { err = errors.Join(err, lifecycle.Drop(lock, lockPath)) }()
	record, err := readRecord(dataDir)
	if err != nil {
		return err
	}
	// A keep cut after its record said committed still owes saying so and forgetting the switch.
	kept := record.Phase == phaseCommitted && lifecycle.CurrentRelease(dataDir) == record.candidate()
	if running != nil && *running == record.candidate() && (record.answered(dataDir) || kept) {
		if err := record.end(dataDir, phaseCommitted); err != nil {
			return owedError{err}
		}
		return nil
	}
	prior := record.prior(dataDir)
	answers := record.Phase == phaseRestored || record.Phase == phaseRolledBack // An earlier try may have got that far.
	if !answers || prior == "" || !record.back(dataDir) || running == nil || *running != prior {
		return nil
	}
	if err := record.end(dataDir, phaseRolledBack); err != nil {
		return owedError{err}
	}
	return nil
}

// markAnswered writes that running answers, when it is the candidate of a switch still open and current
// names it. It reads the record without the lock, and writes only the mark beside it.
func markAnswered(dataDir string, running *string) error {
	record, err := readRecord(dataDir)
	if err != nil || running == nil || record.Phase != phaseSwitching || *running != record.candidate() || lifecycle.CurrentRelease(dataDir) != *running {
		return nil
	}
	if raw, err := os.ReadFile(answeredMark(dataDir)); err == nil && string(raw) == *running {
		return nil
	}
	return durable.WriteFileAtomic(answeredMark(dataDir), []byte(*running), 0o600)
}
