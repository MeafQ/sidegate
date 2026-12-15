package main

import (
	"bufio"
	"io"
	"net/http"
	"strings"
	"sync"
	"testing"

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
	held := strings.Replace(menuState, `"version":7`, `"version":7,"revert":{"trial":true,"exit":{"kind":"group","group":"eu"}}`, 1)
	for _, tc := range []struct{ name, state, keys, method, path, version, body, feedback string }{
		{"trial", menuState, "1\n1", "PATCH", "slots/gateway", `"7"`, `{"kind":"tryExit","exit":{"kind":"group","group":"eu"}}`, "Try for 5 min"},
		{"server", menuState, "1\n2\n1", "PATCH", "slots/gateway", `"7"`, `{"kind":"tryExit","exit":{"kind":"server","server":"de"}}`, "Berlin 1 · Aurora"},
		{"timed", menuState, "2\n1", "PUT", "slots/lan", `"3"`, `{"kind":"setExit","exit":{"kind":"direct"},"duration":{"seconds":3600}}`, "Switch for 1 h"},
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
	for _, change := range [][2]string{{`"version":7`, `"version":8`}, {`"revision":4`, `"revision":5`}, {"active", "inactive"}, {"Europe", "Other"}} {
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
	v := managementView{}
	mixed := []daemon.RouteRuleView{{IPs: 1}, {Domains: 2}}
	direct := daemon.ExitDTO{Kind: "direct"}
	v.Routes = []daemon.RouteView{
		{ID: "current", Name: "Current", Default: direct, Rules: mixed},
		{ID: "ips", Revision: 5, Name: "IPs", Default: direct, Rules: mixed[:1]},
		{ID: "domains", Revision: 6, Name: "Domains", Default: direct, Rules: mixed[1:]},
		{ID: "blocked", Name: "Blocked", Default: daemon.ExitDTO{Kind: "block"}, Rules: mixed},
		{ID: "empty", Name: "Empty", Default: direct, Rules: []daemon.RouteRuleView{{}}},
		{ID: "mixed", Revision: 7, Name: "Mixed", Default: direct, Rules: mixed},
	}
	if got := slotLabel(s); got != "Home · Network routing" {
		t.Fatal(got)
	}
	want := []domain.RouteID{"ips", "domains", "mixed"}
	for _, servers := range []bool{false, true} {
		rows := v.connection(s, servers).rows
		if len(rows) != len(want) {
			t.Fatalf("choices %+v", rows)
		}
		for i, row := range rows {
			if row.edit.Kind != "setExit" || row.edit.Exit.Route != want[i] || row.targetRevision != uint64(5+i) {
				t.Fatalf("choice %d: %+v", i, row)
			}
		}
	}
}

func TestSmartDNSStatus(t *testing.T) {
	for _, tc := range []struct {
		status daemon.SmartDNSDTO
		want   string
	}{
		{daemon.SmartDNSDTO{DNSEnabled: true, DNSReady: true}, "dns=ready ip=off proxy=down"},
		{daemon.SmartDNSDTO{IPEnabled: true, DNSReady: true, ProxyReady: true}, "dns=off ip=ready proxy=ready"},
		{daemon.SmartDNSDTO{DNSEnabled: true, IPEnabled: true, DNSReady: true}, "dns=ready ip=ready proxy=down"},
		{daemon.SmartDNSDTO{DNSEnabled: true, IPEnabled: true}, "dns=down ip=down proxy=down"},
	} {
		tc.status.Bridge = "br10"
		var out strings.Builder
		printStatus(&out, daemon.View{Slots: []daemon.SlotView{{ID: "dns", SmartDNS: &tc.status}}})
		if !strings.Contains(out.String(), "smartDns br10 "+tc.want+"\n") {
			t.Errorf("got %q, want %q", out.String(), tc.want)
		}
	}
}
