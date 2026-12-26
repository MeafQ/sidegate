package catalogue

import (
	"cmp"
	"encoding/binary"
	"maps"
	"slices"
	"time"
	"unicode/utf8"

	"sidegate/internal/domain"
)

type Change struct {
	Lineage  domain.Lineage
	Previous *domain.ServerRef // Nil for a new lineage.
}

// Reconciliation lists only lineages that changed. A refresh that only re-picks Reality values,
// moves configs to other places in the document or names a server from elsewhere changes none, and
// lists those lineages in Restated: no revision and no event, since none of that makes a server another
// one, but the controller stores them. Ambiguous names the lineages whose identity could not be told apart
// from a sibling: the old ones left missing and the new ones created in their place. Replaced names the
// lineages a name alone carried to another connection or Reality server name. Feed is the document's
// configs under the keys their servers' Seen name. Entries is the lineage each of the document's entries
// became, in the document's order.
type Reconciliation struct {
	Source    domain.SourceID
	Version   domain.SourceRevision
	Feed      domain.Feed
	Entries   []domain.LineageID
	Changes   []Change
	Restated  []domain.Lineage
	Ambiguous []domain.LineageID
	Replaced  []Replaced
}

// Replaced is one lineage a name match carried to another connection or Reality server name.
type Replaced struct {
	Lineage         domain.LineageID
	Label, Previous string
}

// maxReplacedLabel bounds each label a Replaced names, in bytes: refresh history keeps them for its
// whole retention.
const maxReplacedLabel = 256

// replacedLabel is label cut to maxReplacedLabel bytes on a rune boundary.
func replacedLabel(label string) string {
	if len(label) <= maxReplacedLabel {
		return label
	}
	end := maxReplacedLabel
	for end > 0 && !utf8.RuneStart(label[end]) {
		end--
	}
	return label[:end]
}

// candidate is what matching reads of a lineage or an entry.
type candidate struct {
	identity domain.Identity
	scope    string // Of its server, as realityScope has it.
	protocol domain.Protocol
	country  domain.Country
}

func lineageCandidate(l domain.Lineage) candidate {
	return candidate{l.Identity, realityScope(l.Server), l.Protocol(), l.Country}
}

func entryCandidate(e Entry) candidate {
	return candidate{e.Identity, realityScope(e.Server), e.Server.Kind().Protocol, e.Country}
}

// vetoed says two candidates are different servers whatever else they share: the provider gives them
// different IDs or different countries, or their root hops speak different protocols. A country from an
// owner's rule is not the provider's word, and changes with the rule.
func (c candidate) vetoed(o candidate) bool {
	a, b := c.identity.ProviderID, o.identity.ProviderID
	return a != "" && b != "" && a != b || c.protocol != o.protocol ||
		c.country.Code != "" && o.country.Code != "" && c.country.Code != o.country.Code &&
			c.country.Source != domain.CountryRule && o.country.Source != domain.CountryRule
}

// moved says two candidates differ in what a server dials, but for its short IDs.
func (c candidate) moved(o candidate) bool {
	return c.identity.Strong != o.identity.Strong || c.scope != o.scope
}

// tier is one match key, strongest first. A tie key may split a group the main key cannot, but is never
// matched on alone. A sole tier matches only a key at most one lineage and one entry of the whole
// refresh have, matched by an earlier tier or not: any other says the key names no one server. A
// relabels tier overlooks the lineages a relabel left missing, as sole has it.
type tier struct {
	key            func(candidate) (string, bool)
	tie            func(domain.Identity) string
	sole, relabels bool
}

func digestKey(pick func(domain.Identity) domain.Digest) func(candidate) (string, bool) {
	return func(c candidate) (string, bool) {
		d := pick(c.identity)
		return string(d[:]), d != domain.Digest{}
	}
}

func scoped(key func(candidate) (string, bool)) func(candidate) (string, bool) {
	return func(c candidate) (string, bool) {
		k, ok := key(c)
		return string(binary.AppendUvarint(nil, uint64(len(c.scope)))) + c.scope + k, ok
	}
}

