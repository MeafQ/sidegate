package daemon

import (
	"cmp"
	"maps"
	"slices"
	"time"

	"sidegate/internal/domain"
	gateway "sidegate/internal/runtime"
)

const (
	maxProbeRoutes = 128              // Probe routes mounted at once, beside what can't be dropped. Each is an outbound, a user and a rule of the running core.
	seatRoutes     = 12               // An owner's next servers, mounted whatever else waits so a failover's rivals have routes. All owners' seats take half the window at most.
	rotateEvery    = 10 * time.Second // The window changes no sooner than this while a server nobody has probed, or one a closed slot could use, waits.
	recheckRotate  = time.Minute      // And no sooner than this for checks of servers already probed, which spend the calm budget.
	calmWait       = 10 * time.Minute // Calm checks turn the window once half its places are free, or once the oldest has waited this long.
	windowDwell    = time.Minute      // A mounted server that still hasn't answered by then gives its place to one that waits.
	windowLook     = time.Second      // How often what waits is worked out.
	lookingTurns   = 3                // Places a looking owner's servers take for each one a serving owner's take.
)

// probeWindow is which probe routes the core holds. Up to maxProbeRoutes of them is every one there is.
// Past that it is a working set: what the plan can't drop, each owner's next servers, and a batch of
// those with a probe due. A batch stays until most of it has answered and then the next takes its place,
// so the core's config changes a batch at a time and every server gets its turn. It decides nothing about
// what a slot may use: every member stays known and ranked, and one a move picks is mounted with the move.
type probeWindow struct {
	mounted map[domain.ServerRef]time.Time // Since when.
	left    map[domain.ServerRef]time.Time // When each server last gave up its place, so one that never answers doesn't take it back ahead of the others.
	udp     []domain.ServerRef             // Who a serving server's failed UDP check is weighed against, as of looked.
	turned  time.Time                      // The last time a batch took another's place.
	looked  time.Time                      // The last time what waits was worked out.
}

// windowView is what one turn of the window reads.
type windowView struct {
	now    time.Time
	world  world
	pinned map[domain.ServerRef]bool // What can't be dropped now.
	owners []evaluation
	ev     *evidence
}

func (v *windowView) routed(ref domain.ServerRef) bool {
	_, ok := v.world.probes[ref]
	return ok
}

func (v *windowView) record(ref domain.ServerRef) record { return v.ev.book.records[ref.Lineage] }

// turn is the window after now. Dropping what left the routes or the core refused and mounting what is
// pinned happen at once. Everything else waits for a batch's turn.
func (w probeWindow) turn(v windowView) probeWindow {
	next := probeWindow{mounted: map[domain.ServerRef]time.Time{}, left: w.left, udp: w.udp, turned: w.turned, looked: w.looked}
	mount := func(ref domain.ServerRef) {
		since, held := w.mounted[ref]
		if !held {
			since = v.now
		}
		next.mounted[ref] = since
	}
	if len(v.world.probes) <= maxProbeRoutes {
		next.left, next.udp = nil, nil
		for ref := range v.world.probes {
			mount(ref)
		}
		return next
	}
	for ref := range w.mounted {
		if v.routed(ref) && !v.world.refused[ref] {
			mount(ref)
		}
	}
	for _, ref := range w.udp {
		v.pinned[ref] = true
	}
	for ref := range v.pinned {
		if v.routed(ref) && !v.world.refused[ref] {
			mount(ref)
		}
	}
	urgent := slices.ContainsFunc(v.owners, func(e evaluation) bool { return next.holdsNone(&e) })
	if !urgent && v.now.Sub(w.looked) < windowLook {
		return next
	}
	probes := planProbes(v.owners)
	next.looked, next.udp = v.now, nil
	for _, ref := range slices.SortedFunc(maps.Keys(probes.UDPRivals), compareRefs) {
		next.udp = append(next.udp, probes.UDPRivals[ref]...)
	}
	for _, ref := range next.udp {
		v.pinned[ref] = true
		if v.routed(ref) && !v.world.refused[ref] {
			mount(ref)
		}
	}
	return next.rotated(v, probes, urgent)
}

// holdsNone says an owner looking for a server has none of them mounted, so it could wait for nothing.
func (w probeWindow) holdsNone(e *evaluation) bool {
	return e.looking() && len(e.pool.members) > 0 && !slices.ContainsFunc(e.pool.members, func(l domain.Lineage) bool {
		_, held := w.mounted[l.Ref]
		return held
	})
}

