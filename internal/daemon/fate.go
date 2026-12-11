package daemon

import (
	"slices"
	"time"

	"sidegate/internal/domain"
)

// facet is one way servers share a fate: one provider's account, one look on the wire a censor can
// block, one box.
type facet uint8

const (
	bySource facet = iota // The source: an account that ran out, a provider that went down.
	byPath                // How the hop that dials the WAN looks on the wire, such as vless/tcp/reality.
	byHost                // The host that hop dials.
)

// fate is one thing a server's outage may belong to rather than to the server itself.
type fate struct {
	facet facet
	id    string
}

// fates is what l shares with other servers, from the lineage alone. A bare server dials nothing, so it
// shares only its source.
func fates(l domain.Lineage) []fate {
	out := make([]fate, 0, 3)
	if l.Source != "" {
		out = append(out, fate{bySource, string(l.Source)})
	}
	if wire := l.Server.Wire(); wire != "" {
		out = append(out, fate{byPath, wire})
	}
	if host := l.Server.Host(); host != "" {
		out = append(out, fate{byHost, host})
	}
	return out
}

// cell is a server's source and wire together, what a search spreads across so one blocked provider
// or one blocked look can't hide every server that works.
type cell struct{ source, path string }

func cellOf(l domain.Lineage) cell { return cell{string(l.Source), l.Server.Wire()} }

type fateState uint8

const (
	fateClear   fateState = iota
	fateSuspect           // Two of its servers failed since any of them last passed, or its source's account ran out.
	fateDown              // Three did, or both of a fate of two.
)

// belief is what the records say of one fate now. It is derived again on each settle and never kept.
type belief struct {
	state    fateState
	since    time.Time // When it reached its state.
	lastPass time.Time // The newest pass of any of its servers.
	failed   int       // Its servers that started failing after lastPass.
	asked    time.Time // The newest result of any of its servers.
}

// fateIndex is which present servers share each fate, and each remote source's account as its
// provider last told it. The controller keeps it with the world.
type fateIndex struct {
	members map[fate][]domain.LineageID
	of      map[domain.LineageID][]fate
	quotas  map[domain.SourceID]domain.Quota
}

func indexFates(lineages []domain.Lineage) fateIndex {
	x := fateIndex{members: map[fate][]domain.LineageID{}, of: map[domain.LineageID][]fate{}}
	for _, l := range lineages {
		if l.Presence != domain.Present {
			continue
		}
		x.of[l.ID] = fates(l)
		for _, f := range x.of[l.ID] {
			x.members[f] = append(x.members[f], l.ID)
		}
	}
	return x
}

// judge is the belief of f from the records now. A fate of one server is that server's alone, unless
// its source's account ran out. A server counts against its fate only once it started failing after the
// fate's newest pass, so a long-dead member can't drag its working peers down, and any pass clears it.
// An account that ran out makes its source suspect until a server of it passes after that, so a
// provider that keeps serving past its own header loses nothing.
func (x fateIndex) judge(f fate, b *book, now time.Time) belief {
	ids := x.members[f]
	var out belief
	for _, id := range ids {
		r := b.records[id]
		out.asked = latest(out.asked, r.Last)
		out.lastPass = latest(out.lastPass, b.passedAt(id, r))
	}
	if len(ids) >= 2 {
		var starts []time.Time
		for _, id := range ids {
			if r := b.records[id]; r.standing() == failing {
				if from := b.failingFrom(id, r); from.After(out.lastPass) {
					starts = append(starts, from)
				}
			}
		}
		slices.SortFunc(starts, time.Time.Compare)
		out.failed = len(starts)
		down := 3
		if len(ids) == 2 {
			down = 2
		}
		switch {
		case out.failed >= down:
			out.state, out.since = fateDown, starts[down-1]
		case out.failed >= 2:
			out.state, out.since = fateSuspect, starts[1]
		}
	}
	if f.facet == bySource && out.state == fateClear {
		src := domain.SourceID(f.id)
		for _, at := range ranOut(x.quotas[src], b.spentSince[src], now) {
			if !out.lastPass.After(at) && (out.state == fateClear || at.Before(out.since)) {
				out.state, out.since = fateSuspect, at
			}
		}
	}
	return out
}

// ranOut is when a provider's account ran out by now, as it last said: its expiry once that has
// passed, and the first sighting that its bytes were spent, unless the quota has refilled since that sighting.
func ranOut(q domain.Quota, firstSpent, now time.Time) []time.Time {
	var out []time.Time
	if exp := q.Expires; exp != nil && !exp.IsZero() && now.After(*exp) {
		out = append(out, *exp)
	}
	refilled := q.Refills != nil && !q.Refills.IsZero() && now.After(*q.Refills) && q.ObservedAt.Before(*q.Refills)
	if spentBytes(q) && !q.ObservedAt.IsZero() && !refilled {
		at := q.ObservedAt
		if !firstSpent.IsZero() && firstSpent.Before(at) {
			at = firstSpent
		}
		out = append(out, at)
	}
	return out
}

// spentBytes says the quota's upload and download together reach its limit, without overflow.
func spentBytes(q domain.Quota) bool {
	if q.Upload == nil || q.Download == nil || q.Limit == nil || *q.Limit == 0 {
		return false
	}
	return *q.Upload >= *q.Limit || *q.Download >= *q.Limit-*q.Upload
}

// believe is every fate's belief now. Only those that aren't clear are kept.
func (x fateIndex) believe(b *book, now time.Time) map[fate]belief {
	out := map[fate]belief{}
	for f := range x.members {
		if got := x.judge(f, b, now); got.state != fateClear {
			out[f] = got
		}
	}
	return out
}

// shared says an outage of id now belongs to one of its fates rather than to id, judged from the records
// as they stand, this failure of id's included.
func (x fateIndex) shared(id domain.LineageID, b *book, now time.Time) bool {
	return slices.ContainsFunc(x.of[id], func(f fate) bool { return x.judge(f, b, now).state != fateClear })
}

// fateOf is f's belief as of the last settle.
func (ev *evidence) fateOf(f fate) belief { return ev.fates[f] }

// doubted says one of l's fates is suspect or down, so its record speaks for less than it says.
func (ev *evidence) doubted(l domain.Lineage) bool {
	return slices.ContainsFunc(fates(l), func(f fate) bool { return ev.fateOf(f).state != fateClear })
}

// believe derives the fates' beliefs for this settle: the providers' quotas as the fetch states hold
// them now, and the records as heard.
func (c *controller) believe(now time.Time) {
	quotas := map[domain.SourceID]domain.Quota{}
	if c.evidence.book.spentSince == nil {
		c.evidence.book.spentSince = map[domain.SourceID]time.Time{}
	}
	for id, fs := range c.state.fetches {
		q := fs.Provider().Quota
		quotas[id] = q
		refilled := q.Refills != nil && !q.Refills.IsZero() && now.After(*q.Refills) && q.ObservedAt.Before(*q.Refills)
		if spentBytes(q) && !q.ObservedAt.IsZero() && !refilled {
			if prev, ok := c.evidence.book.spentSince[id]; !ok || prev.IsZero() || q.ObservedAt.Before(prev) {
				c.evidence.book.spentSince[id] = q.ObservedAt
			}
		} else {
			delete(c.evidence.book.spentSince, id)
		}
	}
	for id := range c.evidence.book.spentSince {
		if _, ok := quotas[id]; !ok {
			delete(c.evidence.book.spentSince, id)
		}
	}
	c.evidence.book.fates.quotas = quotas
	c.evidence.fates = c.evidence.book.fates.believe(c.evidence.book, now)
}
