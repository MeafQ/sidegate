package daemon

import (
	"maps"
	"time"

	"sidegate/internal/domain"
)

// recordFlushEvery bounds what a crash loses of samples and seen-working time.
const recordFlushEvery = time.Hour

// book is every lineage's record and what feeding them needs. Records outlive the core, unlike the rest
// of evidence. passed and failing are this process's own, so time the daemon was down earns no credit.
type book struct {
	records    map[domain.LineageID]record
	passed     map[domain.LineageID]time.Time
	failing    map[domain.LineageID]time.Time // When each failing server's failures in a row began.
	spentSince map[domain.SourceID]time.Time  // First sighting of each source's spent-bytes quota, so later refreshes don't move the anchor.
	sites      map[domain.TargetID]site
	unsaved    map[domain.LineageID]bool // Not yet written, true where the change is one a crash mustn't lose.
	fates      fateIndex                 // Who shares each fate, which decides whose an outage is.
}

func newBook(sites map[domain.TargetID]site) *book {
	return &book{records: map[domain.LineageID]record{}, passed: map[domain.LineageID]time.Time{}, failing: map[domain.LineageID]time.Time{},
		spentSince: map[domain.SourceID]time.Time{}, sites: sites, unsaved: map[domain.LineageID]bool{}}
}

// passedAt is id's newest pass the book knows of: this process's, or the record's last result when it
// was one.
func (b *book) passedAt(id domain.LineageID, r record) time.Time {
	at := b.passed[id]
	if s := r.standing(); s == passing || s == recovering {
		at = latest(at, r.Last)
	}
	return at
}

// failingFrom is when a failing server's failures in a row began: as this process heard it or seeded
// it from the record it loaded, or else as failingStart reads the record.
func (b *book) failingFrom(id domain.LineageID, r record) time.Time {
	if at, ok := b.failing[id]; ok {
		return at
	}
	return failingStart(r)
}

// failingStart is the earliest moment a failing record says it was failing: the failure that put it on
// its ladder while it is still there, the first failure blamed on it, or the start of its open outage.
// Each is a failure of this run of failures, so the earliest is the nearest the record holds to its
// start. A record further along its ladder with none of them began earlier than anything it says, and
// is zero.
func failingStart(r record) time.Time {
	if r.standing() != failing {
		return time.Time{}
	}
	var at time.Time
	earliest := func(t time.Time) {
		if !t.IsZero() && (at.IsZero() || t.Before(at)) {
			at = t
		}
	}
	if r.Retries == 0 {
		earliest(r.SteppedAt)
	}
	if r.Blamed > 0 {
		earliest(r.BlamedSince)
	}
	if r.outage() {
		earliest(r.Outages[len(r.Outages)-1].Start)
	}
	return at
}

// load takes the records state.db held, and when each failing one began failing, so a failed check
// after a restart, which moves the record along its ladder, still counts it against its fates.
func (b *book) load(records map[domain.LineageID]record) {
	b.records = records
	for id, r := range records {
		if at := failingStart(r); !at.IsZero() {
			b.failing[id] = at
		}
	}
}

func sitesOf(targets []probeTarget) map[domain.TargetID]site {
	out := map[domain.TargetID]site{}
	for _, t := range targets {
		out[t.ID] = siteOf(t)
	}
	return out
}

func (b *book) put(id domain.LineageID, r record, urgent bool) {
	b.records[id] = r
	b.unsaved[id] = b.unsaved[id] || urgent
}

