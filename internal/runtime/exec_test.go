package runtime

import (
	"context"
	"errors"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"syscall"
	"testing"
	"time"
)

// TestMain runs as the fake core's `xray api` when a test asks it to. It gives a Mac a timeout that only runs the tool. A Mac has no coreutils, and the kill timer
// itself is proved in the lab (lab/verify-runtime.sh, step hung). It runs a test's script through
// sh, because macOS checks each new executable on its first run, one at a time across the system:
// about 0.3 s alone and seconds beside a parallel go test, longer than the deadlines tests here time.
func TestMain(m *testing.M) {
	if path := os.Getenv(wedgedEnv); path != "" {
		wedge(path)
	}
	if dir := os.Getenv(fakeXrayEnv); dir != "" {
		os.Exit(fakeXrayAPI(dir, os.Args[1:], os.Stdin))
	}
	linkDump = sysLinks
	readHostRule, writeHostRule = sysHostRule, setSysHostRule
	// The host's own addresses say nothing about a test's slots; a test that reads them names its own.
	interfaceAddrs = func() (map[string][]netip.Prefix, error) { return nil, nil }
	if goruntime.GOOS == "darwin" {
		dir, err := os.MkdirTemp("", "timeout")
		if err != nil {
			panic(err)
		}
		defer os.RemoveAll(dir)
		timeout := filepath.Join(dir, "timeout")
		if err := os.WriteFile(timeout, []byte(fakeTimeout), 0o755); err != nil {
			panic(err)
		}
		if err := exec.Command(timeout, "-s", "KILL", "1", "true").Run(); err != nil {
			panic(err)
		}
		os.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	}
	m.Run()
}

// sysHostRule is hostRule as a test keeps it: a file beside its sysNet, there while the rule is.
func sysHostRule() (bool, error) {
	_, err := os.Stat(sysNet + ".rule98")
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	return err == nil, err
}

func setSysHostRule(open bool) (bool, error) {
	if open {
		was, err := sysHostRule()
		if err != nil {
			return false, err
		}
		return !was, os.WriteFile(sysNet+".rule98", nil, 0o644)
	}
	err := os.Remove(sysNet + ".rule98")
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	return err == nil, err
}

// sysLinks is the final sample as a test's sysNet holds its links: each one's flags and its group.
func sysLinks() (map[string]linkSample, error) {
	entries, err := os.ReadDir(sysNet)
	if err != nil {
		return nil, err
	}
	links := map[string]linkSample{}
	for _, e := range entries {
		up, err := linkIsUp(e.Name())
		if err != nil {
			return nil, err
		}
		links[e.Name()] = linkSample{up: up, ours: linkOwned(e.Name())}
	}
	return links, nil
}

const fakeTimeout = `#!/bin/sh
shift 3
if tool=$(command -v "$1") && IFS= read -r first <"$tool" && [ "${first#'#!'}" != "$first" ]; then
	shift
	exec /bin/sh "$tool" "$@"
fi
exec "$@"
`

