package daemon

import (
	"encoding/json"
	"fmt"
	"reflect"
	"slices"
	"time"

	"sidegate/internal/domain"
)

// change queues one invalidation per kind for the next publish. An ID is a hint
// only when the entire change is about that one item.
func (c *controller) change(kind string, slot domain.SlotID, source domain.SourceID) {
	if kind == "switch" {
		c.servedAt = time.Time{}
	}
	for i := range c.changes {
		e := &c.changes[i]
		if e.Kind != kind {
			continue
		}
		if e.Slot != nil && *e.Slot != slot {
			e.Slot = nil
		}
		if e.Source != nil && *e.Source != source {
			e.Source = nil
		}
		return
	}
	e := ChangeEvent{Kind: kind}
	if slot != "" {
		e.Slot = &slot
	}
	if source != "" {
		e.Source = &source
	}
	c.changes = append(c.changes, e)
}

// analyticsEvery spaces out analytics events, whose reads are the page's costliest.
const analyticsEvery = time.Minute

// diffed encodes each item by what keyed returns and calls changed once for each item whose encoding
// differs from seen's and once for each id seen holds that items lacks. A nil seen is the first
// publish, which is no news. It returns the encodings to hold until the next publish.
func diffed[ID comparable, T any](items []T, seen map[ID]string, keyed func(T) (ID, any), changed func(ID)) map[ID]string {
	now := make(map[ID]string, len(items))
	for _, item := range items {
		id, value := keyed(item)
		encoded, _ := json.Marshal(value)
		now[id] = string(encoded)
		if seen != nil && seen[id] != now[id] {
			changed(id)
		}
	}
	for id := range seen {
		if _, kept := now[id]; !kept {
			changed(id)
		}
	}
	return now
}

// stateFields leaves every field without its own invalidation, including new
// top-level fields. The publication time and command revision alone are quiet.
func stateFields(v View) View {
	v.GeneratedAt, v.Revision = time.Time{}, 0
	v.Slots, v.Sources, v.Groups, v.Routes, v.Lists = nil, nil, nil, nil, nil
	v.Host, v.BuiltIns = HostView{}, nil
	return v
}

// noteChanges compares what was just published with what the page last heard about, so
// every way a slot or a source can change says so, and nothing else does.
func (c *controller) noteChanges(previous *View, view View, now time.Time) {
	if previous != nil && !reflect.DeepEqual(stateFields(*previous), stateFields(view)) {
		c.change("state", "", "")
	}
	c.seenSlots = diffed(view.Slots, c.seenSlots, func(s SlotView) (domain.SlotID, any) {
		// A backup's rank moves with every Ping sample. Its membership is news.
		s.Backups = slices.Sorted(slices.Values(s.Backups))
		return s.ID, s
	}, func(id domain.SlotID) { c.change("slot", id, "") })
	c.seenSubs = diffed(view.Sources, c.seenSubs, func(s SourceView) (domain.SourceID, any) { return s.ID, s },
		func(id domain.SourceID) { c.change("source", "", id) })
	c.seenGroups = diffed(view.Groups, c.seenGroups, func(g GroupView) (domain.GroupID, any) { return g.ID, g },
		func(domain.GroupID) { c.change("group", "", "") })
	c.seenRoutes = diffed(view.Routes, c.seenRoutes, func(r RouteView) (domain.RouteID, any) { return r.ID, r },
		func(domain.RouteID) { c.change("route", "", "") })
	c.seenLists = diffed(view.Lists, c.seenLists, func(l MatchSourceView) (domain.MatchSourceID, any) { return l.ID, l },
		func(domain.MatchSourceID) { c.change("list", "", "") })
	// Host inventory changes even with the gateway slot off.
	if encoded, _ := json.Marshal(view.Host); c.seenHost != string(encoded) {
		if c.seenHost != "" {
			c.change("host", "", "")
		}
		c.seenHost = string(encoded)
	}
	builtIns, _ := json.Marshal(view.BuiltIns)
	if c.seenBuiltIns != string(builtIns) {
		if c.seenBuiltIns != "" {
			c.change("builtIn", "", "")
		}
		c.seenBuiltIns = string(builtIns)
	}
	if key := c.world.serverKey() + fmt.Sprint(c.evidence.udpStates()); key != c.seenServers {
		if c.seenServers != "" {
			c.change("catalogue", "", "")
		}
		c.seenServers = key
	}
	if c.state.settingsRevision != c.seenSettings {
		c.seenSettings = c.state.settingsRevision
		c.change("settings", "", "")
	}
	if batches := c.app.writer.Batches(); batches != c.seenBatches && now.Sub(c.analyticsAt) >= analyticsEvery {
		c.seenBatches, c.analyticsAt = batches, now
		c.change("analytics", "", "")
	}
	for _, e := range c.changes {
		e.At, e.Revision = now, c.state.revision
		c.app.feed.emit(e)
	}
	c.changes = c.changes[:0]
}
