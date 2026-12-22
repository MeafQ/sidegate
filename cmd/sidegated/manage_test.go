package main

import (
	"bufio"
	"io"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"sidegate/internal/daemon"
	"sidegate/internal/domain"
)

const menuState = `{
  "host":{"hostname":"Home","osStatus":"active"}, "wan":"up",
  "slots":[
    {"id":"lan","version":3,"name":"Proxy","ingress":{"kind":"proxy","username":"private-login"},"status":"serving","exit":{"kind":"group","group":"eu"}},
    {"id":"gateway","version":7,"name":"UniFi OS","ingress":{"kind":"gateway"},"status":"failed","exit":{"kind":"direct"}}
  ],
  "groups":[{"id":"eu","revision":4,"name":"Europe","resolved":["de"]}],
  "sources":[{"name":"Pasted","id":"local","origin":{"kind":"manual"}},
    {"name":"Aurora","id":"sub","revision":5,"origin":{"kind":"remote","userAgent":"private-agent","host":"private-host"}}]
}`

type menuWrite struct{ method, path, match, key, body string }

// All input goes through the installed command's Unix client. Keep the daemon
// on the other end deterministic, including losing one response after Save.
func runMenu(t *testing.T, input io.Reader, state func(int) string, responses ...int) (string, []menuWrite) {
	t.Helper()
	var mu sync.Mutex
	var writes []menuWrite
	reads := 0
	dir := newFakeDaemon(t, func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		switch r.Method + " " + r.URL.Path {
		case "GET /sg/api/state":
			reads++
			if state != nil {
				io.WriteString(w, state(reads))
			} else {
				io.WriteString(w, menuState)
			}
		case "GET /sg/api/servers":
			switch r.URL.Query().Get("cursor") {
			case "":
				io.WriteString(w, `{"items":[{"label":"Withdrawn","id":"x","supported":true,"presence":"missing"}],"next":"a+b"}`)
			case "a+b":
				io.WriteString(w, `{"items":[{"id":"de","source":"sub","presence":"present","supported":true,"label":"Berlin\n\u001b\u202e1","health":{"verdict":"failed"}}]}`)
			default:
				t.Error("bad cursor")
				w.WriteHeader(400)
			}
		case "GET /sg/api/session":
			io.WriteString(w, `{"csrf":"private-csrf"}`)
		default:
			b, _ := io.ReadAll(r.Body)
			key := r.Header.Get("Idempotency-Key")
			if r.Header.Get(daemon.CSRFHeader) != "private-csrf" || key == "" {
				t.Error("missing write headers")
			}
			writes = append(writes, menuWrite{r.Method, r.URL.Path, r.Header.Get("If-Match"), key, string(b)})
			if len(responses) >= len(writes) && responses[len(writes)-1] >= 400 {
				w.WriteHeader(responses[len(writes)-1])
				io.WriteString(w, `{"message":"Refused."}`)
				return
			}
			if strings.HasSuffix(r.URL.Path, "/probe") {
				io.WriteString(w, `{"verdict":"succeeded","pingMs":45}`)
			} else {
				io.WriteString(w, "{}")
			}
		}
	})
	var out strings.Builder
	if err := manage(t.Context(), dir, input, &out); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(out.String(), "private-") || strings.ContainsAny(out.String(), "\x1b\u202e") {
		t.Fatal("private field or terminal control in output")
	}
	mu.Lock()
	defer mu.Unlock()
	return out.String(), writes
}

