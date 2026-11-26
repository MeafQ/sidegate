package daemon

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"sidegate/internal/catalogue"
	"sidegate/internal/domain"
	"sidegate/internal/rulelist"
)

var creates = map[string]string{"If-None-Match": "*"}

func at(revision any) map[string]string {
	return map[string]string{"If-Match": fmt.Sprintf(`"%v"`, revision)}
}

func decodeAs[T any](t *testing.T, a answer) T {
	t.Helper()
	var v T
	if err := json.Unmarshal([]byte(a.body), &v); err != nil || a.status/100 != 2 {
		t.Fatalf("answered %d %s, %v", a.status, a.body, err)
	}
	return v
}

func pastedBody(name, text string) string {
	encoded, _ := json.Marshal(text)
	return fmt.Sprintf(`{"name":%q,"origin":{"kind":"manual","text":%s}}`, name, encoded)
}

func wantReason(t *testing.T, what string, got answer, status int, reason Reason) errorBody {
	t.Helper()
	var body errorBody
	if err := json.Unmarshal([]byte(got.body), &body); err != nil || got.status != status || body.Reason != reason {
		t.Errorf("%s: %d %s, want %d %s", what, got.status, got.body, status, reason)
	}
	return body
}

func TestAPastedRuleListOverHTTP(t *testing.T) {
	_, server := newPageDaemon(t)
	put := func(key, path string, headers map[string]string, body string) answer {
		t.Helper()
		return mutate(t, server.URL, http.MethodPut, path, key, headers, body)
	}
	text := "# mine\nvideo.example\n203.0.113.7 # one\n"
	made := put("c1", "api/rule-lists", creates, pastedBody("Streaming", text))
	list := decodeAs[RuleListView](t, made)
	if !domain.ValidID(string(list.ID)) || list.Revision != 1 || list.Name != "Streaming" || list.Origin.Kind != "manual" || list.DomainCount != 1 || list.IPCount != 1 || list.UsedBy == nil {
		t.Fatalf("created %s", made.body)
	}
	if again := put("c1", "api/rule-lists", creates, pastedBody("Streaming", text)); again.body != made.body {
		t.Errorf("a replay answered %s, not %s", again.body, made.body)
	}
	path := "api/rule-lists/" + string(list.ID)
	if got := decodeAs[RuleListText](t, read(t, server.URL, path+"/text")); got.Revision != 1 || got.Text != text {
		t.Errorf("the text came back %+v", got)
	}
	wantReason(t, "the URL of a pasted list", read(t, server.URL, path+"/url"), http.StatusNotFound, RefusedNotRemote)
	if state := read(t, server.URL, "api/state"); strings.Contains(state.body, "video.example") {
		t.Error("the view carries a list's entries")
	}
	wantReason(t, "a name in use", put("c2", "api/rule-lists", creates, pastedBody(" STREAMING ", "a.example")), http.StatusUnprocessableEntity, RefusedNameTaken)
	wantReason(t, "no precondition", put("c3", "api/rule-lists", nil, pastedBody("B", "a.example")), http.StatusPreconditionRequired, RefusedNoRevision)
	wantReason(t, "a replace with no id", put("c4", "api/rule-lists", at(1), pastedBody("B", "a.example")), http.StatusPreconditionRequired, RefusedNoRevision)
	for _, c := range []struct {
		name, text, detail string
		reason             Reason
	}{
		{"an entry that isn't one", "a.example\n\nnot an entry\n", "Invalid entry on line 3", RefusedBadEntry},
		{"a private range", "a.example\n10.1.0.0/16\n", "Private IP range on line 2", RefusedBadEntry},
		{"IPv6", "2001:db8::/32\n", "IPv6 is not supported on line 1", RefusedBadEntry},
		{"nothing", "\n# none\n", "", RefusedNoEntries},
		{"too much text", "# " + strings.Repeat("x", rulelist.MaxManualBytes), "", RefusedTooLarge},
		{"binary rule-set", "SRS\x02\x00binary", "", RefusedUnsupportedFormat},
	} {
		body := wantReason(t, c.name, put("bad "+c.name, path, at(1), pastedBody("Streaming", c.text)), http.StatusUnprocessableEntity, c.reason)
		if body.Detail != c.detail {
			t.Errorf("%s: detail %q, want %q", c.name, body.Detail, c.detail)
		}
	}
	wantReason(t, "an empty name", put("n1", path, at(1), pastedBody("  ", text)), http.StatusUnprocessableEntity, RefusedNoName)
	wantReason(t, "a change to a URL", put("o1", path, at(1), `{"name":"Streaming","origin":{"kind":"remote","url":"https://lists.example/a"}}`), http.StatusUnprocessableEntity, RefusedOriginFixed)
	renamed := decodeAs[RuleListView](t, put("r1", path, at(1), `{"name":"streaming","origin":{"kind":"manual","text":null}}`))
	if renamed.Revision != 2 || renamed.Name != "streaming" || renamed.DomainCount != 1 {
		t.Errorf("a rename answered %+v", renamed)
	}
	stale := put("s1", path, at(1), pastedBody("streaming", "a.example"))
	if body := wantReason(t, "a stale edit", stale, http.StatusPreconditionFailed, RefusedStale); body.Revision == nil || *body.Revision != 2 {
		t.Errorf("a stale edit names revision %v", body.Revision)
	}
	wantReason(t, "a refresh of pasted text", mutate(t, server.URL, http.MethodPost, path+"/refresh", "f1", nil, ""), http.StatusUnprocessableEntity, RefusedNotRemote)
	if gone := mutate(t, server.URL, http.MethodDelete, path, "d1", nil, ""); gone.status/100 != 2 {
		t.Errorf("delete: %+v", gone)
	}
	wantReason(t, "a second delete", mutate(t, server.URL, http.MethodDelete, path, "d2", nil, ""), http.StatusNotFound, RefusedRuleListGone)
	wantReason(t, "an edit of one that's gone", put("g1", path, at(2), pastedBody("streaming", "a.example")), http.StatusNotFound, RefusedRuleListGone)
	wantReason(t, "its text", read(t, server.URL, path+"/text"), http.StatusNotFound, RefusedRuleListGone)
}

