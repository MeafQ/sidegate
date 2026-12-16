package smartdns

import (
	"encoding/binary"
	"errors"
	"hash/fnv"
	"net/netip"
	"os"
	"strings"
	"sync"
	"time"

	"sidegate/internal/domain"
)

var (
	ReservedPrefix   = netip.MustParsePrefix(domain.SmartDNSRange)
	ServicePrefix    = netip.MustParsePrefix("198.18.0.0/24")
	ErrPoolExhausted = errors.New("smartdns: fake IP pool exhausted")
)

const (
	DefaultTTL        = time.Minute
	DefaultGrace      = 10 * time.Minute
	DefaultQuarantine = 2 * time.Minute

	poolSize = 1<<17 - 256 - 1 // Exclude the service /24 and the final broadcast address.
)

var firstIP = binary.BigEndian.Uint32(ReservedPrefix.Addr().AsSlice()) + 256

func poolAddr(offset uint32) netip.Addr {
	var b [4]byte
	binary.BigEndian.PutUint32(b[:], firstIP+offset)
	return netip.AddrFrom4(b)
}

func InPool(addr netip.Addr) bool {
	return addr.Is4() && binary.BigEndian.Uint32(addr.AsSlice())-firstIP < poolSize
}

// PoolOptions uses the defaults above for zero durations. TTL is also the
// lifetime advertised in DNS replies and must be in whole seconds.
type PoolOptions struct {
	TTL, Grace, Quarantine time.Duration
	Now                    func() time.Time
}

type slot struct {
	fqdn            string
	activeFlows     int
	expiresAt       time.Time // Lease deadline recorded in the WAL.
	graceFrom       time.Time // Latest advertised lease deadline or end of a flow.
	quarantineUntil time.Time
}

// Pool owns one tmpfs journal. All bridges and relays in the process share it.
type Pool struct {
	mu                     sync.Mutex
	byDomain               map[string]uint32
	slots                  []slot
	ttl, grace, quarantine time.Duration
	now                    func() time.Time
	wal                    *os.File
	path                   string
	records, snapshot      int
	repair                 bool
}

// OpenPool recovers mappings before the first listener opens. A missing journal
// means a cold boot, so Pin rejects all addresses until they are allocated.
// With RAM-only storage, a client caching an address across a cold boot can
// encounter a different assignment after a hash collision.
func OpenPool(walPath string, opts PoolOptions) (*Pool, error) {
	return openPool(walPath, opts, poolSize)
}

func openPool(path string, opts PoolOptions, size int) (*Pool, error) {
	if opts.TTL == 0 {
		opts.TTL = DefaultTTL
	}
	if opts.Grace == 0 {
		opts.Grace = DefaultGrace
	}
	if opts.Quarantine == 0 {
		opts.Quarantine = DefaultQuarantine
	}
	if opts.Now == nil {
		opts.Now = time.Now
	}
	if opts.TTL < 0 || opts.TTL%time.Second != 0 || opts.TTL/time.Second > 1<<32-1 || opts.Grace < 0 || opts.Quarantine < 0 {
		return nil, errors.New("smartdns: invalid pool durations")
	}
	p := &Pool{
		byDomain: make(map[string]uint32), slots: make([]slot, size),
		ttl: opts.TTL, grace: opts.Grace, quarantine: opts.Quarantine, now: opts.Now,
		path: path,
	}
	file, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE|os.O_APPEND, 0600)
	if err != nil {
		return nil, err
	}
	p.wal = file
	if err = file.Chmod(0600); err == nil {
		err = p.replay()
	}
	if err != nil {
		p.wal.Close()
		return nil, err
	}
	return p, nil
}

func preferred(name string, size int) uint32 {
	h := fnv.New64a()
	h.Write([]byte(name))
	return uint32(h.Sum64() % uint64(size))
}

// Only store names that the relay can pass as a hostname. In particular,
// arbitrary bytes from wire labels must never become journal delimiters.
func validName(name string) bool {
	if len(name) == 0 || len(name) > 253 {
		return false
	}
	for label := range strings.SplitSeq(name, ".") {
		if len(label) == 0 || len(label) > 63 {
			return false
		}
		for _, c := range []byte(label) {
			if !(c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '-' || c == '_') {
				return false
			}
		}
	}
	return true
}

// Allocate publishes a new mapping only after its journal write succeeds. On a
// collision we can retire idle entries as we walk, but they cannot be reused
// until a subsequent allocation after quarantine.
func (p *Pool) Allocate(fqdn string) (netip.Addr, error) {
	name := canonical(fqdn)
	if !validName(name) {
		return netip.Addr{}, errors.New("smartdns: invalid hostname")
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.wal == nil {
		return netip.Addr{}, os.ErrClosed
	}
	now := p.now()
	deadline := now.Add(p.ttl)
	next := slot{fqdn: name, expiresAt: deadline, graceFrom: deadline}
	if i, ok := p.byDomain[name]; ok {
		s := &p.slots[i]
		// Replay restarts idle grace, covering a full TTL unless grace is
		// shorter. A failed renewal leaves the original mapping durable.
		if deadline.After(s.expiresAt) && (p.grace < p.ttl || s.expiresAt.Sub(now) < p.ttl/2) {
			if err := p.appendRecord(i, next); err == nil {
				s.expiresAt = deadline
			} else if p.grace < p.ttl {
				return netip.Addr{}, err
			}
		}
		s.startGrace(deadline)
		return poolAddr(i), nil
	}
	size := uint32(len(p.slots))
	i := preferred(name, len(p.slots))
	for range size {
		s := &p.slots[i]
		switch {
		case s.fqdn == "" && !now.Before(s.quarantineUntil):
			if err := p.appendRecord(i, next); err != nil {
				return netip.Addr{}, err
			}
			*s = next
			p.byDomain[name] = i
			return poolAddr(i), nil
		case s.canRetire(now, p.grace):
			retired := slot{quarantineUntil: now.Add(p.quarantine)}
			if err := p.appendRecord(i, retired); err != nil {
				return netip.Addr{}, err
			}
			delete(p.byDomain, s.fqdn)
			*s = retired
		}
		i = (i + 1) % size
	}
	return netip.Addr{}, ErrPoolExhausted
}

func (s *slot) startGrace(at time.Time) {
	if at.After(s.graceFrom) {
		s.graceFrom = at
	}
}

func (s *slot) canRetire(now time.Time, grace time.Duration) bool {
	return s.fqdn != "" && s.activeFlows == 0 && !now.Before(s.graceFrom.Add(grace))
}

// Pin holds an assignment across both dial and relay. A release is idempotent.
func (p *Pool) Pin(addr netip.Addr) (fqdn string, release func(), ok bool) {
	if !InPool(addr) {
		return "", nil, false
	}
	i := binary.BigEndian.Uint32(addr.AsSlice()) - firstIP
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.wal == nil || i >= uint32(len(p.slots)) || p.slots[i].fqdn == "" {
		return "", nil, false
	}
	s := &p.slots[i]
	s.activeFlows++
	return s.fqdn, sync.OnceFunc(func() {
		p.mu.Lock()
		defer p.mu.Unlock()
		s.activeFlows--
		s.startGrace(p.now())
	}), true
}
