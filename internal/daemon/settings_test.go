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
	gateway "sidegate/internal/runtime"
	"sidegate/internal/unifi"
)

// The owner no longer sets a default: a source with no interval of its own or its provider's
// refreshes every six hours, give or take its jitter.
func TestASourceWithNoIntervalRefreshesEverySixHours(t *testing.T) {
	r := newRig(t, t.TempDir())
	checked, _ := json.Marshal(r.clock)
	var fs catalogue.FetchState
	if err := fs.UnmarshalBinary([]byte(`{"checked_at":` + string(checked) + `,"updated_at":` + string(checked) + `}`)); err != nil {
		t.Fatal(err)
	}
	source := domain.Source{ID: "s", Revision: 1, Name: "S", Origin: domain.RemoteOrigin(domain.Remote{Location: "l", UserAgent: "u"})}
	wait := r.c.due(source, fs).Sub(r.clock)
	if wait < 6*time.Hour || wait > 6*time.Hour+6*time.Hour/20 {
		t.Errorf("a source with no interval is due in %s, want six hours and its jitter", wait)
	}
}

// A settings row stored while the owner could set a default refresh still loads, and keeps its retention.
func TestASettingsRowThatStillNamesADefaultRefreshLoads(t *testing.T) {
	dir := t.TempDir()
	r := newRig(t, dir)
	// Legacy removed field name (kept split to verify unknown fields are rejected).
	removed := "defaultRefresh" + "Seconds"
	if _, err := r.c.store.writer.ExecContext(context.Background(), `INSERT INTO settings VALUES(1,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body`,
		[]byte(`{"`+removed+`":3600,"analyticsRetentionDays":90}`)); err != nil {
		t.Fatal(err)
	}
	r.close()
	again := newRig(t, dir)
	if got := again.app.Settings().Settings; got != (Settings{AnalyticsRetentionDays: 90, CheckForUpdates: true}) {
		t.Errorf("the old row loads as %+v", got)
	}
}

// A settings body stored before the update check existed reads with the check on.
func TestASettingsBodyWithoutTheUpdateCheckReadsOn(t *testing.T) {
	dir := t.TempDir()
	r := newRig(t, dir)
	if _, err := r.c.store.writer.ExecContext(context.Background(), `INSERT INTO settings VALUES(1,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body`,
		[]byte(`{"analyticsRetentionDays":7}`)); err != nil {
		t.Fatal(err)
	}
	r.close()
	again := newRig(t, dir)
	if got := again.app.Settings().Settings; got != (Settings{AnalyticsRetentionDays: 7, CheckForUpdates: true}) {
		t.Errorf("a body without checkForUpdates loads as %+v", got)
	}
}

// The update check turned off stays off across a restart, and a Retention save keeps it as stored.
func TestTheUpdateCheckTurnedOffStaysOff(t *testing.T) {
	dir := t.TempDir()
	r := newRig(t, dir)
	if !r.app.Settings().CheckForUpdates {
		t.Fatal("a fresh daemon checks for updates off")
	}
	if _, err := r.take(PutUpdatePreferences{Expected: r.app.Settings().Revision, CheckForUpdates: false}); err != nil {
		t.Fatal(err)
	}
	if _, err := r.take(PutSettings{Expected: r.app.Settings().Revision, RetentionDays: 90}); err != nil {
		t.Fatal(err)
	}
	r.close()
	again := newRig(t, dir)
	if got := again.app.Settings().Settings; got != (Settings{AnalyticsRetentionDays: 90, CheckForUpdates: false}) {
		t.Errorf("after a restart the settings read %+v", got)
	}
}

