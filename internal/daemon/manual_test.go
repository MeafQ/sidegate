package daemon

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"sidegate/internal/catalogue"
	"sidegate/internal/domain"
)

func trojanLink(host string, port int, name string) string {
	return fmt.Sprintf("trojan://secret-%s@%s:%d?sni=%s#%s", name, host, port, host, name)
}

const bareXray = `{"tag": "D", "protocol": "trojan", "settings": {"servers": [{"address": "d.example.net", "port": 443, "password": "secret-D"}]},
	"streamSettings": {"security": "tls", "tlsSettings": {"serverName": "d.example.net"}}}`

func textBody(t *testing.T, text string) string {
	t.Helper()
	body, err := json.Marshal(map[string]string{"text": text})
	if err != nil {
		t.Fatal(err)
	}
	return string(body)
}

func sourceMatch(revision domain.SourceRevision) map[string]string {
	return map[string]string{"If-Match": fmt.Sprintf(`"%d"`, revision)}
}

// byLabel is every server of source the page lists, by label.
func byLabel(t *testing.T, app *App, source domain.SourceID) map[string]ServerView {
	t.Helper()
	page, err := app.Servers(context.Background(), PageQuery{Source: source})
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]ServerView{}
	for _, item := range page.Items {
		out[item.Label] = item
	}
	return out
}

