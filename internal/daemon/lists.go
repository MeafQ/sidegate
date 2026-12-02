package daemon

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"sidegate/internal/domain"
	"sidegate/internal/fetch"
	"sidegate/internal/rulelist"
)

// listState is one list a route's rules refer to: what the owner wrote, and a feed's fetches. Its
// slices are the controller's, by SliceRef.
type listState struct {
	domain.MatchSource
	Fetch domain.FeedFetch // Zero for pasted text.
}

// due is when a feed is next fetched, and never for pasted text.
func (l listState) due() time.Time {
	f, ok := l.Feed()
	if !ok {
		return fetch.Never
	}
	return rulelist.Due(l.ID, f, l.Fetch)
}

// holds is what a feed holds, and nothing for pasted text.
func (l listState) feedHolds() domain.Holds {
	f, _ := l.Feed()
	return f.Holds
}

func (l listState) holds() domain.HoldsKind { return l.feedHolds().Kind() }

// manualDue is the earliest a refresh the owner asked for may start: now, unless the host's Retry-After
// is later.
func (l listState) manualDue(now time.Time) time.Time { return latest(now, l.Fetch.RetryAfter) }

func retiredListID(id domain.MatchSourceID) string { return "match-source/" + string(id) }
func retiredRoute(id domain.RouteID) string        { return "route/" + string(id) }

// feedRef is where a feed's URL is stored. A new URL replaces the value under the same ref.
func feedRef(id domain.MatchSourceID) domain.SecretRef {
	return domain.SecretRef("rule-source/" + string(id) + "/url")
}

// newID is a random id for what the daemon names itself.
func newID() string {
	raw := make([]byte, 8)
	rand.Read(raw) // Never fails since Go 1.24.
	return hex.EncodeToString(raw)
}

func newRuleID() domain.RuleID              { return domain.RuleID(newID()) }
func newListID() domain.MatchSourceID       { return domain.MatchSourceID(newID()) }
func listGone() error                       { return refuse(KindNotFound, RefusedListGone, "That list is gone.") }
func routeGone() error                      { return refuse(KindNotFound, RefusedRouteGone, "That route is gone.") }
func validSlice(l listState, s string) bool { return l.ValidSlice(s, rulelist.ValidTag) }

// errReadOutrun refuses a write whose read of a feed a commit of that feed outran. It is no refusal the
// key keeps: nothing is stored, and the handler decides the write again of a fresh read.
var errReadOutrun = errors.New("a commit of the feed landed while the write read it")

// slicesOf is every slice of list id, in ref order.
func slicesOf(all map[domain.SliceRef]domain.Slice, id domain.MatchSourceID) []domain.SliceRef {
	var out []domain.SliceRef
	for ref := range all {
		if ref.Source == id {
			out = append(out, ref)
		}
	}
	slices.SortFunc(out, func(a, b domain.SliceRef) int { return strings.Compare(a.Slice, b.Slice) })
	return out
}

// expand is the stored slices a ref stands for: a profile's action its cells, any other ref itself.
func expand(lists map[domain.MatchSourceID]listState, ref domain.SliceRef) []domain.SliceRef {
	if lists[ref.Source].holds() != domain.HoldsProfile {
		return []domain.SliceRef{ref}
	}
	var out []domain.SliceRef
	for _, cell := range domain.CellsOf(ref.Slice) {
		out = append(out, domain.SliceRef{Source: ref.Source, Slice: cell})
	}
	return out
}

// matchKey names what a rule matches as its parts stand, so one union is made once for every slot.
func matchKey(rule domain.RouteRule, lists map[domain.MatchSourceID]listState, all map[domain.SliceRef]domain.Slice) string {
	var b strings.Builder
	b.WriteString(strings.Join(rule.Inline, "\n"))
	for _, ref := range rule.Refs {
		for _, r := range expand(lists, ref) {
			if s, ok := all[r]; ok {
				fmt.Fprintf(&b, "|%s:%d", s.Entries.Digest, s.Entries.Skipped)
			}
		}
	}
	return b.String()
}

// matcher compiles what each rule matches: its own entries and every stored slice its refs stand for,
// as one canonical union. A rule of one slice alone matches the slice itself, digest and all.
type matcher struct {
	held, used map[string]domain.EntrySet
}

