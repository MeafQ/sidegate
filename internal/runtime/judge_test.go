package runtime

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"sidegate/internal/domain"
)

// judgedServers are n servers in the order they are judged, with the ones at bad refused by refusesBad.
func judgedServers(t *testing.T, n int, bad ...int) ([]domain.ServerRef, map[domain.ServerRef]domain.Server) {
	t.Helper()
	refs, servers := make([]domain.ServerRef, n), map[domain.ServerRef]domain.Server{}
	for i := range refs {
		refs[i] = testRef(fmt.Sprintf("s%03d", i))
		servers[refs[i]] = ssServer(t, "good-key")
	}
	for _, i := range bad {
		servers[refs[i]] = ssServer(t, "bad-secret")
	}
	return refs, servers
}

func coreRuns(t *testing.T, calls string) int {
	t.Helper()
	recorded, err := os.ReadFile(calls)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		t.Fatal(err)
	}
	return strings.Count(string(recorded), "run")
}

func TestARefusalCostsALogarithmOfTheBatch(t *testing.T) {
	all := make([]int, 16)
	for i := range all {
		all[i] = i
	}
	for _, tc := range []struct {
		name string
		n    int
		bad  []int
		most int
	}{
		{"none of 358", 358, nil, 1},
		{"the first of 358", 358, []int{0}, 19},
		{"one of 358", 358, []int{201}, 19},
		{"the last of 358", 358, []int{357}, 19},
		{"both ends", 64, []int{0, 63}, 25},
		{"two adjacent in one half", 64, []int{10, 11}, 15},
		{"two adjacent across the halves", 64, []int{31, 32}, 25},
		{"every one", 16, all, 31},
		{"the only one", 1, []int{0}, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			x, calls := scriptedCore(t, refusesBad)
			refs, servers := judgedServers(t, tc.n, tc.bad...)
			if learned, err := x.judge(context.Background(), servers); err != nil || !learned {
				t.Fatalf("learned %v, err %v", learned, err)
			}
			want := map[domain.ServerRef]verdictState{}
			for _, ref := range refs {
				want[ref] = verdictAccepted
			}
			for _, i := range tc.bad {
				want[refs[i]] = verdictRefused
			}
			book := x.current()
			for ref, state := range want {
				v := book.of[ref]
				if v.state != state {
					t.Errorf("%s: %+v, want state %d", ref.Lineage, v, state)
				}
				if said := strings.Contains(v.reason, "invalid key"); said != (state == verdictRefused) || strings.Contains(v.reason, "bad-secret") {
					t.Errorf("%s: reason %q, want the core's own for a refusal alone, without the key", ref.Lineage, v.reason)
				}
			}
			if got := coreRuns(t, calls); got > tc.most {
				t.Errorf("%d core runs, want at most %d", got, tc.most)
			}
		})
	}
}

// A job stopped part way keeps what it learned, leaves the rest pending and starts no core after.
func TestACancelledJudgmentKeepsWhatItLearned(t *testing.T) {
	x, calls := scriptedCore(t, `case $(grep -c run "$(dirname "$0")/calls") in 1) exit 23;; 2) exit 0;; *) exec sleep 30;; esac`)
	refs, servers := judgedServers(t, 8)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	type outcome struct {
		learned bool
		err     error
	}
	done := make(chan outcome, 1)
	go func() {
		learned, err := x.judge(ctx, servers)
		done <- outcome{learned, err}
	}()
	for deadline := time.Now().Add(5 * time.Second); coreRuns(t, calls) < 3; time.Sleep(5 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("the third core run never started")
		}
	}
	cancel()
	select {
	case got := <-done:
		if got.err == nil || !got.learned {
			t.Fatalf("learned %v, err %v, want the first half learned and the stop reported", got.learned, got.err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the judgment outlived its context")
	}
	book := x.current()
	for i, ref := range refs {
		want := verdictPending
		if i < 4 {
			want = verdictAccepted
		}
		if got := book.of[ref].state; got != want {
			t.Errorf("%s: state %d, want %d", ref.Lineage, got, want)
		}
	}
	if book.err == nil {
		t.Error("the stop isn't published for the next pass to report")
	}
	if got := coreRuns(t, calls); got != 3 {
		t.Errorf("%d core runs, want none after the stop", got)
	}
}

// The core builds a mask with a panic on any error, so a server can crash a config test instead of
// failing it. A crash, a kill or a refusal splits the batch alike, and only the server that crashes the
// test alone, and again once a config with no server passes, is refused.
func TestACrashingServerIsBisectedAndRefusedAlone(t *testing.T) {
	for _, tc := range []struct{ name, script string }{
		{"a panic", `payload=$(cat); case "$payload" in *bad-secret*) echo "panic: mask" >&2; exit 2;; esac`},
		{"a kill", `payload=$(cat); case "$payload" in *bad-secret*) kill -9 $$;; esac`},
		{"a crash beside a refusal", `payload=$(cat); case "$payload" in *bad-secret*) exit 2;; *other-bad*) echo "Failed: other"; exit 23;; esac`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			x, calls := scriptedCore(t, tc.script)
			refs, servers := judgedServers(t, 32, 9)
			servers[refs[20]] = ssServer(t, "other-bad")
			if learned, err := x.judge(context.Background(), servers); err != nil || !learned {
				t.Fatalf("learned %v, err %v", learned, err)
			}
			book := x.current()
			for i, ref := range refs {
				want := verdictAccepted
				if i == 9 || i == 20 && strings.Contains(tc.script, "other-bad") {
					want = verdictRefused
				}
				if got := book.of[ref]; got.state != want || strings.Contains(got.reason, "bad-secret") {
					t.Errorf("%s: %+v, want state %d without the key", ref.Lineage, got, want)
				}
			}
			if book.err != nil {
				t.Errorf("published error %v", book.err)
			}
			if got := coreRuns(t, calls); got > 2*5+2+2*5 {
				t.Errorf("%d core runs, want a logarithm of the batch", got)
			}
		})
	}
}

