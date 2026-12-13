//go:build linux && lab

package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"sidegate/internal/catalogue"
	"sidegate/internal/daemon"
	"sidegate/internal/domain"
	gateway "sidegate/internal/runtime"
	"sidegate/lab/labnames"
)

// All addresses here belong to lab/topology.sh. The web namespace answers on 443
// and on a second port standing in for a management connection. No UI account,
// public hostname or gateway address is accepted by the test.
const (
	management = "https://11.0.0.80:8883/ip"
	general    = "https://11.0.0.80/ip"
	wan        = "192.168.100.10"
	page       = "/opt/unifi-lab/page.sh"
	slotPath   = "slots/gateway"
)

func labRun(t *testing.T, name string, args ...string) string {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 45*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, name, args...).Output()
	if err != nil {
		// Don't print requests or headers, even for the lab's synthetic logins.
		t.Fatalf("%s: %v", name, err)
	}
	return strings.TrimSpace(string(out))
}

// Every visit comes through the real nginx hook using a new lab owner session.
type visit struct {
	t    *testing.T
	args []string
	url  string
}

func login(t *testing.T, ns string) visit {
	t.Helper()
	addr := map[string]string{"lan": "192.168.1.1", "wgsrv": "10.99.0.2"}[ns]
	v := visit{t, []string{"netns", "exec", ns, "curl", "--noproxy", "*", "-sS", "-m", "20",
		"-H", "Cookie: UNIFI_TOKEN=lab-login-" + string(request("visit"))}, "http://" + addr + ":8080/sidegate/api/"}
	headers := labRun(t, "ip", append(v.args, "-D", "-", "-o", "/dev/null", v.url+"state")...)
	var session daemon.Session
	v.call("GET", "session", nil, "", &session)
	for _, line := range strings.Split(headers, "\n") {
		k, value, _ := strings.Cut(line, ":")
		if strings.EqualFold(k, "x-csrf-token") && session.CSRF != "" {
			v.args = append(v.args, "-H", "X-Csrf-Token: "+strings.TrimSpace(value), "-H", "X-Sidegate-Csrf: "+session.CSRF)
			return v
		}
	}
	t.Fatal("missing session headers")
	return visit{}
}

func (v visit) call(method, path string, body any, precondition string, answer any) {
	v.t.Helper()
	args := append(v.args, "-X", method, v.url+path, "-w", "\n%{http_code}")
	if method != "GET" {
		args = append(args, "-H", "Idempotency-Key: "+string(request("recovery")))
	}
	if precondition != "" {
		args = append(args, "-H", precondition)
	}
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			v.t.Fatal(err)
		}
		args = append(args, "-H", "Content-Type: application/json", "--data-binary", string(b))
	}
	out := labRun(v.t, "ip", args...)
	line := strings.LastIndexByte(out, '\n')
	status := out[line+1:]
	if len(status) != 3 {
		v.t.Fatalf("%s %s: unexpected HTTP status", method, path)
	}
	if status[0] != '2' {
		v.t.Fatalf("%s %s: HTTP %s", method, path, status)
	}
	if answer != nil {
		if line < 0 {
			v.t.Fatalf("%s %s: missing response", method, path)
		}
		if err := json.Unmarshal([]byte(out[:line]), answer); err != nil {
			v.t.Fatalf("%s %s: %v", method, path, err)
		}
	}
}

func (v visit) current() daemon.SlotView {
	v.t.Helper()
	var state daemon.View
	v.call("GET", "state", nil, "", &state)
	if len(state.Slots) != 1 || state.Slots[0].ID != "gateway" || state.Host.OSStatus != "active" || state.WAN != "up" {
		v.t.Fatalf("want one active gateway, slots=%d os=%s wan=%s", len(state.Slots), state.Host.OSStatus, state.WAN)
	}
	return state.Slots[0]
}

func (v visit) edit(kind string, exit daemon.ExitDTO) {
	v.t.Helper()
	edit := map[string]any{"kind": kind}
	if exit.Kind != "" {
		edit["exit"] = exit
	}
	if kind == "setExit" {
		edit["duration"] = "always"
	}
	v.call("PATCH", slotPath, edit, fmt.Sprintf("If-Match: \"%d\"", v.current().Version), nil)
}

type provider struct {
	ns, ip string
	ref    domain.ServerRef
}