// A pasted source's servers are added, read, edited and removed one at a time, and each keeps its ID
// through an edit, so what names it names the edited server.
func TestAPastedSourcesServersOneAtATime(t *testing.T) {
	h, server := newPageDaemon(t)
	a, b := trojanLink("a.example.net", 443, "A"), trojanLink("b.example.net", 443, "B")
	created := mutate(t, server.URL, http.MethodPut, "api/sources/m", "k1", map[string]string{"If-None-Match": "*"}, manualBody(t, "Mine", ptrTo(a+"\n"+b)))
	if created.status != http.StatusOK {
		t.Fatalf("create: %+v", created)
	}
	view := decoded[SourceView](t, created)
	app, _ := h.current()
	before := byLabel(t, app, "m")

	if got := decoded[SourceText](t, read(t, server.URL, "api/sources/m/text")); got.Text != a+"\n"+b {
		t.Errorf("text = %q", got.Text)
	}
	idA := before["A"].ID
	if got := decoded[SourceText](t, read(t, server.URL, "api/sources/m/servers/"+string(idA)+"/text")); got.Text != a {
		t.Errorf("A's text = %q", got.Text)
	}
	wantReason(t, "no source's text", read(t, server.URL, "api/sources/nobody/text"), http.StatusNotFound, RefusedSourceGone)
	wantReason(t, "a server that isn't there", read(t, server.URL, "api/sources/m/servers/nobody/text"), http.StatusNotFound, RefusedServerGone)

	add := func(key string, headers map[string]string, text string) answer {
		return mutate(t, server.URL, http.MethodPost, "api/sources/m/servers", key, headers, textBody(t, text))
	}
	wantReason(t, "an add with no revision", add("k2", nil, bareXray), http.StatusPreconditionRequired, RefusedNoRevision)
	wantReason(t, "a stale add", add("k3", sourceMatch(view.Revision+1), bareXray), http.StatusPreconditionFailed, RefusedStale)
	wantReason(t, "an add of a server the source has", add("k4", sourceMatch(view.Revision), a), http.StatusUnprocessableEntity, RefusedAlreadyListed)
	wantReason(t, "an add of nothing", add("k5", sourceMatch(view.Revision), "not a server"), http.StatusUnprocessableEntity, RefusedUnreadable)

	c := trojanLink("c.example.net", 443, "C")
	for i, text := range []string{c, bareXray} {
		added := add(fmt.Sprintf("k6.%d", i), sourceMatch(view.Revision), text)
		if added.status != http.StatusOK {
			t.Fatalf("add: %+v", added)
		}
		view = decoded[SourceView](t, added)
	}
	if view.Stored != 4 || view.Revision != 3 {
		t.Fatalf("after adds: %+v", view)
	}
	after := byLabel(t, app, "m")
	if after["A"].ID != idA || after["B"].ID != before["B"].ID || after["C"].ID == "" || after["D"].ID == "" {
		t.Fatalf("servers after add: %+v", after)
	}

	// Links and an Xray outbound are no one document, so the source's text lists each as an Xray config.
	whole := decoded[SourceText](t, read(t, server.URL, "api/sources/m/text")).Text
	doc, err := catalogue.Parse([]byte(whole), catalogue.Detect, catalogue.Limits{})
	if err != nil || len(doc.Entries()) != 4 || !strings.HasPrefix(whole, "[") {
		t.Fatalf("mixed text = %v:\n%s", err, whole)
	}
	for _, e := range doc.Entries() {
		if _, ok := after[e.Label]; !ok {
			t.Errorf("the mixed text names a server %q the source hasn't", e.Label)
		}
	}

	put := func(key string, id domain.LineageID, revision domain.SourceRevision, text string) answer {
		return mutate(t, server.URL, http.MethodPut, "api/sources/m/servers/"+string(id), key, sourceMatch(revision), textBody(t, text))
	}
	wantReason(t, "an edit of two servers", put("k7", idA, view.Revision, trojanLink("z.example.net", 443, "Z")+"\n"+trojanLink("y.example.net", 443, "Y")),
		http.StatusUnprocessableEntity, RefusedTooManyServers)
	wantReason(t, "an edit into another server of the source", put("k8", idA, view.Revision, b), http.StatusUnprocessableEntity, RefusedAlreadyListed)
	wantReason(t, "a stale edit", put("k9", idA, view.Revision-1, a), http.StatusPreconditionFailed, RefusedStale)
	z := trojanLink("z.example.net", 8443, "Z")
	edited := put("k10", idA, view.Revision, z)
	if edited.status != http.StatusOK {
		t.Fatalf("edit: %+v", edited)
	}
	view = decoded[SourceView](t, edited)
	after = byLabel(t, app, "m")
	if after["Z"].ID != idA || after["Z"].Presence != "present" || view.Stored != 4 {
		t.Fatalf("the edit didn't keep A's ID: %+v", after)
	}
	if got := decoded[SourceText](t, read(t, server.URL, "api/sources/m/servers/"+string(idA)+"/text")); got.Text != z {
		t.Errorf("edited text = %q", got.Text)
	}

	remove := func(key string, id domain.LineageID, revision domain.SourceRevision) answer {
		return mutate(t, server.URL, http.MethodDelete, "api/sources/m/servers/"+string(id), key, sourceMatch(revision), "")
	}
	wantReason(t, "a stale remove", remove("k11", before["B"].ID, view.Revision-1), http.StatusPreconditionFailed, RefusedStale)
	removed := remove("k12", before["B"].ID, view.Revision)
	if removed.status != http.StatusOK {
		t.Fatalf("remove: %+v", removed)
	}
	view = decoded[SourceView](t, removed)
	if b := byLabel(t, app, "m")["B"]; b.Presence != "tombstone" || view.Stored != 3 {
		t.Fatalf("B is still listed: %+v", view)
	}
	wantReason(t, "a remove of a removed server", remove("k13", before["B"].ID, view.Revision), http.StatusNotFound, RefusedServerGone)
	wantReason(t, "a read of a removed server", read(t, server.URL, "api/sources/m/servers/"+string(before["B"].ID)+"/text"), http.StatusNotFound, RefusedServerGone)
	for _, id := range []domain.LineageID{after["C"].ID, after["D"].ID, idA} {
		view = decoded[SourceView](t, remove("r"+string(id), id, view.Revision))
	}
	if view.Stored != 0 || view.Feed == nil || len(view.Feed.Configs) != 0 {
		t.Fatalf("a source with every server removed: %+v", view)
	}
	if got := decoded[SourceText](t, read(t, server.URL, "api/sources/m/text")); got.Text != "" {
		t.Errorf("an empty source's text = %q", got.Text)
	}
}

