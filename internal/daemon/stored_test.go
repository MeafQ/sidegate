package daemon

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"sidegate/internal/domain"
)

// storeSlot stores one slot in state.db, with the selection its daemon last gave it.
func storeSlot(t *testing.T, dataDir string, exit domain.Exit, selection domain.Selection) {
	t.Helper()
	ctx := context.Background()
	st, q, err := openStore(ctx, dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer st.close()
	defer q.close()
	intent, err := domain.NewIntent("EU", exit, nil)
	if err != nil {
		t.Fatal(err)
	}
	allocation, err := domain.Allocate(nil, nil, domain.SlotKeys{})
	if err != nil {
		t.Fatal(err)
	}
	row := slotRow{Slot: domain.Slot{ID: "eu", Version: 1, Intent: intent, Allocation: allocation}, routeState: routeState{Selection: selection}}
	tx := transaction{Slots: []slotRow{row}}
	if id, ok := exit.Server(); ok {
		tx.Lineages = []domain.Lineage{lineage(t, string(id), "aurora", "NL", "a.example")}
		url := domain.SecretRef("source/aurora/url")
		tx.Sources = []domain.Source{{ID: "aurora", Revision: 1, Name: "Aurora", Origin: domain.RemoteOrigin(domain.Remote{Location: url, UserAgent: "x", RefreshEvery: time.Hour})}}
		tx.Secrets = map[domain.SecretRef]domain.Secret{url: domain.NewSecret("https://aurora.example/source")}
	}
	if err := st.commit(ctx, tx); err != nil {
		t.Fatal(err)
	}
}

// The stored slots say whether the core has anything to run, which an upgrade reads before it touches
// anything: a slot off the VPN, or a probe route of a closed slot's Exit, needs it, and a source Exit with
// no servers asks for none. A data dir with no state.db needs none, and a slot the owner deleted no more.
func TestTheCoreIsNeededByWhatTheSlotsAsk(t *testing.T) {
	ctx := context.Background()
	closed := domain.Closed(domain.NoUsableServer)
	if needed, err := CoreNeeded(ctx, t.TempDir()); err != nil || needed {
		t.Errorf("with no state.db: %t, %v", needed, err)
	}
	for name, c := range map[string]struct {
		exit      domain.Exit
		selection domain.Selection
		needed    bool
	}{
		"a slot off the VPN":             {domain.BlockExit(), domain.Blocked(), true},
		"a slot on the WAN":              {domain.DirectExit(), domain.Direct(), true},
		"a probe route of a closed slot": {domain.ServerExit("a"), closed, true},
		"a source Exit with no servers":  {domain.SourceExit("aurora"), closed, false},
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			storeSlot(t, dir, c.exit, c.selection)
			if needed, err := CoreNeeded(ctx, dir); err != nil || needed != c.needed {
				t.Errorf("needed %t, %v, want %t", needed, err, c.needed)
			}
			st, q, err := openStore(ctx, dir)
			if err != nil {
				t.Fatal(err)
			}
			if err := st.commit(ctx, transaction{DeletedSlots: []domain.SlotID{"eu"}}); err != nil {
				t.Fatal(err)
			}
			st.close()
			q.close()
			if needed, err := CoreNeeded(ctx, dir); err != nil || needed {
				t.Errorf("after the slot went: %t, %v", needed, err)
			}
		})
	}
}

// What an upgrade's plan reads of state.db is a copy, beside it and gone after, so the file stays as the
// release it replaces left it, and the switch keeps it to put back.
func TestCoreNeededLeavesTheStateAsItWas(t *testing.T) {
	dir := t.TempDir()
	storeSlot(t, dir, domain.BlockExit(), domain.Blocked())
	before, err := os.ReadFile(StatePath(dir))
	if err != nil {
		t.Fatal(err)
	}
	if needed, err := CoreNeeded(context.Background(), dir); err != nil || !needed {
		t.Fatalf("needed %t, %v", needed, err)
	}
	if after, err := os.ReadFile(StatePath(dir)); err != nil || !bytes.Equal(before, after) {
		t.Errorf("reading it changed state.db: %v", err)
	}
	if copies, err := filepath.Glob(filepath.Join(dir, ".state-copy-*")); err != nil || len(copies) != 0 {
		t.Errorf("copies left behind: %v %v", copies, err)
	}
}
