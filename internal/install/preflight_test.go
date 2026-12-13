package install

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// fakeConsole is a UniFi OS console that has everything sidegate needs; each test takes one thing away.
type fakeConsole struct {
	paths   map[string]bool
	tools   map[string]bool
	modinfo map[string]bool
	files   map[string]string
	machine string
	ipRule  error
	free    uint64
	auth    error
	group   error
	network error
	ran     []string
}

func newFakeConsole() *fakeConsole {
	return &fakeConsole{
		paths:   map[string]bool{"/run/systemd/system": true, "/sys/module/wireguard": true, "/data/unifi-core/config/http": true, "/data": true},
		tools:   map[string]bool{"ip": true, "iptables": true, "ip6tables": true},
		modinfo: map[string]bool{},
		files: map[string]string{
			"/proc/net/ip_tables_targets": "CT\nTPROXY\nCONNMARK\nMARK\nERROR\n",
			"/proc/net/ip_tables_matches": "owner\nmark\nconnmark\nmultiport\n",
		},
		machine: "aarch64\n",
		free:    4 << 30,
	}
}

func (f *fakeConsole) console() console {
	return console{
		goos: "linux", goarch: "arm64", dataDir: "/data/sidegate", hookDir: "/data/unifi-core/config/http", network: "https://127.0.0.1/proxy/network",
		proc: "/proc", sys: "/sys",
		exists: func(path string) bool { return f.paths[path] },
		lookPath: func(name string) error {
			if f.tools[name] {
				return nil
			}
			return errors.New("not found")
		},
		run: func(_ context.Context, name string, args ...string) (string, error) {
			f.ran = append(f.ran, strings.Join(append([]string{name}, args...), " "))
			switch name {
			case "uname":
				return f.machine, nil
			case "ip":
				return "0: from all lookup local\n", f.ipRule
			case "modinfo":
				if f.modinfo[args[0]] {
					return "filename: x.ko\n", nil
				}
				return "", errors.New("modinfo: not found")
			}
			return "", errors.New("unexpected " + name)
		},
		read: func(path string) ([]byte, error) {
			if text, ok := f.files[path]; ok {
				return []byte(text), nil
			}
			return nil, os.ErrNotExist
		},
		free:        func(string) (uint64, error) { return f.free, nil },
		authInclude: func(string) error { return f.auth },
		workerGroup: func(context.Context) (string, error) { return "www-data", f.group },
		reach:       func(context.Context, string) error { return f.network },
	}
}

func statuses(p Preflight) map[string]CheckStatus {
	out := map[string]CheckStatus{}
	for _, c := range p {
		out[c.Name] = c.Status
	}
	return out
}

func only(t *testing.T, p Preflight, want map[string]CheckStatus) {
	t.Helper()
	for _, c := range p {
		status, named := want[c.Name]
		if !named {
			status = CheckOK
		}
		if c.Status != status {
			t.Errorf("%s is %s (%s), want %s", c.Name, c.Status, c.Detail, status)
		}
	}
}

func TestPreflightPassesAConsoleWithEverything(t *testing.T) {
	f := newFakeConsole()
	report := f.console().check(t.Context())
	only(t, report, nil)
	if len(report) != 8 || report.Failed() != nil {
		t.Errorf("report %+v fails %v", report, report.Failed())
	}
	// Every extension was listed as loaded, so no modinfo ran, and nothing the preflight ran writes.
	for _, ran := range f.ran {
		if ran != "uname -m" && ran != "ip rule list" {
			t.Errorf("the preflight ran %q", ran)
		}
	}
}

// An extension neither listed nor loaded is still there when modinfo finds its module.
func TestPreflightNetfilterTakesALoadableModule(t *testing.T) {
	f := newFakeConsole()
	f.files["/proc/net/ip_tables_targets"] = "CT\nCONNMARK\n"
	f.modinfo["xt_TPROXY"] = true
	only(t, f.console().check(t.Context()), nil)
	f.modinfo["xt_TPROXY"] = false
	f.paths["/sys/module/xt_TPROXY"] = true
	only(t, f.console().check(t.Context()), nil)
}

