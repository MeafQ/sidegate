package smartdns

import (
	"bytes"
	"errors"
	"fmt"
	"maps"
	"math/rand/v2"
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

// alone asks for each name on a bridge of its own, so that only the pool's size limits it.
func alone(name string) Holder { return Holder{name, client4} }

func allocate(t *testing.T, p *Pool, name string) netip.Addr {
	t.Helper()
	addr, err := p.Allocate(name, alone(name))
	if err != nil || !InPool(addr) {
		t.Fatalf("allocate %s: %s, %v", name, addr, err)
	}
	checkLists(t, p)
	return addr
}

func exhausted(t *testing.T, p *Pool, name string) {
	t.Helper()
	if addr, err := p.Allocate(name, alone(name)); !errors.Is(err, ErrPoolExhausted) || addr.IsValid() {
		t.Fatalf("%s: got %v, %v, want pool exhausted", name, addr, err)
	}
	checkLists(t, p)
}

// checkLists walks every list: a slot is in the one its mapping and its flows call for, the links agree both
// ways, and each holder counts for what it holds.
func checkLists(t *testing.T, p *Pool) {
	t.Helper()
	seen, held := 0, shares{}
	for id, l := range p.lists {
		last, n := int32(none), 0
		for i := l.first; i != none; i = p.slots[i].next {
			s := &p.slots[i]
			used := listID(id) == busy
			mapped := used || listID(id) == idle || listID(id) == spent
			if s.list != listID(id) || s.prev != last || (s.fqdn != "") != mapped || (s.activeFlows > 0) != used || s.holder != nobody && !used && listID(id) != idle {
				t.Fatalf("slot %d in list %d after %d: %+v", i, id, last, *s)
			}
			if at, ok := p.byDomain[s.fqdn]; ok != mapped || mapped && at != uint32(i) {
				t.Fatalf("%q is at %d, %v, and slot %d has it", s.fqdn, at, ok, i)
			}
			if s.holder != nobody {
				held.add(s.holder.Value(), 1)
			}
			last = i
			n++
		}
		if l.last != last || l.len != n {
			t.Fatalf("list %d ends at %d with %d slots, and has %d, %d", id, last, n, l.last, l.len)
		}
		seen += n
	}
	if seen != len(p.slots) || !maps.Equal(held, p.held) {
		t.Fatalf("%d of %d slots are in lists, holding %v, counted %v", seen, len(p.slots), held, p.held)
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
	checkLists(t, p)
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
	if _, err := p.Allocate("closed.test", alone("closed.test")); !errors.Is(err, os.ErrClosed) {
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

// The journal holds no order, so a restart finds what ends first wherever its address is: neither an
// ended quarantine nor a lapsed grace waits for a later one at a lower address.
func TestARestartFindsWhatEndsFirst(t *testing.T) {
	now := time.Unix(100, 0)
	opts := PoolOptions{Now: func() time.Time { return now }}
	reload := func(t *testing.T, slots ...slot) *Pool {
		p := testPool(t, len(slots), opts)
		for i, s := range slots {
			if err := p.appendRecord(uint32(i), s); err != nil {
				t.Fatal(err)
			}
		}
		crash(t, p)
		p = loadPool(t, p.path, len(slots), opts)
		checkLists(t, p)
		return p
	}
	t.Run("quarantine", func(t *testing.T) {
		p := reload(t, slot{quarantineUntil: now.Add(DefaultQuarantine)}, slot{quarantineUntil: now.Add(time.Second)})
		exhausted(t, p, "new.test")
		now = now.Add(time.Second)
		if got := allocate(t, p, "new.test"); got != poolAddr(1) {
			t.Errorf("allocated %s, want the address whose quarantine ended", got)
		}
	})
	t.Run("grace", func(t *testing.T) {
		p := reload(t, slot{fqdn: "later.test", expiresAt: now.Add(DefaultTTL)}, slot{fqdn: "sooner.test", expiresAt: now})
		now = now.Add(DefaultGrace)
		name := "new.test"
		for preferred(name, 2) != 0 {
			name = "a" + name
		}
		p.Allocate(name, alone(name)) // Which retires the mapping past its grace, for the next name to take.
		checkPin(t, p, poolAddr(0), "later.test")
		checkPin(t, p, poolAddr(1), "")
	})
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
		got, err := p.Allocate("cached.test", alone("cached.test"))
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

func TestPastItsGraceANameKeepsItsAddressWhileThereIsRoom(t *testing.T) {
	now := time.Unix(100, 0)
	p := testPool(t, 64, PoolOptions{Now: func() time.Time { return now }})
	allocate(t, p, "renewed.test")
	a := allocate(t, p, "idle.test")
	now = now.Add(DefaultGrace)
	allocate(t, p, "renewed.test")
	now = now.Add(DefaultTTL)
	allocate(t, p, "new.test")
	if p.held[alone("idle.test")] != 0 || p.held[alone("renewed.test")] != 1 {
		t.Errorf("counted %v", p.held)
	}
	checkPin(t, p, a, "idle.test")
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
		if _, err := p.Allocate(name, alone(name)); err == nil {
			t.Errorf("allocated %q", name)
		}
	}
	if err := p.wal.Close(); err != nil {
		t.Fatal(err)
	}
	if a, err := p.Allocate("no-write.test", alone("no-write.test")); err == nil || a.IsValid() {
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
				a, err := p.Allocate(name, alone(name))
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
	checkLists(t, p)
}

// A long random life against what clients rely on: an address answers for one name while a flow uses it,
// through its last lease and grace, and for nobody through the quarantine after that. A name asked for
// again in that time keeps its address, over a crash too.
func TestAnAddressMeansOneNameUntilItsQuarantineEnds(t *testing.T) {
	type promise struct {
		name string
		used time.Time // The end of the last lease or flow.
	}
	for seed := range uint64(6) {
		t.Run(fmt.Sprint(seed), func(t *testing.T) {
			t.Parallel()
			random := rand.New(rand.NewPCG(seed, 1))
			now := time.Unix(1_000_000, 0)
			opts := PoolOptions{Now: func() time.Time { return now }}
			p := testPool(t, 24, opts)
			promises := map[netip.Addr]promise{}
			flows := map[netip.Addr][]func(){}
			asked, refused, moved := 0, 0, 0
			for range 1500 {
				switch random.IntN(10) {
				case 0, 1, 2, 3, 4:
					name := fmt.Sprintf("n%d.test", random.IntN(60))
					from := Holder{fmt.Sprintf("br%d", random.IntN(3)), netip.AddrFrom4([4]byte{10, 0, 0, byte(random.IntN(4))})}
					asked++
					addr, err := p.Allocate(name, from)
					for at, was := range promises {
						if was.name == name && at != addr && (len(flows[at]) > 0 || now.Before(was.used.Add(DefaultGrace))) {
							t.Fatalf("%s moved from %s to %v, %v", name, at, addr, err)
						}
					}
					if errors.Is(err, ErrPoolExhausted) {
						refused++
						break
					}
					if err != nil {
						t.Fatal(err)
					}
					if was, ok := promises[addr]; ok && was.name != name {
						moved++
						if len(flows[addr]) > 0 || now.Before(was.used.Add(DefaultGrace+DefaultQuarantine)) {
							t.Fatalf("%s went from %s to %s", addr, was.name, name)
						}
					}
					promises[addr] = promise{name, now.Add(DefaultTTL)}
				case 5, 6:
					addr := poolAddr(random.Uint32N(24))
					name, release, ok := p.Pin(addr)
					was, promised := promises[addr]
					if ok && name != was.name || !ok && promised && (len(flows[addr]) > 0 || now.Before(was.used.Add(DefaultGrace))) {
						t.Fatalf("%s is %q, %v, want %q", addr, name, ok, was.name)
					}
					if ok {
						flows[addr] = append(flows[addr], release)
					}
				case 7:
					for addr, held := range flows {
						held[0]()
						if flows[addr] = held[1:]; len(flows[addr]) == 0 {
							delete(flows, addr)
						}
						if was := promises[addr]; now.After(was.used) {
							promises[addr] = promise{was.name, now}
						}
					}
				case 8:
					now = now.Add(time.Duration(random.Int64N(int64(5 * time.Minute))))
				case 9:
					if random.IntN(20) > 0 {
						break
					}
					crash(t, p)
					p = loadPool(t, p.path, 24, opts)
					clear(flows)
				}
				checkLists(t, p)
			}
			if refused == 0 || moved < 20 {
				t.Errorf("of %d names asked for, %d were refused and %d took another's address, so this proves little", asked, refused, moved)
			}
		})
	}
}

// flood has each client on a bridge ask for new names, one each in turn, until all of them are refused.
func flood(t *testing.T, p *Pool, bridge string, clients int) (held int) {
	t.Helper()
	for going := true; going; {
		going = false
		for c := range clients {
			from := Holder{bridge, netip.AddrFrom4([4]byte{10, 66, byte(c >> 8), byte(c)})}
			addr, err := p.Allocate(fmt.Sprintf("n%d.%s.flood.test", p.records, bridge), from)
			if err == nil && InPool(addr) {
				held++
				going = true
			} else if !errors.Is(err, ErrPoolExhausted) {
				t.Fatal(err)
			}
		}
	}
	checkLists(t, p)
	return held
}

func TestAFloodLeavesAddressesForOthers(t *testing.T) {
	const size = 360
	for _, tt := range []struct{ clients, held, same, other int }{
		{1, size / 3, size / 9, size / 6},
		{8, size / 2, 1, size / 6},
		{200, size / 2, 0, size / 6},
	} {
		t.Run(fmt.Sprint(tt.clients), func(t *testing.T) {
			t.Parallel()
			now := time.Unix(100, 0)
			p := testPool(t, size, PoolOptions{Now: func() time.Time { return now }})
			if held := flood(t, p, "br0", tt.clients); held > tt.held {
				t.Errorf("the flood holds %d of %d addresses, want at most %d", held, size, tt.held)
			}
			for _, next := range []struct {
				bridge string
				want   int
			}{{"br0", tt.same}, {"br1", tt.other}} {
				n, from := 0, Holder{next.bridge, client4}
				for ; ; n++ {
					if _, err := p.Allocate(fmt.Sprintf("n%d.%s.next.test", n, next.bridge), from); err != nil {
						break
					}
				}
				if n < next.want {
					t.Errorf("another client gets %d addresses on %s, want %d", n, next.bridge, next.want)
				}
			}
		})
	}
}

// What a flood took is free for the taking once nobody used it through its grace: the client that flooded
// gets a new name whenever it asks, and none costs more for all that is left behind.
func TestAnIdlePoolServesNewNames(t *testing.T) {
	t.Parallel()
	const size = 200
	now := time.Unix(100, 0)
	p := testPool(t, size, PoolOptions{Now: func() time.Time { return now }})
	for i := range 4 {
		flood(t, p, fmt.Sprintf("br%d", i), 5)
	}
	from := Holder{"br0", netip.AddrFrom4([4]byte{10, 66, 0, 0})}
	if _, err := p.Allocate("late.test", from); !errors.Is(err, ErrPoolExhausted) {
		t.Fatalf("the flood left its client room, so this proves nothing: %v", err)
	}
	now = now.Add(time.Hour)
	most := 0
	for i := range size {
		now = now.Add(time.Minute)
		before := p.records
		_, err := p.Allocate(fmt.Sprintf("n%d.late.test", i), from)
		if err != nil {
			t.Fatalf("name %d: %v, with %d free", i, err, p.lists[free].len)
		}
		most = max(most, p.records-before)
	}
	if most > 3 {
		t.Errorf("one new name wrote %d records", most)
	}
	checkLists(t, p)
}

// What the journal restores counts against nobody until somebody asks for it again, and goes as the pool
// needs it like any other, also where the clock was a day ahead when it was written.
func TestRestoredNamesCountAgainstWhoAsksAgain(t *testing.T) {
	t.Parallel()
	now := time.Unix(100_000, 0)
	opts := PoolOptions{Now: func() time.Time { return now }}
	p := testPool(t, 100, opts)
	flood(t, p, "br0", 3)
	kept := p.slots[p.lists[idle].first].fqdn
	was := p.byDomain[kept]
	crash(t, p)
	now = now.Add(-24 * time.Hour)
	p = loadPool(t, p.path, 100, opts)
	checkLists(t, p)
	if len(p.held) != 0 || len(p.byDomain) == 0 {
		t.Fatalf("%d names restored count against %v", len(p.byDomain), p.held)
	}
	from := Holder{"br5", netip.MustParseAddr("10.0.0.7")}
	if addr, err := p.Allocate(kept, from); err != nil || addr != poolAddr(was) || p.held[from] != 1 {
		t.Fatalf("%s: %v, %v, held %v", kept, addr, err, p.held)
	}
	checkLists(t, p)
	now = now.Add(time.Hour)
	for i := range 120 {
		now = now.Add(time.Minute)
		if _, err := p.Allocate(fmt.Sprintf("n%d.new.test", i), from); err != nil {
			t.Fatalf("name %d: %v", i, err)
		}
	}
	if _, ok := p.byDomain[kept]; ok {
		t.Error("a name nobody asked for in two hours still has its address")
	}
}

func BenchmarkNewNames(b *testing.B) {
	for _, full := range []bool{false, true} {
		b.Run(fmt.Sprintf("full=%v", full), func(b *testing.B) {
			now, path := time.Unix(100, 0), filepath.Join(b.TempDir(), "fakeip.wal")
			if full {
				var journal []byte
				for i := range uint32(poolSize * 3 / 4) {
					journal = append(journal, record(i, slot{fqdn: fmt.Sprintf("n%d.old.test", i), expiresAt: now})...)
				}
				if err := os.WriteFile(path, journal, 0600); err != nil {
					b.Fatal(err)
				}
			}
			p, err := OpenPool(path, PoolOptions{Now: func() time.Time { return now }})
			if err != nil {
				b.Fatal(err)
			}
			defer p.Close()
			now = now.Add(time.Hour)
			i := 0
			for b.Loop() {
				now = now.Add(time.Second)
				if _, err := p.Allocate(fmt.Sprintf("n%d.new.test", i), alone("new.test")); err != nil {
					b.Fatal(err)
				}
				i++
			}
		})
	}
}
