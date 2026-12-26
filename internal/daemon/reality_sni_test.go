package daemon

import (
	"context"
	"encoding/json"
	"fmt"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"sidegate/internal/catalogue"
	"sidegate/internal/domain"
	"sidegate/internal/fetch"
)

const sharedUUID = "a1a1a1a1-0000-4000-8000-000000000001"

// poolLink is one Reality exit of host, chosen by its server name.
func poolLink(label, host, sni string) string {
	return fmt.Sprintf("vless://%s@%s:443?security=reality&sni=%s&type=tcp&pbk=JKfC68h07m-NaOnVzJqoBWenFpzidYSUGv2DaOFWE8Q&sid=13f0a742&fp=chrome#%s",
		sharedUUID, host, sni, strings.ReplaceAll(label, " ", "%20"))
}

func dialedName(t *testing.T, l domain.Lineage) string {
	t.Helper()
	sni, _ := realityPicks(t, l)
	return sni
}

// serving leaves slot id on the server its Exit names, applied.
func (r *rig) serving(id domain.SlotID, server domain.Lineage) {
	r.t.Helper()
	r.c.evidence.epoch = "e1"
	r.putSlot(id, exitIntent(r.t, string(id), domain.ServerExit(server.ID)))
	r.frame(domain.WANUp, r.probe(string(server.ID), domain.Succeeded, 10))
	if got := r.server(id); got != server.ID {
		r.t.Fatalf("%s serves %q, want %s", id, got, server.ID)
	}
	r.reportApplied(id)
}

func (r *rig) wantServerMissing(id domain.SlotID, server domain.LineageID) {
	r.t.Helper()
	r.settle()
	row := r.c.state.slots[id]
	if reason, down := row.Selection.Down(); !down || reason != domain.ServerMissing {
		r.t.Errorf("%s: %s, want closed with its server missing", id, describe(row.Selection))
	}
	if exit, _ := row.Slot.Intent.Exit().Server(); exit != server {
		r.t.Errorf("%s: the Exit names %s, want %s kept", id, exit, server)
	}
}

// A pinned Exit closes when its feed puts another country, or another server, where its own was. The
// newcomer is another server: no tick, no pin and no Replaced event carries over to it, and a rule reads it.
func TestAPinnedExitNeverFollowsAnotherCountry(t *testing.T) {
	de, nl := poolLink("🇩🇪 DE", "de.example.net", "s1.example.com"), poolLink("🇳🇱 NL", "nl.example.net", "s1.example.com")
	for _, c := range []struct{ name, next string }{
		{"relabelled on its own connection", poolLink("🇯🇵 JP", "de.example.net", "s1.example.com")},
		{"another server with its credential", poolLink("🇯🇵 JP", "jp.example.net", "s1.example.com")},
	} {
		t.Run(c.name, func(t *testing.T) {
			r := newRig(t, t.TempDir())
			remoteSource(t, r, "acme")
			refreshed(t, r.c, "acme", parsedAcme(t, de+"\n"+nl), r.clock)
			was := r.living("acme")
			r.serving("tv", was["🇩🇪 DE"])
			r.putPicked("picked", "Picked", was["🇩🇪 DE"].ID, was["🇳🇱 NL"].ID)
			r.putGroup("japan", "Japan", ruleMembers(t, rule{Countries: []string{"JP"}}))

			r.clock = r.clock.Add(time.Hour)
			refreshed(t, r.c, "acme", parsedAcme(t, c.next+"\n"+nl), r.clock)
			now := r.living("acme")
			jp := now["🇯🇵 JP"]
			if jp.ID == was["🇩🇪 DE"].ID || jp.Presence != domain.Present || now["🇩🇪 DE"].Presence != domain.Missing || now["🇳🇱 NL"].Ref != was["🇳🇱 NL"].Ref {
				t.Fatalf("after the refresh: %+v", now)
			}
			r.wantServerMissing("tv", was["🇩🇪 DE"].ID)
			members := func(id domain.GroupID) (out []domain.LineageID) {
				for _, l := range r.c.world.Pool(domain.GroupExit(id)).members {
					out = append(out, l.ID)
				}
				return out
			}
			if got := members("picked"); !slices.Equal(got, []domain.LineageID{was["🇳🇱 NL"].ID}) {
				t.Errorf("the picked group holds %v, want NL alone", got)
			}
			if got := members("japan"); !slices.Equal(got, []domain.LineageID{jp.ID}) {
				t.Errorf("the country's group holds %v, want %s", got, jp.ID)
			}
			if got, err := r.app.Replaced(context.Background()); err != nil || len(got) != 0 {
				t.Errorf("replaced = %+v, %v, want none", got, err)
			}

			// Back within grace, the server its Exit names serves it again.
			r.clock = r.clock.Add(time.Hour)
			refreshed(t, r.c, "acme", parsedAcme(t, de+"\n"+nl), r.clock)
			r.frame(domain.WANUp, r.probe(string(was["🇩🇪 DE"].ID), domain.Succeeded, 10))
			r.settle()
			if got := r.server("tv"); got != was["🇩🇪 DE"].ID {
				t.Errorf("after DE came back the slot serves %q", got)
			}
		})
	}
}

