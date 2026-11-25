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
		{"too many entries", manyEntries(rulelist.MaxEntries + 1), "", RefusedTooManyEntries},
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
	_, server := newPageDaemon(t)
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
	secret := "https://lists.example/a?token=secret-token"
	made := put("c1", "api/rule-lists", creates, remote("Community", `"url":"`+secret+`","refreshEverySeconds":21600,"paused":false`))
	list := decodeAs[RuleListView](t, made)
	if list.Origin.Kind != "remote" || list.Origin.RefreshEverySeconds != 21600 || list.Origin.Paused || strings.Contains(made.body, "secret-token") {
		t.Fatalf("created %s", made.body)
	}
	path := "api/rule-lists/" + string(list.ID)
	if got := decodeAs[struct{ URL string }](t, read(t, server.URL, path+"/url")); got.URL != secret {
		t.Errorf("the URL came back %q", got.URL)
	}
	wantReason(t, "the text of a remote list", read(t, server.URL, path+"/text"), http.StatusNotFound, RefusedRuleListGone)
	fetched := func(what string) {
		t.Helper()
		for deadline := time.Now().Add(10 * time.Second); ; time.Sleep(20 * time.Millisecond) {
			if l, _ := listNow(t, server, list.ID); l.DomainCount == 1 && l.IPCount == 1 && l.Origin.Fetch.UpdatedAt != nil {
				return
			}
			if time.Now().After(deadline) {
				t.Fatalf("%s: never fetched", what)
			}
		}
	}
	fetched("a new list")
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

	slot := func(key string, headers map[string]string, rules string) answer {
		t.Helper()
		return put(key, "api/slots/tv", headers, `{"name":"Apple TV","exit":{"kind":"direct"}`+rules+`}`)
	}
	wantReason(t, "no rules", slot("t1", creates, ``), http.StatusBadRequest, RefusedMalformed)
	wantReason(t, "null rules", slot("t2", creates, `,"rules":null`), http.StatusBadRequest, RefusedMalformed)
	rule := func(id, exit string) string {
		return fmt.Sprintf(`{%s"list":%q,"exit":%s}`, id, list.ID, exit)
	}
	wantReason(t, "a bad rule id", slot("t3", creates, `,"rules":[`+rule(`"id":"a/b",`, `{"kind":"all"}`)+`]`), http.StatusUnprocessableEntity, RefusedBadID)
	wantReason(t, "one list twice", slot("t4", creates, `,"rules":[`+rule("", `{"kind":"all"}`)+`,`+rule("", `{"kind":"block"}`)+`]`), http.StatusUnprocessableEntity, RefusedDuplicateList)
	var many []string
	for i := range domain.MaxRules + 1 {
		many = append(many, fmt.Sprintf(`{"list":"l%d","exit":{"kind":"direct"}}`, i))
	}
	wantReason(t, "too many rules", slot("t5", creates, `,"rules":[`+strings.Join(many, ",")+`]`), http.StatusUnprocessableEntity, RefusedTooManyRules)
	wantReason(t, "a list that isn't there", slot("t6", creates, `,"rules":[{"list":"nowhere","exit":{"kind":"direct"}}]`), http.StatusUnprocessableEntity, RefusedRuleListGone)
	tv := decodeAs[SlotView](t, slot("t7", creates, `,"rules":[`+rule("", `{"kind":"all"}`)+`]`))
	if len(tv.Rules) != 1 || !domain.ValidID(string(tv.Rules[0].ID)) || tv.Rules[0].List != list.ID || tv.Rules[0].Exit.Kind != "all" {
		t.Fatalf("the slot answered %+v", tv.Rules)
	}
	kept := decodeAs[SlotView](t, slot("t8", at(tv.Version), `,"rules":[`+rule(`"id":"`+string(tv.Rules[0].ID)+`",`, `{"kind":"block"}`)+`]`))
	if kept.Rules[0].ID != tv.Rules[0].ID || kept.Rules[0].Status != "block" {
		t.Errorf("an edit left rule %+v, was %s", kept.Rules[0], tv.Rules[0].ID)
	}
	if l, _ := listNow(t, server, list.ID); len(l.UsedBy) != 1 || l.UsedBy[0].Slot != "tv" || l.UsedBy[0].Rule == nil || *l.UsedBy[0].Rule != tv.Rules[0].ID {
		t.Errorf("the list is used by %+v", l.UsedBy)
	}
	body := wantReason(t, "a delete of a list a rule matches", mutate(t, server.URL, http.MethodDelete, path, "d1", nil, ""), http.StatusConflict, RefusedInUse)
	if body.Kind != string(KindReferenced) || !strings.Contains(body.Message, "Apple TV (Community)") {
		t.Errorf("refused as %+v", body)
	}
	decodeAs[SlotView](t, slot("t9", at(kept.Version), `,"rules":[]`))
	if gone := mutate(t, server.URL, http.MethodDelete, path, "d2", nil, ""); gone.status/100 != 2 {
		t.Errorf("delete: %+v", gone)
	}
	if _, listed := listNow(t, server, list.ID); listed {
		t.Error("a deleted list is in the view")
	}
}

// remoteRig is a rig with one remote list, fetched, and its fetches played by the test.
func remoteRig(t *testing.T) *rig {
	t.Helper()
	r := newRig(t, t.TempDir())
	r.c.listJobs = make(chan rulelist.Request, fetchCapacity)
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
		return job, true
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
	r.c.listJobs = make(chan rulelist.Request, fetchCapacity)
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
	if err := r.c.applyListRefresh(context.Background(), late); err != nil {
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
	if err := r.c.applyListRefresh(context.Background(), late); err != nil {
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
