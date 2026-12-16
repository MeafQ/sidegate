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

	"sidegate/internal/hostcap"
	"sidegate/internal/netdiag"
)

// fakeConsole is a UniFi OS console that has everything sidegate needs; each test takes one thing away.
type fakeConsole struct {
	paths   map[string]bool
	tools   map[string]bool
	units   map[string]string
	chains  string
	caps    hostcap.Report
	machine string
	free    uint64
	auth    error
	group   error
	network error
	reached bool
	ran     []string
}

func newFakeConsole() *fakeConsole {
	caps := hostcap.AllSupported()
	caps.Kernel, caps.IPTablesBackend = "5.4.0-216-generic", "legacy"
	return &fakeConsole{
		paths:   map[string]bool{"/run/systemd/system": true, "/data/unifi-core/config/http": true, "/data": true},
		tools:   map[string]bool{"timeout": true},
		units:   map[string]string{"udapi-server.service": "loaded", "unifi.service": "loaded"},
		caps:    caps,
		machine: "aarch64\n",
		free:    4 << 30,
	}
}

func (f *fakeConsole) console() console {
	return console{
		goos: "linux", goarch: "arm64", dataDir: "/data/sidegate", hookDir: "/data/unifi-core/config/http", network: "https://127.0.0.1/proxy/network",
		probe:  func(context.Context) hostcap.Report { return f.caps },
		exists: func(path string) bool { return f.paths[path] },
		lookPath: func(name string) error {
			if f.tools[name] {
				return nil
			}
			return errors.New("not found")
		},
		run: func(_ context.Context, name string, args ...string) (string, error) {
			f.ran = append(f.ran, strings.Join(append([]string{name}, args...), " "))
			switch {
			case name == "uname" && slices.Equal(args, []string{"-m"}):
				return f.machine, nil
			case name == "systemctl" && len(args) == 5 && slices.Equal(args[:4], []string{"show", "-p", "LoadState", "--value"}):
				return f.units[args[4]] + "\n", nil
			case name == "iptables-save" && len(args) == 0:
				return f.chains, nil
			}
			return "", errors.New("unexpected " + name)
		},
		free:        func(string) (uint64, error) { return f.free, nil },
		authInclude: func(string) error { return f.auth },
		workerGroup: func(context.Context) (string, error) { return "www-data", f.group },
		reach:       func(context.Context, string) error { f.reached = true; return f.network },
		dumpTCP:     func(context.Context, []uint8) ([]netdiag.TCPSocket, error) { return nil, nil },
	}
}

func statuses(p Preflight) map[string]CheckStatus {
	out := map[string]CheckStatus{}
	for _, c := range p {
		out[c.Name] = c.Status
	}
	return out
}

func detailOf(p Preflight, name string) string {
	for _, c := range p {
		if c.Name == name {
			return c.Detail
		}
	}
	return ""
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
	if len(report) != 13 || statuses(report)["INET_DIAG"] != CheckOK || report.Failed() != nil {
		t.Errorf("report %+v fails %v", report, report.Failed())
	}
	if !f.reached || slices.Contains(f.ran, "iptables-save") {
		t.Errorf("reach=%t checks=%v", f.reached, f.ran)
	}
}

// Missing TPROXY disables Network, VPN Client, and UniFi OS as soft warnings, but still lets
// Proxy and Port forward install cleanly.
func TestPreflightWarnsWithoutTPROXYAndStillInstalls(t *testing.T) {
	f := newFakeConsole()
	lack := hostcap.Feature{Missing: []string{"xt_TPROXY"}}
	f.caps.Network, f.caps.VPNClient, f.caps.Gateway = lack, lack, lack
	report := f.console().check(t.Context())
	only(t, report, map[string]CheckStatus{
		"Network":    CheckWarn,
		"VPN Client": CheckWarn,
		"UniFi OS":   CheckWarn,
	})
	if report.Failed() != nil {
		t.Fatalf("missing TPROXY should not block install, got failed %v", report.Failed())
	}
	if got := detailOf(report, "Network"); got != "missing xt_TPROXY" {
		t.Errorf("Network detail = %q", got)
	}
}