// A pasted list is bigger than a form, and its route takes it.
func TestARuleListsRouteTakesWhatAPasteMayBe(t *testing.T) {
	_, server := newPageDaemon(t)
	text := manyEntries(20_000)
	if len(text) < maxBody {
		t.Fatalf("%d bytes is no more than a form", len(text))
	}
	made := decodeAs[RuleListView](t, mutate(t, server.URL, http.MethodPut, "api/rule-lists", "big", creates, pastedBody("Big", text)))
	if made.DomainCount != 20_000 {
		t.Errorf("%d domains", made.DomainCount)
	}
	if got := decodeAs[RuleListView](t, mutate(t, server.URL, http.MethodPut, "api/rule-lists/"+string(made.ID), "big2", at(1), pastedBody("Big", text+"more.example"))); got.DomainCount != 20_001 {
		t.Errorf("%d domains", got.DomainCount)
	}
}

func manyEntries(n int) string {
	var b strings.Builder
	for i := range n {
		fmt.Fprintf(&b, "h%d.example\n", i)
	}
	return b.String()
}

// listNow is a list as api/state gives it.
func listNow(t *testing.T, server *httptest.Server, id domain.RuleListID) (RuleListView, bool) {
	t.Helper()
	view := decodeAs[View](t, read(t, server.URL, "api/state"))
	i := slices.IndexFunc(view.RuleLists, func(l RuleListView) bool { return l.ID == id })
	if i < 0 {
		return RuleListView{}, false
	}
	return view.RuleLists[i], true
}

