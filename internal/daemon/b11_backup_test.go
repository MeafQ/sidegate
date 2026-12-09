package daemon

import (
	"bytes"
	"context"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

// b11Backup is where the daemon keeps state.db as a schema 17 release left it, before upgrading it.
func b11Backup(dir string) string { return filepath.Join(dir, "state.db.v17.bak") }

func b11Open(t *testing.T, dir string) error {
	t.Helper()
	st, q, err := openStore(context.Background(), dir)
	if err != nil {
		return err
	}
	q.close()
	st.close()
	return nil
}

// b11Read is the schema version and the kept tables' row counts of the file at path, read only.
func b11Read(t *testing.T, path string) (int, map[string]int) {
	t.Helper()
	db, err := openState(path, "mode=ro")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	return schemaVersion(t, db), tableCounts(t, db, kept...)
}

func b11NoLeftovers(t *testing.T, dir string) {
	t.Helper()
	matches, err := filepath.Glob(filepath.Join(dir, "state.db.*"))
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range matches {
		switch filepath.Base(m) {
		case "state.db.v17.bak":
		default:
			t.Errorf("%s left behind", filepath.Base(m))
		}
	}
}

// C19: opening a schema 17 state.db with no journal copy keeps the file as that release left it, in
// state.db.v17.bak, before the upgrade changes it. The copy is the whole file, mode 0600, with nothing
// staged left behind.
func TestB11_C19_AnUpgradeKeepsTheOlderStateFirst(t *testing.T) {
	dir := v17State(t)
	_, before := b11Read(t, StatePath(dir))
	if err := b11Open(t, dir); err != nil {
		t.Fatal(err)
	}
	if v, _ := b11Read(t, StatePath(dir)); v != stateSchemaVersion {
		t.Fatalf("state.db is at version %d, want %d", v, stateSchemaVersion)
	}
	info, err := os.Stat(b11Backup(dir))
	if err != nil {
		t.Fatalf("no copy of the schema 17 file: %v", err)
	}
	if mode := info.Mode().Perm(); mode != 0o600 {
		t.Errorf("the copy's mode is %v, want 0600", mode)
	}
	v, rows := b11Read(t, b11Backup(dir))
	if v != upgradableVersion {
		t.Errorf("the copy is at version %d, want %d", v, upgradableVersion)
	}
	if !reflect.DeepEqual(rows, before) {
		t.Errorf("the copy holds %v, the file held %v", rows, before)
	}
	b11NoLeftovers(t, dir)
}

// The copy reads through the WAL: a commit a schema 17 release left only in state.db-wal is in it.
func TestB11_C19_TheCopyHoldsWhatTheWALHeld(t *testing.T) {
	src := v17State(t)
	db, err := openState(StatePath(src), "")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	mustExec(t, db, "PRAGMA journal_mode=WAL")
	mustExec(t, db, "PRAGMA wal_autocheckpoint=0")
	mustExec(t, db, `INSERT INTO secrets(ref, value) VALUES('b11-wal-only', 'kept')`)
	dir := t.TempDir()
	for _, name := range []string{StateName, StateName + "-wal"} {
		b11Copy(t, filepath.Join(src, name), filepath.Join(dir, name))
	}
	if info, err := os.Stat(filepath.Join(dir, StateName+"-wal")); err != nil || info.Size() == 0 {
		t.Fatalf("no WAL to read through: %v", err)
	}
	if err := b11Open(t, dir); err != nil {
		t.Fatal(err)
	}
	backup, err := openState(b11Backup(dir), "mode=ro")
	if err != nil {
		t.Fatal(err)
	}
	defer backup.Close()
	var value string
	if err := backup.QueryRow(`SELECT value FROM secrets WHERE ref='b11-wal-only'`).Scan(&value); err != nil || value != "kept" {
		t.Errorf("the copy lacks the WAL's commit: %q, %v", value, err)
	}
}

func b11Copy(t *testing.T, from, to string) {
	t.Helper()
	in, err := os.Open(from)
	if err != nil {
		t.Fatal(err)
	}
	defer in.Close()
	out, err := os.OpenFile(to, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := io.Copy(out, in); err != nil {
		t.Fatal(err)
	}
	if err := out.Close(); err != nil {
		t.Fatal(err)
	}
}

// A switch's journal holds state.db as the release it replaces left it already, so the daemon keeps no
// second copy.
func TestB11_C19_AJournalCopyIsTheCopy(t *testing.T) {
	dir := v17State(t)
	journal := filepath.Join(JournalDir(dir), StateName)
	if err := os.MkdirAll(JournalDir(dir), 0o700); err != nil {
		t.Fatal(err)
	}
	b11Copy(t, StatePath(dir), journal)
	if err := b11Open(t, dir); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(b11Backup(dir)); !os.IsNotExist(err) {
		t.Errorf("a copy beside the journal's: %v", err)
	}
	if v, _ := b11Read(t, journal); v != upgradableVersion {
		t.Errorf("the journal's copy is at version %d", v)
	}
}

// A copy kept already is never written over: an upgrade retried keeps the first one.
func TestB11_C19_AKeptCopyStays(t *testing.T) {
	dir := v17State(t)
	if err := os.WriteFile(b11Backup(dir), []byte("the first copy"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := b11Open(t, dir); err != nil {
		t.Fatal(err)
	}
	if got, err := os.ReadFile(b11Backup(dir)); err != nil || string(got) != "the first copy" {
		t.Errorf("the kept copy is now %q, %v", got, err)
	}
}

// A copy that can't be written refuses the open before the upgrade changes state.db.
func TestB11_C19_NoCopyNoUpgrade(t *testing.T) {
	dir := v17State(t)
	before, err := os.ReadFile(StatePath(dir))
	if err != nil {
		t.Fatal(err)
	}
	staged := b11Backup(dir) + ".new"
	if err := os.MkdirAll(filepath.Join(staged, "in-the-way"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := b11Open(t, dir); err == nil {
		t.Fatal("the open upgraded state.db without its copy")
	}
	if _, err := os.Stat(b11Backup(dir)); !os.IsNotExist(err) {
		t.Errorf("a copy was kept: %v", err)
	}
	if v, _ := b11Read(t, StatePath(dir)); v != upgradableVersion {
		t.Errorf("state.db is at version %d, want the %d it was", v, upgradableVersion)
	}
	after, err := os.ReadFile(StatePath(dir))
	if err != nil || !bytes.Equal(before, after) {
		t.Errorf("state.db changed: %v", err)
	}
}

// An upgrade that fails rolls back whole: state.db and its copy both hold the schema 17 file, and a
// retry keeps that copy.
func TestB11_C19_AFailedUpgradeLeavesBoth(t *testing.T) {
	dir := v17State(t)
	db, err := openState(StatePath(dir), "")
	if err != nil {
		t.Fatal(err)
	}
	mustExec(t, db, `DROP TABLE split_routes`)
	db.Close()
	_, before := b11Read(t, StatePath(dir))
	if err := b11Open(t, dir); err == nil {
		t.Fatal("the upgrade of a file missing split_routes succeeded")
	}
	if v, rows := b11Read(t, StatePath(dir)); v != upgradableVersion || !reflect.DeepEqual(rows, before) {
		t.Errorf("state.db is at version %d with %v, want %d with %v", v, rows, upgradableVersion, before)
	}
	if v, rows := b11Read(t, b11Backup(dir)); v != upgradableVersion || !reflect.DeepEqual(rows, before) {
		t.Errorf("the copy is at version %d with %v, want %d with %v", v, rows, upgradableVersion, before)
	}
	first, err := os.ReadFile(b11Backup(dir))
	if err != nil {
		t.Fatal(err)
	}
	if err := b11Open(t, dir); err == nil {
		t.Fatal("the retry succeeded")
	}
	if again, err := os.ReadFile(b11Backup(dir)); err != nil || !bytes.Equal(first, again) {
		t.Errorf("the retry wrote the copy again: %v", err)
	}
	b11NoLeftovers(t, dir)
}

// A new file and a current one have nothing to keep.
func TestB11_C19_NothingToKeep(t *testing.T) {
	dir := t.TempDir()
	if err := b11Open(t, dir); err != nil {
		t.Fatal(err)
	}
	if err := b11Open(t, dir); err != nil {
		t.Fatal(err)
	}
	b11NoLeftovers(t, dir)
	if _, err := os.Stat(b11Backup(dir)); !os.IsNotExist(err) {
		t.Errorf("a copy of a new file: %v", err)
	}
}
