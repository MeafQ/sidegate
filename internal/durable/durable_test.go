package durable

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/iotest"
)

func TestFailedCopyLeavesTheOriginalAndNoStagingFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config")
	if err := WriteFileAtomic(path, []byte("before"), 0o600); err != nil {
		t.Fatal(err)
	}
	cut := errors.New("source interrupted")
	if err := CopyAtomic(path, io.MultiReader(strings.NewReader("partial"), iotest.ErrReader(cut)), 0o644); !errors.Is(err, cut) {
		t.Fatal(err)
	}
	if got, err := os.ReadFile(path); err != nil || string(got) != "before" {
		t.Fatalf("after failed copy: %q, %v", got, err)
	}
	if files, err := os.ReadDir(dir); err != nil || len(files) != 1 {
		t.Fatalf("staging file left behind: %v, %v", files, err)
	}
}

func TestReplacementUsesTheRequestedMode(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "unit")
	staged := filepath.Join(dir, ".unit.new")
	if err := os.WriteFile(staged, []byte("unfinished"), 0o644); err != nil {
		t.Fatal(err)
	}
	old, err := os.Open(staged)
	if err != nil {
		t.Fatal(err)
	}
	defer old.Close()
	for _, mode := range []os.FileMode{0o600, 0o755, 0o644} {
		if err := WriteFileAtomic(path, []byte("complete"), mode); err != nil {
			t.Fatal(err)
		}
		info, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}
		if info.Mode().Perm() != mode {
			t.Fatalf("published with mode %v, want %v", info.Mode(), mode)
		}
	}
	if got, err := io.ReadAll(old); err != nil || string(got) != "unfinished" {
		t.Fatalf("reused a previously readable staging file: %q, %v", got, err)
	}
}