func TestARemoteRuleListOverHTTP(t *testing.T) {
	h, server := newPageDaemon(t)
	put := func(key, path string, headers map[string]string, body string) answer {
		t.Helper()
		return mutate(t, server.URL, http.MethodPut, path, key, headers, body)
	}
	remote := func(name, rest string) string {
		return fmt.Sprintf(`{"name":%q,"origin":{"kind":"remote",%s}}`, name, rest)
	}
	for _, c := range []struct {
		name, rest string
		reason     Reason
	}{
		{"no URL", `"url":null,"refreshEverySeconds":3600`, RefusedNoURL},
		{"an empty URL", `"url":"","refreshEverySeconds":3600`, RefusedNoURL},
		{"plain http", `"url":"http://lists.example/a","refreshEverySeconds":3600`, RefusedNotHTTPS},
		{"no host", `"url":"https:///a","refreshEverySeconds":3600`, RefusedNotHTTPS},
		{"a negative refresh", `"url":"https://lists.example/a","refreshEverySeconds":-1`, RefusedBadRefresh},
		{"a refresh too soon", `"url":"https://lists.example/a","refreshEverySeconds":60`, RefusedBadRefresh},
		{"a refresh too late", `"url":"https://lists.example/a","refreshEverySeconds":1e9`, RefusedBadRefresh},
	} {
		wantReason(t, c.name, put("bad "+c.name, "api/rule-lists", creates, remote("R", c.rest)), http.StatusUnprocessableEntity, c.reason)
	}
	// A failing initial fetch is refused without creating a zero-entry list.
	for _, c := range []struct {
		name, code, detail string
		reason             Reason
	}{
		{"binary", string(catalogue.FailUnknownFormat), "", RefusedUnsupportedFormat},
		{"empty", string(catalogue.FailNoUsableEntries), "", RefusedNoEntries},
		{"too large", string(catalogue.FailTooLarge), "", RefusedTooLarge},
		{"too many entries", string(catalogue.FailTooManyEntries), "", RefusedTooManyEntries},
		{"http 500", "http_500", "HTTP 500", RefusedFetchFailed},
		{"timeout", string(catalogue.FailTimeout), "Request timed out", RefusedFetchFailed},
	} {
		h.mu.Lock()
		h.listFetchAnswer = c.code
		h.mu.Unlock()
		body := wantReason(t, "sync create "+c.name, put("fail-create-"+c.name, "api/rule-lists", creates, remote("Broken", `"url":"https://lists.example/broken","refreshEverySeconds":3600`)), http.StatusUnprocessableEntity, c.reason)
		if body.Detail != c.detail {
			t.Errorf("sync create %s: detail %q, want %q", c.name, body.Detail, c.detail)
		}
	}
	h.mu.Lock()
	h.listFetchAnswer = ""
	h.mu.Unlock()
	if view := decodeAs[View](t, read(t, server.URL, "api/state")); len(view.RuleLists) != 0 {
		t.Fatalf("failed creates stored %d lists", len(view.RuleLists))
	}

	secret := "https://lists.example/a?token=secret-token"
	made := put("c1", "api/rule-lists", creates, remote("Community", `"url":"`+secret+`","refreshEverySeconds":21600,"paused":false`))
	list := decodeAs[RuleListView](t, made)
	if list.Origin.Kind != "remote" || list.Origin.RefreshEverySeconds != 21600 || list.Origin.Paused || strings.Contains(made.body, "secret-token") {
		t.Fatalf("created %s", made.body)
	}
	if list.DomainCount != 1 || list.IPCount != 1 || list.Origin.Fetch.UpdatedAt == nil {
		t.Fatalf("sync create did not populate snapshot immediately: %+v", list)
	}
	if again := put("c1", "api/rule-lists", creates, remote("Community", `"url":"`+secret+`","refreshEverySeconds":21600,"paused":false`)); again.body != made.body {
		t.Errorf("replay answered %s, not %s", again.body, made.body)
	}
	path := "api/rule-lists/" + string(list.ID)
	if got := decodeAs[struct{ URL string }](t, read(t, server.URL, path+"/url")); got.URL != secret {
		t.Errorf("the URL came back %q", got.URL)
	}
	wantReason(t, "the text of a remote list", read(t, server.URL, path+"/text"), http.StatusNotFound, RefusedRuleListGone)
	if body := mutate(t, server.URL, http.MethodPost, path+"/refresh", "f1", nil, ""); body.status != http.StatusAccepted {
		t.Errorf("refresh: %+v", body)
	}
	saved := decodeAs[RuleListView](t, put("e1", path, at(1), remote("Community", `"url":null,"refreshEverySeconds":0,"paused":true`)))
	if saved.Revision != 2 || saved.Origin.RefreshEverySeconds != catalogue.DefaultRefresh.Seconds() || !saved.Origin.Paused || saved.DomainCount != 1 {
		t.Errorf("saved %+v", saved)
	}
	if got := decodeAs[struct{ URL string }](t, read(t, server.URL, path+"/url")); got.URL != secret {
		t.Errorf("a save with no URL left %q", got.URL)
	}
	// Editing to a failing URL is refused and leaves the old URL, revision, and snapshot untouched.
	h.mu.Lock()
	h.listFetchAnswer = "http_404"
	h.mu.Unlock()
	if body := wantReason(t, "failing URL edit", put("e-fail", path, at(2), remote("Community", `"url":"https://lists.example/missing","refreshEverySeconds":3600,"paused":false`)), http.StatusUnprocessableEntity, RefusedFetchFailed); body.Detail != "HTTP 404" {
		t.Errorf("failing URL edit detail %q", body.Detail)
	}
	if l, _ := listNow(t, server, list.ID); l.Revision != 2 || l.DomainCount != 1 || l.IPCount != 1 {
		t.Errorf("failing URL edit changed list: %+v", l)
	}
	if got := decodeAs[struct{ URL string }](t, read(t, server.URL, path+"/url")); got.URL != secret {
		t.Errorf("failing URL edit changed URL to %q", got.URL)
	}
	// Editing to a working URL commits the new snapshot immediately.
	h.mu.Lock()
	h.listFetchAnswer = ""
	h.listFetch = func(_ context.Context, job rulelist.Request) rulelist.Refresh {
		snap, err := rulelist.Parse("one.example\ntwo.example\nthree.example\n", false)
		if err != nil {
			panic(err)
		}
		now := time.Now()
		return rulelist.Refresh{Basis: job.Basis, Outcome: catalogue.Updated, Snapshot: snap, Next: domain.RuleListFetchState{CheckedAt: now, UpdatedAt: now}}
	}
	h.mu.Unlock()
	moved := decodeAs[RuleListView](t, put("e-ok", path, at(2), remote("Community", `"url":"https://lists.example/new","refreshEverySeconds":3600,"paused":false`)))
	if moved.Revision != 3 || moved.DomainCount != 3 || moved.IPCount != 0 {
		t.Errorf("working URL edit left %+v", moved)
	}
	if got := decodeAs[struct{ URL string }](t, read(t, server.URL, path+"/url")); got.URL != "https://lists.example/new" {
		t.Errorf("working URL edit left URL %q", got.URL)
	}
	h.mu.Lock()
	h.listFetch = nil
	h.mu.Unlock()

	splitRoute := func(key string, headers map[string]string, rules string) answer {
		t.Helper()
		return put(key, "api/split-routes/home", headers, `{"name":"Home","default":{"kind":"direct"}`+rules+`}`)
	}
	wantReason(t, "no rules", splitRoute("t1", creates, ``), http.StatusBadRequest, RefusedMalformed)
	wantReason(t, "null rules", splitRoute("t2", creates, `,"rules":null`), http.StatusBadRequest, RefusedMalformed)
	wantReason(t, "empty rules on create", splitRoute("t2b", creates, `,"rules":[]`), http.StatusUnprocessableEntity, RefusedNoRule)
	rule := func(id, exit string) string {
		return fmt.Sprintf(`{%s"list":%q,"exit":%s}`, id, list.ID, exit)
	}
	wantReason(t, "a bad rule id", splitRoute("t3", creates, `,"rules":[`+rule(`"id":"a/b",`, `{"kind":"all"}`)+`]`), http.StatusUnprocessableEntity, RefusedBadID)
	wantReason(t, "one list twice", splitRoute("t4", creates, `,"rules":[`+rule("", `{"kind":"all"}`)+`,`+rule("", `{"kind":"block"}`)+`]`), http.StatusUnprocessableEntity, RefusedDuplicateList)
	var many []string
	for i := range domain.MaxRules + 1 {
		many = append(many, fmt.Sprintf(`{"list":"l%d","exit":{"kind":"direct"}}`, i))
	}
	wantReason(t, "too many rules", splitRoute("t5", creates, `,"rules":[`+strings.Join(many, ",")+`]`), http.StatusUnprocessableEntity, RefusedTooManyRules)
	wantReason(t, "a list that isn't there", splitRoute("t6", creates, `,"rules":[{"list":"nowhere","exit":{"kind":"direct"}}]`), http.StatusUnprocessableEntity, RefusedRuleListGone)
	wantReason(t, "nested split exit", splitRoute("t6b", creates, `,"rules":[`+rule("", `{"kind":"split","split":"other"}`)+`]`), http.StatusUnprocessableEntity, RefusedMalformed)
	sr := decodeAs[SplitRouteView](t, splitRoute("t7", creates, `,"rules":[`+rule("", `{"kind":"all"}`)+`]`))
	if len(sr.Rules) != 1 || !domain.ValidID(string(sr.Rules[0].ID)) || sr.Rules[0].List != list.ID || sr.Rules[0].Exit.Kind != "all" {
		t.Fatalf("the split route answered %+v", sr.Rules)
	}
	tv := decodeAs[SlotView](t, put("t7s", "api/slots/tv", creates, `{"name":"Apple TV","exit":{"kind":"split","split":"home"}}`))
	if len(tv.Rules) != 1 || tv.Rules[0].ID != sr.Rules[0].ID || tv.Rules[0].List != list.ID {
		t.Fatalf("the slot answered %+v", tv.Rules)
	}
	kept := decodeAs[SplitRouteView](t, splitRoute("t8", at(domain.IntentRevision(sr.Revision)), `,"rules":[`+rule(`"id":"`+string(sr.Rules[0].ID)+`",`, `{"kind":"block"}`)+`]`))
	if kept.Rules[0].ID != sr.Rules[0].ID || kept.Rules[0].Exit.Kind != "block" {
		t.Errorf("an edit left rule %+v, was %s", kept.Rules[0], sr.Rules[0].ID)
	}
	if l, _ := listNow(t, server, list.ID); len(l.UsedBy) != 1 || l.UsedBy[0].Kind != "split" || l.UsedBy[0].Split != "home" || l.UsedBy[0].Rule == nil || *l.UsedBy[0].Rule != sr.Rules[0].ID {
		t.Errorf("the list is used by %+v", l.UsedBy)
	}
	body := wantReason(t, "a delete of a list a rule matches", mutate(t, server.URL, http.MethodDelete, path, "d1", nil, ""), http.StatusConflict, RefusedInUse)
	if body.Kind != string(KindReferenced) || !strings.Contains(body.Message, "Home (Community)") {
		t.Errorf("refused as %+v", body)
	}
	// Deleting an in-use split route is refused until the slot leaves it.
	srRef := wantReason(t, "a delete of an in-use split route", mutate(t, server.URL, http.MethodDelete, "api/split-routes/home", "ds1", nil, ""), http.StatusConflict, RefusedInUse)
	if srRef.Kind != string(KindReferenced) || !strings.Contains(srRef.Message, "Apple TV") {
		t.Errorf("split route delete refused as %+v", srRef)
	}
	decodeAs[SplitRouteView](t, splitRoute("t9", at(domain.IntentRevision(kept.Revision)), `,"rules":[]`))
	if gone := mutate(t, server.URL, http.MethodDelete, path, "d2", nil, ""); gone.status/100 != 2 {
		t.Errorf("delete: %+v", gone)
	}
	if _, listed := listNow(t, server, list.ID); listed {
		t.Error("a deleted list is in the view")
	}
	decodeAs[SlotView](t, put("t10", "api/slots/tv", at(tv.Version), `{"name":"Apple TV","exit":{"kind":"direct"}}`))
	if gone := mutate(t, server.URL, http.MethodDelete, "api/split-routes/home", "ds2", nil, ""); gone.status/100 != 2 {
		t.Errorf("delete split route: %+v", gone)
	}
}

