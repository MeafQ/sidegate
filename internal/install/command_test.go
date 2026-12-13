package install

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCommandFollowsCurrent(t *testing.T) {
	r := newInstallRig(t)
	path := filepath.Join(r.root, "usr", "local", "bin", "sidegate")
	request := func(action Action, bundle string) LifecycleRequest {
		req := r.request(action, bundle)
		req.commandPath = path
		return req
	}
	current := filepath.Join(r.data, "current", "sidegate")
	check := func(want string) {
		t.Helper()
		if dest, err := os.Readlink(current); err != nil || dest != "sidegated" {
			t.Fatalf("release command points to %q, %v", dest, err)
		}
		for _, file := range []string{path, current} {
			if body, err := os.ReadFile(file); err != nil || string(body) != want {
				t.Fatalf("%s reads %q, %v, want %q", file, body, err, want)
			}
		}
	}
	absent := func() {
		t.Helper()
		if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("command should be absent, got %v", err)
		}
	}
	first := request(Install, r.release("one"))
	if _, err := PlanLifecycle(t.Context(), first); err != nil {
		t.Fatal(err)
	}
	absent()
	r.mustRun(first)
	check("one")
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(current); err != nil {
		t.Fatal(err)
	}
	r.mustRun(request(Install, ""))
	check("one")
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	// The first upgrade of an installation with no command also provides it.
	r.mustRun(request(Upgrade, r.release("two")))
	check("two")
	if _, _, err := r.run(request(Upgrade, r.release("broken"))); err == nil {
		t.Fatal("expected rollback")
	}
	check("two")
	r.mustRun(request(Uninstall, ""))
	absent()
}

func TestCommandLeavesOtherEntriesAlone(t *testing.T) {
	r := newInstallRig(t)
	path := filepath.Join(r.root, "sidegate")
	if err := os.WriteFile(path, []byte("owner"), 0o755); err != nil {
		t.Fatal(err)
	}
	req := r.request(Install, r.release("one"))
	req.commandPath = path
	_, out := r.mustRun(req)
	if !strings.Contains(out, "Cannot install "+path) || !strings.Contains(out, filepath.Join(r.data, "current", "sidegate")) {
		t.Fatal(out)
	}
	if got, err := os.ReadFile(path); err != nil || string(got) != "owner" {
		t.Fatalf("file replaced: %q, %v", got, err)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("missing", path); err != nil {
		t.Fatal(err)
	}
	ensureCommand(path, r.data, t.Output())
	uninstall := r.request(Uninstall, "")
	uninstall.commandPath, uninstall.Purge = path, true
	r.mustRun(uninstall)
	if got, err := os.Readlink(path); err != nil || got != "missing" {
		t.Fatalf("other link changed: %q, %v", got, err)
	}
}
