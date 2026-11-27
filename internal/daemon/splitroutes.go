package daemon

import (
	"fmt"
	"maps"
	"net/http"
	"slices"
	"strings"

	"sidegate/internal/domain"
)

// PutSplitRoute creates a split route when Expected is zero, and replaces one otherwise.
type PutSplitRoute struct {
	Request  domain.RequestID
	Expected domain.IntentRevision
	ID       domain.SplitRouteID
	Name     string
	Default  domain.Exit
	Rules    []domain.SlotRule
}

type DeleteSplitRoute struct {
	Request  domain.RequestID
	Expected domain.IntentRevision
	ID       domain.SplitRouteID
}

func (cmd PutSplitRoute) request() domain.RequestID    { return cmd.Request }
func (cmd DeleteSplitRoute) request() domain.RequestID { return cmd.Request }

func (cmd PutSplitRoute) digest() string {
	def, _ := encodeExit(cmd.Default)
	text := fmt.Sprintf("split %s %d %q %s", cmd.ID, cmd.Expected, cmd.Name, def)
	for _, r := range cmd.Rules {
		exit, _ := encodeExit(r.Exit)
		text += fmt.Sprintf(" %s %s %s", r.ID, r.List, exit)
	}
	return text
}

func (cmd DeleteSplitRoute) digest() string {
	return fmt.Sprintf("delsplit %s %d", cmd.ID, cmd.Expected)
}

func (cmd PutSplitRoute) answer(_ *controller, s *stage) (int, any) {
	return http.StatusOK, splitRouteView(s.next.splits[cmd.ID], s.next)
}

func (cmd DeleteSplitRoute) answer(*controller, *stage) (int, any) { return answered() }

func splitGone() error {
	return refuse(KindNotFound, RefusedSplitRouteGone, "That split route is gone.")
}

func (c *controller) splitNameTaken(id domain.SplitRouteID, key string) bool {
	for other, sr := range c.world.splits {
		if other != id && nameKey(sr.Name) == key {
			return true
		}
	}
	return false
}

func (cmd PutSplitRoute) perform(c *controller, s *stage) error {
	current, exists := c.world.splits[cmd.ID]
	switch {
	case exists && cmd.Expected == 0:
		return stale(uint64(current.Revision))
	case !exists && cmd.Expected != 0:
		return splitGone()
	case exists && domain.IntentRevision(current.Revision) != cmd.Expected:
		return stale(uint64(current.Revision))
	}
	if !exists {
		if err := validateID(string(cmd.ID), "split route"); err != nil {
			return err
		}
	}
	if strings.TrimSpace(cmd.Name) == "" {
		return refuse(KindValidation, RefusedNoName, "A split route needs a name.")
	}
	if name := nameKey(cmd.Name); (!exists || nameKey(current.Name) != name) && c.splitNameTaken(cmd.ID, name) {
		return refuse(KindValidation, RefusedNameTaken, "That name is already in use.")
	}
	if !exists && len(cmd.Rules) == 0 {
		return refuse(KindValidation, RefusedNoRule, "A new split route needs at least one rule.")
	}
	rev := current.Revision + 1
	if !exists {
		rev = domain.SplitRouteRevision(c.state.retired[retiredSplit(cmd.ID)]) + 1
	}
	sr, err := domain.NewSplitRoute(cmd.ID, rev, cmd.Name, cmd.Default, cmd.Rules)
	if err != nil {
		return splitRouteRefused(err)
	}
	if !exists || current.Default != sr.Default {
		if err := admitLeafExit(sr.Default, c.world, c.state.sources); err != nil {
			return err
		}
	}
	if err := c.admitSplitRules(current, exists, sr.Rules); err != nil {
		return err
	}
	beforeSplits := c.world.splits
	nextSplits := maps.Clone(beforeSplits)
	if nextSplits == nil {
		nextSplits = map[domain.SplitRouteID]domain.SplitRoute{}
	}
	nextSplits[cmd.ID] = sr
	s.tx.SplitRoutes = append(s.tx.SplitRoutes, sr)

	var affected []domain.SlotID
	afterRows := maps.Clone(c.state.slots)
	matchChanged := exists && !sameSplitMatches(current, sr)
	for _, id := range slices.Sorted(maps.Keys(c.state.slots)) {
		row := c.state.slots[id]
		if row.Deleting {
			continue
		}
		sid, isSplit := row.Slot.Intent.Exit().Split()
		if !isSplit || sid != cmd.ID {
			continue
		}
		beforeRow := row
		if matchChanged {
			row.RoutingOp = c.routingOp(id, s.now)
		}
		row = c.dropRules(s, beforeRow, row, beforeSplits, nextSplits)
		afterRows[id] = row
		affected = append(affected, id)
		s.tx.Slots = append(s.tx.Slots, row)
	}
	if len(affected) > 0 {
		c.rehomeRows(s, c.state.slots, afterRows, beforeSplits, nextSplits, affected)
		changedSlots := make(map[domain.SlotID]slotRow, len(affected))
		for _, id := range affected {
			changedSlots[id] = afterRows[id]
		}
		s.then(func() {
			for id, row := range changedSlots {
				c.state.slots[id] = row
			}
		})
	}
	uses := usesOf(afterRows, nextSplits)
	s.next = s.next.with(worldChange{splits: []domain.SplitRoute{sr}, uses: uses})
	c.settleListUse(s, nextSplits)
	return nil
}

