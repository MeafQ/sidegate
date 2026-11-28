package daemon

import (
	"encoding/json"
	"net/http"
	"slices"
	"testing"

	"sidegate/internal/domain"
	"sidegate/internal/rulelist"
)

// A match test reads the lists as published: a domain by its name or a parent's, an address by its
// prefix, every list it is in by id in order, and a refusal for what no list can hold.
func TestRuleListMatchOverHTTP(t *testing.T) {
	_, server := newPageDaemon(t)
	put := func(key, body string) RuleListView {
		t.Helper()
		return decodeAs[RuleListView](t, mutate(t, server.URL, http.MethodPut, "api/rule-lists", key, creates, body))
	}
	video := put("c1", pastedBody("Video", "youtube.com\n203.0.113.0/24\n"))
	exact := put("c2", pastedBody("Exact", "full:www.youtube.com\n"))
	other := put("c3", pastedBody("Other", "example.org\n"))
	match := func(query string) answer {
		t.Helper()
		encoded := `{"query":` + quoted(query) + `}`
		return mutate(t, server.URL, http.MethodPost, "api/rule-lists/match", "m1", nil, encoded)
	}
	want := func(query string, kind rulelist.DestinationKind, normalized string, lists ...domain.RuleListID) {
		t.Helper()
		got := decodeAs[RuleListMatch](t, match(query))
		slices.Sort(lists)
		if got.Kind != kind || got.Normalized != normalized || !slices.Equal(got.Lists, lists) {
			t.Errorf("%q matched %+v, want %s %s %v", query, got, kind, normalized, lists)
		}
	}
	want(" WWW.YouTube.com. ", rulelist.DestinationDomain, "www.youtube.com", video.ID, exact.ID)
	want("youtube.com", rulelist.DestinationDomain, "youtube.com", video.ID)
	want("203.0.113.9", rulelist.DestinationIPv4, "203.0.113.9", video.ID)
	want("nothing.example", rulelist.DestinationDomain, "nothing.example")
	if got := match("nothing.example"); got.body != `{"kind":"domain","normalized":"nothing.example","lists":[]}` {
		t.Errorf("no match answered %s, want an empty list", got.body)
	}
	if got := decodeAs[RuleListMatch](t, match("example.org")); !slices.Equal(got.Lists, []domain.RuleListID{other.ID}) {
		t.Errorf("example.org matched %v", got.Lists)
	}
	wantReason(t, "empty", match("  "), http.StatusUnprocessableEntity, RefusedBadDestination)
	wantReason(t, "not a host", match("not a host"), http.StatusUnprocessableEntity, RefusedBadDestination)
	wantReason(t, "IPv6", match("2001:db8::1"), http.StatusUnprocessableEntity, RefusedIPv6Destination)
	wantReason(t, "private", match("192.168.1.1"), http.StatusUnprocessableEntity, RefusedPrivateDestination)
	wantReason(t, "a query that isn't text", mutate(t, server.URL, http.MethodPost, "api/rule-lists/match", "m2", nil, `{"query":1}`), http.StatusBadRequest, RefusedMalformed)
}

func quoted(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}
