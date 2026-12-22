package daemon

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"sidegate/internal/domain"
	gateway "sidegate/internal/runtime"
)

func TestWANChangesAloneRefreshState(t *testing.T) {
	r := newRig(t, t.TempDir())
	r.clock = r.clock.Add(publishEvery)
	r.frame(domain.WANUp)
	feed := r.app.Events(t.Context())
	for _, state := range []domain.WANState{domain.WANDown, domain.WANUp} {
		r.clock = r.clock.Add(publishEvery)
		r.frame(state)
		if got := r.app.Snapshot().WAN; got != wanNames[state] {
			t.Fatalf("published WAN = %s, want %s", got, wanNames[state])
		}
		select {
		case event := <-feed:
			if event.Kind != "state" || event.Revision != r.app.Snapshot().Revision {
				t.Fatalf("unexpected change %+v", event)
			}
		default:
			t.Fatalf("WAN changed to %s without an event", wanNames[state])
		}
		r.c.publish(r.clock)
		select {
		case event := <-feed:
			t.Fatalf("unchanged state should be quiet, got %+v", event)
		default:
		}
	}
}

func TestUniFiAcceptanceAloneRefreshesState(t *testing.T) {
	r := newRig(t, t.TempDir())
	feed := r.app.Events(t.Context())
	r.c.key.answered = r.clock.Add(time.Minute)
	r.c.publish(r.c.key.answered)
	if len(feed) != 1 || (<-feed).Kind != "state" {
		t.Fatal("a new UniFi acceptance time should refresh the state")
	}
	r.c.publish(r.c.key.answered.Add(publishEvery))
	if len(feed) != 0 {
		t.Fatal("a later publication of the same acceptance time should be quiet")
	}
}

// Every pass ends in a report, and a slot event has each open tab read the whole state again.
func TestAPassThatFindsNothingNewIsNoNews(t *testing.T) {
	r := newSmartRig(t)
	r.addSmartDNS()
	found := gateway.SmartDNSBridgeStatus{IPv6NAT: true, ContentFiltering: true}
	r.readySmartDNS(found)
	feed, published := r.app.Events(t.Context()), r.app.Snapshot().GeneratedAt
	for range 3 {
		r.clock = r.clock.Add(10 * time.Second)
		if r.readySmartDNS(found); len(feed) != 0 || !r.app.Snapshot().GeneratedAt.Equal(published) {
			t.Fatalf("%d events, published %s, then %s", len(feed), published, r.app.Snapshot().GeneratedAt)
		}
	}
	found.ContentFiltering = false
	if r.readySmartDNS(found); len(feed) != 1 || (<-feed).Kind != "slot" {
		t.Fatal("a pass that found the filter gone should be a slot event")
	}
}

func TestOnePublicationCannotOverflowFeedWithRepeatedKinds(t *testing.T) {
	r := newRig(t, t.TempDir())
	feed := r.app.Events(t.Context())
	for range feedQueue + 1 {
		r.c.change("group", "", "")
		r.c.change("slot", "office", "")
	}
	r.c.change("source", "", "a")
	r.c.change("source", "", "b")
	r.c.change("source", "", "b")
	r.c.publish(r.clock)
	if len(feed) != 3 || r.app.feed.size() != 1 {
		t.Fatalf("got %d events, %d subscribers", len(feed), r.app.feed.size())
	}
	group, slot, source := <-feed, <-feed, <-feed
	if group.Kind != "group" || slot.Kind != "slot" || slot.Slot == nil || *slot.Slot != "office" ||
		source.Kind != "source" || source.Source != nil {
		t.Fatalf("incorrect invalidations %+v %+v %+v", group, slot, source)
	}
}

type onFirstFlush struct {
	*httptest.ResponseRecorder
	open func()
}

func (rw *onFirstFlush) Flush() {
	rw.ResponseRecorder.Flush()
	if rw.open != nil {
		rw.open()
		rw.open = nil
	}
}

func TestStreamSubscribedBeforeAnnouncingOpen(t *testing.T) {
	app := &App{}
	w := &web{app: app}
	req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/api/events", nil)
	rw := &onFirstFlush{ResponseRecorder: httptest.NewRecorder(), open: func() {
		if app.feed.size() != 1 {
			t.Fatal("the browser can resync before the stream is listening")
		}
		app.feed.emit(ChangeEvent{Kind: "state"})
		app.feed.dropAll()
	}}
	w.events(rw, req)
	if !strings.Contains(rw.Body.String(), `"kind":"state"`) {
		t.Fatalf("missed the change at stream open: %s", rw.Body)
	}
}
