package daemon

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"testing"

	"sidegate/internal/domain"
	gateway "sidegate/internal/runtime"
)

// A slot the runtime reports removed takes its keys with it: from memory, from the secrets table, and
// from the file's bytes, which the commit owes in its own transaction, so a restart before the erase
// still pays it.
func TestARemovedSlotsKeysAreForgottenAndErasedAcrossARestart(t *testing.T) {
	dir := t.TempDir()
	r := newRig(t, dir)
	electA(t, r)
	ctx := context.Background()
	row := r.c.state.slots["eu"]
	refs := []domain.SecretRef{row.Slot.Allocation.Keys.HostPrivate, row.Slot.Allocation.Keys.ClientPrivate}
	var values []string
	for _, ref := range refs {
		value := r.c.state.secrets[ref].Reveal()
		if ref == "" || value == "" {
			t.Fatalf("eu holds no key at %q, so this test proves nothing", ref)
		}
		values = append(values, value)
	}
	if _, err := r.c.accept(ctx, r.c.now(), DeleteSlot{ID: "eu", Expected: row.Slot.Version}); err != nil {
		t.Fatal(err)
	}
	if err := r.c.applyReport(ctx, gateway.Report{Deleted: []domain.SlotID{"eu"}}); err != nil {
		t.Fatal(err)
	}
	if _, kept := r.c.state.slots["eu"]; kept {
		t.Fatal("slot kept after the runtime's ack")
	}
	for _, ref := range refs {
		if _, kept := r.c.state.secrets[ref]; kept {
			t.Errorf("the daemon still holds %s after the runtime's ack", ref)
		}
		if n := count(t, r.c.store.writer, `SELECT count(*) FROM secrets WHERE ref=?`, string(ref)); n != 0 {
			t.Errorf("state.db still has %s's row after the runtime's ack", ref)
		}
	}
	if r.c.store.owes != vacuumOwed || count(t, r.c.store.writer, `SELECT count(*) FROM meta WHERE key=? AND value=1`, eraseOwedKey) != 1 {
		t.Fatalf("the ack's commit owes %s, and its debt isn't in state.db", r.c.store.owes)
	}
	holding := 0
	for _, value := range values {
		holding += len(filesHolding(dir, value))
	}
	if holding == 0 {
		t.Fatal("no key reached state.db's files, so this test proves nothing")
	}

	r.close()
	r = newRigAt(t, dir, r.clock)
	if r.c.store.owes != vacuumOwed {
		t.Fatalf("after a restart, state.db owes %s, want the vacuum", r.c.store.owes)
	}
	r.settle()
	for _, value := range values {
		if got := filesHolding(dir, value); len(got) > 0 {
			t.Errorf("after the restart, a removed slot's key is still in %v", got)
		}
	}
	if r.c.store.owes != nothingOwed || count(t, r.c.store.writer, `SELECT count(*) FROM meta WHERE key=?`, eraseOwedKey) != 0 {
		t.Errorf("after the erase, state.db still owes %s", r.c.store.owes)
	}
}

// A keyless row the runtime reports removed goes with no secret to forget, so it owes no erase.
func TestAKeylessRemovedSlotOwesNoErase(t *testing.T) {
	r := newRig(t, t.TempDir())
	r.seed(lineage(t, "a", "s", "DE", "a.example"))
	if err := r.putGateway(domain.ServerExit("a"), domain.HostScope{Protect: true}); err != nil {
		t.Fatal(err)
	}
	r.settle()
	row, on := r.c.gateway()
	if !on || row.Slot.Allocation.Keys != (domain.SlotKeys{}) {
		t.Fatalf("the gateway's row: on %t, keys %+v", on, row.Slot.Allocation.Keys)
	}
	row.Deleting = true
	r.c.state.slots[hostSlotID] = row
	if err := r.c.applyReport(context.Background(), gateway.Report{Deleted: []domain.SlotID{hostSlotID}}); err != nil {
		t.Fatal(err)
	}
	if _, kept := r.c.state.slots[hostSlotID]; kept {
		t.Fatal("row kept after the runtime's ack")
	}
	if n := count(t, r.c.store.writer, `SELECT count(*) FROM slots WHERE id=?`, string(hostSlotID)); n != 0 {
		t.Fatal("state.db kept the row after the runtime's ack")
	}
	if r.c.store.owes != nothingOwed || count(t, r.c.store.writer, `SELECT count(*) FROM meta WHERE key=?`, eraseOwedKey) != 0 {
		t.Errorf("a keyless row's removal owes %s", r.c.store.owes)
	}
}

// Every DeletedSecrets owes the erase, whether or not its caller says so.
func TestACommitThatDeletesASecretOwesTheErase(t *testing.T) {
	r := newRig(t, t.TempDir())
	ctx := context.Background()
	if err := r.c.store.commit(ctx, transaction{Secrets: map[domain.SecretRef]domain.Secret{"k": domain.NewSecret("v")}}); err != nil {
		t.Fatal(err)
	}
	if r.c.store.owes != nothingOwed {
		t.Fatalf("a commit that forgot nothing owes %s", r.c.store.owes)
	}
	if err := r.c.store.commit(ctx, transaction{DeletedSecrets: []domain.SecretRef{"k"}}); err != nil {
		t.Fatal(err)
	}
	if r.c.store.owes != vacuumOwed || count(t, r.c.store.writer, `SELECT count(*) FROM meta WHERE key=? AND value=1`, eraseOwedKey) != 1 {
		t.Errorf("a commit that deleted a secret owes %s", r.c.store.owes)
	}
}

// A writer connection the pool replaces, as checkpoint does when it can't restore the busy timeout,
// opens with every per-connection setting the first one had.
func TestAReplacedWriterConnectionKeepsItsSettings(t *testing.T) {
	ctx := context.Background()
	st, q, err := openStore(ctx, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer q.close()
	defer st.close()
	conn, err := st.writer.Conn(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := conn.ExecContext(ctx, `CREATE TEMP TABLE marked(x)`); err != nil {
		t.Fatal(err)
	}
	conn.Raw(func(any) error { return driver.ErrBadConn })
	conn.Close()
	if err := st.writer.QueryRowContext(ctx, `SELECT 1 FROM temp.marked`).Scan(new(int)); err == nil || errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("the pool kept the dropped connection (%v), so this test proves nothing", err)
	}
	for pragma, want := range map[string]any{
		"journal_mode": "wal", "synchronous": "2", "foreign_keys": "1", "busy_timeout": "5000",
		"cache_size": "-512", "journal_size_limit": "4194304",
	} {
		var got string
		if err := st.writer.QueryRowContext(ctx, "PRAGMA "+pragma).Scan(&got); err != nil {
			t.Fatal(err)
		}
		if got != want {
			t.Errorf("on the replaced connection, %s is %s, want %s", pragma, got, want)
		}
	}
}

func count(t *testing.T, db *sql.DB, query string, args ...any) int {
	t.Helper()
	var n int
	if err := db.QueryRow(query, args...).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}