func newMatcher() *matcher {
	return &matcher{held: map[string]domain.EntrySet{}, used: map[string]domain.EntrySet{}}
}

func (m *matcher) matches(rule domain.RouteRule, lists map[domain.MatchSourceID]listState, all map[domain.SliceRef]domain.Slice) domain.EntrySet {
	key := matchKey(rule, lists, all)
	if set, ok := m.used[key]; ok {
		return set
	}
	set, ok := m.held[key]
	if !ok {
		var sets []domain.EntrySet
		if len(rule.Inline) > 0 {
			sets = append(sets, rulelist.Entries(rule.Inline))
		}
		for _, ref := range rule.Refs {
			for _, r := range expand(lists, ref) {
				if s, ok := all[r]; ok {
					sets = append(sets, s.Entries)
				}
			}
		}
		set = rulelist.Union(sets...)
	}
	m.used[key] = set
	return set
}

// forget drops every union no call made since the last forget asked for.
func (m *matcher) forget() { m.held, m.used = m.used, map[string]domain.EntrySet{} }

// matches is what rule matches, as the controller's lists and slices stand.
func (c *controller) matches(rule domain.RouteRule) domain.EntrySet {
	return c.matcher.matches(rule, c.state.lists, c.state.slices)
}

// The room the routing has for every saved route's rules together, each distinct union once: entries,
// and the bytes they take as the core is given them.
const (
	MaxTotalRuleEntries = 500_000
	MaxTotalRuleBytes   = 32 << 20
)

// withinBudget says the routes, matching lists and slices as given, stay within the room they share.
func (c *controller) withinBudget(routes map[domain.RouteID]domain.Route, lists map[domain.MatchSourceID]listState, all map[domain.SliceRef]domain.Slice) bool {
	seen := map[string]bool{}
	entries, bytes := 0, 0
	for _, route := range routes {
		for _, rule := range route.Rules {
			set := c.matcher.matches(rule, lists, all)
			if seen[set.Digest] {
				continue
			}
			seen[set.Digest] = true
			e, b := setSize(set)
			entries, bytes = entries+e, bytes+b
		}
	}
	return entries <= MaxTotalRuleEntries && bytes <= MaxTotalRuleBytes
}

// setSize is a set's entries and their bytes, one line each.
func setSize(s domain.EntrySet) (entries, bytes int) {
	for _, e := range s.Domains {
		bytes += len(e) + 1
	}
	for _, e := range s.IPs {
		bytes += len(e) + 1
	}
	return len(s.Domains) + len(s.IPs), bytes
}

func overBudget() error {
	return refuse(KindValidation, RefusedBudgetExceeded, "The routes together would match more than the gateway has room for.")
}

// referenced is every stored slice some rule of routes stands for, a profile action's cells too.
func referenced(routes map[domain.RouteID]domain.Route, lists map[domain.MatchSourceID]listState) map[domain.SliceRef]bool {
	out := map[domain.SliceRef]bool{}
	for _, route := range routes {
		for _, ref := range route.Refs() {
			for _, r := range expand(lists, ref) {
				out[r] = true
			}
		}
	}
	return out
}

// collectable is every slice of all that goes once no rule stands for it: a bundle's tag, and a
// profile's cell its profile no longer holds.
func collectable(all map[domain.SliceRef]domain.Slice, lists map[domain.MatchSourceID]listState, used map[domain.SliceRef]bool) []domain.SliceRef {
	var out []domain.SliceRef
	for ref, s := range all {
		switch kind := lists[ref.Source].holds(); {
		case used[ref]:
		case kind == domain.HoldsGeoDat, kind == domain.HoldsProfile && s.Failure == string(rulelist.FailMissingUpstream):
			out = append(out, ref)
		}
	}
	slices.SortFunc(out, compareSliceRefs)
	return out
}

func compareSliceRefs(a, b domain.SliceRef) int {
	if c := strings.Compare(string(a.Source), string(b.Source)); c != 0 {
		return c
	}
	return strings.Compare(a.Slice, b.Slice)
}

