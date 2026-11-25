package daemon

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"maps"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"

	"sidegate/internal/catalogue"
	"sidegate/internal/domain"
	"sidegate/internal/rulelist"
	gateway "sidegate/internal/runtime"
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
		list.Fetch = fetch.RuleListFetchState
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
// the flows of every slot with that rule. A new URL is fetched at once, on no validator of the old one,
// and the list keeps what it last held until that fetch is accepted.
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
		remote.RefreshEvery, remote.Paused = in.Remote.RefreshEvery, in.Remote.Paused
		if was := remote.Location; !in.Remote.URL.IsZero() {
			remote.Location = listSecretRef(cmd.ID, in.Remote.URL)
			if remote.Location != was {
				secrets[remote.Location] = in.Remote.URL
				fetchNow, next.Fetch = true, domain.RuleListFetchState{UpdatedAt: current.Fetch.UpdatedAt}
				if was != "" {
					dropped = append(dropped, was)
				}
			}
		}
		next.Origin = domain.RemoteRuleList(remote)
	case in.Manual.Parsed != nil:
		next.Origin = domain.ManualRuleList(domain.RuleListManual{Text: in.Manual.Text})
		next.Snapshot = *in.Manual.Parsed
		if next.Snapshot.Digest != current.Snapshot.Digest {
			if c.rulesTooLarge(c.state.slots, c.snapshotsWith(next)) {
				return rulesTooLarge()
			}
			c.reroute(s, slotsOf(c.world.listUsedBy(cmd.ID)))
		}
	case !exists:
		return refuse(KindValidation, RefusedNoText, "A new rule list needs text.")
	}
	s.tx.RuleLists = []domain.RuleList{next.RuleList}
	switch {
	case in.Remote != nil:
		s.tx.ListFetches = map[domain.RuleListID]ruleListFetch{cmd.ID: next.stored()}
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

// startListFetches hands out the rule lists that are due.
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
		c.listJobs <- rulelist.Request{Basis: rulelist.Basis{List: id, Revision: list.Revision}, Location: c.state.secrets[remote.Location], State: list.Fetch}
	}
}

// applyListRefresh commits a fetch's snapshot with its next fetch state, so a crash never keeps a
// validator whose body was not accepted. A refresh of a deleted list or an older revision is dropped,
// and one that would take the slots' rules past what the core takes is a failure that keeps the list as
// it was. A failure the WAN explains leaves the fetch state alone and tries again soon, as a source's
// does. It ends no flows: a list its host changed isn't the owner's change.
func (c *controller) applyListRefresh(ctx context.Context, r rulelist.Refresh) error {
	id := r.Basis.List
	defer c.listQueue.Finished(id)
	list, ok := c.state.lists[id]
	if !ok || list.Revision != r.Basis.Revision {
		return nil
	}
	now := c.now()
	if r.Outcome == catalogue.FetchFailed && !c.evidence.wan.upThroughout(c.listQueue.Since(id)) {
		c.listQueue.Set(id, now.Add(time.Minute))
		return nil
	}
	next := list
	if r.Outcome == catalogue.Updated {
		next.Snapshot = r.Snapshot
		if next.Snapshot.Digest != list.Snapshot.Digest && c.rulesTooLarge(c.state.slots, c.snapshotsWith(next)) {
			r = r.Refuse(list.Fetch, catalogue.FailRulesTooLarge)
			next.Snapshot = list.Snapshot
		}
	}
	next.Fetch = r.Next
	tx := transaction{ListFetches: map[domain.RuleListID]ruleListFetch{id: next.stored()}}
	if next.Snapshot.Digest != list.Snapshot.Digest {
		tx.ListEntries = map[domain.RuleListID]domain.RuleListSnapshot{id: next.Snapshot}
	}
	if err := c.store.commit(ctx, tx); err != nil {
		return err
	}
	c.state.lists[id] = next
	c.listQueue.Set(id, next.due())
	c.publish(now)
	return nil
}

// snapshotsWith reads each list's entries, but next's as it is about to be.
func (c *controller) snapshotsWith(next ruleListState) func(domain.RuleListID) domain.RuleListSnapshot {
	return func(id domain.RuleListID) domain.RuleListSnapshot {
		if id == next.ID {
			return next.Snapshot
		}
		return c.state.lists[id].Snapshot
	}
}

func (c *controller) snapshotOf(id domain.RuleListID) domain.RuleListSnapshot {
	return c.state.lists[id].Snapshot
}