// Schema 30's build kept one server for each connection, under any of its exits' names. The update reads
// each feed whole again, and every exit is its own server from then on: a pin whose name and exit agree
// stays as it was, one they don't follows its name, and closes where two exits have that name.
func TestAnUpdateListsEveryRealityExit(t *testing.T) {
	flags := []string{"🇩🇪", "🇳🇱", "🇫🇮", "🇸🇪", "🇫🇷", "🇵🇱", "🇨🇿", "🇦🇹", "🇨🇭", "🇮🇹", "🇪🇸", "🇬🇧", "🇺🇸", "🇯🇵", "🇸🇬"}
	host := func(pool int) string { return fmt.Sprintf("pool%d.example.net", pool) }
	sni := func(exit int) string { return fmt.Sprintf("exit%d.example.org", exit) }
	label := func(pool, exit int) string {
		if pool == 2 && exit == 5 {
			exit = 0 // Two exits of one pool have one name.
		}
		return fmt.Sprintf("%s P%d", flags[exit], pool)
	}
	var whole, collapsed []string
	for pool, exits := range []int{3, 5, 6, 8, 13, 15} {
		for exit := range exits {
			whole = append(whole, poolLink(label(pool, exit), host(pool), sni(exit)))
		}
		kept := 0
		if pool == 1 || pool == 2 {
			kept = 1 // Named for one exit, and dialing another.
		}
		collapsed = append(collapsed, poolLink(label(pool, 0), host(pool), sni(kept)))
	}

	r := newRig(t, t.TempDir())
	remoteSource(t, r, "acme")
	start := r.clock
	refreshedWith(t, r.c, "acme", fetch.Updated, parsedAcme(t, strings.Join(collapsed, "\n")), providerState(t, start, start, start.Add(30*24*time.Hour), ""))
	was := r.living("acme")
	agrees, named, twice := was["🇩🇪 P0"], was["🇩🇪 P1"], was["🇩🇪 P2"]
	if len(was) != 6 || dialedName(t, named) != sni(1) {
		t.Fatalf("collapsed: %+v", was)
	}
	r.serving("agrees", agrees)
	r.serving("named", named)
	r.serving("twice", twice)
	// A Replaced event as schema 30's build stored one, of a credential match.
	mustExec(t, r.c.store.writer, `UPDATE refresh_events SET replaced=CAST(? AS BLOB) WHERE outcome=?`,
		fmt.Sprintf(`[{"Lineage":%q,"Label":"🇩🇪 Deutschland","Previous":"🇩🇪 Germany"}]`, agrees.ID), int(fetch.Updated))
	mustExec(t, r.c.store.writer, "PRAGMA user_version=30")

	r = r.reopened()
	if body := storedFetch(t, r.c.state.fetches["acme"]); strings.Contains(body, "etag") || strings.Contains(body, "last_modified") {
		t.Fatalf("the update kept the validators: %s", body)
	}
	if got := r.living("acme"); !reflect.DeepEqual(got, was) {
		t.Fatalf("the update changed the servers: %+v, want %+v", got, was)
	}
	r.clock = r.clock.Add(time.Hour)
	refreshed(t, r.c, "acme", parsedAcme(t, strings.Join(whole, "\n")), r.clock)

	present := 0
	for _, l := range r.c.world.catalogue.Source("acme") {
		if l.Presence == domain.Present {
			present++
		}
	}
	if present != 50 {
		t.Errorf("%d servers present, want 50", present)
	}
	look := func(l domain.Lineage) domain.Lineage {
		got, _ := r.c.world.catalogue.Lookup(l.ID)
		return got
	}
	if got := look(agrees); got.Presence != domain.Present || got.Ref != agrees.Ref || got.Label != agrees.Label {
		t.Errorf("the server whose name and exit agree is now %+v", got)
	}
	if got := look(named); got.Presence != domain.Present || got.Label != named.Label || dialedName(t, got) != sni(0) {
		t.Errorf("the misnamed server is now %q dialing %s, presence %d; want its name's exit at once", got.Label, dialedName(t, got), got.Presence)
	}
	if got := look(twice); got.Presence != domain.Missing {
		t.Errorf("the misnamed server two exits share the name of is %q, presence %d, want missing", got.Label, got.Presence)
	}
	r.wantServerMissing("twice", twice.ID)

	got, err := r.app.Replaced(context.Background())
	if err != nil || len(got) != 2 || got[0].Server != named.ID || got[1].Server != agrees.ID || got[1].Label != "Deutschland" || got[1].PreviousLabel != "Germany" {
		t.Errorf("replaced = %+v, %v, want this refresh's and the older build's", got, err)
	}
}

