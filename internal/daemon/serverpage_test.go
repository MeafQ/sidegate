package daemon

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"sidegate/internal/domain"
)

// pasted is n servers' text, each named prefix and its number.
func pasted(prefix string, n int) string {
	var lines []string
	for i := range n {
		name := fmt.Sprintf("%s%03d", prefix, i)
		lines = append(lines, trojanLink(strings.ToLower(name)+".example.net", 443, name))
	}
	return strings.Join(lines, "\n")
}

// serverPage publishes what the controller holds, as it does after a commit, and reads one page of servers.
func (r *rig) serverPage(q PageQuery) (ServerPage, error) {
	r.t.Helper()
	r.c.publish(r.clock)
	return r.app.Servers(q)
}

// every reads every page of q from its first, and fails on a refusal.
func (r *rig) every(q PageQuery) []ServerView {
	r.t.Helper()
	var out []ServerView
	for {
		page, err := r.serverPage(q)
		if err != nil {
			r.t.Fatalf("page after %d servers: %v", len(out), err)
		}
		out = append(out, page.Items...)
		if page.Next == "" {
			return out
		}
		q.Cursor = page.Next
	}
}

func idsOf(items []ServerView) []domain.LineageID {
	out := make([]domain.LineageID, 0, len(items))
	for _, item := range items {
		out = append(out, item.ID)
	}
	return out
}

// onceInOrder fails unless ids are each once, in ID order.
func onceInOrder(t *testing.T, ids []domain.LineageID) {
	t.Helper()
	if !slices.IsSorted(ids) || len(slices.Compact(slices.Clone(ids))) != len(ids) {
		t.Fatalf("pages gave %d servers out of order or twice", len(ids))
	}
}

// secondPage reads the first page of limit and asks the next after change, which it returns.
func secondPage(r *rig, limit int, change func()) error {
	r.t.Helper()
	first, err := r.serverPage(PageQuery{Limit: limit})
	if err != nil {
		r.t.Fatal(err)
	}
	if first.Next == "" {
		r.t.Fatal("one page holds them all")
	}
	change()
	_, err = r.serverPage(PageQuery{Limit: limit, Cursor: first.Next})
	return err
}

// 201 servers of a, read 200 at a time, then 50 more of c pasted before the second page: the old
// cursor is refused, where it once read on and gave 202 of the 251.
func TestAServerPageOfAnotherCatalogueIsRefused(t *testing.T) {
	r := newRig(t, t.TempDir())
	r.pasteServers("a", pasted("A", 201))
	first, err := r.serverPage(PageQuery{Limit: 500})
	if err != nil {
		t.Fatal(err)
	}
	if len(first.Items) != maxPage || first.Next == "" {
		t.Fatalf("first page: %d servers, next %q, want the cap of %d and more", len(first.Items), first.Next, maxPage)
	}
	r.pasteServers("c", pasted("C", 50))
	if _, err := r.serverPage(PageQuery{Limit: 500, Cursor: first.Next}); !errors.Is(err, ErrCatalogueChanged) {
		t.Fatalf("the old cursor read on: %v", err)
	}
	ids := idsOf(r.every(PageQuery{Limit: 500}))
	onceInOrder(t, ids)
	if len(ids) != 251 {
		t.Fatalf("read again, %d servers, want 251", len(ids))
	}
}

// What leaves the catalogue's servers as they are keeps a cursor: a republish, a server's health, a
// core refusal, and a catalogue revision with no server changed. Its pages are the whole list once each.
func TestAServerPageReadsOnWhileTheServersStay(t *testing.T) {
	r := newRig(t, t.TempDir())
	r.pasteServers("a", pasted("A", 5))
	whole := idsOf(r.every(PageQuery{}))
	first, err := r.serverPage(PageQuery{Limit: 2})
	if err != nil {
		t.Fatal(err)
	}
	probed, _ := r.c.world.catalogue.Lookup(whole[3])
	r.clock = r.clock.Add(time.Minute)
	r.c.evidence.book.records[probed.ID] = record{FirstSeen: t0, Last: r.clock}
	r.c.setWorld(r.c.world.with(worldChange{refused: map[domain.ServerRef]bool{probed.Ref: true}}))
	r.c.setWorld(r.c.world.with(worldChange{revision: r.c.world.catalogue.Revision() + 1}))
	got := slices.Clone(first.Items)
	for cursor := first.Next; cursor != ""; {
		page, err := r.serverPage(PageQuery{Limit: 2, Cursor: cursor})
		if err != nil {
			t.Fatalf("the servers stayed and the cursor was refused: %v", err)
		}
		got = append(got, page.Items...)
		cursor = page.Next
	}
	if ids := idsOf(got); !slices.Equal(ids, whole) {
		t.Fatalf("pages gave %v, want %v", ids, whole)
	}
	if item := got[3]; item.Supported || item.Health.CheckedAt == nil {
		t.Errorf("a later page shows %s as before: supported %v, checked %v", item.ID, item.Supported, item.Health.CheckedAt)
	}
}

