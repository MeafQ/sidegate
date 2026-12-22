package smartdns

import (
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"hash/crc32"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

func (p *Pool) tempPrefix() string { return "." + filepath.Base(p.path) + "." }

// Only the journal is authoritative. A leftover temp must not prevent replay.
func (p *Pool) removeCompactionTemps() {
	dir := filepath.Dir(p.path)
	entries, _ := os.ReadDir(dir)
	prefix := p.tempPrefix()
	for _, entry := range entries {
		if entry.Type().IsRegular() && strings.HasPrefix(entry.Name(), prefix) {
			_ = os.Remove(filepath.Join(dir, entry.Name()))
		}
	}
}

// Each line is offset, deadline in Unix nanoseconds, name, and CRC32. An empty
// name retires the previous assignment until the quarantine deadline. Framing
// each record separately lets replay skip damaged lines and keep later writes.
func record(i uint32, s slot) []byte {
	deadline := s.expiresAt
	if s.fqdn == "" {
		deadline = s.quarantineUntil
	}
	b := fmt.Appendf(nil, "%d\t%d\t%s\t", i, deadline.UnixNano(), s.fqdn)
	return fmt.Appendf(b, "%08x\n", crc32.ChecksumIEEE(b))
}

func (p *Pool) restore(line []byte, now time.Time) bool {
	fields := bytes.Split(line, []byte{'\t'})
	if len(fields) != 4 || len(fields[3]) != 8 {
		return false
	}
	sum, err := strconv.ParseUint(string(fields[3]), 16, 32)
	if err != nil || uint32(sum) != crc32.ChecksumIEEE(line[:len(line)-8]) {
		return false
	}
	offset, err := strconv.ParseUint(string(fields[0]), 10, 32)
	if err != nil || offset >= uint64(len(p.slots)) {
		return false
	}
	ns, err := strconv.ParseInt(string(fields[1]), 10, 64)
	if err != nil {
		return false
	}
	i, name := uint32(offset), string(fields[2])
	// The wall clock may have stepped back since, and nothing ends later than this.
	deadline, latest := time.Unix(0, ns), now.Add(max(p.ttl, p.quarantine))
	if deadline.After(latest) {
		deadline = latest
	}
	s := slot{quarantineUntil: deadline}
	if name != "" {
		if !validName(name) {
			return false
		}
		if old, found := p.byDomain[name]; found && old != i {
			p.slots[old] = slot{quarantineUntil: now.Add(p.quarantine)}
		}
		// A flow could have ended just before SIGKILL. Start its idle grace
		// again without ever journaling a flow count or a release.
		s = slot{fqdn: name, expiresAt: deadline, graceFrom: deadline}
		s.startGrace(now)
	}
	delete(p.byDomain, p.slots[i].fqdn)
	p.slots[i] = s
	if name != "" {
		p.byDomain[name] = i
	}
	return true
}

func (p *Pool) replay() error {
	p.removeCompactionTemps()
	r := bufio.NewReader(p.wal)
	now := p.now()
	dirty, oversized := false, false
	for {
		line, err := r.ReadSlice('\n')
		if err == io.EOF {
			// Remove an incomplete tail before appending any new record.
			if dirty || len(line) > 0 || p.needsCompact() {
				return p.compact()
			}
			return nil
		}
		if err == bufio.ErrBufferFull {
			dirty, oversized = true, true
			continue
		}
		if err != nil {
			return err
		}
		if oversized || !p.restore(line[:len(line)-1], now) {
			dirty, oversized = true, false
			continue
		}
		p.records++
	}
}

func (p *Pool) needsCompact() bool {
	// Quarantines can outnumber live domains during a long collision walk.
	// Count the last snapshot too, so that one such walk compacts at most
	// logarithmically often, even when most entries have just retired.
	return p.repair || p.records >= max(4096, 2*len(p.byDomain), 2*p.snapshot)
}

func (p *Pool) appendRecord(i uint32, s slot) error {
	if p.needsCompact() {
		if err := p.compact(); err != nil {
			return err
		}
	}
	_, err := p.wal.Write(record(i, s))
	if err == nil {
		err = p.wal.Sync()
	}
	if err != nil {
		// A short write must never swallow the next complete line.
		p.repair = true
		return err
	}
	p.records++
	return nil
}

// Compact atomically replaces the journal with current assignments and
// outstanding quarantines. The new descriptor is already at the append point.
func (p *Pool) Compact() error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.wal == nil {
		return os.ErrClosed
	}
	return p.compact()
}

func (p *Pool) compact() error {
	f, err := os.CreateTemp(filepath.Dir(p.path), p.tempPrefix()+"*")
	if err != nil {
		return err
	}
	defer func() {
		if p.wal != f {
			f.Close()
			os.Remove(f.Name())
		}
	}()
	now := p.now()
	w := bufio.NewWriter(f)
	n := 0
	for i, s := range p.slots {
		if s.fqdn == "" && !now.Before(s.quarantineUntil) {
			continue
		}
		if _, err := w.Write(record(uint32(i), s)); err != nil {
			return err
		}
		n++
	}
	if err := w.Flush(); err != nil {
		return err
	}
	if err := f.Sync(); err != nil {
		return err
	}
	if err := os.Rename(f.Name(), p.path); err != nil {
		return err
	}
	old := p.wal
	p.wal, p.records, p.snapshot, p.repair = f, n, n, false
	return old.Close()
}

// Close compacts the journal on orderly shutdown. Stop listeners first.
func (p *Pool) Close() error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.wal == nil {
		return nil
	}
	err := p.compact()
	err = errors.Join(err, p.wal.Close())
	p.wal = nil
	return err
}
