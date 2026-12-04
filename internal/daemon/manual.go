package daemon

import (
	"bytes"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"

	"sidegate/internal/catalogue"
	"sidegate/internal/domain"
	"sidegate/internal/fetch"
	"sidegate/internal/runtime"
)

// A pasted source keeps each server's text as an item of its own, so the owner adds, edits and removes
// servers one at a time as well as replacing the whole paste. Each of those writes changes the lineages
// it names and no other, and each server keeps its lineage through an edit, so whatever names it keeps
// naming it.

// AddManualServers adds every server of Document to a pasted source. One the source already has is
// refused, rather than listed twice, and one it had and lost to a paste comes back as it was.
type AddManualServers struct {
	Request  domain.RequestID
	Expected domain.IntentRevision
	ID       domain.SourceID
	Text     domain.Secret
	Document catalogue.Document
}

// PutManualServer replaces one server of a pasted source with the one server of Document: its only
// entry, or the one every other entry is a hop of, as a Clash proxy's text lists the proxies it dials
// through.
type PutManualServer struct {
	Request  domain.RequestID
	Expected domain.IntentRevision
	ID       domain.SourceID
	Server   domain.LineageID
	Text     domain.Secret
	Document catalogue.Document
}

// DeleteManualServer removes one server of a pasted source for good. It is refused while a slot or a
// route has it as its Exit.
type DeleteManualServer struct {
	Request  domain.RequestID
	Expected domain.IntentRevision
	ID       domain.SourceID
	Server   domain.LineageID
}

func (cmd AddManualServers) request() domain.RequestID   { return cmd.Request }
func (cmd PutManualServer) request() domain.RequestID    { return cmd.Request }
func (cmd DeleteManualServer) request() domain.RequestID { return cmd.Request }

func (cmd AddManualServers) digest() string {
	return fmt.Sprintf("addservers %s %d %s", cmd.ID, cmd.Expected, cmd.Text.Reveal())
}
func (cmd PutManualServer) digest() string {
	return fmt.Sprintf("putserver %s %d %s %s", cmd.ID, cmd.Expected, cmd.Server, cmd.Text.Reveal())
}
func (cmd DeleteManualServer) digest() string {
	return fmt.Sprintf("delserver %s %d %s", cmd.ID, cmd.Expected, cmd.Server)
}

func (cmd AddManualServers) answer(c *controller, s *stage) (int, any)   { return c.sourceAnswer(s) }
func (cmd PutManualServer) answer(c *controller, s *stage) (int, any)    { return c.sourceAnswer(s) }
func (cmd DeleteManualServer) answer(c *controller, s *stage) (int, any) { return c.sourceAnswer(s) }

func (cmd AddManualServers) perform(c *controller, s *stage) error {
	source, manual, err := c.manualSource(cmd.ID, cmd.Expected)
	if err != nil {
		return err
	}
	if err := c.alreadyListed(cmd.ID, cmd.Document, ""); err != nil {
		return err
	}
	source.Revision++
	rec := catalogue.Added(c.world.catalogue.Source(cmd.ID), feedOf(source), cmd.Document, cmd.ID, source.Revision,
		domain.CatalogueRevision(c.state.catalogueRevision+1), s.now)
	secrets := map[domain.SecretRef]domain.Secret{}
	items := slices.Clone(manual.Items)
	for j, e := range cmd.Document.Entries() {
		items = append(items, manualItem(cmd.ID, rec.Entries[j], e.Raw, secrets))
	}
	c.editManual(s, source, items, secrets, cmd.Document, rec)
	return nil
}

func (cmd PutManualServer) perform(c *controller, s *stage) error {
	source, manual, err := c.manualSource(cmd.ID, cmd.Expected)
	if err != nil {
		return err
	}
	l, at, err := c.manualServer(source.ID, manual, cmd.Server)
	if err != nil {
		return err
	}
	doc, lone := cmd.Document.Lone()
	if !lone {
		return refuse(KindValidation, RefusedTooManyServers, "Enter one server at a time.")
	}
	if err := c.alreadyListed(cmd.ID, doc, l.ID); err != nil {
		return err
	}
	source.Revision++
	rec := catalogue.Edited(c.world.catalogue.Source(cmd.ID), feedOf(source), l, doc, source.Revision,
		domain.CatalogueRevision(c.state.catalogueRevision+1), s.now)
	secrets := map[domain.SecretRef]domain.Secret{}
	items := slices.Clone(manual.Items)
	items[at] = manualItem(cmd.ID, l.ID, doc.Entries()[0].Raw, secrets)
	c.editManual(s, source, items, secrets, doc, rec)
	return nil
}

// perform tombstones the server at once, as a deleted source's are, and unticks it in every group.
// A group whose ticks alone held it may be left holding nothing, as a source's refresh can leave one.
func (cmd DeleteManualServer) perform(c *controller, s *stage) error {
	source, manual, err := c.manualSource(cmd.ID, cmd.Expected)
	if err != nil {
		return err
	}
	l, at, err := c.manualServer(source.ID, manual, cmd.Server)
	if err != nil {
		return err
	}
	if used := c.world.referencing(nil, nil, map[domain.LineageID]bool{l.ID: true}, false); len(used) > 0 {
		return c.refuseReferenced("This server", used, "Change their Exit first.")
	}
	var unticked []domain.Group
	for _, id := range slices.Sorted(maps.Keys(c.world.groups)) {
		if g, changed := c.world.groups[id].WithoutServer(l.ID); changed {
			unticked = append(unticked, g)
		}
	}
	source.Revision++
	rec := catalogue.Removed(feedOf(source), l, source.Revision, s.now)
	c.editManual(s, source, slices.Delete(slices.Clone(manual.Items), at, at+1), nil, catalogue.Document{}, rec)
	s.tx.Groups = unticked
	s.next = s.next.with(worldChange{groups: unticked})
	return nil
}