func (p provider) exit() daemon.ExitDTO {
	return daemon.ExitDTO{Kind: "server", Server: p.ref.Lineage}
}

// Rebuild the lab revision from the same one-server fixture used in the PUT.
// The daemon supplies the ID. No controller internals or stored keys are needed.
func (v visit) paste(name, feed, ns, ip string) provider {
	v.t.Helper()
	raw, err := os.ReadFile("/etc/unifi-lab/feeds/" + feed)
	if err != nil {
		v.t.Fatal(err)
	}
	line, _, _ := strings.Cut(string(raw), "\n")
	input := map[string]any{"name": name, "origin": map[string]string{"kind": "manual", "text": line}}
	v.call("PUT", "sources/"+name, input, "If-None-Match: *", nil)
	doc, err := catalogue.ParsePasted(line, catalogue.DefaultLimits())
	if err != nil || len(doc.Entries()) != 1 {
		v.t.Fatalf("bad %s fixture: %v", feed, err)
	}
	change := catalogue.ReconcilePasted(nil, doc, domain.SourceID(name), 1, 1, time.Now(), 0)
	ref := change.Changes[0].Lineage.Ref
	var servers daemon.ServerPage
	v.call("GET", "servers", nil, "", &servers)
	for _, s := range servers.Items {
		if s.Source == domain.SourceID(name) && s.Presence == "present" {
			ref.Lineage = s.ID
			return provider{ns, ip, ref}
		}
	}
	v.t.Fatalf("no current server in %s", name)
	return provider{}
}

func (v visit) test(p provider) {
	v.t.Helper()
	var result daemon.ProbeResult
	v.call("POST", "servers/"+string(p.ref.Lineage)+"/probe", nil, "", &result)
	if result.Verdict != "succeeded" {
		v.t.Fatalf("%s general probe: %s", p.ns, result.Verdict)
	}
}

// Sample the existing test route with a fresh TLS transaction. The Unix dial
// alone can succeed even if nothing ever gets through to the far end.
func (p provider) reaches(t *testing.T, url string) bool {
	t.Helper()
	route := gateway.RouteAt(labnames.RunDir, p.ref)
	c := http.Client{Timeout: 4 * time.Second, Transport: &http.Transport{DialContext: route.Dial, DisableKeepAlives: true}}
	response, err := c.Get(url)
	if err != nil {
		return false
	}
	defer response.Body.Close()
	body, err := io.ReadAll(io.LimitReader(response.Body, 128))
	if err != nil || response.StatusCode != 200 || strings.TrimSpace(string(body)) != p.ip {
		t.Fatalf("unexpected response via %s: status %d, %v", p.ns, response.StatusCode, err)
	}
	return true
}

// Run the request in the service's group, which is what the gateway slot
// selects. A normal root curl can still be going out over WAN.
func observed(t *testing.T, url string) string {
	t.Helper()
	cmd := exec.CommandContext(t.Context(), "setpriv", "--regid=unifi-core", "--clear-groups",
		"curl", "--noproxy", "*", "-fsS", "-m", "3", url)
	b, err := cmd.Output()
	if err != nil {
		e, ok := err.(*exec.ExitError)
		if !ok {
			t.Fatalf("lab client: %v", err)
		}
		switch e.ExitCode() {
		case 7, 28, 35, 52, 55, 56: // refused, timed out, TLS failed or stream closed
		default:
			t.Fatalf("lab client: %v", err)
		}
		return ""
	}
	return strings.TrimSpace(string(b))
}

func eventually(t *testing.T, limit time.Duration, what string, ok func() bool) {
	t.Helper()
	end := time.Now().Add(limit)
	for !ok() {
		if time.Now().After(end) {
			t.Fatalf("after %s: %s", limit, what)
		}
		time.Sleep(400 * time.Millisecond)
	}
}

func (v visit) serving(p provider) {
	v.t.Helper()
	eventually(v.t, 45*time.Second, "still waiting for "+p.ns, func() bool {
		s := v.current()
		return s.Status == "serving" && s.AppliedServer != nil && *s.AppliedServer == p.ref.Lineage && observed(v.t, general) == p.ip
	})
}

