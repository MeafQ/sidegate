//go:build linux && lab

package runtime

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"testing"
	"time"

	"sidegate/internal/domain"
)

// In verify-listeners.sh's isolated gateway, a client reaches two original destinations
// through two different transparent inbounds. Neither the outbound leg nor the client
// address should appear in the sample. The second client half-closes before reading the reply.
func TestActivityLive(t *testing.T) {
	peer := os.Getenv("SIDEGATE_LAB_PEER")
	if peer == "" {
		t.Skip("run lab/verify-listeners.sh")
	}
	if sameNamespace("/proc/self/ns/net", "/proc/1/ns/net") {
		t.Fatal("expected an isolated gateway")
	}
	slots := []coreSlot{
		{ID: "one", Port: 24001, Mark: flowMark(domain.Allocation{Ordinal: 1}), Selection: domain.Direct()},
		{ID: "two", Port: 24002, Mark: flowMark(domain.Allocation{Ordinal: 2}), Selection: domain.Direct()},
	}
	var config obj
	if err := json.Unmarshal(must(render(corePlan{Slots: slots}, shortDir(t))), &config); err != nil {
		t.Fatal(err)
	}
	core := startXray(t, config)
	w := &Worker{gates: &gates{}, activity: kernelActivity}
	w.topology.Store(&Topology{CorePID: core.Pid, Slots: map[uint32]domain.SlotID{slots[0].Mark: "one", slots[1].Mark: "two"}})
	var targets []*net.TCPListener
	for _, port := range []int{5001, 5002} {
		l, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.ParseIP("9.9.9.10"), Port: port})
		if err != nil {
			t.Fatal(err)
		}
		defer l.Close()
		targets = append(targets, l)
	}
	client := exec.CommandContext(t.Context(), "nsenter", "-t", peer, "-n", "python3", "-uc", `
import socket
held = []
for n in (1, 2):
    s = socket.create_connection(("9.9.9.10", 5000+n), timeout=5)
    s.sendall(b"a" * (111*n))
    if n == 2:
        s.shutdown(socket.SHUT_WR)
    assert s.makefile("rb").read(222*n) == bytes(222*n)
    held.append(s)
print("ready")
input()
`)
	client.Stderr = os.Stderr
	input, err := client.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	defer input.Close()
	out, err := client.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := client.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { client.Process.Kill(); client.Wait() }()
	var held []*net.TCPConn
	for i, l := range targets {
		deadline := time.Now().Add(5 * time.Second)
		l.SetDeadline(deadline)
		c, err := l.AcceptTCP()
		if err != nil {
			t.Fatal(err)
		}
		defer c.Close()
		held = append(held, c)
		c.SetDeadline(deadline)
		if _, err := io.CopyN(io.Discard, c, int64(111*(i+1))); err != nil {
			t.Fatal(err)
		}
		if _, err := c.Write(make([]byte, 222*(i+1))); err != nil {
			t.Fatal(err)
		}
	}
	if line, err := bufio.NewReader(out).ReadString('\n'); err != nil || line != "ready\n" {
		t.Fatalf("peer: %q %v", line, err)
	}
	ordinal := map[domain.SlotID]uint64{"one": 1, "two": 2}
	check := func(count int) {
		t.Helper()
		for until := time.Now().Add(3 * time.Second); ; time.Sleep(20 * time.Millisecond) {
			flows, ok := w.Activity(t.Context())
			seen := map[domain.SlotID]bool{}
			for _, f := range flows {
				n := ordinal[f.Slot]
				if n > 0 && f.Network == "tcp" && f.Destination == fmt.Sprintf("9.9.9.10:500%d", n) && f.Up != nil && f.Down != nil && *f.Up == 111*n && *f.Down == 222*n {
					seen[f.Slot] = true
				}
			}
			if ok && len(flows) == count && len(seen) == count {
				return
			}
			if time.Now().After(until) {
				for _, f := range flows {
					if f.Up != nil && f.Down != nil {
						t.Log(f.Slot, *f.Up, *f.Down)
					}
				}
				t.Fatalf("want %d exact flows, available=%v, got %+v", count, ok, flows)
			}
		}
	}
	check(2)
	if _, err := io.WriteString(input, "close\n"); err != nil {
		t.Fatal(err)
	}
	for _, c := range held {
		c.Close()
	}
	check(0)
}
