package smartdns

import (
	"bytes"
	"errors"
	"fmt"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func testPool(t *testing.T, size int, opts PoolOptions) *Pool {
	t.Helper()
	return loadPool(t, filepath.Join(t.TempDir(), "fakeip.wal"), size, opts)
}

func loadPool(t *testing.T, path string, size int, opts PoolOptions) *Pool {
	t.Helper()
	p, err := openPool(path, opts, size)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := p.Close(); err != nil {
			t.Error(err)
		}
	})
	return p
}

func allocate(t *testing.T, p *Pool, name string) netip.Addr {
	t.Helper()
	addr, err := p.Allocate(name)
	if err != nil || !InPool(addr) {
		t.Fatalf("allocate %s: %s, %v", name, addr, err)
	}
	return addr
}

func exhausted(t *testing.T, p *Pool, name string) {
	t.Helper()
	if addr, err := p.Allocate(name); !errors.Is(err, ErrPoolExhausted) || addr.IsValid() {
		t.Fatalf("%s: got %v, %v, want pool exhausted", name, addr, err)
	}
}

func checkPin(t *testing.T, p *Pool, addr netip.Addr, want string) {
	t.Helper()
	got, release, ok := p.Pin(addr)
	if got != want || ok != (want != "") {
		t.Fatalf("Pin(%s): got %q, %v, want %q", addr, got, ok, want)
	}
	if ok {
		release()
	}
}

// Drop the descriptor with no Compact or orderly Close, as on SIGKILL.
func crash(t *testing.T, p *Pool) {
	t.Helper()
	if err := p.wal.Close(); err != nil {
		t.Fatal(err)
	}
	p.wal = nil
}

func TestAddressSpace(t *testing.T) {
	if poolSize != 130815 || poolAddr(0).String() != "198.18.1.0" || poolAddr(poolSize-1).String() != "198.19.255.254" {
		t.Fatal("wrong pool bounds")
	}
	addr := netip.MustParseAddr("198.18.1.0")
	for i := range uint32(poolSize) {
		if !InPool(addr) || poolAddr(i) != addr || !ReservedPrefix.Contains(addr) || ServicePrefix.Contains(addr) {
			t.Fatalf("offset %d: %v", i, addr)
		}
		addr = addr.Next()
	}
	for _, s := range []string{"198.17.255.255", "198.18.0.0", "198.18.0.255", "198.19.255.255", "198.20.0.0", "::1", "::ffff:198.18.1.0"} {
		if InPool(netip.MustParseAddr(s)) {
			t.Errorf("%s in pool", s)
		}
	}
	if InPool(netip.Addr{}) {
		t.Error("invalid address in pool")
	}
}

func TestPoolColdBootAndJournal(t *testing.T) {
	path := filepath.Join(t.TempDir(), "fakeip.wal")
	p, err := OpenPool(path, PoolOptions{})
	if err != nil {
		t.Fatal(err)
	}
	checkPin(t, p, poolAddr(0), "")
	checkPin(t, p, netip.IPv6Loopback(), "")
	a := allocate(t, p, "EXample.com.")
	if again := allocate(t, p, "example.com"); again != a || a != poolAddr(preferred("example.com", poolSize)) {
		t.Fatalf("unstable allocation %s vs %s", a, again)
	}
	if st, err := os.Stat(path); err != nil || st.Mode().Perm() != 0600 || st.Size() == 0 {
		t.Fatalf("wal before close: %v %v", st, err)
	}
	if _, _, ok := p.Pin(a); !ok {
		t.Fatal("pin failed")
	}
	crash(t, p)
	p = loadPool(t, path, poolSize, PoolOptions{})
	if got := p.slots[p.byDomain["example.com"]].activeFlows; got != 0 {
		t.Fatalf("recovered %d flows", got)
	}
	checkPin(t, p, a, "example.com")
	b := allocate(t, p, "other.test")
	before, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := p.Compact(); err != nil {
		t.Fatal(err)
	}
	after, err := os.Stat(path)
	if err != nil || os.SameFile(before, after) || after.Mode().Perm() != 0600 {
		t.Fatalf("atomic compaction: %v %v", after, err)
	}
	c := allocate(t, p, "after.test")
	crash(t, p)
	p = loadPool(t, path, poolSize, PoolOptions{})
	checkPin(t, p, a, "example.com")
	checkPin(t, p, b, "other.test")
	checkPin(t, p, c, "after.test")
	if err := p.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := p.Allocate("closed.test"); !errors.Is(err, os.ErrClosed) {
		t.Errorf("allocation on closed pool: %v", err)
	}
	if err := p.Compact(); !errors.Is(err, os.ErrClosed) {
		t.Errorf("compact on closed pool: %v", err)
	}
	checkPin(t, p, a, "")
}

