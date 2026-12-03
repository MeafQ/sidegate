package daemon

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"

	"sidegate/internal/domain"
	"sidegate/internal/fetch"
	"sidegate/internal/rulelist"
)

// parsedList is text as a fetched list reads.
func parsedList(t *testing.T, text string) domain.EntrySet {
	t.Helper()
	snapshot, err := rulelist.Parse(text, false)
	if err != nil {
		t.Fatal(err)
	}
	return snapshot
}

// pastedList is a pasted list's write, as its handler parses it.
func pastedList(t *testing.T, name, text string) PutList {
	t.Helper()
	parsed, err := rulelist.Parse(text, true)
	if err != nil {
		t.Fatal(err)
	}
	return PutList{Name: name, Manual: &ListTextInput{Text: text, Parsed: &parsed}}
}

// putList writes cmd as id, against its stored revision.
func (r *rig) putList(id domain.MatchSourceID, cmd PutList) {
	r.t.Helper()
	if err := r.tryList(id, cmd); err != nil {
		r.t.Fatal(err)
	}
}

func (r *rig) tryList(id domain.MatchSourceID, cmd PutList) error {
	r.t.Helper()
	cmd.ID = id
	if l, stored := r.c.state.lists[id]; stored {
		cmd.Expected = domain.IntentRevision(l.Revision)
	}
	_, err := r.c.accept(context.Background(), r.c.now(), cmd)
	return err
}

// paste makes a pasted list of each name, which is its id too, or pastes over it.
func (r *rig) paste(id domain.MatchSourceID, text string) {
	r.t.Helper()
	r.putList(id, pastedList(r.t, string(id), text))
}

// readOK is a read that took the body, with validators.
func (r *rig) readOK(etag string) rulelist.SourceRead {
	return rulelist.SourceRead{Outcome: fetch.Updated, Next: domain.FeedFetch{ETag: etag, CheckedAt: r.clock, WorkedAt: r.clock, UpdatedAt: r.clock, Outcome: domain.OutcomeOK}}
}

// singleRead is a read of one list's text.
func (r *rig) singleRead(text string) rulelist.SourceRead {
	read := r.readOK(`"` + text + `"`)
	read.Holds, read.Single = domain.HoldsSingle, parsedList(r.t, text)
	return read
}

// bundleRead is a read of a geosite bundle whose catalog names catalog, each tag asked taking what tags
// says.
func (r *rig) bundleRead(catalog []string, tags map[string]rulelist.ListRead) rulelist.SourceRead {
	read := r.readOK(`"bundle"`)
	read.Holds, read.Bundle, read.Tags = domain.HoldsGeoDat, domain.BundleGeoSite, tags
	for _, name := range catalog {
		read.Catalog = append(read.Catalog, domain.TagInfo{Name: name, Domains: 1})
	}
	return read
}

// took is a bundle's tag that took text.
func (r *rig) took(text string) rulelist.ListRead {
	return rulelist.ListRead{Snapshot: parsedList(r.t, text)}
}

// lacked is a bundle's tag it lacks.
func lacked(tag string) rulelist.ListRead {
	return rulelist.ListRead{Failure: rulelist.FailMissingTag, Missing: []string{tag}}
}

// profileRead is a read of a profile holding each bucket's text.
func (r *rig) profileRead(buckets map[domain.ProfileBucket]string) rulelist.SourceRead {
	read := r.readOK("")
	read.Holds = domain.HoldsProfile
	read.Profile = &rulelist.ProfileRead{Holds: domain.ProfileHolds{Name: "Roscom", Order: rulelist.DefaultRouteOrder, Default: domain.ActionProxy},
		Buckets: map[domain.ProfileBucket]domain.EntrySet{}}
	for b, text := range buckets {
		read.Profile.Buckets[b] = parsedList(r.t, text)
	}
	return read
}

// failedRead is a read of id that failed with code, and missing tags.
func (r *rig) failedRead(id domain.MatchSourceID, code fetch.FailureCode, missing ...string) rulelist.SourceRead {
	prev := r.c.state.lists[id].Fetch
	next := prev
	next.CheckedAt, next.Failures, next.Failure, next.Outcome, next.MissingTags = r.clock, prev.Failures+1, string(code), domain.OutcomeFailed, missing
	return rulelist.SourceRead{Outcome: fetch.FetchFailed, Next: next}
}

func mustURL(t *testing.T, raw string) fetch.CanonicalURL {
	t.Helper()
	u, err := fetch.ParseURL(raw)
	if err != nil {
		t.Fatal(err)
	}
	return u
}

// makeFeed makes a feed of one read, as the page's write does once it has read the URL.
func (r *rig) makeFeed(id domain.MatchSourceID, name, url string, read rulelist.SourceRead) error {
	r.t.Helper()
	u := mustURL(r.t, url)
	read.Basis = rulelist.SourceBasis{Source: id}
	return r.tryList(id, PutList{Name: name, Feed: &ListFeedInput{URL: &u, RefreshEvery: time.Hour, Read: &read}})
}

// single makes a single feed of id, named name, holding text.
func (r *rig) single(id domain.MatchSourceID, name, url, text string) {
	r.t.Helper()
	if err := r.makeFeed(id, name, url, r.singleRead(text)); err != nil {
		r.t.Fatal(err)
	}
}

// applyRead lands read of id as the worker hands it back, made for the feed as it now stands.
func (r *rig) applyRead(id domain.MatchSourceID, read rulelist.SourceRead) {
	r.t.Helper()
	read.Basis = rulelist.SourceBasis{Source: id, Revision: r.c.state.lists[id].Revision, FetchGen: r.c.fetchGens[id]}
	r.c.listQueue.Claim(id, r.clock)
	if err := r.c.applyListRead(context.Background(), listResult{read: read}); err != nil {
		r.t.Fatal(err)
	}
}

// slice is what is stored of a ref, and false for nothing.
func (r *rig) slice(source domain.MatchSourceID, slice string) (domain.Slice, bool) {
	s, ok := r.c.state.slices[domain.SliceRef{Source: source, Slice: slice}]
	return s, ok
}

// manyEntries is a list of n names.
func manyEntries(n int) string {
	var b strings.Builder
	for i := range n {
		fmt.Fprintf(&b, "h%d.example\n", i)
	}
	return b.String()
}
