package daemon

import (
	"context"
	"errors"
	"os"
	"time"

	"sidegate/internal/domain"
)

// What the installer reads of state.db while no daemon may run on it.

// storedState reads state.db, and is empty where there is none. It reads a copy: opening the file
// itself would migrate it, and a switch keeps state.db as the release it replaces left it. The copy goes
// beside the file, on the filesystem whose room an upgrade checks, not in a temporary directory that may
// be small, held in memory, or missing.
func storedState(ctx context.Context, dataDir string) (durableState, world, error) {
	if _, err := os.Stat(StatePath(dataDir)); errors.Is(err, os.ErrNotExist) {
		return durableState{}, world{}, nil
	} else if err != nil {
		return durableState{}, world{}, err
	}
	dir, err := os.MkdirTemp(dataDir, ".state-copy-")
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
	return st.recover(ctx, time.Now(), defaultTimings())
}

// StoredSlots is best effort: without state.db, teardown still removes whatever is in
// our link group.
func StoredSlots(ctx context.Context, dataDir string) []domain.Slot {
	state, _, err := storedState(ctx, dataDir)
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

// CoreNeeded says whether the stored slots and sources give the core anything to run, as
// controller.desired plans it: a probe route of an Exit in use, a server a route still serves on, or a
// route off the VPN whose slot's VPN Client is there when UniFi makes them.
func CoreNeeded(ctx context.Context, dataDir string) (bool, error) {
	b, err := LoadBootstrap(dataDir)
	if err != nil {
		return false, err
	}
	state, world, err := storedState(ctx, dataDir)
	if err != nil || len(world.probes) > 0 {
		return len(world.probes) > 0, err
	}
	syncer, _ := OpenSyncer(b)
	for _, row := range state.slots {
		for _, use := range row.uses(world.routes) {
			selection := row.route(use.Rule).Selection
			ref, serving := selection.Server()
			l, known := world.catalogue.Lookup(ref.Lineage)
			switch {
			case serving && known && l.Ref == ref && l.Presence != domain.Tombstone:
				return true, nil
			case selection.OffVPN() && (syncer == nil || row.Slot.Allocation.NetworkID != ""):
				return true, nil
			}
		}
	}
	return false, nil
}