func TestPreflightFailsWithoutTPROXY(t *testing.T) {
	f := newFakeConsole()
	f.files["/proc/net/ip_tables_targets"] = "CT\nCONNMARK\n"
	report := f.console().check(t.Context())
	only(t, report, map[string]CheckStatus{"Netfilter": CheckFail})
	if !slices.Equal(report.Failed(), []string{"Netfilter"}) {
		t.Errorf("failed %v", report.Failed())
	}
	if got := report[4].Detail; got != "missing xt_TPROXY" {
		t.Errorf("the detail says %q", got)
	}
	f.tools["ip6tables"] = false
	if got := f.console().check(t.Context())[4].Detail; got != "no ip6tables" {
		t.Errorf("without ip6tables the detail says %q", got)
	}
}

func TestPreflightFailsWithoutWireGuard(t *testing.T) {
	f := newFakeConsole()
	delete(f.paths, "/sys/module/wireguard")
	only(t, f.console().check(t.Context()), map[string]CheckStatus{"WireGuard": CheckFail})
	f.modinfo["wireguard"] = true
	only(t, f.console().check(t.Context()), nil)
}

func TestPreflightFailsWithoutUniFiLogin(t *testing.T) {
	f := newFakeConsole()
	f.auth = errors.New("the network file in /data/unifi-core/config/http has 0 auth includes, want 1")
	report := f.console().check(t.Context())
	only(t, report, map[string]CheckStatus{"UniFi OS nginx": CheckFail})
	if report[5].Hint != f.auth.Error() {
		t.Errorf("the hint says %q", report[5].Hint)
	}
	f.auth = nil
	delete(f.paths, "/data/unifi-core/config/http")
	only(t, f.console().check(t.Context()), map[string]CheckStatus{"UniFi OS nginx": CheckFail})
}

func TestPreflightFailsEachHardRequirement(t *testing.T) {
	for name, take := range map[string]func(*fakeConsole, *console){
		"Linux arm64":    func(_ *fakeConsole, c *console) { c.goarch = "amd64" },
		"systemd":        func(f *fakeConsole, _ *console) { delete(f.paths, "/run/systemd/system") },
		"Policy routing": func(f *fakeConsole, _ *console) { f.ipRule = errors.New("RTNETLINK answers: Operation not supported") },
		"Disk space":     func(f *fakeConsole, _ *console) { f.free = 100 << 20 },
	} {
		f := newFakeConsole()
		c := f.console()
		take(f, &c)
		only(t, c.check(t.Context()), map[string]CheckStatus{name: CheckFail})
	}
	f := newFakeConsole()
	f.machine = "armv7l\n"
	only(t, f.console().check(t.Context()), map[string]CheckStatus{"Linux arm64": CheckFail})
}

// A console whose UniFi Network doesn't answer is warned about, and still passes.
func TestPreflightWarnsWithoutUniFiNetwork(t *testing.T) {
	f := newFakeConsole()
	f.network = errors.New("answered HTTP 404")
	report := f.console().check(t.Context())
	only(t, report, map[string]CheckStatus{"UniFi Network": CheckWarn})
	if report.Failed() != nil {
		t.Errorf("a warning fails %v", report.Failed())
	}
}

func TestReachNetworkRecognizesUniFiNetwork(t *testing.T) {
	cases := []struct {
		name        string
		status      int
		contentType string
		wantErr     bool
	}{
		{"401 json", http.StatusUnauthorized, "application/json", false},
		{"403 json", http.StatusForbidden, "application/json", false},
		{"200 json", http.StatusOK, "application/json", false},
		{"200 html portal fallback", http.StatusOK, "text/html; charset=utf-8", true},
		{"404", http.StatusNotFound, "text/plain", true},
		{"502", http.StatusBadGateway, "text/plain", true},
	}
	for _, tc := range cases {
		server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/proxy/network/integration/v1/sites" {
				http.NotFound(w, r)
				return
			}
			w.Header().Set("Content-Type", tc.contentType)
			w.WriteHeader(tc.status)
		}))
		err := reachNetwork(t.Context(), server.URL+"/proxy/network")
		server.Close()
		if (err != nil) != tc.wantErr {
			t.Errorf("%s: %v", tc.name, err)
		}
	}
	if err := reachNetwork(t.Context(), "https://127.0.0.1:1/proxy/network"); err == nil || strings.Contains(err.Error(), "proxy/network") {
		t.Errorf("a closed port says %v, without the URL", err)
	}
}

