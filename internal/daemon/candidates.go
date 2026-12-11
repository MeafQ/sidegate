package daemon

import (
	"slices"
	"time"

	"sidegate/internal/domain"
)

const (
	freshWindow = 2 * time.Minute  // How recent a pass a move may take a server on without asking it again first.
	electExpiry = 15 * time.Second // An election decides on what has answered by then.
)

// proof is how much a server's record says for it now.
type proof uint8

const (
	proofFresh    proof = iota // Passing, passed within freshWindow, and every fate of it clear.
	proofStale                 // Passing, its fates clear, its last pass older than that.
	proofUnprobed              // Never heard from, its fates clear.
	proofDoubtful              // Passing or never heard from, in a fate suspect or down.
	proofFailing               // Failing, or recovering from it.
)

func proofOf(r record, doubted bool, now time.Time) proof {
	switch s := r.standing(); {
	case s == failing || s == recovering:
		return proofFailing
	case doubted:
		return proofDoubtful
	case s == unprobed:
		return proofUnprobed
	case now.Sub(r.Last) <= freshWindow:
		return proofFresh
	}
	return proofStale
}

func (e *evaluation) proof(l domain.Lineage) proof {
	return proofOf(e.ev.book.records[l.ID], e.ev.doubted(l), e.now)
}

// need is what a pick of candidates asks of them.
type need struct {
	live    bool    // Not failing.
	contend bool    // A contender: a round can measure it.
	ready   bool    // Ready: a move may take it.
	udp     bool    // Its UDP passed a check.
	spread  bool    // Spread the picks across sources and wires.
	facets  []facet // What a spread spreads across, in turn. Nil is failureSpread.
	avoid   []fate  // What spread seats no one for, such as the fates of the server being left.
	limit   int     // How many at most. Zero is every one.
}

// candidates is the one pick of servers from pool: those that meet n, in the owner's order, and spread
// when n asks. Every rival, every server a looking slot watches and every server a move may take is
// picked here.
func (e *evaluation) candidates(pool []domain.Lineage, n need) []domain.Lineage {
	var ranked []domain.Lineage
	for _, l := range e.ranked(pool) {
		r := e.ev.book.records[l.ID]
		if n.live && r.standing() == failing || n.contend && !contender(r) || n.ready && !e.ready(l) || n.udp && !e.udpRival(l.Ref) {
			continue
		}
		ranked = append(ranked, l)
	}
	k := n.limit
	if k <= 0 {
		k = len(ranked)
	}
	if !n.spread {
		return ranked[:min(k, len(ranked))]
	}
	facets := n.facets
	if facets == nil {
		facets = failureSpread
	}
	return spread(ranked, k, facets, n.avoid, func(l domain.Lineage) bool {
		return e.ev.book.records[l.ID].standing() != failing && !e.now.Before(e.memory.KeepOut[l.ID])
	})
}

var (
	// failureSpread is what a failure's rivals spread across: an outage is likeliest a provider's or a
	// look on the wire's.
	failureSpread = []facet{bySource, byPath}
	// udpSpread is what UDP rivals spread across: broken UDP is likeliest the host's, then the provider's.
	udpSpread = []facet{byHost, bySource, byPath}
)

// spread picks k of ranked, best first: the best of all, so a lone server's blip still fails over to the
// fastest, then for each of facets in turn the best of a fate of it neither picked nor avoided, then the
// rest in order. Only a server seat allows takes a place for its fate, so a failing or kept-out server
// never pushes out one that may work. The picks come back in ranked's order.
func spread(ranked []domain.Lineage, k int, facets []facet, avoid []fate, seat func(domain.Lineage) bool) []domain.Lineage {
	if len(ranked) <= k {
		return ranked
	}
	picked := make([]bool, len(ranked))
	n := 0
	take := func(i int) {
		picked[i] = true
		n++
	}
	if k > 0 {
		take(0)
	}
	seen := func(f fate) bool {
		if slices.Contains(avoid, f) {
			return true
		}
		for i, l := range ranked {
			if picked[i] && slices.Contains(fates(l), f) {
				return true
			}
		}
		return false
	}
	for _, x := range facets {
		for i, l := range ranked {
			if n >= k {
				break
			}
			if f, ok := facetOf(l, x); ok && !picked[i] && seat(l) && !seen(f) {
				take(i)
				break
			}
		}
	}
	for i := range ranked {
		if n >= k {
			break
		}
		if !picked[i] {
			take(i)
		}
	}
	out := make([]domain.Lineage, 0, k)
	for i, l := range ranked {
		if picked[i] {
			out = append(out, l)
		}
	}
	return out
}

// facetOf is l's fate of one facet, if it has one.
func facetOf(l domain.Lineage, x facet) (fate, bool) {
	for _, f := range fates(l) {
		if f.facet == x {
			return f, true
		}
	}
	return fate{}, false
}

// lineageOf is the lineage of ref, from the pool or else the catalogue it was read from.
func (e *evaluation) lineageOf(ref domain.ServerRef) domain.Lineage {
	if l, ok := e.pool.member(ref.Lineage); ok {
		return l
	}
	if l, ok := e.pool.catalogue.Lookup(ref.Lineage); ok {
		return l
	}
	return domain.Lineage{ID: ref.Lineage, Ref: ref}
}

// fatesOf is what a spread avoids when it seeks to replace ref.
func (e *evaluation) fatesOf(ref domain.ServerRef) []fate { return fates(e.lineageOf(ref)) }