// paste stores text as source id's servers, as the page's whole paste does.
func (r *rig) pasteServers(id domain.SourceID, text string) domain.Source {
	r.t.Helper()
	doc, err := catalogue.ParsePasted(text, catalogue.Limits{})
	if err != nil {
		r.t.Fatal(err)
	}
	var expected domain.IntentRevision
	if s, ok := r.c.state.sources[id]; ok {
		expected = domain.IntentRevision(s.Revision)
	}
	if _, err := r.c.accept(context.Background(), r.c.now(), PutSource{ID: id, Expected: expected,
		Input: SourceInput{Name: string(id), Manual: &ManualInput{Text: domain.NewSecret(text), Document: &doc}}}); err != nil {
		r.t.Fatal(err)
	}
	return r.c.state.sources[id]
}

func (r *rig) lineageLabelled(source domain.SourceID, label string) domain.Lineage {
	r.t.Helper()
	for _, l := range r.c.world.catalogue.Source(source) {
		if l.Label == label {
			return l
		}
	}
	r.t.Fatalf("no server %q in %s", label, source)
	return domain.Lineage{}
}

// staged is what cmd would commit, without committing it.
func (r *rig) staged(cmd Command) (transaction, error) {
	r.t.Helper()
	s := &stage{now: r.c.now(), next: r.c.world, tx: transaction{Meta: map[string]uint64{}}}
	err := cmd.perform(r.c, s)
	return s.tx, err
}

func TestAPastedSourceStoresEachServersText(t *testing.T) {
	r := newRig(t, t.TempDir())
	a, b := trojanLink("a.example.net", 443, "A"), trojanLink("b.example.net", 443, "B")
	source := r.pasteServers("m", a+"\n"+b)
	manual, _ := source.Origin.Manual()
	if len(manual.Items) != 2 || manual.Items[0].Lineage != r.lineageLabelled("m", "A").ID {
		t.Fatalf("items = %+v", manual.Items)
	}
	if got := r.c.state.secrets[manual.Items[1].Text].Reveal(); got != b {
		t.Errorf("B's text = %q", got)
	}
	kept, dropped := manual.Items[0].Text, manual.Items[1].Text

	// A whole paste keeps the text of a server it keeps, and erases the one it drops.
	tx, err := r.staged(PutSource{ID: "m", Expected: domain.IntentRevision(source.Revision), Input: SourceInput{Name: "m",
		Manual: &ManualInput{Text: domain.NewSecret(a), Document: ptrTo(parsedAcme(t, a))}}})
	if err != nil || !slices.Equal(tx.DeletedSecrets, []domain.SecretRef{dropped}) || !tx.OwesErase {
		t.Fatalf("a paste dropping B: deleted %v, owes erase %t, %v", tx.DeletedSecrets, tx.OwesErase, err)
	}
	source = r.pasteServers("m", a)
	if manual, _ = source.Origin.Manual(); len(manual.Items) != 1 || manual.Items[0].Text != kept {
		t.Fatalf("items after a paste = %+v", manual.Items)
	}
	if _, ok := r.c.state.secrets[dropped]; ok {
		t.Error("B's text outlived its server")
	}

	// A deleted source takes every text with it.
	if _, err := r.c.accept(context.Background(), r.c.now(), DeleteSource{ID: "m"}); err != nil {
		t.Fatal(err)
	}
	if _, ok := r.c.state.secrets[kept]; ok {
		t.Error("A's text outlived its source")
	}
}