// listChange is what one read or one owner write makes of a list and its slices: the list as it then
// stands, each slice it writes, those it deletes, and whether any slice's entries moved.
type listChange struct {
	list    listState
	slices  map[domain.SliceRef]domain.Slice
	deleted []domain.SliceRef
	moved   bool
}

func unchangedList(l listState) listChange {
	return listChange{list: l, slices: map[domain.SliceRef]domain.Slice{}}
}

// slice is ref as the change leaves it, and false for one it deletes or never knew.
func (ch listChange) slice(ref domain.SliceRef, all map[domain.SliceRef]domain.Slice) (domain.Slice, bool) {
	if s, ok := ch.slices[ref]; ok {
		return s, true
	}
	if slices.Contains(ch.deleted, ref) {
		return domain.Slice{}, false
	}
	s, ok := all[ref]
	return s, ok
}

// after is all as ch leaves it.
func (ch listChange) after(all map[domain.SliceRef]domain.Slice) map[domain.SliceRef]domain.Slice {
	out := maps.Clone(all)
	for _, ref := range ch.deleted {
		delete(out, ref)
	}
	maps.Copy(out, ch.slices)
	return out
}

// take gives ref entries and clears what its last read said was wrong. A slice that was never loaded is
// loaded now.
func (ch *listChange) take(ref domain.SliceRef, was domain.Slice, had bool, entries domain.EntrySet, now time.Time) {
	next := was
	if !had || entries.Digest != was.Entries.Digest || entries.Skipped != was.Entries.Skipped || !was.Loaded() {
		next.Entries, next.UpdatedAt = entries, now
	}
	if !had || entries.Digest != was.Entries.Digest {
		ch.moved = true
	}
	next.Failure = ""
	if !had || !sameSlice(next, was) {
		ch.slices[ref] = next
	}
}

// freeze keeps ref's entries, saying why the read gave it nothing.
func (ch *listChange) freeze(ref domain.SliceRef, was domain.Slice, failure fetch.FailureCode) {
	next := was
	next.Failure = string(failure)
	if !sameSlice(next, was) {
		ch.slices[ref] = next
	}
}

// sameSlice says two slices hold and say the same: entries are immutable, so their digest stands for them.
func sameSlice(a, b domain.Slice) bool {
	return a.Entries.Digest == b.Entries.Digest && a.Entries.Skipped == b.Entries.Skipped && a.UpdatedAt.Equal(b.UpdatedAt) && a.Failure == b.Failure
}

// readUse is how a read is taken: now, and forced when it was made for the body, whose validators say
// nothing of what the slices held before.
type readUse struct {
	now    time.Time
	forced bool
}

// readInto is what read makes of feed l. A failed read and a 304 move its fetch state alone. A single
// feed's slice takes the body. Each tag a bundle holds of it takes its entries or keeps what it held,
// saying why: the feed then reads partial, or failed when none took, and keeps no validator, so the next
// read is of the body. A tag the read wasn't asked for is left as it is. A profile's cells each take
// their bucket, a new one is added, and one gone goes, but a cell some rule stands for stays as it was,
// frozen, until the bucket is back or its last rule goes.
func (c *controller) readInto(l listState, read rulelist.SourceRead, used map[domain.SliceRef]bool, use readUse) listChange {
	ch := unchangedList(l)
	if read.Outcome != fetch.Updated {
		ch.list.Fetch = read.Next
		return ch
	}
	feed, _ := l.Feed()
	next := read.Next
	refs := slicesOf(c.state.slices, l.ID)
	failed, asked := []fetch.FailureCode{}, 0
	switch feed.Holds.Kind() {
	case domain.HoldsSingle:
		ref := domain.SliceRef{Source: l.ID}
		was, had := c.state.slices[ref]
		ch.take(ref, was, had, read.Single, use.now)
	case domain.HoldsGeoDat:
		feed.Holds = domain.GeoDatHolds(read.Bundle, read.Catalog)
		for _, ref := range refs {
			got, ok := read.Tags[ref.Slice]
			if !ok {
				continue
			}
			asked++
			was := c.state.slices[ref]
			if got.Failure != "" {
				failed = append(failed, got.Failure)
				ch.freeze(ref, was, got.Failure)
				continue
			}
			ch.take(ref, was, true, got.Snapshot, use.now)
		}
	case domain.HoldsProfile:
		feed.Holds = domain.ProfileHeld(read.Profile.Holds)
		for _, b := range domain.ProfileBuckets {
			ref := domain.SliceRef{Source: l.ID, Slice: b.Cell()}
			was, had := c.state.slices[ref]
			entries, held := read.Profile.Buckets[b]
			switch {
			case held:
				ch.take(ref, was, had, entries, use.now)
			case had && used[ref]:
				ch.freeze(ref, was, rulelist.FailMissingUpstream)
			case had:
				ch.deleted, ch.moved = append(ch.deleted, ref), true
			}
		}
	}
	changed := ch.moved || !feed.Holds.Equal(l.feedHolds())
	ch.list.MatchSource = ch.list.WithFeed(feed)
	switch {
	case len(failed) > 0 && len(failed) == asked:
		next = failedFetch(l.Fetch, failed[0], use.now)
	case len(failed) > 0:
		next.Outcome, next.ETag, next.LastModified = domain.OutcomePartial, "", ""
	case use.forced:
		next.ETag, next.LastModified = "", ""
	}
	if !changed && next.Outcome != domain.OutcomeFailed {
		next.UpdatedAt = l.Fetch.UpdatedAt
		if next.Outcome == domain.OutcomeOK {
			next.Outcome = domain.OutcomeUnchanged
		}
	}
	ch.list.Fetch = next
	return ch
}

