package daemon

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"sidegate/internal/catalogue"
	"sidegate/internal/domain"
	"sidegate/internal/fetch"
)

// fetchStateOf is a fetch's state from its stored form.
func fetchStateOf(t *testing.T, fields map[string]any) catalogue.FetchState {
	t.Helper()
	body, err := json.Marshal(fields)
	if err != nil {
		t.Fatal(err)
	}
	var fs catalogue.FetchState
	if err := fs.UnmarshalBinary(body); err != nil {
		t.Fatal(err)
	}
	return fs
}

func storedFetch(t *testing.T, fs catalogue.FetchState) string {
	t.Helper()
	body, err := fs.MarshalBinary()
	if err != nil {
		t.Fatal(err)
	}
	return string(body)
}

// C59: a source moved to another URL keeps nothing the old host said: no Retry-After floor holds its
// first fetch, no validator of the old host reaches the new one, no old provider's word shows, and an
// announcement marked read was the old provider's.
func TestAURLChangeForgetsTheOldHostsFetchState(t *testing.T) {
	ctx := context.Background()
	r := newRig(t, t.TempDir())
	remoteSource(t, r, "acme")
	old := fetchStateOf(t, map[string]any{
		"etag": `"old-v1"`, "last_modified": "Tue, 03 Nov 2026 10:00:00 GMT", "checked_at": r.clock, "updated_at": r.clock,
		"retry_after": r.clock.Add(7 * 24 * time.Hour), "metadata": map[string]any{"Title": "OldProvider", "Announcement": "Moving hosts"},
	})
	refreshedWith(t, r.c, "acme", fetch.Updated, providerLinks(t, "s1.example.net:443"), old)
	if _, err := r.c.accept(ctx, r.c.now(), MarkAnnouncement{ID: "acme", Seen: "Moving hosts"}); err != nil {
		t.Fatal(err)
	}

	r.clock = r.clock.Add(time.Minute)
	revision := domain.IntentRevision(r.c.state.sources["acme"].Revision)
	if _, err := r.c.accept(ctx, r.c.now(), PutSource{ID: "acme", Expected: revision, Input: SourceInput{Name: "Acme",
		Remote: &RemoteInput{URL: domain.NewSecret("https://new.example.org/f"), RefreshEvery: 6 * time.Hour}}}); err != nil {
		t.Fatal(err)
	}
	zero := storedFetch(t, catalogue.FetchState{})
	if got := storedFetch(t, r.c.state.fetches["acme"]); got != zero {
		t.Errorf("fetch state after the URL change = %s, want none", got)
	}
	if remote, _ := r.c.state.sources["acme"].Origin.Remote(); remote.SeenAnnouncement != "" {
		t.Errorf("seen announcement = %q, want none", remote.SeenAnnouncement)
	}
	r.c.startFetches(r.clock)
	select {
	case job := <-r.c.fetchJobs:
		if job.Basis().Revision != r.c.state.sources["acme"].Revision {
			t.Errorf("the fetch's basis = %+v", job.Basis())
		}
	default:
		t.Error("the new URL waits for the old host's Retry-After")
	}

	r.close()
	r = newRigAt(t, r.dir, r.clock)
	if got := storedFetch(t, r.c.state.fetches["acme"]); got != zero {
		t.Errorf("after a restart the fetch state = %s, want none", got)
	}
}

// C59: the page's save of another URL answers, and keeps as its receipt, the source with nothing the
// old host said: no provider's word, no last check, no failures, a name that follows the new host,
// and a fetch due at once.
func TestAURLChangeAnswersWithTheNewHostsFetchState(t *testing.T) {
	ctx := context.Background()
	r := newRig(t, t.TempDir())
	remoteSource(t, r, "acme")
	refreshedWith(t, r.c, "acme", fetch.Updated, providerLinks(t, "s1.example.net:443"), fetchStateOf(t, map[string]any{
		"checked_at": r.clock, "updated_at": r.clock, "failures": 2, "failure": fetch.HTTPFailure(503), "retry_after": r.clock.Add(24 * time.Hour),
		"metadata": map[string]any{"Title": "OldProvider", "Announcement": "Moving hosts", "SupportURL": "https://old.example/help"},
	}))
	r.clock = r.clock.Add(time.Minute)
	body, err := json.Marshal(map[string]any{"name": "", "origin": map[string]any{"kind": "remote", "url": "https://new.example.org/f",
		"userAgent": "", "refreshEverySeconds": 21600, "paused": false}})
	if err != nil {
		t.Fatal(err)
	}
	answer := r.write(http.MethodPut, "api/sources/acme", "rotate", sourceMatch(r.c.state.sources["acme"].Revision), string(body))
	if answer.status != http.StatusOK {
		t.Fatalf("answered %d %s", answer.status, answer.body)
	}
	receipt, _, found, err := r.c.store.receipt(ctx, "rotate")
	if err != nil || !found || receipt.Answer == nil || string(receipt.Answer.Body) != answer.body {
		t.Fatalf("receipt %+v (found %v, %v), want the answer %s", receipt.Answer, found, err, answer.body)
	}
	var view SourceView
	if err := json.Unmarshal(receipt.Answer.Body, &view); err != nil {
		t.Fatal(err)
	}
	remote := view.Origin.RemoteOriginDTO
	if view.Name != "new.example.org" || remote.Provider.Title != "" || remote.Provider.Announcement != "" || remote.Provider.SupportURL != "" {
		t.Errorf("name %q, provider %+v, want the new host's name and no provider's word", view.Name, remote.Provider)
	}
	if f := remote.Fetch; f.CheckedAt != nil || f.UpdatedAt != nil || f.Failures != 0 || f.FailureCode != nil {
		t.Errorf("fetch %+v, want none", f)
	}
	if remote.DueAt.After(r.clock) {
		t.Errorf("due at %s, want at once", remote.DueAt)
	}
}