func TestAnEditKeepsTheServersLineageAndErasesItsOldText(t *testing.T) {
	r := newRig(t, t.TempDir())
	source := r.pasteServers("m", trojanLink("a.example.net", 443, "A")+"\n"+trojanLink("b.example.net", 443, "B"))
	a := r.lineageLabelled("m", "A")
	r.putSlot("tv", exitIntent(t, "TV", domain.ServerExit(a.ID)))
	r.putPicked("picked", "Picked", a.ID)
	manual, _ := source.Origin.Manual()
	old := manual.Items[0].Text

	z := trojanLink("z.example.net", 8443, "Z")
	edit := PutManualServer{ID: "m", Expected: domain.IntentRevision(source.Revision), Server: a.ID, Text: domain.NewSecret(z), Document: parsedAcme(t, z)}
	tx, err := r.staged(edit)
	if err != nil || !slices.Equal(tx.DeletedSecrets, []domain.SecretRef{old}) || !tx.OwesErase {
		t.Fatalf("staged edit: deleted %v, owes erase %t, %v", tx.DeletedSecrets, tx.OwesErase, err)
	}
	if _, err := r.c.accept(context.Background(), r.c.now(), edit); err != nil {
		t.Fatal(err)
	}
	next, _ := r.c.world.catalogue.Lookup(a.ID)
	if next.Label != "Z" || next.Ref == a.Ref || next.Presence != domain.Present || next.Server.Kind().Protocol != domain.Trojan {
		t.Fatalf("edited lineage = %+v", next)
	}
	if exit, _ := r.c.state.slots["tv"].Slot.Intent.Exit().Server(); exit != a.ID {
		t.Errorf("the slot lost the server: %s", exit)
	}
	if g := r.c.world.groups["picked"]; !slices.Contains(g.Ticked, a.ID) {
		t.Errorf("the group lost its tick: %v", g.Ticked)
	}
	if r.c.state.sources["m"].Revision != source.Revision+1 || r.c.state.catalogueRevision == 0 {
		t.Errorf("revisions didn't move")
	}
	if _, ok := r.c.state.secrets[old]; ok {
		t.Error("the old text outlived the edit")
	}
}

func TestRemovingAPastedServer(t *testing.T) {
	r := newRig(t, t.TempDir())
	source := r.pasteServers("m", trojanLink("a.example.net", 443, "A")+"\n"+trojanLink("b.example.net", 443, "B"))
	a, b := r.lineageLabelled("m", "A"), r.lineageLabelled("m", "B")
	r.putSlot("tv", exitIntent(t, "TV", domain.ServerExit(a.ID)))
	r.putPicked("picked", "Picked", a.ID, b.ID)

	_, err := r.c.accept(context.Background(), r.c.now(), DeleteManualServer{ID: "m", Expected: domain.IntentRevision(source.Revision), Server: a.ID})
	if refusal := wantRefusal(t, "removing a slot's Exit", err, KindReferenced, RefusedInUse); len(refusal.UsedBy) != 1 {
		t.Errorf("used by = %+v", refusal.UsedBy)
	}

	manual, _ := source.Origin.Manual()
	remove := DeleteManualServer{ID: "m", Expected: domain.IntentRevision(source.Revision), Server: b.ID}
	tx, err := r.staged(remove)
	if err != nil || !slices.Equal(tx.DeletedSecrets, []domain.SecretRef{manual.Items[1].Text}) || !tx.OwesErase {
		t.Fatalf("staged remove: deleted %v, owes erase %t, %v", tx.DeletedSecrets, tx.OwesErase, err)
	}
	if _, err := r.c.accept(context.Background(), r.c.now(), remove); err != nil {
		t.Fatal(err)
	}
	gone, _ := r.c.world.catalogue.Lookup(b.ID)
	if gone.Presence != domain.Tombstone || gone.Identity != (domain.Identity{}) {
		t.Fatalf("removed lineage = %+v", gone)
	}
	if g := r.c.world.groups["picked"]; !slices.Equal(g.Ticked, []domain.LineageID{a.ID}) {
		t.Errorf("ticks after the remove = %v", g.Ticked)
	}
	if manual, _ := r.c.state.sources["m"].Origin.Manual(); len(manual.Items) != 1 || manual.Items[0].Lineage != a.ID {
		t.Errorf("items after the remove = %+v", manual.Items)
	}
}