const notManual = "Only a pasted source has servers and text of its own."

// manualSource is the pasted source a write of one of its servers names, at the revision it expects.
func (c *controller) manualSource(id domain.SourceID, expected domain.IntentRevision) (domain.Source, domain.Manual, error) {
	source, ok := c.state.sources[id]
	if !ok {
		return domain.Source{}, domain.Manual{}, refuse(KindNotFound, RefusedSourceGone, "That source is gone.")
	}
	manual, ok := source.Origin.Manual()
	switch {
	case !ok:
		return domain.Source{}, domain.Manual{}, refuse(KindValidation, RefusedNotManual, notManual)
	case domain.IntentRevision(source.Revision) != expected:
		return domain.Source{}, domain.Manual{}, stale(uint64(source.Revision))
	}
	return source, manual, nil
}

// manualServer is the present server id of a pasted source, and the place of its item.
func (c *controller) manualServer(source domain.SourceID, manual domain.Manual, id domain.LineageID) (domain.Lineage, int, error) {
	at, listed := manual.Item(id)
	l, known := c.world.catalogue.Lookup(id)
	if !listed || !known || l.Source != source || l.Presence != domain.Present {
		return domain.Lineage{}, 0, refuse(KindNotFound, RefusedServerGone, "That server is gone.")
	}
	return l, at, nil
}

// alreadyListed refuses a server of doc that source already has, as a provider ID or a connection, but
// for the one being edited.
func (c *controller) alreadyListed(source domain.SourceID, doc catalogue.Document, except domain.LineageID) error {
	type key struct {
		provider string
		strong   domain.Digest
	}
	have := map[key]bool{}
	for _, l := range c.world.catalogue.Source(source) {
		if l.Presence == domain.Present && l.ID != except {
			have[key{l.Identity.ProviderID, l.Identity.Strong}] = true
		}
	}
	for _, e := range doc.Entries() {
		if have[key{e.Identity.ProviderID, e.Identity.Strong}] {
			return refuse(KindValidation, RefusedAlreadyListed, fmt.Sprintf("%s is already in this source.", e.Label))
		}
	}
	return nil
}

// editManual stages a write of a pasted source's servers: its items, the texts they add, and rec, the
// write's reconciliation. The texts no item keeps go, and the file owes their erasure.
func (c *controller) editManual(s *stage, source domain.Source, items []domain.ManualItem, secrets map[domain.SecretRef]domain.Secret,
	doc catalogue.Document, rec catalogue.Reconciliation) {
	dropped := withItems(&source, items)
	event := refreshEvent{Source: source.ID, At: s.now, Outcome: fetch.Updated}
	c.applyDocument(s, &source, doc, rec, s.now, &event)
	s.tx.RefreshEvents = []refreshEvent{event}
	s.tx.Sources = []domain.Source{source}
	s.tx.Secrets, s.tx.DeletedSecrets, s.tx.OwesErase = secrets, dropped, len(dropped) > 0
	s.then(func() {
		c.state.sources[source.ID] = source
		maps.Copy(c.state.secrets, secrets)
		for _, ref := range dropped {
			delete(c.state.secrets, ref)
		}
	})
}

// manualItem is the item of server id, read from raw, whose text it adds to secrets.
func manualItem(source domain.SourceID, id domain.LineageID, raw string, secrets map[domain.SecretRef]domain.Secret) domain.ManualItem {
	text := domain.NewSecret(raw)
	ref := secretRefFor(source, "item/"+string(id), text)
	secrets[ref] = text
	return domain.ManualItem{Lineage: id, Text: ref}
}

// withItems gives source items, and returns the texts of its old items none of them keeps.
func withItems(source *domain.Source, items []domain.ManualItem) []domain.SecretRef {
	was, _ := source.Origin.Manual()
	kept := map[domain.SecretRef]bool{}
	for _, item := range items {
		kept[item.Text] = true
	}
	var dropped []domain.SecretRef
	for _, item := range was.Items {
		if !kept[item.Text] {
			dropped = append(dropped, item.Text)
		}
	}
	source.Origin = domain.ManualOrigin(domain.Manual{Items: items})
	return dropped
}

func feedOf(source domain.Source) domain.Feed {
	if source.Feed == nil {
		return domain.Feed{}
	}
	return *source.Feed
}

// xrayText lists every item's server as an Xray config of its own, named by its label, for a source whose
// texts no one document of their formats holds. It fails only for a server no Xray outbound can say.
func xrayText(c domain.Catalogue, items []domain.ManualItem) (string, error) {
	type config struct {
		Remarks   string           `json:"remarks"`
		Outbounds []map[string]any `json:"outbounds"`
	}
	configs := make([]config, 0, len(items))
	for _, item := range items {
		l, ok := c.Lookup(item.Lineage)
		if !ok {
			return "", fmt.Errorf("server %s is not in the catalogue", item.Lineage)
		}
		outbounds, err := runtime.ServerOutbounds(l.Server)
		if err != nil {
			return "", fmt.Errorf("server %s: %w", item.Lineage, err)
		}
		delete(outbounds[0], "tag") // Nothing dials through the root, and its remarks name it.
		configs = append(configs, config{Remarks: l.Label, Outbounds: outbounds})
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(configs); err != nil {
		return "", err
	}
	return strings.TrimSuffix(buf.String(), "\n"), nil
}
