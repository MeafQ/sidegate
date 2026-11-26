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
	// Initial carries the snapshot and validators from a synchronous fetch before commit (HTTP create
	// or URL change). Nil when the URL is unchanged or when a controller test drives fetches itself.
	Initial *RuleListInitial
	// ReadFirst says the URL is read before the write lands, as every write over HTTP is: a write that
	// makes the list or gives it this URL without Initial was read against a list that has changed since.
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
				switch {
				case in.Remote.Initial == nil && in.Remote.ReadFirst && exists:
					return stale(uint64(current.Revision))
				case in.Remote.Initial == nil && in.Remote.ReadFirst:
					// The list the request saw was deleted since, so its URL was never read.
					return stale(c.state.retired[retiredList(cmd.ID)])
				case in.Remote.Initial != nil:
					next.Snapshot, next.Fetch = in.Remote.Initial.Snapshot, in.Remote.Initial.Fetch
					if exists && next.Snapshot.Digest != current.Snapshot.Digest {
						c.reroute(s, c.world.slotsUsingList(cmd.ID))
					}
				default:
					fetchNow, next.Fetch = true, domain.RuleListFetchState{UpdatedAt: current.Fetch.UpdatedAt}
				}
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

// syncListFetchTimeout bounds a synchronous remote rule-list fetch before save, leaving plenty of
// room inside the page's 30 s write timeout.
const syncListFetchTimeout = 15 * time.Second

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
	cmd.Input.Remote.ReadFirst = !cmd.Input.Remote.URL.IsZero()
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
		if !cmd.Input.Remote.URL.IsZero() && listSecretRef(cmd.ID, cmd.Input.Remote.URL) != curRemote.Location {
			needFetch = true
		}
	}
	if needFetch {
		fetchCtx, cancel := context.WithTimeout(r.Context(), syncListFetchTimeout)
		defer cancel()
		res := w.app.fetchRuleList(fetchCtx, rulelist.Request{Location: cmd.Input.Remote.URL})
		if r.Context().Err() != nil {
			return nil, nil
		}
		if res.Outcome != catalogue.Updated {
			return nil, fetchRefused(catalogue.FailureCode(res.Next.Failure))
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
