package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"sidegate/internal/catalogue"
	"sidegate/internal/domain"
	"sidegate/internal/fetch"
)

const (
	oldURL = "https://example.com/f"
	newURL = "https://new.example.org/secret-token"
)

// provider plays the reads of a source's new URL: each answers with the next of answers, the last
// again once they run out, and every request is kept.
type provider struct {
	mu       sync.Mutex
	answers  []func(catalogue.Request) catalogue.Refresh
	requests []catalogue.Request
}

func (p *provider) fetch(_ context.Context, req catalogue.Request) catalogue.Refresh {
	p.mu.Lock()
	defer p.mu.Unlock()
	answer := p.answers[min(len(p.requests), len(p.answers)-1)]
	p.requests = append(p.requests, req)
	return answer(req)
}

func (p *provider) reads() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return len(p.requests)
}

// listing answers with doc, the provider saying the subscription runs to expires.
func listing(t *testing.T, doc catalogue.Document, at, expires time.Time) func(catalogue.Request) catalogue.Refresh {
	next := providerState(t, at, at, expires, "")
	return func(req catalogue.Request) catalogue.Refresh {
		return catalogue.Refresh{Basis: req.Basis(), Outcome: fetch.Updated, Document: doc, Next: next}
	}
}

func readFails(t *testing.T, code fetch.FailureCode, at time.Time) func(catalogue.Request) catalogue.Refresh {
	next := fetchStateOf(t, map[string]any{"checked_at": at, "failures": 1, "failure": code})
	return func(req catalogue.Request) catalogue.Refresh {
		return catalogue.Refresh{Basis: req.Basis(), Outcome: fetch.FetchFailed, Next: next}
	}
}

// replacementRig is a remote source acme at oldURL serving s1 and s2, with p playing its new URL's reads.
func replacementRig(t *testing.T, p *provider) *rig {
	t.Helper()
	r := newRig(t, t.TempDir())
	remoteSource(t, r, "acme")
	refreshedWith(t, r.c, "acme", fetch.Updated, providerLinks(t, "s1.example.net:443", "s2.example.net:443"), fetchStateOf(t, map[string]any{
		"etag": `"old"`, "checked_at": r.clock, "updated_at": r.clock, "retry_after": r.clock.Add(24 * time.Hour),
		"metadata": map[string]any{"Title": "OldProvider", "Announcement": "Moving hosts"},
	}))
	if _, err := r.c.accept(context.Background(), r.c.now(), MarkAnnouncement{ID: "acme", Seen: "Moving hosts"}); err != nil {
		t.Fatal(err)
	}
	r.app.checkFetch = p.fetch
	r.clock = r.clock.Add(time.Minute)
	return r
}

// serverAt is acme's present server at host.
func serverAt(t *testing.T, r *rig, host string) domain.LineageID {
	t.Helper()
	for id, h := range presentHosts(r.c, "acme") {
		if h == host {
			return id
		}
	}
	t.Fatalf("no server at %s in %v", host, presentHosts(r.c, "acme"))
	return ""
}

// newProvider lists hosts under credentials of its own, so none of them is an old server moved.
func newProvider(t *testing.T, hosts ...string) catalogue.Document {
	t.Helper()
	lines := make([]string, 0, len(hosts))
	for i, host := range hosts {
		lines = append(lines, fmt.Sprintf("vless://d4d4d4d4-0000-4000-8000-%012d@%s?security=none#New%%20%d", i+1, host, i+1))
	}
	return parsedAcme(t, strings.Join(lines, "\n"))
}

// presentAt is acme's present hosts, sorted.
func presentAt(r *rig) []string {
	var hosts []string
	for _, h := range presentHosts(r.c, "acme") {
		if h != "" {
			hosts = append(hosts, h)
		}
	}
	slices.Sort(hosts)
	return hosts
}