func TestServerWritesNeedAPastedSource(t *testing.T) {
	r := newRig(t, t.TempDir())
	source := domain.Source{ID: "remote", Revision: 1, Name: "Remote", Origin: domain.RemoteOrigin(domain.Remote{Location: "l"})}
	r.c.state.sources[source.ID] = source
	link := trojanLink("a.example.net", 443, "A")
	for _, cmd := range []Command{
		AddManualServers{ID: "remote", Expected: 1, Text: domain.NewSecret(link), Document: parsedAcme(t, link)},
		PutManualServer{ID: "remote", Expected: 1, Server: "x", Text: domain.NewSecret(link), Document: parsedAcme(t, link)},
		DeleteManualServer{ID: "remote", Expected: 1, Server: "x"},
	} {
		_, err := r.staged(cmd)
		wantRefusal(t, fmt.Sprintf("%T", cmd), err, KindValidation, RefusedNotManual)
	}
}

// A schema 17 pasted source kept its whole text as one secret. The upgrade gives it an item of each
// present server the text lists, each with its own text, and erases the whole text.
func TestTheUpgradeSplitsAPastedSourcesText(t *testing.T) {
	dir := t.TempDir()
	r := newRig(t, dir)
	a, b, gone := trojanLink("a.example.net", 443, "A"), trojanLink("b.example.net", 443, "B"), trojanLink("g.example.net", 443, "G")
	r.pasteServers("m", gone+"\n"+a+"\n"+b)
	r.pasteServers("m", a+"\n"+b) // G is missing now: the old text still lists it, and it keeps no item.
	want, now := r.c.state.sources["m"], r.c.now()
	r.close()

	db, err := openState(StatePath(dir), "")
	if err != nil {
		t.Fatal(err)
	}
	whole := gone + "\n" + a + "\n" + b
	legacy := fmt.Sprintf(`{"revision":%d,"name":"m","manual":{"Text":"source/m/text/0123"}}`, want.Revision)
	for _, q := range []struct {
		query string
		args  []any
	}{
		{`DELETE FROM secrets`, nil},
		{`INSERT INTO secrets VALUES('source/m/text/0123', ?)`, []any{whole}},
		{`UPDATE sources SET body=? WHERE id='m'`, []any{legacy}},
	} {
		if _, err := db.Exec(q.query, q.args...); err != nil {
			t.Fatal(err)
		}
	}
	tx, err := db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	if err := upgradeManualSources(context.Background(), tx, now); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	var owed int
	if err := db.QueryRow(`SELECT value FROM meta WHERE key=?`, eraseOwedKey).Scan(&owed); err != nil || owed != 1 {
		t.Errorf("the upgrade owes no erase: %d %v", owed, err)
	}
	db.Close()

	r = newRig(t, dir)
	source := r.c.state.sources["m"]
	got, _ := source.Origin.Manual()
	wantItems, _ := want.Origin.Manual()
	if !slices.Equal(got.Items, wantItems.Items) || source.Revision != want.Revision {
		t.Fatalf("items = %+v, want %+v", got.Items, wantItems.Items)
	}
	if _, kept := r.c.state.secrets["source/m/text/0123"]; kept || len(r.c.state.secrets) != 2 {
		t.Errorf("secrets after the upgrade: %v", slices.Collect(maps.Keys(r.c.state.secrets)))
	}
	if text := r.c.state.secrets[got.Items[1].Text].Reveal(); text != b {
		t.Errorf("B's text = %q", text)
	}
}

