package daemon

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// Remote access is gone: its routes answer an owner as no route, and nobody nginx's hook didn't vouch for
// as an owner or Super Admin reaches even that. A write there still needs the page's CSRF token.
func TestRemoteAccessRoutesAreGone(t *testing.T) {
	h, server := newPageDaemon(t)
	for _, c := range []struct{ method, path, body string }{
		{http.MethodGet, "api/remote", ""},
		{http.MethodPut, "api/remote", `{"enabled":true,"relayUrl":"https://relay.example","relaySecret":"0123456789abcdef0123456789abcdef"}`},
		{http.MethodPost, "api/remote/pair", `{"allowSecrets":true}`},
		{http.MethodPatch, "api/remote/devices/d", `{"allowSecrets":true}`},
		{http.MethodDelete, "api/remote/devices/d", ""},
	} {
		got := mutate(t, server.URL, c.method, c.path, "gone-"+c.method+c.path, nil, c.body)
		var e errorBody
		json.Unmarshal([]byte(got.body), &e)
		if got.status != http.StatusNotFound || e.Reason != RefusedNoRoute {
			t.Errorf("%s %s: %+v, want no route", c.method, c.path, got)
		}
		if c.method == http.MethodGet {
			continue
		}
		stale := mutate(t, server.URL, c.method, c.path, "stale-"+c.method+c.path, map[string]string{CSRFHeader: "stale"}, c.body)
		if stale.status != http.StatusForbidden || !strings.Contains(stale.body, "csrf") {
			t.Errorf("%s %s with a stale CSRF token: %+v", c.method, c.path, stale)
		}
	}

	app, _ := h.current()
	handler := app.handler(nil, func() string { return "token-1" }, nil)
	for _, c := range []struct {
		name, auth, role, proof string
		want                    int
	}{
		{"no hook", "", "", "", http.StatusUnauthorized},
		{"a forged login", "200", "owner", "guess", http.StatusUnauthorized},
		{"a viewer", "200", "viewer", harnessProof, http.StatusForbidden},
		{"a peer token", "200", "", harnessProof, http.StatusForbidden},
	} {
		r := httptest.NewRequestWithContext(t.Context(), http.MethodPost, DefaultBasePath+"api/remote/pair", strings.NewReader(`{}`))
		r.Header.Set(CSRFHeader, "token-1")
		r.Header.Set("Content-Type", "application/json")
		for header, value := range map[string]string{AuthHeader: c.auth, RoleHeader: c.role, ProofHeader: c.proof} {
			if value != "" {
				r.Header.Set(header, value)
			}
		}
		rw := httptest.NewRecorder()
		handler.ServeHTTP(rw, r)
		if rw.Code != c.want {
			t.Errorf("%s: HTTP %d, want %d", c.name, rw.Code, c.want)
		}
	}
}

// What a paired device once needed its secrets allowed for, the owner's page reads and writes.
func TestTheOwnersPageReadsCredentials(t *testing.T) {
	_, server := newPageDaemon(t)
	if got := read(t, server.URL, "api/sources/aurora/url"); got.status != http.StatusOK {
		t.Errorf("a source's URL: %+v", got)
	}
	if got := mutate(t, server.URL, http.MethodPut, "api/unifi/key", "key", nil, `{"key":""}`); got.status != http.StatusBadRequest {
		t.Errorf("an empty UniFi key: %+v", got)
	}
}