// Only the lab's second service is lost, at one provider or on direct WAN.
func interruptService(t *testing.T, ns string) func() {
	t.Helper()
	rule := []string{"OUTPUT"}
	if ns == "inet" {
		rule = []string{"FORWARD", "-s", wan}
	}
	rule = append(rule, "-d", "11.0.0.80", "-p", "tcp", "--dport", "8883", "-j", "REJECT", "--reject-with", "tcp-reset")
	change := func(action string) {
		labRun(t, "ip", append([]string{"netns", "exec", ns, "iptables", action}, rule...)...)
	}
	change("-I")
	return func() { change("-D") }
}

// Compare the selected exit, its alternative and a request from the actual
// service's group without changing any gateway selection. A common outage
// should give no evidence in favour of moving.
func (v visit) compare(a, b provider) {
	t := v.t
	before := v.current()
	for _, p := range []provider{a, b} {
		v.test(p)
		if !p.reaches(t, management) || !p.reaches(t, general) {
			t.Fatalf("no baseline from %s", p.ns)
		}
	}
	defer interruptService(t, a.ns)()
	v.test(a)
	if observed(t, management) != "" || observed(t, general) != a.ip || a.reaches(t, management) || !a.reaches(t, general) || !b.reaches(t, management) {
		t.Fatal("expected selective loss on A and a working alternative on B")
	}
	if labRun(t, "curl", "--noproxy", "*", "-fsS", "-m", "3", management) != wan {
		t.Fatal("expected a root request outside the gateway slot to use WAN")
	}
	t.Log("selective loss: A passed Test and HTTPS but lost the management service. B reached it. Root used WAN.")
	defer interruptService(t, b.ns)()
	if a.reaches(t, management) || b.reaches(t, management) || !a.reaches(t, general) || !b.reaches(t, general) {
		t.Fatal("expected shared management loss with both HTTPS paths working")
	}
	now := v.current()
	if now.Version != before.Version || now.AppliedServer == nil || *now.AppliedServer != a.ref.Lineage || now.Status != "serving" {
		t.Fatal("comparison changed the active exit")
	}
	t.Log("shared loss: neither management path worked. Both HTTPS paths worked. No gateway change.")
}

func (v visit) trial(a, b provider) {
	t := v.t
	v.edit("tryExit", b.exit())
	v.serving(b)
	s := v.current()
	if s.Revert == nil || !s.Revert.Trial || s.Revert.Exit != a.exit() || observed(t, management) != "" {
		t.Fatal("expected a trial on B with a return to A and no management connection")
	}
}

func (v visit) returned(a provider) {
	v.t.Helper()
	s := v.current()
	if s.Revert != nil || s.Exit != a.exit() {
		v.t.Fatal("original exit not restored")
	}
	v.serving(a)
	if observed(v.t, management) != a.ip {
		v.t.Fatal("no management traffic on original exit")
	}
}

func (v visit) expire(a, b provider) {
	t := v.t
	defer interruptService(t, b.ns)()
	start := time.Now()
	v.trial(a, b)
	v.test(b)
	for _, ns := range []string{"lan", "wgsrv"} {
		if r := login(t, ns).current().Revert; r == nil || !r.Trial {
			t.Fatalf("new %s session missed the active trial", ns)
		}
	}
	t.Log("B passed the general probe while management failed. No more page requests until the path returns.")
	time.Sleep(time.Until(start.Add(294 * time.Second)))
	if observed(t, management) != "" || observed(t, general) != b.ip {
		t.Fatal("selective loss did not persist to the end of the trial")
	}
	eventually(t, 30*time.Second, "no return after five minutes", func() bool { return observed(t, management) == a.ip })
	took := time.Since(start)
	if took < 299*time.Second {
		t.Fatal("early return")
	}
	login(t, "wgsrv").returned(a)
	t.Logf("first fresh management request via A after %s without the page", took.Round(time.Millisecond))
}

func (v visit) restart(a, b provider) visit {
	t := v.t
	defer interruptService(t, b.ns)()
	v.trial(a, b)
	labRun(t, "systemctl", "stop", "lab-control")
	labRun(t, page, "daemon")
	fresh := login(t, "wgsrv")
	fresh.returned(a)
	t.Log("daemon restart during a trial restored A before the first new session")
	return fresh
}