var (
	strongKey   = digestKey(func(id domain.Identity) domain.Digest { return id.Strong })
	endpointKey = digestKey(func(id domain.Identity) domain.Digest { return id.Endpoint })
)

// exactKey, scoped, is what ServerKey holds. Running it ahead of ProviderID and Strong alone matches
// every unchanged entry 1:1 even when a provider reuses one ID across different servers or lists
// the same connection both with and without an ID.
func exactKey(c candidate) (string, bool) {
	k, ok := strongKey(c)
	return k + c.identity.ProviderID, ok
}

// connectionTiers match a Reality server under the server name it is stored with, since a provider may
// route by it. The sole ones after them take a new server name for a re-pick, as 3x-ui makes, and only
// where nothing in the feed or within grace says the connection has more than one exit.
var connectionTiers = []tier{
	{key: scoped(exactKey)},
	{key: func(c candidate) (string, bool) { return c.identity.ProviderID, c.identity.ProviderID != "" }},
	{key: scoped(strongKey)},
	{key: scoped(endpointKey)},
	{
		key: scoped(digestKey(func(id domain.Identity) domain.Digest { return id.HostKey })),
		tie: func(id domain.Identity) string { return string(id.RealityTie[:]) },
	},
	{key: strongKey, sole: true, relabels: true},
	{key: endpointKey, sole: true, relabels: true},
}

// nameTier runs last, so it only sees servers whose connection no longer points anywhere.
var nameTier = tier{key: digestKey(func(id domain.Identity) domain.Digest { return id.NameKey }), sole: true}

// Reconcile matches the entire source, independent of provider order. It is
// pure: new lineages get domain.NewLineageID(source, at, ordinal), where at is the
// catalogue revision the controller is about to commit.
//
// Each tier matches globally: an edge is accepted only when its key is unique
// among the still-unmatched old and new entries on both sides that no veto keeps
// apart, so no early weak match can take an entry a stronger tier would claim.
// Entries left over are new lineages; old lineages left over go missing, and
// missing ones past their grace, or past the maxMissing a source keeps, become
// tombstones that never match again. After matching it assigns config keys,
// because a new lineage has no ID before then, and fills Seen. A document that is neither non-empty nor explicitly empty changes nothing.
func Reconcile(previous []domain.Lineage, incoming Document, source domain.SourceID,
	version domain.SourceRevision, at domain.CatalogueRevision, now time.Time, grace time.Duration) Reconciliation {
	return reconcile(previous, incoming, source, version, at, now, grace, update)
}

// ReconcilePasted is Reconcile of text the owner pasted. The owner wrote every part of each server, so
// a server that changes is a new revision whatever changed, even a Reality pick alone, which a feed's
// random re-pick would not be.
func ReconcilePasted(previous []domain.Lineage, incoming Document, source domain.SourceID,
	version domain.SourceRevision, at domain.CatalogueRevision, now time.Time, grace time.Duration) Reconciliation {
	return reconcile(previous, incoming, source, version, at, now, grace, func(l domain.Lineage, e Entry, _ time.Time) domain.Lineage {
		return revise(l, e)
	})
}

