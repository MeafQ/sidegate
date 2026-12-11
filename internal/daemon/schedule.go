package daemon

import (
	"cmp"
	"fmt"
	"hash/fnv"
	"slices"
	"time"

	"sidegate/internal/domain"
)

// Probe and comparison cadence constants (see docs/architecture.md).
const (
	heartbeatServing  = 60 * time.Second // The serving server, flowing or idle: bytes moving don't prove a new connection would succeed.
	heartbeatSuspect  = 10 * time.Second // The serving server while a suspicion is raised on it.
	heartbeatClosed   = 5 * time.Second  // Often enough that a flicker can't hide between samples.
	heartbeatSweep    = 20 * time.Second // What else a closed slot could use, as often as the workers allow.
	checkAgain        = time.Minute      // A check whose answer moved nothing, such as one the WAN left unknown, asks again after this.
	compareEvery      = 30 * time.Minute // A serving group of two members or more compares its server this often.
	compareRivals     = 2                // A comparison measures the current server and the next this many by score.
	compareWins       = 3                // Wins in a row that move a group. A move starts every streak over, and no rival wins against a pin while its hold lasts.
	climbEvery        = time.Minute      // And this often while a ready server outpaces the current one.
	climbWins         = 2                // Wins in a row that move a group to a server that outpaces its own.
	exploreFrom       = 8                // A pool this large measures one more in each comparison, the longest unmeasured.
	compareExpiry     = 30 * time.Second // A comparison round with no answer by then is void.
	lineGuard         = 20_000_000       // Bits a second through our outbounds, up or down, past which the line itself inflates RTT.
	lineBusyLatch     = 15 * time.Second // A full line stays full this long after its last sample past lineGuard, so one quiet sample can't clear it mid-round.
	udpRivalChecks    = 2                // The next servers whose UDP is checked once when the current server's fails, so the failure can be blamed.
	unverifiedAfter   = 6                // Failed steps of the retry ladder, through its 32 min, that make a server unverified.
	staleAfter        = 6 * time.Hour    // A passing member nothing has asked for this long gets a calm check, so no record speaks from further back.
	freshenStep       = 15 * time.Minute // What freshen's due times are rounded down to, and how far ahead of one it names it.
	heartbeatExit     = 90 * time.Second // A fetch exit no slot serves, under freshWindow so it stays fresh and can't die unseen.
	sweepBackoffAfter = 3 * time.Minute  // Full-speed sweeps cover a brief outage before backing off.
	sweepBackoffMax   = 10 * time.Minute // The longest a looking owner's heartbeats back off to while none of its servers passes.
	sweepDoublings    = 7                // heartbeatClosed doubled this often passes sweepBackoffMax.
	canaryCount       = 2                // Failing members of a down fate one owner checks on each step of the fate's ladder.
)

// introduction is when a server the catalogue calls new is probed, after first sight. Its first three
// are the quick probes a change of ranking site gives the members it leaves short of samples.
var (
	introduction = []time.Duration{0, 2 * time.Minute, 10 * time.Minute, 6 * time.Hour, 12 * time.Hour, 18 * time.Hour,
		24 * time.Hour, 30 * time.Hour, 36 * time.Hour, 42 * time.Hour, 48 * time.Hour}
	quickProbes = introduction[:3]
	// retryLadder is when a failed server is probed again, after its last step. It never ends: past 32 min
	// it keeps doubling and levels off at the introduction's 6 h, its last step, which repeats.
	retryLadder = []time.Duration{time.Minute, 2 * time.Minute, 4 * time.Minute, 8 * time.Minute, 16 * time.Minute, 32 * time.Minute,
		64 * time.Minute, 128 * time.Minute, 256 * time.Minute, 6 * time.Hour}
	// canaryLadder is when a down fate's canaries are checked, after its newest result. Past 15 min its
	// last step repeats.
	canaryLadder = []time.Duration{time.Minute, 2 * time.Minute, 4 * time.Minute, 8 * time.Minute, 15 * time.Minute}
)