func TestManageConfirmedActions(t *testing.T) {
	network := strings.Replace(menuState, `"kind":"proxy"`, `"kind":"smartDns"`, 1)
	held := strings.Replace(menuState, `"version":7`, `"version":7,"revert":{"exit":{"kind":"group","group":"eu"}}`, 1)
	for _, tc := range []struct{ name, state, keys, method, path, version, body, feedback string }{
		{"gateway", menuState, "1\n1", "PATCH", "slots/gateway", `"7"`, `{"kind":"setExit","exit":{"kind":"group","group":"eu"},"duration":{"seconds":3600}}`, "Switch for 1 h"},
		{"server", menuState, "1\n2\n1", "PATCH", "slots/gateway", `"7"`, `{"kind":"setExit","exit":{"kind":"server","server":"de"},"duration":{"seconds":3600}}`, "Berlin 1 · Aurora"},
		{"timed", menuState, "2\n1", "PUT", "slots/lan", `"3"`, `{"kind":"setExit","exit":{"kind":"direct"},"duration":{"seconds":3600}}`, "Switch for 1 h"},
		{"network block", network, "2\n2", "PUT", "slots/lan", `"3"`, `{"kind":"setExit","exit":{"kind":"block"},"duration":{"seconds":3600}}`, "Switch for 1 h"},
		{"network server", network, "2\n3\n1", "PUT", "slots/lan", `"3"`, `{"kind":"setExit","exit":{"kind":"server","server":"de"},"duration":{"seconds":3600}}`, "Berlin 1 · Aurora"},
		{"keep", held, "1\n1", "PATCH", "slots/gateway", `"7"`, `{"kind":"keep"}`, "permanent"},
		{"return", held, "1\n2", "PATCH", "slots/gateway", `"7"`, `{"kind":"revertNow"}`, "Revert to Group Europe"},
		{"test", menuState, "3\n1", "POST", "servers/de/probe", "", "", "Test: succeeded · 45 ms"},
		{"refresh", menuState, "4\n1", "POST", "sources/sub/refresh", "", "", "Refresh queued"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			out, writes := runMenu(t, strings.NewReader(tc.keys+"\nyes\nq\n"), func(int) string { return tc.state })
			if len(writes) != 1 || !strings.Contains(out, tc.feedback) {
				t.Fatalf("writes %v, output %s", writes, out)
			}
			want := menuWrite{tc.method, "/sg/api/" + tc.path, tc.version, writes[0].key, tc.body}
			if writes[0] != want {
				t.Fatalf("got %+v want %+v", writes[0], want)
			}
		})
	}
}

func TestManageNoImplicitChanges(t *testing.T) {
	for _, keys := range []string{"", "1\n1\n", "1\n1\n\nq", "1\n1\ny\nq", "1\n9\nyes\nq", "1\n1; exit\nyes\nq", "1\n0\nr\nq"} {
		if _, writes := runMenu(t, strings.NewReader(keys), nil); len(writes) != 0 {
			t.Fatalf("%q wrote %+v", keys, writes)
		}
	}
	for _, change := range [][2]string{{`"version":7`, `"version":8`}, {`"revision":4`, `"revision":5`}, {"Europe", "Other"}} {
		out, writes := runMenu(t, strings.NewReader("1\n1\nyes\nq"), func(n int) string {
			if n < 3 {
				return menuState
			}
			return strings.Replace(menuState, change[0], change[1], 1)
		})
		if len(writes) != 0 || !strings.Contains(out, "Selection changed") {
			t.Fatalf("%v wrote %v: %s", change, writes, out)
		}
	}
}

func TestManageExplicitRetryOnly(t *testing.T) {
	for _, tc := range []struct {
		status int
		answer string
		count  int
	}{{503, "retry", 2}, {503, "", 1}, {412, "retry", 1}} {
		out, writes := runMenu(t, strings.NewReader("1\n1\nyes\n"+tc.answer+"\nq"), nil, tc.status)
		if len(writes) != tc.count || len(writes) > 1 && writes[0] != writes[1] {
			t.Errorf("status %d, writes %v: %s", tc.status, writes, out)
		}
	}
}

type roundTrip func(*http.Request) (*http.Response, error)