func remoteInput(t *testing.T, name, url, agent, confirm string) string {
	t.Helper()
	origin := map[string]any{"kind": "remote", "url": nil, "userAgent": agent, "refreshEverySeconds": 21600, "paused": false}
	if url != "" {
		origin["url"] = url
	}
	in := map[string]any{"name": name, "origin": origin}
	if confirm != "" {
		in["confirmReplacement"] = confirm
	}
	body, err := json.Marshal(in)
	if err != nil {
		t.Fatal(err)
	}
	return string(body)
}

// putAcme sends acme's write at its stored revision, as the page does.
func (r *rig) putAcme(key, body string) pageAnswer {
	r.t.Helper()
	r.c.publish(r.clock)
	return r.write(http.MethodPut, "api/sources/acme", key, sourceMatch(r.c.state.sources["acme"].Revision), body)
}

// acmeState is what a replacement changes of acme.
type acmeState struct {
	revision  domain.SourceRevision
	location  domain.SecretRef
	catalogue uint64
	fetch     string
	events    int
}

func acmeNow(t *testing.T, r *rig) acmeState {
	t.Helper()
	source := r.c.state.sources["acme"]
	remote, _ := source.Origin.Remote()
	return acmeState{source.Revision, remote.Location, r.c.state.catalogueRevision, storedFetch(t, r.c.state.fetches["acme"]), refreshOutcomes(t, r, fetch.Updated)}
}

type refusalBody struct {
	Kind         string     `json:"kind"`
	Reason       Reason     `json:"reason"`
	Message      string     `json:"message"`
	Detail       string     `json:"detail"`
	Failure      string     `json:"failure"`
	Confirmation string     `json:"confirmation"`
	UsedBy       []UsageRef `json:"usedBy"`
}

func refusalOf(t *testing.T, a pageAnswer) refusalBody {
	t.Helper()
	var body refusalBody
	if err := json.Unmarshal([]byte(a.body), &body); err != nil {
		t.Fatalf("%d %s: %v", a.status, a.body, err)
	}
	return body
}

// A new URL is read once, with the agent the write sent and the source's own device ID, and saved with
// the very document and fetch state that read gave: a provider that rotated every server replaces them
// all, nothing of the old host's word or Retry-After is kept, and nothing is fetched again.
func TestAReplacementURLIsReadOnceAndSavedWithWhatItRead(t *testing.T) {
	p := &provider{}
	r := replacementRig(t, p)
	start := r.clock
	p.answers = []func(catalogue.Request) catalogue.Refresh{listing(t, newProvider(t, "n1.example.net:443", "n2.example.net:443"), start, start.Add(30*24*time.Hour))}
	remote, _ := r.c.state.sources["acme"].Origin.Remote()
	device := r.c.state.secrets[remote.HWID]
	before := acmeNow(t, r)

	saved := r.putAcme("k1", remoteInput(t, "Acme", newURL, "Hiddify/2.5.7", ""))
	if saved.status != http.StatusOK {
		t.Fatalf("answered %d %s", saved.status, saved.body)
	}
	if strings.Contains(saved.body, "secret-token") {
		t.Error("the answer carries the URL")
	}
	if p.reads() != 1 {
		t.Fatalf("%d reads, want 1", p.reads())
	}
	agent, location, hwid := p.requests[0].Identity()
	if agent != "Hiddify/2.5.7" || location.Reveal() != newURL || hwid.Reveal() != device.Reveal() {
		t.Errorf("read as %q at %q with device %q, want the sent agent, the new URL and %q", agent, location.Reveal(), hwid.Reveal(), device.Reveal())
	}
	if got := presentAt(r); !slices.Equal(got, []string{"n1.example.net", "n2.example.net"}) {
		t.Errorf("present %v, want the new provider's", got)
	}
	after := acmeNow(t, r)
	if after.revision != before.revision+1 || after.location == before.location || after.catalogue != before.catalogue+1 || after.events != before.events+1 {
		t.Errorf("after %+v, before %+v", after, before)
	}
	if want := storedFetch(t, providerState(t, start, start, start.Add(30*24*time.Hour), "")); after.fetch != want {
		t.Errorf("fetch state %s, want the read's %s", after.fetch, want)
	}
	if remote, _ := r.c.state.sources["acme"].Origin.Remote(); remote.SeenAnnouncement != "" || remote.UserAgent != "Hiddify/2.5.7" {
		t.Errorf("remote %+v, want the agent sent and no announcement marked read", remote)
	}
	receipt, _, found, err := r.c.store.receipt(context.Background(), "k1")
	if err != nil || !found || receipt.Answer == nil || string(receipt.Answer.Body) != saved.body {
		t.Errorf("receipt %+v (found %v, %v), want the answer", receipt.Answer, found, err)
	}
	r.c.startFetches(r.clock)
	select {
	case job := <-r.c.fetchJobs:
		t.Errorf("fetched again at once: %+v", job.Basis())
	default:
	}
	r.close()
	r = newRigAt(t, r.dir, r.clock)
	if again := acmeNow(t, r); again != after || !slices.Equal(presentAt(r), []string{"n1.example.net", "n2.example.net"}) {
		t.Errorf("after a restart %+v %v, want %+v", again, presentAt(r), after)
	}

	// The schedule goes on as before: the next refresh reads the new URL, as the new revision.
	r.clock = r.clock.Add(7 * time.Hour)
	r.c.startFetches(r.clock)
	select {
	case job := <-r.c.fetchJobs:
		agent, location, _ := job.Identity()
		if job.Basis().Revision != r.c.state.sources["acme"].Revision || location.Reveal() != newURL || agent != "Hiddify/2.5.7" {
			t.Errorf("the next refresh is %+v as %q at %q", job.Basis(), agent, location.Reveal())
		}
	default:
		t.Error("no refresh is due")
	}
}

