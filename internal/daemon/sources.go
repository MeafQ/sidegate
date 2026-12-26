package daemon

import (
	"cmp"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"maps"
	"net/url"
	"slices"
	"strings"
	"time"

	"sidegate/internal/catalogue"
	"sidegate/internal/domain"
	"sidegate/internal/fetch"
)

// reconcile is what doc, a refresh of the source, would do to its lineages at the next catalogue
// revision; reconcilePasted is what doc, pasted text, would.
func (c *controller) reconcile(source domain.Source, doc catalogue.Document, now time.Time) catalogue.Reconciliation {
	return catalogue.Reconcile(c.world.catalogue.All(), doc, source.ID, source.Revision, domain.CatalogueRevision(c.state.catalogueRevision+1), now, lineageGrace)
}

func (c *controller) reconcilePasted(source domain.Source, doc catalogue.Document, now time.Time) catalogue.Reconciliation {
	return catalogue.ReconcilePasted(c.world.catalogue.All(), doc, source.ID, source.Revision, domain.CatalogueRevision(c.state.catalogueRevision+1), now, lineageGrace)
}

// applyDocument is the one path a parsed document takes into the catalogue, from a refresh or a
// paste. It stages rec, doc's reconciliation, and the source's Feed becomes what doc listed.
func (c *controller) applyDocument(s *stage, source *domain.Source, doc catalogue.Document, rec catalogue.Reconciliation, now time.Time, event *refreshEvent) {
	revision := c.state.catalogueRevision + 1
	var next []domain.Lineage
	introduced := map[domain.LineageID]record{}
	for _, change := range rec.Changes {
		next = append(next, change.Lineage)
		switch {
		case change.Previous == nil:
			event.Added++
			introduced[change.Lineage.ID] = record{FirstSeen: now, WorkedFrom: now}
		case change.Lineage.Presence == domain.Present:
			event.Changed++
		default:
			event.Missing++
		}
	}
	next = append(next, rec.Restated...)
	feed := rec.Feed
	source.Feed = &feed
	event.Diagnostics, event.Replaced = firstEntries(doc.Diagnostics()), firstEntries(rec.Replaced)
	s.tx.Lineages = next
	if len(introduced) > 0 {
		s.tx.Records = introduced
	}
	s.tx.Meta["catalogue_revision"] = revision
	s.next = s.next.with(worldChange{lineages: next, revision: domain.CatalogueRevision(revision)})
	id, recorded := source.ID, *event
	s.then(func() {
		c.state.catalogueRevision = revision
		c.diffs[id] = recorded
		maps.Copy(c.evidence.book.records, introduced)
		if len(next) > 0 {
			c.change("catalogue", "", "")
		}
	})
}

// firstEntries is what a refresh event keeps of a list: its first maxEventEntries, in their own
// array, so the last refresh the controller holds is no bigger than the row state.db keeps.
func firstEntries[T any](list []T) []T { return slices.Clone(list[:min(len(list), maxEventEntries)]) }

// endedSubscription reports a refresh to decline: the provider says the source has expired, and
// rec, its document's reconciliation, keeps none of the source's present servers on a connection it
// had. Each would go missing, or keep its identity at a new address, as when a panel answers an
// ended subscription with a dummy server. Allow a first scheduled read, and a provider's grace
// period on a retained server. An explicit replacement must also pass when there is no prior server.
func (c *controller) endedSubscription(id domain.SourceID, meta domain.ProviderMetadata, rec catalogue.Reconciliation, now time.Time, replacing bool) bool {
	if exp := meta.Quota.Expires; exp == nil || exp.After(now) {
		return false
	}
	lost := map[domain.LineageID]bool{}
	for _, r := range rec.Replaced {
		lost[r.Lineage] = true
	}
	for _, change := range rec.Changes {
		if change.Lineage.Presence != domain.Present {
			lost[change.Lineage.ID] = true
		}
	}
	present := 0
	for _, l := range c.world.catalogue.Source(id) {
		if l.Presence != domain.Present {
			continue
		}
		if !lost[l.ID] {
			return false
		}
		present++
	}
	return replacing || present > 0
}

