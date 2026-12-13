package daemon

import (
	"slices"
	"strings"

	"sidegate/internal/domain"
)

// perform stores a group's name, rule and ticks together, so an edit moves its membership and its
// filter in one write and one revision. A tick it adds must be of a server this gateway knows and
// still has. One it keeps may be of a server since gone, and one it drops may be of any.
func (cmd PutGroup) perform(c *controller, s *stage) error {
	current, exists := c.world.groups[cmd.ID]
	switch {
	case exists && cmd.Expected == 0:
		return stale(uint64(current.Revision))
	case !exists && cmd.Expected != 0:
		return refuse(KindNotFound, RefusedGroupGone, "That group is gone.")
	case exists && domain.IntentRevision(current.Revision) != cmd.Expected:
		return stale(uint64(current.Revision))
	}
	if cmd.Ticked == nil {
		return refuse(KindValidation, RefusedMalformed, tickedList)
	}
	if strings.TrimSpace(cmd.Name) == "" {
		return refuse(KindValidation, RefusedNoName, "A group needs a name.")
	}
	if !exists {
		if err := validateID(string(cmd.ID), "group"); err != nil {
			return err
		}
	}
	members, err := c.admitMembers(cmd.Members)
	if err != nil {
		return err
	}
	ticked, err := domain.AdmitTicked(cmd.Ticked)
	if err != nil {
		return refuse(KindValidation, RefusedMalformed, sentence(err))
	}
	added := slices.DeleteFunc(slices.Clone(ticked), func(id domain.LineageID) bool {
		_, kept := slices.BinarySearch(current.Ticked, id)
		return kept
	})
	if err := c.admitTicks(added); err != nil {
		return err
	}
	g := domain.Group{ID: cmd.ID, Revision: current.Revision + 1, Name: cmd.Name, Members: members, Ticked: ticked}
	if !exists {
		g.Revision = domain.GroupRevision(c.state.retired[retiredGroup(cmd.ID)]) + 1
		if g.Bare() {
			return refuse(KindValidation, RefusedNoRule, "A new group needs a filter, or Box is ticked with a server ticked.")
		}
	}
	s.tx.Groups = append(s.tx.Groups, g)
	s.next = s.next.with(worldChange{groups: []domain.Group{g}})
	return nil
}

// tickedList is the refusal of a group write that leaves its ticks out.
const tickedList = "A group's ticked is a list, [] for none."

// admitMembers runs the rule a source's delete runs, for an editor opened before that delete. A
// condition dropping one of several sources is silent. One left with none would widen to any source,
// so the owner chooses.
func (c *controller) admitMembers(m domain.Members) (domain.Members, error) {
	g := domain.Group{Members: m}
	var gone []domain.SourceID
	for _, id := range m.Sources.Values {
		if _, known := c.state.sources[id]; !known {
			gone = append(gone, id)
		}
	}
	for _, id := range gone {
		next, _, removed := g.WithoutSource(id, c.world.catalogue)
		if removed {
			return domain.Members{}, refuse(KindValidation, RefusedSourcesGone, "Every source this group named is gone. Choose a source.")
		}
		g = next
	}
	return g.Members, nil
}

// admitTicks lets a write tick only servers this gateway knows and still has.
func (c *controller) admitTicks(ids []domain.LineageID) error {
	for _, id := range ids {
		if l, known := c.world.catalogue.Lookup(id); !known || l.Presence == domain.Tombstone {
			return refuse(KindValidation, RefusedServerGone, "That server is gone.")
		}
	}
	return nil
}

func (cmd DeleteGroup) perform(c *controller, s *stage) error {
	current, exists := c.world.groups[cmd.ID]
	switch {
	case !exists:
		return refuse(KindNotFound, RefusedGroupGone, "That group is gone.")
	case cmd.Expected != 0 && domain.IntentRevision(current.Revision) != cmd.Expected:
		return stale(uint64(current.Revision))
	}
	if used := c.world.usedBy(cmd.ID); len(used) > 0 {
		return c.refuseReferenced("This group", used, "Change their Exit first.")
	}
	s.tx.DeletedGroups = []domain.GroupID{cmd.ID}
	key := retiredGroup(cmd.ID)
	s.tx.Retired = map[string]uint64{key: uint64(current.Revision)}
	s.next = s.next.with(worldChange{removed: []domain.GroupID{cmd.ID}})
	s.then(func() { c.state.retired[key] = uint64(current.Revision) })
	return nil
}
