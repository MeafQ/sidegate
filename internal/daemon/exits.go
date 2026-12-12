package daemon

import (
	"cmp"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	"sidegate/internal/domain"
	"sidegate/internal/fetch"
	"sidegate/internal/remote"
	gateway "sidegate/internal/runtime"
)

// exitDrainGrace is how long an exit replaced stays mounted, so a download that began through it
// finishes there.
const exitDrainGrace = 2 * time.Minute

// fetchExits is the servers a gateway fetch falls back through when the direct WAN gets no answer: a
// subscription's refresh, a list's read, a release check or download. The controller chooses them at
// each settle; a fetcher reads the newest choice at the moment it falls back, from any goroutine, and
// holds no route past that fetch. The choice goes to exits.json in the run dir too, for the update job,
// which is a process of its own.
type fetchExits struct {
	runDir  string // Empty writes no exits.json.
	routes  atomic.Pointer[[]gateway.ProbeRoute]
	mu      sync.Mutex
	unheard map[domain.ServerRef]bool // Exits a fetch got no answer through since the controller last asked. Under mu.
	// The rest is the controller's alone.
	refs    []domain.ServerRef             // What routes holds.
	retired map[domain.ServerRef]time.Time // Exits replaced within exitDrainGrace, and when.
	doubted map[domain.ServerRef]time.Time // Exits a fetch got no answer through, from when the controller heard it until a result after that.
	written bool                           // exits.json holds refs.
}

// newFetchExits is a run's exits, none until the first settle: it removes the exits.json a run before
// left, whose servers this run's core may not hold.
func newFetchExits(runDir string) *fetchExits {
	if runDir != "" {
		if err := os.Remove(filepath.Join(runDir, exitsFile)); err != nil && !os.IsNotExist(err) {
			log.Printf("%s of the run before isn't removed: %v", exitsFile, err)
		}
	}
	return &fetchExits{runDir: runDir, unheard: map[domain.ServerRef]bool{}, retired: map[domain.ServerRef]time.Time{}, doubted: map[domain.ServerRef]time.Time{}}
}

// exits is each exit, best first, each telling the controller when a fetch got no answer through it.
func (e *fetchExits) exits() []fetch.Exit {
	if e == nil {
		return nil
	}
	routes := e.routes.Load()
	if routes == nil {
		return nil
	}
	out := make([]fetch.Exit, 0, len(*routes))
	for _, r := range *routes {
		ref := r.Server
		out = append(out, fetch.Exit{Dial: r.Dial, Unanswered: func() { e.noAnswer(ref) }})
	}
	return out
}

// remoteExits is each exit as the remote engine dials the relay through it, named by its server. The
// engine never says a relay it couldn't reach was the exit's fault.
func (e *fetchExits) remoteExits() []remote.Exit {
	if e == nil {
		return nil
	}
	routes := e.routes.Load()
	if routes == nil {
		return nil
	}
	out := make([]remote.Exit, 0, len(*routes))
	for _, r := range *routes {
		out = append(out, remote.Exit{ID: fmt.Sprintf("%s.%x", r.Server.Lineage, r.Server.Digest), Dial: r.Dial})
	}
	return out
}

// noAnswer hears, from any goroutine, that a fetch got no answer through ref.
func (e *fetchExits) noAnswer(ref domain.ServerRef) {
	e.mu.Lock()
	e.unheard[ref] = true
	e.mu.Unlock()
}

// heard takes what noAnswer heard since the last call.
func (e *fetchExits) heard() []domain.ServerRef {
	e.mu.Lock()
	defer e.mu.Unlock()
	out := slices.SortedFunc(mapKeys(e.unheard), compareRefs)
	clear(e.unheard)
	return out
}

// draining is every exit replaced within exitDrainGrace, which stays mounted.
func (e *fetchExits) draining() []domain.ServerRef {
	return slices.SortedFunc(mapKeys(e.retired), compareRefs)
}

