package daemon

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"

	"sidegate/internal/catalogue"
	"sidegate/internal/domain"
	"sidegate/internal/rulelist"
)

// parsedList is text as a fetched list reads.
func parsedList(t *testing.T, text string) domain.RuleListSnapshot {
	t.Helper()
	snapshot, err := rulelist.Parse(text, false)
	if err != nil {
		t.Fatal(err)
	}
	return snapshot
}

// pastedList is a pasted list's write, as its handler parses it.
func pastedList(t *testing.T, name, text string) PutRuleList {
	t.Helper()
	parsed, err := rulelist.Parse(text, true)
	if err != nil {
		t.Fatal(err)
	}
	return PutRuleList{Name: name, Manual: &RuleListManualInput{Text: text, Parsed: &parsed}}
}

// putList writes cmd as id, against its stored revision.
func (r *rig) putList(id domain.RuleListID, cmd PutRuleList) {
	r.t.Helper()
	cmd.ID = id
	if list, stored := r.c.state.lists[id]; stored {
		cmd.Expected = domain.IntentRevision(list.Revision)
	}
	if _, err := r.c.accept(context.Background(), r.c.now(), cmd); err != nil {
		r.t.Fatal(err)
	}
}

// paste makes a pasted list of each name, which is its id too, or pastes over it.
func (r *rig) paste(id domain.RuleListID, text string) {
	r.t.Helper()
	r.putList(id, pastedList(r.t, string(id), text))
}

// readOK is a read that took the body, with validators.
func (r *rig) readOK(etag string) rulelist.SourceRead {
	return rulelist.SourceRead{Outcome: catalogue.Updated, Next: domain.RuleSourceFetchState{ETag: etag, CheckedAt: r.clock, UpdatedAt: r.clock, Outcome: domain.OutcomeOK}}
}

// singleRead is a read of one list's text.
func (r *rig) singleRead(text string) rulelist.SourceRead {
	read := r.readOK(`"` + text + `"`)
	read.Single = parsedList(r.t, text)
	return read
}

// bundleRead is a read of a bundle, each list taking what lists says.
func (r *rig) bundleRead(lists map[domain.RuleListID]rulelist.ListRead) rulelist.SourceRead {
	read := r.readOK(`"bundle"`)
	read.Bundle, read.Lists = domain.BundleGeoSite, lists
	return read
}

// took is a bundle's list that took text.
func (r *rig) took(text string) rulelist.ListRead {
	return rulelist.ListRead{Snapshot: parsedList(r.t, text)}
}

// lacked is a bundle's list that lacked tags.
func lacked(tags ...string) rulelist.ListRead {
	return rulelist.ListRead{Failure: catalogue.FailMissingTag, Missing: tags}
}

// profileRead is a read of a profile holding each bucket's text.
func (r *rig) profileRead(buckets map[domain.ProfileBucket]string) rulelist.SourceRead {
	read := r.readOK("")
	read.Next.ETag = ""
	read.Profile = &rulelist.ProfileRead{Holds: domain.ProfileHolds{Name: "Roscom", Order: rulelist.DefaultRouteOrder, Default: domain.ActionProxy},
		Buckets: map[domain.ProfileBucket]domain.RuleListSnapshot{}}
	for b, text := range buckets {
		read.Profile.Buckets[b] = parsedList(r.t, text)
	}
	return read
}

// failedRead is a read that failed with code, and missing tags.
func (r *rig) failedRead(id domain.RuleSourceID, code catalogue.FailureCode, missing ...string) rulelist.SourceRead {
	prev := r.c.state.ruleSources[id].Fetch
	next := prev
	next.CheckedAt, next.Failures, next.Failure, next.Outcome, next.MissingTags = r.clock, prev.Failures+1, string(code), domain.OutcomeFailed, missing
	return rulelist.SourceRead{Outcome: catalogue.FetchFailed, Next: next}
}

func mustURL(t *testing.T, raw string) catalogue.CanonicalURL {
	t.Helper()
	u, err := catalogue.ParseURL(raw)
	if err != nil {
		t.Fatal(err)
	}
	return u
}

// makeSource makes a rule source of one read, as the page's write does once it has read the URL.
func (r *rig) makeSource(id domain.RuleSourceID, name, url string, initial SourceInitial, read rulelist.SourceRead) error {
	r.t.Helper()
	_, err := r.c.accept(context.Background(), r.c.now(), CreateRuleSource{ID: id, Name: name, URL: mustURL(r.t, url), RefreshEvery: time.Hour, Initial: initial, Read: read})
	return err
}

// single makes a single source of id, whose one list is list, named name, holding text.
func (r *rig) single(id domain.RuleSourceID, list domain.RuleListID, name, url, text string) {
	r.t.Helper()
	if err := r.makeSource(id, name, url, SourceInitial{Shape: domain.ShapeSingle, ListID: list}, r.singleRead(text)); err != nil {
		r.t.Fatal(err)
	}
}

// applyRead lands read of id as the worker hands it back, made for the source as it now stands.
func (r *rig) applyRead(id domain.RuleSourceID, read rulelist.SourceRead) {
	r.t.Helper()
	src := r.c.state.ruleSources[id]
	read.Basis = rulelist.SourceBasis{Source: id, Revision: src.Revision, Members: membersOf(childrenOf(r.c.state.lists, id)), FetchGen: r.c.fetchGens[id]}
	r.c.ruleQueue.Claim(id, r.clock)
	if err := r.c.applySourceRead(context.Background(), sourceResult{read: read}); err != nil {
		r.t.Fatal(err)
	}
}

// listOf is the list of source picking bucket, or false.
func (r *rig) listOf(source domain.RuleSourceID, bucket domain.ProfileBucket) (ruleListState, bool) {
	for _, l := range childrenOf(r.c.state.lists, source) {
		if from, _ := l.pick(); from.Pick.Bucket() == bucket {
			return l, true
		}
	}
	return ruleListState{}, false
}

// manyEntries is a list of n names.
func manyEntries(n int) string {
	var b strings.Builder
	for i := range n {
		fmt.Fprintf(&b, "h%d.example\n", i)
	}
	return b.String()
}