// A delete, a collection of deleted servers and a restart each keep the catalogue's revision, and
// each refuses a cursor from before.
func TestAServerPageIsRefusedAfterAChangeThatKeepsTheRevision(t *testing.T) {
	ctx := context.Background()
	cases := map[string]func(r *rig) *rig{
		"a deleted source": func(r *rig) *rig {
			if _, err := r.c.accept(ctx, r.c.now(), DeleteSource{ID: "c"}); err != nil {
				t.Fatal(err)
			}
			return r
		},
		"deleted servers collected": func(r *rig) *rig {
			deleted := r.c.world.catalogue.Source("c")
			if len(deleted) == 0 {
				t.Fatal("the delete left no tombstone to collect")
			}
			if err := r.c.collect(ctx, deleted, time.Time{}); err != nil {
				t.Fatal(err)
			}
			if len(r.c.world.catalogue.Source("c")) != 0 {
				t.Fatal("nothing was collected")
			}
			return r
		},
		"a restart": func(r *rig) *rig { return r.reopened() },
	}
	for name, change := range cases {
		t.Run(name, func(t *testing.T) {
			r := newRig(t, t.TempDir())
			r.pasteServers("a", pasted("A", 3))
			r.pasteServers("c", pasted("C", 3))
			if name == "deleted servers collected" {
				if _, err := r.c.accept(ctx, r.c.now(), DeleteSource{ID: "c"}); err != nil {
					t.Fatal(err)
				}
			}
			first, err := r.serverPage(PageQuery{Limit: 2})
			if err != nil {
				t.Fatal(err)
			}
			revision := r.c.world.catalogue.Revision()
			r = change(r)
			if got := r.c.world.catalogue.Revision(); got != revision {
				t.Fatalf("the revision moved from %d to %d, which no longer tests a change that keeps it", revision, got)
			}
			if _, err := r.serverPage(PageQuery{Limit: 2, Cursor: first.Next}); !errors.Is(err, ErrCatalogueChanged) {
				t.Fatalf("a cursor from before read on: %v", err)
			}
			onceInOrder(t, idsOf(r.every(PageQuery{Limit: 2})))
		})
	}
}

// A cursor the daemon never gave is refused as one, not as a changed catalogue.
func TestAServerPageRefusesACursorItNeverGave(t *testing.T) {
	r := newRig(t, t.TempDir())
	r.pasteServers("a", pasted("A", 3))
	for _, cursor := range []Cursor{"!!", "a", Cursor(base64.RawURLEncoding.EncodeToString([]byte("12345678"))), "A-ID"} {
		if _, err := r.serverPage(PageQuery{Cursor: cursor}); !errors.Is(err, ErrBadCursor) {
			t.Errorf("cursor %q: %v", cursor, err)
		}
	}
}

// A source's or a country's servers page as the whole list filtered does, at the same cap.
func TestServerPagesFilterBySourceAndCountry(t *testing.T) {
	r := newRig(t, t.TempDir())
	r.pasteServers("a", pasted("A", 7))
	r.pasteServers("c", pasted("C", 4))
	r.seed(lineage(t, "z-de", "z", "DE", "198.51.100.1"), lineage(t, "z-nl", "z", "NL", "198.51.100.2"), lineage(t, "y-de", "y", "DE", "198.51.100.3"))
	all := r.every(PageQuery{Limit: 2})
	onceInOrder(t, idsOf(all))
	if len(all) != 14 {
		t.Fatalf("%d servers, want 14", len(all))
	}
	for _, q := range []PageQuery{{Source: "a"}, {Source: "c"}, {Country: "DE"}, {Source: "z", Country: "DE"}, {Source: "z", Country: "FR"}, {Source: "none"}} {
		var want []domain.LineageID
		for _, item := range all {
			if (q.Source == "" || item.Source == q.Source) && (q.Country == "" || item.Country.Code != nil && *item.Country.Code == q.Country) {
				want = append(want, item.ID)
			}
		}
		q.Limit = 2
		if got := idsOf(r.every(q)); !slices.Equal(got, want) {
			t.Errorf("%+v: %v, want %v", q, got, want)
		}
	}
}