// splitRouteRefused is the refusal of what domain.NewSplitRoute refused.
func splitRouteRefused(err error) error {
	switch err {
	case domain.ErrTooManyRules:
		return refuse(KindValidation, RefusedTooManyRules, sentence(err))
	case domain.ErrDuplicateRuleList:
		return refuse(KindValidation, RefusedDuplicateList, sentence(err))
	case domain.ErrNoName:
		return refuse(KindValidation, RefusedNoName, sentence(err))
	}
	return refuse(KindValidation, RefusedMalformed, sentence(err))
}

// admitSplitRules refuses a rule on a list that isn't there or was never read, one newly on a list
// whose bucket its profile no longer holds, and one pointed newly at an Exit a route can't take. A
// rule the split route had on such a list, by its ID, keeps it.
func (c *controller) admitSplitRules(before domain.SplitRoute, exists bool, rules []domain.SlotRule) error {
	was := map[domain.RuleID]domain.SlotRule{}
	if exists {
		for _, rule := range before.Rules {
			was[rule.ID] = rule
		}
	}
	for _, rule := range rules {
		list, known := c.state.lists[rule.List]
		old, had := was[rule.ID]
		switch {
		case !known:
			return refuse(KindValidation, RefusedRuleListGone, "That rule list is gone.")
		case list.Snapshot.Empty():
			return refuse(KindValidation, RefusedRuleListEmpty, "Rule list has no entries loaded yet.")
		case list.State != nil && list.State.RemovedUpstream && (!had || old.List != rule.List):
			return refuse(KindValidation, RefusedBucketRemoved, fmt.Sprintf("%s's bucket is no longer in its routing profile.", list.Name))
		}
		if had && old.Exit == rule.Exit {
			continue
		}
		if err := admitLeafExit(rule.Exit, c.world, c.state.sources); err != nil {
			return err
		}
	}
	return nil
}

// sameSplitMatches says two split routes' rules match the same lists in the same order, whatever their
// Exits are.
func sameSplitMatches(a, b domain.SplitRoute) bool {
	return slices.EqualFunc(a.Rules, b.Rules, func(x, y domain.SlotRule) bool { return x.ID == y.ID && x.List == y.List })
}

