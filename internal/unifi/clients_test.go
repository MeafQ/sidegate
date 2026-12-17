package unifi

import (
	"maps"
	"net/http"
	"net/netip"
	"slices"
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

func TestClients(t *testing.T) {
	c, app := setup(t)
	active := []map[string]any{
		{"mac": "AA-BB-CC-DD-EE-01", "ip": "192.168.1.10", "hostname": "live"},
		{"mac": "aa:bb:cc:dd:ee:02", "ip": "192.168.1.11", "hostname": " tablet ", "use_fixedip": false, "fixed_ip": "192.168.1.11"},
		{"mac": "aa:bb:cc:dd:ee:03", "ip": "192.168.1.12", "name": "Owner"},
		{"mac": "aa:bb:cc:dd:ee:04", "ip": "192.168.1.13", "name": "Moved"},
		{"ip": "2001:db8::1", "hostname": "ipv6-only"},
		{"ip": "192.168.1.15", "name": "192.168.1.16", "hostname": "bad\nname"},
		{"ip": "192.168.1.16", "hostname": "fallback"},
		{"ip": "192.168.1.16", "name": "Alpha"},
		{"ip": "192.168.1.17", "use_fixedip": true, "fixed_ip": "192.168.1.17", "name": "alpha"},
		{"ip": "192.168.1.18", "use_fixedip": true, "fixed_ip": "192.168.1.18"},
	}
	known := []map[string]any{
		{"mac": "aa:bb:cc:dd:ee:01", "name": "  Desk ", "use_fixedip": true, "fixed_ip": "192.168.1.10"},
		{"mac": "aa:bb:cc:dd:ee:04", "use_fixedip": true, "fixed_ip": "192.168.1.14"},
		{"mac": "aa:bb:cc:dd:ee:05", "use_fixedip": true, "fixed_ip": "192.168.1.12", "name": "Conflict"},
		{"name": "Offline", "ip": "192.168.1.22", "fixed_ip": "192.168.1.22"},
		{"name": "ALPHA", "use_fixedip": true, "fixed_ip": "192.168.1.20"},
	}
	for _, ip := range []string{"0.0.0.0", "127.0.0.1", "224.0.0.1", "169.254.1.2", "255.255.255.255", "::1", "bad"} {
		known = append(known, map[string]any{"fixed_ip": ip, "use_fixedip": true})
	}
	app.intercept = func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method != http.MethodGet || r.Header.Get("X-API-KEY") != testAPIKey {
			t.Error("client list request without GET or key")
		}
		switch r.URL.Path {
		case "/api/s/default/stat/sta":
			legacyAnswer(w, 200, active, nil)
		case "/api/s/default/rest/user":
			legacyAnswer(w, 200, known, nil)
		default:
			t.Errorf("unexpected client request %s", r.URL)
		}
		return true
	}
	got, err := c.Clients(t.Context())
	want := []ClientInfo{
		{netip.MustParseAddr("192.168.1.17"), "alpha", true, true},
		{netip.MustParseAddr("192.168.1.20"), "ALPHA", true, false},
		{netip.MustParseAddr("192.168.1.10"), "Desk", true, true},
		{netip.MustParseAddr("192.168.1.18"), "", true, true},
		{netip.MustParseAddr("192.168.1.16"), "Alpha", false, true},
		{netip.MustParseAddr("192.168.1.13"), "Moved", false, true},
		{netip.MustParseAddr("192.168.1.12"), "Owner", false, true},
		{netip.MustParseAddr("192.168.1.11"), "tablet", false, true},
		{netip.MustParseAddr("192.168.1.15"), "", false, true},
	}
	if err != nil || !slices.Equal(got, want) {
		t.Fatalf("clients %v, %v; want %v", got, err, want)
	}
}

func TestClientsConflictingReservations(t *testing.T) {
	c, app := setup(t)
	const ip = "192.168.1.25"
	first := map[string]any{"mac": "aa:bb:cc:dd:ee:01", "ip": ip, "use_fixedip": true, "fixed_ip": ip}
	second := map[string]any{"mac": "aa:bb:cc:dd:ee:02", "use_fixedip": true, "fixed_ip": ip}
	for _, online := range []bool{false, true} {
		app.intercept = func(w http.ResponseWriter, r *http.Request) bool {
			rows := []map[string]any{}
			if strings.HasSuffix(r.URL.Path, "/rest/user") {
				rows = append(rows, first, second)
			} else if online {
				rows = append(rows, first)
			}
			legacyAnswer(w, 200, rows, nil)
			return true
		}
		got, err := c.Clients(t.Context())
		want := []ClientInfo{{IP: netip.MustParseAddr(ip), Online: online}}
		if err != nil || !slices.Equal(got, want) {
			t.Fatalf("clients %v, %v; want %v", got, err, want)
		}
	}
}

func TestClientsUnavailable(t *testing.T) {
	for _, path := range []string{"/stat/sta", "/rest/user"} {
		for status, kind := range map[int]FailureKind{401: Unauthorized, 403: Unauthorized, 503: Unavailable, 200: Schema} {
			c, app := setup(t)
			app.intercept = func(w http.ResponseWriter, r *http.Request) bool {
				if strings.HasSuffix(r.URL.Path, path) {
					w.WriteHeader(status)
					w.Write([]byte(`{"meta":{"rc":"ok","msg":"private response ` + testAPIKey + `"},"data":{}}`))
				} else {
					legacyAnswer(w, 200, nil, nil)
				}
				return true
			}
			got, err := c.Clients(t.Context())
			if got != nil || !isKind(err, kind) || strings.Contains(err.Error(), "private response") || strings.Contains(err.Error(), testAPIKey) {
				t.Errorf("%s HTTP %d returned %v, %v", path, status, got, err)
			}
		}
	}
}