func TestPreflightRequiresSharedCapabilities(t *testing.T) {
	for _, tc := range []struct {
		name, reason, detail string
		indeterminate        bool
	}{
		{"Netfilter", "iptables-restore", "missing iptables-restore", false},
		{"Netfilter", "ip6tables filter/mark/addrtype/REJECT", "missing ip6tables filter/mark/addrtype/REJECT", false},
		{"Netfilter", "unshare -n: operation not permitted", "could not probe (unshare -n: operation not permitted)", true},
		{"Policy routing", "ip", "no ip command", false},
		{"Policy routing", "ip -N rule", "ip -N rule show failed", false},
		{"Policy routing", "ip -N rule show: timeout", "could not probe (ip -N rule show: timeout)", true},
	} {
		f := newFakeConsole()
		cap := hostcap.Feature{Indeterminate: tc.indeterminate, Missing: []string{tc.reason}}
		if tc.name == "Netfilter" {
			f.caps.Base = cap
		} else {
			f.caps.PolicyRouting = cap
		}
		report := f.console().check(t.Context())
		if !slices.Equal(report.Failed(), []string{tc.name}) || detailOf(report, tc.name) != tc.detail {
			t.Errorf("%s: %+v", tc.reason, report)
		}
	}
}

func TestPreflightOptionalProbeUnavailable(t *testing.T) {
	f := newFakeConsole()
	unknown := hostcap.Feature{Indeterminate: true, Missing: []string{"timeout"}}
	f.caps.Network, f.caps.VPNClient, f.caps.Gateway = unknown, unknown, unknown
	report := f.console().check(t.Context())
	only(t, report, map[string]CheckStatus{"Network": CheckWarn, "VPN Client": CheckWarn, "UniFi OS": CheckWarn})
	for _, check := range report {
		if check.Status == CheckWarn && (check.Detail != "could not probe (timeout)" || strings.Contains(check.Hint, "disabled")) {
			t.Errorf("indeterminate: %+v", check)
		}
	}
}

func TestPreflightTCPDiagnosticsAreOptional(t *testing.T) {
	c := newFakeConsole().console()
	calls := 0
	c.dumpTCP = func(ctx context.Context, families []uint8) ([]netdiag.TCPSocket, error) {
		calls++
		if !slices.Equal(families, []uint8{netdiag.AFInet, netdiag.AFInet6}) {
			t.Fatalf("unexpected families %v", families)
		}
		return nil, netdiag.ErrUnsupported
	}
	report := c.check(t.Context())
	var out bytes.Buffer
	report.Print(&out)
	if calls != 1 || report.Failed() != nil || statuses(report)["INET_DIAG"] != CheckWarn ||
		!strings.Contains(out.String(), "routing still works without passive TCP stall signals and transparent TCP open-flow counts") {
		t.Fatalf("calls %d, report %s", calls, out.String())
	}
}

func TestPreflightWarnsWithoutWireGuardOnlyForVPNClient(t *testing.T) {
	f := newFakeConsole()
	f.caps.VPNClient = hostcap.Feature{Missing: []string{"wireguard"}}
	only(t, f.console().check(t.Context()), map[string]CheckStatus{"VPN Client": CheckWarn})
}

func TestPreflightFailsWithoutUniFiLogin(t *testing.T) {
	f := newFakeConsole()
	f.auth = errors.New("the network file in /data/unifi-core/config/http has 0 auth includes, want 1")
	report := f.console().check(t.Context())
	only(t, report, map[string]CheckStatus{"UniFi OS nginx": CheckFail})
	if report[4].Hint != f.auth.Error() {
		t.Errorf("the hint says %q", report[4].Hint)
	}
	f.auth = nil
	delete(f.paths, "/data/unifi-core/config/http")
	only(t, f.console().check(t.Context()), map[string]CheckStatus{"UniFi OS nginx": CheckFail})
}

