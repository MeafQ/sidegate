package daemon

import (
	"context"
	"fmt"
	"maps"
	"net/http"
	"reflect"
	"slices"
	"strings"
	"time"

	"sidegate/internal/catalogue"
	"sidegate/internal/domain"
	"sidegate/internal/rulelist"
)

// ruleSourceState is one rule source: what the owner wrote, and its fetches.
type ruleSourceState struct {
	domain.RuleSource
	Fetch domain.RuleSourceFetchState
}

// due is when the source is next fetched.
func (src ruleSourceState) due() time.Time { return rulelist.Due(src.RuleSource, src.Fetch) }

// manualDue is the earliest a refresh the owner asked for may start: now, unless the host's Retry-After
// is later.
func (src ruleSourceState) manualDue(now time.Time) time.Time {
	return latest(now, src.Fetch.RetryAfter)
}

// ruleListState is one list: what the owner wrote, and what was last accepted of it. Rules match the
// snapshot, so a list whose source fails or is read keeps matching what it did. State is nil for a
// pasted list.
type ruleListState struct {
	domain.RuleList
	Snapshot domain.RuleListSnapshot
	State    *domain.RuleListState
}

// pick is what the list picks of its source, and false for a pasted one.
func (l ruleListState) pick() (domain.FromRuleSource, bool) { return l.Origin.From() }

func retiredRuleSource(id domain.RuleSourceID) string { return "rule-source/" + string(id) }

// ruleSourceRef is where a source's URL is stored. A new URL replaces the value under the same ref.
func ruleSourceRef(id domain.RuleSourceID) domain.SecretRef {
	return domain.SecretRef("rule-source/" + string(id) + "/url")
}

func newRuleListID() domain.RuleListID     { return domain.RuleListID(newID()) }
func newRuleSourceID() domain.RuleSourceID { return domain.RuleSourceID(newID()) }

// childrenOf is every list picked of source, in ID order.
func childrenOf(lists map[domain.RuleListID]ruleListState, source domain.RuleSourceID) []ruleListState {
	var out []ruleListState
	for _, id := range slices.Sorted(maps.Keys(lists)) {
		if from, ok := lists[id].pick(); ok && from.SourceID == source {
			out = append(out, lists[id])
		}
	}
	return out
}

// membersOf is what a read asks of a source's lists, each at its revision, so a read made for other
// lists is dropped, and so is one made before a list was edited away and back.
func membersOf(children []ruleListState) string {
	var b strings.Builder
	for _, l := range slices.SortedFunc(slices.Values(children), func(a, b ruleListState) int { return strings.Compare(string(a.ID), string(b.ID)) }) {
		from, _ := l.pick()
		fmt.Fprintf(&b, "%s@%d=%s:%s:%s;", l.ID, l.Revision, from.Pick.Kind(), strings.Join(from.Pick.Tags(), ","), from.Pick.Bucket())
	}
	return b.String()
}

// sourceRequest is a read of src for children, after gen of its commits. One made for the body sends no
// validator, and neither does one while a list has nothing accepted yet: a 304 would say nothing of it.
func sourceRequest(src ruleSourceState, gen uint64, location domain.Secret, children []ruleListState, forced bool) rulelist.SourceRequest {
	req := rulelist.SourceRequest{Basis: rulelist.SourceBasis{Source: src.ID, Revision: src.Revision, Members: membersOf(children), FetchGen: gen},
		Location: location, Shape: src.Holds.Shape(), State: src.Fetch}
	if kind, ok := src.Holds.Bundle(); ok {
		req.Bundle, req.Picks = kind, map[domain.RuleListID][]string{}
		for _, l := range children {
			from, _ := l.pick()
			req.Picks[l.ID] = from.Pick.Tags()
		}
	}
	unread := slices.ContainsFunc(children, func(l ruleListState) bool { return l.Snapshot.Digest == "" })
	req.Conditional = !forced && !unread && src.Fetch.ETag+src.Fetch.LastModified != ""
	return req
}

// sourceChange is what one read or one owner write makes of a source and its lists: the source as it
// then stands, each list it writes, those it deletes, and those whose entries moved.
type sourceChange struct {
	source  ruleSourceState
	lists   map[domain.RuleListID]ruleListState
	deleted []ruleListState
	moved   []domain.RuleListID
}

func unchangedSource(src ruleSourceState) sourceChange {
	return sourceChange{source: src, lists: map[domain.RuleListID]ruleListState{}}
}