// schedule is every probe the plan wants now. A heartbeat is a period, so the signal loop keeps its
// clock. Everything else is derived again from durable state on each plan, so a restart asks for the
// same probes and a probe that has answered stops being asked for.
type schedule struct {
	Beats  map[domain.ServerRef]time.Duration // Heartbeat period of each server that gets one.
	Checks map[domain.ServerRef]time.Time     // When each server's next check is due. A zero time is due at once.
	Rounds []roundRequest                     // One per running campaign.
	// The candidates whose UDP a serving server's failed check asks about, each server's next by score.
	// Empty for a server Exit and a one-member group, whose failure stands alone.
	UDPRivals map[domain.ServerRef][]domain.ServerRef
}

func (s *schedule) check(ref domain.ServerRef, due time.Time) {
	if have, ok := s.Checks[ref]; !ok || due.Before(have) {
		s.Checks[ref] = due
	}
}

func (s *schedule) beat(ref domain.ServerRef, every time.Duration) {
	if have, ok := s.Beats[ref]; !ok || every < have {
		s.Beats[ref] = every
	}
}

// probeRow is one event of the plan's table and what it asks of one owner. An owner exists only while a
// slot follows it, so a group nobody uses asks for nothing.
type probeRow struct {
	event string
	ask   func(e *evaluation, s *schedule)
}

var probeRows = []probeRow{
	{"a server the catalogue calls new", introduce},
	{"a credential or port change on a matched lineage", revise},
	{"the ranking site changes", refill},
	{"a member failed a round or a heartbeat", retry},
	{"current server, serving, and while a suspicion is raised", serveBeat},
	{"group has no working server", search},
	{"a failure or comparison round", campaignRound},
	{"UDP on the current server, and on the next two once it fails", udp},
	{"a passing member unheard for 6 h", freshen},
}

// planProbes is the one scheduler: what every used owner's rows ask for, now. It reads and changes
// nothing else, so planning twice plans the same.
func planProbes(owners []evaluation) schedule {
	s := schedule{Beats: map[domain.ServerRef]time.Duration{}, Checks: map[domain.ServerRef]time.Time{}, UDPRivals: map[domain.ServerRef][]domain.ServerRef{}}
	for i := range owners {
		for _, row := range probeRows {
			row.ask(&owners[i], &s)
		}
	}
	return s
}

func serveBeat(e *evaluation, s *schedule) {
	current, serving := e.memory.Selection.Server()
	if !serving {
		return
	}
	every := heartbeatServing
	switch {
	case e.looking():
		every = heartbeatClosed
	case e.suspicious():
		every = heartbeatSuspect
	}
	s.beat(current, every)
}

// suspicious says a failure is likelier than usual: a failure campaign runs or ended moments ago, the
// current server's newest result is a failure another owner's probe heard, one of its fates is suspect
// or down, or, with the WAN up, its newest heartbeat read slow where slowness could start a campaign, so a
// slow beat just before an outage doesn't hurry heartbeats through it. Campaigns stay each
// owner's own: this only brings the owner's heartbeat forward.
func (e *evaluation) suspicious() bool {
	if e.memory.Campaign.on(failurePath) || e.now.Before(e.memory.QuietUntil) {
		return true
	}
	current, serving := e.memory.Selection.Server()
	if !serving {
		return false
	}
	if e.ev.book.records[current.Lineage].standing() == failing || e.ev.doubted(e.lineageOf(current)) {
		return true
	}
	return e.ev.wan.up() && e.slowness() && !e.now.Before(e.memory.SlowQuietUntil) && e.slowOnce(current)
}

func search(e *evaluation, s *schedule) {
	if !e.looking() {
		return
	}
	for _, ref := range e.near() {
		s.beat(ref, e.closedEvery())
	}
	for _, ref := range e.swept() {
		s.beat(ref, e.sweepEvery())
	}
}

// closedEvery and sweepEvery are a looking owner's heartbeat periods, near and swept: heartbeatClosed
// and heartbeatSweep, each doubled once for every sweep period in a row that passed with none of its
// servers passing, up to sweepBackoffMax. A pass, the WAN coming back or a change of pool starts them
// over (sweepClock).
func (e *evaluation) closedEvery() time.Duration { return backedOff(heartbeatClosed, e.fruitless()) }
func (e *evaluation) sweepEvery() time.Duration  { return backedOff(heartbeatSweep, e.fruitless()) }

func backedOff(base time.Duration, doublings int) time.Duration {
	for range doublings {
		base *= 2
	}
	return min(base, sweepBackoffMax)
}

