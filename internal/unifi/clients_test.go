package unifi

import (
	"maps"
	"net/http"
	"net/netip"
	"strings"
	"testing"
)

func TestClientNames(t *testing.T) {
	c, app := setup(t)
	app.intercept = func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method != http.MethodGet || r.URL.RequestURI() != "/api/s/default/stat/sta" || r.Header.Get("X-API-KEY") != testAPIKey {
			t.Errorf("unexpected client list request %s %s or missing key", r.Method, r.URL)
		}
		legacyAnswer(w, 200, []map[string]any{
			{"ip": "192.168.1.10", "hostname": "phone"},
			{"ip": "::ffff:192.168.1.10", "name": "  Телефон  ", "hostname": "other"},
			{"ip": "192.168.1.10", "hostname": "late"},
			{"ip": "192.168.1.11", "name": "  ", "hostname": "  laptop "},
			{"ip": "2001:db8::1", "name": "Desk"},
			{"ip": "192.168.1.12", "name": " 192.168.1.12 "},
			{"ip": "::ffff:192.168.1.13", "hostname": "192.168.1.13"},
			{"ip": "192.168.1.14", "name": "bad\nname"},
			{"ip": "192.168.1.15", "hostname": strings.Repeat("z", 256)},
			{"ip": "192.168.1.16", "hostname": " "},
			{"ip": "invalid", "name": "bad IP"},
			{"name": "no IP"},
		}, nil)
		return true
	}
	got, err := c.ClientNames(t.Context())
	want := map[netip.Addr]string{
		netip.MustParseAddr("192.168.1.10"): "Телефон",
		netip.MustParseAddr("192.168.1.11"): "laptop",
		netip.MustParseAddr("2001:db8::1"):  "Desk",
	}
	if err != nil || !maps.Equal(got, want) {
		t.Fatalf("names %v, %v", got, err)
	}
}

func TestClientNamesUnavailable(t *testing.T) {
	for status, kind := range map[int]FailureKind{401: Unauthorized, 403: Unauthorized, 503: Unavailable, 200: Schema} {
		c, app := setup(t)
		app.intercept = func(w http.ResponseWriter, r *http.Request) bool {
			w.WriteHeader(status)
			w.Write([]byte("private response"))
			return true
		}
		got, err := c.ClientNames(t.Context())
		if got != nil || !isKind(err, kind) || strings.Contains(err.Error(), "private response") {
			t.Errorf("HTTP %d returned %v, %v", status, got, err)
		}
	}
}