// A new URL whose read fails, or lists nothing this gateway can use, or answers as an ended subscription
// does, is refused under the field and changes nothing: the old URL, its servers, its fetch state and
// its refreshes stand. The refusal names no part of the URL.
func TestAReplacementThatDoesNotReadChangesNothing(t *testing.T) {
	cases := []struct {
		name    string
		answer  func(t *testing.T, at time.Time) func(catalogue.Request) catalogue.Refresh
		reason  Reason
		failure string
		detail  string
	}{
		{"a typo's host", func(t *testing.T, at time.Time) func(catalogue.Request) catalogue.Refresh {
			return readFails(t, fetch.FailNetwork, at)
		}, RefusedFetchFailed, "network", "Could not connect"},
		{"a typo's path", func(t *testing.T, at time.Time) func(catalogue.Request) catalogue.Refresh {
			return readFails(t, fetch.HTTPFailure(404), at)
		}, RefusedFetchFailed, "http_404", "HTTP 404"},
		{"an empty feed", func(t *testing.T, at time.Time) func(catalogue.Request) catalogue.Refresh {
			return readFails(t, fetch.FailNoUsableEntries, at)
		}, RefusedNoServers, "no_usable_entries", ""},
		{"a document of no servers", func(t *testing.T, at time.Time) func(catalogue.Request) catalogue.Refresh {
			return listing(t, catalogue.Document{}, at, at.Add(time.Hour))
		}, RefusedNoServers, "no_usable_entries", ""},
		{"an unreadable feed", func(t *testing.T, at time.Time) func(catalogue.Request) catalogue.Refresh {
			return readFails(t, fetch.FailUnknownFormat, at)
		}, RefusedUnreadable, "unknown_format", ""},
		{"too many servers", func(t *testing.T, at time.Time) func(catalogue.Request) catalogue.Refresh {
			return readFails(t, fetch.FailTooManyEntries, at)
		}, RefusedSubscriptionLimit, "too_many_entries", ""},
		{"a placeholder of an ended subscription", func(t *testing.T, at time.Time) func(catalogue.Request) catalogue.Refresh {
			return listing(t, newProvider(t, "1.1.1.1:1"), at, at.Add(-time.Hour))
		}, RefusedSubscriptionEnded, "", ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			p := &provider{}
			r := replacementRig(t, p)
			p.answers = []func(catalogue.Request) catalogue.Refresh{tc.answer(t, r.clock)}
			before, hosts := acmeNow(t, r), presentAt(r)
			refused := r.putAcme("k1", remoteInput(t, "Acme", newURL, "", ""))
			body := refusalOf(t, refused)
			if refused.status != http.StatusUnprocessableEntity || body.Reason != tc.reason || body.Failure != tc.failure || body.Detail != tc.detail {
				t.Errorf("answered %d %+v, want 422 %s %q %q", refused.status, body, tc.reason, tc.failure, tc.detail)
			}
			if strings.Contains(refused.body, "secret-token") || strings.Contains(refused.body, "new.example.org") {
				t.Errorf("the refusal quotes the URL: %s", refused.body)
			}
			if after := acmeNow(t, r); after != before || !slices.Equal(presentAt(r), hosts) {
				t.Errorf("after %+v %v, want %+v %v", after, presentAt(r), before, hosts)
			}
		})
	}
}