// fruitless is how many backoff tiers have elapsed since the owner's sweep last started over: the first
// lasts sweepBackoffAfter at full speed, and each tier after doubles both the tier length and the sweep
// periods, up to sweepBackoffMax.
func (e *evaluation) fruitless() int {
	if e.memory.SweepFrom.IsZero() {
		return 0
	}
	left, k := e.now.Sub(e.memory.SweepFrom), 0
	for step := sweepBackoffAfter; k < sweepDoublings && left >= step; step *= 2 {
		left -= step
		k++
	}
	return k
}

// sweepClock starts a looking owner's sweep over: when it begins looking, when its pool changes, and from
// any member's pass or the WAN coming back up since. It forgets it once the owner is no longer looking.
func (e *evaluation) sweepClock() {
	if !e.looking() {
		e.memory.SweepFrom, e.memory.SweepPool = time.Time{}, 0
		return
	}
	h := fnv.New64a()
	for _, l := range e.pool.members {
		fmt.Fprintf(h, "%s.%x\n", l.Ref.Lineage, l.Ref.Digest)
	}
	pool := h.Sum64()
	if e.memory.SweepFrom.IsZero() || pool != e.memory.SweepPool {
		e.memory.SweepFrom, e.memory.SweepPool = e.now, pool
		return
	}
	from := e.memory.SweepFrom
	for _, l := range e.pool.members {
		from = latest(from, e.ev.book.passedAt(l.ID, e.ev.book.records[l.ID]))
	}
	if e.ev.wan.up() {
		from = latest(from, e.ev.wan.UpSince)
	}
	if from.After(e.now) {
		from = e.now
	}
	e.memory.SweepFrom = from
}

func campaignRound(e *evaluation, s *schedule) {
	r := e.memory.Campaign
	if r == nil {
		return
	}
	s.Rounds = append(s.Rounds, roundRequest{Campaign: r.ID, Round: r.Round, Path: r.Path, Due: r.Due, Incumbent: r.Incumbent, Rivals: r.Rivals, Passive: r.unproven(), Target: r.Target})
}

// udp names who a serving server's failed UDP check is weighed against: contenders that aren't
// failing, spread as a move for broken UDP's rivals are. The current server's own check runs every UDPEvery in the
// signal loop.
func udp(e *evaluation, s *schedule) {
	current, serving := e.memory.Selection.Server()
	if !serving {
		return
	}
	rivals := s.UDPRivals[current]
	if e.compares() {
		for _, l := range e.candidates(e.others([]domain.ServerRef{current}), need{live: true, contend: true, spread: true, facets: udpSpread, avoid: e.fatesOf(current), limit: udpRivalChecks}) {
			if len(rivals) < udpRivalChecks && !slices.Contains(rivals, l.Ref) {
				rivals = append(rivals, l.Ref)
			}
		}
	}
	s.UDPRivals[current] = rivals
}

// freshen checks a passing member staleAfter after its last result, on the calm budget, so a server
// nothing else asks about can't stand passing on a pass from days ago. One introducing, failing or
// recovering has a schedule of its own, and the one the owner serves its heartbeats. The check is named
// only once it is due within freshenStep, at a time rounded down to freshenStep, so a member other
// probes keep hearing never changes the plan.
func freshen(e *evaluation, s *schedule) {
	for l, r := range e.members {
		if o, _ := e.owes(r); o != owesNothing || r.standing() != passing || e.memory.Selection == domain.Serving(l.Ref) {
			continue
		}
		if due := r.Last.Add(staleAfter).Truncate(freshenStep); due.Sub(e.now) <= freshenStep {
			s.check(l.Ref, due)
		}
	}
}

// exitBeats heartbeats each fetch exit no slot serves, every heartbeatExit, and an exit a fetch got no
// answer through every heartbeatSuspect until it answers again, so a fetch never hands its next request
// to an exit that died unseen.
func exitBeats(s *schedule, exits, doubted []domain.ServerRef, serving map[domain.ServerRef]bool) {
	for _, ref := range exits {
		if !serving[ref] {
			s.beat(ref, heartbeatExit)
		}
	}
	for _, ref := range doubted {
		s.beat(ref, heartbeatSuspect)
	}
}