// C59: another User-Agent drops the validators the old one was answered with, so a panel that picks
// its format by agent answers in full. Everything else the host said stays: a failing source keeps
// its failures, their backoff and the provider's Retry-After.
func TestAUserAgentChangeDropsTheValidators(t *testing.T) {
	cases := []struct {
		name   string
		change func(t *testing.T, r *rig)
	}{
		{"refresh", func(t *testing.T, r *rig) {
			if _, err := r.c.accept(context.Background(), r.c.now(), RefreshSource{ID: "acme", UserAgent: "Hiddify/2.5.7"}); err != nil {
				t.Fatal(err)
			}
		}},
		{"save", func(t *testing.T, r *rig) {
			revision := domain.IntentRevision(r.c.state.sources["acme"].Revision)
			if _, err := r.c.accept(context.Background(), r.c.now(), PutSource{ID: "acme", Expected: revision, Input: SourceInput{Name: "Acme",
				Remote: &RemoteInput{UserAgent: "Hiddify/2.5.7", RefreshEvery: 6 * time.Hour}}}); err != nil {
				t.Fatal(err)
			}
		}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r := newRig(t, t.TempDir())
			remoteSource(t, r, "acme")
			start := r.clock
			failing := map[string]any{
				"etag": `"v"`, "last_modified": "Tue, 03 Nov 2026 10:00:00 GMT", "checked_at": start, "updated_at": start.Add(-time.Hour),
				"failures": 4, "failure": fetch.HTTPFailure(503), "retry_after": start.Add(30 * time.Minute),
				"metadata": map[string]any{"Title": "Provider", "Announcement": "Maintenance"},
			}
			refreshedWith(t, r.c, "acme", fetch.Updated, providerLinks(t, "s1.example.net:443"), fetchStateOf(t, failing))
			delete(failing, "etag")
			delete(failing, "last_modified")
			want := storedFetch(t, fetchStateOf(t, failing))
			r.clock = start.Add(time.Minute)
			tc.change(t, r)
			check := func(state catalogue.FetchState) {
				t.Helper()
				if got := storedFetch(t, state); got != want {
					t.Errorf("state = %s, want %s", got, want)
				}
				if s := state.Status(); s.Failures != 4 || s.FailureCode != fetch.HTTPFailure(503) {
					t.Errorf("status %+v, want the four failures kept", s)
				}
			}
			check(r.c.state.fetches["acme"])
			r.close()
			r = newRigAt(t, r.dir, r.clock)
			check(r.c.state.fetches["acme"])
		})
	}
}

// churnLinks is a feed of n servers all new in round, each with its own credential and address.
func churnLinks(t *testing.T, round, n int) catalogue.Document {
	t.Helper()
	lines := make([]string, n)
	for i := range lines {
		lines[i] = fmt.Sprintf("vless://%08x-0000-4000-8000-%012x@198.%d.%d.%d:443?security=tls&sni=x.example#node-%d-%d",
			round+1, i+1, 51+round, i/250+1, i%250+1, round, i)
	}
	return parsedAcme(t, strings.Join(lines, "\n"))
}

// probedAll gives every present server of the source a result at the rig's clock.
func probedAll(r *rig, id domain.SourceID) {
	for _, l := range r.c.world.catalogue.Source(id) {
		if l.Presence == domain.Present {
			rec := r.c.evidence.book.records[l.ID]
			rec.Last = r.clock
			r.c.evidence.book.records[l.ID] = rec
		}
	}
}