func reconcile(previous []domain.Lineage, incoming Document, source domain.SourceID, version domain.SourceRevision,
	at domain.CatalogueRevision, now time.Time, grace time.Duration, update func(domain.Lineage, Entry, time.Time) domain.Lineage) Reconciliation {
	r := Reconciliation{Source: source, Version: version}
	if len(incoming.entries) == 0 && !incoming.explicitlyEmpty {
		return r
	}
	var olds []domain.Lineage
	for _, l := range previous {
		if l.Source != source || l.Presence == domain.Tombstone {
			continue
		}
		if buried, ok := l.Buried(now); ok {
			r.changed(buried, l)
			continue
		}
		olds = append(olds, l)
	}
	news := incoming.entries
	m := newMatcher(olds, news)
	for _, t := range connectionTiers {
		m.run(t)
	}
	connected := slices.Clone(m.oldTo)
	m.run(nameTier)

	var fresh []int
	for j := range news {
		if m.newTo[j] < 0 {
			fresh = append(fresh, j)
		}
	}
	keyOf := func(j int) ServerKey {
		return ServerKey{strong: news[j].Identity.Strong, provider: news[j].Identity.ProviderID, scope: m.news[j].scope}
	}
	slices.SortFunc(fresh, func(a, b int) int { return keyOf(a).compare(keyOf(b)) })
	ids := make([]domain.LineageID, len(news))
	for j, i := range m.newTo {
		if i >= 0 {
			ids[j] = olds[i].ID
		}
	}
	for ordinal, j := range fresh {
		ids[j] = domain.NewLineageID(source, at, ordinal)
	}
	keys := configKeys(olds, m.newTo, news, incoming.configs, ids, source, at)
	r.Feed, r.Entries = feed(incoming.configs, keys), ids
	seen := func(j int) []domain.Occurrence { return occurrences(news[j], keys) }
	homed := func(j int) Entry {
		e := news[j]
		if e.home >= 0 {
			e.Naming.Home = keys[e.home]
		}
		return e
	}

	var left []domain.Lineage
	for i, l := range olds {
		if j := m.oldTo[i]; j >= 0 {
			// The name says which server this is, so what it dials is taken at once, not as a re-pick.
			replaced := connected[i] < 0 && m.olds[i].moved(m.news[j])
			var next domain.Lineage
			if replaced {
				next = revise(l, homed(j))
			} else {
				next = update(l, homed(j), now)
			}
			next.Seen = seen(j)
			if replaced {
				r.Replaced = append(r.Replaced, Replaced{Lineage: l.ID, Label: replacedLabel(next.Label), Previous: replacedLabel(l.Label)})
			}
			switch {
			case !sameLineage(next, l):
				r.changed(next, l)
			case !slices.EqualFunc(next.Reality, l.Reality, sameHopPicks) || !slices.Equal(next.Seen, l.Seen) || next.Naming != l.Naming:
				r.Restated = append(r.Restated, next)
			}
			continue
		}
		if m.oldAmbiguous[i] {
			r.Ambiguous = append(r.Ambiguous, l.ID)
		}
		left = append(left, l)
	}
	r.unlisted(left, now, grace)
	for _, j := range fresh {
		l := revise(domain.Lineage{ID: ids[j], Source: source}, homed(j))
		l.Seen = seen(j)
		r.Changes = append(r.Changes, Change{Lineage: l})
		if m.newAmbiguous[j] {
			r.Ambiguous = append(r.Ambiguous, ids[j])
		}
	}
	slices.SortFunc(r.Changes, func(a, b Change) int { return cmp.Compare(a.Lineage.ID, b.Lineage.ID) })
	slices.SortFunc(r.Restated, func(a, b domain.Lineage) int { return cmp.Compare(a.ID, b.ID) })
	slices.Sort(r.Ambiguous)
	slices.SortFunc(r.Replaced, func(a, b Replaced) int { return cmp.Compare(a.Lineage, b.Lineage) })
	return r
}

// maxMissing is how many missing lineages a source keeps: a whole document's worth, so a feed that
// drops every server and lists them again within grace keeps them all.
var maxMissing = DefaultLimits().Entries

// unlisted moves the lineages a refresh left unmatched to missing. A source keeps maxMissing of them,
// the ones missing least long, and buries the rest at once, so a feed listing new servers on every
// refresh holds no more than that matchable.
func (r *Reconciliation) unlisted(left []domain.Lineage, now time.Time, grace time.Duration) {
	since := func(l domain.Lineage) time.Time {
		if l.Presence == domain.Present {
			return now
		}
		return l.MissingSince
	}
	slices.SortFunc(left, func(a, b domain.Lineage) int { return cmp.Or(since(b).Compare(since(a)), cmp.Compare(a.ID, b.ID)) })
	for rank, l := range left {
		next, _ := l.Unlisted(now, grace)
		if rank >= maxMissing {
			next, _ = next.Buried(next.GraceUntil)
		}
		if next.Presence != l.Presence {
			r.changed(next, l)
		}
	}
}