// remoteRig is a rig with one remote list, fetched, and its fetches played by the test.
func remoteRig(t *testing.T) *rig {
	t.Helper()
	r := newRig(t, t.TempDir())
	r.c.listJobs = make(chan listJob, fetchCapacity)
	r.wanReads(domain.WANUp)
	r.putList("remote", RuleListInput{Name: "Remote", Remote: &RuleListRemoteInput{URL: domain.NewSecret("https://lists.example/a"), RefreshEvery: time.Hour}})
	return r
}

// fetched is the fetch the controller hands out, or none.
func (r *rig) fetched() (rulelist.Request, bool) {
	r.t.Helper()
	r.settle()
	select {
	case job := <-r.c.listJobs:
		if job.list == nil {
			r.t.Fatalf("a profile's fetch where a list's was due: %+v", job.profile.Members)
		}
		return *job.list, true
	default:
		return rulelist.Request{}, false
	}
}

func (r *rig) fails(job rulelist.Request, code catalogue.FailureCode) {
	r.t.Helper()
	refresh := rulelist.Refresh{Basis: job.Basis, Next: job.State}
	refresh.Next.CheckedAt = r.clock
	r.applyList(refresh.Refuse(job.State, code), job.Basis.List)
}

// A list is fetched when it is made, then on its interval, and never twice at once: presses while a
// fetch is out start one more after it at most. A failure keeps what it had and backs off.
func TestARemoteListsFetches(t *testing.T) {
	r := remoteRig(t)
	job, due := r.fetched()
	if !due || job.Location.Reveal() != "https://lists.example/a" || job.Basis != (rulelist.Basis{List: "remote", Revision: 1}) {
		t.Fatalf("a new list's fetch: %+v, %t", job.Basis, due)
	}
	for range 3 {
		if _, err := r.take(RefreshRuleList{ID: "remote"}); err != nil {
			t.Fatal(err)
		}
	}
	if _, again := r.fetched(); again {
		t.Fatal("a second fetch is out beside the first")
	}
	r.refreshList("remote", "remote.example\nnot an entry\n2001:db8::1")
	list := r.c.state.lists["remote"]
	if list.Snapshot.Skipped != 2 || len(list.Snapshot.Domains) != 1 || list.Fetch.ETag == "" {
		t.Fatalf("accepted %+v", list.Snapshot)
	}
	if _, again := r.fetched(); again {
		t.Fatal("the refresh a press joined was fetched again")
	}
	r.clock = r.clock.Add(2 * time.Hour)
	r.wanReads(domain.WANUp)
	job, due = r.fetched()
	if !due || job.State.ETag != list.Fetch.ETag {
		t.Fatalf("the next fetch: %+v, %t", job.State, due)
	}
	r.fails(job, catalogue.FailTimeout)
	after := r.c.state.lists["remote"]
	if after.Snapshot.Digest != list.Snapshot.Digest || after.Snapshot.Skipped != 2 || after.Fetch.Failures != 1 || after.Fetch.Failure != "timeout" || !after.Fetch.UpdatedAt.Equal(list.Fetch.UpdatedAt) {
		t.Errorf("a failure left %+v", after)
	}
	r = r.reopened()
	if back := r.c.state.lists["remote"]; back.Snapshot.Digest != list.Snapshot.Digest || back.Snapshot.Skipped != 2 || back.Fetch.Failures != 1 {
		t.Errorf("a restart read back %+v", back)
	}
	r.c.listJobs = make(chan listJob, fetchCapacity)
	r.clock = r.clock.Add(5 * time.Minute)
	r.wanReads(domain.WANUp)
	if _, retried := r.fetched(); !retried {
		t.Error("a failed fetch isn't tried again")
	}
	r.c.publish(r.clock)
	view := r.app.Snapshot().RuleLists[0]
	if view.Origin.Fetch.Failures != 1 || *view.Origin.Fetch.FailureCode != "timeout" || view.Skipped != 2 || view.Origin.Fetch.UpdatedAt == nil {
		t.Errorf("view %+v", view)
	}
}

// A failure the WAN explains isn't the host's, and a fetch of a list edited or deleted since it began
// is dropped.
func TestAListsFetchThatSaysNothing(t *testing.T) {
	r := remoteRig(t)
	job, _ := r.fetched()
	r.wanReads(domain.WANDown)
	r.fails(job, catalogue.FailNetwork)
	if f := r.c.state.lists["remote"].Fetch; f != (domain.RuleListFetchState{}) {
		t.Errorf("an outage left %+v", f)
	}
	r.clock = r.clock.Add(2 * time.Minute)
	r.wanReads(domain.WANUp)
	job, due := r.fetched()
	if !due {
		t.Fatal("a fetch the WAN failed isn't tried again")
	}
	r.putList("remote", RuleListInput{Name: "Renamed", Remote: &RuleListRemoteInput{RefreshEvery: time.Hour}})
	snapshot, _ := rulelist.Parse("remote.example", false)
	late := rulelist.Refresh{Basis: job.Basis, Outcome: catalogue.Updated, Snapshot: snapshot, Next: domain.RuleListFetchState{CheckedAt: r.clock, UpdatedAt: r.clock}}
	if err := r.c.applyListRefreshes(context.Background(), []rulelist.Refresh{late}); err != nil {
		t.Fatal(err)
	}
	if !r.c.state.lists["remote"].Snapshot.Empty() {
		t.Error("a fetch of an older revision was accepted")
	}
	job, due = r.fetched()
	if !due || job.Basis.Revision != 2 {
		t.Fatalf("the edited list's fetch: %+v, %t", job.Basis, due)
	}
	if _, err := r.take(DeleteRuleList{ID: "remote"}); err != nil {
		t.Fatal(err)
	}
	late.Basis = job.Basis
	if err := r.c.applyListRefreshes(context.Background(), []rulelist.Refresh{late}); err != nil {
		t.Fatal(err)
	}
	if len(r.c.state.lists) != 0 {
		t.Error("a deleted list came back")
	}
}

