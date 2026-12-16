package runtime

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// commandTimeout bounds every external tool call, so a hung ip, wg, iptables,
// systemctl, or xray process cannot hold the actor. ipsetRestoreTimeout allows
// populating up to MaxCompiledIPSetEntries on Cortex-A53 under load.
const (
	commandTimeout      = 10 * time.Second
	ipsetRestoreTimeout = 30 * time.Second
)

// tools runs gateway tools. Each one holds lock open, when it is set, so a
// runtime killed while a tool runs leaves the lock held until that tool exits,
// and the next runtime, which waits for the lock, observes nothing the tool can
// still change. Each runs under its own coreutils `timeout -s KILL`, in its own
// process group, so it ends on commandTimeout, however wedged, whether or not the
// runtime that started it is still alive.
type tools struct{ lock *os.File }

// run executes one gateway tool. Stdin carries secrets (WireGuard private keys)
// and configs, so neither ever lands on disk or in argv.
func (t tools) run(ctx context.Context, stdin []byte, name string, args ...string) ([]byte, error) {
	return t.runWithTimeout(ctx, commandTimeout, nil, stdin, name, args...)
}

func (t tools) runTimeout(ctx context.Context, timeout time.Duration, stdin []byte, name string, args ...string) ([]byte, error) {
	return t.runWithTimeout(ctx, timeout, nil, stdin, name, args...)
}

func (t tools) runEnv(ctx context.Context, extraEnv []string, stdin []byte, name string, args ...string) ([]byte, error) {
	return t.runWithTimeout(ctx, commandTimeout, extraEnv, stdin, name, args...)
}

func (t tools) runWithTimeout(ctx context.Context, timeout time.Duration, extraEnv []string, stdin []byte, name string, args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	timer := []string{"-s", "KILL", strconv.Itoa(max(1, int(timeout/time.Second))), name}
	cmd := exec.CommandContext(ctx, "timeout", append(timer, args...)...)
	if len(extraEnv) > 0 {
		cmd.Env = append(os.Environ(), extraEnv...)
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
	if t.lock != nil {
		cmd.ExtraFiles = append(cmd.ExtraFiles, t.lock)
	}
	if stdin != nil {
		cmd.Stdin = bytes.NewReader(stdin)
	}
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if err := cmd.Run(); err != nil {
		if exit, ok := err.(*exec.ExitError); ok {
			exit.Stderr = stderr.Bytes()
		}
		return stdout.Bytes(), fmt.Errorf("%s %s: %w: %s", name, strings.Join(args, " "), err, strings.TrimSpace(stderr.String()))
	}
	return stdout.Bytes(), nil
}
