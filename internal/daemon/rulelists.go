package daemon

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"time"

	"sidegate/internal/catalogue"
	"sidegate/internal/domain"
	"sidegate/internal/rulelist"
)

// RuleListManualInput carries pasted text with what the handler parsed from it, so a large paste can't
// stall the controller. A nil Parsed keeps the stored text.
type RuleListManualInput struct {
	Text   string
	Parsed *domain.RuleListSnapshot
}

// RuleListFromInput is a list picked of a source. A new bundle's list, or new tags of one, come with a
// read of the bundle made before the commit for every list of it, this one as the write would leave it.
type RuleListFromInput struct {
	SourceID domain.RuleSourceID
	Pick     domain.RuleListPick
	Read     *rulelist.SourceRead
}

// PutRuleList creates a rule list when Expected is zero, and replaces one otherwise. Exactly one of
// Manual or From is set.
type PutRuleList struct {
	Request  domain.RequestID
	Expected domain.IntentRevision
	ID       domain.RuleListID
	Name     string
	Manual   *RuleListManualInput
	From     *RuleListFromInput
}

// DeleteRuleList deletes a list. A single source's list, and a bundle's last, go with their source,
// so their delete names the source's revision too.
type DeleteRuleList struct {
	Request        domain.RequestID
	Expected       domain.IntentRevision
	ID             domain.RuleListID
	SourceRevision *domain.RuleSourceRevision
}

func (cmd PutRuleList) request() domain.RequestID    { return cmd.Request }
func (cmd DeleteRuleList) request() domain.RequestID { return cmd.Request }

func (cmd PutRuleList) digest() string {
	text := fmt.Sprintf("list %s %d %q", cmd.ID, cmd.Expected, cmd.Name)
	if f := cmd.From; f != nil {
		text += fmt.Sprintf(" from %s %s %s %s", f.SourceID, f.Pick.Kind(), strings.Join(f.Pick.Tags(), ","), f.Pick.Bucket())
	}
	if m := cmd.Manual; m != nil {
		text += " manual " + m.Text
	}
	return text
}

func (cmd DeleteRuleList) digest() string {
	text := fmt.Sprintf("dellist %s %d", cmd.ID, cmd.Expected)
	if cmd.SourceRevision != nil {
		text += fmt.Sprintf(" source %d", *cmd.SourceRevision)
	}
	return text
}

func (cmd PutRuleList) answer(c *controller, s *stage) (int, any) {
	for _, l := range s.tx.RuleLists {
		if l.ID == cmd.ID {
			return http.StatusOK, ruleListView(stagedList(c, s, l), s.next)
		}
	}
	return http.StatusOK, ruleListView(c.state.lists[cmd.ID], s.next)
}

func (cmd DeleteRuleList) answer(*controller, *stage) (int, any) { return answered() }

// newID is a random id for what the daemon names itself.
func newID() string {
	raw := make([]byte, 8)
	rand.Read(raw) // Never fails since Go 1.24.
	return hex.EncodeToString(raw)
}

func newRuleID() domain.RuleID { return domain.RuleID(newID()) }

func listGone() error { return refuse(KindNotFound, RefusedRuleListGone, "That rule list is gone.") }

// errReadOutrun refuses a write whose read of its source a commit of that source outran. It is no
// refusal the key keeps: nothing is stored, and the handler decides the write again of a fresh read.
var errReadOutrun = errors.New("a commit of the rule source landed while the write read it")