// failedFetch is prev after a read the routing took nothing of. Its validators go, so the next read is
// of the body.
func failedFetch(prev domain.FeedFetch, code fetch.FailureCode, now time.Time) domain.FeedFetch {
	next := prev
	next.CheckedAt, next.Failure, next.Outcome, next.MissingTags, next.ETag, next.LastModified = now, string(code), domain.OutcomeFailed, nil, "", ""
	next.Failures, next.RetryAfter = fetch.Penalty(nil, prev.Failures, fetch.Floor(prev.RetryAfter, now), now)
	return next
}

// feedRequest is a refresh of l after gen of its commits: its bundle's every stored tag. One made for
// the body sends no validator, and neither does one while a slice of it isn't loaded: a 304 would say
// nothing of it.
func feedRequest(l listState, gen uint64, location domain.Secret, all map[domain.SliceRef]domain.Slice, forced bool) rulelist.SourceRequest {
	feed, _ := l.Feed()
	req := rulelist.SourceRequest{Basis: rulelist.SourceBasis{Source: l.ID, Revision: l.Revision, FetchGen: gen}, Location: location, Holds: feed.Holds.Kind(), State: l.Fetch}
	refs := slicesOf(all, l.ID)
	if kind, _, ok := feed.Holds.GeoDat(); ok {
		req.Bundle = kind
		for _, ref := range refs {
			req.Tags = append(req.Tags, ref.Slice)
		}
	}
	unloaded := slices.ContainsFunc(refs, func(ref domain.SliceRef) bool { return !all[ref].Loaded() })
	req.Conditional = !forced && !unloaded && l.Fetch.ETag+l.Fetch.LastModified != ""
	return req
}

// stageChange adds ch to s, and what makes it current once it commits. The slots whose rules stand for
// a slice ch moved are rerouted when reroute says so: an owner's change, not a host's.
func (c *controller) stageChange(s *stage, ch listChange, reroute bool) {
	tx := &s.tx
	if tx.Slices == nil {
		tx.Slices = map[domain.SliceRef]domain.Slice{}
	}
	tx.Lists = append(tx.Lists, ch.list)
	maps.Copy(tx.Slices, ch.slices)
	tx.DeletedSlices = append(tx.DeletedSlices, ch.deleted...)
	gen := c.fetchGens[ch.list.ID] + 1
	if reroute && ch.moved {
		c.reroute(s, c.world.slotsUsingList(ch.list.ID))
	}
	s.then(func() {
		c.state.lists[ch.list.ID] = ch.list
		c.fetchGens[ch.list.ID] = gen
		maps.Copy(c.state.slices, ch.slices)
		for _, ref := range ch.deleted {
			delete(c.state.slices, ref)
		}
		c.listQueue.Set(ch.list.ID, ch.list.due())
	})
}