func (f roundTrip) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// A server's Test may take the daemon 19 s, and nothing else half as long.
func TestManageWaitsLongerForAServersTest(t *testing.T) {
	l, err := dialLocal(newFakeDaemon(t, func(w http.ResponseWriter, _ *http.Request) { io.WriteString(w, "{}") }))
	if err != nil {
		t.Fatal(err)
	}
	socket, left := l.client.Transport, map[string]time.Duration{}
	l.client.Transport = roundTrip(func(r *http.Request) (*http.Response, error) {
		until, _ := r.Context().Deadline()
		left[r.URL.Path] = time.Until(until)
		return socket.RoundTrip(r)
	})
	c := console{client: l, out: io.Discard}
	for _, pick := range []choice{{probe: "de"}, {refresh: "sub"}} {
		if err := c.apply(t.Context(), pick); err != nil {
			t.Fatal(err)
		}
	}
	if got := left["/sg/api/servers/de/probe"]; got < 25*time.Second || got > testTimeout {
		t.Errorf("a Test is given %s", got)
	}
	if got := left["/sg/api/sources/sub/refresh"]; got <= 0 || got > 10*time.Second {
		t.Errorf("a refresh after a Test is given %s", got)
	}
}

func TestManageMenuNumbersFollowThePage(t *testing.T) {
	m := screen{title: "Exits", rows: make([]choice, menuSize+1)}
	m.rows[0].label = "first"
	m.rows[menuSize].label = "last"
	for _, tc := range []struct{ keys, want string }{
		{"n\n1\n", "last"},
		{"n\np\n1\n", "first"},
	} {
		c := console{in: bufio.NewScanner(strings.NewReader(tc.keys)), out: io.Discard}
		got, err := c.selectRow("Home", m)
		if err != nil || got.label != tc.want {
			t.Fatalf("keys %q selected %q, err %v, want %q", tc.keys, got.label, err, tc.want)
		}
	}
}

func TestSmartDNSMenu(t *testing.T) {
	s := daemon.SlotView{ID: "dns", Version: 2, Name: "Home", Ingress: daemon.IngressDTO{Kind: "smartDns"},
		Exit: daemon.ExitDTO{Kind: "route", Route: "current"}}
	if got := slotLabel(s); got != "Home · Network" {
		t.Fatal(got)
	}
	v := managementView{}
	servers := []domain.LineageID{"de"}
	v.Groups = []daemon.GroupView{{ID: "eu", Name: "Europe", Revision: 3, Resolved: servers}}
	v.Sources = []daemon.SourceView{{ID: "sub", Name: "Subscription", Revision: 4, Resolved: servers}}
	v.BuiltIns = []daemon.BuiltInExitView{{ID: domain.BuiltInAll, Resolved: servers}}
	v.Routes = []daemon.RouteView{
		{ID: "current", Name: "Current", Default: daemon.ExitDTO{Kind: "direct"}},
		{ID: "proxy", Revision: 5, Name: "Proxy", Default: daemon.ExitDTO{Kind: "group", Group: "eu"}},
		{ID: "blocked", Revision: 6, Name: "Blocked", Default: daemon.ExitDTO{Kind: "block"}},
		{ID: "empty", Revision: 7, Name: "Empty", Default: daemon.ExitDTO{Kind: "direct"}},
	}
	want := []struct {
		exit     daemon.ExitDTO
		revision uint64
	}{
		{daemon.ExitDTO{Kind: "group", Group: "eu"}, 3},
		{daemon.ExitDTO{Kind: "source", Source: "sub"}, 4},
		{daemon.ExitDTO{Kind: "route", Route: "proxy"}, 5},
		{daemon.ExitDTO{Kind: "route", Route: "blocked"}, 6},
		{daemon.ExitDTO{Kind: "route", Route: "empty"}, 7},
		{daemon.ExitDTO{Kind: "all"}, 0},
		{daemon.ExitDTO{Kind: "direct"}, 0},
		{daemon.ExitDTO{Kind: "block"}, 0},
	}
	rows := v.connection(s, false).rows
	if len(rows) != len(want)+1 || rows[len(want)].open != "servers" {
		t.Fatalf("choices %+v", rows)
	}
	for i, w := range want {
		row := rows[i]
		if row.edit.Kind != "setExit" || row.edit.Exit == nil || *row.edit.Exit != w.exit || row.targetRevision != w.revision {
			t.Fatalf("choice %d: %+v", i, row)
		}
	}
}