// list is id as the change leaves it, and false for one it deletes or never knew.
func (ch sourceChange) list(id domain.RuleListID, c *controller) (ruleListState, bool) {
	if l, ok := ch.lists[id]; ok {
		return l, true
	}
	if slices.ContainsFunc(ch.deleted, func(l ruleListState) bool { return l.ID == id }) {
		return ruleListState{}, false
	}
	l, ok := c.state.lists[id]
	return l, ok
}

// take gives l snap and clears what its last read said was wrong.
func (ch *sourceChange) take(l ruleListState, snap domain.RuleListSnapshot, now time.Time) {
	next, state := l, domain.RuleListState{}
	if l.State != nil {
		state = *l.State
	}
	if snap.Digest != l.Snapshot.Digest || snap.Skipped != l.Snapshot.Skipped {
		next.Snapshot, state.UpdatedAt = snap, now
	}
	if snap.Digest != l.Snapshot.Digest {
		ch.moved = append(ch.moved, l.ID)
	}
	state.Failure, state.MissingTags, state.RemovedUpstream = "", nil, false
	next.State = &state
	if !sameList(l, next) {
		ch.lists[l.ID] = next
	}
}

// freeze keeps l's snapshot, saying why the read gave it nothing.
func (ch *sourceChange) freeze(l ruleListState, failure catalogue.FailureCode, missing []string, removed bool) {
	next, state := l, domain.RuleListState{}
	if l.State != nil {
		state = *l.State
	}
	state.Failure, state.MissingTags, state.RemovedUpstream = string(failure), missing, removed
	next.State = &state
	if !sameList(l, next) {
		ch.lists[l.ID] = next
	}
}

func sameList(a, b ruleListState) bool {
	return a.Snapshot.Digest == b.Snapshot.Digest && a.Snapshot.Skipped == b.Snapshot.Skipped && a.Name == b.Name && a.AutoNamed == b.AutoNamed && a.Revision == b.Revision &&
		reflect.DeepEqual(a.State, b.State) && reflect.DeepEqual(a.Origin, b.Origin)
}

// readUse is how a read is taken. making says it makes the source, so the lists it adds are no news.
// forced says it was made for the body, whose validators say nothing of what the lists held before.
type readUse struct {
	now    time.Time
	making bool
	forced bool
}

// readInto is what read makes of src and children. A failed read and a 304 move the source's fetch
// state alone. A single list takes the body. Each of a bundle's lists takes its tags or keeps what it
// held, saying why: the source then reads partial, or failed when none took, and keeps no validator, so
// the next read is of the body. A profile's buckets each move the list of them, a new one adds a list,
// and one gone takes its list away, but a list a split route matches stays as it was, removed upstream,
// until the bucket is back or the list's last rule goes.
func (c *controller) readInto(src ruleSourceState, children []ruleListState, read rulelist.SourceRead, use readUse) sourceChange {
	ch := unchangedSource(src)
	if read.Outcome != catalogue.Updated {
		ch.source.Fetch = read.Next
		return ch
	}
	next := read.Next
	var failed []catalogue.FailureCode
	created := false
	switch src.Holds.Shape() {
	case domain.ShapeSingle:
		for _, l := range children {
			ch.take(l, read.Single, use.now)
		}
	case domain.ShapeBundle:
		ch.source.Holds = domain.BundleHolds(read.Bundle)
		for _, l := range children {
			got, ok := read.Lists[l.ID]
			if !ok {
				got.Failure = catalogue.FailUnknownFormat
			}
			switch {
			case got.Failure != "":
				failed = append(failed, got.Failure)
				ch.freeze(l, got.Failure, got.Missing, false)
			default:
				ch.take(l, got.Snapshot, use.now)
			}
		}
	case domain.ShapeProfile:
		created = c.profileInto(&ch, src, children, *read.Profile, use)
		ch.source.Holds = domain.ProfileHeld(read.Profile.Holds)
	}
	changed := len(ch.moved) > 0 || len(ch.deleted) > 0 || created || ch.source.Holds != src.Holds
	switch {
	case len(failed) > 0 && len(failed) == len(children):
		next = failedFetch(src.Fetch, failed[0], use.now)
	case len(failed) > 0:
		next.Outcome, next.ETag, next.LastModified = domain.OutcomePartial, "", ""
	case use.forced:
		next.ETag, next.LastModified = "", ""
	}
	if !changed && next.Outcome != domain.OutcomeFailed {
		next.UpdatedAt = src.Fetch.UpdatedAt
		if next.Outcome == domain.OutcomeOK {
			next.Outcome = domain.OutcomeUnchanged
		}
	}
	ch.source.Fetch = next
	return ch
}