// A name, a schedule or the same URL saved again reads nothing, and a new source is fetched by the
// schedule as before.
func TestASourceEditThatKeepsItsURLReadsNothing(t *testing.T) {
	p := &provider{answers: []func(catalogue.Request) catalogue.Refresh{func(catalogue.Request) catalogue.Refresh {
		t.Error("read a URL that didn't change")
		return catalogue.Refresh{}
	}}}
	r := replacementRig(t, p)
	hosts := presentAt(r)
	for i, body := range []string{remoteInput(t, "Renamed", "", "", ""), remoteInput(t, "Renamed again", oldURL, "", "")} {
		if saved := r.putAcme(string(rune('a'+i)), body); saved.status != http.StatusOK {
			t.Fatalf("answered %d %s", saved.status, saved.body)
		}
	}
	if name := r.c.state.sources["acme"].Name; name != "Renamed again" || !slices.Equal(presentAt(r), hosts) {
		t.Errorf("name %q, present %v", name, presentAt(r))
	}
	r.c.publish(r.clock)
	created := r.write(http.MethodPut, "api/sources/other", "new", map[string]string{"If-None-Match": "*"}, remoteInput(t, "Other", newURL, "", ""))
	if created.status != http.StatusOK {
		t.Fatalf("create answered %d %s", created.status, created.body)
	}
	r.c.startFetches(r.clock)
	select {
	case job := <-r.c.fetchJobs:
		if job.Basis().Source != "other" {
			t.Errorf("fetched %+v", job.Basis())
		}
	default:
		t.Error("the new source isn't fetched")
	}
}