// publish makes routes the exits at now, and writes exits.json when the servers they reach changed or
// its last write failed. An exit replaced drains for exitDrainGrace.
func (e *fetchExits) publish(routes []gateway.ProbeRoute, now time.Time) {
	refs := make([]domain.ServerRef, 0, len(routes))
	for _, r := range routes {
		refs = append(refs, r.Server)
		delete(e.retired, r.Server)
	}
	for _, ref := range e.refs {
		if !slices.Contains(refs, ref) {
			e.retired[ref] = now
		}
	}
	for ref, at := range e.retired {
		if now.Sub(at) >= exitDrainGrace {
			delete(e.retired, ref)
		}
	}
	e.routes.Store(&routes)
	if e.written && slices.Equal(refs, e.refs) {
		return
	}
	e.refs = refs
	if e.runDir == "" {
		e.written = true
		return
	}
	err := writeExits(e.runDir, refs)
	e.written = err == nil
	if err != nil {
		log.Printf("%s isn't written, so the update job falls back through none: %v", exitsFile, err)
	}
}

// pickExits chooses the fetch exits of the probe routes the core holds now, by the same spread as a
// failure's rivals: the best, then the best of another source, or of another wire when there is one
// source. The best is a server a slot's route is on, then one clear rather than in doubt, then one whose
// pass is fresh rather than stale, then an exit already chosen, then the cheapest, or the newest to pass
// when unpriced. One whose fate is in doubt, or that a fetch got no answer through and hasn't answered
// since, is taken only when nothing clear is left. A chosen exit keeps its place only against peers of
// its own tier, so servers taking turns at their probes never move it, and one that dies, falls into
// doubt, goes stale or stops serving while another serves loses it at the next settle. The WAN's state
// doesn't gate them, since the direct WAN may answer probes and still not reach a subscription's host.
func (c *controller) pickExits(now time.Time) {
	doubted := c.exits.doubted
	for _, ref := range c.exits.heard() {
		doubted[ref] = now
	}
	for ref, at := range doubted {
		routed := slices.ContainsFunc(c.last.Topology.Probes, func(r gateway.ProbeRoute) bool { return r.Server == ref })
		if !routed || c.evidence.book.records[ref.Lineage].Last.After(at) {
			delete(doubted, ref)
		}
	}
	applied := map[domain.ServerRef]bool{}
	mark := func(s domain.Selection) {
		if ref, ok := s.Server(); ok {
			applied[ref] = true
		}
	}
	for _, s := range c.last.Slots {
		mark(s.Applied)
		for _, rule := range s.Rules {
			mark(rule)
		}
	}
	type candidate struct {
		route    gateway.ProbeRoute
		l        domain.Lineage
		applied  bool
		doubted  bool
		fresh    bool
		held     bool
		unpriced bool
		price    float64
		last     time.Time
	}
	site := c.evidence.book.sites[c.evidence.ranking]
	var rows []candidate
	for _, r := range c.last.Topology.Probes {
		l, ok := c.exitEligible(r.Server)
		if !ok {
			continue
		}
		_, unanswered := doubted[r.Server]
		record := c.evidence.book.records[r.Server.Lineage]
		p, priced := price(record, site, now)
		rows = append(rows, candidate{route: r, l: l, applied: applied[r.Server], doubted: unanswered || c.evidence.doubted(l),
			fresh: now.Sub(record.Last) <= freshWindow, held: slices.Contains(c.exits.refs, r.Server), unpriced: !priced, price: p, last: record.Last})
	}
	if slices.ContainsFunc(rows, func(x candidate) bool { return !x.doubted }) {
		rows = slices.DeleteFunc(rows, func(x candidate) bool { return x.doubted })
	}
	slices.SortFunc(rows, func(a, b candidate) int {
		return cmp.Or(compareBool(b.applied, a.applied), compareBool(a.doubted, b.doubted), compareBool(b.fresh, a.fresh), compareBool(b.held, a.held),
			compareBool(a.unpriced, b.unpriced), cmp.Compare(a.price, b.price), b.last.Compare(a.last), compareRefs(a.route.Server, b.route.Server))
	})
	ranked := make([]domain.Lineage, 0, len(rows))
	for _, row := range rows {
		ranked = append(ranked, row.l)
	}
	picked := spread(ranked, fetch.MaxExits, failureSpread, nil, func(domain.Lineage) bool { return true })
	routes := make([]gateway.ProbeRoute, 0, len(picked))
	for _, row := range rows {
		if slices.ContainsFunc(picked, func(l domain.Lineage) bool { return l.Ref == row.route.Server }) {
			routes = append(routes, row.route)
		}
	}
	c.exits.publish(routes, now)
}