// reroute bumps the routing operation of each slot, whose rules now match something else.
func (c *controller) reroute(s *stage, slots []domain.SlotID) {
	for _, id := range slots {
		row := c.state.slots[id]
		row.RoutingOp = c.routingOp(id, s.now)
		s.tx.Slots = append(s.tx.Slots, row)
		s.then(func() { c.state.slots[id] = row })
	}
}

// admitsChange says every saved route, matching the lists as ch leaves them, stays within the room.
func (c *controller) admitsChange(ch listChange) bool {
	lists := maps.Clone(c.state.lists)
	lists[ch.list.ID] = ch.list
	return c.withinBudget(c.world.routes, lists, ch.after(c.state.slices))
}

// listJob is one read the list worker makes, and whether the owner pressed for it, which a paused feed
// still takes.
type listJob struct {
	req     rulelist.SourceRequest
	pressed bool
}

type listResult struct {
	read    rulelist.SourceRead
	pressed bool
}

// startListFetches hands out the feeds that are due.
func (c *controller) startListFetches(now time.Time) {
	free := cap(c.listJobs) - len(c.listJobs)
	if free <= 0 {
		return
	}
	due, _ := c.listQueue.Next(now, free)
	for _, id := range due {
		l, ok := c.state.lists[id]
		f, feed := l.Feed()
		if !ok || !feed {
			c.listQueue.Finished(id)
			continue
		}
		pressed := c.pressed[id]
		delete(c.pressed, id)
		c.listJobs <- listJob{req: feedRequest(l, c.fetchGens[id], c.state.secrets[f.Location], c.state.slices, false), pressed: pressed}
	}
}

// wanFailure says a read failed for want of any answer, which a WAN outage explains. An answer the host
// gave, or a body read and refused, is the host's whatever the WAN did.
func wanFailure(r rulelist.SourceRead) bool {
	switch fetch.FailureCode(r.Next.Failure) {
	case fetch.FailTimeout, fetch.FailNetwork:
		return r.Outcome == fetch.FetchFailed
	}
	return false
}

// applyListRead commits one refresh: the feed's fetch state with every slice it moved, added or took
// away, in one commit, so a crash never keeps a validator whose body wasn't taken. A read of a feed
// deleted, edited, or another commit of which landed since is dropped, and the feed is read again at
// once; one a pause stopped is dropped unless the owner pressed for it. Slices the routing has no room
// for fail the read whole. A failure for want of an answer, while the WAN was down, leaves the state
// alone and tries again soon. It ends no flows: a list its host changed isn't the owner's change.
func (c *controller) applyListRead(ctx context.Context, res listResult) error {
	id := res.read.Basis.Source
	defer c.listQueue.Finished(id)
	now := c.now()
	l, ok := c.state.lists[id]
	f, feed := l.Feed()
	switch {
	case !ok || !feed:
		return nil
	case f.Paused && !res.pressed:
		return nil
	case l.Revision != res.read.Basis.Revision || c.fetchGens[id] != res.read.Basis.FetchGen:
		if !f.Paused {
			c.listQueue.Set(id, now)
		}
		return nil
	}
	if wanFailure(res.read) && !c.evidence.wan.upThroughout(c.listQueue.Since(id)) {
		if !f.Paused {
			c.listQueue.Set(id, now.Add(time.Minute))
		}
		return nil
	}
	ch := c.readInto(l, res.read, referenced(c.world.routes, c.state.lists), readUse{now: now})
	if !c.admitsChange(ch) {
		ch = unchangedList(l)
		ch.list.Fetch = failedFetch(l.Fetch, rulelist.FailBudgetExceeded, now)
	}
	s := &stage{now: now, next: c.world}
	c.stageChange(s, ch, false)
	if err := c.store.commit(ctx, s.tx); err != nil {
		return err
	}
	s.finish()
	c.publish(now)
	return nil
}

// ListTextInput carries pasted text with what the handler parsed of it, so a large paste can't stall the
// controller. A nil Parsed keeps the stored text.
type ListTextInput struct {
	Text   string
	Parsed *domain.EntrySet
}

// ListFeedInput is a feed's schedule and pause, and a new URL with the read of it made before the commit:
// what the URL holds for a new feed, and every stored slice of a feed's for one that changes it.
type ListFeedInput struct {
	URL          *fetch.CanonicalURL
	RefreshEvery time.Duration
	Paused       bool
	Read         *rulelist.SourceRead
}