func TestTTLGraceAndQuarantine(t *testing.T) {
	now := time.Unix(100, 0)
	opts := PoolOptions{Now: func() time.Time { return now }}
	p := testPool(t, 1, opts)
	a := allocate(t, p, "old.test")
	now = now.Add(DefaultTTL - time.Second)
	exhausted(t, p, "new.test")
	if allocate(t, p, "OLD.test.") != a {
		t.Fatal("renewal moved")
	}
	now = now.Add(DefaultTTL + DefaultGrace - time.Nanosecond)
	exhausted(t, p, "new.test")
	if p.slots[0].fqdn != "old.test" {
		t.Fatal("lost mapping within grace")
	}
	now = now.Add(time.Nanosecond)
	exhausted(t, p, "new.test")
	checkPin(t, p, a, "")
	crash(t, p)
	p = loadPool(t, p.path, 1, opts)
	now = now.Add(DefaultQuarantine - time.Nanosecond)
	exhausted(t, p, "new.test")
	if err := p.Compact(); err != nil {
		t.Fatal(err)
	}
	crash(t, p)
	p = loadPool(t, p.path, 1, opts)
	now = now.Add(time.Nanosecond)
	if allocate(t, p, "new.test") != a {
		t.Fatal("did not reassign")
	}
	crash(t, p)
	p = loadPool(t, p.path, 1, opts)
	checkPin(t, p, a, "new.test")
	exhausted(t, p, "old.test")
}

func TestRenewalSurvivesShorterTTLAfterCrash(t *testing.T) {
	now := time.Unix(800, 0)
	opts := PoolOptions{Now: func() time.Time { return now }, Grace: time.Second}
	p := testPool(t, 1, opts)
	a := allocate(t, p, "renewed.test")
	now = now.Add(20 * time.Second)
	allocate(t, p, "renewed.test")
	crash(t, p)

	opts.TTL = 30 * time.Second
	p = loadPool(t, p.path, 1, opts)
	allocate(t, p, "renewed.test")
	now = now.Add(50 * time.Second)
	exhausted(t, p, "new.test")
	checkPin(t, p, a, "renewed.test")
}

func TestFailedRenewalNeedsGraceCoveringTTL(t *testing.T) {
	for _, grace := range []time.Duration{time.Second, DefaultTTL} {
		now := time.Unix(800, 0)
		p := testPool(t, 1, PoolOptions{Now: func() time.Time { return now }, Grace: grace})
		addr := allocate(t, p, "cached.test")
		now = now.Add(DefaultTTL)
		if err := p.wal.Close(); err != nil {
			t.Fatal(err)
		}
		got, err := p.Allocate("cached.test")
		p.wal = nil
		if grace < DefaultTTL {
			if !errors.Is(err, os.ErrClosed) || got.IsValid() {
				t.Fatalf("advertised an unprotected renewal: %v, %v", got, err)
			}
		} else if err != nil || got != addr {
			t.Fatalf("lost a lease covered by grace: %v, %v", got, err)
		}
	}
}