func (cmd PutSource) digest() string {
	// The replacement review binds these fields separately, including spaces in names and agents.
	text := fmt.Sprintf("source %q %d %q", cmd.ID, cmd.Expected, cmd.Input.Name)
	if r := cmd.Input.Remote; r != nil {
		text += fmt.Sprintf(" remote %q %q %d %v", r.URL.Reveal(), r.UserAgent, r.RefreshEvery, r.Paused)
		if r.SplitRealitySNI {
			text += " splitRealitySni"
		}
	}
	if m := cmd.Input.Manual; m != nil {
		text += " manual " + m.Text.Reveal()
	}
	return text
}

func (cmd RefreshSource) perform(c *controller, s *stage) error {
	source, ok := c.state.sources[cmd.ID]
	if !ok {
		return refuse(KindNotFound, RefusedSourceGone, "That source is gone.")
	}
	remote, ok := source.Origin.Remote()
	if !ok {
		return refuse(KindValidation, RefusedNotRemote, "Only a source with a URL refreshes.")
	}
	if cmd.UserAgent != "" && cmd.UserAgent != remote.UserAgent {
		// Another agent is an owner's write, as a save's is, so it moves the source's revision and drops a fetch in flight with the old one.
		remote.UserAgent = cmd.UserAgent
		source.Origin = domain.RemoteOrigin(remote)
		source.Revision++
		state := c.state.fetches[cmd.ID].WithoutValidators()
		s.tx.Sources = append(s.tx.Sources, source)
		s.tx.Fetches = map[domain.SourceID]catalogue.FetchState{cmd.ID: state}
		s.then(func() {
			c.state.sources[cmd.ID] = source
			c.state.fetches[cmd.ID] = state
		})
	}
	s.then(func() { c.queue.Set(source.ID, c.state.fetches[source.ID].ManualDue(s.now)) })
	return nil
}

func (cmd MarkAnnouncement) perform(c *controller, s *stage) error {
	source, ok := c.state.sources[cmd.ID]
	if !ok {
		return refuse(KindNotFound, RefusedSourceGone, "That source is gone.")
	}
	remote, ok := source.Origin.Remote()
	if !ok {
		return refuse(KindValidation, RefusedNotRemote, "Only a source with a URL has provider announcements.")
	}
	if remote.SeenAnnouncement == cmd.Seen {
		return nil
	}
	remote.SeenAnnouncement = cmd.Seen
	source.Origin = domain.RemoteOrigin(remote)
	s.tx.Sources = append(s.tx.Sources, source)
	s.then(func() { c.state.sources[cmd.ID] = source })
	return nil
}

// newDeviceID is a source's own device ID, for panels that limit devices. It is random, so it
// never names this gateway's serial, and two sources never look like one device.
func newDeviceID() domain.Secret {
	raw := make([]byte, 16)
	if _, err := rand.Read(raw); err != nil {
		panic(err)
	}
	return domain.NewSecret(hex.EncodeToString(raw))
}

func secretRefFor(id domain.SourceID, what string, value domain.Secret) domain.SecretRef {
	sum := sha256.Sum256([]byte(value.Reveal()))
	return domain.SecretRef("source/" + string(id) + "/" + what + "/" + hex.EncodeToString(sum[:8]))
}