// retry is the ladder of a member that failed: a retry at each step after the one before, for as long
// as it fails, and once one passes, the spaced passes of its recovery. Each step counts from the record,
// so a restart owes only the next one. A member of a fate that is down has no ladder of its own: the
// fate's canaries speak for it. A group searching for a server already probes every member more often
// than this.
func retry(e *evaluation, s *schedule) {
	if e.looking() {
		return
	}
	canaried := map[fate]bool{}
	for _, l := range e.pool.members {
		r := e.ev.book.records[l.ID]
		switch r.standing() {
		case failing:
			if f, down := e.downFate(l); down {
				if !canaried[f] {
					canaried[f] = true
					e.canaries(f, s)
				}
				continue
			}
			if due, ok := retryDue(r); ok {
				s.check(l.Ref, due)
			}
		case recovering:
			s.check(l.Ref, r.StreakAt.Add(recoverSpacing))
		}
	}
}

// downFate is the first of l's fates that is down.
func (e *evaluation) downFate(l domain.Lineage) (fate, bool) {
	for _, f := range fates(l) {
		if e.ev.fateOf(f).state == fateDown {
			return f, true
		}
	}
	return fate{}, false
}

// canaries checks up to canaryCount of the owner's members of a down fate in its stead, on the fate's
// ladder from its newest result, turning to the next ones at each step, so one broken backend can't keep
// a shared relay host down. Members that aren't failing come first, newest pass first: the fate may be
// down for a few of many, and one pass of any member clears it. Then the failing ones: those that began
// failing only once the fate was down, since the fate may be all that is wrong with them, then the newest
// pass. Any of them passing clears the fate, and every member's own ladder takes over. A refresh of a
// down source that brought a new account or new servers asks at once.
func (e *evaluation) canaries(f fate, s *schedule) {
	b, book := e.ev.fateOf(f), e.ev.book
	var members []domain.Lineage
	for _, l := range e.pool.members {
		if slices.Contains(fates(l), f) {
			members = append(members, l)
		}
	}
	if len(members) == 0 {
		return
	}
	fails := func(l domain.Lineage) bool { return book.records[l.ID].standing() == failing }
	late := func(l domain.Lineage) bool {
		return fails(l) && book.failingFrom(l.ID, book.records[l.ID]).After(b.since)
	}
	slices.SortStableFunc(members, func(x, y domain.Lineage) int {
		return cmp.Or(compareBool(fails(x), fails(y)), compareBool(!late(x), !late(y)),
			book.passedAt(y.ID, book.records[y.ID]).Compare(book.passedAt(x.ID, book.records[x.ID])))
	})
	step, due := canaryDue(b)
	if at, ok := e.ev.refreshed[domain.SourceID(f.id)]; f.facet == bySource && ok && at.After(b.asked) {
		due = time.Time{}
	}
	for i := range min(canaryCount, len(members)) {
		s.check(members[(step*canaryCount+i)%len(members)].Ref, due)
	}
}

// canaryDue is which step of its ladder a down fate is on, counted from when it went down to its newest
// result, and when that step's canaries are due.
func canaryDue(b belief) (int, time.Time) {
	elapsed, step := b.asked.Sub(b.since), 0
	for elapsed >= canaryLadder[min(step, len(canaryLadder)-1)] {
		elapsed -= canaryLadder[min(step, len(canaryLadder)-1)]
		step++
	}
	return step, b.asked.Add(canaryLadder[min(step, len(canaryLadder)-1)])
}

// members is what a used owner checks: its members, each with its record, but a failing one,
// which the retry ladder owns.
func (e *evaluation) members(yield func(domain.Lineage, record) bool) {
	for _, l := range e.pool.members {
		if r := e.ev.book.records[l.ID]; r.standing() != failing && !yield(l, r) {
			return
		}
	}
}

func introduce(e *evaluation, s *schedule) {
	for l, r := range e.members {
		if o, due := e.owes(r); o == owesIntroduction {
			s.check(l.Ref, due)
		}
	}
}

// revise checks a lineage once its ref changes, which a new credential or port does, failing or not.
// The record stays.
func revise(e *evaluation, s *schedule) {
	for _, l := range e.pool.members {
		if r := e.ev.book.records[l.ID]; r.Revision != (domain.Digest{}) && r.Revision != l.Ref.Digest {
			s.check(l.Ref, time.Time{})
		}
	}
}

func refill(e *evaluation, s *schedule) {
	for l, r := range e.members {
		if o, due := e.owes(r); o == owesRefill {
			s.check(l.Ref, due)
		}
	}
}