func TestPreflightPrintsAChecklist(t *testing.T) {
	f := newFakeConsole()
	f.files["/proc/net/ip_tables_matches"] = "mark\n"
	f.network = errors.New("answered HTTP 404")
	var out bytes.Buffer
	f.console().check(t.Context()).Print(&out)
	want := `Preflight:
  [ok]   Linux arm64     linux/arm64 (aarch64)
  [ok]   systemd         running
  [ok]   Policy routing  ip rule list answers
  [ok]   WireGuard       kernel module loaded
  [FAIL] Netfilter       missing xt_owner
                         hint: the kernel lacks iptables extensions the routing rules use
  [ok]   UniFi OS nginx  hook dir, auth.conf, workers in group www-data
  [ok]   Disk space      4096.0 MiB free on /data
  [warn] UniFi Network   https://127.0.0.1/proxy/network: answered HTTP 404
                         hint: without UniFi Network on this console, as on a Protect-only NVR, sidegate manages no VPN Clients
This console lacks what sidegate needs: Netfilter.
`
	if out.String() != want {
		t.Errorf("printed:\n%s\nwant:\n%s", out.String(), want)
	}
}

func TestInstallPreflightSkipsNginxTSoBrokenHookCanHeal(t *testing.T) {
	f := newFakeConsole()
	f.group = errors.New("nginx -T refused leftover hook")
	c := f.console()
	c.workerGroup = nil
	only(t, c.check(t.Context()), nil)
}

// Install runs the preflight before it plans, and a console lacking a hard requirement is refused with nothing written; a
// warning alone plans on.
func TestInstallRefusesAConsoleThatFailsThePreflight(t *testing.T) {
	r := newInstallRig(t)
	request := r.request(Install, r.release("one"))
	before, _ := os.ReadDir(r.data)
	failing := newFakeConsole()
	failing.files["/proc/net/ip_tables_targets"] = ""
	request.preflight = func(ctx context.Context) Preflight { return failing.console().check(ctx) }
	var out bytes.Buffer
	request.Out = &out
	if _, err := PlanLifecycle(t.Context(), request); err == nil || !strings.Contains(err.Error(), "lacks Netfilter") {
		t.Fatalf("install over a failing preflight: %v", err)
	}
	if !strings.Contains(out.String(), "[FAIL] Netfilter") {
		t.Errorf("install printed:\n%s", out.String())
	}
	if err := RunLifecycle(t.Context(), request); err == nil {
		t.Fatal("RunLifecycle applied over a failing preflight")
	}
	if after, _ := os.ReadDir(r.data); len(after) != len(before) {
		t.Errorf("a refused install left %d entries in the data dir, was %d", len(after), len(before))
	}
	if _, err := os.Stat(filepath.Join(r.units, daemonUnitName)); err == nil {
		t.Error("a refused install wrote its unit")
	}
	if calls, _ := os.ReadFile(r.calls); len(calls) != 0 {
		t.Errorf("a refused install ran:\n%s", calls)
	}
	warned := newFakeConsole()
	warned.network = errors.New("answered HTTP 404")
	request.preflight = func(ctx context.Context) Preflight { return warned.console().check(ctx) }
	out.Reset()
	if _, err := PlanLifecycle(t.Context(), request); err != nil {
		t.Fatalf("install over a warning: %v", err)
	}
	if !strings.Contains(out.String(), "[warn] UniFi Network") {
		t.Errorf("install printed:\n%s", out.String())
	}
}

// Only install probes: an upgrade is of a console that already ran sidegate.
func TestOnlyInstallRunsThePreflight(t *testing.T) {
	r := newInstallRig(t)
	ran := 0
	for _, action := range []Action{Uninstall, Recover} {
		request := r.request(action, "")
		request.preflight = func(context.Context) Preflight { ran++; return nil }
		PlanLifecycle(t.Context(), request)
	}
	if ran != 0 {
		t.Errorf("%d lifecycle plans other than install ran the preflight", ran)
	}
}
