// Package lifecycle owns what install, upgrade, uninstall and the updater share: a data dir's
// release layout and the lock they all change it under.
package lifecycle

import (
	"os"
	"path/filepath"
	"time"
)

// A data dir's releases: releases/<id> holds each one's sidegated beside a link to its core, and current
// names the one the units run.
const (
	// The release archive and systemd units use BinaryName. The command in
	// each release and recovery directory points at that same executable.
	BinaryName    = "sidegated"
	CommandName   = "sidegate"
	MaxBundleFile = 256 << 20
	// RollbackLimit is how long an upgrade's rollback may run, a cancel's included.
	RollbackLimit = 2 * time.Minute
	LockPath      = "/run/sidegate-lifecycle.lock"
)

func CurrentCommand(dataDir string) string { return filepath.Join(dataDir, "current", CommandName) }

func ReleaseDir(dataDir, release string) string { return filepath.Join(dataDir, "releases", release) }

// JournalDir is the journal of a switch, there only while one is unfinished.
func JournalDir(dataDir string) string { return filepath.Join(dataDir, "rollback") }

// JournalBinary is the sidegated the journal carries to put its switch back.
func JournalBinary(dataDir string) string { return filepath.Join(JournalDir(dataDir), BinaryName) }

// CurrentRelease is empty when nothing is installed.
func CurrentRelease(dataDir string) string {
	target, err := os.Readlink(filepath.Join(dataDir, "current"))
	if err != nil {
		return ""
	}
	return filepath.Base(target)
}

// RunningRelease names the release under releases/ this process runs from, or is nil for a
// daemon run from anywhere else. It reads the executable, not current, which an upgrade moves
// before it restarts the daemon.
func RunningRelease(dataDir string) *string {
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
