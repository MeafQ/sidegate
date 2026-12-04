package catalogue

import (
	"cmp"
	"reflect"
	"slices"
	"time"

	"sidegate/internal/domain"
)

// A pasted source changes a server at a time as well as by a whole paste. Each edit here changes the
// lineages it names and no other. The source's feed keeps every config it had but those the edit
// leaves with no server, and then lists the configs of the pasted text, placed after the last and
// keyed afresh, so no key a kept server is seen under changes.

// Added makes every entry of incoming a lineage of source. An entry that is a missing lineage of the
// source, by provider ID and connection, revives it, so no two lineages of a source ever share an
// identity a later paste could not tell apart; any other missing lineage it is goes for good. Every
// other entry is a new lineage. previous is the catalogue's lineages, of any source.
func Added(previous []domain.Lineage, was domain.Feed, incoming Document, source domain.SourceID, version domain.SourceRevision,
	at domain.CatalogueRevision, now time.Time) Reconciliation {
	ids := make([]domain.LineageID, len(incoming.entries))
	revived := make([]*domain.Lineage, len(incoming.entries))
	var buried []domain.Lineage
	for j, e := range incoming.entries {
		ids[j] = domain.NewLineageID(source, at, j)
		if missing := twins(previous, source, e); len(missing) > 0 {
			ids[j], revived[j], buried = missing[0].ID, &missing[0], append(buried, missing[1:]...)
		}
	}
	r, entries := spliced(was, incoming, ids, source, version, at)
	for j, e := range entries {
		if old := revived[j]; old != nil {
			l := revise(*old, e.Entry)
			l.Seen = e.seen
			r.changed(l, *old)
			continue
		}
		l := revise(domain.Lineage{ID: ids[j], Source: source}, e.Entry)
		l.Seen = e.seen
		r.Changes = append(r.Changes, Change{Lineage: l})
	}
	r.bury(buried, now)
	return r
}

// Edited gives lineage l the only entry of incoming, whatever the two share: l keeps its ID, so every
// slot, route and tick that names it names the edited server. The owner wrote every part of it, so any
// change is a new revision, even of a Reality pick alone. A missing lineage of the source that the
// entry is goes for good, since l is that server now.
func Edited(previous []domain.Lineage, was domain.Feed, l domain.Lineage, incoming Document, version domain.SourceRevision,
	at domain.CatalogueRevision, now time.Time) Reconciliation {
	r, entries := spliced(withoutLineage(was, l), incoming, []domain.LineageID{l.ID}, l.Source, version, at)
	next := revise(l, entries[0].Entry)
	next.Seen = entries[0].seen
	r.changed(next, l)
	r.bury(twins(previous, l.Source, entries[0].Entry), now)
	return r
}

// Removed takes lineage l out of its source for good: a tombstone at once with no credentials, as a
// deleted source's servers are.
func Removed(was domain.Feed, l domain.Lineage, version domain.SourceRevision, now time.Time) Reconciliation {
	r := Reconciliation{Source: l.Source, Version: version, Feed: withoutLineage(was, l)}
	r.changed(l.Orphaned(now), l)
	return r
}

// Lone is the one server of a document of one server's text: its only entry, or the one whose closure
// holds every other's, as a Clash proxy's text lists each proxy it dials through, which reads as a server
// of its own. It is false when the document lists more than one server.
func (d Document) Lone() (Document, bool) {
	if len(d.entries) == 1 {
		return d, true
	}
	for j, e := range d.entries {
		_, hops := e.Server.Closure()
		holdsAll := true
		for k, other := range d.entries {
			root, theirs := other.Server.Closure()
			at := slices.IndexFunc(hops, func(h domain.Hop) bool { return h.ID == root })
			holdsAll = holdsAll && (k == j || at >= 0 && reflect.DeepEqual(hops[at:], theirs))
		}
		if holdsAll {
			return d.only(j), true
		}
	}
	return Document{}, false
}