// calmRoom says the calm checks among waiting may turn the window, with free places of it free: once
// half are, or once the oldest has waited calmWait. A check due at once, with no since, has waited long
// enough already. A few at a time would turn the window, and change the core, every recheckRotate.
func calmRoom(waiting []waiter, free, half int, now time.Time) bool {
	var oldest time.Time
	hasCalm := false
	for _, x := range waiting {
		if x.calm && (!hasCalm || x.since.Before(oldest)) {
			hasCalm, oldest = true, x.since
		}
	}
	return hasCalm && free > 0 && (free >= half || oldest.IsZero() || now.Sub(oldest) >= calmWait)
}

// waiter is a server with no place and a probe due, whether it waits only for a check the calm budget
// pays, and since when such a check is due.
type waiter struct {
	ref   domain.ServerRef
	calm  bool
	since time.Time
}

// rotated gives the places of servers with nothing left to answer to those that wait, when enough of
// the batch is done or there are few enough to wait for. The seats come first, then what is still being
// probed, then what waits. Places over stay with the servers due again soonest.
func (w probeWindow) rotated(v windowView, probes schedule, urgent bool) probeWindow {
	var fill []domain.ServerRef
	placed := map[domain.ServerRef]bool{}
	place := func(ref domain.ServerRef) {
		if len(fill) < maxProbeRoutes && !placed[ref] && !v.pinned[ref] && v.routed(ref) && !v.world.refused[ref] {
			placed[ref], fill = true, append(fill, ref)
		}
	}
	missing := 0
	for _, ref := range seats(v.owners) {
		if _, held := w.mounted[ref]; !held && !v.pinned[ref] {
			missing++
		}
		place(ref)
	}
	half := (maxProbeRoutes - len(fill) + 1) / 2
	sweeping := sweeping(v.owners)
	var done []domain.ServerRef
	for _, ref := range slices.SortedFunc(maps.Keys(w.mounted), compareRefs) {
		if w.unfinished(&v, probes, ref, sweeping[ref]) {
			place(ref)
		} else {
			done = append(done, ref)
		}
	}
	over := -maxProbeRoutes
	for ref := range w.mounted {
		if !v.pinned[ref] {
			over++
		}
	}
	waiting := w.waiting(&v, probes)
	quick := 0
	for _, x := range waiting {
		if !x.calm {
			quick++
		}
	}
	free := maxProbeRoutes - len(fill)
	room := func(n int) bool { return n > 0 && free >= min(n, half) }
	since := v.now.Sub(w.turned)
	if !urgent && !(since >= rotateEvery && (over > 0 || missing > 0 || room(quick))) && !(since >= recheckRotate && calmRoom(waiting, free, half, v.now)) {
		return w
	}
	for _, x := range waiting {
		place(x.ref)
	}
	slices.SortStableFunc(done, func(a, b domain.ServerRef) int {
		dueA, checkedA := probes.Checks[a]
		dueB, checkedB := probes.Checks[b]
		return cmp.Or(compareBool(!checkedA, !checkedB), dueA.Compare(dueB), w.mounted[b].Compare(w.mounted[a]))
	})
	for _, ref := range done {
		place(ref)
	}
	next := probeWindow{mounted: map[domain.ServerRef]time.Time{}, left: map[domain.ServerRef]time.Time{}, udp: w.udp, turned: v.now, looked: w.looked}
	for ref, at := range w.left {
		if v.routed(ref) {
			next.left[ref] = at
		}
	}
	for ref, since := range w.mounted {
		if placed[ref] || v.pinned[ref] {
			next.mounted[ref] = since
		} else {
			next.left[ref] = v.now
		}
	}
	for _, ref := range fill {
		if _, held := next.mounted[ref]; !held {
			next.mounted[ref] = v.now
		}
	}
	return next
}

