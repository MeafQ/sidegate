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

	"sidegate/internal/netdiag"
)

// fakeConsole is a UniFi OS console that has everything sidegate needs; each test takes one thing away.
type fakeConsole struct {
	paths      map[string]bool
	tools      map[string]bool
	modinfo    map[string]bool
	files      map[string]string
	machine    string
	kernel     string
	iptVersion string
	ipRule     error
	free       uint64
	auth       error
	group      error
	network    error
	conntrack  error
	ran        []string
}

func newFakeConsole() *fakeConsole {
	return &fakeConsole{
		paths: map[string]bool{
			"/run/systemd/system":              true,
			"/sys/module/wireguard":            true,
			"/sys/module/ip_set_hash_net":      true,
			"/sys/module/nf_conntrack_netlink": true,
			"/data/unifi-core/config/http":     true,
			"/data":                            true,
		},
		tools: map[string]bool{
			"ip": true, "wg": true, "ipset": true, "timeout": true,
			"iptables": true, "iptables-save": true, "iptables-restore": true,
			"ip6tables": true, "ip6tables-save": true, "ip6tables-restore": true,
		},
		modinfo: map[string]bool{},
		files: map[string]string{
			"/proc/net/ip_tables_names":    "raw\nmangle\nfilter\nnat\n",
			"/proc/net/ip_tables_targets":  "REJECT\nCT\nTPROXY\nCONNMARK\nREDIRECT\nMARK\nERROR\n",
			"/proc/net/ip_tables_matches":  "owner\nmark\nconnmark\nmultiport\nconntrack\naddrtype\niprange\nset\n",
			"/proc/net/ip6_tables_names":   "mangle\nfilter\nnat\n",
			"/proc/net/ip6_tables_targets": "REJECT\nERROR\n",
			"/proc/net/ip6_tables_matches": "mark\n",
		},
		machine:    "aarch64\n",
		kernel:     "5.4.0-216-generic\n",
		iptVersion: "iptables v1.8.4 (legacy)\n",
		free:       4 << 30,
		conntrack:  errors.New("not supported"),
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
				if len(args) == 1 && args[0] == "-r" {
					return f.kernel, nil
				}
				return f.machine, nil
			case "ip":
				return "0: from all lookup local\n", f.ipRule
			case "iptables":
				if len(args) == 1 && args[0] == "--version" {
					return f.iptVersion, nil
				}
			case "modinfo":
				if len(args) == 1 && f.modinfo[args[0]] {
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
		free:          func(string) (uint64, error) { return f.free, nil },
		authInclude:   func(string) error { return f.auth },
		workerGroup:   func(context.Context) (string, error) { return "www-data", f.group },
		reach:         func(context.Context, string) error { return f.network },
		dumpTCP:       func(context.Context, []uint8) ([]netdiag.TCPSocket, error) { return nil, nil },
		dumpConntrack: func() error { return f.conntrack },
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
	if len(report) != 12 || statuses(report)["INET_DIAG"] != CheckOK || report.Failed() != nil {
		t.Errorf("report %+v fails %v", report, report.Failed())
	}
	// Every extension was listed as loaded, so no modinfo ran, and nothing the preflight ran writes.
	for _, ran := range f.ran {
		if ran != "uname -r" && ran != "uname -m" && ran != "ip rule list" && ran != "iptables --version" {
			t.Errorf("the preflight ran %q", ran)
		}
	}
}

// An extension neither listed nor loaded is still there when modinfo finds its module.
func TestPreflightNetfilterTakesALoadableModule(t *testing.T) {
	f := newFakeConsole()
	f.files["/proc/net/ip_tables_targets"] = "CT\nCONNMARK\nREJECT\nREDIRECT\n"
	f.modinfo["xt_TPROXY"] = true
	only(t, f.console().check(t.Context()), nil)
	f.modinfo["xt_TPROXY"] = false
	f.paths["/sys/module/xt_TPROXY"] = true
	only(t, f.console().check(t.Context()), nil)
}

// Missing TPROXY disables Network, VPN Client, and UniFi OS as soft warnings, but still lets
// Proxy and Port forward install cleanly.
func TestPreflightWarnsWithoutTPROXYAndStillInstalls(t *testing.T) {
	f := newFakeConsole()
	f.files["/proc/net/ip_tables_targets"] = "CT\nCONNMARK\nREJECT\nREDIRECT\n"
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

func TestPreflightRequiresBaseRuntimeTools(t *testing.T) {
	for tool, name := range map[string]string{
		"timeout":  "timeout",
		"iptables": "Netfilter", "iptables-save": "Netfilter", "iptables-restore": "Netfilter",
		"ip6tables": "Netfilter", "ip6tables-save": "Netfilter", "ip6tables-restore": "Netfilter",
	} {
		t.Run(tool, func(t *testing.T) {
			f := newFakeConsole()
			delete(f.tools, tool)
			report := f.console().check(t.Context())
			if !slices.Equal(report.Failed(), []string{name}) || !strings.Contains(detailOf(report, name), tool) {
				t.Fatalf("missing %s: %+v", tool, report)
			}
		})
	}
}

func TestPreflightRequiresBaseNetfilterExtensions(t *testing.T) {
	for _, tc := range []struct{ path, name, module string }{
		{"/proc/net/ip_tables_names", "filter", "iptable_filter"},
		{"/proc/net/ip6_tables_names", "filter", "ip6table_filter"},
		{"/proc/net/ip_tables_targets", "REJECT", "ipt_REJECT"},
		{"/proc/net/ip6_tables_targets", "REJECT", "ip6t_REJECT"},
		{"/proc/net/ip_tables_matches", "mark", "xt_mark"},
		{"/proc/net/ip_tables_matches", "addrtype", "xt_addrtype"},
	} {
		t.Run(tc.module, func(t *testing.T) {
			f := newFakeConsole()
			lines := slices.DeleteFunc(strings.Fields(f.files[tc.path]), func(s string) bool { return s == tc.name })
			f.files[tc.path] = strings.Join(lines, "\n") + "\n"
			report := f.console().check(t.Context())
			if !slices.Equal(report.Failed(), []string{"Netfilter"}) || detailOf(report, "Netfilter") != "missing "+tc.module {
				t.Fatalf("missing %s: %+v", tc.module, report)
			}
			f.modinfo[tc.module] = true
			only(t, f.console().check(t.Context()), nil)
			delete(f.modinfo, tc.module)
			f.paths["/sys/module/"+tc.module] = true
			only(t, f.console().check(t.Context()), nil)
		})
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
	delete(f.paths, "/sys/module/wireguard")
	report := f.console().check(t.Context())
	only(t, report, map[string]CheckStatus{"VPN Client": CheckWarn})
	if report.Failed() != nil {
		t.Fatalf("missing wireguard should warn, not fail: %v", report.Failed())
	}
	f.modinfo["wireguard"] = true
	only(t, f.console().check(t.Context()), nil)
}

func TestPreflightWarnsWithoutIPv6NAT(t *testing.T) {
	f := newFakeConsole()
	f.files["/proc/net/ip6_tables_names"] = "filter\n"
	report := f.console().check(t.Context())
	only(t, report, map[string]CheckStatus{"Network": CheckWarn})
	if report.Failed() != nil || !strings.Contains(detailOf(report, "Network"), "ip6table_nat") {
		t.Fatalf("without ip6table_nat: %+v", report)
	}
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
		"Linux arm64":    func(_ *fakeConsole, c *console) { c.goarch = "amd64" },
		"systemd":        func(f *fakeConsole, _ *console) { delete(f.paths, "/run/systemd/system") },
		"Policy routing": func(f *fakeConsole, _ *console) { f.ipRule = errors.New("RTNETLINK answers: Operation not supported") },
		"Disk space":     func(f *fakeConsole, _ *console) { f.free = 100 << 20 },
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
	f.files["/proc/net/ip_tables_matches"] = "mark\nconnmark\nconntrack\naddrtype\nmultiport\niprange\nset\n"
	f.network = errors.New("answered HTTP 404")
	var out bytes.Buffer
	f.console().check(t.Context()).Print(&out)
	want := `Preflight:
  [ok]   Linux arm64     linux/arm64 (aarch64, 5.4.0-216-generic)
  [ok]   systemd         running
  [ok]   Policy routing  ip rule list answers
  [ok]   Netfilter       iptables (legacy) and ip6tables with save/restore, filter, mark, addrtype, REJECT
  [ok]   UniFi OS nginx  hook dir, auth.conf, workers in group www-data
  [ok]   Disk space      4096.0 MiB free on /data
  [ok]   timeout         command available
  [ok]   Network         ipset, TPROXY, conntrack, IPv6 NAT
  [warn] VPN Client      missing xt_owner
                         hint: Proxy and Port forward still work; VPN Client connections will be disabled
  [warn] UniFi OS        missing xt_owner
                         hint: Proxy and Port forward still work; UniFi OS exit will be disabled
  [warn] UniFi Network   https://127.0.0.1/proxy/network: answered HTTP 404
                         hint: without UniFi Network on this console, as on a Protect-only NVR, sidegate manages no VPN Clients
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
	delete(warned.paths, "/sys/module/wireguard")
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
