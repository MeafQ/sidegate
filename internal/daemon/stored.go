package daemon

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"

	"sidegate/internal/domain"
)

// What the installer reads of state.db while no daemon may run on it.

const copyPrefix = ".state-copy-"

// sweepCopies removes the copies a killed installer left, each with every credential of its state.db.
func sweepCopies(dataDir string) error {
	entries, err := os.ReadDir(dataDir)
	if err != nil {
		return err
	}
	var errs []error
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), copyPrefix) {
			errs = append(errs, os.RemoveAll(filepath.Join(dataDir, e.Name())))
		}
	}
	return errors.Join(errs...)
}

// storedState reads state.db, and is empty where there is none. It reads a copy: opening the file
// itself would migrate it, and a switch keeps state.db as the release it replaces left it. The copy goes
// beside the file, on the filesystem whose room an upgrade checks, not in a temporary directory that may
// be small, held in memory, or missing.
func storedState(ctx context.Context, dataDir string, t timings) (durableState, world, error) {
	if _, err := os.Stat(StatePath(dataDir)); errors.Is(err, os.ErrNotExist) {
		return durableState{}, world{}, nil
	} else if err != nil {
		return durableState{}, world{}, err
	}
	if err := sweepCopies(dataDir); err != nil {
		return durableState{}, world{}, err
	}
	dir, err := os.MkdirTemp(dataDir, copyPrefix)
	if err != nil {
		return durableState{}, world{}, err
	}
	defer os.RemoveAll(dir)
	if err := CopyState(ctx, dataDir, StatePath(dir)); err != nil {
		return durableState{}, world{}, err
	}
	st, q, err := openStore(ctx, dir)
	if err != nil {
		return durableState{}, world{}, err
	}
	defer st.close()
	defer q.close()
	return st.recover(ctx, time.Now(), t)
}

// StoredSlots is best effort: without state.db, teardown still removes whatever is in
// our link group.
func StoredSlots(ctx context.Context, dataDir string) []domain.Slot {
	state, _, err := storedState(ctx, dataDir, defaultTimings())
	if err != nil {
		return nil
	}
	var slots []domain.Slot
	for _, row := range state.slots {
		slots = append(slots, row.Slot)
	}
	return slots
}

// CopyState writes state.db whole into path, as of its last commit and without changing it. The last
// connection to close takes away the WAL and shared memory a read-only one would leave behind.
func CopyState(ctx context.Context, dataDir, path string) error {
	db, err := openState(StatePath(dataDir), "_pragma=busy_timeout(5000)")
	if err != nil {
		return err
	}
	_, err = db.ExecContext(ctx, `VACUUM INTO ?`, path)
	return errors.Join(err, db.Close())
}

// CoreNeeded says whether the stored state gives the core anything to run: the plan a daemon that
// starts on it would first send, as sendPlans makes it, needs the core as the runtime judges it.
func CoreNeeded(ctx context.Context, dataDir string) (bool, error) {
	b, err := LoadBootstrap(dataDir)
	if err != nil {
		return false, err
	}
	state, world, err := storedState(ctx, dataDir, b.Timings.apply())
	if err != nil {
		return false, err
	}
	c := newController(nil, state, world, &App{bootstrap: b}, targetsOf(b.ProbeTargets))
	c.key.syncer, _ = OpenSyncer(b)
	plan, err := c.nextPlan()
	if err != nil {
		return false, err
	}
	return plan.NeedsCore(c.now()), nil
}