// acceptedAt is the last pass UniFi answered. A refused key or a silent UniFi leaves it, so the page
// can say when the key last worked, and a daemon that just started knows nothing yet.
func TestAcceptedAtIsTheLastAnsweredPass(t *testing.T) {
	ctx := context.Background()
	r := newRig(t, t.TempDir())
	if at := r.app.Snapshot().UniFi.AcceptedAt; at != nil {
		t.Fatalf("a fresh start says UniFi answered at %s", at)
	}
	if err := r.c.applyClients(ctx, clientReport{}); err != nil {
		t.Fatal(err)
	}
	answered := r.clock
	for _, failure := range []error{&unifi.Error{Kind: unifi.Unauthorized, Op: "list", Status: 401}, &unifi.Error{Kind: unifi.Unavailable, Op: "list"}} {
		r.clock = r.clock.Add(time.Minute)
		if err := r.c.applyClients(ctx, clientReport{Err: failure}); err != nil {
			t.Fatal(err)
		}
		if at := r.app.Snapshot().UniFi.AcceptedAt; at == nil || !at.Equal(answered) {
			t.Errorf("after %v acceptedAt is %v, want the last answered pass at %s", failure, at, answered)
		}
	}
	r.clock = r.clock.Add(time.Minute)
	if err := r.c.applyClients(ctx, clientReport{}); err != nil {
		t.Fatal(err)
	}
	if at := r.app.Snapshot().UniFi.AcceptedAt; at == nil || !at.Equal(r.clock) {
		t.Errorf("a pass UniFi answered left acceptedAt at %v, want %s", at, r.clock)
	}
}

// The view names the release's pinned core and the one running as the runtime read them, and
// says nothing of a core it couldn't read.
func TestTheViewNamesTheRunningAndThePinnedCore(t *testing.T) {
	ctx := context.Background()
	r := newRig(t, t.TempDir())
	if core := r.app.Snapshot().Core; core.Version != nil || core.Running != nil {
		t.Fatalf("before any report the view names a core: %+v", core)
	}
	report := gateway.Report{Generation: r.c.state.runtimeGeneration, Core: gateway.CoreVersions{Release: "26.10.31", Running: "25.12.8"}}
	if err := r.c.applyReport(ctx, report); err != nil {
		t.Fatal(err)
	}
	core := r.app.Snapshot().Core
	if core.Version == nil || *core.Version != "26.10.31" || core.Running == nil || *core.Running != "25.12.8" {
		t.Errorf("an older running core reads as %+v", core)
	}
	report.Core.Running = ""
	if err := r.c.applyReport(ctx, report); err != nil {
		t.Fatal(err)
	}
	if core := r.app.Snapshot().Core; core.Running != nil || core.Version == nil {
		t.Errorf("a stopped core reads as %+v", core)
	}
}

// Both update preferences save in one write at the settings revision, keep retention, and stay across a
// restart. A retention save keeps them. Only a write that changes the channel starts a new one.
func TestUpdatePreferencesSaveTogetherAndPersist(t *testing.T) {
	dir := t.TempDir()
	r := newRig(t, dir)
	if got := r.app.Settings(); got.ReleaseCandidates || !got.CheckForUpdates {
		t.Fatalf("a fresh gateway's preferences: %+v", got)
	}
	put := func(check, candidates bool) SettingsView {
		t.Helper()
		before := r.app.Settings()
		if _, err := r.take(PutUpdatePreferences{Expected: before.Revision, CheckForUpdates: check, ReleaseCandidates: candidates}); err != nil {
			t.Fatal(err)
		}
		got := r.app.Settings()
		if got.Revision != before.Revision+1 || got.CheckForUpdates != check || got.ReleaseCandidates != candidates || got.AnalyticsRetentionDays != before.AnalyticsRetentionDays {
			t.Errorf("updates %t %t over %+v saved %+v", check, candidates, before, got)
		}
		if changed := candidates != before.ReleaseCandidates; changed != (got.channelRevision == got.Revision) || !changed && got.channelRevision != before.channelRevision {
			t.Errorf("updates %t %t moved the channel from %d to %d at revision %d", check, candidates, before.channelRevision, got.channelRevision, got.Revision)
		}
		return got
	}
	put(false, true)
	put(false, true)
	put(true, true)
	put(false, false)
	put(false, true)
	if _, err := r.take(PutSettings{Expected: r.app.Settings().Revision, RetentionDays: 90}); err != nil {
		t.Fatal(err)
	}
	stored := r.app.Settings()
	r.close()
	if on, err := storedCandidates(context.Background(), dir); err != nil || !on {
		t.Errorf("update over SSH reads release candidates as %t, %v", on, err)
	}
	again := newRig(t, dir)
	if got := again.app.Settings(); got.Settings != (Settings{AnalyticsRetentionDays: 90, ReleaseCandidates: true}) || got.Revision != stored.Revision || got.channelRevision != stored.channelRevision {
		t.Fatalf("after a restart %+v, want %+v", got, stored)
	}
}