func TestUnsupportedSlotIsReadOnly(t *testing.T) {
	code := "unsupported"
	for _, revert := range []*daemon.RevertDTO{nil, {Exit: daemon.ExitDTO{Kind: "block"}}} {
		s := daemon.SlotView{ID: "dns", Name: "Home", Ingress: daemon.IngressDTO{Kind: "smartDns"},
			Status: "failed", Exit: daemon.ExitDTO{Kind: "direct"}, Revert: revert,
			Runtime: daemon.SlotReportDTO{Phase: "closed", ErrorCode: &code}}
		v := managementView{View: daemon.View{Slots: []daemon.SlotView{s}}}
		var out strings.Builder
		printStatus(&out, v.View)
		if !strings.Contains(out.String(), "unsupported") || !strings.Contains(v.home().rows[0].detail, "Unsupported") {
			t.Fatalf("status %q, menu %+v", out.String(), v.home())
		}
		for _, menu := range []string{"connection", "servers"} {
			m, ok := v.menu(choice{open: menu, slot: s.ID})
			if !ok || !strings.Contains(m.title, "Unsupported") || len(m.rows) != 0 {
				t.Fatalf("%s: %+v", menu, m)
			}
		}
	}
}

func TestSmartDNSStatus(t *testing.T) {
	server := domain.LineageID("de")
	for _, tc := range []struct {
		applied string
		server  *domain.LineageID
		status  daemon.SmartDNSDTO
		want    string
	}{
		{"direct", nil, daemon.SmartDNSDTO{DNSReady: true, ProxyReady: true}, "direct smartDns br10 dns=off ip=off proxy=ready"},
		{"block", nil, daemon.SmartDNSDTO{IPEnabled: true, DNSReady: true, ProxyReady: true, IPv6Blocked: true}, "block smartDns br10 dns=off ip=ready proxy=ready ipv6=blocked"},
		{"up", &server, daemon.SmartDNSDTO{IPEnabled: true, DNSReady: true, ProxyReady: true}, "de smartDns br10 dns=off ip=ready proxy=ready"},
		{"down", nil, daemon.SmartDNSDTO{DNSEnabled: true, DNSReady: true}, "none smartDns br10 dns=ready ip=off proxy=down"},
		{"down", nil, daemon.SmartDNSDTO{DNSEnabled: true, IPEnabled: true, DNSReady: true}, "none smartDns br10 dns=ready ip=ready proxy=down"},
		{"down", nil, daemon.SmartDNSDTO{DNSEnabled: true, IPEnabled: true}, "none smartDns br10 dns=down ip=down proxy=down"},
	} {
		tc.status.Bridges = []daemon.SmartDNSBridgeDTO{{Bridge: "br10"}}
		slot := daemon.SlotView{ID: "dns", AppliedServer: tc.server, SmartDNS: &tc.status}
		slot.Runtime.Applied.Kind = tc.applied
		var out strings.Builder
		printStatus(&out, daemon.View{Slots: []daemon.SlotView{slot}})
		if !strings.Contains(out.String(), "applied="+tc.want+"\n") {
			t.Errorf("got %q, want %q", out.String(), tc.want)
		}
	}
}

func TestMultiBridgeStatus(t *testing.T) {
	var out strings.Builder
	printStatus(&out, daemon.View{Slots: []daemon.SlotView{
		{ID: "dns", SmartDNS: &daemon.SmartDNSDTO{DNSEnabled: true, DNSReady: true, ProxyReady: true, IPv6Blocked: true,
			Bridges: []daemon.SmartDNSBridgeDTO{{Bridge: "br0"}, {Bridge: "br20", ErrorCode: "interface_down"}}}},
		{ID: "desk", Ingress: daemon.IngressDTO{Kind: "proxy", Port: 1080},
			Endpoints: []daemon.ListenerBridgeDTO{{Bridge: "br0", Ready: true}, {Bridge: "br20", ErrorCode: "port_busy"}}},
	}})
	for _, want := range []string{"smartDns br0,br20 dns=ready ip=off proxy=ready ipv6=blocked faults=br20:interface_down",
		"proxy br0,br20 port=1080 faults=br20:port_busy"} {
		if !strings.Contains(out.String(), want+"\n") {
			t.Errorf("got %q, want %q", out.String(), want)
		}
	}
}
