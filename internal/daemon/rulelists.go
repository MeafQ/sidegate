package daemon

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"log"
	"maps"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"

	"sidegate/internal/catalogue"
	"sidegate/internal/domain"
	"sidegate/internal/rulelist"
)

// ruleListState is one list: what the owner wrote, what was last accepted of it, and its fetches. Rules
// match the snapshot, so a list whose fetch fails or runs keeps matching what it did.
type ruleListState struct {
	domain.RuleList
	Snapshot domain.RuleListSnapshot
	Fetch    domain.RuleListFetchState
}

// due is when the list is next fetched, and never for a pasted one.
func (l ruleListState) due() time.Time {
	remote, ok := l.Origin.Remote()
	if !ok {
		return catalogue.Never
	}
	return rulelist.Due(l.ID, remote, l.Fetch)
}

// manualDue is the earliest a refresh the owner asked for may start: now, unless the host's Retry-After
// is later.
func (l ruleListState) manualDue(now time.Time) time.Time { return latest(now, l.Fetch.RetryAfter) }

func (l ruleListState) stored() ruleListFetch {
	return ruleListFetch{RuleListFetchState: l.Fetch, Skipped: l.Snapshot.Skipped}
}

// RuleListInput is one owner write of a rule list, with exactly one of Remote or Manual.
type RuleListInput struct {
	Name   string
	Remote *RuleListRemoteInput
	Manual *RuleListManualInput
}

type RuleListRemoteInput struct {
	URL          domain.Secret // Empty keeps the stored one.
	RefreshEvery time.Duration
	Paused       bool
	Selection    *domain.RuleListSelection // Normalized, and nil for a URL that holds one list.
	// Initial carries the snapshot and validators from a synchronous fetch before commit (HTTP create,
	// or a change of URL or selection). Nil when neither changed or when a controller test drives
	// fetches itself.
	Initial *RuleListInitial
	// ReadFirst says the URL is read before the write lands, as every write over HTTP is: a write that
	// makes the list or gives it this URL or selection without Initial was read against a list that has
	// changed since.
	ReadFirst bool
}

type RuleListInitial struct {
	Snapshot domain.RuleListSnapshot
	Fetch    domain.RuleListFetchState
}

// RuleListManualInput carries pasted text with what the handler parsed from it, so a large paste can't
// stall the controller. A nil Parsed keeps the stored text.
type RuleListManualInput struct {
	Text   string
	Parsed *domain.RuleListSnapshot
}

// PutRuleList creates a rule list when Expected is zero, and replaces one otherwise.
type PutRuleList struct {
	Request  domain.RequestID
	Expected domain.IntentRevision
	ID       domain.RuleListID
	Input    RuleListInput
}

type DeleteRuleList struct {
	Request  domain.RequestID
	Expected domain.IntentRevision
	ID       domain.RuleListID
}

// RefreshRuleList fetches a rule list now.
type RefreshRuleList struct {
	Request domain.RequestID
	ID      domain.RuleListID
}

func (cmd PutRuleList) request() domain.RequestID     { return cmd.Request }
func (cmd DeleteRuleList) request() domain.RequestID  { return cmd.Request }
func (cmd RefreshRuleList) request() domain.RequestID { return cmd.Request }

func (cmd PutRuleList) digest() string {
	text := fmt.Sprintf("list %s %d %s", cmd.ID, cmd.Expected, cmd.Input.Name)
	if r := cmd.Input.Remote; r != nil {
		text += fmt.Sprintf(" remote %s %d %v", r.URL.Reveal(), r.RefreshEvery, r.Paused)
		if sel := r.Selection; sel != nil {
			text += fmt.Sprintf(" pick %s %s %s", sel.Kind, strings.Join(sel.Tags, ","), sel.Bucket)
		}
	}
	if m := cmd.Input.Manual; m != nil {
		text += " manual " + m.Text
	}
	return text
}
func (cmd DeleteRuleList) digest() string  { return fmt.Sprintf("dellist %s %d", cmd.ID, cmd.Expected) }
func (cmd RefreshRuleList) digest() string { return fmt.Sprintf("refreshlist %s", cmd.ID) }

func (cmd PutRuleList) answer(c *controller, s *stage) (int, any) {
	list := c.state.lists[cmd.ID]
	list.RuleList = s.tx.RuleLists[0]
	if fetch, staged := s.tx.ListFetches[cmd.ID]; staged {
		list.Fetch, list.Snapshot.Skipped = fetch.RuleListFetchState, fetch.Skipped
	}
	if snapshot, staged := s.tx.ListEntries[cmd.ID]; staged {
		list.Snapshot = snapshot
	}
	return http.StatusOK, ruleListView(list, s.next)
}
func (cmd DeleteRuleList) answer(*controller, *stage) (int, any) { return answered() }
func (cmd RefreshRuleList) answer(*controller, *stage) (int, any) {
	return http.StatusAccepted, struct{}{}
}

// newID is a random id for what the daemon names itself.
func newID() string {
	raw := make([]byte, 8)
	rand.Read(raw) // Never fails since Go 1.24.
	return hex.EncodeToString(raw)
}