// living is every lineage of source that isn't a tombstone, by label.
func (r *rig) living(source domain.SourceID) map[string]domain.Lineage {
	r.t.Helper()
	out := map[string]domain.Lineage{}
	for _, l := range r.c.world.catalogue.Source(source) {
		if l.Presence != domain.Tombstone {
			if _, twin := out[l.Label]; twin {
				r.t.Fatalf("two living lineages of %s are %q", source, l.Label)
			}
			out[l.Label] = l
		}
	}
	return out
}

func (r *rig) apply(cmd Command) {
	r.t.Helper()
	if _, err := r.c.accept(context.Background(), r.c.now(), cmd); err != nil {
		r.t.Fatal(err)
	}
}

func (r *rig) revision(id domain.SourceID) domain.IntentRevision {
	return domain.IntentRevision(r.c.state.sources[id].Revision)
}

// A server a whole paste dropped is missing, and still its source's for a while. Adding it back revives
// it, and editing another server into it buries it, so no two living lineages of a source share an
// identity that a later paste would find ambiguous and replace both.
func TestAnAddOrEditNeverTwinsAMissingServer(t *testing.T) {
	r := newRig(t, t.TempDir())
	a, b, c := trojanLink("a.example.net", 443, "A"), trojanLink("b.example.net", 443, "B"), trojanLink("c.example.net", 443, "C")
	r.pasteServers("m", a+"\n"+b+"\n"+c)
	before := r.living("m")
	r.pasteServers("m", a+"\n"+c)
	if got := r.living("m")["B"]; got.Presence != domain.Missing {
		t.Fatalf("B after a paste without it: %v", got.Presence)
	}

	r.apply(AddManualServers{ID: "m", Expected: r.revision("m"), Text: domain.NewSecret(b), Document: parsedAcme(t, b)})
	revived := r.living("m")
	if len(revived) != 3 || revived["B"].ID != before["B"].ID || revived["B"].Presence != domain.Present {
		t.Fatalf("after adding B back: %+v", revived)
	}
	if manual, _ := r.c.state.sources["m"].Origin.Manual(); !slices.ContainsFunc(manual.Items, func(item domain.ManualItem) bool { return item.Lineage == before["B"].ID }) {
		t.Fatalf("B has no item: %+v", manual.Items)
	}
	r.pasteServers("m", a+"\n"+b+"\n"+c)
	for label, l := range r.living("m") {
		if l.ID != before[label].ID || l.Presence != domain.Present {
			t.Fatalf("%s after a paste of all three: %s %v, was %s", label, l.ID, l.Presence, before[label].ID)
		}
	}

	r.pasteServers("m", a+"\n"+c)
	r.apply(PutManualServer{ID: "m", Expected: r.revision("m"), Server: before["C"].ID, Text: domain.NewSecret(b), Document: parsedAcme(t, b)})
	if gone, _ := r.c.world.catalogue.Lookup(before["B"].ID); gone.Presence != domain.Tombstone {
		t.Fatalf("the missing B beside C edited into B: %v", gone.Presence)
	}
	r.pasteServers("m", a+"\n"+b)
	after := r.living("m")
	if len(after) != 2 || after["B"].ID != before["C"].ID || after["B"].Presence != domain.Present || after["A"].ID != before["A"].ID {
		t.Fatalf("after a paste of A and B: %+v", after)
	}
}

func realityLink(sni, sid string) string {
	return "vless://a1a1a1a1-0000-4000-8000-000000000001@r.example.net:443?security=reality&sni=" + sni +
		"&type=tcp&pbk=JKfC68h07m-NaOnVzJqoBWenFpzidYSUGv2DaOFWE8Q&sid=" + sid + "&fp=chrome#R"
}

func realityPicks(t *testing.T, l domain.Lineage) (string, string) {
	t.Helper()
	_, hops := l.Server.Closure()
	if hops[0].TLS.Reality == nil {
		t.Fatalf("%s has no Reality", l.Label)
	}
	return hops[0].TLS.ServerName, hops[0].TLS.Reality.ShortID
}

