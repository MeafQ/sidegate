package daemon

import (
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"io/fs"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"sidegate/internal/durable"
)

// ResourcesView is api/resources: what sidegated and its core take of the gateway, and what the data dir holds. It is read
// when asked and at no other time, and carries no secret.
type ResourcesView struct {
	Daemon  ProcessResources `json:"daemon"`
	Core    ProcessResources `json:"core"`
	Host    HostResources    `json:"host"`
	Storage StorageResources `json:"storage"`
}

// ProcessResources is one process. CPUPercent is of the whole host, every CPU, since the read before; null on the first read
// of a process, and each figure is null where /proc doesn't say it.
type ProcessResources struct {
	Running       bool     `json:"running"`
	CPUPercent    *float64 `json:"cpuPercent"`
	RSSBytes      *uint64  `json:"rssBytes"`
	UptimeSeconds *uint64  `json:"uptimeSeconds"`
}

type HostResources struct {
	CPUs          int     `json:"cpus"`
	MemTotalBytes *uint64 `json:"memTotalBytes"`
}

// StorageResources sizes each database with its WAL and shared memory, the data dir as every regular file under it, and the
// room its filesystem has left for the daemon, null where the filesystem doesn't say.
type StorageResources struct {
	StateDBBytes   uint64  `json:"stateDbBytes"`
	MetricsDBBytes uint64  `json:"metricsDbBytes"`
	DataDirBytes   uint64  `json:"dataDirBytes"`
	DiskFreeBytes  *uint64 `json:"diskFreeBytes"`
}

// clockTicks is USER_HZ, what /proc counts CPU time and start times in: 100 on every Linux the gateway runs.
const clockTicks = 100

// cpuWindow is the shortest gap between two reads that a CPU share is measured over. A read sooner after the last, as two open
// pages make, answers the last share and keeps the sample it was measured from.
const cpuWindow = time.Second

// processKey is a process as it started, so a PID reused by another process starts over.
type processKey struct {
	pid   int
	start uint64
}

type cpuSample struct {
	ticks   uint64
	at      time.Time
	percent *float64
}

// resources samples /proc and the data dir. It keeps each process's last CPU sample, and nothing else, between reads.
type resources struct {
	proc    string
	dataDir string
	now     func() time.Time
	cpus    int
	self    int
	core    func() int // The core unit's MainPID as the runtime last reported it, 0 when none runs.
	free    func(string) (uint64, error)

	mu   sync.Mutex
	last map[processKey]cpuSample
}

func newResources(dataDir string, core func() int) *resources {
	return &resources{proc: "/proc", dataDir: dataDir, now: time.Now, cpus: runtime.NumCPU(), self: os.Getpid(), core: core, free: durable.FreeSpace}
}

// read is one sample of everything api/resources answers.
func (r *resources) read() ResourcesView {
	r.mu.Lock()
	defer r.mu.Unlock()
	now := r.now()
	boot := r.uptime()
	seen := map[processKey]cpuSample{}
	view := ResourcesView{
		Daemon: r.process(r.self, now, boot, seen),
		Host:   HostResources{CPUs: r.cpus, MemTotalBytes: r.memTotal()},
		Storage: StorageResources{
			StateDBBytes:   sumSizes(StatePath(r.dataDir)),
			MetricsDBBytes: sumSizes(metricsPath(r.dataDir)),
			DataDirBytes:   dirSize(r.dataDir),
		},
	}
	// This process runs whatever /proc says, as on a host without one.
	view.Daemon.Running = true
	if pid := r.core(); pid > 0 {
		view.Core = r.process(pid, now, boot, seen)
	}
	if free, err := r.free(r.dataDir); err == nil {
		view.Storage.DiskFreeBytes = &free
	}
	r.last = seen
	return view
}