func feed(configs []config, keys []domain.LineageID) domain.Feed {
	f := domain.Feed{Configs: make([]domain.FeedConfig, 0, len(configs))}
	for ci, c := range configs {
		row := domain.FeedConfig{Place: c.place, Name: c.name, Servers: c.servers, Skipped: slices.Clone(c.skipped)}
		if c.servers > 0 {
			row.Key = keys[ci]
		}
		f.Configs = append(f.Configs, row)
	}
	return f
}

// occurrences turns an entry's sightings into stored form. They are sorted, so a document that only
// lists its servers in another order changes no more than config places.
func occurrences(e Entry, keys []domain.LineageID) []domain.Occurrence {
	out := make([]domain.Occurrence, 0, len(e.Seen))
	for _, s := range e.Seen {
		out = append(out, domain.Occurrence{Config: keys[s.Config], ConfigName: s.ConfigName, ConfigPlace: s.ConfigPlace, Tag: s.Tag, Position: s.Position})
	}
	slices.SortFunc(out, func(a, b domain.Occurrence) int {
		return cmp.Or(cmp.Compare(a.Config, b.Config), cmp.Compare(a.ConfigName, b.ConfigName), cmp.Compare(a.Tag, b.Tag), cmp.Compare(a.Position, b.Position),
			cmp.Compare(a.ConfigPlace, b.ConfigPlace))
	})
	return out
}

// maxClaims bounds the old keys one config may claim. A config needs more only where that many others
// share its servers and none of their names or places tells them apart.
const maxClaims = 64

// claim is what a config shares with an old key, by their indexes: how many roots, how many the key never
// held, and whether the config had its name or place under it.
type claim struct {
	config, key    int
	shared, others int
	named, placed  bool
}

// compare sorts the claim that wins first.
func (c claim) compare(o claim) int {
	return cmp.Or(cmp.Compare(o.shared, c.shared), cmp.Compare(boolBit(o.named), boolBit(c.named)), cmp.Compare(c.others, o.others),
		cmp.Compare(boolBit(o.placed), boolBit(c.placed)), cmp.Compare(c.key, o.key), cmp.Compare(c.config, o.config))
}

// among is best, sorted, with c in it, less its last past maxClaims.
func (c claim) among(best []claim) []claim {
	if len(best) == maxClaims {
		if c.compare(best[maxClaims-1]) > 0 {
			return best
		}
		best = best[:maxClaims-1]
	}
	at, _ := slices.BinarySearchFunc(best, c, claim.compare)
	return slices.Insert(best, at, c)
}

// heldKeys is every config key the matched old lineages were seen under, sorted, and by lineage the index
// of the one each of its places was under.
func heldKeys(olds []domain.Lineage, newTo []int) (keys []domain.LineageID, under [][]int) {
	index := map[domain.LineageID]int{}
	matched := slices.DeleteFunc(slices.Clone(newTo), func(i int) bool { return i < 0 })
	for _, i := range matched {
		for _, o := range olds[i].Seen {
			index[o.Config] = 0
		}
	}
	keys = slices.Sorted(maps.Keys(index))
	for k, key := range keys {
		index[key] = k
	}
	under = make([][]int, len(olds))
	for _, i := range matched {
		under[i] = make([]int, len(olds[i].Seen))
		for at, o := range olds[i].Seen {
			under[i][at] = index[o.Config]
		}
	}
	return keys, under
}