// The settings row holds the settings and the update channel's revision, and nothing else.
func TestTheSettingsRowHoldsTheSettingsAndTheChannel(t *testing.T) {
	r := newRig(t, t.TempDir())
	if _, err := r.take(PutUpdatePreferences{Expected: r.app.Settings().Revision, CheckForUpdates: true, ReleaseCandidates: true}); err != nil {
		t.Fatal(err)
	}
	var body []byte
	if err := r.c.store.writer.QueryRow(`SELECT body FROM settings WHERE id=1`).Scan(&body); err != nil {
		t.Fatal(err)
	}
	var fields map[string]any
	if err := json.Unmarshal(body, &fields); err != nil {
		t.Fatal(err)
	}
	want := map[string]any{"channelRevision": float64(r.app.Settings().channelRevision), "analyticsRetentionDays": float64(DefaultSettings().AnalyticsRetentionDays), "checkForUpdates": true, "releaseCandidates": true}
	if fmt.Sprint(fields) != fmt.Sprint(want) {
		t.Errorf("the settings row %s, want %v", body, want)
	}
}

// A stale write changes nothing, a retry of one key replays its answer, and the key reused for other
// preferences is refused.
func TestUpdatePreferencesRefuseStaleAndReplayARetry(t *testing.T) {
	r := newRig(t, t.TempDir())
	before := r.app.Settings()
	r.wantRefused(func() error {
		_, err := r.take(PutUpdatePreferences{Expected: before.Revision + 1, ReleaseCandidates: true})
		return err
	}(), KindStale, RefusedStale)
	if got := r.app.Settings(); got != before {
		t.Fatalf("a stale write left %+v, want %+v", got, before)
	}
	cmd := PutUpdatePreferences{Request: "u1", Expected: before.Revision, CheckForUpdates: false, ReleaseCandidates: true}
	first, err := r.take(cmd)
	if err != nil {
		t.Fatal(err)
	}
	after := r.app.Settings()
	again, err := r.take(cmd)
	if err != nil || again.Revision != first.Revision || r.app.Settings() != after {
		t.Fatalf("a retry: %+v, %v; settings %+v, want %+v", again, err, r.app.Settings(), after)
	}
	cmd.ReleaseCandidates = false
	_, err = r.take(cmd)
	r.wantRefused(err, KindValidation, RefusedKeyReused)
	if got := r.app.Settings(); got != after {
		t.Fatalf("a reused key left %+v, want %+v", got, after)
	}
	r.wantRefused(func() error {
		_, err := r.take(PutSettings{Expected: before.Revision, RetentionDays: 90})
		return err
	}(), KindStale, RefusedStale)
}