func TestPreflightFailsEachHardRequirement(t *testing.T) {
	for name, take := range map[string]func(*fakeConsole, *console){
		"Linux arm64": func(_ *fakeConsole, c *console) { c.goarch = "amd64" },
		"timeout":     func(f *fakeConsole, _ *console) { delete(f.tools, "timeout") },
		"systemd":     func(f *fakeConsole, _ *console) { delete(f.paths, "/run/systemd/system") },
		"Policy routing": func(f *fakeConsole, _ *console) {
			f.caps.PolicyRouting = hostcap.Feature{Missing: []string{"ip -N rule"}}
		},
		"Disk space": func(f *fakeConsole, _ *console) { f.free = 100 << 20 },
	} {
		f := newFakeConsole()
		c := f.console()
		take(f, &c)
		report := c.check(t.Context())
		if !slices.Equal(report.Failed(), []string{name}) {
			t.Errorf("%s: failed = %v", name, report.Failed())
		}
	}
	f := newFakeConsole()
	f.machine = "armv7l\n"
	only(t, f.console().check(t.Context()), map[string]CheckStatus{"Linux arm64": CheckFail})
}

func TestPreflightRequiresIntegratedGateway(t *testing.T) {
	for _, tc := range []struct {
		name, gateway, network, chains string
		failed                         []string
	}{
		{"Cloud Key", "not-found", "loaded", "-A INPUT -j UBIOS_OTHER\n", []string{"UniFi Gateway"}},
		{"UNVR", "not-found", "not-found", "", []string{"UniFi Gateway", "UniFi Network"}},
		{"standalone UXG", "loaded", "not-found", "", []string{"UniFi Network"}},
		{"gateway with UBIOS chains", "not-found", "loaded", "*filter\n:UBIOS_INPUT - [0:0]\nCOMMIT\n", nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFakeConsole()
			f.units["udapi-server.service"], f.units["unifi.service"], f.chains = tc.gateway, tc.network, tc.chains
			report := f.console().check(t.Context())
			if !slices.Equal(report.Failed(), tc.failed) || f.reached != (tc.network == "loaded") {
				t.Fatalf("reach=%t checks=%+v", f.reached, report)
			}
		})
	}
}

func TestPreflightWarnsWhileInstalledNetworkStarts(t *testing.T) {
	f := newFakeConsole()
	f.network = errors.New("answered HTTP 502")
	report := f.console().check(t.Context())
	only(t, report, map[string]CheckStatus{"UniFi Network": CheckWarn})
	if report.Failed() != nil || detailOf(report, "UniFi Network") != "installed, API not answering yet: answered HTTP 502" {
		t.Errorf("report=%+v", report)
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
	f.caps.VPNClient = hostcap.Feature{Missing: []string{"xt_owner"}}
	f.caps.Gateway = f.caps.VPNClient
	f.network = errors.New("answered HTTP 404")
	var out bytes.Buffer
	f.console().check(t.Context()).Print(&out)
	want := `Preflight:
  [ok]   Linux arm64     linux/arm64 (aarch64, 5.4.0-216-generic)
  [ok]   systemd         running
  [ok]   Policy routing  ip -N rule show answers
  [ok]   Netfilter       iptables (legacy) and ip6tables with save/restore, filter, mark, addrtype, REJECT
  [ok]   UniFi OS nginx  hook dir, auth.conf, workers in group www-data
  [ok]   Disk space      4096.0 MiB free on /data
  [ok]   timeout         command available
  [ok]   UniFi Gateway   udapi-server.service loaded
  [warn] UniFi Network   installed, API not answering yet: answered HTTP 404
  [ok]   Network         ipset, TPROXY, conntrack
  [warn] VPN Client      missing xt_owner
                         hint: VPN Client connections will be disabled.
  [warn] UniFi OS        missing xt_owner
                         hint: The UniFi OS exit will be disabled.
  [ok]   INET_DIAG       TCP socket dumps work for IPv4 and IPv6
This console has what sidegate needs.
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
	failing.caps.Base = hostcap.Feature{Missing: []string{"iptables"}}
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
	warned.caps.VPNClient = hostcap.Feature{Missing: []string{"wireguard"}}
	request.preflight = func(ctx context.Context) Preflight { return warned.console().check(ctx) }
	out.Reset()
	if _, err := PlanLifecycle(t.Context(), request); err != nil {
		t.Fatalf("install over a warning: %v", err)
	}
	if !strings.Contains(out.String(), "[warn] UniFi Network") || !strings.Contains(out.String(), "[warn] VPN Client") {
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