// configKeys names each config of the document so a server's places keep naming the same config. Old keys
// go first, across every config at once, so a config placed ahead of another never takes its key. A config
// claims a key with its distinct roots seen under it, so repeating a root adds nothing. The most such roots
// wins, then a config of the name seen under the key, so it survives a changed root, then the fewest roots
// the key never held, so a newcomer that adds roots to the same ones loses to the config that kept them,
// then a key already at the same place, so identical duplicate configs keep their own keys across
// refreshes. Document order decides only between configs no part of that tells apart. Each config claims
// its maxClaims best keys at most. Otherwise it takes the least lineage ID among its roots that no other
// config's key holds, so two configs sharing a root never merge, and last a key of its own.
func configKeys(olds []domain.Lineage, newTo []int, news []Entry, configs []config, ids []domain.LineageID,
	source domain.SourceID, at domain.CatalogueRevision) []domain.LineageID {
	roots := make([][]int, len(configs))
	for j, e := range news {
		for _, s := range e.Seen {
			roots[s.Config] = append(roots[s.Config], j)
		}
	}
	held, under := heldKeys(olds, newTo)
	var claims, best []claim
	row := make([]claim, len(held)) // What the config at hand shares with each key.
	var shares []int                // The keys it shares anything with.
	last, round := make([]int, len(held)), 0
	for ci, c := range configs {
		distinct := slices.Compact(slices.Sorted(slices.Values(roots[ci])))
		shares, best = shares[:0], best[:0]
		for _, j := range distinct {
			i := newTo[j]
			if i < 0 {
				continue
			}
			round++
			for at, k := range under[i] {
				r, o := &row[k], &olds[i].Seen[at]
				if r.shared == 0 {
					*r = claim{config: ci, key: k}
					shares = append(shares, k)
				}
				if last[k] != round { // One root counts once for a key, however often it was seen under it.
					last[k] = round
					r.shared++
				}
				r.named = r.named || o.ConfigName == c.name
				r.placed = r.placed || o.ConfigPlace == c.place
			}
		}
		for _, k := range shares {
			r := row[k]
			row[k].shared, r.others = 0, len(distinct)-r.shared
			best = r.among(best)
		}
		claims = append(claims, best...)
	}
	slices.SortFunc(claims, claim.compare)
	keys := make([]domain.LineageID, len(configs))
	taken := map[domain.LineageID]bool{}
	for _, c := range claims {
		if key := held[c.key]; keys[c.config] == "" && !taken[key] {
			keys[c.config], taken[key] = key, true
		}
	}
	for ci := range configs {
		if keys[ci] != "" {
			continue
		}
		order := slices.Clone(roots[ci])
		slices.SortFunc(order, func(a, b int) int { return cmp.Compare(ids[a], ids[b]) })
		for _, j := range order {
			if !taken[ids[j]] {
				keys[ci] = ids[j]
				break
			}
		}
		if keys[ci] == "" {
			keys[ci] = domain.NewLineageID(source+"#config", at, ci)
		}
		taken[keys[ci]] = true
	}
	return keys
}

func (r *Reconciliation) changed(next, prev domain.Lineage) {
	ref := prev.Ref
	r.Changes = append(r.Changes, Change{Lineage: next, Previous: &ref})
}

func revise(l domain.Lineage, e Entry) domain.Lineage {
	l.Label, l.Naming, l.Identity, l.Server, l.Country = e.Label, e.Naming, e.Identity, e.Server, e.Country
	l.Ref = domain.ServerRef{Lineage: l.ID, Digest: revisionDigest(e.Identity.Strong, e.Server)}
	l.Reality = nil
	return l.Listed()
}

// update matches l to e. When the server differs from the stored one only in its
// Reality picks, the stored server stays, so a random re-pick is no revision.
// Each stored pick of each hop has its own absence, which a refresh that carries
// that pick on that hop resets, so a pick still in use is never rotated out.
// Once one is, the latest picks are adopted as a new revision. The window
// restarts with them, so a lineage adopts at most once per rotation window.
func update(l domain.Lineage, e Entry, now time.Time) domain.Lineage {
	next := revise(l, e)
	if e.Identity.Strong != l.Identity.Strong {
		return next
	}
	stored, latest := realityPicks(l.Server), realityPicks(e.Server)
	picks := make([]domain.RealityPicks, len(stored))
	carried := true
	for i, p := range stored {
		var prev domain.RealityPicks
		if i < len(l.Reality) {
			prev = l.Reality[i]
		}
		picks[i] = domain.RealityPicks{
			ServerName: prev.ServerName.Refreshed(p.serverName == latest[i].serverName, now),
			ShortID:    prev.ShortID.Refreshed(p.shortID == latest[i].shortID, now),
		}
		switch picks[i].State(now) {
		case domain.PickRotated:
			return next
		case domain.PickMissing:
			carried = false
		}
	}
	if carried {
		picks = nil
	}
	next.Server, next.Ref, next.Reality = l.Server, l.Ref, picks
	return next
}