// rulesTooLarge says the rules of rows, on these entries, are more than one rewrite can carry to the core.
// What each route is on is left out: it adds a few bytes a route, of the 1.25 MiB the cap leaves the core's
// own limit. So a routing that was accepted never grows past the cap by itself, and a write that only
// takes from it is always accepted.
func (c *controller) rulesTooLarge(rows map[domain.SlotID]slotRow, entries func(domain.RuleListID) domain.RuleListSnapshot) bool {
	var targets []gateway.SlotTarget
	for _, id := range slices.Sorted(maps.Keys(rows)) {
		row := rows[id]
		target := gateway.SlotTarget{Slot: row.Slot}
		for _, use := range row.uses() {
			if use.Rule != "" {
				list := entries(use.List)
				target.Rules = append(target.Rules, gateway.RuleTarget{ID: use.Rule, ListDigest: list.Digest, Domains: list.Domains, IPs: list.IPs})
			}
		}
		if !row.Deleting {
			targets = append(targets, target)
		}
	}
	return gateway.RoutingWireEstimate(targets) > gateway.MaxRoutingBytes
}

func rulesTooLarge() error {
	return refuse(KindValidation, RefusedRulesTooLarge, "Routing rules exceed core limit.")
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
	RefreshEverySeconds float64   `json:"refreshEverySeconds"`
	Paused              bool      `json:"paused"`
	Fetch               FetchDTO  `json:"fetch"`
	DueAt               time.Time `json:"dueAt"`
}

func ruleListView(l ruleListState, w world) RuleListView {
	view := RuleListView{ID: l.ID, Revision: l.Revision, Name: l.Name, Origin: RuleListOriginDTO{Kind: "manual"},
		DomainCount: len(l.Snapshot.Domains), IPCount: len(l.Snapshot.IPs), Skipped: l.Snapshot.Skipped, UsedBy: usageRefs(w.listUsedBy(l.ID))}
	if remote, ok := l.Origin.Remote(); ok {
		view.Origin = RuleListOriginDTO{Kind: "remote", RuleListRemoteDTO: &RuleListRemoteDTO{RefreshEverySeconds: remote.RefreshEvery.Seconds(), Paused: remote.Paused,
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

// ruleListOriginInputDTO is either arm of the input's origin, by Kind. A null URL or text leaves the stored one.
type ruleListOriginInputDTO struct {
	Kind                string  `json:"kind"`
	URL                 *string `json:"url"`
	RefreshEverySeconds float64 `json:"refreshEverySeconds"`
	Paused              bool    `json:"paused"`
	Text                *string `json:"text"`
}

// parseCreateRuleList reads a create, whose id is the daemon's to make.
func parseCreateRuleList(r *http.Request, body []byte) (Command, *Answer) {
	expected, refused := precondition(r)
	switch {
	case refused != nil:
		return nil, refused
	case r.Header.Get("If-None-Match") != "*":
		return nil, webRefusal(http.StatusPreconditionRequired, "validation", RefusedNoRevision, "Send If-None-Match: * to create.")
	}
	return parseRuleList(body, PutRuleList{Expected: expected, ID: newRuleListID()})
}

func parsePutRuleList(r *http.Request, body []byte) (Command, *Answer) {
	expected, refused := precondition(r)
	if refused != nil {
		return nil, refused
	}
	return parseRuleList(body, PutRuleList{Expected: replaceable(r, expected), ID: domain.RuleListID(r.PathValue("id"))})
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
	every := time.Duration(dto.RefreshEverySeconds * float64(time.Second))
	if every == 0 {
		every = catalogue.DefaultRefresh
	}
	if every < catalogue.MinRefresh || every > catalogue.MaxRefresh {
		return nil, invalid(RefusedBadRefresh, "A rule list refreshes every 15 minutes to 7 days.")
	}
	input := &RuleListRemoteInput{RefreshEvery: every, Paused: dto.Paused}
	if dto.URL != nil {
		u, err := url.Parse(*dto.URL)
		switch {
		case *dto.URL == "":
			return nil, invalid(RefusedNoURL, "A rule list needs a URL.")
		case err != nil || !catalogue.SourceURL(u) || u.Hostname() == "":
			return nil, invalid(RefusedNotHTTPS, "The rule list URL must be an https address.")
		}
		input.URL = domain.NewSecret(*dto.URL)
	}
	return input, nil
}