// An ended subscription's dummy server is declined on a pool as on a fleet, wherever the panel puts it.
func TestAnEndedSubscriptionsDummyServerLeavesAPoolAlone(t *testing.T) {
	pool := poolLink("🇩🇪 DE", "pool.example.net", "s1.example.com") + "\n" + poolLink("🇳🇱 NL", "pool.example.net", "s2.example.com")
	for name, dummy := range map[string]string{
		"on another address":              poolLink("Expired", "1.1.1.1", "s1.example.com"),
		"on the pool's own, unnamed exit": poolLink("Expired", "pool.example.net", "expired.example.com"),
	} {
		t.Run(name, func(t *testing.T) {
			r := newRig(t, t.TempDir())
			remoteSource(t, r, "acme")
			start := r.clock
			refreshedWith(t, r.c, "acme", fetch.Updated, parsedAcme(t, pool), providerState(t, start, start, start.Add(time.Hour), ""))
			was := r.living("acme")
			r.clock = start.Add(2 * time.Hour)
			refreshedWith(t, r.c, "acme", fetch.Updated, parsedAcme(t, dummy), providerState(t, r.clock, r.clock, start.Add(time.Hour), ""))
			if got := r.living("acme"); !reflect.DeepEqual(got, was) {
				t.Errorf("servers = %+v, want %+v untouched", got, was)
			}
			if n := refreshOutcomes(t, r, fetch.Unchanged); n != 1 {
				t.Errorf("unchanged refreshes = %d, want 1", n)
			}
		})
	}
}

// A provider that rotated its one server name for good answers every conditional request after it 304.
// While the stored name is absent the source is asked unconditionally, so the day and three refreshes that
// call it rotated out pass; before and after, its validators are sent.
func TestARotatedPickOutlivesA304(t *testing.T) {
	for _, validator := range []string{"etag", "last_modified"} {
		t.Run(validator, func(t *testing.T) {
			r := newRig(t, t.TempDir())
			remoteSource(t, r, "acme")
			sni, answered := "old.example.com", "old.example.com" // What the provider lists, and what its last validator is of.
			said := func() catalogue.FetchState {
				answered = sni
				value := map[string]string{"etag": `"` + sni + `"`, "last_modified": "Tue, 03 Nov 2026 10:00:00 GMT"}[validator]
				return fetchStateOf(t, map[string]any{validator: value, "checked_at": r.clock, "updated_at": r.clock, "retry_after": time.Time{}, "metadata": map[string]any{}})
			}
			refreshedWith(t, r.c, "acme", fetch.Updated, parsedAcme(t, poolLink("Edge", "edge.example.net", sni)), said())
			was := r.living("acme")["Edge"]

			// refresh asks as the daemon does, and says whether it sent the validator.
			refresh := func() bool {
				t.Helper()
				r.clock = r.clock.Add(time.Hour)
				r.wanReads(domain.WANUp)
				if _, err := r.take(RefreshSource{ID: "acme"}); err != nil {
					t.Fatal(err)
				}
				r.c.startFetches(r.clock)
				job := <-r.c.fetchJobs
				agent, location, hwid := job.Identity()
				asked := func(state catalogue.FetchState) bool {
					return reflect.DeepEqual(job, catalogue.NewRequest(job.Basis(), agent, location, hwid, state))
				}
				stored := r.c.state.fetches["acme"]
				conditional := asked(stored)
				if !conditional && !asked(stored.WithoutValidators()) {
					t.Fatalf("asked with another state than %s", storedFetch(t, stored))
				}
				if conditional && sni == answered {
					refreshedWith(t, r.c, "acme", fetch.Unchanged, catalogue.Document{}, said())
				} else {
					refreshedWith(t, r.c, "acme", fetch.Updated, parsedAcme(t, poolLink("Edge", "edge.example.net", sni)), said())
				}
				return conditional
			}
			if !refresh() {
				t.Fatal("a source whose servers hold every pick was asked unconditionally")
			}
			sni = "new.example.com"
			if !refresh() { // Its body is new, so the provider answers it in full.
				t.Fatal("the refresh that first lacks the pick was asked unconditionally")
			}
			for hour := 1; hour <= 24; hour++ {
				if got := dialedName(t, r.living("acme")["Edge"]); got != "old.example.com" {
					t.Fatalf("%d hours on it dials %s", hour, got)
				}
				if refresh() {
					t.Fatalf("hour %d: asked with a validator while the pick is absent", hour)
				}
			}
			if now := r.living("acme")["Edge"]; now.ID != was.ID || dialedName(t, now) != "new.example.com" || now.Reality != nil {
				t.Fatalf("a day on it dials %s, absences %v", dialedName(t, now), now.Reality)
			}
			if !refresh() {
				t.Error("the source is still asked unconditionally with every pick held")
			}
		})
	}
}