// A paused list fetches for a press alone.
func TestAPausedListFetchesForAPressAlone(t *testing.T) {
	r := remoteRig(t)
	r.fetched()
	r.refreshList("remote", "remote.example")
	r.putList("remote", RuleListInput{Name: "Remote", Remote: &RuleListRemoteInput{RefreshEvery: time.Hour, Paused: true}})
	r.clock = r.clock.Add(30 * 24 * time.Hour)
	r.wanReads(domain.WANUp)
	if _, due := r.fetched(); due {
		t.Error("a paused list is fetched on its interval")
	}
	if _, err := r.take(RefreshRuleList{ID: "remote"}); err != nil {
		t.Fatal(err)
	}
	if _, due := r.fetched(); !due {
		t.Error("a press of a paused list fetches nothing")
	}
}

// Each change of a rule list or of All servers says so, once it is readable.
func TestRuleListAndBuiltInChangesAreEvents(t *testing.T) {
	r := newRig(t, t.TempDir())
	kinds := func(do func()) []string {
		t.Helper()
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		events := r.app.Events(ctx)
		do()
		r.c.publish(r.clock)
		var out []string
		for {
			select {
			case e := <-events:
				out = append(out, e.Kind)
			default:
				return out
			}
		}
	}
	r.c.publish(r.clock)
	for _, step := range []struct {
		name, kind string
		do         func()
	}{
		{"a new list", "ruleList", func() { r.paste("streaming", "video.example") }},
		{"an edited list", "ruleList", func() { r.paste("streaming", "video.example\nmore.example") }},
		{"a deleted list", "ruleList", func() {
			if _, err := r.c.accept(context.Background(), DeleteRuleList{ID: "streaming"}); err != nil {
				t.Fatal(err)
			}
		}},
		{"a server for All servers", "builtIn", func() { r.seed(lineage(t, "a", "good", "DE", "198.51.100.10")) }},
	} {
		if got := kinds(step.do); !slices.Contains(got, step.kind) {
			t.Errorf("%s: events %v, want %s", step.name, got, step.kind)
		}
	}
	if got := kinds(func() {}); slices.Contains(got, "ruleList") || slices.Contains(got, "builtIn") {
		t.Errorf("with nothing changed: %v", got)
	}
}

// A write over HTTP reads its URL before it lands. One that skipped the read, since the list it saw
// stood, finds it changed when the list went meanwhile, and makes no list without entries.
func TestAWriteThatSkippedItsReadMakesNoList(t *testing.T) {
	r := newRig(t, t.TempDir())
	snapshot, err := rulelist.Parse("one.example", false)
	if err != nil {
		t.Fatal(err)
	}
	remote := func(url string, initial *RuleListInitial) RuleListInput {
		return RuleListInput{Name: "Remote", Remote: &RuleListRemoteInput{URL: domain.NewSecret(url), RefreshEvery: time.Hour, ReadFirst: true, Initial: initial}}
	}
	ctx := context.Background()
	if _, err := r.c.accept(ctx, PutRuleList{ID: "remote", Input: remote("https://lists.example/a", &RuleListInitial{Snapshot: snapshot, Fetch: domain.RuleListFetchState{UpdatedAt: r.clock}})}); err != nil {
		t.Fatal(err)
	}
	if _, err := r.c.accept(ctx, PutRuleList{ID: "remote", Expected: 1, Input: remote("https://lists.example/b", nil)}); err == nil {
		t.Fatal("a new URL that wasn't read landed")
	} else {
		r.wantRefused(err, KindStale, RefusedStale)
	}
	if _, err := r.c.accept(ctx, DeleteRuleList{ID: "remote"}); err != nil {
		t.Fatal(err)
	}
	_, err = r.c.accept(ctx, PutRuleList{ID: "remote", Input: remote("https://lists.example/a", nil)})
	if refusal := r.wantRefused(err, KindStale, RefusedStale); refusal.Revision != 1 {
		t.Errorf("the refusal names revision %d, want the deleted list's 1", refusal.Revision)
	}
	if _, made := r.c.state.lists["remote"]; made {
		t.Error("a create that never read its URL made a list")
	}
	if n := countRows(t, r, `SELECT count(*) FROM secrets WHERE ref LIKE 'list/%'`); n != 0 {
		t.Errorf("%d URLs stored for a list that wasn't made", n)
	}
}

// A new URL whose entries are the old ones skips its own count of lines, which the save says and
// state keeps.
func TestANewURLWithTheSameEntriesSaysWhatItSkipped(t *testing.T) {
	h, server := newPageDaemon(t)
	h.mu.Lock()
	h.listFetch = func(_ context.Context, job rulelist.Request) rulelist.Refresh {
		text := "one.example\n"
		if strings.HasSuffix(job.Location.Reveal(), "/b") {
			text += "not an entry\nneither is this\n"
		}
		snap, err := rulelist.Parse(text, false)
		if err != nil {
			panic(err)
		}
		now := time.Now()
		return rulelist.Refresh{Basis: job.Basis, Outcome: catalogue.Updated, Snapshot: snap, Next: domain.RuleListFetchState{CheckedAt: now, UpdatedAt: now}}
	}
	h.mu.Unlock()
	remote := func(url string) string {
		return `{"name":"Remote","origin":{"kind":"remote","url":"` + url + `","refreshEverySeconds":3600}}`
	}
	list := decodeAs[RuleListView](t, mutate(t, server.URL, http.MethodPut, "api/rule-lists", "c1", creates, remote("https://lists.example/a")))
	if list.Skipped != 0 {
		t.Fatalf("created %+v", list)
	}
	moved := decodeAs[RuleListView](t, mutate(t, server.URL, http.MethodPut, "api/rule-lists/"+string(list.ID), "e1", at(list.Revision), remote("https://lists.example/b")))
	if moved.Skipped != 2 || moved.DomainCount != 1 {
		t.Errorf("the save says %d skipped of %d domains, want 2 of 1", moved.Skipped, moved.DomainCount)
	}
	if l, _ := listNow(t, server, list.ID); l.Skipped != 2 {
		t.Errorf("state says %d skipped, want 2", l.Skipped)
	}
}