// profileInto moves each of a profile's lists to what read says of its bucket, and says whether it
// added one.
func (c *controller) profileInto(ch *sourceChange, src ruleSourceState, children []ruleListState, read rulelist.ProfileRead, use readUse) bool {
	byBucket := map[domain.ProfileBucket]ruleListState{}
	for _, l := range children {
		from, _ := l.pick()
		byBucket[from.Pick.Bucket()] = l
	}
	taken := c.listNames(nil)
	created := false
	for _, b := range domain.ProfileBuckets {
		snap, held := read.Buckets[b]
		l, had := byBucket[b]
		switch {
		case held && had:
			ch.take(l, snap, use.now)
		case held:
			id := newRuleListID()
			name := freeName(profileListName(src.Name, b), taken)
			state := &domain.RuleListState{UpdatedAt: use.now}
			if !use.making {
				state.AddedAt = use.now
			}
			ch.lists[id] = ruleListState{RuleList: domain.RuleList{ID: id, Revision: domain.RuleListRevision(c.state.retired[retiredList(id)]) + 1, Name: name, AutoNamed: true,
				Origin: domain.FromSource(domain.FromRuleSource{SourceID: src.ID, Pick: domain.BucketPick(b)})}, Snapshot: snap, State: state}
			created = true
		case had && len(c.world.listUsedBy(l.ID)) > 0:
			ch.freeze(l, "", nil, true)
		case had:
			ch.deleted = append(ch.deleted, l)
		}
	}
	return created
}

// profileListName is the name a profile gives the list of a bucket.
func profileListName(source string, b domain.ProfileBucket) string {
	return strings.TrimSpace(source) + " · " + b.Label()
}

// freeName is base, or base with the first number that frees it, and takes it.
func freeName(base string, taken map[string]bool) string {
	name := base
	for n := 2; taken[nameKey(name)]; n++ {
		name = fmt.Sprintf("%s (%d)", base, n)
	}
	taken[nameKey(name)] = true
	return name
}

// listNames is the name of every list, as nameKey has it, but those of except.
func (c *controller) listNames(except map[domain.RuleListID]bool) map[string]bool {
	out := map[string]bool{}
	for id, l := range c.state.lists {
		if !except[id] {
			out[nameKey(l.Name)] = true
		}
	}
	return out
}

// failedFetch is prev after a read the routing took nothing of. Its validators go, so the next read is
// of the body.
func failedFetch(prev domain.RuleSourceFetchState, code catalogue.FailureCode, now time.Time) domain.RuleSourceFetchState {
	next := prev
	next.CheckedAt, next.Failure, next.Outcome, next.MissingTags, next.ETag, next.LastModified = now, string(code), domain.OutcomeFailed, nil, "", ""
	next.Failures, next.RetryAfter = catalogue.Penalty(nil, prev.Failures, catalogue.Floor(prev.RetryAfter, now), now)
	return next
}

// admitsChange says every list, as ch leaves them, stays within the room they share.
func (c *controller) admitsChange(chs ...sourceChange) bool {
	next := map[domain.RuleListID]domain.RuleListSnapshot{}
	for id, l := range c.state.lists {
		next[id] = l.Snapshot
	}
	for _, ch := range chs {
		for _, l := range ch.deleted {
			delete(next, l.ID)
		}
		for id, l := range ch.lists {
			next[id] = l.Snapshot
		}
	}
	return withinBudget(next)
}

// stageChange adds ch to s, and what makes it current once it commits. The slots whose rules match a
// list ch moved are rerouted when reroute says so: an owner's change, not a host's.
func (c *controller) stageChange(s *stage, ch sourceChange, reroute bool) {
	tx := &s.tx
	if tx.ListSnapshots == nil {
		tx.ListSnapshots = map[domain.RuleListID]domain.RuleListSnapshot{}
	}
	if tx.ListStates == nil {
		tx.ListStates = map[domain.RuleListID]domain.RuleListState{}
	}
	if tx.Retired == nil {
		tx.Retired = map[string]uint64{}
	}
	tx.RuleSources = append(tx.RuleSources, ch.source)
	gen := c.fetchGens[ch.source.ID] + 1
	for _, id := range slices.Sorted(maps.Keys(ch.lists)) {
		l := ch.lists[id]
		tx.RuleLists = append(tx.RuleLists, l.RuleList)
		if old, ok := c.state.lists[id]; !ok || old.Snapshot.Digest != l.Snapshot.Digest || old.Snapshot.Skipped != l.Snapshot.Skipped {
			tx.ListSnapshots[id] = l.Snapshot
		}
		if l.State != nil {
			tx.ListStates[id] = *l.State
		}
	}
	for _, l := range ch.deleted {
		tx.DeletedLists = append(tx.DeletedLists, l.ID)
		tx.Retired[retiredList(l.ID)] = uint64(l.Revision)
	}
	if reroute {
		var slots []domain.SlotID
		for _, id := range ch.moved {
			slots = append(slots, c.world.slotsUsingList(id)...)
		}
		slices.Sort(slots)
		c.reroute(s, slices.Compact(slots))
	}
	s.then(func() {
		c.state.ruleSources[ch.source.ID] = ch.source
		c.fetchGens[ch.source.ID] = gen
		for id, l := range ch.lists {
			c.state.lists[id] = l
		}
		for _, l := range ch.deleted {
			c.state.retired[retiredList(l.ID)] = uint64(l.Revision)
			delete(c.state.lists, l.ID)
		}
		c.ruleQueue.Set(ch.source.ID, ch.source.due())
	})
}

