package smartdns

import (
	"encoding/binary"
	"errors"
	"hash/fnv"
	"net/netip"
	"os"
	"slices"
	"strings"
	"sync"
	"time"
	"unique"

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
	holder          unique.Handle[Holder] // Whom it counts against, or nobody.
	activeFlows     int32
	prev, next      int32 // Within the slot's list.
	list            listID
	expiresAt       time.Time // Lease deadline recorded in the WAL.
	graceFrom       time.Time // Latest advertised lease deadline or end of a flow.
	quarantineUntil time.Time
}

// Every slot is in one list, linked through the slots themselves, so an allocation takes the same few
// steps in a full pool as in an empty one.
type listID uint8

const (
	free        listID = iota // Without a mapping, for anyone to take.
	idle                      // Mapped and used by no flow. The one used longest ago is first.
	spent                     // Idle past its grace, so it counts against nobody.
	busy                      // Mapped and used by a flow.
	quarantined               // Its mapping retired, and not free yet. The one retired longest ago is first.
)

type list struct {
	first, last int32
	len         int
}

const none = -1

// Pool owns one tmpfs journal. All bridges and relays in the process share it.
type Pool struct {
	mu                     sync.Mutex
	byDomain               map[string]uint32
	slots                  []slot
	lists                  [quarantined + 1]list
	held                   shares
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
		byDomain: make(map[string]uint32), slots: make([]slot, size), held: shares{},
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
	p.arrange()
	return p, nil
}

// arrange puts every slot in its list, as the journal left it: first the one whose grace or quarantine
// ends first, since the first that hasn't ended stops a search of the list.
func (p *Pool) arrange() {
	now := p.now()
	for i := range p.lists {
		p.lists[i] = list{first: none, last: none}
	}
	var mapped, retired []int32
	for i := range p.slots {
		switch s := &p.slots[i]; {
		case s.fqdn != "":
			mapped = append(mapped, int32(i))
		case now.Before(s.quarantineUntil):
			retired = append(retired, int32(i))
		default:
			p.push(int32(i), free)
		}
	}
	slices.SortStableFunc(mapped, func(a, b int32) int { return p.slots[a].graceFrom.Compare(p.slots[b].graceFrom) })
	slices.SortStableFunc(retired, func(a, b int32) int { return p.slots[a].quarantineUntil.Compare(p.slots[b].quarantineUntil) })
	for _, i := range mapped {
		p.push(i, idle)
	}
	for _, i := range retired {
		p.push(i, quarantined)
	}
}

func (p *Pool) push(i int32, to listID) {
	s, l := &p.slots[i], &p.lists[to]
	s.list, s.prev, s.next = to, l.last, none
	if l.last == none {
		l.first = i
	} else {
		p.slots[l.last].next = i
	}
	l.last = i
	l.len++
}

// move takes slot i out of its list and puts it last in to.
func (p *Pool) move(i int32, to listID) {
	s := &p.slots[i]
	l := &p.lists[s.list]
	if s.prev == none {
		l.first = s.next
	} else {
		p.slots[s.prev].next = s.next
	}
	if s.next == none {
		l.last = s.prev
	} else {
		p.slots[s.next].prev = s.prev
	}
	l.len--
	p.push(i, to)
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

// Allocate publishes a new mapping only after its journal write succeeds, and only within its asker's
// share. A name gets the address it hashes to, or if that one is taken the address free the longest.
//
// A mapping idle past its grace no longer counts against who asked for it, and the journal doesn't say who
// did: either counts against the next to ask. It keeps its address until a new name hashes to it, or until
// a quarter of the pool is in use, when each new name retires the one idle longest. Neither address is
// reused until its quarantine ends.
func (p *Pool) Allocate(fqdn string, from Holder) (netip.Addr, error) {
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
	next := slot{fqdn: name, expiresAt: deadline}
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
		if s.holder == nobody {
			s.holder = unique.Make(from)
			p.held.add(from, 1)
		}
		p.move(int32(i), s.resting())
		return poolAddr(i), nil
	}
	for i := p.lists[quarantined].first; i != none && !now.Before(p.slots[i].quarantineUntil); i = p.lists[quarantined].first {
		p.move(i, free)
	}
	for i := p.lists[idle].first; i != none && p.pastGrace(i, now); i = p.lists[idle].first {
		p.disown(i)
		p.move(i, spent)
	}
	i := int32(preferred(name, len(p.slots)))
	if err := p.retire(i, now); err != nil {
		return netip.Addr{}, err
	}
	if p.lists[free].len < len(p.slots)*3/4 {
		if err := p.retire(p.lists[spent].first, now); err != nil {
			return netip.Addr{}, err
		}
	}
	if !p.held.fits(p.lists[free].len, from) {
		return netip.Addr{}, ErrPoolExhausted
	}
	if p.slots[i].list != free {
		i = p.lists[free].first
	}
	if err := p.appendRecord(uint32(i), next); err != nil {
		return netip.Addr{}, err
	}
	s := &p.slots[i]
	s.fqdn, s.holder, s.expiresAt, s.graceFrom = name, unique.Make(from), deadline, deadline
	p.byDomain[name] = uint32(i)
	p.held.add(from, 1)
	p.move(i, idle)
	return poolAddr(uint32(i)), nil
}

var nobody unique.Handle[Holder]

func (p *Pool) disown(i int32) {
	if s := &p.slots[i]; s.holder != nobody {
		p.held.add(s.holder.Value(), -1)
		s.holder = nobody
	}
}

func (p *Pool) pastGrace(i int32, now time.Time) bool {
	s := &p.slots[i]
	return (s.list == idle || s.list == spent) && !now.Before(s.graceFrom.Add(p.grace))
}

// retire ends slot i's mapping if it is idle past its grace.
func (p *Pool) retire(i int32, now time.Time) error {
	if i == none || !p.pastGrace(i, now) {
		return nil
	}
	s, until := &p.slots[i], now.Add(p.quarantine)
	if err := p.appendRecord(uint32(i), slot{quarantineUntil: until}); err != nil {
		return err
	}
	delete(p.byDomain, s.fqdn)
	p.disown(i)
	s.fqdn, s.quarantineUntil = "", until
	p.move(i, quarantined)
	return nil
}

// resting is the list of a mapping that was just used.
func (s *slot) resting() listID {
	if s.activeFlows > 0 {
		return busy
	}
	return idle
}

func (s *slot) startGrace(at time.Time) {
	if at.After(s.graceFrom) {
		s.graceFrom = at
	}
}

// Pin holds an assignment across both dial and relay. A release is idempotent.
func (p *Pool) Pin(addr netip.Addr) (fqdn string, release func(), ok bool) {
	if !InPool(addr) {
		return "", nil, false
	}
	i := int32(binary.BigEndian.Uint32(addr.AsSlice()) - firstIP)
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.wal == nil || int(i) >= len(p.slots) || p.slots[i].fqdn == "" {
		return "", nil, false
	}
	s := &p.slots[i]
	s.activeFlows++
	p.move(i, busy)
	return s.fqdn, sync.OnceFunc(func() {
		p.mu.Lock()
		defer p.mu.Unlock()
		s.activeFlows--
		s.startGrace(p.now())
		p.move(i, s.resting())
	}), true
}
