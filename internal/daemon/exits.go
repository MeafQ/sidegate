package daemon

import (
	"cmp"
	"encoding/hex"
	"encoding/json"
	"log"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"sync/atomic"
	"time"

	"sidegate/internal/domain"
	"sidegate/internal/fetch"
	gateway "sidegate/internal/runtime"
)

// maxFetchExits is how many servers a gateway fetch may fall back through.
const maxFetchExits = 2

// fetchExits is the servers a gateway fetch falls back through when the direct WAN gets no answer: a
// subscription's refresh, a list's read, a release check or download. The controller chooses them at
// each settle; a fetcher reads the newest choice at the moment it falls back, from any goroutine, and
// holds no route past that fetch. The choice goes to exits.json in the run dir too, for the update job,
// which is a process of its own.
type fetchExits struct {
	runDir  string // Empty writes no exits.json.
	routes  atomic.Pointer[[]gateway.ProbeRoute]
	refs    []domain.ServerRef // What routes holds. The controller's alone.
	written bool               // exits.json holds refs.
}

// newFetchExits is a run's exits, none until the first settle: it removes the exits.json a run before
// left, whose servers this run's core may not hold.
func newFetchExits(runDir string) *fetchExits {
	if runDir != "" {
		if err := os.Remove(filepath.Join(runDir, exitsFile)); err != nil && !os.IsNotExist(err) {
			log.Printf("%s of the run before isn't removed: %v", exitsFile, err)
		}
	}
	return &fetchExits{runDir: runDir}
}

// dials is each exit's dial, best first.
func (e *fetchExits) dials() []fetch.Dial {
	if e == nil {
		return nil
	}
	routes := e.routes.Load()
	if routes == nil {
		return nil
	}
	out := make([]fetch.Dial, 0, len(*routes))
	for _, r := range *routes {
		out = append(out, r.Dial)
	}
	return out
}

// publish makes routes the exits, and writes exits.json when the servers they reach changed or its last
// write failed.
func (e *fetchExits) publish(routes []gateway.ProbeRoute) {
	refs := make([]domain.ServerRef, 0, len(routes))
	for _, r := range routes {
		refs = append(refs, r.Server)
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

// pickExits chooses the fetch exits of the probe routes the core holds now: those already chosen while
// they still qualify, then those a slot's route is on, then the newest to pass. The WAN's state doesn't
// gate them, since the direct WAN may answer probes and still not reach a subscription's host.
func (c *controller) pickExits() {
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
		route   gateway.ProbeRoute
		held    int
		applied bool
		last    time.Time
	}
	var rows []candidate
	for _, r := range c.last.Topology.Probes {
		if !c.exitEligible(r.Server) {
			continue
		}
		held := slices.Index(c.exits.refs, r.Server)
		if held < 0 {
			held = maxFetchExits
		}
		rows = append(rows, candidate{route: r, held: held, applied: applied[r.Server], last: c.evidence.book.records[r.Server.Lineage].Last})
	}
	slices.SortFunc(rows, func(a, b candidate) int {
		return cmp.Or(cmp.Compare(a.held, b.held), compareBool(b.applied, a.applied), b.last.Compare(a.last), compareRefs(a.route.Server, b.route.Server))
	})
	routes := make([]gateway.ProbeRoute, 0, maxFetchExits)
	for _, row := range rows[:min(len(rows), maxFetchExits)] {
		routes = append(routes, row.route)
	}
	c.exits.publish(routes)
}

// exitEligible says a fetch may go through ref: it is the catalogue's present revision, the core runs
// it, its record stands passing, and it stands off the LAN. A feed's server does, since the core dials
// it under the guard that keeps a feed's sockets off private addresses. A pasted one does only when
// every hop is a public IP literal: one named by a hostname, or by a LAN address, may be a box on the
// LAN that would fetch whatever a hostile redirect names.
func (c *controller) exitEligible(ref domain.ServerRef) bool {
	l, ok := c.world.catalogue.Lookup(ref.Lineage)
	if !ok || l.Ref != ref || l.Presence != domain.Present || c.world.refused[ref] ||
		c.evidence.book.records[ref.Lineage].standing() != passing {
		return false
	}
	origin := c.state.sources[l.Source].Origin
	if _, remote := origin.Remote(); remote {
		return true
	}
	if _, manual := origin.Manual(); !manual {
		return false
	}
	_, hops := l.Server.Closure()
	for _, h := range hops {
		if a, err := netip.ParseAddr(h.Endpoint.Host); err != nil || !fetch.PublicAddr(a) {
			return false
		}
	}
	return len(hops) > 0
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
	if json.Unmarshal(data, &wire) != nil || len(wire) > maxFetchExits {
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
	return func() []fetch.Dial {
		var out []fetch.Dial
		for _, ref := range readExits(runDir) {
			out = append(out, gateway.RouteAt(runDir, ref).Dial)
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