// A new URL that would leave a live use with no server, a slot pinned on a server it drops or on a group
// it empties, is refused with each use named and a confirmation. That write sent again with it applies
// the document first read, though the URL would answer otherwise now. A confirmation of another write,
// or one already used, cannot cause a fresh download.
func TestAReplacementThatEmptiesAUseAsksFirst(t *testing.T) {
	p := &provider{}
	r := replacementRig(t, p)
	start := r.clock
	p.answers = []func(catalogue.Request) catalogue.Refresh{
		listing(t, newProvider(t, "n1.example.net:443"), start, start.Add(30*24*time.Hour)),
		listing(t, newProvider(t, "n9.example.net:443"), start, start.Add(30*24*time.Hour)),
	}
	r.putSlot("eu", exitIntent(t, "EU", domain.ServerExit(serverAt(t, r, "s1.example.net"))))
	r.putGroup("old", "Old", ruleMembers(t, rule{Names: mustFilter(t, "Server", "")}))
	r.putSlot("two", exitIntent(t, "Two", domain.GroupExit("old")))
	r.putSlot("three", exitIntent(t, "Three", domain.SourceExit("acme")))
	before := acmeNow(t, r)
	body := remoteInput(t, "Acme", newURL, "", "")

	// A slot on the source keeps a server, the new one, so it isn't named.
	asked := r.putAcme("k1", body)
	refusal := refusalOf(t, asked)
	want := []UsageRef{{Kind: "slot", Slot: "eu"}, {Kind: "slot", Slot: "two"}}
	if asked.status != http.StatusConflict || refusal.Reason != RefusedReplacementImpact || refusal.Confirmation == "" || !sameUses(refusal.UsedBy, want) {
		t.Fatalf("answered %d %+v, want 409 naming %+v", asked.status, refusal, want)
	}
	if after := acmeNow(t, r); after != before {
		t.Fatalf("a write that asks changed acme: %+v, was %+v", after, before)
	}

	// Another write's confirmation, here with another agent, is no confirmation of this one.
	other := r.putAcme("k2", remoteInput(t, "Acme", newURL, "Hiddify/2.5.7", refusal.Confirmation))
	if again := refusalOf(t, other); other.status != http.StatusConflict || again.Reason != RefusedReviewExpired || again.Confirmation != "" {
		t.Fatalf("another write's confirmation: %d %+v", other.status, again)
	}
	reused := r.putAcme("spent", remoteInput(t, "Acme", newURL, "", refusal.Confirmation))
	if again := refusalOf(t, reused); reused.status != http.StatusConflict || again.Reason != RefusedReviewExpired {
		t.Fatalf("a spent confirmation: %d %+v", reused.status, again)
	}
	if p.reads() != 1 || acmeNow(t, r) != before {
		t.Errorf("an invalid confirmation changed the source or downloaded it again (%d reads)", p.reads())
	}

	// The first review was spent on that try. Asked again, the write's confirmation applies.
	p.answers = p.answers[:1]
	asked = r.putAcme("k3", body)
	refusal = refusalOf(t, asked)
	reads := p.reads()
	confirmed := r.putAcme("k4", remoteInput(t, "Acme", newURL, "", refusal.Confirmation))
	if confirmed.status != http.StatusOK {
		t.Fatalf("confirmed: %d %s", confirmed.status, confirmed.body)
	}
	if p.reads() != reads {
		t.Errorf("the confirmation read the URL again")
	}
	if got := presentAt(r); !slices.Equal(got, []string{"n1.example.net"}) {
		t.Errorf("present %v, want what was reviewed", got)
	}
}

func sameUses(got, want []UsageRef) bool {
	return slices.EqualFunc(got, want, func(a, b UsageRef) bool { return usageKey(a) == usageKey(b) })
}

// A confirmation holds only for the uses it named: one more use that would lose its server since asks
// again, and a confirmation of a write whose source moved on is stale.
func TestAReplacementConfirmationCoversOnlyWhatWasReviewed(t *testing.T) {
	p := &provider{}
	r := replacementRig(t, p)
	start := r.clock
	p.answers = []func(catalogue.Request) catalogue.Refresh{listing(t, newProvider(t, "n1.example.net:443"), start, start.Add(30*24*time.Hour))}
	r.putSlot("eu", exitIntent(t, "EU", domain.ServerExit(serverAt(t, r, "s1.example.net"))))
	body := remoteInput(t, "Acme", newURL, "", "")
	first := refusalOf(t, r.putAcme("k1", body))
	if !sameUses(first.UsedBy, []UsageRef{{Kind: "slot", Slot: "eu"}}) {
		t.Fatalf("used by %+v", first.UsedBy)
	}
	r.putSlot("three", exitIntent(t, "Three", domain.ServerExit(serverAt(t, r, "s2.example.net"))))
	grown := r.putAcme("k2", remoteInput(t, "Acme", newURL, "", first.Confirmation))
	second := refusalOf(t, grown)
	if grown.status != http.StatusConflict || !sameUses(second.UsedBy, []UsageRef{{Kind: "slot", Slot: "eu"}, {Kind: "slot", Slot: "three"}}) || second.Confirmation == first.Confirmation {
		t.Fatalf("a use since: %d %+v", grown.status, second)
	}
	if p.reads() != 1 {
		t.Errorf("%d reads, want the review kept", p.reads())
	}

	if _, err := r.c.accept(context.Background(), r.c.now(), RefreshSource{ID: "acme", UserAgent: "Other/1.0"}); err != nil {
		t.Fatal(err)
	}
	r.c.publish(r.clock)
	stale := r.write(http.MethodPut, "api/sources/acme", "k3", sourceMatch(r.c.state.sources["acme"].Revision-1), remoteInput(t, "Acme", newURL, "", second.Confirmation))
	if stale.status != http.StatusPreconditionFailed {
		t.Errorf("a confirmation of an older revision: %d %s", stale.status, stale.body)
	}
	if got := presentAt(r); !slices.Equal(got, []string{"s1.example.net", "s2.example.net"}) {
		t.Errorf("present %v, want the old servers", got)
	}
}

