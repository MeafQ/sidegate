package install

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"

	"sidegate/internal/lifecycle"
)

const (
	DefaultDataDir = "/data/sidegate"
	commandPath    = "/usr/local/bin/" + lifecycle.CommandName
)

// The relative link moves with the release or journal, including when a
// recovery binary is replaced atomically during a second upgrade.
func linkCommand(dir string) error {
	return symlinkAtomic(bundleDaemon, filepath.Join(dir, lifecycle.CommandName))
}

// RestoreCommand repairs a missing link on an ordinary daemon start. While a
// switch is in flight, only the installer can tell which release will stay.
func RestoreCommand(dataDir string, out io.Writer) {
	if dataDir != DefaultDataDir || lifecycle.RunningRelease(dataDir) == nil {
		return
	}
	if _, err := os.Lstat(commandPath); err == nil {
		return
	}
	if _, err := os.Stat(lifecycle.JournalDir(dataDir)); errors.Is(err, os.ErrNotExist) {
		ensureCommand(commandPath, dataDir, out)
	}
}

// The link follows current across releases and rollbacks. A command already
// owned by the operator or a read-only /usr must not stop the gateway.
func ensureCommand(path, dataDir string, out io.Writer) {
	target := filepath.Join(dataDir, "current", bundleDaemon)
	if dest, _ := os.Readlink(path); dest == target {
		return
	}
	err := os.MkdirAll(filepath.Dir(path), 0o755)
	if err == nil {
		// Symlink fails atomically if another entry occupies the name.
		err = os.Symlink(target, path)
	}
	if err != nil {
		fmt.Fprintf(out, "Cannot install %s (%v). Run %s instead.\n", path, err, lifecycle.CurrentCommand(dataDir))
	}
}

func (r LifecycleRequest) commandStep() lifecycleStep {
	if r.Action == Uninstall {
		return lifecycleStep{"remove " + r.commandPath + " if it still points to this installation", func(context.Context) error {
			if dest, _ := os.Readlink(r.commandPath); dest == filepath.Join(r.DataDir, "current", bundleDaemon) {
				return os.Remove(r.commandPath)
			}
			return nil
		}}
	}
	return lifecycleStep{"link " + r.commandPath + " to the current release if the name is free", func(context.Context) error {
		ensureCommand(r.commandPath, r.DataDir, r.Out)
		return nil
	}}
}