// Stop each provider in turn, with no manual checks. Demand the actual
// egress address as well as a matching view at every handover.
func (v visit) failover(a, b provider) {
	t := v.t
	v.edit("setExit", daemon.ExitDTO{Kind: "group", Group: "management"})
	serving := func(p provider) bool {
		s := v.current()
		return s.Status == "serving" && s.AppliedServer != nil && *s.AppliedServer == p.ref.Lineage && observed(t, management) == p.ip
	}
	either := func() bool { return serving(a) || serving(b) }
	eventually(t, 45*time.Second, "group never served", either)
	if serving(b) {
		a, b = b, a
	}
	func() {
		for i, p := range []provider{a, b} {
			start := time.Now()
			labRun(t, page, "kill", p.ns)
			defer labRun(t, page, "start-server", p.ns)
			if i == 0 {
				eventually(t, 4*time.Minute, "no failover to "+b.ns, func() bool { return serving(b) })
				t.Logf("lost %s, reached service via %s after %s", p.ns, b.ns, time.Since(start).Round(time.Millisecond))
			} else {
				eventually(t, 4*time.Minute, "no WAN fallback", func() bool {
					s := v.current()
					return s.Status == "failed" && s.AppliedServer == nil && observed(t, management) == wan
				})
				t.Logf("lost %s too, reached service via WAN after %s", p.ns, time.Since(start).Round(time.Millisecond))
			}
		}
		defer interruptService(t, "inet")()
		if observed(t, management) != "" || observed(t, general) != wan {
			t.Fatal("expected only general HTTPS on WAN")
		}
		for _, ns := range []string{"lan", "wgsrv"} {
			if login(t, ns).current().Status != "failed" {
				t.Fatal("fresh session missed the outage")
			}
		}
		status := labRun(t, labnames.DataDir+"/current/sidegated", "status", "--data-dir", labnames.DataDir)
		if !strings.Contains(status, "slot gateway ") {
			t.Fatal("status omitted gateway")
		}
		t.Log("management unavailable on WAN too. Separate lab sessions and local status still worked.")
	}()
	start := time.Now()
	eventually(t, 5*time.Minute, "no recovery after both servers restarted", either)
	t.Logf("management traffic back through the group after %s", time.Since(start).Round(time.Millisecond))
}

func TestManagementRecovery(t *testing.T) {
	if os.Getenv("SIDEGATE_RECOVERY_LAB") != "1" {
		t.Skip("run lab/verify-recovery.sh")
	}
	host, _ := os.Hostname()
	if host != "lima-unifi-lab" || labRun(t, "systemctl", "show", "-p", "FragmentPath", "--value", "unifi-core") != "/run/systemd/system/unifi-core.service" {
		t.Fatal("need the isolated lab's stand-in OS service")
	}
	for _, addr := range []string{"11.0.0.80", "203.0.113.80"} {
		if !strings.Contains(labRun(t, "ip", "route", "get", addr), "via 192.168.100.1 dev eth4 table 201 ") {
			t.Fatal("missing lab route")
		}
	}
	v := login(t, "wgsrv")
	a := v.paste("alpha", "good", "srvA", "198.51.100.10")
	b := v.paste("beta", "bad", "srvB", "198.51.100.20")
	box := "ticked"
	input := daemon.GroupInputDTO{Name: "Management", Members: daemon.MembersDTO{
		Box:       &box,
		Sources:   daemon.AmongDTO[domain.SourceID]{Values: []domain.SourceID{}},
		Countries: daemon.AmongDTO[string]{Values: []string{}},
		Protocols: daemon.AmongDTO[string]{Values: []string{}},
	}, Ticked: []domain.LineageID{a.ref.Lineage, b.ref.Lineage}}
	v.call("PUT", "groups/management", input, "If-None-Match: *", nil)
	v.call("PUT", slotPath, map[string]any{"enabled": true, "exit": a.exit()}, "If-None-Match: *", nil)
	v.call("POST", "host/restart-os", nil, "", nil)
	eventually(t, 42*time.Second, "unifi-core did not take the service group", func() bool {
		var state daemon.View
		v.call("GET", "state", nil, "", &state)
		return state.Host.OSStatus == "active" && state.WAN == "up"
	})
	v.serving(a)
	v.compare(a, b)
	v.returned(a)
	v.expire(a, b)
	v = v.restart(a, b)
	v.failover(a, b)
	v.call("PUT", slotPath, map[string]bool{"enabled": false}, fmt.Sprintf("If-Match: \"%d\"", v.current().Version), nil)
}
