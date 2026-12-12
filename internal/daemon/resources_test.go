package daemon

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// fakeProc is a /proc with only what the resources read: uptime, meminfo, and each process's stat and status.
type fakeProc struct {
	t   *testing.T
	dir string
}

func newFakeProc(t *testing.T) fakeProc {
	p := fakeProc{t: t, dir: t.TempDir()}
	p.write("uptime", "1000.50 3000.00\n")
	p.write("meminfo", "MemTotal:        3145728 kB\nMemFree:          100000 kB\n")
	return p
}

func (p fakeProc) write(name, body string) {
	p.t.Helper()
	path := filepath.Join(p.dir, name)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		p.t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
		p.t.Fatal(err)
	}
}

// process writes pid's stat with comm as its name, utime and stime in ticks, and starttime in ticks since boot.
func (p fakeProc) process(pid int, comm string, utime, stime, start uint64, rssKiB int) {
	p.t.Helper()
	rest := []string{"S", "1", "1", "1", "0", "-1", "4194560", "100", "0", "0", "0", fmt.Sprint(utime), fmt.Sprint(stime), "0", "0", "20", "0", "8", "0", fmt.Sprint(start), "100000", "200"}
	p.write(filepath.Join(fmt.Sprint(pid), "stat"), fmt.Sprintf("%d (%s) %s\n", pid, comm, strings.Join(rest, " ")))
	p.write(filepath.Join(fmt.Sprint(pid), "status"), fmt.Sprintf("Name:\t%s\nVmPeak:\t  99999 kB\nVmRSS:\t  %d kB\nThreads:\t8\n", comm, rssKiB))
}

type resourceRig struct {
	proc    fakeProc
	data    string
	clock   time.Time
	corePID int
	r       *resources
}

func newResourceRig(t *testing.T) *resourceRig {
	rig := &resourceRig{proc: newFakeProc(t), data: filepath.Join(t.TempDir(), "sidegate"), clock: time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)}
	if err := os.MkdirAll(rig.data, 0o700); err != nil {
		t.Fatal(err)
	}
	rig.r = &resources{proc: rig.proc.dir, dataDir: rig.data, now: func() time.Time { return rig.clock }, cpus: 4, self: 10,
		core: func() int { return rig.corePID }, free: func(string) (uint64, error) { return 12_456_789_012, nil }}
	return rig
}

func percent(p *float64) string {
	if p == nil {
		return "null"
	}
	return fmt.Sprint(*p)
}

func TestParseStatCountsFieldsFromTheLastParenthesis(t *testing.T) {
	for _, comm := range []string{"sidegated", "xray worker", "a) (b", "))", "x (y) z"} {
		p := newFakeProc(t)
		p.process(7, comm, 120, 30, 4500, 1)
		raw, err := os.ReadFile(filepath.Join(p.dir, "7", "stat"))
		if err != nil {
			t.Fatal(err)
		}
		got, err := parseStat(raw)
		if err != nil {
			t.Fatalf("%q: %v", comm, err)
		}
		if got != (procStat{ticks: 150, start: 4500}) {
			t.Errorf("%q reads %+v", comm, got)
		}
	}
	for _, raw := range []string{"", "7 (name S 1 2", "7 (x) S 1 2 3"} {
		if _, err := parseStat([]byte(raw)); err == nil {
			t.Errorf("%q parses", raw)
		}
	}
}

// The first read of a process has no share yet; the next, a window later, is its CPU time over the host's whole capacity.
func TestResourcesCPUShareIsOfTheWholeHostSinceTheLastRead(t *testing.T) {
	rig := newResourceRig(t)
	rig.proc.process(10, "sidegated", 1000, 200, 50_000, 36_668)
	first := rig.r.read()
	if first.Daemon.CPUPercent != nil {
		t.Fatalf("the first read's share is %s, want null", percent(first.Daemon.CPUPercent))
	}
	// 5 s later the daemon spent 0.6 s of CPU: 0.6 / (5 * 4 CPUs) = 3%.
	rig.clock = rig.clock.Add(5 * time.Second)
	rig.proc.process(10, "sidegated", 1040, 220, 50_000, 36_668)
	second := rig.r.read()
	if second.Daemon.CPUPercent == nil || *second.Daemon.CPUPercent != 3 {
		t.Errorf("the share is %s, want 3", percent(second.Daemon.CPUPercent))
	}
	// A read within the window, as a second open page makes, answers the last share and keeps its sample.
	rig.clock = rig.clock.Add(200 * time.Millisecond)
	rig.proc.process(10, "sidegated", 1100, 220, 50_000, 36_668)
	soon := rig.r.read()
	if soon.Daemon.CPUPercent == nil || *soon.Daemon.CPUPercent != 3 {
		t.Errorf("a read within the window says %s, want the last 3", percent(soon.Daemon.CPUPercent))
	}
	// More CPU than the host has, as a clock step makes, is 100.
	rig.clock = rig.clock.Add(time.Second)
	rig.proc.process(10, "sidegated", 9000, 220, 50_000, 36_668)
	if got := rig.r.read().Daemon.CPUPercent; got == nil || *got != 100 {
		t.Errorf("an impossible share is %s, want 100", percent(got))
	}
}

