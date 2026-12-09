package daemon

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"sidegate/internal/domain"
)

// C38: what the installer reads of state.db is a copy it makes beside the file, on the filesystem that
// holds it, not in a temporary directory that may be small, in memory or missing. It leaves nothing there.
func TestTheStoredStateIsCopiedBesideIt(t *testing.T) {
	dir := t.TempDir()
	storeSlot(t, dir, domain.BlockExit(), domain.Blocked())
	t.Setenv("TMPDIR", filepath.Join(t.TempDir(), "missing"))
	before, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	if needed, err := CoreNeeded(context.Background(), dir); err != nil || !needed {
		t.Errorf("with no temporary directory: needed %t, %v", needed, err)
	}
	if after, err := os.ReadDir(dir); err != nil || len(after) != len(before) {
		t.Errorf("the copy stayed: %v, %v", after, err)
	}
}