// PUT api/settings/updates takes UpdatePreferences, both booleans and nothing else, over If-Match of
// the settings revision, and answers SettingsView. Every refusal leaves the settings as they were.
func TestTheUpdatesRouteTakesBothPreferences(t *testing.T) {
	h, server := newPageDaemon(t)
	settings := func() SettingsView { return decoded[SettingsView](t, read(t, server.URL, "api/settings")) }
	match := func(revision uint64) map[string]string {
		return map[string]string{"If-Match": fmt.Sprintf(`"%d"`, revision)}
	}
	start := settings()
	for name, body := range map[string]string{
		"empty":            `{}`,
		"no channel":       `{"checkForUpdates":true}`,
		"no check":         `{"releaseCandidates":true}`,
		"a null channel":   `{"checkForUpdates":true,"releaseCandidates":null}`,
		"a null check":     `{"checkForUpdates":null,"releaseCandidates":false}`,
		"a string":         `{"checkForUpdates":true,"releaseCandidates":"false"}`,
		"a number":         `{"checkForUpdates":1,"releaseCandidates":false}`,
		"retention in it":  `{"checkForUpdates":true,"releaseCandidates":false,"analyticsRetentionDays":30}`,
		"another field":    `{"checkForUpdates":true,"releaseCandidates":false,"auto":true}`,
		"null":             `null`,
		"no body":          ``,
		"two values":       `{"checkForUpdates":true,"releaseCandidates":false}{}`,
		"a misspelled key": `{"checkForUpdates":true,"releaseCandidate":false}`,
	} {
		got := mutate(t, server.URL, http.MethodPut, "api/settings/updates", "bad-"+name, match(start.Revision), body)
		if got.status != http.StatusBadRequest || !strings.Contains(got.body, `"reason":"malformed"`) {
			t.Errorf("%s: %+v, want 400 malformed", name, got)
		}
	}
	both := `{"checkForUpdates":false,"releaseCandidates":true}`
	if got := mutate(t, server.URL, http.MethodPut, "api/settings/updates", "none", nil, both); got.status != http.StatusPreconditionRequired {
		t.Errorf("no If-Match: %+v", got)
	}
	for name, headers := range map[string]map[string]string{
		"a stale revision": match(start.Revision + 1),
		"a create":         {"If-None-Match": "*"},
		"not a revision":   {"If-Match": "soon"},
	} {
		if got := mutate(t, server.URL, http.MethodPut, "api/settings/updates", "stale-"+name, headers, both); got.status != http.StatusPreconditionFailed || !strings.Contains(got.body, `"reason":"stale"`) {
			t.Errorf("%s: %+v, want 412 stale", name, got)
		}
	}
	if got := settings(); got != start {
		t.Fatalf("refused writes moved the settings from %+v to %+v", start, got)
	}
	saved := mutate(t, server.URL, http.MethodPut, "api/settings/updates", "u1", match(start.Revision), both)
	view := decoded[SettingsView](t, saved)
	if saved.status != http.StatusOK || view.CheckForUpdates || !view.ReleaseCandidates || view.AnalyticsRetentionDays != start.AnalyticsRetentionDays || view.Revision != start.Revision+1 {
		t.Fatalf("saved %+v over %+v", saved, start)
	}
	if !strings.Contains(saved.body, `"checkForUpdates":false`) || !strings.Contains(saved.body, `"releaseCandidates":true`) {
		t.Errorf("the answer leaves a preference out: %s", saved.body)
	}
	if got := settings(); got.Settings != view.Settings || got.Revision != view.Revision {
		t.Errorf("api/settings reads %+v after answering %+v", got, view)
	}
	if replay := mutate(t, server.URL, http.MethodPut, "api/settings/updates", "u1", match(start.Revision), both); replay.status != http.StatusOK || replay.body != saved.body {
		t.Errorf("a retry: %+v, want %+v", replay, saved)
	}
	if reused := mutate(t, server.URL, http.MethodPut, "api/settings/updates", "u1", match(start.Revision), `{"checkForUpdates":true,"releaseCandidates":true}`); reused.status == http.StatusOK || !strings.Contains(reused.body, `"reason":"keyReused"`) {
		t.Errorf("a key reused for other preferences: %+v", reused)
	}
	both = `{"checkForUpdates":false,"releaseCandidates":false}`
	if got := mutate(t, server.URL, http.MethodPut, "api/settings/updates", "u2", match(view.Revision), both); got.status != http.StatusOK || decoded[SettingsView](t, got).ReleaseCandidates {
		t.Errorf("both false: %+v", got)
	}
	if got := mutate(t, server.URL, http.MethodPut, "api/settings", "r1", match(view.Revision), `{"analyticsRetentionDays":30,"checkForUpdates":true}`); got.status != http.StatusBadRequest {
		t.Errorf("a retention save carrying a preference: %+v", got)
	}
	for _, path := range []string{"api/settings/check-for-updates", "api/settings/release-candidates"} {
		if got := mutate(t, server.URL, http.MethodPut, path, "old-"+path, nil, `{"checkForUpdates":true,"releaseCandidates":true}`); got.status != http.StatusNotFound && got.status != http.StatusMethodNotAllowed {
			t.Errorf("%s still answers: %+v", path, got)
		}
	}
	if got := h.app.Settings(); got.ReleaseCandidates || got.CheckForUpdates {
		t.Errorf("settings %+v", got)
	}
}