func TestEveryToolHoldsTheRuntimeLockUntilItIsGone(t *testing.T) {
	slowTest(t)
	dir := t.TempDir()
	path := filepath.Join(dir, "runtime.lock")
	tool := filepath.Join(dir, "tool")
	if err := os.WriteFile(tool, []byte("#!/bin/sh\nsleep 1 >/dev/null 2>&1 &\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	lock, err := lockFile(path, syscall.LOCK_EX|syscall.LOCK_NB)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := newTools(lock).run(context.Background(), nil, tool); err != nil {
		t.Fatal(err)
	}
	lock.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	stalls := 0
	if got, err := awaitLock(ctx, path, 100*time.Millisecond, func() { stalls++ }); got != nil || err != nil {
		got.Close()
		t.Fatal("a successor took the runtime lock while a process the tool left behind still ran")
	}
	if stalls == 0 {
		t.Error("a stalled wait for the runtime lock was never reported")
	}
	got, err := awaitLock(context.Background(), path, time.Hour, func() {})
	if err != nil || got == nil {
		t.Fatalf("the successor never got the lock: %v", err)
	}
	got.Close()
}

func TestCancellingAToolKillsItsWholeGroup(t *testing.T) {
	slowTest(t)
	dir := t.TempDir()
	path := filepath.Join(dir, "runtime.lock")
	tool := filepath.Join(dir, "tool")
	if err := os.WriteFile(tool, []byte("#!/bin/sh\ntrap '' HUP INT TERM\nsleep 60\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	lock, err := lockFile(path, syscall.LOCK_EX|syscall.LOCK_NB)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	if _, err := newTools(lock).run(ctx, nil, tool); err == nil {
		t.Fatal("a killed tool reported success")
	}
	lock.Close()
	if got, err := lockWithin(context.Background(), path, 2*time.Second); err != nil {
		t.Fatalf("a child of the cancelled tool still holds the lock: %v", err)
	} else {
		got.Close()
	}
}

const wedgedEnv = "SIDEGATE_TEST_WEDGED"

// wedge stands in for a tool a kernel call holds: it is out of reach of its group's kill, and goes once the
// file it makes at path is gone.
func wedge(path string) {
	syscall.Setpgid(0, 0)
	os.WriteFile(path, nil, 0o600)
	for range 6000 {
		if _, err := os.Stat(path); err != nil {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	os.Exit(0)
}

// A tool that outlives its kill holds up neither its caller nor a read, and a change only while it could
// still change something itself.
func TestAToolWedgedInTheKernelHoldsUpWhatItCouldUndo(t *testing.T) {
	slowTest(t)
	dir := t.TempDir()
	script := func(name, body string) string {
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, []byte("#!/bin/sh\n"+body+"\n"), 0o755); err != nil {
			t.Fatal(err)
		}
		return path
	}
	wedged, starts := filepath.Join(dir, "wedged"), filepath.Join(dir, "starts")
	stuck := script("stuck", "echo >>"+starts+"\n"+wedgedEnv+"="+wedged+" "+os.Args[0]+" &\nwait")
	other := script("other", "echo ok")
	bg := context.Background()
	for _, changes := range []bool{true, false} {
		tl := newTools(nil)
		start := tl.run
		if changes {
			start = tl.change
		}
		ctx, cancel := context.WithCancel(bg)
		go func() {
			for !exists(wedged) {
				time.Sleep(time.Millisecond)
			}
			cancel()
		}()
		_, err := start(ctx, nil, stuck)
		if ctx.Err() == nil || err == nil || !strings.Contains(err.Error(), "still in the kernel") {
			t.Fatalf("changes %t: a wedged tool: %v", changes, err)
		}
		if out, err := tl.run(bg, nil, other); err != nil || string(out) != "ok\n" {
			t.Errorf("changes %t: a read beside it: %q, %v", changes, out, err)
		}
		if out, err := tl.change(bg, nil, other); changes != (err != nil) || changes != (len(out) == 0) {
			t.Errorf("changes %t: a change beside it: %q, %v", changes, out, err)
		}
		if _, err := start(bg, nil, stuck); err == nil || !strings.Contains(err.Error(), "not run") {
			t.Errorf("changes %t: its like: %v", changes, err)
		}
		if runs, _ := os.ReadFile(starts); len(runs) != 1 {
			t.Errorf("changes %t: it was started %d times", changes, len(runs))
		}
		os.Remove(starts)
		os.Remove(wedged)
		for deadline := time.Now().Add(3 * time.Second); ; time.Sleep(5 * time.Millisecond) {
			if _, err = tl.change(bg, nil, other); err == nil && len(tl.left.tools) == 0 {
				break
			}
			if time.Now().After(deadline) {
				t.Fatalf("changes %t: a change once it is gone: %v, %d left", changes, err, len(tl.left.tools))
			}
		}
	}
}

func exists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}

func TestLockWithinGivesUpOnAHolderPastItsDeadline(t *testing.T) {
	slowTest(t)
	path := filepath.Join(t.TempDir(), "gates.lock")
	lock, err := lockFile(path, syscall.LOCK_EX|syscall.LOCK_NB)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	if got, err := lockWithin(context.Background(), path, 100*time.Millisecond); err == nil {
		got.Close()
		t.Fatal("took a lock someone holds")
	}
}