// seats is each owner's next servers: what a serving one's failure campaign would ask first, its first
// round's spread rivals, then the best of each source and wire together they leave, which a widened
// round asks next, then the rest by rank, and what a looking one watches closely. No owner's share
// starves another's.
func seats(owners []evaluation) []domain.ServerRef {
	using := 0
	for i := range owners {
		if len(owners[i].pool.members) > 0 {
			using++
		}
	}
	share := min(seatRoutes, maxProbeRoutes/2/max(using, 1))
	var out []domain.ServerRef
	for i := range owners {
		e := &owners[i]
		var mine []domain.ServerRef
		if e.looking() {
			mine = e.near()
		} else if current, serving := e.memory.Selection.Server(); serving && e.compares() {
			mine = e.rivals(current, failurePath)
			seated := map[cell]bool{}
			for _, ref := range mine {
				seated[cellOf(e.lineageOf(ref))] = true
			}
			live := e.candidates(e.others([]domain.ServerRef{current}), need{live: true, contend: true})
			for _, l := range live {
				if at := cellOf(l); !seated[at] && e.widens(l) && !slices.Contains(mine, l.Ref) {
					seated[at], mine = true, append(mine, l.Ref)
				}
			}
			for _, l := range live {
				if !slices.Contains(mine, l.Ref) {
					mine = append(mine, l.Ref)
				}
			}
		}
		out = append(out, mine[:min(share, len(mine))]...)
	}
	return out
}

// sweeping is every server an owner looking for one could use.
func sweeping(owners []evaluation) map[domain.ServerRef]bool {
	out := map[domain.ServerRef]bool{}
	for i := range owners {
		if owners[i].looking() {
			for _, l := range owners[i].pool.members {
				out[l.Ref] = true
			}
		}
	}
	return out
}

// unfinished says a mounted server still owes the answer it was mounted for, or is taking the passes of
// its recovery, which start over if they stop coming.
func (w probeWindow) unfinished(v *windowView, probes schedule, ref domain.ServerRef, swept bool) bool {
	r, since := v.record(ref), w.mounted[ref]
	if r.standing() == recovering && v.now.Sub(r.StreakAt) < recoverFresh {
		return true
	}
	if v.now.Sub(since) >= windowDwell {
		return false
	}
	due, checked := probes.Checks[ref]
	return swept && r.Last.Before(since) || checked && v.ev.wan.up() && !due.After(v.now)
}

// waiting is every server with no place and a probe to have now, in the order they take one. A looking
// owner's are what it watches closely and then the longest unheard. A serving owner's are those nobody
// has probed and then the longest overdue checks. The owners take turns. A check says nothing while the
// WAN isn't known to be up, so none waits then, and a looking owner's heartbeats do.
func (w probeWindow) waiting(v *windowView, probes schedule) []waiter {
	var lanes [][]waiter
	for i := range v.owners {
		lanes = append(lanes, w.waitingFor(v, probes, &v.owners[i]))
	}
	var out []waiter
	seen := map[domain.ServerRef]bool{}
	for left := true; left; {
		left = false
		for i := range lanes {
			turns := 1
			if v.owners[i].looking() {
				turns = lookingTurns
			}
			for ; turns > 0 && len(lanes[i]) > 0; turns-- {
				x := lanes[i][0]
				lanes[i] = lanes[i][1:]
				if !seen[x.ref] {
					seen[x.ref], out = true, append(out, x)
				}
			}
			left = left || len(lanes[i]) > 0
		}
	}
	return out
}

func (w probeWindow) waitingFor(v *windowView, probes schedule, e *evaluation) []waiter {
	type candidate struct {
		waiter
		rank  int
		since time.Time
	}
	looking := e.looking()
	var near []domain.ServerRef
	if looking {
		near = e.near()
	}
	var rows []candidate
	for _, l := range e.pool.members {
		if _, held := w.mounted[l.Ref]; held || !v.routed(l.Ref) {
			continue
		}
		r, c := v.record(l.Ref), candidate{waiter: waiter{ref: l.Ref}}
		due, checked := probes.Checks[l.Ref]
		due = latest(due, w.left[l.Ref])
		overdue := checked && v.ev.wan.up() && !due.After(v.now)
		unheard := latest(r.Last, w.left[l.Ref])
		switch {
		case looking && slices.Contains(near, l.Ref):
			c.since = unheard
		case overdue && r.Checked.IsZero():
			c.rank, c.since = 1, due
		case looking && v.now.Sub(unheard) >= e.sweepEvery():
			c.rank, c.since = 2, unheard
		case !looking && overdue:
			c.rank, c.since, c.calm = 2, due, true
		default:
			continue
		}
		rows = append(rows, c)
	}
	slices.SortStableFunc(rows, func(a, b candidate) int { return cmp.Or(cmp.Compare(a.rank, b.rank), a.since.Compare(b.since)) })
	out := make([]waiter, 0, len(rows))
	for _, row := range rows {
		row.waiter.since = row.since
		out = append(out, row.waiter)
	}
	return out
}