func (cmd PutSource) perform(c *controller, s *stage) error {
	current, exists := c.state.sources[cmd.ID]
	in := cmd.Input
	_, wasRemote := current.Origin.Remote()
	if !exists {
		if err := validateID(string(cmd.ID), "source"); err != nil {
			return err
		}
	}
	switch {
	case strings.TrimSpace(in.Name) == "" && in.Remote == nil:
		return refuse(KindValidation, RefusedNoName, "A source without a URL needs a name.")
	case exists && cmd.Expected == 0:
		return stale(uint64(current.Revision))
	case !exists && cmd.Expected != 0:
		return refuse(KindNotFound, RefusedSourceGone, "That source is gone.")
	case exists && domain.IntentRevision(current.Revision) != cmd.Expected:
		return stale(uint64(current.Revision))
	case (in.Remote == nil) == (in.Manual == nil):
		return refuse(KindValidation, RefusedMalformed, "A source is either a URL or pasted text.")
	case exists && wasRemote != (in.Remote != nil):
		return refuse(KindValidation, RefusedOriginFixed, "A source can't change between a URL and pasted text.")
	}
	next := domain.SourceRevision(c.state.retired[retiredSource(cmd.ID)]) + 1
	if exists {
		next = current.Revision + 1
	}
	source := current
	source.ID, source.Revision, source.Name = cmd.ID, next, strings.TrimSpace(in.Name)
	if !exists {
		source.Added = s.now
	}
	secrets := map[domain.SecretRef]domain.Secret{}
	var dropped []domain.SecretRef
	replace := func(ref *domain.SecretRef, what string, value domain.Secret) bool {
		was := *ref
		*ref = secretRefFor(cmd.ID, what, value)
		secrets[*ref] = value
		if *ref == was {
			return false
		}
		if was != "" {
			dropped = append(dropped, was)
		}
		return true
	}
	fetchNow := false
	switch {
	case in.Remote != nil:
		remote, _ := current.Origin.Remote()
		if !exists && in.Remote.URL.IsZero() {
			return refuse(KindValidation, RefusedNoURL, "A new source needs a URL.")
		}
		agent := cmp.Or(in.Remote.UserAgent, catalogue.DefaultUserAgent)
		fetchChanged := agent != remote.UserAgent || in.Remote.SplitRealitySNI != remote.SplitRealitySNI
		remote.SplitRealitySNI = in.Remote.SplitRealitySNI
		remote.UserAgent, remote.RefreshEvery, remote.Paused = agent, in.Remote.RefreshEvery, in.Remote.Paused
		moved := false
		if !in.Remote.URL.IsZero() {
			moved = replace(&remote.Location, "url", in.Remote.URL)
			if u, err := url.Parse(in.Remote.URL.Reveal()); err == nil {
				remote.Host = u.Hostname()
			}
		}
		check := in.Remote.Checked
		replacing := exists && moved
		if replacing && (check == nil || check.Refresh.Basis != catalogue.Basis{Source: cmd.ID, Revision: current.Revision}) {
			return stale(uint64(current.Revision)) // Its read is of another revision, or there is none.
		}
		fetchNow = !replacing && (!exists || fetchChanged)
		// Nothing another host said holds for this one: its Retry-After, its validators, its provider's
		// word and the announcement marked read go, and what the new URL's read said takes their place.
		// Changing the agent or regrouping an unchanged feed needs a body, even with the same ETag.
		switch {
		case replacing:
			remote.SeenAnnouncement = ""
		case exists && fetchChanged:
			s.tx.Fetches = map[domain.SourceID]catalogue.FetchState{cmd.ID: c.state.fetches[cmd.ID].WithoutValidators()}
		}
		if remote.HWID == "" {
			device := newDeviceID()
			if check != nil && !check.HWID.IsZero() {
				device = check.HWID // The device ID the read named.
			}
			replace(&remote.HWID, "hwid", device)
		}
		source.Origin = domain.RemoteOrigin(remote)
		if replacing {
			if err := c.replaceDocument(s, &source, check); err != nil {
				return err
			}
		}
	case in.Manual.Document != nil:
		doc := *in.Manual.Document
		rec := c.reconcilePasted(source, doc, s.now)
		items := make([]domain.ManualItem, len(rec.Entries))
		for j, e := range doc.Entries() {
			items[j] = manualItem(cmd.ID, rec.Entries[j], e.Raw, secrets)
		}
		dropped = append(dropped, withItems(&source, items)...)
		event := refreshEvent{Source: cmd.ID, At: s.now, Outcome: fetch.Updated}
		c.applyDocument(s, &source, doc, rec, s.now, &event)
		s.tx.RefreshEvents = []refreshEvent{event}
	case !exists:
		return refuse(KindValidation, RefusedNoText, "A new source needs text.")
	}
	s.tx.Sources = append(s.tx.Sources, source)
	s.tx.Secrets, s.tx.DeletedSecrets, s.tx.OwesErase = secrets, dropped, len(dropped) > 0
	fetches := s.tx.Fetches
	s.then(func() {
		c.state.sources[cmd.ID] = source
		maps.Copy(c.state.fetches, fetches)
		for ref, s := range secrets {
			c.state.secrets[ref] = s
		}
		for _, ref := range dropped {
			delete(c.state.secrets, ref)
		}
		if in.Remote != nil {
			due := c.due(source, c.state.fetches[cmd.ID])
			if fetchNow {
				due = c.state.fetches[cmd.ID].ManualDue(c.now())
			}
			c.queue.Set(cmd.ID, due)
		}
	})
	return nil
}