// A feed's random re-pick of a Reality server name or short ID is no new revision, but the owner chose
// the ones they paste: the core dials what they wrote at once.
func TestAnOwnersRealityPicksAreANewRevision(t *testing.T) {
	r := newRig(t, t.TempDir())
	a := trojanLink("a.example.net", 443, "A")
	r.pasteServers("m", realityLink("www.example.com", "13f0a742ae772601")+"\n"+a)
	was := r.living("m")["R"]

	edit := realityLink("www.example.org", "0123abcd0123abcd")
	r.apply(PutManualServer{ID: "m", Expected: r.revision("m"), Server: was.ID, Text: domain.NewSecret(edit), Document: parsedAcme(t, edit)})
	edited, _ := r.c.world.catalogue.Lookup(was.ID)
	if sni, sid := realityPicks(t, edited); sni != "www.example.org" || sid != "0123abcd0123abcd" || edited.Ref == was.Ref {
		t.Fatalf("an edit of R's picks: %s %s, ref moved %t", sni, sid, edited.Ref != was.Ref)
	}

	r.pasteServers("m", realityLink("www.example.net", "4567cdef4567cdef")+"\n"+a)
	pasted, _ := r.c.world.catalogue.Lookup(was.ID)
	if sni, sid := realityPicks(t, pasted); sni != "www.example.net" || sid != "4567cdef4567cdef" || pasted.Ref == edited.Ref || pasted.Presence != domain.Present {
		t.Fatalf("a paste of R's picks: %s %s, ref moved %t", sni, sid, pasted.Ref != edited.Ref)
	}
}

// A Clash proxy's text lists each proxy it dials through, so its own text, edited or not, is one server.
func TestAClashProxyWithADialerEditsAsOneServer(t *testing.T) {
	r := newRig(t, t.TempDir())
	source := r.pasteServers("m", "proxies:\n"+
		"  - {name: hop, type: trojan, server: hop.example.net, port: 443, password: pw, sni: hop.example.net}\n"+
		"  - {name: exit, type: trojan, server: exit.example.net, port: 443, password: pw, sni: exit.example.net, dialer-proxy: hop}\n")
	before := r.living("m")
	manual, _ := source.Origin.Manual()
	at, _ := manual.Item(before["exit"].ID)
	text := r.c.state.secrets[manual.Items[at].Text].Reveal()
	if !strings.Contains(text, "name: hop") {
		t.Fatalf("exit's text lacks its hop:\n%s", text)
	}

	r.apply(PutManualServer{ID: "m", Expected: r.revision("m"), Server: before["exit"].ID, Text: domain.NewSecret(text), Document: parsedAcme(t, text)})
	edit := strings.Replace(strings.Replace(text, "name: exit", "name: out", 1), "port: 443", "port: 8443", 1)
	r.apply(PutManualServer{ID: "m", Expected: r.revision("m"), Server: before["exit"].ID, Text: domain.NewSecret(edit), Document: parsedAcme(t, edit)})
	after := r.living("m")
	_, hops := after["out"].Server.Closure()
	if len(after) != 2 || after["out"].ID != before["exit"].ID || hops[0].Endpoint.Port != 8443 || after["hop"].Ref != before["hop"].Ref {
		t.Fatalf("after the edit: %+v", after)
	}
	if manual, _ := r.c.state.sources["m"].Origin.Manual(); len(manual.Items) != 2 {
		t.Fatalf("items = %+v", manual.Items)
	}
}