type realityPick struct{ serverName, shortID string }

// realityPicks lists the server name and short ID of each Reality hop, in dial
// order. Servers with the same strong identity have the same Reality hops.
func realityPicks(s domain.Server) []realityPick {
	_, hops := s.Closure()
	var picks []realityPick
	for _, h := range hops {
		if r := h.TLS.Reality; r != nil {
			picks = append(picks, realityPick{h.TLS.ServerName, r.ShortID})
		}
	}
	return picks
}

// sameLineage compares everything a Change would store, which is all but the
// Reality absences, the config places and the naming. The digest in Ref covers the whole stored server closure.
func sameLineage(a, b domain.Lineage) bool {
	return a.Label == b.Label && a.Identity == b.Identity && a.Ref == b.Ref && a.Presence == b.Presence &&
		a.Country == b.Country && slices.EqualFunc(a.Seen, b.Seen, samePlace)
}

func samePlace(a, b domain.Occurrence) bool {
	return a.Config == b.Config && a.ConfigName == b.ConfigName && a.Tag == b.Tag && a.Position == b.Position
}

func sameHopPicks(a, b domain.RealityPicks) bool {
	return sameAbsence(a.ServerName, b.ServerName) && sameAbsence(a.ShortID, b.ShortID)
}

func sameAbsence(a, b domain.PickAbsence) bool { return a.Since.Equal(b.Since) && a.Misses == b.Misses }

type matcher struct {
	olds, news                 []candidate
	present                    []bool // By old.
	oldTo, newTo               []int
	oldAmbiguous, newAmbiguous []bool
}

func newMatcher(olds []domain.Lineage, news []Entry) *matcher {
	m := &matcher{
		olds: make([]candidate, len(olds)), news: make([]candidate, len(news)), present: make([]bool, len(olds)),
		oldTo: make([]int, len(olds)), newTo: make([]int, len(news)),
		oldAmbiguous: make([]bool, len(olds)), newAmbiguous: make([]bool, len(news)),
	}
	for i, l := range olds {
		m.olds[i], m.present[i], m.oldTo[i] = lineageCandidate(l), l.Presence == domain.Present, -1
	}
	for j, e := range news {
		m.news[j], m.newTo[j] = entryCandidate(e), -1
	}
	return m
}

// run accepts every edge of one tier whose key is unique both ways among the
// entries still unmatched, and among all of them where the tier is sole. Groups are
// disjoint, so the result does not depend on the order they are visited in.
func (m *matcher) run(t tier) {
	oldBy, oldHolders := keyed(m.olds, m.oldTo, t.key)
	newBy, newHolders := keyed(m.news, m.newTo, t.key)
	for k, os := range oldBy {
		for _, g := range m.groups(os, newBy[k]) {
			switch {
			case t.sole && !m.sole(t, g, oldHolders[k], newHolders[k]):
				m.ambiguous(g)
			case t.tie == nil || len(g.os) == 1 && len(g.ns) == 1:
				m.match(g)
			default:
				m.matchTied(g, t.tie)
			}
		}
	}
}