// PutList creates a list when Expected is zero, and replaces one otherwise. Exactly one of Manual or
// Feed is set.
type PutList struct {
	Request  domain.RequestID
	Expected domain.IntentRevision
	ID       domain.MatchSourceID
	Name     string
	Manual   *ListTextInput
	Feed     *ListFeedInput
}

type DeleteList struct {
	Request  domain.RequestID
	Expected domain.IntentRevision
	ID       domain.MatchSourceID
}

// RefreshList reads a feed now, paused or not.
type RefreshList struct {
	Request domain.RequestID
	ID      domain.MatchSourceID
}

func (cmd PutList) request() domain.RequestID     { return cmd.Request }
func (cmd DeleteList) request() domain.RequestID  { return cmd.Request }
func (cmd RefreshList) request() domain.RequestID { return cmd.Request }

func (cmd PutList) digest() string {
	text := fmt.Sprintf("list %s %d %q", cmd.ID, cmd.Expected, cmd.Name)
	if m := cmd.Manual; m != nil {
		text += " manual " + m.Text
	}
	if f := cmd.Feed; f != nil {
		text += fmt.Sprintf(" feed %d %v", f.RefreshEvery, f.Paused)
		if f.URL != nil {
			text += " url " + f.URL.String()
		}
	}
	return text
}

func (cmd DeleteList) digest() string  { return fmt.Sprintf("dellist %s %d", cmd.ID, cmd.Expected) }
func (cmd RefreshList) digest() string { return fmt.Sprintf("refreshlist %s", cmd.ID) }

// perform stores a list. Pasted text that changes what a rule matches ends the flows of every slot with
// that rule. A new feed holds what its read found: one list, a bundle's catalog, or a profile's cells.
// A feed's new URL takes the read made of it, which every slice of the feed must take as it is.
func (cmd PutList) perform(c *controller, s *stage) error {
	current, exists := c.state.lists[cmd.ID]
	_, wasManual := current.Text()
	switch {
	case exists && cmd.Expected == 0:
		return stale(uint64(current.Revision))
	case !exists && cmd.Expected != 0:
		return listGone()
	case exists && domain.IntentRevision(current.Revision) != cmd.Expected:
		return stale(uint64(current.Revision))
	case strings.TrimSpace(cmd.Name) == "":
		return refuse(KindValidation, RefusedNoName, "A list needs a name.")
	case utf8.RuneCountInString(strings.TrimSpace(cmd.Name)) > domain.MaxNameLength:
		return refuse(KindValidation, RefusedNameTooLong, fmt.Sprintf("A name is at most %d characters.", domain.MaxNameLength))
	case (cmd.Manual == nil) == (cmd.Feed == nil):
		return refuse(KindValidation, RefusedMalformed, "A list is pasted text or a feed.")
	case exists && wasManual != (cmd.Manual != nil):
		return refuse(KindValidation, RefusedOriginFixed, "A list can't change between pasted text and a feed.")
	}
	if !exists {
		if err := validateID(string(cmd.ID), "list"); err != nil {
			return err
		}
	}
	if name := nameKey(cmd.Name); (!exists || nameKey(current.Name) != name) && c.listNameTaken(cmd.ID, name) {
		return refuse(KindValidation, RefusedNameTaken, "That name is already in use.")
	}
	revision := current.Revision + 1
	if !exists {
		revision = domain.MatchSourceRevision(c.state.retired[retiredListID(cmd.ID)]) + 1
	}
	name := strings.TrimSpace(cmd.Name)
	if cmd.Manual != nil {
		return c.putManual(s, cmd, current, exists, domain.ManualSource(cmd.ID, revision, name, ""))
	}
	return c.putFeed(s, cmd, current, exists, revision, name)
}

