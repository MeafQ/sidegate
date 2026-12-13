package daemon

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"sidegate/internal/durable"
	"sidegate/internal/lifecycle"
)

// installedCore is the core the rig's release runs, by its digest.
var installedCore = strings.Repeat("c", 64)

// releaseRig is a data dir with release one current, as internal/install leaves it, for the updater's
// tests. What the installer does is internal/install's, and its tests: here the bundle is a stand-in,
// and its sidegated's upgrade a script.
type releaseRig struct {
	t          *testing.T
	root, data string
}

func newReleaseRig(t *testing.T) *releaseRig {
	t.Helper()
	root := t.TempDir()
	r := &releaseRig{t: t, root: root, data: filepath.Join(root, "data", "sidegate")}
	release := lifecycle.ReleaseDir(r.data, "one")
	if err := os.MkdirAll(release, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(release, lifecycle.BinaryName), []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join("releases", "one"), filepath.Join(r.data, "current")); err != nil {
		t.Fatal(err)
	}
	return r
}

func (r *releaseRig) lockPath() string { return filepath.Join(r.root, "lifecycle.lock") }

func (r *releaseRig) holdLock() *os.File {
	r.t.Helper()
	lock, err := lifecycle.Hold(r.lockPath(), 0)
	if err != nil {
		r.t.Fatal(err)
	}
	r.t.Cleanup(func() { lock.Close() })
	return lock
}

func (r *releaseRig) lockIsFree() bool {
	r.t.Helper()
	lock, err := lifecycle.Hold(r.lockPath(), 0)
	if errors.Is(err, lifecycle.ErrBusy) {
		return false
	}
	if err != nil {
		r.t.Fatal(err)
	}
	lock.Close()
	return true
}

func (r *releaseRig) journalGone() bool {
	_, err := os.Stat(lifecycle.JournalDir(r.data))
	return errors.Is(err, os.ErrNotExist)
}

// tree is every file, link and directory of the data dir, with what each holds.
func (r *releaseRig) tree() map[string]string {
	r.t.Helper()
	tree := map[string]string{}
	err := filepath.WalkDir(r.data, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		info, err := os.Lstat(path)
		if err != nil {
			return err
		}
		entry := info.Mode().String()
		switch {
		case info.Mode().IsRegular():
			raw, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			entry += " " + string(raw)
		case info.Mode()&fs.ModeSymlink != 0:
			target, err := os.Readlink(path)
			if err != nil {
				return err
			}
			entry += " -> " + target
		}
		tree[path] = entry
		return nil
	})
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		r.t.Fatal(err)
	}
	return tree
}

func sameTree(a, b map[string]string) bool {
	if len(a) != len(b) {
		return false
	}
	for k, v := range a {
		if b[k] != v {
			return false
		}
	}
	return true
}

// bundle is a stand-in bundle: its sidegated, after a first line that says so. fakeInstaller unpacks it.
func (r *releaseRig) bundle(name string, sidegated []byte) string {
	r.t.Helper()
	path := filepath.Join(r.root, name+".bundle")
	if err := os.WriteFile(path, append([]byte(bundleMark), sidegated...), 0o644); err != nil {
		r.t.Fatal(err)
	}
	return path
}

const bundleMark = "a stand-in bundle\n"

// candidate is the bundle of a release whose sidegated says version and releases. Its upgrade does then
// first, and then lands as internal/install's does: release <version> is current, and the outcome
// --outcome names says landed. A then that ends the script ends the upgrade there.
func (r *releaseRig) candidate(version, releases, then string) string {
	script := fmt.Sprintf(`#!/bin/sh
case "$1" in
version) printf '%%s\n%%s\n' %q %q;;
upgrade) shift
    while [ $# -gt 0 ]; do
        case "$1" in
        --data-dir) data=$2; shift;;
        --outcome) outcome=$2; shift;;
        --bundle|--expect|--lock-fd) shift;;
        esac
        shift
    done
    %s
    mkdir -p "$data/releases/%[1]s" && cp "$0" "$data/releases/%[1]s/sidegated" && ln -sfn releases/%[1]s "$data/current"
    printf '{"outcome":"landed","message":null}\n' >"$outcome";;
esac
`, version, releases, then)
	return r.bundle(version+"-"+fmt.Sprint(len(then)), []byte(script))
}

// fakeInstaller is internal/install's part of an update, as the updater's tests need it: a release with
// any core but the one that runs restarts the core, and a bundle is the rig's stand-in.
type fakeInstaller struct {
	core string
	err  error
}

func (f fakeInstaller) RestartsCore(_ context.Context, _, _, core string) (bool, error) {
	return core != f.core, f.err
}

func (fakeInstaller) UnpackDaemon(bundle, to string) error {
	raw, err := os.ReadFile(bundle)
	if err != nil {
		return err
	}
	sidegated, ok := strings.CutPrefix(string(raw), bundleMark)
	if !ok {
		return fmt.Errorf("%s isn't a bundle", bundle)
	}
	return durable.CopyAtomic(to, strings.NewReader(sidegated), 0o755)
}

func (fakeInstaller) ConfirmPutBack(context.Context, string, string, *string) {}