func TestResourcesReadMemoryUptimeAndHost(t *testing.T) {
	rig := newResourceRig(t)
	rig.proc.process(10, "sidegated", 0, 0, 50, 36_668)
	rig.corePID = 20
	rig.proc.process(20, "xray", 0, 0, 25_050, 27_748)
	view := rig.r.read()
	if view.Host.CPUs != 4 || view.Host.MemTotalBytes == nil || *view.Host.MemTotalBytes != 3_221_225_472 {
		t.Errorf("host reads %+v", view.Host)
	}
	if !view.Daemon.Running || view.Daemon.RSSBytes == nil || *view.Daemon.RSSBytes != 36_668*1024 {
		t.Errorf("daemon reads %+v", view.Daemon)
	}
	// Up 1000.5 s since boot, started 0.5 s and 250.5 s after it.
	if view.Daemon.UptimeSeconds == nil || *view.Daemon.UptimeSeconds != 1000 {
		t.Errorf("daemon uptime %v", view.Daemon.UptimeSeconds)
	}
	if !view.Core.Running || view.Core.UptimeSeconds == nil || *view.Core.UptimeSeconds != 750 || *view.Core.RSSBytes != 27_748*1024 {
		t.Errorf("core reads %+v", view.Core)
	}
}

// A PID another process took since the last read starts over: its first read has no share.
func TestResourcesStartOverForAReusedPID(t *testing.T) {
	rig := newResourceRig(t)
	rig.proc.process(10, "sidegated", 0, 0, 50, 1)
	rig.corePID = 20
	rig.proc.process(20, "xray", 500, 0, 1000, 1)
	rig.r.read()
	rig.clock = rig.clock.Add(5 * time.Second)
	rig.proc.process(20, "xray", 10, 0, 2000, 1)
	if got := rig.r.read().Core.CPUPercent; got != nil {
		t.Errorf("a restarted core's first share is %s, want null", percent(got))
	}
	rig.clock = rig.clock.Add(5 * time.Second)
	rig.proc.process(20, "xray", 110, 0, 2000, 1)
	if got := rig.r.read().Core.CPUPercent; got == nil || *got != 5 {
		t.Errorf("its next share is %s, want 5", percent(got))
	}
	if len(rig.r.last) != 2 {
		t.Errorf("the reads keep %d samples, want one per process", len(rig.r.last))
	}
}

// No core PID, or one /proc no longer lists, is a core that isn't running. The daemon runs whatever /proc says.
func TestResourcesWithoutACoreOrProc(t *testing.T) {
	rig := newResourceRig(t)
	rig.proc.process(10, "sidegated", 0, 0, 50, 1)
	if got := rig.r.read().Core; got != (ProcessResources{}) {
		t.Errorf("no core PID reads %+v", got)
	}
	rig.corePID = 99
	if got := rig.r.read().Core; got != (ProcessResources{}) {
		t.Errorf("a core gone from /proc reads %+v", got)
	}
	rig.r.proc = filepath.Join(t.TempDir(), "none")
	rig.r.free = func(string) (uint64, error) { return 0, errors.New("no statfs") }
	view := rig.r.read()
	if !view.Daemon.Running || view.Daemon.CPUPercent != nil || view.Daemon.RSSBytes != nil || view.Daemon.UptimeSeconds != nil {
		t.Errorf("without /proc the daemon reads %+v", view.Daemon)
	}
	if view.Host.MemTotalBytes != nil || view.Storage.DiskFreeBytes != nil {
		t.Errorf("without /proc or statfs: host %+v, storage %+v", view.Host, view.Storage)
	}
}

func TestResourcesSizeTheDatabasesAndTheDataDir(t *testing.T) {
	rig := newResourceRig(t)
	rig.proc.process(10, "sidegated", 0, 0, 50, 1)
	files := map[string]int{
		"state.db": 4096, "state.db-wal": 1000, "state.db-shm": 32, "metrics.db": 2048, "metrics.db-wal": 500,
		"bootstrap.json": 100, "releases/abc/sidegated": 7000, "cores/def/xray": 9000,
	}
	var total uint64
	for name, size := range files {
		path := filepath.Join(rig.data, name)
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, make([]byte, size), 0o600); err != nil {
			t.Fatal(err)
		}
		total += uint64(size)
	}
	// Links count nothing and aren't followed: current, and a release's core.
	for target, link := range map[string]string{"releases/abc": "current", "../../cores/def/xray": "releases/abc/xray", t.TempDir(): "elsewhere"} {
		if err := os.Symlink(target, filepath.Join(rig.data, link)); err != nil {
			t.Fatal(err)
		}
	}
	got := rig.r.read().Storage
	want := StorageResources{StateDBBytes: 5128, MetricsDBBytes: 2548, DataDirBytes: total}
	if free := got.DiskFreeBytes; free == nil || *free != 12_456_789_012 {
		t.Errorf("disk free %v", free)
	}
	got.DiskFreeBytes = nil
	if got != want {
		t.Errorf("storage reads %+v, want %+v", got, want)
	}
}

// api/resources answers locally on the shared API, a read like any other.
func TestResourcesRoute(t *testing.T) {
	_, server := newPageDaemon(t)
	got := read(t, server.URL, "api/resources")
	if got.status != 200 {
		t.Fatalf("api/resources answered %d: %s", got.status, got.body)
	}
	for _, field := range []string{`"daemon":{"running":true`, `"core":{"running":false`, `"host":{"cpus":`, `"storage":{"stateDbBytes":`} {
		if !strings.Contains(got.body, field) {
			t.Errorf("the answer lacks %s: %s", field, got.body)
		}
	}
}