// perform keeps lineages as tombstones, so history still resolves them, and refuses while a slot
// would lose its Exit. A group the delete would remove goes in the same transaction, and others are
// rewritten there, so a stored group never names a removed source. A slot serving this source's
// server through a surviving group isn't referenced: the server tombstones and the slot moves.
func (cmd DeleteSource) perform(c *controller, s *stage) error {
	current, exists := c.state.sources[cmd.ID]
	switch {
	case !exists:
		return refuse(KindNotFound, RefusedSourceGone, "That source is gone.")
	case cmd.Expected != 0 && domain.IntentRevision(current.Revision) != cmd.Expected:
		return stale(uint64(current.Revision))
	}
	deletion := c.world.sourceDeletion(cmd.ID)
	removed, rewritten := deletion.removed, deletion.rewritten
	if len(deletion.usedBy) > 0 {
		return c.refuseReferenced("This source", deletion.usedBy, "Change their Exit first.")
	}
	key := retiredSource(cmd.ID)
	s.tx.Retired = map[string]uint64{key: uint64(current.Revision)}
	var deleted []domain.GroupID
	for _, id := range slices.Sorted(mapKeys(removed)) {
		deleted = append(deleted, id)
		s.tx.Retired[retiredGroup(id)] = uint64(c.world.groups[id].Revision)
	}
	var gone []domain.Lineage
	for _, l := range c.world.catalogue.Source(cmd.ID) {
		gone = append(gone, l.Orphaned(s.now))
	}
	s.tx.Lineages = gone
	s.tx.Groups, s.tx.DeletedGroups = rewritten, deleted
	s.tx.DeletedSources = []domain.SourceID{cmd.ID}
	s.tx.DeletedFetches = []domain.SourceID{cmd.ID}
	refs := originSecrets(current.Origin)
	s.tx.DeletedSecrets = refs
	s.tx.OwesErase = true
	s.next = s.next.with(worldChange{lineages: gone, groups: rewritten, removed: deleted})
	retired := s.tx.Retired
	s.then(func() {
		maps.Copy(c.state.retired, retired)
		delete(c.state.sources, cmd.ID)
		delete(c.state.fetches, cmd.ID)
		delete(c.diffs, cmd.ID)
		for _, ref := range refs {
			delete(c.state.secrets, ref)
		}
		c.queue.Remove(cmd.ID)
		c.change("catalogue", "", "")
	})
	return nil
}

func originSecrets(o domain.Origin) []domain.SecretRef {
	var refs []domain.SecretRef
	if r, ok := o.Remote(); ok {
		refs = append(refs, r.Location, r.HWID)
	}
	if m, ok := o.Manual(); ok {
		for _, item := range m.Items {
			refs = append(refs, item.Text)
		}
	}
	return slices.DeleteFunc(refs, func(ref domain.SecretRef) bool { return ref == "" })
}