func tombstones(r *rig, id domain.SourceID) []domain.Lineage {
	var out []domain.Lineage
	for _, l := range r.c.world.catalogue.Source(id) {
		if l.Presence == domain.Tombstone {
			out = append(out, l)
		}
	}
	return out
}

// C67: a feed that lists new servers every day leaves no tombstone of a server never probed, since
// nothing names it, and the one probed it keeps has no server and no identity.
func TestABuriedServerNeverProbedIsCollected(t *testing.T) {
	r := newRig(t, t.TempDir())
	remoteSource(t, r, "acme")
	var probed domain.LineageID
	for round := range 8 {
		r.clock = r.clock.Add(24 * time.Hour)
		refreshed(t, r.c, "acme", churnLinks(t, round, 50), r.clock)
		if round == 0 {
			probed = r.c.world.catalogue.Source("acme")[0].ID
			rec := r.c.evidence.book.records[probed]
			rec.Last = r.clock
			r.c.evidence.book.records[probed] = rec
		}
	}
	left := tombstones(r, "acme")
	if len(left) != 1 || left[0].ID != probed {
		t.Fatalf("tombstones = %d, want only the probed %s", len(left), probed)
	}
	if _, hops := left[0].Server.Closure(); len(hops) > 0 || left[0].Identity != (domain.Identity{}) {
		t.Errorf("the tombstone keeps %d hops and identity %+v", len(hops), left[0].Identity)
	}
	if lineages, records := len(r.c.world.catalogue.Source("acme")), len(r.c.evidence.book.records); records != lineages {
		t.Errorf("records = %d, lineages = %d, want one each", records, lineages)
	}
	r.close()
	r = newRigAt(t, r.dir, r.clock)
	if got := len(tombstones(r, "acme")); got != 1 {
		t.Errorf("after a restart tombstones = %d, want 1", got)
	}
}

// C67: however many probed servers a churning feed buries, a source keeps at most maxTombstones of
// them, the ones gone least long.
func TestASourceKeepsBoundedTombstones(t *testing.T) {
	const limit, per = maxTombstones, 600
	r := newRig(t, t.TempDir())
	remoteSource(t, r, "acme")
	var gone []time.Time
	for round := range 8 {
		r.clock = r.clock.Add(24 * time.Hour)
		refreshed(t, r.c, "acme", churnLinks(t, round, per), r.clock)
		probedAll(r, "acme")
		gone = append(gone, r.clock)
	}
	left := tombstones(r, "acme")
	if len(left) > limit {
		t.Fatalf("tombstones = %d, want at most %d", len(left), limit)
	}
	for _, l := range left {
		if l.MissingSince.Before(gone[1]) {
			t.Errorf("tombstone %s gone since %s kept over newer ones", l.ID, l.MissingSince)
			break
		}
	}
}

// B06's bound on what a refresh_events row keeps holds for the last refresh the controller keeps in
// memory: a feed sending more diagnostics or replaced servers keeps the first maxEventEntries.
func TestTheLastRefreshKeepsBoundedDiagnosticsAndReplaced(t *testing.T) {
	const n = maxEventEntries + 50
	r := newRig(t, t.TempDir())
	remoteSource(t, r, "acme")
	feed := func(at string) catalogue.Document {
		lines := make([]string, 0, 2*n)
		for i := range n {
			lines = append(lines, fmt.Sprintf("vless://%08x-0000-4000-8000-%012x@%s%d.example.net:443?security=none#node-%d", 7, i+1, at, i, i))
			lines = append(lines, "vless://nothing@")
		}
		return parsedAcme(t, strings.Join(lines, "\n"))
	}
	refreshed(t, r.c, "acme", feed("a"), r.clock)
	r.clock = r.clock.Add(time.Hour)
	moved := feed("b")
	if len(moved.Diagnostics()) <= maxEventEntries {
		t.Fatalf("diagnostics = %d, want more than %d", len(moved.Diagnostics()), maxEventEntries)
	}
	refreshed(t, r.c, "acme", moved, r.clock)
	diff := r.c.diffs["acme"]
	// A capacity of n would be the whole list's array, kept alive by the first entries.
	if len(diff.Replaced) != maxEventEntries || cap(diff.Replaced) >= n {
		t.Errorf("replaced = %d (cap %d), want %d", len(diff.Replaced), cap(diff.Replaced), maxEventEntries)
	}
	if len(diff.Diagnostics) != maxEventEntries || cap(diff.Diagnostics) >= n {
		t.Errorf("diagnostics = %d (cap %d), want %d", len(diff.Diagnostics), cap(diff.Diagnostics), maxEventEntries)
	}
	if diff.Changed != n {
		t.Errorf("changed = %d, want every replaced server counted", diff.Changed)
	}
}
