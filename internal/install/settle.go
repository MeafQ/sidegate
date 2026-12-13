package install

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"time"

	"sidegate/internal/daemon"
	"sidegate/internal/durable"
	"sidegate/internal/lifecycle"
)

// Installer is what cmd/sidegated hands the daemon and its updater: the parts of an update that are a
// bundle's and a switch's.
type Installer struct{}

var _ daemon.Installer = Installer{}

// RestartsCore is the upgrade's own answer for a release with this core.
func (Installer) RestartsCore(ctx context.Context, dataDir, proc, core string) (bool, error) {
	state, err := readInstallation(dataDir)
	if err != nil {
		return false, err
	}
	base, err := readSwitchBase(ctx, dataDir, proc, state)
	return base.restartsCore(core), err
}

// UnpackDaemon puts the bundle's own sidegated at to, which the update job asks its version and runs.
func (Installer) UnpackDaemon(bundle, to string) error {
	found := false
	err := walkBundle(bundle, func(name string, content io.Reader) error {
		if name != bundleDaemon {
			return nil
		}
		found = true
		return durable.CopyAtomic(to, content, 0o755)
	})
	if err == nil && !found {
		err = fmt.Errorf("%s has no %s", bundle, bundleDaemon)
	}
	return err
}

// SettleUpdate is the update job's stop-post, which the journal's own sidegated runs. A journal that is
// still there once the job is gone is a switch nobody finishes: the candidate's daemon may run and never
// answer, which systemd never restarts. Restarting it runs the recovery before its start. Another
// lifecycle command owns the journal while it holds the lock, and one that ends without finishing it is
// waited out. A put-back release that only has to answer is owed nothing more.
func SettleUpdate(ctx context.Context, dataDir string, out io.Writer) error {
	return settleUpdate(ctx, dataDir, lifecycle.LockPath, out)
}

const settleTries = 5

// settlePause is a variable only so a test needn't wait it out.
var settlePause = time.Second

func settleUpdate(ctx context.Context, dataDir, lockPath string, out io.Writer) error {
	for range settleTries {
		// The lock is only looked at. The recovery takes it itself.
		lock, err := lifecycle.Wait(ctx, lockPath, 0)
		if err != nil {
			return err
		}
		record, rerr := readRecord(dataDir)
		if err := lifecycle.Drop(lock, lockPath); err != nil {
			return err
		}
		if _, err := os.Stat(lifecycle.JournalDir(dataDir)); errors.Is(err, os.ErrNotExist) || rerr == nil && record.Phase == phaseRestored {
			return nil
		}
		if rerr != nil {
			return rerr
		}
		fmt.Fprintf(out, "- restart %s, so its recovery puts back the switch to release %s the update left\n", daemonUnitName, record.candidate())
		if _, err := daemon.RunTool(ctx, "systemctl", "restart", daemonUnitName); err != nil {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(settlePause):
		}
	}
	return fmt.Errorf("the switch the update left is still to be put back: %s recover --yes", lifecycle.JournalBinary(dataDir))
}
