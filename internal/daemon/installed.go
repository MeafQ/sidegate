package daemon

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
	"time"
)

// Installer is what the daemon and the updater ask of internal/install, which cmd/sidegated wires in: the
// installer owns a bundle's format and the journal of a switch.
type Installer interface {
	// RestartsCore is an upgrade's own answer for a release with core digest: whether it restarts the core.
	RestartsCore(ctx context.Context, dataDir, proc, core string) (bool, error)
	// UnpackDaemon puts the bundle's own sidegated at to.
	UnpackDaemon(bundle, to string) error
	// ConfirmPutBack is the put-back release's daemon saying it answers, once its socket listens.
	ConfirmPutBack(ctx context.Context, dataDir, lockPath string, running *string)
}

// A data dir's releases: releases/<id> holds each one's sidegated beside a link to its core, and current
// names the one the units run.
const (
	BinaryName    = "sidegated"
	MaxBundleFile = 256 << 20
	// RollbackLimit is how long an upgrade's rollback may run, a cancel's included.
	RollbackLimit     = 2 * time.Minute
	LifecycleLockPath = "/run/sidegate-lifecycle.lock"
)

func ReleaseDir(dataDir, release string) string { return filepath.Join(dataDir, "releases", release) }

// JournalDir is the journal of a switch, there only while one is unfinished.
func JournalDir(dataDir string) string { return filepath.Join(dataDir, "rollback") }

// journalBinary is the sidegated the journal carries to put its switch back.
func journalBinary(dataDir string) string { return filepath.Join(JournalDir(dataDir), BinaryName) }

// CurrentRelease is empty when nothing is installed.
func CurrentRelease(dataDir string) string {
	target, err := os.Readlink(filepath.Join(dataDir, "current"))
	if err != nil {
		return ""
	}
	return filepath.Base(target)
}

// runningRelease names the release under releases/ this process runs from, or is nil for a
// daemon run from anywhere else. It reads the executable, not current, which an upgrade moves
// before it restarts the daemon.
func runningRelease(dataDir string) *string {
	exe, err := os.Executable()
	if err == nil {
		exe, err = filepath.EvalSymlinks(exe)
	}
	if err != nil {
		return nil
	}
	releases, err := filepath.EvalSymlinks(filepath.Join(dataDir, "releases"))
	if err != nil || filepath.Base(exe) != BinaryName || filepath.Dir(filepath.Dir(exe)) != releases {
		return nil
	}
	release := filepath.Base(filepath.Dir(exe))
	return &release
}

// ErrLifecycleBusy is another command holding the lifecycle lock.
var ErrLifecycleBusy = errors.New("another install, upgrade or uninstall holds the lifecycle lock")

// HoldLifecycle holds the lock install, upgrade and uninstall run under, from planning to the last
// step, so no two of them, nor the updater, change the release at once. It is flock's and not
// fcntl's, so it belongs to the open file: the updater's copy and the copy its upgrade child gets on
// fd are one lock, and closing either releases nothing while the other is open. Nobody unlocks
// it, since that would release the other copy too: it goes when the last copy closes.
//
// A command that took it by its path removes the file as it lets go (DropLifecycle), so the file
// another opened may be gone or replaced by the time it locks it. Only the file at the path is the
// lock: a taker that locked any other opens the path again.
func HoldLifecycle(path string, fd int) (*os.File, error) {
	if fd != 0 {
		// An inherited descriptor survives exec, and a tool this run starts and leaves running
		// would hold the lock after it.
		syscall.CloseOnExec(fd)
		lock := os.NewFile(uintptr(fd), path)
		held, err := lock.Stat()
		want, werr := os.Stat(path)
		if err = errors.Join(err, werr); err == nil && !os.SameFile(held, want) {
			err = errors.New("it is another file")
		}
		if err != nil {
			lock.Close()
			return nil, fmt.Errorf("descriptor %d isn't the lifecycle lock %s: %w", fd, path, err)
		}
		if err := flockLifecycle(lock, path); err != nil {
			return nil, err
		}
		return lock, nil
	}
	for {
		lock, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE, 0o600)
		if err != nil {
			return nil, fmt.Errorf("the lifecycle lock: %w", err)
		}
		lockOpened()
		if err := flockLifecycle(lock, path); err != nil {
			return nil, err
		}
		held, err := lock.Stat()
		at, aerr := os.Stat(path)
		if err == nil && aerr == nil && os.SameFile(held, at) {
			return lock, nil
		}
		lock.Close()
		if err := errors.Join(err, aerr); err != nil && !errors.Is(err, os.ErrNotExist) {
			return nil, fmt.Errorf("the lifecycle lock: %w", err)
		}
	}
}

// lockOpened runs between opening the lock's file and locking it. It is a variable only so a test
// can let another command take and drop the lock there.
var lockOpened = func() {}

func flockLifecycle(lock *os.File, path string) error {
	err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
	if err == nil {
		return nil
	}
	lock.Close()
	if errors.Is(err, syscall.EWOULDBLOCK) {
		return fmt.Errorf("%w %s", ErrLifecycleBusy, path)
	}
	return fmt.Errorf("the lifecycle lock: %w", err)
}

// DropLifecycle lets go of a lock this process took by its path and handed to no one. It removes
// the file while it still holds it, so an uninstall leaves nothing in /run, and the next command
// makes the file again.
func DropLifecycle(lock *os.File, path string) error {
	defer lock.Close()
	return RemoveIfPresent(path)
}

// WaitLifecycle takes the lifecycle lock, and waits as long as limit for another command to let it go. A
// limit of 0 waits until ctx ends.
func WaitLifecycle(ctx context.Context, path string, limit time.Duration) (*os.File, error) {
	until := time.Now().Add(limit)
	for {
		lock, err := HoldLifecycle(path, 0)
		if !errors.Is(err, ErrLifecycleBusy) || limit > 0 && !time.Now().Before(until) {
			return lock, err
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(100 * time.Millisecond):
		}
	}
}

// lifecycleHeld says whether a command holds the lifecycle lock. Its file is there only while one does, or
// after one was killed, and only then is the lock itself tried, so a look gets in no command's way.
func lifecycleHeld(path string) (bool, error) {
	if _, err := os.Stat(path); errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	lock, err := HoldLifecycle(path, 0)
	if errors.Is(err, ErrLifecycleBusy) {
		return true, nil
	}
	if err != nil {
		return false, err
	}
	return false, DropLifecycle(lock, path)
}