// A use a timed switch returns to and a route's rule in use count as a slot's own Exit does. The
// controller refuses a new URL that comes with no read, or a read of another revision.
func TestAReplacementGuardsReturnsAndRulesAndNeedsItsRead(t *testing.T) {
	r := replacementRig(t, &provider{})
	start := r.clock
	s1, s2 := serverAt(t, r, "s1.example.net"), serverAt(t, r, "s2.example.net")
	r.seed(lineage(t, "x", "other", "DE", "198.51.100.30"))
	r.putSlot("eu", exitIntent(t, "EU", domain.ServerExit(s1)))
	r.mustEdit("eu", SetSlotExit(domain.SourceExit("other"), time.Hour))
	r.putList("pasted", pastedList(t, "Pasted", "a.example"))
	r.putSplit("lab", domain.DirectExit(), on("pasted", domain.ServerExit(s2)))

	source := r.c.state.sources["acme"]
	put := func(check *CheckedFetch) error {
		_, err := r.c.accept(context.Background(), r.c.now(), PutSource{ID: "acme", Expected: domain.IntentRevision(source.Revision),
			Input: SourceInput{Name: "Acme", Remote: &RemoteInput{URL: domain.NewSecret(newURL), RefreshEvery: 6 * time.Hour, Checked: check}}})
		return err
	}
	if err := put(nil); !isStale(err) {
		t.Errorf("a new URL with no read: %v", err)
	}
	read := catalogue.Refresh{Basis: catalogue.Basis{Source: "acme", Revision: source.Revision}, Outcome: fetch.Updated,
		Document: newProvider(t, "n1.example.net:443"), Next: providerState(t, start, start, start.Add(time.Hour), "")}
	older := read
	older.Basis.Revision--
	if err := put(&CheckedFetch{Refresh: older}); !isStale(err) {
		t.Errorf("a read of another revision: %v", err)
	}
	refusal := r.wantRefused(put(&CheckedFetch{Refresh: read, Token: "t"}), KindConflict, RefusedReplacementImpact)
	rule := domain.RuleID("r-pasted")
	want := []UsageRef{{Kind: "route", Route: "sr-lab", Rule: &rule}, {Kind: "slotRevert", Slot: "eu"}}
	if !sameUses(refusal.UsedBy, want) || refusal.Confirmation != "t" {
		t.Errorf("used by %+v (%q), want %+v", refusal.UsedBy, refusal.Confirmation, want)
	}
	if err := put(&CheckedFetch{Refresh: read, Reviewed: want[:1]}); err == nil {
		t.Errorf("half the uses confirmed applied")
	}
	if err := put(&CheckedFetch{Refresh: read, Reviewed: want}); err != nil {
		t.Fatalf("confirmed: %v", err)
	}
	if got := presentAt(r); !slices.Equal(got, []string{"n1.example.net"}) {
		t.Errorf("present %v", got)
	}
}