// turnWindow brings the window to now, before either plan is made from it.
func (c *controller) turnWindow() {
	now := c.now()
	c.window = c.window.turn(windowView{now: now, world: c.world, pinned: c.pinnedRoutes(), owners: c.evaluations(now), ev: c.evidence})
}

// evaluations is each owner a route follows, as its policy reads it at now.
func (c *controller) evaluations(now time.Time) []evaluation {
	var owners []evaluation
	for _, f := range followings(c.state.slots, c.world.routes, c.world.mixedGroup) {
		owners = append(owners, evaluation{now: now, who: f.owner, pool: c.world.Pool(f.exit), memory: c.state.owners[f.owner], ev: c.evidence, t: c.timings})
	}
	return owners
}

// pinnedRoutes is every server whose route the plan can't drop now: what a route is on, is moving to or
// from, or the core last showed, what a campaign measures, what an election asks, what a Test or a probe
// holds, and the fetch exits with those replaced within exitDrainGrace, so a long download keeps its
// route. One the core refused holds no route, so none is pinned. Those on no Exit in use join the plan
// apart, as desired says.
func (c *controller) pinnedRoutes() map[domain.ServerRef]bool {
	pinned := map[domain.ServerRef]bool{}
	serving := func(s domain.Selection) {
		if ref, ok := s.Server(); ok {
			pinned[ref] = true
		}
	}
	for _, row := range c.state.slots {
		for _, key := range row.keys(c.world.routes) {
			route := row.route(key.Rule)
			serving(route.Selection)
			pinned[route.LastServed] = true
		}
	}
	for _, p := range c.state.pending {
		serving(p.From)
		serving(p.To)
	}
	for _, s := range c.last.Slots {
		serving(s.Applied)
		for _, applied := range s.Rules {
			serving(applied)
		}
	}
	for _, m := range c.state.owners {
		serving(m.Selection)
		pinned[m.LastServed] = true
		if m.Campaign != nil {
			pinned[m.Campaign.Incumbent] = true
			for _, ref := range m.Campaign.Rivals {
				pinned[ref] = true
			}
		}
		if m.Election != nil {
			for _, ref := range m.Election.Ballot {
				pinned[ref] = true
			}
		}
	}
	for _, ref := range slices.Concat(c.tests, c.probing, c.exits.refs, c.exits.draining()) {
		pinned[ref] = true
	}
	maps.DeleteFunc(pinned, func(ref domain.ServerRef, _ bool) bool { return c.world.refused[ref] })
	return pinned
}

// probeRoutes is the routes the core is to hold: those of the window, or every one when there are few
// enough to need none.
func (c *controller) probeRoutes() map[domain.ServerRef]domain.Lineage {
	if len(c.world.probes) <= maxProbeRoutes {
		return c.world.probes
	}
	out := make(map[domain.ServerRef]domain.Lineage, len(c.window.mounted))
	for ref := range c.window.mounted {
		if l, ok := c.world.probes[ref]; ok {
			out[ref] = l
		}
	}
	return out
}

// sentPlan is which servers the last plan sent to the runtime holds.
type sentPlan struct {
	generation uint64
	servers    []domain.ServerRef
}

// refusedAsOf is what the core refuses once r is heard. Past maxProbeRoutes a plan leaves servers out,
// and a report says nothing of those, so what the same core said of one stands while an Exit in use
// still holds it.
func (c *controller) refusedAsOf(r gateway.Report) map[domain.ServerRef]bool {
	refused := map[domain.ServerRef]bool{}
	for _, x := range r.Refused {
		refused[x.Server] = true
	}
	if len(c.world.probes) <= maxProbeRoutes || anotherCore(c.last.Core, r.Core) {
		return refused
	}
	for ref := range c.world.refused {
		_, used := c.world.probes[ref]
		if asked := r.Generation == c.planned.generation && slices.Contains(c.planned.servers, ref); used && !asked {
			refused[ref] = true
		}
	}
	return refused
}

// anotherCore says two reports read different cores, one of which may run what the other refused. A
// version that wasn't read says nothing.
func anotherCore(a, b gateway.CoreVersions) bool {
	differ := func(a, b string) bool { return a != "" && b != "" && a != b }
	return differ(a.Release, b.Release) || differ(a.Running, b.Running)
}