// sourceJob is one read the rule-source worker makes, and whether the owner pressed for it, which a
// paused source still takes.
type sourceJob struct {
	req     rulelist.SourceRequest
	pressed bool
}

type sourceResult struct {
	read    rulelist.SourceRead
	pressed bool
}

// startSourceFetches hands out the rule sources that are due.
func (c *controller) startSourceFetches(now time.Time) {
	free := cap(c.sourceJobs) - len(c.sourceJobs)
	if free <= 0 {
		return
	}
	due, _ := c.ruleQueue.Next(now, free)
	for _, id := range due {
		src, ok := c.state.ruleSources[id]
		if !ok {
			c.ruleQueue.Finished(id)
			continue
		}
		pressed := c.pressed[id]
		delete(c.pressed, id)
		c.sourceJobs <- sourceJob{req: sourceRequest(src, c.fetchGens[id], c.state.secrets[src.Location], childrenOf(c.state.lists, id), false), pressed: pressed}
	}
}

// wanFailure says a read failed for want of any answer, which a WAN outage explains. An answer the host
// gave, or a body read and refused, is the host's whatever the WAN did.
func wanFailure(r rulelist.SourceRead) bool {
	switch catalogue.FailureCode(r.Next.Failure) {
	case catalogue.FailTimeout, catalogue.FailNetwork:
		return r.Outcome == catalogue.FetchFailed
	}
	return false
}