// Schema 31 drops each source's validators and nothing else it remembers of its fetches.
func TestMigrateValidators(t *testing.T) {
	r := newRig(t, t.TempDir())
	remoteSource(t, r, "acme")
	refreshed(t, r.c, "acme", parsedAcme(t, poolLink("🇩🇪 DE", "pool.example.net", "s1.example.com")), r.clock)
	if _, err := r.take(PutSource{ID: "paused", Input: SourceInput{Name: "Paused", Remote: &RemoteInput{URL: domain.NewSecret("https://example.net/f"), RefreshEvery: 6 * time.Hour, Paused: true}}}); err != nil {
		t.Fatal(err)
	}
	quota := map[string]any{"Upload": 1, "Limit": 100, "Expires": t0.Add(30 * 24 * time.Hour), "ObservedAt": t0}
	states := map[domain.SourceID]map[string]any{
		"acme": {"etag": `"v"`, "last_modified": "Tue, 03 Nov 2026 10:00:00 GMT", "checked_at": t0, "updated_at": t0.Add(-time.Hour),
			"failures": 4, "failure": fetch.HTTPFailure(503), "retry_after": t0.Add(30 * time.Minute),
			"metadata": map[string]any{"Title": "Provider", "Announcement": "Maintenance", "SuggestedRefresh": 7 * time.Hour, "Quota": quota}},
		"paused": {"etag": `W/"w"`, "checked_at": t0, "updated_at": t0, "retry_after": time.Time{}, "metadata": map[string]any{"Title": "Other"}},
	}
	want := map[domain.SourceID]string{}
	for id, fields := range states {
		body, err := json.Marshal(fields)
		if err != nil {
			t.Fatal(err)
		}
		mustExec(t, r.c.store.writer, `INSERT INTO fetch_state VALUES(?,?) ON CONFLICT(source) DO UPDATE SET body=excluded.body`, string(id), body)
		delete(fields, "etag")
		delete(fields, "last_modified")
		want[id] = storedFetch(t, fetchStateOf(t, fields))
	}
	mustExec(t, r.c.store.writer, "PRAGMA user_version=30")
	kept := []string{"sources", "lineages", "slots", "groups", "refresh_events"}
	before := rows(t, r.dir, kept...)

	r = r.reopened()
	if v := schemaVersion(t, r.c.store.writer); v != stateSchemaVersion {
		t.Fatalf("schema %d after opening 30", v)
	}
	for id, state := range want {
		if got := storedFetch(t, r.c.state.fetches[id]); got != state {
			t.Errorf("%s: %s, want %s", id, got, state)
		}
	}
	if s := r.c.state.fetches["acme"].Status(); s.Failures != 4 || s.FailureCode != fetch.HTTPFailure(503) {
		t.Errorf("status %+v, want the failures kept", s)
	}
	if remote, _ := r.c.state.sources["paused"].Origin.Remote(); !remote.Paused {
		t.Error("the paused source resumed")
	}
	if after := rows(t, r.dir, kept...); !reflect.DeepEqual(after, before) {
		t.Errorf("the migration changed other rows:\n%v\nwant\n%v", after, before)
	}
}