func geoTags(tags ...string) *domain.RuleListSelection {
	return &domain.RuleListSelection{Kind: domain.SelectGeoTags, Tags: tags}
}

// What is picked of a bundle is stored with the list, and a row from before selections had none.
func TestASelectionIsStored(t *testing.T) {
	r := remoteRig(t)
	r.putList("remote", RuleListInput{Name: "Remote", Remote: &RuleListRemoteInput{RefreshEvery: time.Hour, Selection: geoTags("xbox", "youtube")}})
	r = r.reopened()
	remote, _ := r.c.state.lists["remote"].Origin.Remote()
	if !remote.Selection.Equal(geoTags("xbox", "youtube")) {
		t.Errorf("read back %+v", remote.Selection)
	}
	old, err := decodeRuleList("old", 1, []byte(`{"name":"Old","remote":{"Location":"list/old/url/ab","RefreshEvery":3600000000000,"Paused":false}}`))
	if err != nil {
		t.Fatal(err)
	}
	if remote, ok := old.Origin.Remote(); !ok || remote.Selection != nil || remote.Location != "list/old/url/ab" {
		t.Errorf("a row from before selections read back %+v", remote)
	}
}

// Picking other tags of the same URL is a new list: it is fetched at once on no validator, and asks
// for its tags.
func TestPickingOtherTagsFetchesAfresh(t *testing.T) {
	r := remoteRig(t)
	r.fetched()
	r.refreshList("remote", "remote.example")
	if r.c.state.lists["remote"].Fetch.ETag == "" {
		t.Fatal("no validator to drop")
	}
	r.putList("remote", RuleListInput{Name: "Remote", Remote: &RuleListRemoteInput{RefreshEvery: time.Hour, Selection: geoTags("youtube")}})
	job, due := r.fetched()
	if !due || job.State.ETag != "" || job.State.LastModified != "" || !job.Selection.Equal(geoTags("youtube")) || job.Location.Reveal() != "https://lists.example/a" {
		t.Fatalf("the fetch of the new selection: %+v %+v, %t", job.State, job.Selection, due)
	}
	if f := r.c.state.lists["remote"].Fetch; f.ETag != "" || f.UpdatedAt.IsZero() {
		t.Errorf("the list kept %+v", f)
	}
	if len(r.c.state.lists["remote"].Snapshot.Domains) != 1 {
		t.Error("the list dropped what it held before the new tags were read")
	}
	r.refreshList("remote", "youtube.com")
	r.putList("remote", RuleListInput{Name: "Renamed", Remote: &RuleListRemoteInput{RefreshEvery: time.Hour, Selection: geoTags("youtube")}})
	if _, due := r.fetched(); due {
		t.Error("a write that kept the tags fetched again")
	}
}

func TestASelectionOverHTTP(t *testing.T) {
	h, server := newPageDaemon(t)
	var asked []rulelist.Request
	failWith := ""
	h.mu.Lock()
	h.listFetch = func(_ context.Context, job rulelist.Request) rulelist.Refresh {
		h.mu.Lock()
		asked = append(asked, job)
		code := failWith
		h.mu.Unlock()
		now := time.Now()
		if code != "" {
			out := rulelist.Refresh{Basis: job.Basis, Outcome: catalogue.FetchFailed, Next: domain.RuleListFetchState{CheckedAt: now, Failures: 1, Failure: code}}
			if code == string(catalogue.FailMissingTag) {
				out.Missing = []string{"nope"}
			}
			return out
		}
		snap, _ := rulelist.Parse("youtube.com\n", false)
		return rulelist.Refresh{Basis: job.Basis, Outcome: catalogue.Updated, Snapshot: snap, Next: domain.RuleListFetchState{ETag: `"b1"`, CheckedAt: now, UpdatedAt: now}}
	}
	h.mu.Unlock()
	put := func(key, path string, headers map[string]string, origin string) answer {
		t.Helper()
		return mutate(t, server.URL, http.MethodPut, path, key, headers, `{"name":"Video","origin":`+origin+`}`)
	}
	remote := func(url, selection string) string {
		return `{"kind":"remote","url":` + url + `,"refreshEverySeconds":3600,"selection":` + selection + `}`
	}
	var many []string
	for i := range domain.MaxSelectedTags + 1 {
		many = append(many, fmt.Sprintf(`"t%d"`, i))
	}
	for name, c := range map[string]struct {
		origin string
		reason Reason
	}{
		"an unknown kind":   {remote(`"https://lists.example/geosite.dat"`, `{"kind":"profileBucket","tags":["a"]}`), RefusedBadSelection},
		"no tags":           {remote(`"https://lists.example/geosite.dat"`, `{"kind":"geoTags","tags":[]}`), RefusedBadSelection},
		"blank tags":        {remote(`"https://lists.example/geosite.dat"`, `{"kind":"geoTags","tags":[" "]}`), RefusedBadSelection},
		"a tag with spaces": {remote(`"https://lists.example/geosite.dat"`, `{"kind":"geoTags","tags":["a b"]}`), RefusedBadSelection},
		"an attribute":      {remote(`"https://lists.example/geosite.dat"`, `{"kind":"geoTags","tags":["google@ads"]}`), RefusedBadSelection},
		"too many tags":     {remote(`"https://lists.example/geosite.dat"`, `{"kind":"geoTags","tags":[`+strings.Join(many, ",")+`]}`), RefusedBadSelection},
		"tags of a paste":   {`{"kind":"manual","text":"a.example","selection":{"kind":"geoTags","tags":["a"]}}`, RefusedSelectionNotSupported},
	} {
		wantReason(t, name, put("bad "+name, "api/rule-lists", creates, c.origin), http.StatusUnprocessableEntity, c.reason)
	}
	for code, reason := range map[catalogue.FailureCode]Reason{
		catalogue.FailSelectionRequired: RefusedSelectionRequired, catalogue.FailSelectionNotSupported: RefusedSelectionNotSupported,
		catalogue.FailMissingTag: RefusedMissingTag, catalogue.FailUnknownFormat: RefusedUnsupportedFormat,
	} {
		h.mu.Lock()
		failWith = string(code)
		h.mu.Unlock()
		body := wantReason(t, string(code), put("fail "+string(code), "api/rule-lists", creates, remote(`"https://lists.example/geosite.dat"`, `{"kind":"geoTags","tags":["youtube","nope"]}`)), http.StatusUnprocessableEntity, reason)
		if code == catalogue.FailMissingTag && body.Detail != "nope" {
			t.Errorf("a missing tag's detail %q", body.Detail)
		}
	}
	h.mu.Lock()
	failWith, asked = "", nil
	h.mu.Unlock()
	made := decodeAs[RuleListView](t, put("c1", "api/rule-lists", creates, remote(`"https://lists.example/geosite.dat"`, `{"kind":"geoTags","tags":["YouTube","xbox","youtube "]}`)))
	if sel := made.Origin.Selection; sel == nil || sel.Kind != domain.SelectGeoTags || !slices.Equal(sel.Tags, []string{"xbox", "youtube"}) || made.DomainCount != 1 {
		t.Fatalf("created %+v", made.Origin.Selection)
	}
	if len(asked) != 1 || !asked[0].Selection.Equal(geoTags("xbox", "youtube")) {
		t.Fatalf("fetched %+v", asked)
	}
	path := "api/rule-lists/" + string(made.ID)
	// Other tags of the stored URL are read before the write lands, on no validator.
	h.mu.Lock()
	asked = nil
	h.mu.Unlock()
	moved := decodeAs[RuleListView](t, put("e1", path, at(made.Revision), remote(`null`, `{"kind":"geoTags","tags":["google"]}`)))
	if moved.Revision != made.Revision+1 || !slices.Equal(moved.Origin.Selection.Tags, []string{"google"}) {
		t.Errorf("moved %+v", moved)
	}
	if len(asked) != 1 || asked[0].Location.Reveal() != "https://lists.example/geosite.dat" || asked[0].State != (domain.RuleListFetchState{}) || !asked[0].Selection.Equal(geoTags("google")) {
		t.Errorf("the new tags were fetched as %+v", asked)
	}
	// A failing read of the new tags leaves the list as it was.
	h.mu.Lock()
	failWith, asked = string(catalogue.FailMissingTag), nil
	h.mu.Unlock()
	wantReason(t, "a tag the stored URL lacks", put("e2", path, at(moved.Revision), remote(`null`, `{"kind":"geoTags","tags":["nope"]}`)), http.StatusUnprocessableEntity, RefusedMissingTag)
	if l, _ := listNow(t, server, made.ID); l.Revision != moved.Revision || !slices.Equal(l.Origin.Selection.Tags, []string{"google"}) {
		t.Errorf("a refused write changed the list: %+v", l)
	}
	// A write that keeps the tags reads nothing.
	h.mu.Lock()
	failWith, asked = "", nil
	h.mu.Unlock()
	decodeAs[RuleListView](t, put("e3", path, at(moved.Revision), remote(`null`, `{"kind":"geoTags","tags":["Google"]}`)))
	if len(asked) != 0 {
		t.Errorf("a write that kept the tags fetched %+v", asked)
	}
}

