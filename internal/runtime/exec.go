package runtime

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// commandTimeout bounds every external tool call, so a hung ip, wg, iptables,
// systemctl, or xray process cannot hold the actor. ipsetRestoreTimeout allows
// populating up to MaxCompiledIPSetEntries on Cortex-A53 under load.
const (
	commandTimeout      = 10 * time.Second
	ipsetRestoreTimeout = 30 * time.Second
	// toolExit is how long a killed tool gets to be gone.
	toolExit = time.Second
)

// tools runs gateway tools. Each one holds lock open, when it is set, so a
// runtime killed while a tool runs leaves the lock held until that tool exits,
// and the next runtime, which waits for the lock, observes nothing the tool can
// still change. Each runs under its own coreutils `timeout -s KILL`, in its own
// process group, so it ends on commandTimeout whether or not the runtime that
// started it is still alive. One wedged in the kernel takes no signal until its
// call returns, and is waited for by nothing but what it could undo (outliving).
// The kernel's tools and the core's can't undo each other, so each side has its own.
type tools struct {
	lock *os.File
	left *outliving
}

func newTools(lock *os.File) tools { return tools{lock: lock, left: new(outliving)} }

// outliving is the tools that outlived their kill. While one that changes the
// gateway is left, no other change runs, since the old one could still land on
// top of it. A read waits only for its own like, so reads can't pile up.
type outliving struct {
	mu    sync.Mutex
	tools []outlived
}

type outlived struct {
	command string
	changes bool
	since   time.Time
	gone    *os.File // Reads as ended once the last process of the tool has.
}

func (o *outliving) blocks(command string, changes bool) error {
	if o == nil {
		return nil
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	o.tools = slices.DeleteFunc(o.tools, func(t outlived) bool {
		if !ended(t.gone) {
			return false
		}
		t.gone.Close()
		return true
	})
	for _, t := range o.tools {
		if t.changes && changes || t.command == command {
			return fmt.Errorf("not run: %s is still in the kernel %s after its kill", t.command, time.Since(t.since).Round(time.Second))
		}
	}
	return nil
}

func (o *outliving) add(t outlived) {
	if o == nil {
		t.gone.Close()
		return
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	o.tools = append(o.tools, t)
}

// ended says every writer of the pipe r reads has gone, without waiting for it.
func ended(r *os.File) bool {
	raw, err := r.SyscallConn()
	if err != nil {
		return true
	}
	over := false
	err = raw.Read(func(fd uintptr) bool {
		n, err := syscall.Read(int(fd), make([]byte, 1))
		over = n == 0 && err == nil
		return true
	})
	return over || err != nil
}

// run executes a gateway tool that changes nothing.
func (t tools) run(ctx context.Context, stdin []byte, name string, args ...string) ([]byte, error) {
	return t.exec(ctx, toolCall{timeout: commandTimeout, stdin: stdin, name: name, args: args})
}

// change executes a gateway tool that changes the gateway. Stdin carries secrets
// (WireGuard private keys) and configs, so neither ever lands on disk or in argv.
func (t tools) change(ctx context.Context, stdin []byte, name string, args ...string) ([]byte, error) {
	return t.exec(ctx, toolCall{changes: true, timeout: commandTimeout, stdin: stdin, name: name, args: args})
}

// toolCall is one run of a tool. env is added to this process's own.
type toolCall struct {
	changes bool
	timeout time.Duration
	env     []string
	stdin   []byte
	name    string
	args    []string
}

func (t tools) exec(ctx context.Context, c toolCall) ([]byte, error) {
	command := strings.Join(append([]string{c.name}, c.args...), " ")
	if err := t.left.blocks(command, c.changes); err != nil {
		return nil, fmt.Errorf("%s: %w", command, err)
	}
	// Every process of the tool holds held open, so gone ends with the last of them.
	gone, held, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, c.timeout)
	defer cancel()
	timer := []string{"-s", "KILL", strconv.Itoa(max(1, int(c.timeout/time.Second))), c.name}
	cmd := exec.CommandContext(ctx, "timeout", append(timer, c.args...)...)
	if len(c.env) > 0 {
		cmd.Env = append(os.Environ(), c.env...)
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
	cmd.WaitDelay = toolExit
	cmd.ExtraFiles = []*os.File{held}
	if t.lock != nil {
		cmd.ExtraFiles = append(cmd.ExtraFiles, t.lock)
	}
	if c.stdin != nil {
		cmd.Stdin = bytes.NewReader(c.stdin)
	}
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	err = cmd.Start()
	held.Close()
	if err == nil {
		err = cmd.Wait()
	}
	if err == nil {
		gone.Close()
		return stdout.Bytes(), nil
	}
	if exit, ok := err.(*exec.ExitError); ok {
		exit.Stderr = stderr.Bytes()
	}
	err = fmt.Errorf("%s: %w: %s", command, err, strings.TrimSpace(stderr.String()))
	if ended(gone) {
		gone.Close()
		return stdout.Bytes(), err
	}
	t.left.add(outlived{command: command, changes: c.changes, since: time.Now(), gone: gone})
	return stdout.Bytes(), fmt.Errorf("%w (still in the kernel after its kill)", err)
}