func TestSkippedRenewalStillProtectsLeaseThroughGrace(t *testing.T) {
	now := time.Unix(500, 0)
	p := testPool(t, 1, PoolOptions{Now: func() time.Time { return now }})
	a := allocate(t, p, "cached.test")
	now = now.Add(DefaultTTL / 3)
	allocate(t, p, "cached.test")
	checkPin(t, p, a, "cached.test")
	now = now.Add(DefaultTTL + DefaultGrace - time.Nanosecond)
	exhausted(t, p, "next.test")
	if p.slots[0].fqdn != "cached.test" {
		t.Fatal("retired before the last advertised lease plus grace")
	}
}

func TestPinAndIdleGrace(t *testing.T) {
	now := time.Unix(500, 0)
	p := testPool(t, 1, PoolOptions{Now: func() time.Time { return now }})
	a := allocate(t, p, "live.test")
	_, first, _ := p.Pin(a)
	_, last, _ := p.Pin(a)
	first()
	first()
	now = now.Add(24 * time.Hour)
	exhausted(t, p, "next.test")
	last()
	now = now.Add(DefaultGrace - time.Nanosecond)
	exhausted(t, p, "next.test")
	if p.slots[0].fqdn != "live.test" {
		t.Fatal("retired during flow or idle grace")
	}
	now = now.Add(time.Nanosecond)
	exhausted(t, p, "next.test")
	checkPin(t, p, a, "")
	now = now.Add(DefaultQuarantine)
	allocate(t, p, "next.test")
	checkPin(t, p, a, "next.test")
}

func TestCollisionScansPastQuarantine(t *testing.T) {
	now := time.Unix(700, 0)
	p := testPool(t, 3, PoolOptions{Now: func() time.Time { return now }})
	var names []string
	for i := 0; len(names) < 4; i++ {
		name := fmt.Sprintf("n%d.test", i)
		if preferred(name, 3) == 2 {
			names = append(names, name)
		}
	}
	a := allocate(t, p, names[0])
	b := allocate(t, p, names[1])
	if a != poolAddr(2) || b != poolAddr(0) {
		t.Fatalf("collision did not wrap: %s %s", a, b)
	}
	_, release, _ := p.Pin(b)
	defer release()
	now = now.Add(24 * time.Hour)
	if c := allocate(t, p, names[2]); c != poolAddr(1) {
		t.Fatalf("did not skip quarantine and pin: %s", c)
	}
	now = now.Add(DefaultQuarantine)
	if d := allocate(t, p, names[3]); d != a {
		t.Fatalf("did not reuse preferred offset: %s", d)
	}
	checkPin(t, p, b, names[1])
}

func TestRecoverDamagedJournal(t *testing.T) {
	path := filepath.Join(t.TempDir(), "fakeip.wal")
	rec := func(i uint32, name string) []byte { return record(i, slot{fqdn: name, expiresAt: time.Now()}) }
	bad := rec(1, "bad.test")
	bad[0] = '2' // checksum mismatch, still a valid offset
	wire := bytes.Join([][]byte{rec(0, "one.test"), bad, []byte("garbage\n"), rec(99, "outside.test"), rec(1, "invalid..test"),
		bytes.Repeat([]byte{'x'}, 9000), []byte("\n"), rec(3, "two.test"), rec(1, "cut.test")[:12]}, nil)
	if err := os.WriteFile(path, wire, 0644); err != nil {
		t.Fatal(err)
	}
	p := loadPool(t, path, 4, PoolOptions{})
	checkPin(t, p, poolAddr(0), "one.test")
	checkPin(t, p, poolAddr(3), "two.test")
	checkPin(t, p, poolAddr(1), "")
	checkPin(t, p, poolAddr(2), "")
	a := allocate(t, p, "post-recovery.test")
	crash(t, p)
	p = loadPool(t, path, 4, PoolOptions{})
	checkPin(t, p, a, "post-recovery.test")
	if got, err := os.Stat(path); err != nil || got.Mode().Perm() != 0600 {
		t.Fatalf("permissions: %v %v", got, err)
	}
}