func TestAnInspectionOverHTTP(t *testing.T) {
	h, server := newPageDaemon(t)
	inspect := func(key, body string) answer {
		t.Helper()
		return mutate(t, server.URL, http.MethodPost, "api/rule-lists/inspect", key, nil, body)
	}
	// The real fetcher: HTTPS only, and no private address.
	wantReason(t, "plain HTTP", inspect("i1", `{"url":"http://lists.example/geosite.dat"}`), http.StatusUnprocessableEntity, RefusedNotHTTPS)
	if body := wantReason(t, "loopback", inspect("i2", `{"url":"https://127.0.0.1:1/geosite.dat"}`), http.StatusUnprocessableEntity, RefusedFetchFailed); body.Detail != "Private address blocked" {
		t.Errorf("loopback detail %q", body.Detail)
	}
	wantReason(t, "neither", inspect("i3", `{}`), http.StatusUnprocessableEntity, RefusedMalformed)
	wantReason(t, "both", inspect("i4", `{"url":"https://lists.example/a","listId":"x"}`), http.StatusUnprocessableEntity, RefusedMalformed)
	wantReason(t, "a list that isn't there", inspect("i5", `{"listId":"nowhere"}`), http.StatusNotFound, RefusedNotRemote)

	var asked []string
	app, _ := h.current()
	app.listInspect = func(_ context.Context, location domain.Secret) (rulelist.Inspection, catalogue.FailureCode) {
		asked = append(asked, location.Reveal())
		switch {
		case strings.HasSuffix(location.Reveal(), ".dat"):
			return rulelist.Inspection{Format: rulelist.FormatGeoSite, Tags: []rulelist.TagInfo{{Name: "xbox", Domains: 2}, {Name: "youtube", Domains: 312, Skipped: 1}}}, ""
		case strings.HasSuffix(location.Reveal(), "/huge"):
			return rulelist.Inspection{}, catalogue.FailTooLarge
		}
		return rulelist.Inspection{Format: rulelist.FormatSingle, Entries: rulelist.Counts{Domains: 100, IPs: 20, Skipped: 2}}, ""
	}
	if got := inspect("i6", `{"url":"https://lists.example/geosite.dat"}`); got.status != http.StatusOK ||
		got.body != `{"format":"geosite","tags":[{"name":"xbox","domains":2,"ips":0,"skipped":0},{"name":"youtube","domains":312,"ips":0,"skipped":1}]}` {
		t.Errorf("a bundle: %d %s", got.status, got.body)
	}
	if got := inspect("i7", `{"url":"https://lists.example/list.txt"}`); got.body != `{"format":"single","entries":{"domains":100,"ips":20,"skipped":2}}` {
		t.Errorf("one list: %s", got.body)
	}
	wantReason(t, "too large", inspect("i8", `{"url":"https://lists.example/huge"}`), http.StatusUnprocessableEntity, RefusedTooLarge)
	// A stored list is inspected by its URL, which never reaches the page.
	secret := "https://lists.example/geosite.dat?token=secret-token"
	made := decodeAs[RuleListView](t, mutate(t, server.URL, http.MethodPut, "api/rule-lists", "c1", creates, `{"name":"R","origin":{"kind":"remote","url":"`+secret+`","refreshEverySeconds":3600}}`))
	asked = nil
	got := inspect("i9", `{"listId":"`+string(made.ID)+`"}`)
	if got.status != http.StatusOK || strings.Contains(got.body, "secret-token") || !slices.Equal(asked, []string{secret}) {
		t.Errorf("a stored list: %d %s, asked %v", got.status, got.body, asked)
	}
	pasted := decodeAs[RuleListView](t, mutate(t, server.URL, http.MethodPut, "api/rule-lists", "c2", creates, pastedBody("P", "a.example")))
	wantReason(t, "a pasted list", inspect("i10", `{"listId":"`+string(pasted.ID)+`"}`), http.StatusNotFound, RefusedNotRemote)
}