// hear folds one frame's measurements in, each once. A verdict counts only if newer than the server's
// last result, so a probe that completes late can't stand for a newer one, but what it measured counts
// whenever it lands: its day, its sample, the ladder step a failed check spent, and the time it saw the
// server working. A failure is the server's when another server passed: in a round, another
// participant of it; otherwise any server, recently. So a round in which everything failed charges
// nobody. Nor does a failure while one of the server's fates is suspect or down: that outage is the
// fate's, so the server's standing moves and its reliability doesn't. The whole frame is heard before
// anyone is charged, so whose an outage is doesn't depend on the order a round listed its servers.
func (b *book) hear(signals []domain.Signal, wanDownAt time.Time) {
	passers := map[domain.LineageID]bool{}
	for _, s := range signals {
		if s.Verdict == domain.Succeeded {
			passers[s.Server.Lineage] = true
		}
	}
	type blame struct {
		id        domain.LineageID
		at, since time.Time
	}
	var blamed []blame
	for _, s := range signals {
		id, at := s.Server.Lineage, s.Stamp.At
		r := b.records[id]
		if s.Verdict == domain.Unknown {
			continue
		}
		if r.FirstSeen.IsZero() {
			r.FirstSeen = at
		}
		if r.WorkedFrom.IsZero() {
			r.WorkedFrom = at
		}
		var measured *sample
		if s.Verdict == domain.Succeeded && s.Ping != nil && s.NewConn != nil {
			measured = &sample{At: at, Site: b.sites[s.Target], Ping: *s.Ping, NewConn: *s.NewConn}
		}
		next := r.measured(at, measured, asksPing(s.Purpose))
		// A check's result is where its schedule stands, so a restart owes none of it again.
		urgent := s.Purpose == domain.Check
		passed := s.Verdict == domain.Succeeded
		if revised := r.Revision != (domain.Digest{}) && r.Revision != s.Server.Digest; s.Purpose == domain.Check && !revised && !passed {
			next = next.stepped(at)
		}
		if passed {
			next = next.credited(at, b.credit(id, at, wanDownAt))
		}
		if at.After(r.Last) {
			x := result{At: at, Passed: passed}
			if !passed {
				x.Blamed = b.attributed(s, passers)
			}
			var changed bool
			next, changed = next.heard(x)
			next.Revision = s.Server.Digest
			urgent = urgent || changed
			switch {
			case next.standing() != failing:
				delete(b.failing, id)
			case r.standing() != failing:
				b.failing[id] = at
			}
			if x.Blamed && next.Blamed >= 2 {
				blamed = append(blamed, blame{id, at, next.BlamedSince})
			}
		}
		b.put(id, next, urgent)
	}
	for _, x := range blamed {
		if b.fates.shared(x.id, b, x.at) {
			continue
		}
		if r, opened := b.records[x.id].charged(x.since); opened {
			b.put(x.id, r, true)
		}
	}
}

// credit is how long id was seen working up to a pass at at: since its previous pass, unless the WAN
// was seen down after it, in which case the next interval starts from this one. A pass older than the
// previous one adds nothing that one didn't.
func (b *book) credit(id domain.LineageID, at, wanDownAt time.Time) time.Duration {
	previous, ok := b.passed[id]
	if ok && !at.After(previous) {
		return 0
	}
	b.passed[id] = at
	if ok && previous.After(wanDownAt) {
		return at.Sub(previous)
	}
	return 0
}

func (b *book) attributed(s domain.Signal, passers map[domain.LineageID]bool) bool {
	for id := range passers {
		if id != s.Server.Lineage {
			return true
		}
	}
	if s.Campaign != "" {
		return false
	}
	for id, at := range b.passed {
		if id != s.Server.Lineage && s.Stamp.At.Sub(at) <= attributeWithin {
			return true
		}
	}
	return false
}

// keep returns what puts id's record back as it stands now, and whether it waits to be written.
func (b *book) keep(id domain.LineageID) (restore func()) {
	r, held := b.records[id]
	urgent, unsaved := b.unsaved[id]
	return func() {
		delete(b.records, id)
		delete(b.unsaved, id)
		if held {
			b.records[id] = r
		}
		if unsaved {
			b.unsaved[id] = urgent
		}
	}
}

// charge opens an outage of id from start, unless one of its fates holds the outage now.
func (b *book) charge(id domain.LineageID, start, now time.Time) {
	if b.fates.shared(id, b, now) {
		return
	}
	if r, opened := b.records[id].charged(start); opened {
		b.put(id, r, true)
	}
}

func (b *book) slow(id domain.LineageID, at time.Time) {
	if r, opened := b.records[id].slowed(at); opened {
		b.put(id, r, true)
	}
}

// due is what to write now: what a crash mustn't lose, and once an hour everything that changed.
func (b *book) due(flush bool) map[domain.LineageID]record {
	var out map[domain.LineageID]record
	for id, urgent := range b.unsaved {
		if urgent || flush {
			if out == nil {
				out = map[domain.LineageID]record{}
			}
			out[id] = b.records[id]
		}
	}
	return out
}

func (b *book) written(records map[domain.LineageID]record) {
	for id := range records {
		delete(b.unsaved, id)
	}
}

// snapshot is the records as they stand. A record is never changed in place, so this shares them.
func (b *book) snapshot() map[domain.LineageID]record { return maps.Clone(b.records) }

func (b *book) forget(ids []domain.LineageID) {
	for _, id := range ids {
		delete(b.records, id)
		delete(b.passed, id)
		delete(b.failing, id)
		delete(b.unsaved, id)
	}
}