// applySourceRead commits one read: the source's fetch state with every list it moved, added or took
// away, in one commit, so a crash never keeps a validator whose body wasn't taken. A read of a source
// deleted, edited, of other lists, or of lists another commit moved since is dropped, and the source is
// read again at once; one a pause stopped is dropped unless the owner pressed for it. Lists the routing
// has no room for fail the read whole. A failure for want of an answer, while the WAN was down, leaves
// the state alone and tries again soon, as a source's does. It ends no flows: a list its host changed
// isn't the owner's change.
func (c *controller) applySourceRead(ctx context.Context, res sourceResult) error {
	id := res.read.Basis.Source
	defer c.ruleQueue.Finished(id)
	now := c.now()
	src, ok := c.state.ruleSources[id]
	children := childrenOf(c.state.lists, id)
	switch {
	case !ok:
		return nil
	case src.Paused && !res.pressed:
		return nil
	case src.Revision != res.read.Basis.Revision || membersOf(children) != res.read.Basis.Members || c.fetchGens[id] != res.read.Basis.FetchGen:
		if !src.Paused {
			c.ruleQueue.Set(id, now)
		}
		return nil
	}
	if wanFailure(res.read) && !c.evidence.wan.upThroughout(c.ruleQueue.Since(id)) {
		if !src.Paused {
			c.ruleQueue.Set(id, now.Add(time.Minute))
		}
		return nil
	}
	ch := c.readInto(src, children, res.read, readUse{now: now})
	if !c.admitsChange(ch) {
		ch = unchangedSource(src)
		ch.source.Fetch = failedFetch(src.Fetch, catalogue.FailBudgetExceeded, now)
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

// The room every list's snapshot shares, beside rulelist.MaxEntries for each: entries, and the bytes
// they take as the core is given them.
const (
	MaxTotalRuleEntries = 500_000
	MaxTotalRuleBytes   = 32 << 20
)

// withinBudget says snapshots, every list's as they would stand, stay within the room they share.
func withinBudget(snapshots map[domain.RuleListID]domain.RuleListSnapshot) bool {
	entries, bytes := 0, 0
	for _, s := range snapshots {
		e, b := snapshotSize(s)
		entries, bytes = entries+e, bytes+b
	}
	return entries <= MaxTotalRuleEntries && bytes <= MaxTotalRuleBytes
}

// snapshotSize is a snapshot's entries and their bytes, one line each.
func snapshotSize(s domain.RuleListSnapshot) (entries, bytes int) {
	for _, e := range s.Domains {
		bytes += len(e) + 1
	}
	for _, e := range s.IPs {
		bytes += len(e) + 1
	}
	return len(s.Domains) + len(s.IPs), bytes
}

func overBudget() error {
	return refuse(KindValidation, RefusedBudgetExceeded, "The rule lists together would hold more than the gateway has room for.")
}

func ruleSourceGone() error {
	return refuse(KindNotFound, RefusedRuleSourceGone, "That rule source is gone.")
}

// readRefused is the refusal of a read a write needed and didn't get.
func readRefused(code catalogue.FailureCode, missing []string) error {
	return fetchRefusal(code, missing)
}

// readShape is what an accepted read found the URL holds.
func readShape(read rulelist.SourceRead) domain.SourceShape {
	switch {
	case read.Profile != nil:
		return domain.ShapeProfile
	case read.Bundle != "":
		return domain.ShapeBundle
	}
	return domain.ShapeSingle
}

// SourceInitial is what a new source is made with: its shape, and the list a single source or a bundle
// starts with, a bundle's with its name and tags. A profile's lists are its buckets.
type SourceInitial struct {
	Shape    domain.SourceShape
	ListID   domain.RuleListID
	ListName string
	Tags     []string
}

// CreateRuleSource makes a source and its first lists of one read made before the commit.
type CreateRuleSource struct {
	Request      domain.RequestID
	ID           domain.RuleSourceID
	Name         string
	URL          catalogue.CanonicalURL
	RefreshEvery time.Duration
	Paused       bool
	Initial      SourceInitial
	Read         rulelist.SourceRead
}

// PutRuleSource changes a source: its name, schedule, pause, or URL. A new URL comes with a read of it
// made before the commit for the source's lists as they are.
type PutRuleSource struct {
	Request      domain.RequestID
	Expected     domain.IntentRevision
	ID           domain.RuleSourceID
	Name         string
	URL          *catalogue.CanonicalURL
	RefreshEvery time.Duration
	Paused       bool
	Read         *rulelist.SourceRead
}

type DeleteRuleSource struct {
	Request  domain.RequestID
	Expected domain.IntentRevision
	ID       domain.RuleSourceID
}

// RefreshRuleSource reads a source now, paused or not.
type RefreshRuleSource struct {
	Request domain.RequestID
	ID      domain.RuleSourceID
}

func (cmd CreateRuleSource) request() domain.RequestID  { return cmd.Request }
func (cmd PutRuleSource) request() domain.RequestID     { return cmd.Request }
func (cmd DeleteRuleSource) request() domain.RequestID  { return cmd.Request }
func (cmd RefreshRuleSource) request() domain.RequestID { return cmd.Request }

func (cmd CreateRuleSource) digest() string {
	return fmt.Sprintf("newsource %s %q %s %d %v %s %s %q %s", cmd.ID, cmd.Name, cmd.URL.String(), cmd.RefreshEvery, cmd.Paused,
		cmd.Initial.Shape, cmd.Initial.ListID, cmd.Initial.ListName, strings.Join(cmd.Initial.Tags, ","))
}

func (cmd PutRuleSource) digest() string {
	text := fmt.Sprintf("source %s %d %q %d %v", cmd.ID, cmd.Expected, cmd.Name, cmd.RefreshEvery, cmd.Paused)
	if cmd.URL != nil {
		text += " url " + cmd.URL.String()
	}
	return text
}

func (cmd DeleteRuleSource) digest() string {
	return fmt.Sprintf("delsource %s %d", cmd.ID, cmd.Expected)
}
func (cmd RefreshRuleSource) digest() string { return fmt.Sprintf("refreshsource %s", cmd.ID) }

// perform makes the source, its URL's secret, and its lists, each with what the read gave it. A list
// the read gave nothing refuses the write, as does a profile that holds no bucket, a URL another source
// has, and lists the routing has no room for.
func (cmd CreateRuleSource) perform(c *controller, s *stage) error {
	if err := validateID(string(cmd.ID), "rule source"); err != nil {
		return err
	}
	if _, exists := c.state.ruleSources[cmd.ID]; exists {
		return refuse(KindValidation, RefusedMalformed, "That rule source is there already.")
	}
	if strings.TrimSpace(cmd.Name) == "" {
		return refuse(KindValidation, RefusedNoName, "A rule source needs a name.")
	}
	digest := domain.URLDigest(cmd.URL.Digest())
	if err := c.duplicateURL("", digest); err != nil {
		return err
	}
	if cmd.Read.Outcome != catalogue.Updated {
		return readRefused(catalogue.FailureCode(cmd.Read.Next.Failure), cmd.Read.Next.MissingTags)
	}
	src := ruleSourceState{RuleSource: domain.RuleSource{ID: cmd.ID, Revision: domain.RuleSourceRevision(c.state.retired[retiredRuleSource(cmd.ID)]) + 1,
		Name: strings.TrimSpace(cmd.Name), Location: ruleSourceRef(cmd.ID), URLDigest: digest, RefreshEvery: cmd.RefreshEvery, Paused: cmd.Paused}}
	var children []ruleListState
	first := func(name string, pick domain.RuleListPick) error {
		if strings.TrimSpace(name) == "" {
			return refuse(KindValidation, RefusedNoName, "A rule list needs a name.")
		}
		if c.listNames(nil)[nameKey(name)] {
			return refuse(KindValidation, RefusedNameTaken, "That name is already in use.")
		}
		if err := validateID(string(cmd.Initial.ListID), "rule list"); err != nil {
			return err
		}
		if _, exists := c.state.lists[cmd.Initial.ListID]; exists {
			return refuse(KindValidation, RefusedMalformed, "That rule list is there already.")
		}
		children = []ruleListState{{RuleList: domain.RuleList{ID: cmd.Initial.ListID, Revision: domain.RuleListRevision(c.state.retired[retiredList(cmd.Initial.ListID)]) + 1,
			Name: strings.TrimSpace(name), Origin: domain.FromSource(domain.FromRuleSource{SourceID: cmd.ID, Pick: pick})}}}
		return nil
	}
	switch cmd.Initial.Shape {
	case domain.ShapeSingle:
		src.Holds = domain.SingleHolds()
		if err := first(cmd.Name, domain.WholePick()); err != nil {
			return err
		}
	case domain.ShapeBundle:
		src.Holds = domain.BundleHolds(cmd.Read.Bundle)
		pick, err := domain.TagsPick(cmd.Initial.Tags)
		if err != nil {
			return refuse(KindValidation, RefusedBadSelection, sentence(err))
		}
		if err := first(cmd.Initial.ListName, pick); err != nil {
			return err
		}
	case domain.ShapeProfile:
		if cmd.Read.Profile == nil {
			return readRefused(catalogue.FailFormatChanged, nil)
		}
		src.Holds = domain.ProfileHeld(cmd.Read.Profile.Holds)
	default:
		return refuse(KindValidation, RefusedMalformed, "A rule source holds one list, a bundle, or a routing profile.")
	}
	if src.Holds.Shape() != readShape(cmd.Read) {
		return readRefused(catalogue.FailFormatChanged, nil)
	}
	ch := c.readInto(src, children, cmd.Read, readUse{now: s.now, making: true})
	for _, l := range children {
		if made := ch.lists[l.ID]; made.State == nil || made.State.Failure != "" {
			return readRefused(catalogue.FailureCode(made.State.Failure), made.State.MissingTags)
		}
	}
	if len(ch.lists) == 0 {
		return refuse(KindValidation, RefusedNoEntries, "The routing profile holds no bucket with entries.")
	}
	if !c.admitsChange(ch) {
		return overBudget()
	}
	c.stageChange(s, ch, false)
	s.tx.Secrets = map[domain.SecretRef]domain.Secret{src.Location: domain.NewSecret(cmd.URL.String())}
	s.then(func() { c.state.secrets[src.Location] = s.tx.Secrets[src.Location] })
	return nil
}

// duplicateURL refuses a URL another source than self has, naming it.
func (c *controller) duplicateURL(self domain.RuleSourceID, digest domain.URLDigest) error {
	for _, id := range slices.Sorted(maps.Keys(c.state.ruleSources)) {
		if src := c.state.ruleSources[id]; id != self && src.URLDigest == digest {
			return &CommandError{Kind: KindConflict, Reason: RefusedDuplicateURL, Message: fmt.Sprintf("%s already reads that URL.", src.Name),
				ExistingSource: &ExistingSource{ID: id, Name: src.Name}}
		}
	}
	return nil
}

// perform changes what the owner wrote of a source. A single source's list is named as the source is.
// A profile's lists still named after the source follow its new name. A new URL takes the read made of
// it, which every list of the source must take as it is: none is newly left as it was.
func (cmd PutRuleSource) perform(c *controller, s *stage) error {
	src, exists := c.state.ruleSources[cmd.ID]
	switch {
	case !exists:
		return ruleSourceGone()
	case domain.IntentRevision(src.Revision) != cmd.Expected:
		return stale(uint64(src.Revision))
	case strings.TrimSpace(cmd.Name) == "":
		return refuse(KindValidation, RefusedNoName, "A rule source needs a name.")
	}
	children := childrenOf(c.state.lists, cmd.ID)
	next := src
	next.Revision, next.Name, next.RefreshEvery, next.Paused = src.Revision+1, strings.TrimSpace(cmd.Name), cmd.RefreshEvery, cmd.Paused
	ch := unchangedSource(next)
	rotated := cmd.URL != nil && domain.URLDigest(cmd.URL.Digest()) != src.URLDigest
	if rotated {
		digest := domain.URLDigest(cmd.URL.Digest())
		if err := c.duplicateURL(cmd.ID, digest); err != nil {
			return err
		}
		switch read := cmd.Read; {
		case read == nil || read.Basis.Revision != src.Revision || read.Basis.Members != membersOf(children):
			return stale(uint64(src.Revision))
		case read.Outcome != catalogue.Updated:
			return readRefused(catalogue.FailureCode(read.Next.Failure), read.Next.MissingTags)
		}
		ch = c.readInto(next, children, *cmd.Read, readUse{now: s.now, forced: true})
		ch.source.Revision, ch.source.URLDigest = next.Revision, digest
		if kind, ok := src.Holds.Bundle(); ok {
			if got, _ := ch.source.Holds.Bundle(); got != kind {
				return readRefused(catalogue.FailFormatChanged, nil)
			}
		}
		for _, l := range children {
			after, kept := ch.list(l.ID, c)
			if kept && after.State != nil && (after.State.Failure != "" || after.State.RemovedUpstream && (l.State == nil || !l.State.RemovedUpstream)) {
				if after.State.RemovedUpstream {
					return refuse(KindValidation, RefusedBucketRemoved, fmt.Sprintf("The new URL's profile has no %s, which a split route matches.", l.Name))
				}
				return readRefused(catalogue.FailureCode(after.State.Failure), after.State.MissingTags)
			}
		}
		if !c.admitsChange(ch) {
			return overBudget()
		}
	}
	if err := c.renameChildren(&ch, src, children); err != nil {
		return err
	}
	c.stageChange(s, ch, true)
	if rotated {
		s.tx.Secrets = map[domain.SecretRef]domain.Secret{src.Location: domain.NewSecret(cmd.URL.String())}
		s.tx.OwesErase = true
		s.then(func() { c.state.secrets[src.Location] = s.tx.Secrets[src.Location] })
	}
	return nil
}

// renameChildren names a source's lists after ch's source: a single source's list always, and each
// profile list the profile named, numbered afresh against every other list's name. A list the owner
// named keeps it.
func (c *controller) renameChildren(ch *sourceChange, was ruleSourceState, children []ruleListState) error {
	name := ch.source.Name
	if name == was.Name {
		return nil
	}
	_, profile := was.Holds.Profile()
	var whole, auto []ruleListState
	renaming := map[domain.RuleListID]bool{}
	for _, l := range children {
		after, kept := ch.list(l.ID, c)
		if !kept {
			continue
		}
		from, _ := l.pick()
		switch {
		case from.Pick.Kind() == domain.PickWhole:
			if nameKey(name) != nameKey(l.Name) && c.listNames(map[domain.RuleListID]bool{l.ID: true})[nameKey(name)] {
				return refuse(KindValidation, RefusedNameTaken, "That name is already in use.")
			}
			after.Name = name
			whole = append(whole, after)
		case profile && after.AutoNamed:
			auto = append(auto, after)
		default:
			continue
		}
		renaming[l.ID] = true
	}
	taken := c.listNames(renaming)
	for id, l := range ch.lists {
		if !renaming[id] {
			taken[nameKey(l.Name)] = true
		}
	}
	for _, l := range whole {
		taken[nameKey(l.Name)] = true
	}
	slices.SortFunc(auto, func(a, b ruleListState) int {
		return slices.Index(domain.ProfileBuckets, bucketOf(a)) - slices.Index(domain.ProfileBuckets, bucketOf(b))
	})
	for i := range auto {
		auto[i].Name = freeName(profileListName(name, bucketOf(auto[i])), taken)
	}
	for _, l := range append(whole, auto...) {
		if l.Name == c.state.lists[l.ID].Name {
			continue
		}
		l.Revision = c.state.lists[l.ID].Revision + 1
		ch.lists[l.ID] = l
	}
	return nil
}

func bucketOf(l ruleListState) domain.ProfileBucket {
	from, _ := l.pick()
	return from.Pick.Bucket()
}

// perform deletes the source, its lists, and its URL, unless a split route matches one of the lists.
func (cmd DeleteRuleSource) perform(c *controller, s *stage) error {
	src, exists := c.state.ruleSources[cmd.ID]
	switch {
	case !exists:
		return ruleSourceGone()
	case cmd.Expected != 0 && domain.IntentRevision(src.Revision) != cmd.Expected:
		return stale(uint64(src.Revision))
	}
	children := childrenOf(c.state.lists, cmd.ID)
	var used []Reference
	for _, l := range children {
		used = append(used, c.world.listUsedBy(l.ID)...)
	}
	if len(used) > 0 {
		return c.refuseReferenced("This rule source's lists", used, "Remove their rules first.")
	}
	c.stageSourceDelete(s, src, children)
	return nil
}

// stageSourceDelete deletes src with its lists and its URL, and owes the erase of it.
func (c *controller) stageSourceDelete(s *stage, src ruleSourceState, children []ruleListState) {
	if s.tx.Retired == nil {
		s.tx.Retired = map[string]uint64{}
	}
	s.tx.DeletedRules = append(s.tx.DeletedRules, src.ID)
	s.tx.Retired[retiredRuleSource(src.ID)] = uint64(src.Revision)
	for _, l := range children {
		s.tx.DeletedLists = append(s.tx.DeletedLists, l.ID)
		s.tx.Retired[retiredList(l.ID)] = uint64(l.Revision)
	}
	s.tx.DeletedSecrets, s.tx.OwesErase = append(s.tx.DeletedSecrets, src.Location), true
	s.then(func() {
		c.state.retired[retiredRuleSource(src.ID)] = uint64(src.Revision)
		delete(c.state.ruleSources, src.ID)
		for _, l := range children {
			c.state.retired[retiredList(l.ID)] = uint64(l.Revision)
			delete(c.state.lists, l.ID)
		}
		delete(c.state.secrets, src.Location)
		delete(c.pressed, src.ID)
		delete(c.fetchGens, src.ID)
		c.ruleQueue.Remove(src.ID)
	})
}

func (cmd RefreshRuleSource) perform(c *controller, s *stage) error {
	src, ok := c.state.ruleSources[cmd.ID]
	if !ok {
		return ruleSourceGone()
	}
	s.then(func() {
		c.pressed[cmd.ID] = true
		c.ruleQueue.Set(cmd.ID, src.manualDue(s.now))
	})
	return nil
}

// CreatedRuleSource is schema.ts's RuleSourceCreated: the source made, and its lists.
type CreatedRuleSource struct {
	Source RuleSourceView `json:"source"`
	Lists  []RuleListView `json:"lists"`
}

func (cmd CreateRuleSource) answer(c *controller, s *stage) (int, any) {
	src := s.tx.RuleSources[0]
	out := CreatedRuleSource{Source: c.answeredSourceView(src, s.tx.Secrets[src.Location], s.next), Lists: []RuleListView{}}
	for _, l := range s.tx.RuleLists {
		out.Lists = append(out.Lists, ruleListView(stagedList(c, s, l), s.next))
	}
	return http.StatusOK, out
}

func (cmd PutRuleSource) answer(c *controller, s *stage) (int, any) {
	src := s.tx.RuleSources[0]
	location, staged := s.tx.Secrets[src.Location]
	if !staged {
		location = c.state.secrets[src.Location]
	}
	return http.StatusOK, c.answeredSourceView(src, location, s.next)
}

func (cmd DeleteRuleSource) answer(*controller, *stage) (int, any) { return answered() }
func (cmd RefreshRuleSource) answer(*controller, *stage) (int, any) {
	return http.StatusAccepted, struct{}{}
}

// stagedList is l as the commit staging it leaves it.
func stagedList(c *controller, s *stage, l domain.RuleList) ruleListState {
	out := c.state.lists[l.ID]
	out.RuleList = l
	if snap, ok := s.tx.ListSnapshots[l.ID]; ok {
		out.Snapshot = snap
	}
	if st, ok := s.tx.ListStates[l.ID]; ok {
		out.State = &st
	}
	return out
}