// manyNames is a snapshot of n names, each width bytes as stored.
func manyNames(n, width int) domain.RuleListSnapshot {
	s := domain.RuleListSnapshot{Digest: fmt.Sprintf("many-%d-%d", n, width), Domains: make([]string, n)}
	for i := range s.Domains {
		name := fmt.Sprintf("full:h%d.", i)
		s.Domains[i] = name + strings.Repeat("a", max(width-1-len(name)-len(".example"), 0)) + ".example"
	}
	return s
}

// The lists share the room the routing has: a write or a refresh that would take them past it is
// refused, and a refused refresh keeps what the list held and the validators it was read on.
func TestTheListsShareTheirRoom(t *testing.T) {
	r := remoteRig(t)
	accept := func(id domain.RuleListID, snapshot domain.RuleListSnapshot, etag string) {
		t.Helper()
		r.applyList(rulelist.Refresh{Outcome: catalogue.Updated, Snapshot: snapshot, Next: domain.RuleListFetchState{ETag: etag, CheckedAt: r.clock, UpdatedAt: r.clock}}, id)
	}
	r.fetched()
	accept("remote", manyNames(rulelist.MaxEntries, 0), `"r1"`)
	r.putList("other", RuleListInput{Name: "Other", Remote: &RuleListRemoteInput{URL: domain.NewSecret("https://lists.example/b"), RefreshEvery: time.Hour}})
	accept("other", manyNames(MaxTotalRuleEntries-rulelist.MaxEntries-1, 0), `"o1"`)
	r.paste("pasted", "one.example")
	if total, _ := snapshotSize(r.c.state.lists["pasted"].Snapshot); total != 1 {
		t.Fatal("the paste wasn't taken")
	}
	ctx := context.Background()
	two, _ := rulelist.Parse("one.example\ntwo.example", true)
	cases := map[string]PutRuleList{
		"a paste that grows": {ID: "pasted", Expected: domain.IntentRevision(r.c.state.lists["pasted"].Revision), Input: RuleListInput{Name: "pasted", Manual: &RuleListManualInput{Text: "one.example\ntwo.example", Parsed: &two}}},
		"a new paste":        {ID: "new", Input: pastedList(t, "new", "new.example")},
		"a new URL":          {ID: "new", Input: RuleListInput{Name: "new", Remote: &RuleListRemoteInput{URL: domain.NewSecret("https://lists.example/c"), RefreshEvery: time.Hour, ReadFirst: true, Initial: &RuleListInitial{Snapshot: two}}}},
		"other tags": {ID: "other", Expected: domain.IntentRevision(r.c.state.lists["other"].Revision), Input: RuleListInput{Name: "Other", Remote: &RuleListRemoteInput{
			RefreshEvery: time.Hour, ReadFirst: true, Selection: geoTags("a"), Initial: &RuleListInitial{Snapshot: manyNames(MaxTotalRuleEntries-rulelist.MaxEntries+1, 0)}}}},
	}
	for name, cmd := range cases {
		_, err := r.c.accept(ctx, cmd)
		r.wantRefused(err, KindValidation, RefusedBudgetExceeded)
		if name == "a new paste" || name == "a new URL" {
			if _, made := r.c.state.lists["new"]; made {
				t.Errorf("%s made a list", name)
			}
		}
	}
	// A refresh past the room keeps the list as it was and its validators, and says why.
	r.clock = r.clock.Add(2 * time.Hour)
	r.wanReads(domain.WANUp)
	was := r.c.state.lists["other"]
	accept("other", manyNames(MaxTotalRuleEntries-rulelist.MaxEntries+1, 0), `"o2"`)
	after := r.c.state.lists["other"]
	if after.Snapshot.Digest != was.Snapshot.Digest || after.Fetch.ETag != `"o1"` || after.Fetch.Failure != string(catalogue.FailBudgetExceeded) || after.Fetch.Failures != 1 {
		t.Errorf("a refresh past the room left %+v", after.Fetch)
	}
	r = r.reopened()
	if back := r.c.state.lists["other"]; back.Snapshot.Digest != was.Snapshot.Digest || back.Fetch.ETag != `"o1"` {
		t.Errorf("a restart read back %+v", back.Fetch)
	}
	// Room a smaller list leaves is room another may take.
	r.c.listJobs = make(chan listJob, fetchCapacity)
	r.applyList(rulelist.Refresh{Outcome: catalogue.Updated, Snapshot: manyNames(10, 0), Next: domain.RuleListFetchState{ETag: `"o3"`, CheckedAt: r.clock, UpdatedAt: r.clock}}, "other")
	if _, err := r.c.accept(ctx, cases["a paste that grows"]); err != nil {
		t.Errorf("a paste once there is room: %v", err)
	}
}

// The room is in bytes too, as the core is given the names.
func TestTheListsShareTheirBytes(t *testing.T) {
	r := remoteRig(t)
	r.fetched()
	big := manyNames(120_000, 250) // 30 MB.
	r.applyList(rulelist.Refresh{Outcome: catalogue.Updated, Snapshot: big, Next: domain.RuleListFetchState{CheckedAt: r.clock, UpdatedAt: r.clock}}, "remote")
	if entries, bytes := snapshotSize(r.c.state.lists["remote"].Snapshot); entries != 120_000 || bytes != 120_000*250 {
		t.Fatalf("accepted %d entries in %d bytes", entries, bytes)
	}
	_, err := r.c.accept(context.Background(), PutRuleList{ID: "more", Input: RuleListInput{Name: "More", Remote: &RuleListRemoteInput{
		URL: domain.NewSecret("https://lists.example/more"), RefreshEvery: time.Hour, ReadFirst: true, Initial: &RuleListInitial{Snapshot: manyNames(15_000, 250)}}}})
	r.wantRefused(err, KindValidation, RefusedBudgetExceeded)
}