// A pasted source takes each server name of one host as a server, together or one at a time, and refuses
// only the one it has.
func TestAPastedSourceTakesRealitySiblings(t *testing.T) {
	r := newRig(t, t.TempDir())
	link := func(label, sni string) string { return poolLink(label, "pool.example.net", sni) }
	a, b, c := link("A", "s1.example.com"), link("B", "s2.example.com"), link("C", "s3.example.com")
	r.pasteServers("m", a+"\n"+b)
	add := func(text string) error {
		_, err := r.take(AddManualServers{ID: "m", Expected: r.revision("m"), Text: domain.NewSecret(text), Document: parsedAcme(t, text)})
		return err
	}
	if err := add(c); err != nil {
		t.Fatalf("adding a sibling: %v", err)
	}
	if err := add(link("Again", "S1.example.com")); err == nil || !strings.Contains(err.Error(), "already in this source") {
		t.Errorf("adding A again: %v, want it refused", err)
	}
	was := r.living("m")
	if len(was) != 3 {
		t.Fatalf("servers = %+v, want three", was)
	}

	// Past its grace a server the paste dropped is not revived but buried, and the one added is new.
	r.pasteServers("m", a+"\n"+b)
	r.clock = r.clock.Add(lineageGrace)
	if err := add(c); err != nil {
		t.Fatal(err)
	}
	if now := r.living("m")["C"]; now.Presence != domain.Present || now.ID == was["C"].ID || dialedName(t, now) != "s3.example.com" {
		t.Errorf("C added past its grace is %+v, was %s", now, was["C"].ID)
	}
	if old, kept := r.c.world.catalogue.Lookup(was["C"].ID); kept && old.Presence != domain.Tombstone {
		t.Errorf("C as it was has presence %d, want it buried", old.Presence)
	}
}

// A fetch that fails while a pick is absent leaves nothing to ask conditionally with, so the retry reads
// the document too. Once a document holds every pick, its validators are sent again.
func TestAFailedFetchAwaitingAPickIsRetriedUnconditionally(t *testing.T) {
	r := newRig(t, t.TempDir())
	// An address no fetch dials, so each fails at once with no network.
	if _, err := r.take(PutSource{ID: "acme", Input: SourceInput{Name: "Acme", Remote: &RemoteInput{URL: domain.NewSecret("https://127.0.0.1/f"), RefreshEvery: 6 * time.Hour}}}); err != nil {
		t.Fatal(err)
	}
	r.wanReads(domain.WANUp)
	r.c.startFetches(r.clock)
	<-r.c.fetchJobs
	said := func() catalogue.FetchState {
		return fetchStateOf(t, map[string]any{"etag": `"v"`, "last_modified": "Tue, 03 Nov 2026 10:00:00 GMT", "checked_at": r.clock, "updated_at": r.clock, "retry_after": time.Time{}, "metadata": map[string]any{"Title": "Provider"}})
	}
	next := func() catalogue.Request {
		t.Helper()
		r.clock = r.clock.Add(time.Hour)
		r.wanReads(domain.WANUp)
		if _, err := r.take(RefreshSource{ID: "acme"}); err != nil {
			t.Fatal(err)
		}
		r.c.startFetches(r.clock)
		return <-r.c.fetchJobs
	}
	asks := func(job catalogue.Request, state catalogue.FetchState) bool {
		agent, location, hwid := job.Identity()
		return reflect.DeepEqual(job, catalogue.NewRequest(job.Basis(), agent, location, hwid, state))
	}
	stored := func() catalogue.FetchState { return r.c.state.fetches["acme"] }

	held, other := poolLink("Edge", "edge.example.net", "a.example.com"), poolLink("Edge", "edge.example.net", "b.example.com")
	refreshedWith(t, r.c, "acme", fetch.Updated, parsedAcme(t, held), said())
	next()
	refreshedWith(t, r.c, "acme", fetch.Updated, parsedAcme(t, other), said())

	fetcher, err := catalogue.NewFetcher(catalogue.Limits{}, catalogue.CountryPolicy{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	for try := uint32(1); try <= 2; try++ {
		job := next()
		if !asks(job, stored().WithoutValidators()) {
			t.Fatalf("try %d asked conditionally", try)
		}
		failed := fetcher.Fetch(context.Background(), job)
		if failed.Outcome != fetch.FetchFailed {
			t.Fatalf("outcome %v, want a failure", failed.Outcome)
		}
		if err := r.c.applyRefresh(context.Background(), failed); err != nil {
			t.Fatal(err)
		}
		if body := storedFetch(t, stored()); strings.Contains(body, "etag") || strings.Contains(body, "last_modified") ||
			stored().Status().Failures != try || stored().Provider().Title != "Provider" {
			t.Fatalf("after failure %d the state is %s", try, body)
		}
	}
	next()
	refreshedWith(t, r.c, "acme", fetch.Updated, parsedAcme(t, held), said())
	if job := next(); !asks(job, stored()) || !strings.Contains(storedFetch(t, stored()), "etag") {
		t.Error("with every pick held the source is still asked unconditionally")
	}
}