// only is d listing entry j alone, with the configs it is seen in.
func (d Document) only(j int) Document {
	e := d.entries[j]
	var used []int
	for _, s := range e.Seen {
		used = append(used, s.Config)
	}
	if e.home >= 0 {
		used = append(used, e.home)
	}
	used = slices.Compact(slices.Sorted(slices.Values(used)))
	at := func(ci int) int { i, _ := slices.BinarySearch(used, ci); return i }
	e.Seen = slices.Clone(e.Seen)
	for k := range e.Seen {
		e.Seen[k].Config = at(e.Seen[k].Config)
	}
	if e.home >= 0 {
		e.home = at(e.home)
	}
	out := Document{entries: []Entry{e}, diagnostics: d.diagnostics}
	for _, ci := range used {
		out.configs = append(out.configs, d.configs[ci])
	}
	return out
}

// twins are the missing lineages of source that e is, by provider ID and connection, least ID first.
func twins(previous []domain.Lineage, source domain.SourceID, e Entry) []domain.Lineage {
	var out []domain.Lineage
	for _, l := range previous {
		if l.Source == source && l.Presence == domain.Missing && l.Identity.ProviderID == e.Identity.ProviderID && l.Identity.Strong == e.Identity.Strong {
			out = append(out, l)
		}
	}
	slices.SortFunc(out, func(a, b domain.Lineage) int { return cmp.Compare(a.ID, b.ID) })
	return out
}

// bury makes each of lineages a tombstone with no credentials, and lists every change in ID order.
func (r *Reconciliation) bury(lineages []domain.Lineage, now time.Time) {
	for _, l := range lineages {
		r.changed(l.Orphaned(now), l)
	}
	slices.SortFunc(r.Changes, func(a, b Change) int { return cmp.Compare(a.Lineage.ID, b.Lineage.ID) })
}

// splicedEntry is an entry homed in the spliced feed, with where it is seen there.
type splicedEntry struct {
	Entry
	seen []domain.Occurrence
}

// spliced is was followed by incoming's configs, and incoming's entries homed and seen in them. Each
// entry j becomes ids[j], which must not be more entries than ids lists.
func spliced(was domain.Feed, incoming Document, ids []domain.LineageID, source domain.SourceID, version domain.SourceRevision,
	at domain.CatalogueRevision) (Reconciliation, []splicedEntry) {
	after := 0
	for _, c := range was.Configs {
		after = max(after, c.Place)
	}
	configs := slices.Clone(incoming.configs)
	keys := make([]domain.LineageID, len(configs))
	for ci := range configs {
		configs[ci].place += after
		keys[ci] = domain.NewLineageID(source+"#config", at, ci)
	}
	added := feed(configs, keys)
	r := Reconciliation{Source: source, Version: version, Entries: ids,
		Feed: domain.Feed{Configs: append(slices.Clone(was.Configs), added.Configs...)}}
	entries := make([]splicedEntry, len(incoming.entries))
	for j, e := range incoming.entries {
		if e.home >= 0 {
			e.Naming.Home = keys[e.home]
		}
		e.Seen = slices.Clone(e.Seen)
		for k := range e.Seen {
			e.Seen[k].ConfigPlace += after
		}
		entries[j] = splicedEntry{Entry: e, seen: occurrences(e, keys)}
	}
	return r, entries
}

// withoutLineage is was with l's places gone from its configs, and each config they leave with no
// server gone with them.
func withoutLineage(was domain.Feed, l domain.Lineage) domain.Feed {
	places := map[domain.LineageID]int{}
	for _, o := range l.Seen {
		places[o.Config]++
	}
	out := domain.Feed{Configs: make([]domain.FeedConfig, 0, len(was.Configs))}
	for _, c := range was.Configs {
		if n := places[c.Key]; c.Key != "" && n > 0 {
			if c.Servers -= n; c.Servers <= 0 {
				continue
			}
		}
		out.Configs = append(out.Configs, c)
	}
	return out
}