// sole says the holders of a group's key, matched or not, are one lineage and one entry. A tier that
// relabels sets aside a missing lineage vetoed against both the present one and the entry: they agree it
// is another server, as when a relabel left it behind. One either could be may be a sibling the feed
// dropped, whose key then names no one server.
func (m *matcher) sole(t tier, g group, olds, news []int) bool {
	if len(news) > 1 || len(olds) > 1 && (!t.relabels || len(g.os) > 1 || !m.present[g.os[0]]) {
		return false
	}
	here, entry := m.olds[g.os[0]], m.news[g.ns[0]]
	return !slices.ContainsFunc(olds, func(i int) bool {
		return i != g.os[0] && (m.present[i] || !m.olds[i].vetoed(here) || !m.olds[i].vetoed(entry))
	})
}

// keyed is the candidates by key: the unmatched ones, and every holder of the key, matched or not.
func keyed(all []candidate, to []int, key func(candidate) (string, bool)) (unmatched, holders map[string][]int) {
	unmatched, holders = map[string][]int{}, map[string][]int{}
	for i, c := range all {
		k, ok := key(c)
		if !ok {
			continue
		}
		holders[k] = append(holders[k], i)
		if to[i] < 0 {
			unmatched[k] = append(unmatched[k], i)
		}
	}
	return unmatched, holders
}

// group is lineages and entries that share a key and that no veto splits any further.
type group struct{ os, ns []int }

// groups splits the lineages and entries of one key where vetoes leave no way from one to another, so
// one a veto rules out never makes the rest ambiguous. A lineage or an entry vetoed against every other
// is in none. It takes os and ns over, compacting each in place, since a key every server shares may be
// split once for each of them.
func (m *matcher) groups(os, ns []int) []group {
	var out []group
	for len(os) > 0 && len(ns) > 0 {
		g := group{os: []int{os[0]}}
		os = os[1:]
		for o, n := 0, 0; o < len(g.os) || n < len(g.ns); {
			if o < len(g.os) {
				rest := ns[:0]
				for _, j := range ns {
					if m.olds[g.os[o]].vetoed(m.news[j]) {
						rest = append(rest, j)
					} else {
						g.ns = append(g.ns, j)
					}
				}
				ns = rest
				o++
				continue
			}
			rest := os[:0]
			for _, i := range os {
				if m.olds[i].vetoed(m.news[g.ns[n]]) {
					rest = append(rest, i)
				} else {
					g.os = append(g.os, i)
				}
			}
			os = rest
			n++
		}
		if len(g.ns) > 0 {
			out = append(out, g)
		}
	}
	return out
}

// matchTied matches what each tie of the group tells apart. The rest are ambiguous.
func (m *matcher) matchTied(g group, tie func(domain.Identity) string) {
	oldTie, newTie := map[string][]int{}, map[string][]int{}
	for _, i := range g.os {
		k := tie(m.olds[i].identity)
		oldTie[k] = append(oldTie[k], i)
	}
	for _, j := range g.ns {
		k := tie(m.news[j].identity)
		newTie[k] = append(newTie[k], j)
	}
	for k, os := range oldTie {
		for _, tied := range m.groups(os, newTie[k]) {
			m.match(tied)
		}
	}
	m.ambiguous(g)
}

// match links a group of one lineage and one entry, and flags any larger one as ambiguous. One
// present lineage and one entry pair whatever missing twins share them, so a twin
// left missing by an earlier refresh never makes a listed server's match
// ambiguous.
func (m *matcher) match(g group) {
	if len(g.ns) == 1 && len(g.os) > 1 {
		if present := slices.DeleteFunc(slices.Clone(g.os), func(i int) bool { return !m.present[i] }); len(present) == 1 {
			g.os = present
		}
	}
	if len(g.os) != 1 || len(g.ns) != 1 {
		m.ambiguous(g)
		return
	}
	m.oldTo[g.os[0]], m.newTo[g.ns[0]] = g.ns[0], g.os[0]
}

// ambiguous flags what is still unmatched of a group.
func (m *matcher) ambiguous(g group) {
	for _, i := range g.os {
		m.oldAmbiguous[i] = m.oldAmbiguous[i] || m.oldTo[i] < 0
	}
	for _, j := range g.ns {
		m.newAmbiguous[j] = m.newAmbiguous[j] || m.newTo[j] < 0
	}
}