func (c *controller) putManual(s *stage, cmd PutList, current listState, exists bool, next domain.MatchSource) error {
	text, _ := current.Text()
	ref := domain.SliceRef{Source: cmd.ID}
	ch := unchangedList(listState{MatchSource: next.WithText(text)})
	switch {
	case cmd.Manual.Parsed != nil:
		ch.list.MatchSource = next.WithText(cmd.Manual.Text)
		was, had := c.state.slices[ref]
		ch.take(ref, was, had, *cmd.Manual.Parsed, s.now)
	case !exists:
		return refuse(KindValidation, RefusedNoText, "A new list needs text.")
	}
	if ch.moved && !c.admitsChange(ch) {
		return overBudget()
	}
	c.stageChange(s, ch, true)
	return nil
}

func (c *controller) putFeed(s *stage, cmd PutList, current listState, exists bool, revision domain.MatchSourceRevision, name string) error {
	in := *cmd.Feed
	was, _ := current.Feed()
	next := was
	next.RefreshEvery, next.Paused = in.RefreshEvery, in.Paused
	if !exists {
		if in.URL == nil || in.Read == nil {
			return refuse(KindValidation, RefusedNoURL, "A new feed needs a URL.")
		}
		next.Location = feedRef(cmd.ID)
	}
	rotated := in.URL != nil && (!exists || domain.URLDigest(in.URL.Digest()) != was.URLDigest)
	if !rotated {
		ch := unchangedList(listState{MatchSource: domain.FeedSource(cmd.ID, revision, name, next), Fetch: current.Fetch})
		c.stageChange(s, ch, false)
		return nil
	}
	digest := domain.URLDigest(in.URL.Digest())
	if err := c.duplicateURL(cmd.ID, digest); err != nil {
		return err
	}
	read := in.Read
	switch {
	case read == nil || exists && read.Basis.Revision != current.Revision:
		return stale(uint64(current.Revision))
	case read.Outcome != fetch.Updated:
		return fetchRefusal(fetch.FailureCode(read.Next.Failure), read.Next.MissingTags)
	case exists && read.Holds != was.Holds.Kind():
		return fetchRefusal(rulelist.FailFormatChanged, nil)
	}
	next.URLDigest = digest
	if !exists {
		switch read.Holds {
		case domain.HoldsSingle:
			next.Holds = domain.SingleHolds()
		case domain.HoldsGeoDat:
			if len(read.Catalog) > domain.MaxCatalog {
				return fetchRefusal(fetch.FailTooManyEntries, nil)
			}
			next.Holds = domain.GeoDatHolds(read.Bundle, read.Catalog)
		case domain.HoldsProfile:
			next.Holds = domain.ProfileHeld(read.Profile.Holds)
			if len(read.Profile.Buckets) == 0 {
				return refuse(KindValidation, RefusedNoEntries, "The routing profile holds no bucket with entries.")
			}
		}
	}
	l := listState{MatchSource: domain.FeedSource(cmd.ID, revision, name, next), Fetch: current.Fetch}
	used := referenced(c.world.routes, c.state.lists)
	ch := c.readInto(l, *read, used, readUse{now: s.now, forced: exists})
	if exists {
		if kind, _, ok := was.Holds.GeoDat(); ok {
			if got, _, _ := ch.list.feedHolds().GeoDat(); got != kind {
				return fetchRefusal(rulelist.FailFormatChanged, nil)
			}
		}
		for _, ref := range slicesOf(c.state.slices, cmd.ID) {
			after, kept := ch.slice(ref, c.state.slices)
			before := c.state.slices[ref]
			switch {
			case !kept || after.Failure == "" || after.Failure == before.Failure:
			case after.Failure == string(rulelist.FailMissingUpstream):
				return refuse(KindValidation, RefusedBucketRemoved, fmt.Sprintf("The new URL's profile has no %s, which a route matches.", ref.Slice))
			default:
				return fetchRefusal(fetch.FailureCode(after.Failure), []string{ref.Slice})
			}
		}
		if !c.admitsChange(ch) {
			return overBudget()
		}
	}
	c.stageChange(s, ch, true)
	s.tx.Secrets = map[domain.SecretRef]domain.Secret{next.Location: domain.NewSecret(in.URL.String())}
	s.tx.OwesErase = exists
	s.then(func() { c.state.secrets[next.Location] = s.tx.Secrets[next.Location] })
	return nil
}

// fitName trims name and bounds it to at most max runes.
func fitName(name string, max int) string {
	r := []rune(strings.TrimSpace(name))
	if len(r) <= max {
		return string(r)
	}
	return strings.TrimSpace(string(r[:max]))
}