func newRuleID() domain.RuleID         { return domain.RuleID(newID()) }
func newRuleListID() domain.RuleListID { return domain.RuleListID(newID()) }

func listSecretRef(id domain.RuleListID, value domain.Secret) domain.SecretRef {
	sum := sha256.Sum256([]byte(value.Reveal()))
	return domain.SecretRef("list/" + string(id) + "/url/" + hex.EncodeToString(sum[:8]))
}

func listGone() error { return refuse(KindNotFound, RefusedRuleListGone, "That rule list is gone.") }

// perform stores a list, and what was pasted of one. Pasted text that changes what a rule matches ends
// the flows of every slot with that rule. A new URL or selection is fetched at once, on no validator of
// the old one, and the list keeps what it last held until that fetch is accepted. A snapshot the
// routing has no room for is refused.
func (cmd PutRuleList) perform(c *controller, s *stage) error {
	current, exists := c.state.lists[cmd.ID]
	in := cmd.Input
	_, wasRemote := current.Origin.Remote()
	switch {
	case exists && cmd.Expected == 0:
		return stale(uint64(current.Revision))
	case !exists && cmd.Expected != 0:
		return listGone()
	case exists && domain.IntentRevision(current.Revision) != cmd.Expected:
		return stale(uint64(current.Revision))
	case strings.TrimSpace(in.Name) == "":
		return refuse(KindValidation, RefusedNoName, "A rule list needs a name.")
	case (in.Remote == nil) == (in.Manual == nil):
		return refuse(KindValidation, RefusedMalformed, "A rule list is either a URL or pasted text.")
	case exists && wasRemote != (in.Remote != nil):
		return refuse(KindValidation, RefusedOriginFixed, "A rule list can't change between a URL and pasted text.")
	}
	if !exists {
		if err := validateID(string(cmd.ID), "rule list"); err != nil {
			return err
		}
	}
	if name := nameKey(in.Name); (!exists || nameKey(current.Name) != name) && c.listNameTaken(cmd.ID, name) {
		return refuse(KindValidation, RefusedNameTaken, "That name is already in use.")
	}
	next := current
	next.ID, next.Name, next.Revision = cmd.ID, strings.TrimSpace(in.Name), current.Revision+1
	if !exists {
		next.Revision = domain.RuleListRevision(c.state.retired[retiredList(cmd.ID)]) + 1
	}
	secrets := map[domain.SecretRef]domain.Secret{}
	var dropped []domain.SecretRef
	fetchNow := false
	switch {
	case in.Remote != nil:
		remote, _ := current.Origin.Remote()
		if !exists && in.Remote.URL.IsZero() {
			return refuse(KindValidation, RefusedNoURL, "A new rule list needs a URL.")
		}
		was := remote
		remote.RefreshEvery, remote.Paused, remote.Selection = in.Remote.RefreshEvery, in.Remote.Paused, in.Remote.Selection
		if !in.Remote.URL.IsZero() {
			remote.Location = listSecretRef(cmd.ID, in.Remote.URL)
		}
		if remote.Location != was.Location {
			secrets[remote.Location] = in.Remote.URL
			if was.Location != "" {
				dropped = append(dropped, was.Location)
			}
		}
		if remote.Location != was.Location || !remote.Selection.Equal(was.Selection) {
			switch {
			case in.Remote.Initial == nil && in.Remote.ReadFirst && exists:
				return stale(uint64(current.Revision))
			case in.Remote.Initial == nil && in.Remote.ReadFirst:
				// The list the request saw was deleted since, so its URL was never read.
				return stale(c.state.retired[retiredList(cmd.ID)])
			case in.Remote.Initial != nil:
				if !c.admits(cmd.ID, in.Remote.Initial.Snapshot) {
					return overBudget()
				}
				next.Snapshot, next.Fetch = in.Remote.Initial.Snapshot, in.Remote.Initial.Fetch
				if exists && next.Snapshot.Digest != current.Snapshot.Digest {
					c.reroute(s, c.world.slotsUsingList(cmd.ID))
				}
			default:
				fetchNow, next.Fetch = true, domain.RuleListFetchState{UpdatedAt: current.Fetch.UpdatedAt}
			}
		}
		next.Origin = domain.RemoteRuleList(remote)
	case in.Manual.Parsed != nil:
		if !c.admits(cmd.ID, *in.Manual.Parsed) {
			return overBudget()
		}
		next.Origin = domain.ManualRuleList(domain.RuleListManual{Text: in.Manual.Text})
		next.Snapshot = *in.Manual.Parsed
		if next.Snapshot.Digest != current.Snapshot.Digest {
			c.reroute(s, c.world.slotsUsingList(cmd.ID))
		}
	case !exists:
		return refuse(KindValidation, RefusedNoText, "A new rule list needs text.")
	}
	s.tx.RuleLists = []domain.RuleList{next.RuleList}
	switch {
	case in.Remote != nil:
		s.tx.ListFetches = map[domain.RuleListID]ruleListFetch{cmd.ID: next.stored()}
		if in.Remote.Initial != nil && next.Snapshot.Digest != current.Snapshot.Digest {
			s.tx.ListEntries = map[domain.RuleListID]domain.RuleListSnapshot{cmd.ID: next.Snapshot}
		}
	case in.Manual.Parsed != nil:
		s.tx.ListEntries = map[domain.RuleListID]domain.RuleListSnapshot{cmd.ID: next.Snapshot}
	}
	s.tx.Secrets, s.tx.DeletedSecrets, s.tx.OwesErase = secrets, dropped, len(dropped) > 0
	s.then(func() {
		c.state.lists[cmd.ID] = next
		maps.Copy(c.state.secrets, secrets)
		for _, ref := range dropped {
			delete(c.state.secrets, ref)
		}
		switch {
		case fetchNow:
			c.listQueue.Set(cmd.ID, s.now)
		case in.Remote != nil:
			c.listQueue.Set(cmd.ID, next.due())
		}
	})
	return nil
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

// listNameTaken says another rule list has the name a key stands for.
func (c *controller) listNameTaken(id domain.RuleListID, key string) bool {
	for other, list := range c.state.lists {
		if other != id && nameKey(list.Name) == key {
			return true
		}
	}
	return false
}

func (cmd DeleteRuleList) perform(c *controller, s *stage) error {
	current, exists := c.state.lists[cmd.ID]
	switch {
	case !exists:
		return listGone()
	case cmd.Expected != 0 && domain.IntentRevision(current.Revision) != cmd.Expected:
		return stale(uint64(current.Revision))
	}
	if used := c.world.listUsedBy(cmd.ID); len(used) > 0 {
		return c.refuseReferenced("This rule list", used, "Remove its rules first.")
	}
	key := retiredList(cmd.ID)
	s.tx.Retired = map[string]uint64{key: uint64(current.Revision)}
	s.tx.DeletedLists = []domain.RuleListID{cmd.ID}
	if remote, ok := current.Origin.Remote(); ok {
		s.tx.DeletedSecrets, s.tx.OwesErase = []domain.SecretRef{remote.Location}, true
	}
	refs := s.tx.DeletedSecrets
	s.then(func() {
		c.state.retired[key] = uint64(current.Revision)
		delete(c.state.lists, cmd.ID)
		for _, ref := range refs {
			delete(c.state.secrets, ref)
		}
		c.listQueue.Remove(cmd.ID)
	})
	return nil
}

func (cmd RefreshRuleList) perform(c *controller, s *stage) error {
	list, ok := c.state.lists[cmd.ID]
	if !ok {
		return listGone()
	}
	if _, remote := list.Origin.Remote(); !remote {
		return refuse(KindValidation, RefusedNotRemote, "Only a rule list with a URL refreshes.")
	}
	s.then(func() { c.listQueue.Set(cmd.ID, list.manualDue(s.now)) })
	return nil
}

// startListFetches hands out the rule lists that are due. A list that picks a profile's bucket is
// fetched with every other that picks one of the same URL.
func (c *controller) startListFetches(now time.Time) {
	free := cap(c.listJobs) - len(c.listJobs)
	if free <= 0 {
		return
	}
	due, _ := c.listQueue.Next(now, free)
	for _, id := range due {
		list, ok := c.state.lists[id]
		remote, isRemote := list.Origin.Remote()
		if !ok || !isRemote {
			c.listQueue.Finished(id)
			continue
		}
		location := c.state.secrets[remote.Location]
		if profileBucket(remote) {
			key := location.Reveal()
			if flight, busy := c.profileFlights[key]; busy {
				// Its profile is read already: it stays in flight, due at once, until that read settles,
				// and is then read with the rest of the profile's lists.
				c.listQueue.Set(id, now)
				flight.waiting = append(flight.waiting, id)
				continue
			}
			job := c.profileJob(id, location, now)
			flight := &profileFlight{}
			for _, m := range job.Members {
				flight.members = append(flight.members, m.Basis.List)
			}
			c.profileFlights[key] = flight
			c.listJobs <- listJob{profile: job}
			continue
		}
		c.listJobs <- listJob{list: &rulelist.Request{Basis: rulelist.Basis{List: id, Revision: list.Revision}, Location: location, Selection: remote.Selection, State: list.Fetch}}
	}
}

// profileFlight is one fetch of a profile in flight: the lists it reads, and those due meanwhile,
// which wait for it to settle.
type profileFlight struct {
	members []domain.RuleListID
	waiting []domain.RuleListID
}

// landProfile ends the fetch of a profile that read refreshes' lists, if one did, and hands back the
// lists that waited for it, each due as it was set.
func (c *controller) landProfile(refreshes []rulelist.Refresh) {
	if len(refreshes) == 0 {
		return
	}
	for key, flight := range c.profileFlights {
		if !slices.Contains(flight.members, refreshes[0].Basis.List) {
			continue
		}
		delete(c.profileFlights, key)
		for _, id := range flight.waiting {
			c.listQueue.Finished(id)
		}
		return
	}
}

// wanFailure says a fetch failed for want of any answer, which a WAN outage explains. An answer the
// host gave, or a body read and refused, is the host's whatever the WAN did.
func wanFailure(r rulelist.Refresh) bool {
	switch catalogue.FailureCode(r.Next.Failure) {
	case catalogue.FailTimeout, catalogue.FailNetwork:
		return r.Outcome == catalogue.FetchFailed
	}
	return false
}

// wanRetry is when a list whose fetch the WAN failed is tried again: soon, unless it is paused, which
// only the owner's press fetches.
func (l ruleListState) wanRetry(now time.Time) time.Time {
	if l.paused() {
		return catalogue.Never
	}
	return now.Add(time.Minute)
}

func (l ruleListState) paused() bool {
	remote, ok := l.Origin.Remote()
	return ok && remote.Paused
}

func profileBucket(remote domain.RuleListRemote) bool {
	return remote.Selection != nil && remote.Selection.Kind == domain.SelectProfileBucket
}

// profileJob is one read of due's profile for every list that picks a bucket of it at the same URL:
// due, and each other not paused and not in flight, which it claims. They all move to what that one
// read says, together.
func (c *controller) profileJob(due domain.RuleListID, location domain.Secret, now time.Time) *rulelist.ProfileRequest {
	req := &rulelist.ProfileRequest{Location: location}
	for _, id := range slices.Sorted(maps.Keys(c.state.lists)) {
		list := c.state.lists[id]
		remote, ok := list.Origin.Remote()
		if !ok || !profileBucket(remote) || c.state.secrets[remote.Location].Reveal() != location.Reveal() {
			continue
		}
		if id != due && (remote.Paused || !c.listQueue.Claim(id, now)) {
			continue
		}
		req.Members = append(req.Members, rulelist.ProfileMember{Basis: rulelist.Basis{List: id, Revision: list.Revision}, Bucket: remote.Selection.Bucket, State: list.Fetch})
	}
	return req
}

// applyListRefreshes commits one job's refreshes, every list's snapshot with its next fetch state, in
// one commit, so a crash never keeps a validator whose body was not accepted and lists read of one
// profile never stand apart: a name that moves from one bucket to another is never in neither. A job
// with a list deleted or at another revision since is dropped, and the rest of its lists are read
// again at once, but a paused one, which keeps what its press read. Snapshots that would take the slots' rules past what the core takes are failures
// that keep every list as it was. A failure for want of an answer, while the WAN was down, leaves the
// fetch states alone and tries again soon, as a source's does, but never a paused list; a failure of
// what the host answered is the host's, and is kept. It ends no flows: a list its host changed isn't
// the owner's change. Lists that waited for the job's profile are handed back once it has settled.
func (c *controller) applyListRefreshes(ctx context.Context, refreshes []rulelist.Refresh) error {
	for _, r := range refreshes {
		defer c.listQueue.Finished(r.Basis.List)
	}
	defer c.landProfile(refreshes)
	now := c.now()
	live := make([]rulelist.Refresh, 0, len(refreshes))
	for _, r := range refreshes {
		if list, ok := c.state.lists[r.Basis.List]; ok && list.Revision == r.Basis.Revision {
			live = append(live, r)
		}
	}
	if len(live) < len(refreshes) {
		// A paused list is read with others only when pressed, and stands apart from them anyway: what
		// its read said is kept, as it would be alone. The rest are read again at once.
		kept := live[:0]
		for _, r := range live {
			if c.state.lists[r.Basis.List].paused() {
				kept = append(kept, r)
				continue
			}
			c.listQueue.Set(r.Basis.List, now)
		}
		live = kept
	}
	if len(live) == 0 {
		return nil
	}
	if slices.ContainsFunc(live, wanFailure) && !c.evidence.wan.upThroughout(c.listQueue.Since(live[0].Basis.List)) {
		for _, r := range live {
			c.listQueue.Set(r.Basis.List, c.state.lists[r.Basis.List].wanRetry(now))
		}
		return nil
	}
	candidates := map[domain.RuleListID]domain.RuleListSnapshot{}
	for _, r := range live {
		if r.Outcome == catalogue.Updated {
			candidates[r.Basis.List] = r.Snapshot
		}
	}
	if len(candidates) > 0 && !c.admitsAll(candidates) {
		for i, r := range live {
			if r.Outcome == catalogue.Updated {
				live[i] = r.Refuse(c.state.lists[r.Basis.List].Fetch, catalogue.FailBudgetExceeded)
			}
		}
	}
	tx := transaction{ListFetches: map[domain.RuleListID]ruleListFetch{}, ListEntries: map[domain.RuleListID]domain.RuleListSnapshot{}}
	next := map[domain.RuleListID]ruleListState{}
	for _, r := range live {
		id := r.Basis.List
		list := c.state.lists[id]
		n := list
		if r.Outcome == catalogue.Updated {
			n.Snapshot = r.Snapshot
		}
		n.Fetch = r.Next
		tx.ListFetches[id] = n.stored()
		if n.Snapshot.Digest != list.Snapshot.Digest {
			tx.ListEntries[id] = n.Snapshot
		}
		next[id] = n
	}
	if err := c.store.commit(ctx, tx); err != nil {
		return err
	}
	for id, n := range next {
		c.state.lists[id] = n
		c.listQueue.Set(id, n.due())
	}
	c.publish(now)
	return nil
}

// The room every list's snapshot shares, beside rulelist.MaxEntries for each: entries, and the bytes
// they take as the core is given them.
const (
	MaxTotalRuleEntries = 500_000
	MaxTotalRuleBytes   = 32 << 20
)

// admits says the lists, with candidate as id's snapshot, stay within the room they share.
func (c *controller) admits(id domain.RuleListID, candidate domain.RuleListSnapshot) bool {
	return c.admitsAll(map[domain.RuleListID]domain.RuleListSnapshot{id: candidate})
}

// admitsAll says the lists, with each candidate as its list's snapshot, a new list's too, stay within
// the room they share.
func (c *controller) admitsAll(candidates map[domain.RuleListID]domain.RuleListSnapshot) bool {
	entries, bytes := 0, 0
	for id, l := range c.state.lists {
		if _, replaced := candidates[id]; !replaced {
			e, b := snapshotSize(l.Snapshot)
			entries, bytes = entries+e, bytes+b
		}
	}
	for _, s := range candidates {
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

func (c *controller) snapshotOf(id domain.RuleListID) domain.RuleListSnapshot {
	return c.state.lists[id].Snapshot
}

// RuleListView is schema.ts's RuleListView. A list's entries and its URL have routes of their own.
type RuleListView struct {
	ID          domain.RuleListID       `json:"id"`
	Revision    domain.RuleListRevision `json:"revision"`
	Name        string                  `json:"name"`
	Origin      RuleListOriginDTO       `json:"origin"`
	DomainCount int                     `json:"domainCount"`
	IPCount     int                     `json:"ipCount"`
	Skipped     int                     `json:"skipped"`
	UsedBy      []UsageRef              `json:"usedBy"`
}

// RuleListOriginDTO is a list's origin, as OriginDTO is a source's. A pasted list is its kind alone.
type RuleListOriginDTO struct {
	Kind string `json:"kind"`
	*RuleListRemoteDTO
}

type RuleListRemoteDTO struct {
	RefreshEverySeconds float64               `json:"refreshEverySeconds"`
	Paused              bool                  `json:"paused"`
	Selection           *RuleListSelectionDTO `json:"selection"`
	Fetch               FetchDTO              `json:"fetch"`
	DueAt               time.Time             `json:"dueAt"`
}

// RuleListSelectionDTO is schema.ts's RuleListSelection: the tags picked of a bundle, or the bucket
// picked of a routing profile, and null for a URL that holds one list.
type RuleListSelectionDTO struct {
	Kind   domain.RuleListSelectionKind `json:"kind"`
	Tags   []string                     `json:"tags,omitempty"`
	Bucket domain.ProfileBucket         `json:"bucket,omitempty"`
}

func pickedDTO(s *domain.RuleListSelection) *RuleListSelectionDTO {
	if s == nil {
		return nil
	}
	return &RuleListSelectionDTO{Kind: s.Kind, Tags: s.Tags, Bucket: s.Bucket}
}

// admit is the selection a write may store: 1 to domain.MaxSelectedTags valid tags of a bundle, each
// matched as Xray does, sorted and once each, or one of a profile's buckets.
func (dto RuleListSelectionDTO) admit() (*domain.RuleListSelection, *Answer) {
	switch {
	case dto.Kind == domain.SelectProfileBucket && len(dto.Tags) == 0 && dto.Bucket.Valid():
		return &domain.RuleListSelection{Kind: domain.SelectProfileBucket, Bucket: dto.Bucket}, nil
	case dto.Kind == domain.SelectProfileBucket:
		return nil, invalid(RefusedBadSelection, "A rule list picks one bucket of a routing profile, and no tags.")
	case dto.Kind != domain.SelectGeoTags || dto.Bucket != "":
		return nil, invalid(RefusedBadSelection, "A rule list picks tags of a bundle, a bucket of a routing profile, or nothing.")
	}
	seen := map[string]bool{}
	for _, tag := range dto.Tags {
		key := rulelist.TagKey(tag)
		if !rulelist.ValidTag(key) {
			return nil, invalid(RefusedBadSelection, "A tag is letters, digits and - _ . ! only.")
		}
		seen[key] = true
	}
	if len(seen) == 0 || len(seen) > domain.MaxSelectedTags {
		return nil, invalid(RefusedBadSelection, fmt.Sprintf("A rule list picks 1 to %d tags.", domain.MaxSelectedTags))
	}
	return &domain.RuleListSelection{Kind: domain.SelectGeoTags, Tags: slices.Sorted(maps.Keys(seen))}, nil
}

func ruleListView(l ruleListState, w world) RuleListView {
	view := RuleListView{ID: l.ID, Revision: l.Revision, Name: l.Name, Origin: RuleListOriginDTO{Kind: "manual"},
		DomainCount: len(l.Snapshot.Domains), IPCount: len(l.Snapshot.IPs), Skipped: l.Snapshot.Skipped, UsedBy: usageRefs(w.listUsedBy(l.ID))}
	if remote, ok := l.Origin.Remote(); ok {
		view.Origin = RuleListOriginDTO{Kind: "remote", RuleListRemoteDTO: &RuleListRemoteDTO{RefreshEverySeconds: remote.RefreshEvery.Seconds(), Paused: remote.Paused, Selection: pickedDTO(remote.Selection),
			Fetch: fetchDTO(l.Fetch.CheckedAt, l.Fetch.UpdatedAt, l.Fetch.Failures, catalogue.FailureCode(l.Fetch.Failure)), DueAt: l.due()}}
	}
	return view
}

// RuleListText is a pasted list's text and the revision it is of, so an editor saves against what it shows.
type RuleListText struct {
	Revision domain.RuleListRevision `json:"revision"`
	Text     string                  `json:"text"`
}

func (w *web) ruleListText(r *http.Request) (any, *Answer) {
	list := w.app.published.Load().lists[domain.RuleListID(r.PathValue("id"))]
	manual, ok := list.Origin.Manual()
	if !ok {
		return nil, webRefusal(http.StatusNotFound, "validation", RefusedRuleListGone, "That rule list has no pasted text.")
	}
	return RuleListText{Revision: list.Revision, Text: manual.Text}, nil
}

// ruleListURL gives the owner back a list's URL, which can carry a token, so an editor can show it.
func (w *web) ruleListURL(r *http.Request) (any, *Answer) {
	remote, ok := w.app.published.Load().lists[domain.RuleListID(r.PathValue("id"))].Origin.Remote()
	if !ok {
		return nil, webRefusal(http.StatusNotFound, "validation", RefusedNotRemote, "That rule list has no URL.")
	}
	return w.secretURL(r, remote.Location)
}

// ruleListInputDTO is schema.ts's RuleListInput.
type ruleListInputDTO struct {
	Name   string                 `json:"name"`
	Origin ruleListOriginInputDTO `json:"origin"`
}

// ruleListOriginInputDTO is either arm of the input's origin, by Kind. A null URL or text leaves the
// stored one. A remote list's selection is the whole of it, null for none, so a write that keeps it
// sends it again.
type ruleListOriginInputDTO struct {
	Kind                string                `json:"kind"`
	URL                 *string               `json:"url"`
	RefreshEverySeconds float64               `json:"refreshEverySeconds"`
	Paused              bool                  `json:"paused"`
	Selection           *RuleListSelectionDTO `json:"selection"`
	Text                *string               `json:"text"`
}

// syncListFetchTimeout bounds a synchronous remote rule-list fetch before save: a bundle's download and
// decoding, and its wait for the heavy gate. The page gives a rule-list write longer than this.
const syncListFetchTimeout = rulelist.FetchTimeout

// createRuleList and putRuleList decide remote fetches outside the controller under the request's
// idempotency key, so a failing URL never creates a zero-entry list or breaks an existing snapshot.
func (w *web) createRuleList() http.Handler {
	return w.outside("create rule list", maxSourceBody, func(_ http.ResponseWriter, r *http.Request, body []byte) pageDecision {
		decision := decided(w.tryRuleList(r, body, true))
		if r.Context().Err() != nil {
			return nil
		}
		return decision
	})
}

func (w *web) putRuleList() http.Handler {
	return w.outside("put rule list", maxSourceBody, func(_ http.ResponseWriter, r *http.Request, body []byte) pageDecision {
		decision := decided(w.tryRuleList(r, body, false))
		if r.Context().Err() != nil {
			return nil
		}
		return decision
	})
}

func (w *web) tryRuleList(r *http.Request, body []byte, create bool) (Command, *Answer) {
	expected, refused := precondition(r)
	if refused != nil {
		return nil, refused
	}
	var cmd PutRuleList
	if create {
		if r.Header.Get("If-None-Match") != "*" {
			return nil, webRefusal(http.StatusPreconditionRequired, "validation", RefusedNoRevision, "Send If-None-Match: * to create.")
		}
		cmd = PutRuleList{Expected: expected, ID: newRuleListID()}
	} else {
		cmd = PutRuleList{Expected: replaceable(r, expected), ID: domain.RuleListID(r.PathValue("id"))}
	}
	parsed, refused := parseRuleList(body, cmd)
	if refused != nil {
		return nil, refused
	}
	cmd = parsed.(PutRuleList)
	if strings.TrimSpace(cmd.Input.Name) == "" {
		return nil, invalid(RefusedNoName, "A rule list needs a name.")
	}
	if cmd.Input.Remote == nil {
		return cmd, nil
	}
	cmd.Input.Remote.ReadFirst = true
	pub := w.app.published.Load()
	nameTaken := func(self domain.RuleListID) bool {
		key := nameKey(cmd.Input.Name)
		for other, l := range pub.lists {
			if other != self && nameKey(l.Name) == key {
				return true
			}
		}
		return false
	}
	needFetch := false
	location := cmd.Input.Remote.URL
	creating := cmd.Expected == 0
	if creating {
		if !create {
			if err := validateID(string(cmd.ID), "rule list"); err != nil {
				return cmd, nil
			}
			if _, exists := pub.lists[cmd.ID]; exists {
				return cmd, nil
			}
		}
		if cmd.Input.Remote.URL.IsZero() {
			return nil, invalid(RefusedNoURL, "A new rule list needs a URL.")
		}
		if nameTaken(cmd.ID) {
			return nil, invalid(RefusedNameTaken, "That name is already in use.")
		}
		needFetch = true
	} else {
		cur, exists := pub.lists[cmd.ID]
		if !exists || domain.IntentRevision(cur.Revision) != cmd.Expected {
			return cmd, nil
		}
		curRemote, wasRemote := cur.Origin.Remote()
		if !wasRemote || (nameKey(cur.Name) != nameKey(cmd.Input.Name) && nameTaken(cmd.ID)) {
			return cmd, nil
		}
		switch {
		case !location.IsZero() && listSecretRef(cmd.ID, location) != curRemote.Location:
			needFetch = true
		case !cmd.Input.Remote.Selection.Equal(curRemote.Selection):
			// The same URL with other tags picked: read it again on no validator.
			stored, err := w.app.Queries.state.secret(r.Context(), curRemote.Location)
			if err != nil {
				log.Printf("put rule list: %v", err)
				return nil, unavailable()
			}
			location, needFetch = domain.NewSecret(stored), true
		}
	}
	if needFetch {
		fetchCtx, cancel := context.WithTimeout(r.Context(), syncListFetchTimeout)
		defer cancel()
		res := w.app.fetchRuleList(fetchCtx, rulelist.Request{Location: location, Selection: cmd.Input.Remote.Selection})
		if r.Context().Err() != nil {
			return nil, nil
		}
		if res.Outcome != catalogue.Updated {
			return nil, fetchRefused(catalogue.FailureCode(res.Next.Failure), res.Missing)
		}
		cmd.Input.Remote.Initial = &RuleListInitial{Snapshot: res.Snapshot, Fetch: res.Next}
	}
	return cmd, nil
}

func parseRuleList(body []byte, cmd PutRuleList) (Command, *Answer) {
	var dto ruleListInputDTO
	if refused := decode(body, &dto); refused != nil {
		return nil, refused
	}
	cmd.Input.Name = dto.Name
	switch dto.Origin.Kind {
	case "remote":
		remote, refused := dto.Origin.remote()
		if refused != nil {
			return nil, refused
		}
		cmd.Input.Remote = remote
	case "manual":
		if dto.Origin.Selection != nil {
			return nil, invalid(RefusedSelectionNotSupported, "Pasted text has no tags to pick.")
		}
		cmd.Input.Manual = &RuleListManualInput{}
		if text := dto.Origin.Text; text != nil {
			parsed, err := rulelist.Parse(*text, true)
			if err != nil {
				return nil, entriesRefused(err)
			}
			cmd.Input.Manual = &RuleListManualInput{Text: *text, Parsed: &parsed}
		}
	default:
		return nil, invalid(RefusedMalformed, "A rule list is either a URL or pasted text.")
	}
	return cmd, nil
}

func (dto ruleListOriginInputDTO) remote() (*RuleListRemoteInput, *Answer) {
	every, refused := refreshEvery(dto.RefreshEverySeconds)
	if refused != nil {
		return nil, refused
	}
	input := &RuleListRemoteInput{RefreshEvery: every, Paused: dto.Paused}
	if dto.URL != nil {
		location, refused := listURL(*dto.URL)
		if refused != nil {
			return nil, refused
		}
		input.URL = location
	}
	if dto.Selection != nil {
		selection, refused := dto.Selection.admit()
		if refused != nil {
			return nil, refused
		}
		input.Selection = selection
	}
	return input, nil
}

// refreshEvery is a remote list's interval as a write sends it, 0 for the default.
func refreshEvery(seconds float64) (time.Duration, *Answer) {
	every := time.Duration(seconds * float64(time.Second))
	if every == 0 {
		every = catalogue.DefaultRefresh
	}
	if every < catalogue.MinRefresh || every > catalogue.MaxRefresh {
		return 0, invalid(RefusedBadRefresh, "A rule list refreshes every 15 minutes to 7 days.")
	}
	return every, nil
}

// listURL is a rule list's URL as a write or an inspection sends it.
func listURL(raw string) (domain.Secret, *Answer) {
	u, err := url.Parse(raw)
	switch {
	case raw == "":
		return domain.Secret{}, invalid(RefusedNoURL, "A rule list needs a URL.")
	case rulelist.IsDeeplink(raw):
		return domain.Secret{}, deeplinkRefused()
	case err != nil || !catalogue.SourceURL(u) || u.Hostname() == "":
		return domain.Secret{}, invalid(RefusedNotHTTPS, "The rule list URL must be an https address.")
	}
	return domain.NewSecret(raw), nil
}

// RuleListInspection is schema.ts's RuleListInspection: what a URL holds before a list is made of it.
// Entries is set for one list, Tags for a bundle, and Profile for a routing profile.
type RuleListInspection struct {
	Format  rulelist.Format       `json:"format"`
	Entries *RuleListCountsDTO    `json:"entries,omitempty"`
	Tags    []RuleListTagCountDTO `json:"tags,omitempty"`
	Profile *ProfileInspectionDTO `json:"profile,omitempty"`
}

// ProfileInspectionDTO is schema.ts's ProfileInspection: what a routing profile says, its bundles'
// URLs left out, and each bucket that names something, in the order they match.
type ProfileInspectionDTO struct {
	Name           string               `json:"name"`
	DefaultExit    domain.ProfileAction `json:"defaultExit"`
	RouteOrder     string               `json:"routeOrder"`
	DomainStrategy string               `json:"domainStrategy"`
	Fingerprint    string               `json:"fingerprint"`
	Ignored        []string             `json:"ignored"`
	Buckets        []ProfileBucketDTO   `json:"buckets"`
}

// ProfileBucketDTO is one bucket as a list would hold it. Missing names the tags of it its bundle
// lacks, which a list of it can't be made with.
type ProfileBucketDTO struct {
	Bucket  domain.ProfileBucket `json:"bucket"`
	Action  domain.ProfileAction `json:"action"`
	Kind    domain.BucketKind    `json:"kind"`
	Domains int                  `json:"domains"`
	IPs     int                  `json:"ips"`
	Skipped int                  `json:"skipped"`
	Missing []string             `json:"missing"`
}

type RuleListCountsDTO struct {
	Domains int `json:"domains"`
	IPs     int `json:"ips"`
	Skipped int `json:"skipped"`
}

type RuleListTagCountDTO struct {
	Name    string `json:"name"`
	Domains int    `json:"domains"`
	IPs     int    `json:"ips"`
	Skipped int    `json:"skipped"`
}

// inspectRuleList reads what a URL holds: one the owner typed, or a stored list's, which never
// reaches the page this way. It writes nothing.
func (w *web) inspectRuleList(r *http.Request, body []byte) (any, *Answer) {
	var dto struct {
		URL    *string            `json:"url"`
		ListID *domain.RuleListID `json:"listId"`
	}
	if refused := decode(body, &dto); refused != nil {
		return nil, refused
	}
	var location domain.Secret
	switch {
	case (dto.URL == nil) == (dto.ListID == nil):
		return nil, invalid(RefusedMalformed, "Inspect a URL or a rule list.")
	case dto.URL != nil:
		var refused *Answer
		if location, refused = listURL(*dto.URL); refused != nil {
			return nil, refused
		}
	default:
		remote, ok := w.app.published.Load().lists[*dto.ListID].Origin.Remote()
		if !ok {
			return nil, webRefusal(http.StatusNotFound, "validation", RefusedNotRemote, "That rule list has no URL.")
		}
		stored, err := w.app.Queries.state.secret(r.Context(), remote.Location)
		if err != nil {
			log.Printf("inspect rule list: %v", err)
			return nil, unavailable()
		}
		location = domain.NewSecret(stored)
	}
	ctx, cancel := context.WithTimeout(r.Context(), syncListFetchTimeout)
	defer cancel()
	found, code := w.app.inspectRuleList(ctx, location)
	if code != "" {
		return nil, fetchRefused(code, nil)
	}
	return inspectionView(found), nil
}

func inspectionView(found rulelist.Inspection) RuleListInspection {
	out := RuleListInspection{Format: found.Format}
	if found.Format == rulelist.FormatSingle {
		out.Entries = &RuleListCountsDTO{Domains: found.Entries.Domains, IPs: found.Entries.IPs, Skipped: found.Entries.Skipped}
	}
	for _, t := range found.Tags {
		out.Tags = append(out.Tags, RuleListTagCountDTO{Name: t.Name, Domains: t.Domains, IPs: t.IPs, Skipped: t.Skipped})
	}
	if p := found.Profile; p != nil {
		dto := &ProfileInspectionDTO{Name: p.Name, DefaultExit: p.DefaultExit, RouteOrder: p.RouteOrder, DomainStrategy: p.DomainStrategy,
			Fingerprint: p.Fingerprint, Ignored: append([]string{}, p.Ignored...), Buckets: make([]ProfileBucketDTO, 0, len(p.Buckets))}
		for _, b := range p.Buckets {
			dto.Buckets = append(dto.Buckets, ProfileBucketDTO{Bucket: b.Bucket, Action: b.Bucket.Action(), Kind: b.Bucket.Kind(),
				Domains: b.Entries.Domains, IPs: b.Entries.IPs, Skipped: b.Entries.Skipped, Missing: append([]string{}, b.Missing...)})
		}
		out.Profile = dto
	}
	return out
}