// process reads pid's stat and status. One whose stat can't be read isn't running.
func (r *resources) process(pid int, now time.Time, boot *float64, seen map[processKey]cpuSample) ProcessResources {
	raw, err := os.ReadFile(filepath.Join(r.proc, strconv.Itoa(pid), "stat"))
	if err != nil {
		return ProcessResources{}
	}
	stat, err := parseStat(raw)
	if err != nil {
		return ProcessResources{}
	}
	out := ProcessResources{Running: true, RSSBytes: r.rss(pid)}
	if boot != nil {
		up := max(0, *boot-float64(stat.start)/clockTicks)
		seconds := uint64(up)
		out.UptimeSeconds = &seconds
	}
	key := processKey{pid: pid, start: stat.start}
	sample := cpuSample{ticks: stat.ticks, at: now}
	if prev, ok := r.last[key]; ok {
		wall := now.Sub(prev.at)
		if wall < cpuWindow || stat.ticks < prev.ticks {
			sample = prev
		} else {
			share := float64(stat.ticks-prev.ticks) / clockTicks / (wall.Seconds() * float64(max(1, r.cpus))) * 100
			share = math.Round(min(100, max(0, share))*10) / 10
			sample.percent = &share
		}
	}
	seen[key] = sample
	out.CPUPercent = sample.percent
	return out
}

type procStat struct {
	ticks uint64 // utime and stime
	start uint64 // starttime, in clock ticks since boot
}

// parseStat reads /proc/<pid>/stat. The command name sits in parentheses and may hold spaces and parentheses of its own,
// so the fields are counted from the last ')'.
func parseStat(raw []byte) (procStat, error) {
	end := bytes.LastIndexByte(raw, ')')
	if end < 0 {
		return procStat{}, errors.New("stat has no command name")
	}
	// After the name, field 3 (state) is index 0, so field n is index n-3: utime 14, stime 15, starttime 22.
	fields := strings.Fields(string(raw[end+1:]))
	if len(fields) < 20 {
		return procStat{}, fmt.Errorf("stat has %d fields after the command name", len(fields))
	}
	var n [3]uint64
	for i, at := range []int{11, 12, 19} {
		v, err := strconv.ParseUint(fields[at], 10, 64)
		if err != nil {
			return procStat{}, fmt.Errorf("stat field %d: %w", at+3, err)
		}
		n[i] = v
	}
	return procStat{ticks: n[0] + n[1], start: n[2]}, nil
}

// rss is VmRSS from /proc/<pid>/status, null when it isn't there, as for a kernel thread.
func (r *resources) rss(pid int) *uint64 {
	return kibField(filepath.Join(r.proc, strconv.Itoa(pid), "status"), "VmRSS:")
}

func (r *resources) memTotal() *uint64 {
	return kibField(filepath.Join(r.proc, "meminfo"), "MemTotal:")
}

// kibField is a "Name:   123 kB" line of a /proc file, in bytes.
func kibField(path, name string) *uint64 {
	file, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer file.Close()
	lines := bufio.NewScanner(file)
	for lines.Scan() {
		rest, ok := strings.CutPrefix(lines.Text(), name)
		if !ok {
			continue
		}
		fields := strings.Fields(rest)
		if len(fields) == 0 {
			return nil
		}
		kib, err := strconv.ParseUint(fields[0], 10, 64)
		if err != nil {
			return nil
		}
		size := kib * 1024
		return &size
	}
	return nil
}

// uptime is the seconds since boot /proc/uptime says, which a process's starttime counts from.
func (r *resources) uptime() *float64 {
	raw, err := os.ReadFile(filepath.Join(r.proc, "uptime"))
	if err != nil {
		return nil
	}
	fields := strings.Fields(string(raw))
	if len(fields) == 0 {
		return nil
	}
	up, err := strconv.ParseFloat(fields[0], 64)
	if err != nil {
		return nil
	}
	return &up
}

// sumSizes is a SQLite database with its WAL and shared memory, each 0 when absent.
func sumSizes(db string) uint64 {
	var total uint64
	for _, path := range []string{db, db + "-wal", db + "-shm"} {
		if info, err := os.Lstat(path); err == nil && info.Mode().IsRegular() {
			total += uint64(info.Size())
		}
	}
	return total
}

// dirSize is every regular file under dir. A link is neither followed nor counted, so current and a release's core count
// once, and an entry that goes while it is walked counts nothing.
func dirSize(dir string) uint64 {
	var total uint64
	_ = filepath.WalkDir(dir, func(_ string, d fs.DirEntry, err error) error {
		if err != nil || !d.Type().IsRegular() {
			return nil
		}
		if info, err := d.Info(); err == nil {
			total += uint64(info.Size())
		}
		return nil
	})
	return total
}
