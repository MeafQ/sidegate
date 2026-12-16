// Package durable writes, copies and removes files so the change lasts past a power cut: a file is
// whole or as it was, and its directory is synced after.
package durable

import (
	"bytes"
	"errors"
	"io"
	"os"
	"path/filepath"
	"syscall"
)

// FreeSpace is what a process may still write to path's filesystem.
func FreeSpace(path string) (uint64, error) {
	var fs syscall.Statfs_t
	if err := syscall.Statfs(path, &fs); err != nil {
		return 0, err
	}
	return uint64(fs.Bavail) * uint64(fs.Bsize), nil
}

// CopyAtomic publishes content with one rename. The staging file stays hidden
// from nginx's shared-runnable-*.conf include. The caller serializes writes
// to the same path. Discard any interrupted copy before writing new data.
func CopyAtomic(path string, content io.Reader, mode os.FileMode) error {
	dir := filepath.Dir(path)
	temp := filepath.Join(dir, "."+filepath.Base(path)+".new")
	if err := os.Remove(temp); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	file, err := os.OpenFile(temp, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	_, err = io.Copy(file, content)
	if err == nil {
		err = file.Chmod(mode)
	}
	if err == nil {
		err = file.Sync()
	}
	if closed := file.Close(); err == nil {
		err = closed
	}
	if err == nil {
		err = os.Rename(temp, path)
	}
	if err != nil {
		os.Remove(temp)
		return err
	}
	return SyncDir(dir)
}

// WriteFileAtomic writes data with the same durability as CopyAtomic.
func WriteFileAtomic(path string, data []byte, mode os.FileMode) error {
	return CopyAtomic(path, bytes.NewReader(data), mode)
}

func SyncDir(path string) error {
	dir, err := os.Open(path)
	if err != nil {
		return err
	}
	err = dir.Sync()
	if closed := dir.Close(); err == nil {
		err = closed
	}
	return err
}

// RemoveIfPresent syncs the directory after a removal, so it lasts past a power cut.
func RemoveIfPresent(path string) error {
	err := os.Remove(path)
	switch {
	case errors.Is(err, os.ErrNotExist):
		return nil
	case err != nil:
		return err
	}
	return SyncDir(filepath.Dir(path))
}