func TestOpenPoolRemovesAbandonedCompactions(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "fakeip.wal")
	p := loadPool(t, path, 1, PoolOptions{})
	ip := allocate(t, p, "durable.test")
	crash(t, p)
	for _, name := range []string{".fakeip.wal.123", ".fakeip.wal.456", ".other.wal.123", ".fakeip.wal2.123"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte("partial"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	p = loadPool(t, path, 1, PoolOptions{})
	checkPin(t, p, ip, "durable.test")
	for _, name := range []string{".fakeip.wal.123", ".fakeip.wal.456"} {
		if _, err := os.Stat(filepath.Join(dir, name)); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("stale file %q: %v", name, err)
		}
	}
	for _, name := range []string{".other.wal.123", ".fakeip.wal2.123"} {
		if _, err := os.Stat(filepath.Join(dir, name)); err != nil {
			t.Errorf("unrelated file %q: %v", name, err)
		}
	}
}

func TestOpenPoolReplaysWhenTempCannotBeRemoved(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "fakeip.wal")
	p := loadPool(t, path, 1, PoolOptions{})
	ip := allocate(t, p, "durable.test")
	crash(t, p)
	if err := os.WriteFile(filepath.Join(dir, ".fakeip.wal.123"), []byte("partial"), 0600); err != nil {
		t.Fatal(err)
	}
	// The journal remains writable, but the directory disallows unlink.
	if err := os.Chmod(dir, 0500); err != nil {
		t.Fatal(err)
	}
	defer os.Chmod(dir, 0700)
	checkPin(t, loadPool(t, path, 1, PoolOptions{}), ip, "durable.test")
}

func TestAutoCompact(t *testing.T) {
	path := filepath.Join(t.TempDir(), "fakeip.wal")
	line := record(0, slot{fqdn: "old.test", expiresAt: time.Now()})
	if err := os.WriteFile(path, bytes.Repeat(line, 4095), 0600); err != nil {
		t.Fatal(err)
	}
	p := loadPool(t, path, 3, PoolOptions{})
	a := allocate(t, p, "a.test")
	b := allocate(t, p, "b.test")
	data, err := os.ReadFile(path)
	if err != nil || bytes.Count(data, []byte{'\n'}) != 3 {
		t.Fatalf("compaction: %d bytes, %v", len(data), err)
	}
	crash(t, p)
	p = loadPool(t, path, 3, PoolOptions{})
	checkPin(t, p, poolAddr(0), "old.test")
	checkPin(t, p, a, "a.test")
	checkPin(t, p, b, "b.test")
}

func TestPoolRejectsInvalidAndUnjournaledNames(t *testing.T) {
	p := testPool(t, 1, PoolOptions{})
	for _, name := range []string{"", ".", "a..test", "a\tb.test", "x\n.test", strings.Repeat("a", 64) + ".test"} {
		if _, err := p.Allocate(name); err == nil {
			t.Errorf("allocated %q", name)
		}
	}
	if err := p.wal.Close(); err != nil {
		t.Fatal(err)
	}
	if a, err := p.Allocate("no-write.test"); err == nil || a.IsValid() {
		t.Fatalf("published on WAL error: %v %v", a, err)
	}
	checkPin(t, p, poolAddr(0), "")
	p.wal = nil
}

func TestConcurrentPinsAndAllocation(t *testing.T) {
	var seconds atomic.Int64
	p := testPool(t, 4, PoolOptions{Now: func() time.Time { return time.Unix(seconds.Load(), 0) }})
	var wg sync.WaitGroup
	for i := range 8 {
		wg.Go(func() {
			name := fmt.Sprintf("n%d.test", i)
			for range 30 {
				seconds.Add(3600)
				a, err := p.Allocate(name)
				if errors.Is(err, ErrPoolExhausted) {
					continue
				}
				if err != nil {
					t.Error(err)
					return
				}
				held, release, ok := p.Pin(a)
				if !ok {
					continue
				}
				seconds.Add(3600)
				check, again, ok := p.Pin(a)
				if !ok || check != held {
					t.Errorf("assignment moved under pin: %s to %s", held, check)
				}
				if ok {
					again()
				}
				release()
			}
		})
	}
	wg.Go(func() {
		for range 4 {
			if err := p.Compact(); err != nil {
				t.Error(err)
			}
		}
	})
	wg.Wait()
}
