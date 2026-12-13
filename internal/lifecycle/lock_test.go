package lifecycle

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

// A command that opened the lock's file before another took the lock and removed the file as it let go
// doesn't hold the removed file: it holds the lock at the path, so a third command is busy.
func TestALockWhoseFileWentIsNoLock(t *testing.T) {
	path := filepath.Join(t.TempDir(), "lifecycle.lock")
	other := false
	lockOpened = func() {
		if other {
			return
		}
		other = true
		lock, err := Hold(path, 0)
		if err != nil {
			t.Fatal(err)
		}
		if err := Drop(lock, path); err != nil {
			t.Fatal(err)
		}
	}
	defer func() { lockOpened = func() {} }()
	second, err := Hold(path, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer second.Close()
	if !other {
		t.Fatal("no other command ran while the second had the file open, so this proves nothing")
	}
	if third, err := Hold(path, 0); !errors.Is(err, ErrBusy) {
		if third != nil {
			third.Close()
		}
		t.Errorf("a third command takes the lock while the second holds it: %v", err)
	}
}

// A command whose opened lock file was removed and recreated at the same path with a new inode
// retries and locks the replacement rather than failing with a nil error.
func TestALockWhoseFileWasReplacedReopens(t *testing.T) {
	path := filepath.Join(t.TempDir(), "lifecycle.lock")
	replaced := false
	lockOpened = func() {
		if replaced {
			return
		}
		replaced = true
		lock, err := Hold(path, 0)
		if err != nil {
			t.Fatal(err)
		}
		if err := Drop(lock, path); err != nil {
			t.Fatal(err)
		}
		fresh, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE|os.O_EXCL, 0o600)
		if err != nil {
			t.Fatal(err)
		}
		if err := fresh.Close(); err != nil {
			t.Fatal(err)
		}
	}
	defer func() { lockOpened = func() {} }()
	held, err := Hold(path, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer held.Close()
	if !replaced {
		t.Fatal("the lock file wasn't replaced mid-open, so this proves nothing")
	}
	if other, err := Hold(path, 0); !errors.Is(err, ErrBusy) {
		if other != nil {
			other.Close()
		}
		t.Errorf("another command took the replaced lock while it was held: %v", err)
	}
}