// A binary that fails every config, one with no server too, refuses nothing: the job fails, and every
// server stays pending.
func TestABrokenCoreFailsTheJobRatherThanRefusingEveryServer(t *testing.T) {
	x, calls := scriptedCore(t, `exit 2`)
	refs, servers := judgedServers(t, 16)
	learned, err := x.judge(context.Background(), servers)
	if err == nil || learned {
		t.Fatalf("learned %v, err %v, want the job failed", learned, err)
	}
	book := x.current()
	for _, ref := range refs {
		if got := book.of[ref].state; got != verdictPending {
			t.Errorf("%s: state %d, want pending", ref.Lineage, got)
		}
	}
	if book.err == nil {
		t.Error("the failure isn't published")
	}
	if got := coreRuns(t, calls); got != 4+1+1 {
		t.Errorf("%d core runs, want the halving down to one server and one control test", got)
	}
}

// A server that fails a test alone once, as on a loaded host, is tested again once the control
// passes, and kept when it passes then.
func TestAServerThatFailsAloneOnceIsTestedAgain(t *testing.T) {
	x, calls := scriptedCore(t, `payload=$(cat); dir=$(dirname "$0"); case "$payload" in *bad-secret*) [ -e "$dir/failed" ] || { touch "$dir/failed"; exit 2; };; esac`)
	refs, servers := judgedServers(t, 1, 0)
	if learned, err := x.judge(context.Background(), servers); err != nil || !learned {
		t.Fatalf("learned %v, err %v", learned, err)
	}
	if got := x.current().of[refs[0]]; got.state != verdictAccepted {
		t.Errorf("verdict %+v, want accepted on the second test", got)
	}
	// The server, the control, and the server again.
	if got := coreRuns(t, calls); got != 3 {
		t.Errorf("%d core runs, want 3", got)
	}
}

// Every server that fails alone runs the control again, since the host may have recovered or failed
// in between, and is tested a second time before it is refused.
func TestTheControlTestRunsForEachServerThatFailsAlone(t *testing.T) {
	x, calls := scriptedCore(t, `payload=$(cat); case "$payload" in *bad-secret*) exit 2;; esac`)
	refs, servers := judgedServers(t, 4, 0, 3)
	if _, err := x.judge(context.Background(), servers); err != nil {
		t.Fatal(err)
	}
	if book := x.current(); book.of[refs[0]].state != verdictRefused || book.of[refs[3]].state != verdictRefused ||
		book.of[refs[1]].state != verdictAccepted || book.of[refs[2]].state != verdictAccepted {
		t.Fatalf("verdicts %+v", book.of)
	}
	// 4, then 2 and 2, then 1, 1, 1, 1, and a control and a second test for each of the two.
	if got := coreRuns(t, calls); got != 1+2+4+2*2 {
		t.Errorf("%d core runs, want 11", got)
	}
}

// A control that fails after an earlier one passed fails the job: the server that failed alone stays
// pending, and what was learned before it is kept.
func TestAControlThatFailsLaterLeavesTheServerPending(t *testing.T) {
	x, _ := scriptedCore(t, `payload=$(cat); dir=$(dirname "$0"); case "$payload" in *'"control"'*) [ -e "$dir/control" ] && exit 2; touch "$dir/control";; *bad-secret*) exit 2;; esac`)
	refs, servers := judgedServers(t, 4, 0, 3)
	learned, err := x.judge(context.Background(), servers)
	if err == nil || !learned {
		t.Fatalf("learned %v, err %v, want what came before kept and the job failed", learned, err)
	}
	book := x.current()
	for i, want := range []verdictState{verdictRefused, verdictAccepted, verdictAccepted, verdictPending} {
		if got := book.of[refs[i]].state; got != want {
			t.Errorf("%s: state %d, want %d", refs[i].Lineage, got, want)
		}
	}
	if book.err == nil {
		t.Error("the failure isn't published")
	}
}