// A replacement's read stands alone: an old URL that fails, with no server left and a long Retry-After,
// neither holds nor colours it.
func TestAReplacementOfAFailingSourceDependsOnNothingOld(t *testing.T) {
	p := &provider{}
	r := newRig(t, t.TempDir())
	remoteSource(t, r, "acme")
	refreshedWith(t, r.c, "acme", fetch.FetchFailed, catalogue.Document{}, fetchStateOf(t, map[string]any{
		"checked_at": r.clock, "failures": 6, "failure": fetch.FailNetwork, "retry_after": r.clock.Add(7 * 24 * time.Hour),
	}))
	r.app.checkFetch = p.fetch
	start := r.clock
	p.answers = []func(catalogue.Request) catalogue.Refresh{listing(t, newProvider(t, "1.1.1.1:1"), start, start.Add(-time.Hour))}
	ex := r.putAcme("expired", remoteInput(t, "Acme", newURL, "", ""))
	if ex.status != http.StatusUnprocessableEntity || refusalOf(t, ex).Reason != RefusedSubscriptionEnded || len(presentAt(r)) != 0 {
		t.Fatalf("an expired placeholder over an empty source: %d %s", ex.status, ex.body)
	}
	p.answers = []func(catalogue.Request) catalogue.Refresh{listing(t, newProvider(t, "n1.example.net:443"), start, start.Add(time.Hour))}
	if saved := r.putAcme("k1", remoteInput(t, "Acme", newURL, "", "")); saved.status != http.StatusOK {
		t.Fatalf("answered %d %s", saved.status, saved.body)
	}
	if got := presentAt(r); !slices.Equal(got, []string{"n1.example.net"}) {
		t.Errorf("present %v", got)
	}
	if s := r.c.state.fetches["acme"].Status(); s.Failures != 0 {
		t.Errorf("status %+v, want the new URL's", s)
	}
}

func TestTheReviewCacheIsBoundedAndShortLived(t *testing.T) {
	var rs sourceReviews
	conflict := func(token string) commandResult {
		body, _ := json.Marshal(errorBody{Kind: string(KindConflict), Reason: RefusedReplacementImpact, Confirmation: token, UsedBy: []UsageRef{{Kind: "slot", Slot: "eu"}}})
		return commandResult{receipt: Receipt{Answer: &Answer{Status: http.StatusConflict, Body: body}}}
	}
	var first *sourceReview
	for i := range maxReviews + 3 {
		review := &sourceReview{token: newReviewToken(), change: [32]byte{byte(i)}}
		if i == 0 {
			first = review
		}
		rs.settle(review, conflict(review.token))
	}
	if len(rs.held) != maxReviews {
		t.Errorf("%d held, want %d", len(rs.held), maxReviews)
	}
	if rs.take(first.token, first.change) != nil {
		t.Error("the oldest review outlived the bound")
	}
	kept := &sourceReview{token: newReviewToken(), change: [32]byte{1, 2}}
	rs.settle(kept, conflict(kept.token))
	if rs.take(kept.token, [32]byte{9}) != nil || rs.take(kept.token, kept.change) != nil {
		t.Error("a review answered another write, or twice")
	}
	other := &sourceReview{token: newReviewToken()}
	rs.settle(other, commandResult{err: errors.New("not saved")})
	rs.settle(other, conflict("another token"))
	if _, held := rs.held[other.token]; held {
		t.Error("kept a review no refusal named")
	}
	late := &sourceReview{token: newReviewToken()}
	rs.settle(late, conflict(late.token))
	late.expires = time.Now().Add(-time.Second)
	if rs.take(late.token, late.change) != nil {
		t.Error("an expired review applied")
	}
	retry := &sourceReview{token: "next", previous: "reviewed", expires: time.Now().Add(time.Minute)}
	deadline := retry.expires
	rs.settle(retry, commandResult{err: errors.New("not saved")})
	if got := rs.take("reviewed", retry.change); got != retry || got.expires != deadline || rs.take("next", retry.change) != nil {
		t.Error("a failed submission did not restore exactly the original review and deadline")
	}
}