// A source of links and a sing-box outbound has no one document of either format, so its text lists
// each server as an Xray config, even one the core would fail to dial, as a Salamander password too
// short for it: the text is to read and edit.
func TestAMixedSourcesTextListsEveryServer(t *testing.T) {
	h, server := newPageDaemon(t)
	links, err := os.ReadFile("../catalogue/testdata/hiddify.txt")
	if err != nil {
		t.Fatal(err)
	}
	created := mutate(t, server.URL, http.MethodPut, "api/sources/m", "k1", map[string]string{"If-None-Match": "*"}, manualBody(t, "Mine", ptrTo(string(links))))
	if created.status != http.StatusOK {
		t.Fatalf("create: %+v", created)
	}
	singBox := `{"type": "trojan", "tag": "sb", "server": "sb.example.net", "server_port": 443, "password": "pw", "tls": {"enabled": true, "server_name": "sb.example.net"}}`
	added := mutate(t, server.URL, http.MethodPost, "api/sources/m/servers", "k2", sourceMatch(decoded[SourceView](t, created).Revision), textBody(t, singBox))
	if added.status != http.StatusOK {
		t.Fatalf("add: %+v", added)
	}
	text := read(t, server.URL, "api/sources/m/text")
	if text.status != http.StatusOK {
		t.Fatalf("text: %+v", text)
	}
	whole := decoded[SourceText](t, text).Text
	doc, err := catalogue.ParsePasted(whole, catalogue.Limits{})
	app, _ := h.current()
	if err != nil || len(doc.Entries()) != len(byLabel(t, app, "m")) || !strings.Contains(whole, `"password": "x"`) {
		t.Fatalf("mixed text = %v, %d servers:\n%s", err, len(doc.Entries()), whole)
	}
}

// A schema 17 text that lists no longer every present server of its source leaves those it doesn't
// list without text, and they go missing at the upgrade, as a paste without them makes them.
func TestTheUpgradeMissesAServerTheTextDoesntList(t *testing.T) {
	dir := t.TempDir()
	r := newRig(t, dir)
	a, b := trojanLink("a.example.net", 443, "A"), trojanLink("b.example.net", 443, "B")
	r.pasteServers("m", a+"\n"+b)
	r.pasteServers("n", trojanLink("n.example.net", 443, "N"))
	idA, idB, idN := r.lineageLabelled("m", "A").ID, r.lineageLabelled("m", "B").ID, r.lineageLabelled("n", "N").ID
	now := r.c.now().Add(time.Hour)
	r.close()

	db, err := openState(StatePath(dir), "")
	if err != nil {
		t.Fatal(err)
	}
	for _, q := range []struct {
		query string
		args  []any
	}{
		{`DELETE FROM secrets`, nil},
		{`INSERT INTO secrets VALUES('source/m/text/0123', ?), ('source/n/text/0123', 'not a server')`, []any{a}},
		{`UPDATE sources SET body='{"revision":1,"name":"m","manual":{"Text":"source/m/text/0123"}}' WHERE id='m'`, nil},
		{`UPDATE sources SET body='{"revision":1,"name":"n","manual":{"Text":"source/n/text/0123"}}' WHERE id='n'`, nil},
	} {
		if _, err := db.Exec(q.query, q.args...); err != nil {
			t.Fatal(err)
		}
	}
	tx, err := db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	if err := upgradeManualSources(context.Background(), tx, now); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	db.Close()

	r = newRig(t, dir)
	if manual, _ := r.c.state.sources["m"].Origin.Manual(); len(manual.Items) != 1 || manual.Items[0].Lineage != idA {
		t.Fatalf("m's items = %+v", manual.Items)
	}
	if manual, _ := r.c.state.sources["n"].Origin.Manual(); len(manual.Items) != 0 {
		t.Fatalf("n's items = %+v", manual.Items)
	}
	for _, id := range []domain.LineageID{idB, idN} {
		if l, _ := r.c.world.catalogue.Lookup(id); l.Presence != domain.Missing || !l.MissingSince.Equal(now) {
			t.Errorf("%s after the upgrade: %v since %v", l.Label, l.Presence, l.MissingSince)
		}
	}
	if l, _ := r.c.world.catalogue.Lookup(idA); l.Presence != domain.Present {
		t.Errorf("A after the upgrade: %v", l.Presence)
	}
}