// freeName is base, or base with the first number that frees it, within domain.MaxNameLength, and takes it.
func freeName(base string, taken map[string]bool) string {
	base = fitName(base, domain.MaxNameLength)
	name := base
	for n := 2; taken[nameKey(name)]; n++ {
		suffix := fmt.Sprintf(" (%d)", n)
		name = fitName(base, domain.MaxNameLength-len(suffix)) + suffix
	}
	taken[nameKey(name)] = true
	return name
}

// listNameTaken says another list than id has the name a key stands for.
func (c *controller) listNameTaken(id domain.MatchSourceID, key string) bool {
	for other, l := range c.state.lists {
		if other != id && nameKey(l.Name) == key {
			return true
		}
	}
	return false
}

// duplicateURL refuses a URL another feed than self has, naming it.
func (c *controller) duplicateURL(self domain.MatchSourceID, digest domain.URLDigest) error {
	for _, id := range slices.Sorted(maps.Keys(c.state.lists)) {
		l := c.state.lists[id]
		if f, ok := l.Feed(); ok && id != self && f.URLDigest == digest {
			return &CommandError{Kind: KindConflict, Reason: RefusedDuplicateURL, Message: fmt.Sprintf("%s already reads that URL.", l.Name),
				ExistingSource: &ExistingSource{ID: id, Name: l.Name}}
		}
	}
	return nil
}

// perform deletes a list no route refers to, with its slices and a feed's URL.
func (cmd DeleteList) perform(c *controller, s *stage) error {
	l, exists := c.state.lists[cmd.ID]
	switch {
	case !exists:
		return listGone()
	case cmd.Expected != 0 && domain.IntentRevision(l.Revision) != cmd.Expected:
		return stale(uint64(l.Revision))
	}
	if used := c.world.listUsedBy(cmd.ID); len(used) > 0 {
		return c.refuseReferenced("This list", used, "Remove it from their rules first.")
	}
	refs := slicesOf(c.state.slices, cmd.ID)
	key := retiredListID(cmd.ID)
	s.tx.Retired = map[string]uint64{key: uint64(l.Revision)}
	s.tx.DeletedLists = []domain.MatchSourceID{cmd.ID}
	f, feed := l.Feed()
	if feed {
		s.tx.DeletedSecrets, s.tx.OwesErase = []domain.SecretRef{f.Location}, true
	}
	s.then(func() {
		c.state.retired[key] = uint64(l.Revision)
		delete(c.state.lists, cmd.ID)
		for _, ref := range refs {
			delete(c.state.slices, ref)
		}
		if feed {
			delete(c.state.secrets, f.Location)
		}
		delete(c.pressed, cmd.ID)
		delete(c.fetchGens, cmd.ID)
		c.listQueue.Remove(cmd.ID)
	})
	return nil
}

func (cmd RefreshList) perform(c *controller, s *stage) error {
	l, ok := c.state.lists[cmd.ID]
	if _, feed := l.Feed(); !ok || !feed {
		return listGone()
	}
	s.then(func() {
		c.pressed[cmd.ID] = true
		c.listQueue.Set(cmd.ID, l.manualDue(s.now))
	})
	return nil
}

func (cmd PutList) answer(c *controller, s *stage) (int, any) {
	l := s.tx.Lists[0]
	location, staged := s.tx.Secrets[feedRef(l.ID)]
	if !staged {
		location = c.state.secrets[feedRef(l.ID)]
	}
	all := maps.Clone(c.state.slices)
	maps.Copy(all, s.tx.Slices)
	for _, ref := range s.tx.DeletedSlices {
		delete(all, ref)
	}
	view := listView(l, location, nil, all, s.next)
	if _, feed := l.Feed(); feed {
		// The answer is kept as the key's receipt, and a VPN subscription later added on the URL's host
		// would hide its path from the view but not from the receipt, so the answer shows the host alone.
		view.Address, view.HasHidden = hostAddress(location)
	}
	return http.StatusOK, view
}

func (cmd DeleteList) answer(*controller, *stage) (int, any) { return answered() }
func (cmd RefreshList) answer(*controller, *stage) (int, any) {
	return http.StatusAccepted, struct{}{}
}