func (cmd DeleteSplitRoute) perform(c *controller, s *stage) error {
	current, exists := c.world.splits[cmd.ID]
	switch {
	case !exists:
		return splitGone()
	case cmd.Expected != 0 && domain.IntentRevision(current.Revision) != cmd.Expected:
		return stale(uint64(current.Revision))
	}
	if used := c.world.splitUsedBy(cmd.ID); len(used) > 0 {
		refs := make([]Reference, 0, len(used))
		for _, slotID := range used {
			refs = append(refs, Reference{Slot: slotID})
		}
		return c.refuseReferenced("This split route", refs, "Change their Exit first.")
	}
	key := retiredSplit(cmd.ID)
	s.tx.DeletedSplits = []domain.SplitRouteID{cmd.ID}
	s.tx.Retired = map[string]uint64{key: uint64(current.Revision)}
	s.next = s.next.with(worldChange{removedSplits: []domain.SplitRouteID{cmd.ID}})
	s.then(func() { c.state.retired[key] = uint64(current.Revision) })
	rest := maps.Clone(c.world.splits)
	delete(rest, cmd.ID)
	c.settleListUse(s, rest)
	return nil
}

// SplitRuleDTO is schema.ts's SplitRuleView: one rule of a split route.
type SplitRuleDTO struct {
	ID   domain.RuleID     `json:"id"`
	List domain.RuleListID `json:"list"`
	Exit ExitDTO           `json:"exit"`
}

// SplitRouteView is schema.ts's SplitRouteView.
type SplitRouteView struct {
	ID       domain.SplitRouteID       `json:"id"`
	Revision domain.SplitRouteRevision `json:"revision"`
	Name     string                    `json:"name"`
	Default  ExitDTO                   `json:"default"`
	Rules    []SplitRuleDTO            `json:"rules"`
	UsedBy   []domain.SlotID           `json:"usedBy"`
}

func splitRouteView(sr domain.SplitRoute, w world) SplitRouteView {
	rules := make([]SplitRuleDTO, 0, len(sr.Rules))
	for _, r := range sr.Rules {
		rules = append(rules, SplitRuleDTO{ID: r.ID, List: r.List, Exit: exitDTO(r.Exit)})
	}
	return SplitRouteView{
		ID: sr.ID, Revision: sr.Revision, Name: sr.Name, Default: exitDTO(sr.Default),
		Rules: rules, UsedBy: w.splitUsedBy(sr.ID),
	}
}

// SplitRouteInputDTO is schema.ts's SplitRouteInput.
type SplitRouteInputDTO struct {
	Name    string             `json:"name"`
	Default ExitDTO            `json:"default"`
	Rules   []SlotRuleInputDTO `json:"rules"`
}

func parsePutSplitRoute(r *http.Request, body []byte) (Command, *Answer) {
	expected, refused := precondition(r)
	if refused != nil {
		return nil, refused
	}
	var dto SplitRouteInputDTO
	if refused := decode(body, &dto); refused != nil {
		return nil, refused
	}
	if dto.Rules == nil {
		return nil, webRefusal(http.StatusBadRequest, "validation", RefusedMalformed, "A split route's rules is a list, [] for none.")
	}
	def, err := dto.Default.admit()
	if err != nil {
		return nil, admission(err)
	}
	if def.IsSplit() {
		return nil, invalid(RefusedMalformed, sentence(domain.ErrNestedSplitRoute))
	}
	rules := make([]domain.SlotRule, 0, len(dto.Rules))
	for _, rr := range dto.Rules {
		rule := domain.SlotRule{ID: rr.ID, List: rr.List}
		if rule.ID == "" {
			rule.ID = newRuleID()
		} else if err := validateID(string(rule.ID), "rule"); err != nil {
			return nil, admission(err)
		}
		if rule.Exit, err = rr.Exit.admit(); err != nil {
			return nil, admission(err)
		}
		if rule.Exit.IsSplit() {
			return nil, invalid(RefusedMalformed, sentence(domain.ErrNestedSplitRoute))
		}
		rules = append(rules, rule)
	}
	return PutSplitRoute{
		Expected: replaceable(r, expected),
		ID:       domain.SplitRouteID(r.PathValue("id")),
		Name:     dto.Name,
		Default:  def,
		Rules:    rules,
	}, nil
}
