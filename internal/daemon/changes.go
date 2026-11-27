package daemon

import (
	"encoding/json"
	"fmt"
	"slices"
	"time"

	"sidegate/internal/domain"
)

// change queues an event for the next publish, which makes it readable.
func (c *controller) change(kind string, slot domain.SlotID, source domain.SourceID) {
	if kind == "switch" {
		c.servedAt = time.Time{}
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

// noteChanges compares what was just published with what the page last heard about, so
// every way a slot or a source can change says so, and nothing else does.
func (c *controller) noteChanges(view View, now time.Time) {
	c.seenSlots = diffed(view.Slots, c.seenSlots, func(s SlotView) (domain.SlotID, any) {
		// A backup's rank moves with every Ping sample. Its membership is news.
		s.Backups = slices.Sorted(slices.Values(s.Backups))
		return s.ID, s
	}, func(id domain.SlotID) { c.change("slot", id, "") })
	c.seenSubs = diffed(view.Sources, c.seenSubs, func(s SourceView) (domain.SourceID, any) { return s.ID, s },
		func(id domain.SourceID) { c.change("source", "", id) })
	c.seenGroups = diffed(view.Groups, c.seenGroups, func(g GroupView) (domain.GroupID, any) { return g.ID, g },
		func(domain.GroupID) { c.change("group", "", "") })
	c.seenSplits = diffed(view.SplitRoutes, c.seenSplits, func(sr SplitRouteView) (domain.SplitRouteID, any) { return sr.ID, sr },
		func(domain.SplitRouteID) { c.change("splitRoute", "", "") })
	c.seenLists = diffed(view.RuleLists, c.seenLists, func(l RuleListView) (domain.RuleListID, any) { return l.ID, l },
		func(domain.RuleListID) { c.change("ruleList", "", "") })
	c.seenRules = diffed(view.RuleSources, c.seenRules, func(src RuleSourceView) (domain.RuleSourceID, any) { return src.ID, src },
		func(domain.RuleSourceID) { c.change("ruleList", "", "") })
	builtIns, _ := json.Marshal(view.BuiltIns)
	if c.seenBuiltIns != string(builtIns) {
		if c.seenBuiltIns != "" {
			c.change("builtIn", "", "")
		}
		c.seenBuiltIns = string(builtIns)
	}
	// The board's foreign rows, UniFi's trouble and the core's versions aren't in any slot, so a
	// change to them says "slot" with no slot.
	encoded, _ := json.Marshal(struct {
		Clients VpnClients
		Trouble *UniFiTrouble
		Core    CoreView
	}{view.VPNClients, view.UniFiTrouble, view.Core})
	if c.seenClients != string(encoded) {
		if c.seenClients != "" {
			c.change("slot", "", "")
		}
		c.seenClients = string(encoded)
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