// perform stores a list. Pasted text that changes what a rule matches ends the flows of every slot
// with that rule. A list picked of a bundle is made, or picks new tags, only of the read that came
// with it, which every other list of the bundle takes too. A single source's list is named as its
// source is, so a new name of one is the other's. A snapshot the routing has no room for is refused.
func (cmd PutRuleList) perform(c *controller, s *stage) error {
	current, exists := c.state.lists[cmd.ID]
	_, wasManual := current.Origin.Manual()
	switch {
	case exists && cmd.Expected == 0:
		return stale(uint64(current.Revision))
	case !exists && cmd.Expected != 0:
		return listGone()
	case exists && domain.IntentRevision(current.Revision) != cmd.Expected:
		return stale(uint64(current.Revision))
	case strings.TrimSpace(cmd.Name) == "":
		return refuse(KindValidation, RefusedNoName, "A rule list needs a name.")
	case (cmd.Manual == nil) == (cmd.From == nil):
		return refuse(KindValidation, RefusedMalformed, "A rule list is pasted text or picked of a rule source.")
	case exists && wasManual != (cmd.Manual != nil):
		return refuse(KindValidation, RefusedOriginFixed, "A rule list can't change between pasted text and a rule source.")
	}
	if !exists {
		if err := validateID(string(cmd.ID), "rule list"); err != nil {
			return err
		}
	}
	if name := nameKey(cmd.Name); (!exists || nameKey(current.Name) != name) && c.listNames(map[domain.RuleListID]bool{cmd.ID: true})[name] {
		return refuse(KindValidation, RefusedNameTaken, "That name is already in use.")
	}
	next := current
	next.ID, next.Name, next.Revision = cmd.ID, strings.TrimSpace(cmd.Name), current.Revision+1
	if next.Name != current.Name {
		next.AutoNamed = false
	}
	if !exists {
		next.Revision = domain.RuleListRevision(c.state.retired[retiredList(cmd.ID)]) + 1
	}
	if cmd.From != nil {
		return c.putPicked(s, cmd, current, exists, next)
	}
	switch {
	case cmd.Manual.Parsed != nil:
		next.Origin = domain.ManualRuleList(domain.RuleListManual{Text: cmd.Manual.Text})
		next.Snapshot = *cmd.Manual.Parsed
	case !exists:
		return refuse(KindValidation, RefusedNoText, "A new rule list needs text.")
	}
	ch := sourceChange{lists: map[domain.RuleListID]ruleListState{cmd.ID: next}}
	if next.Snapshot.Digest != current.Snapshot.Digest {
		ch.moved = []domain.RuleListID{cmd.ID}
	}
	if !c.admitsChange(ch) {
		return overBudget()
	}
	s.tx.RuleLists = []domain.RuleList{next.RuleList}
	if cmd.Manual.Parsed != nil {
		s.tx.ListSnapshots = map[domain.RuleListID]domain.RuleListSnapshot{cmd.ID: next.Snapshot}
	}
	if len(ch.moved) > 0 {
		c.reroute(s, c.world.slotsUsingList(cmd.ID))
	}
	s.then(func() { c.state.lists[cmd.ID] = next })
	return nil
}

// putPicked stores a list picked of a source: a new list of a bundle, a list's new name, or a bundle
// list's new tags, which take the read that came with them and leave the bundle's other lists as they
// are. A read another commit of the source outran is errReadOutrun, which the handler reads again for.
// Its source, its kind of pick, and a profile's bucket never change.
func (c *controller) putPicked(s *stage, cmd PutRuleList, current ruleListState, exists bool, next ruleListState) error {
	in := *cmd.From
	src, known := c.state.ruleSources[in.SourceID]
	was, _ := current.pick()
	switch {
	case !known:
		return ruleSourceGone()
	case exists && (was.SourceID != in.SourceID || was.Pick.Kind() != in.Pick.Kind() || was.Pick.Bucket() != in.Pick.Bucket()):
		return refuse(KindValidation, RefusedOriginFixed, "A rule list keeps its rule source, and what kind of thing it picks of it.")
	case !exists && (src.Holds.Shape() != domain.ShapeBundle || in.Pick.Kind() != domain.PickTags):
		return refuse(KindValidation, RefusedNotBundle, "Only a bundle's tags make a list of their own.")
	}
	next.Origin = domain.FromSource(domain.FromRuleSource{SourceID: in.SourceID, Pick: in.Pick})
	if next.State == nil {
		next.State = &domain.RuleListState{}
	}
	children := childrenOf(c.state.lists, src.ID)
	ch := unchangedSource(src)
	if !exists || !in.Pick.Equal(was.Pick) {
		others := slices.DeleteFunc(slices.Clone(children), func(l ruleListState) bool { return l.ID == cmd.ID })
		asked := next
		asked.Revision = current.Revision // The handler asked of the list as it stood.
		edited := append(slices.Clone(others), next)
		read := in.Read
		switch {
		case read == nil || read.Basis.Revision != src.Revision || read.Basis.Members != membersOf(append(others, asked)):
			return stale(uint64(current.Revision))
		case read.Basis.FetchGen != c.fetchGens[src.ID]:
			return errReadOutrun
		case read.Outcome != catalogue.Updated:
			return readRefused(catalogue.FailureCode(read.Next.Failure), read.Next.MissingTags)
		}
		if kind, _ := src.Holds.Bundle(); read.Bundle != kind {
			return readRefused(catalogue.FailFormatChanged, nil)
		}
		got, ok := read.Lists[cmd.ID]
		if !ok {
			return readRefused(catalogue.FailUnknownFormat, nil)
		}
		if got.Failure != "" {
			return readRefused(got.Failure, got.Missing)
		}
		whole := c.readInto(src, edited, *read, readUse{now: s.now, forced: true})
		took, _ := whole.list(cmd.ID, c)
		if took.State == nil || took.State.Failure != "" {
			return readRefused(catalogue.FailureCode(took.State.Failure), took.State.MissingTags)
		}
		next.Snapshot, next.State = took.Snapshot, took.State
		// No commit of the source landed since the read, so it is as new as anything the lists hold.
		// Only this list takes it all the same, and the source's validators go, so the next refresh
		// reads the body for every list alike.
		ch.source.Fetch.ETag, ch.source.Fetch.LastModified = "", ""
		if slices.Contains(whole.moved, cmd.ID) {
			ch.moved = []domain.RuleListID{cmd.ID}
		}
	}
	ch.lists[cmd.ID] = next
	if in.Pick.Kind() == domain.PickWhole && ch.source.Name != next.Name {
		ch.source.Name, ch.source.Revision = next.Name, ch.source.Revision+1
	}
	if !c.admitsChange(ch) {
		return overBudget()
	}
	c.stageChange(s, ch, true)
	return nil
}