// owed is what a member's record still owes the ranking site.
type owed uint8

const (
	owesNothing      owed = iota
	owesIntroduction      // The checks a server the catalogue calls new gets, from first sight.
	owesRefill            // The quick probes a member seen before the ranking site ranked gets, short of samples there.
)

// owes is what r owes now and when its next probe is due. A refill comes first: it is the one that
// holds the pool on the site before.
func (e *evaluation) owes(r record) (owed, time.Time) {
	if due, ok := refillDue(r, e.ev.book.sites[e.ev.ranking], e.ev.rankedSince, e.ev.previous != ""); ok {
		return owesRefill, due
	}
	if due, ok := introductionDue(r); ok {
		return owesIntroduction, due
	}
	return owesNothing, time.Time{}
}

// introductionDue is the next introduction probe, from first sight: a step is taken once a full probe's
// result is at or after it, so a restart resumes where the record says and owes no step it slept
// through. A server never heard from is due at once. False once every step is taken.
func introductionDue(r record) (time.Time, bool) {
	for _, offset := range introduction {
		if at := r.FirstSeen.Add(offset); r.Checked.IsZero() || r.Checked.Before(at) {
			return at, true
		}
	}
	return time.Time{}, false
}

// refillDue is the next quick probe of a member with fewer than three samples to the ranking site,
// counted from when this process first heard that site, and taken as an introduction's are. A member
// still in its introduction gets them only for a change of site this process saw, so a restart leaves
// the introduction where it was. A server first seen once the site ranked, or never, owes none: it
// had nothing on the site before, and its introduction measures the site there is.
func refillDue(r record, at site, since time.Time, changed bool) (time.Time, bool) {
	if pings, _, _ := samplesTo(r, at); since.IsZero() || len(pings) >= len(quickProbes) || r.FirstSeen.IsZero() || !r.FirstSeen.Before(since) {
		return time.Time{}, false
	}
	if _, introducing := introductionDue(r); introducing && !changed {
		return time.Time{}, false
	}
	for _, offset := range quickProbes {
		if due := since.Add(offset); r.Checked.Before(due) {
			return due, true
		}
	}
	return time.Time{}, false
}

// asksPing says a probe of this purpose makes the reused requests a Ping needs, which a liveness probe
// and a UDP check don't.
func asksPing(p domain.ProbePurpose) bool {
	return p != domain.Heartbeat && p != domain.Search && p != domain.UDPCheck
}

// orderSite is the site whose samples order the pool: the ranking site, but the one before it while
// the pool refills.
func (e *evaluation) orderSite() site {
	if e.refilling() {
		return e.ev.previous
	}
	return e.ev.book.sites[e.ev.ranking]
}

// refillOpen says the ranking site changed since the pool last finished a refill.
func (e *evaluation) refillOpen() bool {
	return e.ev.previous != "" && !e.ev.rankedSince.IsZero() && e.memory.RefilledAt.Before(e.ev.rankedSince)
}

// refilling says the pool's refill is open and a member still owes its quick probes, so it could
// otherwise rank on samples it hasn't got.
func (e *evaluation) refilling() bool {
	if !e.refillOpen() {
		return false
	}
	for _, r := range e.members {
		if o, _ := e.owes(r); o == owesRefill {
			return true
		}
	}
	return false
}

// finishRefill closes an open refill no member owes anything to, so a member the pool admits later,
// however old, can't take the pool back to the site before.
func (e *evaluation) finishRefill() {
	if e.refillOpen() && !e.refilling() {
		e.memory.RefilledAt = e.now
	}
}

// retryDue is when a failed server's next retry is, from its last step and the steps it has failed.
// False when it isn't failing.
func retryDue(r record) (time.Time, bool) {
	if r.standing() != failing {
		return time.Time{}, false
	}
	return r.SteppedAt.Add(retryLadder[min(r.Retries, len(retryLadder)-1)]), true
}

// unverified says the first six steps of its ladder failed. It ranks last until its recovery ends.
func unverified(r record) bool { return r.Retries >= unverifiedAfter }

// contender says a member may be a round's rival. An unverified or recovering one can't win a round,
// so no round measures it: its ladder and its recovery's spaced passes do.
func contender(r record) bool { return r.standing() != recovering && !unverified(r) }