// exitEligible says a fetch may go through ref: it is the catalogue's present revision, the core runs
// it, its record stands passing, and it stands off the LAN. A feed's server does, since the core dials
// it under the guard that keeps a feed's sockets off private addresses. A pasted one does only when
// every hop is a public IP literal: one named by a hostname, or by a LAN address, may be a box on the
// LAN that would fetch whatever a hostile redirect names.
func (c *controller) exitEligible(ref domain.ServerRef) (domain.Lineage, bool) {
	l, ok := c.world.catalogue.Lookup(ref.Lineage)
	if !ok || l.Ref != ref || l.Presence != domain.Present || c.world.refused[ref] ||
		c.evidence.book.records[ref.Lineage].standing() != passing {
		return l, false
	}
	origin := c.state.sources[l.Source].Origin
	if _, remote := origin.Remote(); remote {
		return l, true
	}
	if _, manual := origin.Manual(); !manual {
		return l, false
	}
	_, hops := l.Server.Closure()
	for _, h := range hops {
		if a, err := netip.ParseAddr(h.Endpoint.Host); err != nil || !fetch.PublicAddr(a) {
			return l, false
		}
	}
	return l, len(hops) > 0
}

// exitsFile is the fetch exits the daemon chose last, in its run dir.
const exitsFile = "exits.json"

type fetchExitWire struct {
	Lineage domain.LineageID `json:"lineage"`
	Digest  string           `json:"digest"`
}

func writeExits(runDir string, refs []domain.ServerRef) error {
	wire := make([]fetchExitWire, 0, len(refs))
	for _, ref := range refs {
		wire = append(wire, fetchExitWire{Lineage: ref.Lineage, Digest: hex.EncodeToString(ref.Digest[:])})
	}
	data, err := json.Marshal(wire)
	if err != nil {
		return err
	}
	return WriteFileAtomic(filepath.Join(runDir, exitsFile), append(data, '\n'), 0o600)
}

// readExits is the exits exits.json under runDir names, and none when it is missing or anything in it
// isn't an exit's.
func readExits(runDir string) []domain.ServerRef {
	data, err := os.ReadFile(filepath.Join(runDir, exitsFile))
	if err != nil {
		return nil
	}
	var wire []fetchExitWire
	if json.Unmarshal(data, &wire) != nil || len(wire) > fetch.MaxExits {
		return nil
	}
	refs := make([]domain.ServerRef, 0, len(wire))
	for _, w := range wire {
		digest, err := hex.DecodeString(w.Digest)
		if err != nil || len(digest) != len(domain.Digest{}) || w.Lineage == "" {
			return nil
		}
		refs = append(refs, domain.ServerRef{Lineage: w.Lineage, Digest: domain.Digest(digest)})
	}
	return refs
}

// diskExits is the exits the daemon under runDir chose last, read again at each fallback, through the
// core's probe socket there. A core that no longer holds one fails its dial, and the fetch keeps the
// direct WAN's failure.
func diskExits(runDir string) fetch.Exits {
	return func() []fetch.Exit {
		var out []fetch.Exit
		for _, ref := range readExits(runDir) {
			out = append(out, fetch.Exit{Dial: gateway.RouteAt(runDir, ref).Dial})
		}
		return out
	}
}

// jobExits is diskExits for a process of its own, such as the update job: none when bootstrap.json
// can't be read, since the fallback never fails an update.
func jobExits(dataDir string) fetch.Exits {
	b, err := LoadBootstrap(dataDir)
	if err != nil {
		return nil
	}
	return diskExits(b.RunDir)
}
