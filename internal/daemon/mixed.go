package daemon

import (
	"fmt"
	"net/http"
	"slices"

	"sidegate/internal/domain"
)

type putMixedProxy struct {
	expected uint64
	settings domain.MixedProxySettings
}

func (cmd putMixedProxy) request() domain.RequestID { return "" }

func (cmd putMixedProxy) digest() string {
	return fmt.Sprintf("mixed %d %#v", cmd.expected, cmd.settings)
}

func (cmd putMixedProxy) answer(_ *controller, s *stage) (int, any) { return settingsAnswer(s) }

func (cmd putMixedProxy) perform(c *controller, s *stage) error {
	if cmd.expected != c.state.settingsRevision {
		return stale(c.state.settingsRevision)
	}
	mixed, err := cmd.settings.Normalize()
	if err != nil {
		return refuse(KindValidation, RefusedMixedProxy, err.Error())
	}
	if mixed.Enabled {
		if mixed.Group != "" {
			if _, ok := c.world.groups[mixed.Group]; !ok {
				return refuse(KindValidation, RefusedGroupGone, "That group is gone.")
			}
		} else if lineage, ok := c.world.catalogue.Lookup(mixed.Server); !ok || lineage.Presence != domain.Present {
			return refuse(KindValidation, RefusedServerGone, "That server is no longer listed.")
		}
	}
	if group, previous := mixed.ActiveGroup(), c.world.mixedGroup; group != previous {
		s.next = s.next.with(worldChange{mixedGroup: &group})
		if group != "" {
			owner := domain.GroupOwner(group)
			if _, exists := c.state.owners[owner]; !exists {
				c.stageOwner(s, owner, c.newOwner(routeState{}, policyMemory{}))
			}
		}
		if previous != "" {
			owner := domain.GroupOwner(previous)
			if !slices.ContainsFunc(c.world.uses, func(use exitUse) bool { return use.owner() == owner }) {
				s.tx.DeletedOwners = append(s.tx.DeletedOwners, owner)
				s.then(func() { delete(c.state.owners, owner) })
			}
		}
	}
	settings := c.state.settings
	settings.MixedProxy = mixed
	c.storeSettings(s, settings)
	return nil
}

func (c *controller) mixedServer(settings domain.MixedProxySettings) domain.ServerRef {
	if !settings.Enabled {
		return domain.ServerRef{}
	}
	if settings.Group != "" {
		ref, _ := c.state.owners[domain.GroupOwner(settings.Group)].Selection.Server()
		return ref
	}
	if l, ok := c.world.catalogue.Lookup(settings.Server); ok && l.Presence == domain.Present {
		return l.Ref
	}
	return domain.ServerRef{}
}

func parsePutMixedProxy(r *http.Request, body []byte) (Command, *Answer) {
	expected, refused := precondition(r)
	if refused != nil {
		return nil, refused
	}
	if r.Header.Get("If-None-Match") == "*" {
		expected = noRevision
	}
	var dto struct {
		domain.MixedProxySettings
		Enabled *bool `json:"enabled"`
	}
	if refused := decode(body, &dto); refused != nil {
		return nil, refused
	}
	if dto.Enabled == nil {
		return nil, malformed()
	}
	dto.MixedProxySettings.Enabled = *dto.Enabled
	return putMixedProxy{expected: uint64(expected), settings: dto.MixedProxySettings}, nil
}
