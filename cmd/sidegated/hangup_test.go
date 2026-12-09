package main

import (
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

// C23: a lifecycle command the owner runs over SSH outlives the session. A hangup doesn't end it, and
// neither does a terminal whose read end is gone when it next prints: it runs to its own end, which is
// where its rollback is. The command here is an install planning from a bundle that is a FIFO, so it
// waits mid-command until the test writes the bundle.
func TestALifecycleCommandOutlivesItsTerminal(t *testing.T) {
	if raw := os.Getenv(asSidegated); raw != "" {
		var args []string
		if err := json.Unmarshal([]byte(raw), &args); err != nil {
			t.Fatal(err)
		}
		os.Args = append([]string{"sidegated"}, args...)
		main()
		return
	}
	for _, hangup := range []bool{true, false} {
		t.Run(map[bool]string{true: "a hangup", false: "a terminal gone"}[hangup], func(t *testing.T) {
			dir := t.TempDir()
			bundle := filepath.Join(dir, "bundle.tar.gz")
			if err := syscall.Mkfifo(bundle, 0o600); err != nil {
				t.Fatal(err)
			}
			raw, _ := json.Marshal([]string{"install", "--data-dir", filepath.Join(dir, "sidegate"), "--bundle", bundle})
			cmd := exec.Command(os.Args[0], "-test.run=^TestALifecycleCommandOutlivesItsTerminal$")
			cmd.Env = append(os.Environ(), asSidegated+"="+string(raw))
			terminal, theirs, err := os.Pipe()
			if err != nil {
				t.Fatal(err)
			}
			cmd.Stdout, cmd.Stderr = theirs, theirs
			if err := cmd.Start(); err != nil {
				t.Fatal(err)
			}
			theirs.Close()
			ended := make(chan error, 1)
			go func() { ended <- cmd.Wait() }()

			// The command is reading the bundle once a writer can open it.
			var writer *os.File
			for deadline := time.Now().Add(10 * time.Second); writer == nil; {
				writer, err = os.OpenFile(bundle, os.O_WRONLY|syscall.O_NONBLOCK, 0)
				if err != nil && !time.Now().Before(deadline) {
					cmd.Process.Kill()
					t.Fatalf("the command never read its bundle: %v", err)
				}
				time.Sleep(10 * time.Millisecond)
			}
			terminal.Close()
			if hangup {
				cmd.Process.Signal(syscall.SIGHUP)
			}
			select {
			case err := <-ended:
				t.Fatalf("the command ended mid-way: %v", err)
			case <-time.After(300 * time.Millisecond):
			}
			writer.Write([]byte("not a bundle"))
			writer.Close()
			select {
			case err := <-ended:
				var exit *exec.ExitError
				if !errors.As(err, &exit) || exit.ExitCode() != 1 {
					t.Errorf("the command ended %v, want its own refusal of the bundle, exit 1", err)
				}
			case <-time.After(10 * time.Second):
				cmd.Process.Kill()
				t.Fatal("the command never ended")
			}
		})
	}
}
