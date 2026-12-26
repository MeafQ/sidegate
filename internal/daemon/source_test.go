package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"os"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"sidegate/internal/catalogue"
	"sidegate/internal/domain"
	"sidegate/internal/fetch"
)

func acmeText(t *testing.T) string {
	t.Helper()
	data, err := os.ReadFile("../catalogue/testdata/acme-shape.json")
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func parsedAcme(t *testing.T, text string) catalogue.Document {
	t.Helper()
	doc, err := catalogue.ParsePasted(text, catalogue.Limits{})
	if err != nil {
		t.Fatal(err)
	}
	return doc
}

func rotated(text string) string { return strings.ReplaceAll(text, "aaaaaaaa-", "bbbbbbbb-") }

func checkedAt(at time.Time) catalogue.FetchState {
	now, _ := json.Marshal(at)
	var fs catalogue.FetchState
	if err := fs.UnmarshalBinary(fmt.Appendf(nil, `{"checked_at":%s,"updated_at":%s}`, now, now)); err != nil {
		panic(err)
	}
	return fs
}

// refreshed plays a successful fetch of source into the controller.
func refreshed(t *testing.T, c *controller, id domain.SourceID, doc catalogue.Document, at time.Time) {
	t.Helper()
	source := c.state.sources[id]
	refresh := catalogue.Refresh{Basis: catalogue.Basis{Source: id, Revision: source.Revision}, Outcome: fetch.Updated, Document: doc, Next: checkedAt(at)}
	if err := c.applyRefresh(context.Background(), refresh); err != nil {
		t.Fatal(err)
	}
}

func remoteSource(t *testing.T, r *rig, id domain.SourceID) {
	t.Helper()
	if _, err := r.c.accept(context.Background(), r.c.now(), PutSource{ID: id, Input: SourceInput{Name: "Acme", Remote: &RemoteInput{URL: domain.NewSecret("https://example.com/f"), RefreshEvery: 6 * time.Hour}}}); err != nil {
		t.Fatal(err)
	}
	r.wanReads(domain.WANUp)
	r.c.startFetches(r.clock)
	<-r.c.fetchJobs
}

// A first parse offers every server its document lists, and a parse moves no revision, since only
// an owner's write does.
func TestAFirstParseOffersEveryServer(t *testing.T) {
	r := newRig(t, t.TempDir())
	remoteSource(t, r, "acme")
	doc := parsedAcme(t, acmeText(t))
	for _, next := range []catalogue.Document{doc, doc, parsedAcme(t, rotated(acmeText(t)))} {
		refreshed(t, r.c, "acme", next, r.clock)
		if got := r.c.state.sources["acme"].Revision; got != 1 {
			t.Errorf("a parse moved the revision to %d", got)
		}
		if got := len(r.c.world.sourceMembers("acme")); got != 12 {
			t.Errorf("an Exit of the source allows %d servers, want all 12", got)
		}
	}
}

func TestASourceEditDropsARefreshInFlightAndFetchesAgain(t *testing.T) {
	ctx := context.Background()
	r := newRig(t, t.TempDir())
	remoteSource(t, r, "acme")
	doc := parsedAcme(t, acmeText(t))
	refreshed(t, r.c, "acme", doc, r.clock)

	r.clock = r.clock.Add(7 * time.Hour)
	r.c.startFetches(r.clock)
	job := <-r.c.fetchJobs
	current := r.c.state.sources["acme"]
	if _, err := r.c.accept(ctx, r.c.now(), PutSource{ID: "acme", Expected: domain.IntentRevision(current.Revision),
		Input: SourceInput{Name: "Renamed", Remote: &RemoteInput{RefreshEvery: 6 * time.Hour}}}); err != nil {
		t.Fatal(err)
	}
	before := r.c.state.catalogueRevision
	if err := r.c.applyRefresh(ctx, catalogue.Refresh{Basis: job.Basis(), Outcome: fetch.Updated, Document: parsedAcme(t, rotated(acmeText(t))), Next: checkedAt(r.clock)}); err != nil {
		t.Fatal(err)
	}
	if got := r.c.state.catalogueRevision; got != before {
		t.Errorf("a dropped refresh moved the catalogue to %d, was %d", got, before)
	}
	r.c.startFetches(r.clock)
	select {
	case next := <-r.c.fetchJobs:
		if next.Basis().Revision != r.c.state.sources["acme"].Revision {
			t.Errorf("the next fetch's basis = %+v", next.Basis())
		}
	default:
		t.Error("the dropped refresh was not fetched again")
	}
}

// A refresh that carries another User-Agent stores it and fetches with it in one write, with no
// precondition: a fetch in flight with the old agent is dropped, the next fetch is the new revision's,
// and an editor opened before it is stale. The stored agent alone moves nothing.
func TestARefreshWithAUserAgentStoresItAndFetchesWithIt(t *testing.T) {
	ctx := context.Background()
	r := newRig(t, t.TempDir())
	remoteSource(t, r, "acme")
	refreshed(t, r.c, "acme", parsedAcme(t, acmeText(t)), r.clock)
	r.clock = r.clock.Add(7 * time.Hour)
	r.c.startFetches(r.clock)
	inFlight := <-r.c.fetchJobs

	if _, err := r.c.accept(ctx, r.c.now(), RefreshSource{Request: "same", ID: "acme", UserAgent: catalogue.DefaultUserAgent}); err != nil {
		t.Fatal(err)
	}
	if got := r.c.state.sources["acme"].Revision; got != 1 {
		t.Errorf("a refresh with the stored agent moved the revision to %d", got)
	}
	if _, err := r.c.accept(ctx, r.c.now(), RefreshSource{Request: "hiddify", ID: "acme", UserAgent: "Hiddify/2.5.7"}); err != nil {
		t.Fatal(err)
	}
	stored := r.c.state.sources["acme"]
	remote, _ := stored.Origin.Remote()
	if remote.UserAgent != "Hiddify/2.5.7" || stored.Revision != 2 {
		t.Errorf("after the refresh the source has agent %q at revision %d, want Hiddify/2.5.7 at 2", remote.UserAgent, stored.Revision)
	}
	before := r.c.state.catalogueRevision
	if err := r.c.applyRefresh(ctx, catalogue.Refresh{Basis: inFlight.Basis(), Outcome: fetch.Updated, Document: parsedAcme(t, rotated(acmeText(t))), Next: checkedAt(r.clock)}); err != nil {
		t.Fatal(err)
	}
	if got := r.c.state.catalogueRevision; got != before {
		t.Errorf("a fetch with the old agent was applied: catalogue %d, was %d", got, before)
	}
	r.c.startFetches(r.clock)
	select {
	case next := <-r.c.fetchJobs:
		if next.Basis().Revision != 2 {
			t.Errorf("the next fetch's basis = %+v, want revision 2", next.Basis())
		}
	default:
		t.Error("the refresh didn't fetch with the new agent")
	}
	r.close()
	r = newRigAt(t, r.dir, r.clock)
	if remote, _ := r.c.state.sources["acme"].Origin.Remote(); remote.UserAgent != "Hiddify/2.5.7" {
		t.Errorf("after a restart the agent is %q", remote.UserAgent)
	}
	if _, err := r.c.accept(ctx, r.c.now(), PutSource{ID: "acme", Expected: 1, Input: SourceInput{Name: "Acme", Remote: &RemoteInput{RefreshEvery: 6 * time.Hour}}}); !isStale(err) {
		t.Errorf("a save opened before the refresh: %v, want stale", err)
	}
}

func isStale(err error) bool {
	var refusal *CommandError
	return errors.As(err, &refusal) && refusal.Kind == KindStale
}

func TestAMovedServerKeepsItsExitAndSaysReplaced(t *testing.T) {
	ctx := context.Background()
	r := newRig(t, t.TempDir())
	remoteSource(t, r, "acme")
	text := acmeText(t)
	refreshed(t, r.c, "acme", parsedAcme(t, text), r.clock)
	var id domain.LineageID
	for _, l := range r.c.world.catalogue.All() {
		if l.Label == "Germany 🇩🇪 · proxy" {
			id = l.ID
		}
	}
	exit := domain.ServerExit(id)
	r.putSlot("assigned", exitIntent(t, "Assigned", exit))
	if got, err := r.app.Replaced(ctx); err != nil || len(got) != 0 {
		t.Fatalf("replaced after the first refresh = %+v, %v, want none", got, err)
	}
	switches := len(r.switches())

	refreshed(t, r.c, "acme", parsedAcme(t, strings.ReplaceAll(text, ".fixture.example.net", ".moved.example.net")), r.clock.Add(time.Hour))

	if got := r.c.state.slots["assigned"].Slot.Intent.Exit(); got != exit {
		t.Errorf("exit = %+v, want %+v", got, exit)
	}
	if _, ok := r.c.world.Pool(exit).member(id); !ok {
		t.Errorf("the Exit no longer allows its server")
	}
	l, _ := r.c.world.catalogue.Lookup(id)
	_, hops := l.Server.Closure()
	if l.Presence != domain.Present || !strings.HasSuffix(hops[0].Endpoint.Host, ".moved.example.net") {
		t.Errorf("lineage %s: presence %d, host %s, want the moved server", id, l.Presence, hops[0].Endpoint.Host)
	}
	if got := len(r.c.world.catalogue.All()); got != 12 {
		t.Errorf("lineages = %d, want the same 12", got)
	}
	got, err := r.app.Replaced(ctx)
	if err != nil || len(got) != 12 {
		t.Fatalf("replaced = %+v, %v, want all 12", got, err)
	}
	found := slices.IndexFunc(got, func(e ReplacedEvent) bool { return e.Server == id })
	if found < 0 || got[found].Label != "Germany · proxy" || got[found].PreviousLabel != "Germany · proxy" || got[found].Source != "acme" {
		t.Errorf("replaced = %+v, want the moved server %s", got, id)
	}
	body, _ := json.Marshal(got)
	if strings.Contains(string(body), "aaaaaaaa-") {
		t.Errorf("a credential reached the view: %s", body)
	}
	if n := len(r.switches()); n != switches {
		t.Errorf("switches = %d, was %d: the event must not be a switch", n, switches)
	}
}

func TestSourceCodecRoundTrip(t *testing.T) {
	for _, source := range []domain.Source{
		{ID: "a", Revision: 3, Name: "A", Origin: domain.RemoteOrigin(domain.Remote{Location: "l", UserAgent: "u", HWID: "h", RefreshEvery: time.Hour, Paused: true, SeenAnnouncement: "Maintenance on Sunday night."}),
			Feed: &domain.Feed{Configs: []domain.FeedConfig{{Key: "k", Place: 1, Name: "Config", Servers: 1}}}, Added: t0},
		{ID: "c", Revision: 1, Name: "C", Origin: domain.ManualOrigin(domain.Manual{Items: []domain.ManualItem{{Lineage: "l", Text: "t"}}})},
	} {
		data, err := encodeSource(source)
		if err != nil {
			t.Fatal(err)
		}
		back, err := decodeSource(source.ID, data)
		if err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(back, source) {
			t.Errorf("round trip: %+v\nwant %+v", back, source)
		}
	}
	if _, err := decodeSource("x", []byte(`{}`)); err == nil {
		t.Error("a source with no origin decoded")
	}
}

// A source keeps when it was created through a rename and a restart, and one stored before
// state.db kept that opens in the same schema version and sends it as null.
func TestASourceKeepsWhenItWasAdded(t *testing.T) {
	dir := t.TempDir()
	r := newRig(t, dir)
	added := r.clock
	remoteSource(t, r, "s")
	r.clock = r.clock.Add(time.Hour)
	if _, err := r.c.accept(context.Background(), r.c.now(), PutSource{ID: "s", Expected: 1, Input: SourceInput{Name: "Renamed", Remote: &RemoteInput{RefreshEvery: 6 * time.Hour}}}); err != nil {
		t.Fatal(err)
	}
	if got := sourceViewOf(t, r, "s").AddedAt; got == nil || !got.Equal(added) {
		t.Errorf("addedAt after a rename = %v, want %v", got, added)
	}
	r.close()
	r = newRigAt(t, dir, r.clock.Add(time.Minute))
	if got := sourceViewOf(t, r, "s").AddedAt; got == nil || !got.Equal(added) {
		t.Errorf("addedAt after a restart = %v, want %v", got, added)
	}
	mustExec(t, r.c.store.writer, `UPDATE sources SET body=json_remove(body, '$.added')`)
	r.close()
	r = newRigAt(t, dir, r.clock.Add(time.Minute))
	if view := sourceViewOf(t, r, "s"); view.AddedAt != nil || view.Name != "Renamed" {
		t.Errorf("a source stored without its added time reads as %+v, want addedAt null", view)
	}
	body, _ := json.Marshal(sourceViewOf(t, r, "s"))
	if !strings.Contains(string(body), `"addedAt":null`) {
		t.Errorf("the view sends %s, want addedAt null", body)
	}
}

// post sends a route that takes the CSRF check only, so it carries no key.
func post(t *testing.T, base, path, csrf, body string) answer {
	t.Helper()
	req, err := http.NewRequest(http.MethodPost, base+DefaultBasePath+path, strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set(CSRFHeader, csrf)
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	text, _ := io.ReadAll(resp.Body)
	return answer{resp.StatusCode, resp.Header.Get("ETag"), string(text)}
}

func manualBody(t *testing.T, name string, text *string) string {
	t.Helper()
	encoded, err := json.Marshal(map[string]any{"kind": "manual", "text": text})
	if err != nil {
		t.Fatal(err)
	}
	return fmt.Sprintf(`{"name":%q,"origin":%s}`, name, encoded)
}

func decoded[T any](t *testing.T, a answer) T {
	t.Helper()
	var out T
	if err := json.Unmarshal([]byte(a.body), &out); err != nil {
		t.Fatalf("%s: %v", a.body, err)
	}
	return out
}

func TestAPastedSourceThroughTheAPI(t *testing.T) {
	h, server := newPageDaemon(t)
	create := map[string]string{"If-None-Match": "*"}
	text := acmeText(t)
	put := func(key string, headers map[string]string, body string) answer {
		return mutate(t, server.URL, http.MethodPut, "api/sources/acme", key, headers, body)
	}

	empty := "[]"
	if refused := put("k0", create, manualBody(t, "Acme", &empty)); refused.status != http.StatusUnprocessableEntity {
		t.Errorf("an empty paste: %+v", refused)
	}
	garbage := `[{"outbounds":[{"tag":"a","protocol":"tuic"}]}]`
	refused := put("k1", create, manualBody(t, "Acme", &garbage))
	if refused.status != http.StatusUnprocessableEntity || !strings.Contains(refused.body, string(catalogue.CodeUnsupportedProtocol)) {
		t.Errorf("a paste with no usable servers: %+v", refused)
	}
	if none := put("k2", create, manualBody(t, "Acme", nil)); none.status != http.StatusUnprocessableEntity {
		t.Errorf("a new source with no text: %+v", none)
	}

	withRule := `{"name":"Acme","origin":{"kind":"manual","text":"[]"},"pick":null}`
	if refused := put("k8", create, withRule); refused.status != http.StatusBadRequest {
		t.Errorf("a source with a rule: %+v", refused)
	}
	for i, path := range []string{"api/sources/acme/preview", "api/sources/preview"} {
		if gone := mutate(t, server.URL, http.MethodPost, path, fmt.Sprintf("p%d", i), nil, `{"text":"[]"}`); gone.status != http.StatusNotFound {
			t.Errorf("%s: %+v, want no such route", path, gone)
		}
	}

	created := put("k3", create, manualBody(t, "Acme", &text))
	if created.status != http.StatusOK {
		t.Fatalf("create: %+v", created)
	}
	view := decoded[SourceView](t, created)
	if view.Origin.Kind != "manual" || view.Origin.RemoteOriginDTO != nil || view.Revision != 1 || view.Stored != 12 || view.Feed == nil || len(view.Feed.Configs) != 6 {
		t.Fatalf("view = %+v", view)
	}
	if strings.Contains(created.body, "aaaaaaaa-") || strings.Contains(created.body, "fixture.example.net") {
		t.Error("the answer carries pasted text")
	}

	app, _ := h.current()
	state, _ := json.Marshal(app.Snapshot())
	if strings.Contains(string(state), "aaaaaaaa-") || !strings.Contains(string(state), `"kind":"manual"`) {
		t.Errorf("the published state carries pasted text or lost its origin")
	}
	page, err := app.Servers(PageQuery{Source: "acme"})
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range page.Items {
		if len(item.Seen) == 0 || item.Country.Source != "tagFlag" {
			t.Errorf("%s: seen %+v country %+v", item.Label, item.Seen, item.Country)
		}
	}
	if len(page.Items) != 12 {
		t.Errorf("servers: %d, want 12", len(page.Items))
	}

	if refresh := mutate(t, server.URL, http.MethodPost, "api/sources/acme/refresh", "k4", nil, ""); refresh.status != http.StatusUnprocessableEntity {
		t.Errorf("refreshing a pasted source: %+v", refresh)
	}
	ifMatch := map[string]string{"If-Match": fmt.Sprintf(`"%d"`, view.Revision)}
	remote := `{"name":"Acme","origin":{"kind":"remote","url":"https://example.com/f","userAgent":"","refreshEverySeconds":3600,"paused":false}}`
	if changed := put("k5", ifMatch, remote); changed.status != http.StatusUnprocessableEntity {
		t.Errorf("changing origin: %+v", changed)
	}

	renamed := decoded[SourceView](t, put("k6", ifMatch, manualBody(t, "Renamed", nil)))
	if renamed.Name != "Renamed" || renamed.Stored != 12 {
		t.Errorf("a null text kept nothing: %+v", renamed)
	}

	idsBefore := map[domain.LineageID]string{}
	for _, item := range page.Items {
		idsBefore[item.ID] = item.Label
	}
	next := rotated(text)
	ifMatch = map[string]string{"If-Match": fmt.Sprintf(`"%d"`, renamed.Revision)}
	saved := decoded[SourceView](t, put("k7", ifMatch, manualBody(t, "Renamed", &next)))
	if saved.Stored != 12 {
		t.Errorf("new text: %+v", saved)
	}
	again, err := app.Servers(PageQuery{Source: "acme"})
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range again.Items {
		if idsBefore[item.ID] != item.Label {
			t.Errorf("new text lost a lineage: %s %q, was %q", item.ID, item.Label, idsBefore[item.ID])
		}
	}
}

func TestASubscriptionsNameFollowsItsProviderUntilTyped(t *testing.T) {
	_, server := newPageDaemon(t)
	body := func(name string) string {
		return fmt.Sprintf(`{"name":%q,"origin":{"kind":"remote","url":"https://sub.example.net/secret-token","userAgent":"Happ/3.0.0","refreshEverySeconds":0,"paused":false}}`, name)
	}
	created := mutate(t, server.URL, http.MethodPut, "api/sources/s", "k1", map[string]string{"If-None-Match": "*"}, body(" "))
	if created.status != http.StatusOK {
		t.Fatalf("create: %+v", created)
	}
	if view := decoded[SourceView](t, created); view.Name != "sub.example.net" || view.NameSet {
		t.Errorf("no name, no title: %q set=%t", view.Name, view.NameSet)
	}
	if strings.Contains(created.body, "secret-token") {
		t.Error("the answer carries the URL's token")
	}
	typed := domain.Source{Name: "Mine", Origin: domain.RemoteOrigin(domain.Remote{Host: "sub.example.net"})}
	if got := sourceName(typed, "Acme"); got != "Mine" {
		t.Errorf("a typed name = %q", got)
	}
	typed.Name = ""
	if got := sourceName(typed, "Acme"); got != "Acme" {
		t.Errorf("a provider's title = %q", got)
	}
	if refused := mutate(t, server.URL, http.MethodPut, "api/sources/m", "k2", map[string]string{"If-None-Match": "*"}, manualBody(t, " ", ptrTo(acmeText(t)))); refused.status != http.StatusUnprocessableEntity {
		t.Errorf("pasted text with no name: %+v", refused)
	}
}

func TestASourcesRefreshesComeNewestFirst(t *testing.T) {
	h, server := newPageDaemon(t)
	text := acmeText(t)
	h.paused(func(app *App) {
		refreshed(t, app.control, "aurora", parsedAcme(t, text), time.Now().Add(-time.Hour))
		refreshed(t, app.control, "aurora", parsedAcme(t, rotated(text)), time.Now())
	})
	got := decoded[[]RefreshEventDTO](t, read(t, server.URL, "api/sources/aurora/refreshes"))
	if len(got) != 2 || got[0].Outcome != "updated" || !got[0].At.After(got[1].At) || got[1].Added != 12 || got[0].FailureCode != nil {
		t.Errorf("refreshes = %+v", got)
	}
	if gone := read(t, server.URL, "api/sources/nobody/refreshes"); gone.status != http.StatusNotFound {
		t.Errorf("a source that isn't there: %+v", gone)
	}
}

func read(t *testing.T, base, path string) answer {
	t.Helper()
	resp, err := http.Get(base + DefaultBasePath + path)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	text, _ := io.ReadAll(resp.Body)
	return answer{resp.StatusCode, resp.Header.Get("ETag"), string(text)}
}

// A new source gets a device ID of its own and the default User-Agent, its URL comes back to the
// owner on its own route, and two sources named after one provider are told apart by a number.
func TestASourceHasItsOwnDeviceAndItsURLComesBack(t *testing.T) {
	h, server := newPageDaemon(t)
	create := map[string]string{"If-None-Match": "*"}
	body := func(host string) string {
		return fmt.Sprintf(`{"name":"","origin":{"kind":"remote","url":"https://%s/token","userAgent":"","refreshEverySeconds":0,"paused":false}}`, host)
	}
	first := decoded[SourceView](t, mutate(t, server.URL, http.MethodPut, "api/sources/one", "k1", create, body("aurora.example")))
	second := decoded[SourceView](t, mutate(t, server.URL, http.MethodPut, "api/sources/two", "k2", create, body("aurora.example")))
	if first.Origin.UserAgent != catalogue.DefaultUserAgent || first.Name != "aurora.example" || second.Name != "aurora.example 2" {
		t.Errorf("user agent %q, names %q and %q", first.Origin.UserAgent, first.Name, second.Name)
	}
	var devices []string
	h.paused(func(app *App) {
		for _, id := range []domain.SourceID{"one", "two"} {
			remote, _ := app.control.state.sources[id].Origin.Remote()
			devices = append(devices, app.control.state.secrets[remote.HWID].Reveal())
		}
	})
	if len(devices[0]) != 32 || devices[0] == devices[1] {
		t.Errorf("device IDs %q", devices)
	}
	url := decoded[struct {
		URL string `json:"url"`
	}](t, read(t, server.URL, "api/sources/one/url"))
	if url.URL != "https://aurora.example/token" {
		t.Errorf("url %q", url.URL)
	}
	if gone := read(t, server.URL, "api/sources/nobody/url"); gone.status != http.StatusNotFound {
		t.Errorf("no such source: %+v", gone)
	}
}

func sourceViewOf(t *testing.T, r *rig, id domain.SourceID) SourceView {
	t.Helper()
	r.c.publish(r.clock)
	for _, s := range r.app.Snapshot().Sources {
		if s.ID == id {
			return s
		}
	}
	t.Fatalf("no source %s in the view", id)
	return SourceView{}
}

func configsReadAs(t *testing.T, view SourceView, want ...string) {
	t.Helper()
	got := []string{}
	for i, c := range view.Feed.Configs {
		if c.Place != i+1 {
			t.Errorf("config %s at row %d says place %d", c.Name, i+1, c.Place)
		}
		got = append(got, c.Name)
	}
	if !slices.Equal(got, want) {
		t.Errorf("configs %q, want %q", got, want)
	}
}

// reorderedConfigs lists the document's configs last first.
func reorderedConfigs(t *testing.T, text string) string {
	t.Helper()
	var configs []json.RawMessage
	if err := json.Unmarshal([]byte(text), &configs); err != nil {
		t.Fatal(err)
	}
	slices.Reverse(configs)
	out, err := json.Marshal(configs)
	if err != nil {
		t.Fatal(err)
	}
	return string(out)
}

// A source sends its order as a group does: its servers, best first, and firstChoice is the
// first of them. Its configs come in the order the provider lists them, across a restart, and a
// refresh that lists them in another order moves them.
func TestASourceSendsItsOrderAndItsConfigsInDocumentOrder(t *testing.T) {
	dir := t.TempDir()
	r := newRig(t, dir)
	remoteSource(t, r, "acme")
	refreshed(t, r.c, "acme", parsedAcme(t, acmeText(t)), r.clock)
	pings := map[string]int{"Germany 🇩🇪 · proxy": 60, "Netherlands 🇳🇱 · proxy": 20, "Sweden 🇸🇪 · proxy": 50, "Bulgaria 🇧🇬 · proxy": 40, "USA 🇺🇸 · proxy": 90, "Romania 🇷🇴 · proxy": 30}
	var tests []domain.Signal
	withPing := map[int]domain.LineageID{}
	for _, l := range r.c.world.catalogue.All() {
		if ping, ok := pings[l.Label]; ok {
			tests = append(tests, r.tested(string(l.ID), ping))
			withPing[ping] = l.ID
		}
	}
	r.frame(domain.WANUp, tests...)
	var want []domain.LineageID
	for _, ping := range slices.Sorted(maps.Keys(withPing)) {
		want = append(want, withPing[ping])
	}
	view := sourceViewOf(t, r, "acme")
	if len(view.Order) != 12 || !slices.Equal(view.Order[:6], want) {
		t.Errorf("order %v, want all 12 servers, the six with a ping first by ping %v", view.Order, want)
	}
	if view.FirstChoice == nil || len(view.Order) == 0 || *view.FirstChoice != view.Order[0] {
		t.Errorf("first choice %v is not the first of order %v", view.FirstChoice, view.Order)
	}
	inDocument := []string{"Germany", "Netherlands", "Sweden", "Bulgaria", "USA", "Romania"}
	configsReadAs(t, view, inDocument...)

	r.close()
	r = newRigAt(t, dir, r.clock.Add(time.Minute))
	configsReadAs(t, sourceViewOf(t, r, "acme"), inDocument...)

	refreshed(t, r.c, "acme", parsedAcme(t, reorderedConfigs(t, acmeText(t))), r.clock)
	reversed := slices.Clone(inDocument)
	slices.Reverse(reversed)
	configsReadAs(t, sourceViewOf(t, r, "acme"), reversed...)
	r.close()
	r = newRigAt(t, dir, r.clock.Add(time.Minute))
	configsReadAs(t, sourceViewOf(t, r, "acme"), reversed...)
}

// A group's rule saves its protocol condition, the page reads it back, it resolves by it, and it
// comes back after a restart.
func TestAGroupsRuleSavesItsProtocol(t *testing.T) {
	_, server := newPageDaemon(t)
	body := func(not bool) string {
		return fmt.Sprintf(`{"name":"VLESS","members":{"sources":{"not":false,"values":["aurora"]},"countries":{"not":false,"values":[]},"protocols":{"not":%t,"values":["vless"]},"include":"","exclude":"","box":null},"ticked":[]}`, not)
	}
	created := mutate(t, server.URL, http.MethodPut, "api/groups/vless", "g1", map[string]string{"If-None-Match": "*"}, body(false))
	group := decoded[GroupView](t, created)
	if created.status != http.StatusOK || !slices.Equal(group.Members.Protocols.Values, []string{"vless"}) || group.Members.Protocols.Not || len(group.Resolved) == 0 {
		t.Fatalf("created %+v", created)
	}
	state := decoded[View](t, read(t, server.URL, "api/state"))
	i := slices.IndexFunc(state.Groups, func(g GroupView) bool { return g.ID == "vless" })
	if i < 0 || !slices.Equal(state.Groups[i].Members.Protocols.Values, []string{"vless"}) {
		t.Fatalf("api/state has the group as %+v", state.Groups)
	}
	updated := mutate(t, server.URL, http.MethodPut, "api/groups/vless", "g2", map[string]string{"If-Match": fmt.Sprintf(`"%d"`, group.Revision)}, body(true))
	if got := decoded[GroupView](t, updated); updated.status != http.StatusOK || !got.Members.Protocols.Not || len(got.Resolved) != 0 {
		t.Errorf("none of vless over vless servers: %+v", updated)
	}

	dir := t.TempDir()
	r := newRig(t, dir)
	r.seed(lineage(t, "a", "s", "DE", "a.example"))
	members, err := domain.AdmitMembers(domain.Members{Sources: domain.Among[domain.SourceID]{Values: []domain.SourceID{"s"}}, Protocols: domain.Among[domain.Protocol]{Values: []domain.Protocol{domain.VLESS}}})
	if err != nil {
		t.Fatal(err)
	}
	r.putGroup("g", "G", members)
	r.close()
	r = newRigAt(t, dir, r.clock)
	if got := r.c.world.groups["g"].Members.Protocols; !slices.Equal(got.Values, []domain.Protocol{domain.VLESS}) {
		t.Errorf("after a restart the group's protocols are %+v", got)
	}
}

// A tick is saved with the group's rule, in one write that moves its revision, and moves no member
// while the box condition is unset. The preview's matched leaves the box to the page. A rule edit sets
// the box condition, and the members are then the ticked servers the other conditions match, or the
// unticked ones.
func TestATickChangesNoMemberUntilTheBoxConditionIsSet(t *testing.T) {
	_, server := newPageDaemon(t)
	members := func(box string) string {
		return `{"sources":{"not":false,"values":["aurora"]},"countries":{"not":false,"values":[]},"protocols":{"not":false,"values":[]},"include":"","exclude":"","box":` + box + `}`
	}
	created := mutate(t, server.URL, http.MethodPut, "api/groups/eu", "g1", map[string]string{"If-None-Match": "*"}, `{"name":"EU","members":`+members("null")+`,"ticked":[]}`)
	group := decoded[GroupView](t, created)
	all := group.Resolved
	if created.status != http.StatusOK || len(all) < 2 || !slices.Contains(all, "l-par") {
		t.Fatalf("created %+v", created)
	}
	put := func(key, box, ticked string, revision domain.GroupRevision) answer {
		t.Helper()
		return mutate(t, server.URL, http.MethodPut, "api/groups/eu", key, map[string]string{"If-Match": fmt.Sprintf(`"%d"`, revision)}, `{"name":"EU","members":`+members(box)+`,"ticked":[`+ticked+`]}`)
	}
	edit := func(key, box, ticked string, revision domain.GroupRevision) GroupView {
		t.Helper()
		answer := put(key, box, ticked, revision)
		if answer.status != http.StatusOK {
			t.Fatalf("box %s, ticked %s: %+v", box, ticked, answer)
		}
		return decoded[GroupView](t, answer)
	}
	after := edit("t1", "null", `"l-par"`, group.Revision)
	if !slices.Equal(after.Ticked, []domain.LineageID{"l-par"}) || !slices.Equal(after.Resolved, all) || after.Revision != group.Revision+1 {
		t.Fatalf("a tick with the box unset: %+v", after)
	}
	state := decoded[View](t, read(t, server.URL, "api/state"))
	if i := slices.IndexFunc(state.Groups, func(g GroupView) bool { return g.ID == "eu" }); i < 0 || !slices.Equal(state.Groups[i].Ticked, []domain.LineageID{"l-par"}) {
		t.Fatalf("api/state has the group as %+v", state.Groups)
	}
	preview := decoded[GroupPreview](t, mutate(t, server.URL, http.MethodPost, "api/groups/preview", "p1", nil, `{"members":`+members(`"ticked"`)+`}`))
	if !slices.Equal(preview.Matched, all) {
		t.Errorf("preview matched %v, want every server the other conditions match, %v", preview.Matched, all)
	}
	on := edit("g2", `"ticked"`, `"l-par"`, after.Revision)
	if !slices.Equal(on.Resolved, []domain.LineageID{"l-par"}) || on.Members.Box == nil || *on.Members.Box != "ticked" || !slices.Equal(on.Ticked, after.Ticked) || on.Revision != after.Revision+1 {
		t.Errorf("box is ticked: %+v", on)
	}
	off := edit("g3", `"unticked"`, `"l-par"`, on.Revision)
	if want := slices.DeleteFunc(slices.Clone(all), func(l domain.LineageID) bool { return l == "l-par" }); !slices.Equal(off.Resolved, want) {
		t.Errorf("box is not ticked holds %v, want %v", off.Resolved, want)
	}
	unticked := edit("t2", `"unticked"`, ``, off.Revision)
	if len(unticked.Ticked) != 0 || !slices.Equal(unticked.Resolved, all) || unticked.Revision != off.Revision+1 {
		t.Errorf("an untick under box is not ticked: %+v", unticked)
	}
	if bad := put("g4", `"maybe"`, ``, unticked.Revision); bad.status != http.StatusUnprocessableEntity {
		t.Errorf("a fourth box condition: %+v", bad)
	}
	if gone := put("t3", `"unticked"`, `"l-nowhere"`, unticked.Revision); gone.status != http.StatusUnprocessableEntity || !strings.Contains(gone.body, `"reason":"serverGone"`) {
		t.Errorf("ticking a server the gateway doesn't know: %+v", gone)
	}
	if gone := mutate(t, server.URL, http.MethodPut, "api/groups/nobody", "t4", map[string]string{"If-Match": `"1"`}, `{"name":"EU","members":`+members("null")+`,"ticked":["l-par"]}`); gone.status != http.StatusNotFound {
		t.Errorf("ticking in a group that is gone: %+v", gone)
	}
	// The ticks and the rule change in one write: a refusal of either leaves both as they were.
	if refused := put("t5", `"ticked"`, `"l-par","l-nowhere"`, unticked.Revision); refused.status != http.StatusUnprocessableEntity {
		t.Errorf("a rule edit with a gone server ticked: %+v", refused)
	}
	state = decoded[View](t, read(t, server.URL, "api/state"))
	if i := slices.IndexFunc(state.Groups, func(g GroupView) bool { return g.ID == "eu" }); i < 0 || state.Groups[i].Revision != unticked.Revision || len(state.Groups[i].Ticked) != 0 || *state.Groups[i].Members.Box != "unticked" {
		t.Errorf("a refused edit left the group as %+v", state.Groups[i])
	}
	both := edit("t6", `"ticked"`, `"l-par"`, unticked.Revision)
	if !slices.Equal(both.Resolved, []domain.LineageID{"l-par"}) || both.Revision != unticked.Revision+1 {
		t.Errorf("box and tick in one edit: %+v", both)
	}
	if replay := put("t6", `"ticked"`, `"l-par"`, unticked.Revision); replay.status != http.StatusOK || decoded[GroupView](t, replay).Revision != both.Revision {
		t.Errorf("a retry of one edit: %+v", replay)
	}
	if reused := put("t6", `"ticked"`, ``, unticked.Revision); reused.status == http.StatusOK || !strings.Contains(reused.body, `"reason":"keyReused"`) {
		t.Errorf("a key reused for other ticks: %+v", reused)
	}
	if stale := put("t7", `"ticked"`, ``, unticked.Revision); stale.status != http.StatusPreconditionFailed || !strings.Contains(stale.body, `"reason":"stale"`) {
		t.Errorf("an edit over an old revision: %+v", stale)
	}
	if route := mutate(t, server.URL, http.MethodPut, "api/groups/eu/ticked/l-par", "t8", nil, `{"ticked":false}`); route.status != http.StatusNotFound && route.status != http.StatusMethodNotAllowed {
		t.Errorf("the per-server tick route still answers: %+v", route)
	}
}

// A create and a replace each carry the group's name, rule and ticks in one write, so a group made from
// a draft holds its servers from its first revision. A create needs a filter, or Box is ticked with a
// server ticked: one that could hold no server is refused and stores nothing.
func TestACreateCarriesItsRuleAndTicksInOneWrite(t *testing.T) {
	_, server := newPageDaemon(t)
	members := func(countries, box string) string {
		return `{"sources":{"not":false,"values":[]},"countries":{"not":false,"values":[` + countries + `]},"protocols":{"not":false,"values":[]},"include":"","exclude":"","box":` + box + `}`
	}
	revision := func() domain.IntentRevision { return decoded[View](t, read(t, server.URL, "api/state")).Revision }
	create := func(id, key, members, ticked string) answer {
		return mutate(t, server.URL, http.MethodPut, "api/groups/"+id, key, map[string]string{"If-None-Match": "*"}, `{"name":"`+id+`","members":`+members+`,"ticked":[`+ticked+`]}`)
	}
	for _, want := range []struct {
		name, members, ticked string
		ticks, resolved       []domain.LineageID
	}{
		{"rule", members(`"NL"`, "null"), ``, nil, []domain.LineageID{"l-ams"}},
		{"ticks", members(``, `"ticked"`), `"l-par","l-ams"`, []domain.LineageID{"l-ams", "l-par"}, []domain.LineageID{"l-ams", "l-par"}},
		{"both", members(`"NL"`, "null"), `"l-par"`, []domain.LineageID{"l-par"}, []domain.LineageID{"l-ams"}},
		{"absent", members(`"SE"`, "null"), ``, nil, nil},
	} {
		before := revision()
		created := create(want.name, "c-"+want.name, want.members, want.ticked)
		group := decoded[GroupView](t, created)
		if created.status != http.StatusOK || !slices.Equal(group.Ticked, want.ticks) || !slices.Equal(group.Resolved, want.resolved) || group.Revision != 1 {
			t.Errorf("%s: %+v, want ticks %v holding %v at revision 1", want.name, created, want.ticks, want.resolved)
		}
		if after := revision(); after != before+1 {
			t.Errorf("%s: the view moved from %d to %d, want one write", want.name, before, after)
		}
		state := decoded[View](t, read(t, server.URL, "api/state"))
		if i := slices.IndexFunc(state.Groups, func(g GroupView) bool { return g.ID == domain.GroupID(want.name) }); i < 0 || !slices.Equal(state.Groups[i].Ticked, want.ticks) {
			t.Errorf("%s: api/state has %+v", want.name, state.Groups)
		}
	}
	for _, want := range []struct{ name, members, ticked string }{
		{"nothing", members(``, "null"), ``},
		{"ticks-without-box", members(``, "null"), `"l-ams"`},
		{"box-without-ticks", members(``, `"ticked"`), ``},
		{"boxed-country-without-ticks", members(`"NL"`, `"ticked"`), ``},
	} {
		refused := create(want.name, "n-"+want.name, want.members, want.ticked)
		if refused.status != http.StatusUnprocessableEntity || !strings.Contains(refused.body, `"reason":"ruleMissing"`) {
			t.Errorf("%s: %+v, want ruleMissing", want.name, refused)
		}
		state := decoded[View](t, read(t, server.URL, "api/state"))
		if slices.ContainsFunc(state.Groups, func(g GroupView) bool { return g.ID == domain.GroupID(want.name) }) {
			t.Errorf("%s: a refused create stored a group", want.name)
		}
	}
	if gone := create("gone", "g-gone", members(``, `"ticked"`), `"l-nowhere"`); gone.status != http.StatusUnprocessableEntity || !strings.Contains(gone.body, `"reason":"serverGone"`) {
		t.Errorf("a create ticking a server the gateway doesn't know: %+v", gone)
	}
	for name, ticked := range map[string]string{"twice": `"l-ams","l-ams"`, "empty": `""`, "null": `null`} {
		if bad := create(name, "g-"+name, members(``, `"ticked"`), ticked); bad.status != http.StatusUnprocessableEntity && bad.status != http.StatusBadRequest || !strings.Contains(bad.body, `"reason":"malformed"`) {
			t.Errorf("a create ticking %s: %+v", ticked, bad)
		}
	}
	untold := map[string]string{"untold": `{"name":"untold","members":` + members(`"NL"`, "null") + `}`, "null": `{"name":"null","members":` + members(`"NL"`, "null") + `,"ticked":null}`}
	for name, body := range untold {
		if old := mutate(t, server.URL, http.MethodPut, "api/groups/"+name, "o-"+name, map[string]string{"If-None-Match": "*"}, body); old.status != http.StatusBadRequest || !strings.Contains(old.body, `"reason":"malformed"`) {
			t.Errorf("a create whose ticked is %s: %+v", name, old)
		}
	}
	for name, body := range untold {
		body = strings.Replace(body, `"name":"`+name+`"`, `"name":"ticks"`, 1)
		if old := mutate(t, server.URL, http.MethodPut, "api/groups/ticks", "r-"+name, map[string]string{"If-Match": `"1"`}, body); old.status != http.StatusBadRequest || !strings.Contains(old.body, `"reason":"malformed"`) {
			t.Errorf("a replace whose ticked is %s: %+v", name, old)
		}
	}
	renamed := decoded[GroupView](t, mutate(t, server.URL, http.MethodPut, "api/groups/ticks", "r-name", map[string]string{"If-Match": `"1"`}, `{"name":"Picked","members":`+members(``, `"ticked"`)+`,"ticked":["l-par","l-ams"]}`))
	if renamed.Name != "Picked" || !slices.Equal(renamed.Ticked, []domain.LineageID{"l-ams", "l-par"}) || renamed.Revision != 2 {
		t.Errorf("a rename sending the ticks it read keeps them: %+v", renamed)
	}
	// Only a create is held to the rule: a replace may leave a group with no server.
	cleared := decoded[GroupView](t, mutate(t, server.URL, http.MethodPut, "api/groups/ticks", "r-clear", map[string]string{"If-Match": `"2"`}, `{"name":"Picked","members":`+members(``, `"ticked"`)+`,"ticked":[]}`))
	if len(cleared.Ticked) != 0 || len(cleared.Resolved) != 0 || cleared.Revision != 3 {
		t.Errorf("a replace unticking every server: %+v", cleared)
	}
}

// A server whose remarks and tag are each a flag alone is unnamed, so the page reads "Server" with no
// name rather than the dot between two flags it strips. Its flag gives the country.
func TestAServerNamedByFlagsAloneIsPublishedUnnamed(t *testing.T) {
	doc, err := catalogue.Parse([]byte(`[{"remarks":"🇸🇪","outbounds":[{"tag":"🇸🇪","protocol":"trojan","settings":{"servers":[{"address":"se.example.net","port":443,"password":"pw"}]}}]}]`),
		catalogue.Detect, catalogue.Limits{})
	if err != nil {
		t.Fatal(err)
	}
	rec := catalogue.Reconcile(nil, doc, "s", 1, 1, t0, time.Hour)
	if len(rec.Changes) != 1 {
		t.Fatalf("%d servers, want one", len(rec.Changes))
	}
	view := serverView(rec.Changes[0].Lineage)
	body, _ := json.Marshal(struct {
		Label string   `json:"label"`
		Name  *NameDTO `json:"name"`
	}{view.Label, view.Name})
	if view.Label != "Server" || view.Name != nil || view.Home == nil || view.Country.Code == nil || *view.Country.Code != "SE" {
		t.Errorf("published %s, home %v, country %+v, want Server with no name at its home in SE", body, view.Home, view.Country)
	}
}

// A source deleted while its fetch is out and saved again under the same ID waits for that fetch,
// which comes back dropped, and is then fetched once, at its new revision.
func TestASourceSavedAgainMidFetchIsFetchedOnce(t *testing.T) {
	ctx := context.Background()
	r := newRig(t, t.TempDir())
	remoteSource(t, r, "acme")
	gone := r.c.state.sources["acme"]
	if _, err := r.c.accept(ctx, r.c.now(), DeleteSource{ID: "acme", Expected: domain.IntentRevision(gone.Revision)}); err != nil {
		t.Fatal(err)
	}
	if _, err := r.c.accept(ctx, r.c.now(), PutSource{ID: "acme", Input: SourceInput{Name: "Acme", Remote: &RemoteInput{URL: domain.NewSecret("https://example.com/f"), RefreshEvery: 6 * time.Hour}}}); err != nil {
		t.Fatal(err)
	}
	r.c.startFetches(r.clock)
	select {
	case job := <-r.c.fetchJobs:
		t.Fatalf("a second fetch of the source started while its first was out: %+v", job.Basis())
	default:
	}
	before := r.c.state.catalogueRevision
	if err := r.c.applyRefresh(ctx, catalogue.Refresh{Basis: catalogue.Basis{Source: "acme", Revision: gone.Revision}, Outcome: fetch.Updated, Document: parsedAcme(t, acmeText(t)), Next: checkedAt(r.clock)}); err != nil {
		t.Fatal(err)
	}
	if got := r.c.state.catalogueRevision; got != before {
		t.Fatalf("the deleted source's fetch was applied: catalogue %d, was %d", got, before)
	}
	r.c.startFetches(r.clock)
	select {
	case job := <-r.c.fetchJobs:
		if job.Basis().Revision != r.c.state.sources["acme"].Revision {
			t.Fatalf("the fetch after it is of %+v, want the new revision", job.Basis())
		}
	default:
		t.Fatal("the source saved again was never fetched")
	}
	r.c.startFetches(r.clock)
	select {
	case job := <-r.c.fetchJobs:
		t.Fatalf("a third fetch started: %+v", job.Basis())
	default:
	}
}

// A source deleted while its fetch is out, saved again paused and refreshed by hand, waits for that
// fetch, which comes back dropped and leaves the refresh asked meanwhile: the source is then fetched
// once, at its new revision.
func TestAPausedSourceSavedAgainMidFetchKeepsItsRefresh(t *testing.T) {
	ctx := context.Background()
	r := newRig(t, t.TempDir())
	remoteSource(t, r, "acme")
	gone := r.c.state.sources["acme"]
	if _, err := r.c.accept(ctx, r.c.now(), DeleteSource{ID: "acme", Expected: domain.IntentRevision(gone.Revision)}); err != nil {
		t.Fatal(err)
	}
	if _, err := r.c.accept(ctx, r.c.now(), PutSource{ID: "acme", Input: SourceInput{Name: "Acme", Remote: &RemoteInput{URL: domain.NewSecret("https://example.com/f"), RefreshEvery: 6 * time.Hour, Paused: true}}}); err != nil {
		t.Fatal(err)
	}
	if _, err := r.c.accept(ctx, r.c.now(), RefreshSource{ID: "acme"}); err != nil {
		t.Fatal(err)
	}
	r.c.startFetches(r.clock)
	select {
	case job := <-r.c.fetchJobs:
		t.Fatalf("a second fetch of the source started while its first was out: %+v", job.Basis())
	default:
	}
	if err := r.c.applyRefresh(ctx, catalogue.Refresh{Basis: catalogue.Basis{Source: "acme", Revision: gone.Revision}, Outcome: fetch.Updated, Document: parsedAcme(t, acmeText(t)), Next: checkedAt(r.clock)}); err != nil {
		t.Fatal(err)
	}
	var fetched []catalogue.Basis
	for range 2 {
		r.c.startFetches(r.clock)
		select {
		case job := <-r.c.fetchJobs:
			fetched = append(fetched, job.Basis())
		default:
		}
	}
	if want := (catalogue.Basis{Source: "acme", Revision: r.c.state.sources["acme"].Revision}); len(fetched) != 1 || fetched[0] != want {
		t.Fatalf("after the dropped fetch the source was fetched as %+v, want once as %+v", fetched, want)
	}
}

const providerUUID = "c3c3c3c3-0000-4000-8000-000000000001"

func providerLinks(t *testing.T, hosts ...string) catalogue.Document {
	t.Helper()
	lines := make([]string, 0, len(hosts))
	for i, host := range hosts {
		lines = append(lines, fmt.Sprintf("vless://%s@%s?security=none#Server%%20%d", providerUUID, host, i+1))
	}
	return parsedAcme(t, strings.Join(lines, "\n"))
}

// providerState is a fetch's state as the fetcher leaves it, the provider saying the
// subscription ends at expires.
func providerState(t *testing.T, checked, updated, expires time.Time, failure fetch.FailureCode) catalogue.FetchState {
	t.Helper()
	body, err := json.Marshal(map[string]any{
		"etag": `"v"`, "last_modified": "Tue, 03 Nov 2026 10:00:00 GMT", "checked_at": checked, "updated_at": updated,
		"failures": map[bool]int{true: 1}[failure != ""], "failure": failure,
		"metadata": map[string]any{"Title": "Provider", "Quota": map[string]any{"Expires": expires, "ObservedAt": checked}},
	})
	if err != nil {
		t.Fatal(err)
	}
	var fs catalogue.FetchState
	if err := fs.UnmarshalBinary(body); err != nil {
		t.Fatal(err)
	}
	return fs
}

func refreshedWith(t *testing.T, c *controller, id domain.SourceID, outcome fetch.Outcome, doc catalogue.Document, next catalogue.FetchState) {
	t.Helper()
	refresh := catalogue.Refresh{Basis: catalogue.Basis{Source: id, Revision: c.state.sources[id].Revision}, Outcome: outcome, Document: doc, Next: next}
	if err := c.applyRefresh(context.Background(), refresh); err != nil {
		t.Fatal(err)
	}
}

// presentHosts is each lineage of the source by ID, with its first hop's host while present.
func presentHosts(c *controller, id domain.SourceID) map[domain.LineageID]string {
	out := map[domain.LineageID]string{}
	for _, l := range c.world.catalogue.Source(id) {
		if l.Presence == domain.Present {
			_, hops := l.Server.Closure()
			out[l.ID] = hops[0].Endpoint.Host
		} else {
			out[l.ID] = ""
		}
	}
	return out
}

func refreshOutcomes(t *testing.T, r *rig, outcome fetch.Outcome) int {
	t.Helper()
	var n int
	if err := r.app.state.reader.QueryRowContext(context.Background(), `SELECT count(*) FROM refresh_events WHERE outcome=?`, int(outcome)).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// A panel answers an ended subscription with a dummy server in place of the fleet. The refresh
// counts as unchanged: every server stays as it was, the expiry shows, and the validators go, so
// the renewed feed applies at once.
func TestAnEndedSubscriptionsDummyServerLeavesTheServersAlone(t *testing.T) {
	cases := []struct {
		name  string
		fleet []string
		dummy string
	}{
		{"its one server's credential at 1.1.1.1", []string{"s1.example.net:443"}, "1.1.1.1:1"},
		{"at a name", []string{"s1.example.net:443", "s2.example.net:443"}, "example.com:443"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r := newRig(t, t.TempDir())
			remoteSource(t, r, "acme")
			start := r.clock
			refreshedWith(t, r.c, "acme", fetch.Updated, providerLinks(t, tc.fleet...), providerState(t, start, start, start.Add(30*24*time.Hour), ""))
			before, feed, revision := presentHosts(r.c, "acme"), r.c.state.sources["acme"].Feed, r.c.state.catalogueRevision

			r.clock = start.Add(time.Hour)
			expired := start.Add(time.Hour / 2)
			refreshedWith(t, r.c, "acme", fetch.Updated, providerLinks(t, tc.dummy), providerState(t, r.clock, r.clock, expired, ""))
			if got := presentHosts(r.c, "acme"); !maps.Equal(got, before) {
				t.Errorf("lineages = %v, want %v untouched", got, before)
			}
			if got := r.c.state.sources["acme"].Feed; !reflect.DeepEqual(got, feed) || r.c.state.catalogueRevision != revision {
				t.Errorf("feed %+v at revision %d, want %+v at %d", got, r.c.state.catalogueRevision, feed, revision)
			}
			state := r.c.state.fetches["acme"]
			if exp := state.Provider().Quota.Expires; exp == nil || !exp.Equal(expired) || state.Provider().Title != "Provider" {
				t.Errorf("provider = %+v, want the expiry", state.Provider())
			}
			if s := state.Status(); !s.CheckedAt.Equal(r.clock) || !s.UpdatedAt.Equal(start) || s.Failures != 0 {
				t.Errorf("status = %+v, want this check over the first update", s)
			}
			if body, _ := state.MarshalBinary(); strings.Contains(string(body), "etag") || strings.Contains(string(body), "last_modified") {
				t.Errorf("state = %s, want no validators", body)
			}
			if n := refreshOutcomes(t, r, fetch.Unchanged); n != 1 {
				t.Errorf("unchanged refreshes = %d, want 1", n)
			}
			if sourceViewOf(t, r, "acme").Feed.Configs[0].Key == nil {
				t.Errorf("the view lost the feed")
			}

			r.clock = start.Add(2 * time.Hour)
			moved := []string{"n1.example.net:443", "n2.example.net:443", "n3.example.net:443"}
			refreshedWith(t, r.c, "acme", fetch.Updated, providerLinks(t, moved...), providerState(t, r.clock, r.clock, r.clock.Add(30*24*time.Hour), ""))
			hosts := []string{}
			for _, h := range presentHosts(r.c, "acme") {
				if h != "" {
					hosts = append(hosts, h)
				}
			}
			if slices.Sort(hosts); !slices.Equal(hosts, []string{"n1.example.net", "n2.example.net", "n3.example.net"}) {
				t.Errorf("present after renewal = %v, want the renewed fleet", hosts)
			}
		})
	}
}

// An expired source the provider still serves is a refresh like any other.
func TestAnExpiredSubscriptionStillServingApplies(t *testing.T) {
	r := newRig(t, t.TempDir())
	remoteSource(t, r, "acme")
	start := r.clock
	refreshedWith(t, r.c, "acme", fetch.Updated, providerLinks(t, "s1.example.net:443", "s2.example.net:443"), providerState(t, start, start, start.Add(time.Hour), ""))
	var kept domain.LineageID
	for id, host := range presentHosts(r.c, "acme") {
		if host == "s1.example.net" {
			kept = id
		}
	}
	r.clock = start.Add(2 * time.Hour)
	refreshedWith(t, r.c, "acme", fetch.Updated, providerLinks(t, "s1.example.net:443", "1.1.1.1:1"), providerState(t, r.clock, r.clock, start.Add(time.Hour), ""))
	after := presentHosts(r.c, "acme")
	got := slices.Sorted(maps.Values(after))
	if want := []string{"1.1.1.1", "s1.example.net"}; !slices.Equal(got, want) || after[kept] != "s1.example.net" {
		t.Errorf("hosts = %v, want %v: the server still listed keeps its lineage, and its sibling's moves", got, want)
	}
	if s := r.c.state.fetches["acme"].Status(); !s.UpdatedAt.Equal(r.clock) {
		t.Errorf("status = %+v, want the update applied", s)
	}
}

// The first document of an expired source is all there is to show, so it applies.
func TestAnExpiredSubscriptionsFirstDocumentApplies(t *testing.T) {
	r := newRig(t, t.TempDir())
	remoteSource(t, r, "acme")
	refreshedWith(t, r.c, "acme", fetch.Updated, providerLinks(t, "1.1.1.1:1"), providerState(t, r.clock, r.clock, r.clock.Add(-time.Hour), ""))
	if got := slices.Collect(maps.Values(presentHosts(r.c, "acme"))); !slices.Equal(got, []string{"1.1.1.1"}) {
		t.Errorf("hosts = %v, want the one server", got)
	}
}

// A panel that sends notices at 0.0.0.0 for an ended subscription sends nothing usable: the fetch
// fails, the servers stay, and the 200's expiry still shows.
func TestAnEndedSubscriptionsNoticesKeepTheServers(t *testing.T) {
	notices := `[{"remarks":"🚨 Subscription expired","outbounds":[{"tag":"proxy","protocol":"trojan","settings":{"servers":[{"address":"0.0.0.0","port":1,"password":"pw"}]}}]}]`
	if doc, err := catalogue.Parse([]byte(notices), catalogue.Detect, catalogue.Limits{}); !errors.Is(err, catalogue.ErrNoUsableEntries) || len(doc.Diagnostics()) != 0 {
		t.Fatalf("notices parse to %v with %+v, want nothing usable and no defect", err, doc.Diagnostics())
	}
	r := newRig(t, t.TempDir())
	remoteSource(t, r, "acme")
	start := r.clock
	refreshedWith(t, r.c, "acme", fetch.Updated, providerLinks(t, "s1.example.net:443", "s2.example.net:443"), providerState(t, start, start, start.Add(time.Hour), ""))
	before := presentHosts(r.c, "acme")
	r.clock = start.Add(7 * time.Hour)
	r.wanReads(domain.WANUp)
	r.c.startFetches(r.clock)
	<-r.c.fetchJobs
	refreshedWith(t, r.c, "acme", fetch.FetchFailed, catalogue.Document{}, providerState(t, r.clock, start, start.Add(time.Hour+time.Minute), fetch.FailNoUsableEntries))
	if got := presentHosts(r.c, "acme"); !maps.Equal(got, before) {
		t.Errorf("lineages = %v, want %v untouched", got, before)
	}
	if exp := r.c.state.fetches["acme"].Provider().Quota.Expires; exp == nil || !exp.Equal(start.Add(time.Hour+time.Minute)) {
		t.Errorf("expires = %v, want the 200's", exp)
	}
}

func TestMarkAnnouncementPersistsAndPreservesRevision(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	r := newRig(t, dir)
	remoteSource(t, r, "acme")
	revBefore := r.c.state.sources["acme"].Revision

	if _, err := r.c.accept(ctx, r.c.now(), MarkAnnouncement{Request: "seen-1", ID: "acme", Seen: "Maintenance on Sunday night."}); err != nil {
		t.Fatalf("mark seen: %v", err)
	}
	got, ok := r.c.state.sources["acme"].Origin.Remote()
	if !ok || got.SeenAnnouncement != "Maintenance on Sunday night." {
		t.Fatalf("seen = %q, want Maintenance on Sunday night.", got.SeenAnnouncement)
	}
	if r.c.state.sources["acme"].Revision != revBefore {
		t.Fatalf("revision moved from %d to %d; marking announcement read must not collide with settings If-Match", revBefore, r.c.state.sources["acme"].Revision)
	}
	// Idempotent repeat does not panic or alter state.
	if _, err := r.c.accept(ctx, r.c.now(), MarkAnnouncement{Request: "seen-2", ID: "acme", Seen: "Maintenance on Sunday night."}); err != nil {
		t.Fatalf("idempotent mark seen: %v", err)
	}
	// Editing the source preserves SeenAnnouncement.
	if _, err := r.c.accept(ctx, r.c.now(), PutSource{
		Request: "rename-1", Expected: domain.IntentRevision(revBefore), ID: "acme",
		Input: SourceInput{Name: "Acme Renamed", Remote: &RemoteInput{UserAgent: catalogue.DefaultUserAgent, RefreshEvery: time.Hour}},
	}); err != nil {
		t.Fatalf("put source: %v", err)
	}
	got, _ = r.c.state.sources["acme"].Origin.Remote()
	if got.SeenAnnouncement != "Maintenance on Sunday night." {
		t.Fatalf("seen lost after PutSource: %q", got.SeenAnnouncement)
	}
	// Persists across store reopen.
	reopened, _, err := openStore(ctx, dir)
	if err != nil {
		t.Fatalf("reopen store: %v", err)
	}
	defer reopened.close()
	loaded, _, err := reopened.recover(ctx, r.clock, defaultTimings())
	if err != nil {
		t.Fatalf("recover: %v", err)
	}
	persisted, _ := loaded.sources["acme"].Origin.Remote()
	if persisted.SeenAnnouncement != "Maintenance on Sunday night." {
		t.Fatalf("persisted seen = %q, want Maintenance on Sunday night.", persisted.SeenAnnouncement)
	}
	// Clearing marks unread.
	if _, err := r.c.accept(ctx, r.c.now(), MarkAnnouncement{Request: "unread-1", ID: "acme", Seen: ""}); err != nil {
		t.Fatalf("mark unread: %v", err)
	}
	got, _ = r.c.state.sources["acme"].Origin.Remote()
	if got.SeenAnnouncement != "" {
		t.Fatalf("seen after clear = %q, want empty", got.SeenAnnouncement)
	}
	// Manual source is refused with RefusedNotRemote.
	manualText := trojanLink("m.example.net", 443, "M")
	if _, err := r.c.accept(ctx, r.c.now(), PutSource{
		Request: "manual-1", ID: "pasted",
		Input: SourceInput{Name: "Pasted", Manual: &ManualInput{Text: domain.NewSecret(manualText), Document: ptrTo(parsedAcme(t, manualText))}},
	}); err != nil {
		t.Fatalf("put manual: %v", err)
	}
	var refusal *CommandError
	if _, err := r.c.accept(ctx, r.c.now(), MarkAnnouncement{Request: "manual-seen", ID: "pasted", Seen: "hi"}); !errors.As(err, &refusal) || refusal.Reason != RefusedNotRemote {
		t.Fatalf("manual mark seen err = %v, want RefusedNotRemote", err)
	}
}

// What an earlier release kept of a source's URL is in no view from the first, though a paused source is
// never read again, nor in one a declined refresh leaves.
func TestAKeptLocationIsInNoView(t *testing.T) {
	const location = "https://panel.example.net/client/subscribe?token=private-access-token&flag=meta"
	r := newRig(t, t.TempDir())
	if _, err := r.c.accept(t.Context(), r.c.now(), PutSource{ID: "acme", Input: SourceInput{Name: "Acme", Remote: &RemoteInput{URL: domain.NewSecret(location), RefreshEvery: 6 * time.Hour, Paused: true}}}); err != nil {
		t.Fatal(err)
	}
	refreshedWith(t, r.c, "acme", fetch.Updated, providerLinks(t, "s1.example.net:443", "s2.example.net:443"), providerState(t, r.clock, r.clock, r.clock.Add(24*time.Hour), ""))
	var leaked catalogue.FetchState
	body, err := json.Marshal(map[string]any{"checked_at": r.clock, "updated_at": r.clock, "metadata": map[string]any{
		"Title": "Provider", "Announcement": "See " + location, "SupportURL": location, "ProfileURL": "https://panel.example.net/u/private-access-token"}})
	if err != nil {
		t.Fatal(err)
	}
	if err := leaked.UnmarshalBinary(body); err != nil {
		t.Fatal(err)
	}
	if err := r.c.store.commit(t.Context(), transaction{Fetches: map[domain.SourceID]catalogue.FetchState{"acme": leaked}}); err != nil {
		t.Fatal(err)
	}
	if _, err := r.c.accept(t.Context(), r.c.now(), MarkAnnouncement{ID: "acme", Seen: "See " + location}); err != nil {
		t.Fatal(err)
	}
	hidden := func(r *rig, when string) {
		t.Helper()
		view, err := json.Marshal(sourceViewOf(t, r, "acme"))
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(view), "private-access-token") || !strings.Contains(string(view), `"title":"Provider"`) {
			t.Errorf("%s: %s", when, view)
		}
	}
	r = r.reopened()
	hidden(r, "started again")
	r.c.state.fetches["acme"] = leaked
	r.clock = r.clock.Add(time.Hour)
	refreshedWith(t, r.c, "acme", fetch.Updated, providerLinks(t, "example.com:443"), providerState(t, r.clock, r.clock, r.clock.Add(-time.Minute), ""))
	if s := r.c.state.fetches["acme"].Status(); s.UpdatedAt.Equal(r.clock) {
		t.Fatal("the document wasn't declined")
	}
	hidden(r, "a document declined")
}

func TestSplitRealitySNIThroughTheAPI(t *testing.T) {
	_, srv := newPageDaemon(t)
	path := "api/sources/reality"
	for i, enabled := range []bool{true, false} {
		condition := map[string]string{"If-None-Match": "*"}
		if i > 0 {
			condition = map[string]string{"If-Match": `"1"`}
		}
		body := fmt.Sprintf(`{"name":"Reality","origin":{"kind":"remote","url":"https://example.net/feed","splitRealitySni":%t,"paused":true}}`, enabled)
		saved := decoded[SourceView](t, mutate(t, srv.URL, http.MethodPut, path, fmt.Sprintf("sni-%d", i), condition, body))
		if saved.Origin.SplitRealitySNI != enabled {
			t.Fatalf("saved splitRealitySni=%t, want %t", saved.Origin.SplitRealitySNI, enabled)
		}
	}
}

func TestSplitRealitySNIForcesAReadAndSurvivesRestart(t *testing.T) {
	r := newRig(t, t.TempDir())
	remoteSource(t, r, "acme")
	refreshed(t, r.c, "acme", parsedAcme(t, acmeText(t)), r.clock)
	cmd := PutSource{ID: "acme", Expected: 1, Input: SourceInput{Name: "Acme", Remote: &RemoteInput{RefreshEvery: 6 * time.Hour}}}
	before := cmd.digest()
	cmd.Input.Remote.SplitRealitySNI = true
	if cmd.digest() == before {
		t.Fatal("the setting was not bound to the reviewed write")
	}
	if _, err := r.c.accept(t.Context(), r.c.now(), cmd); err != nil {
		t.Fatal(err)
	}
	r.c.startFetches(r.clock)
	select {
	case job := <-r.c.fetchJobs:
		if job.Basis().Revision != 2 {
			t.Fatal("refetch used an old source revision")
		}
	default:
		t.Fatal("changing the grouping did not schedule an immediate fetch")
	}
	r.close()
	r = newRigAt(t, r.dir, r.clock)
	remote, _ := r.c.state.sources["acme"].Origin.Remote()
	if !remote.SplitRealitySNI {
		t.Fatal("lost the setting after restart")
	}
}