// perform deletes a list a split route doesn't match. A profile's list is the profile's, so it goes
// only as its bucket does. A single source's list, and a bundle's last, take their source with them.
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
	if from, picked := current.pick(); picked {
		src := c.state.ruleSources[from.SourceID]
		children := childrenOf(c.state.lists, src.ID)
		switch {
		case from.Pick.Kind() == domain.PickBucket && (current.State == nil || !current.State.RemovedUpstream):
			return refuse(KindValidation, RefusedProfileManaged, "A routing profile's list goes when its bucket does. Delete the rule source instead.")
		case from.Pick.Kind() == domain.PickWhole || from.Pick.Kind() == domain.PickTags && len(children) == 1:
			switch {
			case cmd.SourceRevision == nil:
				return &CommandError{Kind: KindPrecondition, Reason: RefusedSourceRevision,
					Message: "This list is its rule source's last, so deleting it deletes the source. Send ?sourceRevision.", Revision: uint64(src.Revision)}
			case *cmd.SourceRevision != src.Revision:
				return stale(uint64(src.Revision))
			}
			c.stageSourceDelete(s, src, children)
			return nil
		}
	}
	key := retiredList(cmd.ID)
	s.tx.Retired = map[string]uint64{key: uint64(current.Revision)}
	s.tx.DeletedLists = []domain.RuleListID{cmd.ID}
	s.then(func() {
		c.state.retired[key] = uint64(current.Revision)
		delete(c.state.lists, cmd.ID)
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

// settleListUse is what a split route's change makes of the lists it stops or starts matching: a
// profile's list removed upstream goes once no rule matches it, and a new one is news no more once one
// does.
func (c *controller) settleListUse(s *stage, splits map[domain.SplitRouteID]domain.SplitRoute) {
	used := map[domain.RuleListID]bool{}
	for _, sr := range splits {
		for _, rule := range sr.Rules {
			used[rule.List] = true
		}
	}
	for _, id := range slices.Sorted(mapKeys(c.state.lists)) {
		l := c.state.lists[id]
		switch {
		case l.State == nil:
		case l.State.RemovedUpstream && !used[id]:
			if s.tx.Retired == nil {
				s.tx.Retired = map[string]uint64{}
			}
			s.tx.DeletedLists = append(s.tx.DeletedLists, id)
			s.tx.Retired[retiredList(id)] = uint64(l.Revision)
			s.then(func() {
				c.state.retired[retiredList(id)] = uint64(l.Revision)
				delete(c.state.lists, id)
			})
		case used[id] && !l.State.AddedAt.IsZero():
			state := *l.State
			state.AddedAt = time.Time{}
			if s.tx.ListStates == nil {
				s.tx.ListStates = map[domain.RuleListID]domain.RuleListState{}
			}
			s.tx.ListStates[id] = state
			s.then(func() {
				l.State = &state
				c.state.lists[id] = l
			})
		}
	}
}

// RuleListView is schema.ts's RuleListView. A pasted list's text has a route of its own.
type RuleListView struct {
	ID          domain.RuleListID       `json:"id"`
	Revision    domain.RuleListRevision `json:"revision"`
	Name        string                  `json:"name"`
	Origin      RuleListOriginDTO       `json:"origin"`
	DomainCount int                     `json:"domainCount"`
	IPCount     int                     `json:"ipCount"`
	Skipped     int                     `json:"skipped"`
	State       *RuleListStateDTO       `json:"state"`
	UsedBy      []UsageRef              `json:"usedBy"`
}

// RuleListOriginDTO is { kind: "manual" } or { kind: "from", sourceId, pick }.
type RuleListOriginDTO struct {
	Kind     string               `json:"kind"`
	SourceID *domain.RuleSourceID `json:"sourceId,omitempty"`
	Pick     *RuleListPickDTO     `json:"pick,omitempty"`
}

// RuleListPickDTO is { kind: "whole" }, { kind: "tags", tags }, or { kind: "bucket", bucket }.
type RuleListPickDTO struct {
	Kind   domain.PickKind      `json:"kind"`
	Tags   []string             `json:"tags,omitempty"`
	Bucket domain.ProfileBucket `json:"bucket,omitempty"`
}

// RuleListStateDTO is what was last observed of a list picked of a source.
type RuleListStateDTO struct {
	UpdatedAt       *time.Time             `json:"updatedAt"`
	AddedAt         *time.Time             `json:"addedAt"`
	FailureCode     *catalogue.FailureCode `json:"failureCode"`
	MissingTags     []string               `json:"missingTags"`
	RemovedUpstream bool                   `json:"removedUpstream"`
}

func timeDTO(t time.Time) *time.Time {
	if t.IsZero() {
		return nil
	}
	return &t
}

func failureDTO(code string) *catalogue.FailureCode {
	if code == "" {
		return nil
	}
	f := catalogue.FailureCode(code)
	return &f
}

func ruleListView(l ruleListState, w world) RuleListView {
	view := RuleListView{ID: l.ID, Revision: l.Revision, Name: l.Name, Origin: RuleListOriginDTO{Kind: "manual"},
		DomainCount: len(l.Snapshot.Domains), IPCount: len(l.Snapshot.IPs), Skipped: l.Snapshot.Skipped, UsedBy: usageRefs(w.listUsedBy(l.ID))}
	if from, ok := l.pick(); ok {
		id := from.SourceID
		view.Origin = RuleListOriginDTO{Kind: "from", SourceID: &id, Pick: &RuleListPickDTO{Kind: from.Pick.Kind(), Tags: from.Pick.Tags(), Bucket: from.Pick.Bucket()}}
	}
	if st := l.State; st != nil {
		view.State = &RuleListStateDTO{UpdatedAt: timeDTO(st.UpdatedAt), AddedAt: timeDTO(st.AddedAt), FailureCode: failureDTO(st.Failure),
			MissingTags: append([]string{}, st.MissingTags...), RemovedUpstream: st.RemovedUpstream}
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

// refreshEvery is a source's interval as a write sends it, 0 for the default.
func refreshEvery(seconds float64) (time.Duration, *Answer) {
	every := time.Duration(seconds * float64(time.Second))
	if every == 0 {
		every = catalogue.DefaultRefresh
	}
	if every < catalogue.MinRefresh || every > catalogue.MaxRefresh {
		return 0, invalid(RefusedBadRefresh, "A rule source refreshes every 15 minutes to 7 days.")
	}
	return every, nil
}

// sourceURL is a rule source's URL as a write or an inspection sends it, in its canonical form.
func sourceURL(raw string) (catalogue.CanonicalURL, *Answer) {
	switch {
	case strings.TrimSpace(raw) == "":
		return catalogue.CanonicalURL{}, invalid(RefusedNoURL, "A rule source needs a URL.")
	case rulelist.IsDeeplink(raw):
		return catalogue.CanonicalURL{}, deeplinkRefused()
	}
	u, err := catalogue.ParseURL(raw)
	if err != nil {
		return catalogue.CanonicalURL{}, invalid(RefusedNotHTTPS, "The rule source's URL must be an https address.")
	}
	return u, nil
}

// pickedTags is the tags a write picks, each as a bundle matches it, sorted and once each: 1 to
// domain.MaxSelectedTags of them.
func pickedTags(tags []string) (domain.RuleListPick, *Answer) {
	seen := map[string]bool{}
	for _, tag := range tags {
		key := rulelist.TagKey(tag)
		if !rulelist.ValidTag(key) {
			return domain.RuleListPick{}, invalid(RefusedBadSelection, "A tag is letters, digits and - _ . ! only.")
		}
		seen[key] = true
	}
	pick, err := domain.TagsPick(slices.Sorted(mapKeys(seen)))
	if err != nil {
		return domain.RuleListPick{}, invalid(RefusedBadSelection, fmt.Sprintf("A rule list picks 1 to %d tags.", domain.MaxSelectedTags))
	}
	return pick, nil
}
