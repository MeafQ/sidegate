package install

import (
	"cmp"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"time"

	"sidegate/internal/daemon"
	"sidegate/internal/netdiag"
)

// CheckStatus is how one preflight check came out. A hard requirement is ok or fail, and a soft one ok or warn.
type CheckStatus string

const (
	CheckOK   CheckStatus = "ok"
	CheckWarn CheckStatus = "warn"
	CheckFail CheckStatus = "fail"
)

// CheckResult is one capability the console has or lacks: what was found, and on a warn or fail what to do.
type CheckResult struct {
	Name   string
	Status CheckStatus
	Detail string
	Hint   string
}

// Preflight is every check, hard requirements first. It reads the console and changes nothing.
type Preflight []CheckResult

// Failed names the hard requirements the console lacks.
func (p Preflight) Failed() []string {
	var names []string
	for _, c := range p {
		if c.Status == CheckFail {
			names = append(names, c.Name)
		}
	}
	return names
}

var checkTags = map[CheckStatus]string{CheckOK: "[ok]", CheckWarn: "[warn]", CheckFail: "[FAIL]"}

// Print writes one line per check, its hint under a warn or fail, and the verdict.
func (p Preflight) Print(out io.Writer) {
	width := 0
	for _, c := range p {
		width = max(width, len(c.Name))
	}
	fmt.Fprintln(out, "Preflight:")
	for _, c := range p {
		fmt.Fprintf(out, "  %-6s %-*s  %s\n", checkTags[c.Status], width, c.Name, c.Detail)
		if c.Status != CheckOK && c.Hint != "" {
			fmt.Fprintf(out, "  %-6s %-*s  hint: %s\n", "", width, "", c.Hint)
		}
	}
	switch failed := p.Failed(); {
	case len(failed) > 0:
		fmt.Fprintf(out, "This console lacks what sidegate needs: %s.\n", strings.Join(failed, ", "))
	default:
		fmt.Fprintln(out, "This console has what sidegate needs.")
	}
}

// installRoom is the least /data must have free for an install: a release's daemon and core, the databases as they grow, and
// the second release an update stages beside the first.
const installRoom = 256 << 20

// netfilterNeeds lists the tables and extensions by their /proc/net names and loadable modules.
var netfilterNeeds = []struct {
	name, list, module string
}{
	{"raw", "ip_tables_names", "iptable_raw"},
	{"TPROXY", "ip_tables_targets", "xt_TPROXY"},
	{"CONNMARK", "ip_tables_targets", "xt_connmark"},
	{"CT", "ip_tables_targets", "xt_CT"},
	{"REJECT", "ip_tables_targets", "ipt_REJECT"},
	{"mark", "ip_tables_matches", "xt_mark"},
	{"owner", "ip_tables_matches", "xt_owner"},
	{"conntrack", "ip_tables_matches", "xt_conntrack"},
	{"addrtype", "ip_tables_matches", "xt_addrtype"},
	{"multiport", "ip_tables_matches", "xt_multiport"},
}

// console is what a preflight reads the console through, each read-only. A test fakes every one.
type console struct {
	goos, goarch string
	dataDir      string
	hookDir      string
	network      string // UniFi Network's local endpoint, as bootstrap.json names it.
	proc, sys    string
	exists       func(path string) bool
	lookPath     func(name string) error
	run          func(ctx context.Context, name string, args ...string) (string, error)
	read         func(path string) ([]byte, error)
	free         func(path string) (uint64, error)
	authInclude  func(hookDir string) error
	workerGroup  func(ctx context.Context) (string, error) // nil during install: planInstall runs nginx -T after healing any leftover hook
	reach        func(ctx context.Context, url string) error
	dumpTCP      func(context.Context, []uint8) ([]netdiag.TCPSocket, error)
}

func liveConsole(dataDir, hookDir, network string) console {
	return console{
		goos: runtime.GOOS, goarch: runtime.GOARCH, dataDir: dataDir, hookDir: hookDir, network: network, proc: "/proc", sys: "/sys",
		exists:   func(path string) bool { _, err := os.Stat(path); return err == nil },
		lookPath: func(name string) error { _, err := exec.LookPath(name); return err },
		run:      daemon.RunTool,
		read:     os.ReadFile,
		free:     freeSpace,
		authInclude: func(hookDir string) error {
			_, err := daemon.ReadAuthInclude(hookDir)
			return err
		},
		workerGroup: nginxWorkerGroup,
		reach:       reachNetwork,
		dumpTCP:     netdiag.DumpLiveTCP,
	}
}

// CheckConsole is sidegated check: the preflight with the hook dir and UniFi Network endpoint bootstrap.json names, or their
// defaults before an install.
func CheckConsole(ctx context.Context, dataDir string) (Preflight, error) {
	b, err := daemon.LoadBootstrap(dataDir)
	if err != nil {
		return nil, err
	}
	return liveConsole(dataDir, cmp.Or(b.NginxHookDir, defaultHookDir), b.NetworkEndpoint).check(ctx), nil
}

// installPreflight is the check install runs before it plans, against the hook dir it writes to. A bootstrap.json it can't
// read is install's to rewrite, and its step says so, so here it only means the default endpoint. workerGroup is nil here
// because a killed earlier install may have left a hook nginx refuses, which planInstall's own step heals before nginx -T.
func installPreflight(dataDir, hookDir string) func(context.Context) Preflight {
	return func(ctx context.Context) Preflight {
		network := daemon.DefaultNetworkEndpoint
		if b, err := daemon.LoadBootstrap(dataDir); err == nil {
			network = b.NetworkEndpoint
		}
		c := liveConsole(dataDir, hookDir, network)
		c.workerGroup = nil
		return c.check(ctx)
	}
}

func (c console) check(ctx context.Context) Preflight {
	return Preflight{
		c.platform(ctx), c.systemd(), c.policyRouting(ctx), c.wireguard(ctx), c.netfilter(ctx), c.nginx(ctx), c.disk(), c.timeout(),
		c.unifiNetwork(ctx), c.tcpDiagnostics(ctx),
	}
}

func passed(name, detail string) CheckResult {
	return CheckResult{Name: name, Status: CheckOK, Detail: detail}
}
func lacks(name, detail, hint string) CheckResult {
	return CheckResult{Name: name, Status: CheckFail, Detail: detail, Hint: hint}
}

func (c console) platform(ctx context.Context) CheckResult {
	const name = "Linux arm64"
	if c.goos != "linux" || c.goarch != "arm64" {
		return lacks(name, fmt.Sprintf("%s/%s", c.goos, c.goarch), "sidegate runs on a UniFi OS console's arm64 Linux")
	}
	out, err := c.run(ctx, "uname", "-m")
	machine := strings.TrimSpace(out)
	if err != nil || machine != "aarch64" {
		return lacks(name, fmt.Sprintf("uname -m says %q", machine), "the kernel must be aarch64")
	}
	return passed(name, "linux/arm64 (aarch64)")
}

func (c console) systemd() CheckResult {
	const name, booted = "systemd", "/run/systemd/system"
	if !c.exists(booted) {
		return lacks(name, booted+" is missing", "sidegate's daemon and core run as systemd units")
	}
	return passed(name, "running")
}

func (c console) policyRouting(ctx context.Context) CheckResult {
	const name = "Policy routing"
	if err := c.lookPath("ip"); err != nil {
		return lacks(name, "no ip command", "install iproute2's ip")
	}
	if _, err := c.run(ctx, "ip", "rule", "list"); err != nil {
		return lacks(name, "ip rule list failed", "the kernel needs policy routing (CONFIG_IP_MULTIPLE_TABLES)")
	}
	return passed(name, "ip rule list answers")
}

func (c console) wireguard(ctx context.Context) CheckResult {
	const name = "WireGuard"
	if c.lookPath("wg") != nil {
		return lacks(name, "no wg command", "install wireguard-tools to configure the VPN Client links")
	}
	if c.exists(filepath.Join(c.sys, "module", "wireguard")) {
		return passed(name, "wg, kernel module loaded")
	}
	if _, err := c.run(ctx, "modinfo", "wireguard"); err == nil {
		return passed(name, "wg, kernel module available")
	}
	return lacks(name, "no wireguard kernel module", "each VPN Client is a kernel WireGuard link; this firmware has none")
}

func (c console) timeout() CheckResult {
	const name = "timeout"
	if c.lookPath(name) != nil {
		return lacks(name, "no timeout command", "the runtime needs coreutils timeout to bound gateway commands")
	}
	return passed(name, "command available")
}

// netfilter needs both tools and every extension the rules use, loaded or loadable.
func (c console) netfilter(ctx context.Context) CheckResult {
	const name = "Netfilter"
	var missingTools []string
	for _, tool := range []string{"iptables", "iptables-save", "iptables-restore", "ip6tables", "ip6tables-save", "ip6tables-restore"} {
		if c.lookPath(tool) != nil {
			missingTools = append(missingTools, tool)
		}
	}
	if len(missingTools) > 0 {
		return lacks(name, "no "+strings.Join(missingTools, ", "), "the runtime writes its rules with iptables and ip6tables")
	}
	listed := map[string][]string{}
	for _, list := range []string{"ip_tables_names", "ip_tables_targets", "ip_tables_matches"} {
		raw, _ := c.read(filepath.Join(c.proc, "net", list))
		listed[list] = strings.Fields(string(raw))
	}
	var missing, names []string
	for _, need := range netfilterNeeds {
		names = append(names, need.name)
		if slices.Contains(listed[need.list], need.name) || c.exists(filepath.Join(c.sys, "module", need.module)) {
			continue
		}
		if _, err := c.run(ctx, "modinfo", need.module); err == nil {
			continue
		}
		missing = append(missing, need.module)
	}
	if len(missing) > 0 {
		return lacks(name, "missing "+strings.Join(missing, ", "), "the kernel lacks iptables extensions the routing rules use")
	}
	return passed(name, "iptables and ip6tables with save/restore, "+strings.Join(names, ", "))
}

// Probe only the bounded, read-only dump used by activity. SOCK_DESTROY
// support can be learned only when a real close is requested.
func (c console) tcpDiagnostics(ctx context.Context) CheckResult {
	const name = "INET_DIAG"
	if _, err := c.dumpTCP(ctx, []uint8{netdiag.AFInet, netdiag.AFInet6}); err != nil {
		return CheckResult{Name: name, Status: CheckWarn, Detail: "TCP diagnostics unavailable: " + err.Error(),
			Hint: "routing still works without passive TCP stall signals and transparent TCP open-flow counts"}
	}
	return passed(name, "TCP socket dumps work for IPv4 and IPv6")
}

// nginx needs unifi-core's hook dir, its login include, and (in sidegated check) nginx -T naming who its workers run as.
func (c console) nginx(ctx context.Context) CheckResult {
	const name = "UniFi OS nginx"
	if !c.exists(c.hookDir) {
		return lacks(name, c.hookDir+" is missing", "the page is served through UniFi OS's nginx; this console has no hook dir for it")
	}
	if err := c.authInclude(c.hookDir); err != nil {
		return lacks(name, "UniFi's auth.conf include not found", err.Error())
	}
	if c.workerGroup == nil {
		return passed(name, "hook dir, auth.conf")
	}
	group, err := c.workerGroup(ctx)
	if err != nil {
		return lacks(name, "nginx -T doesn't name its workers' group", err.Error())
	}
	return passed(name, fmt.Sprintf("hook dir, auth.conf, workers in group %s", group))
}

func (c console) disk() CheckResult {
	const name = "Disk space"
	data := filepath.Dir(c.dataDir)
	if !c.exists(data) {
		return lacks(name, data+" is missing", "sidegate keeps its releases and state under "+data)
	}
	free, err := c.free(data)
	if err != nil {
		return lacks(name, "free space unknown: "+err.Error(), "")
	}
	if free < installRoom {
		return lacks(name, fmt.Sprintf("%s free on %s", mib(free), data), fmt.Sprintf("free at least %s", mib(installRoom)))
	}
	return passed(name, fmt.Sprintf("%s free on %s", mib(free), data))
}

// unifiNetwork is soft: without the local Network app sidegate still installs, and manages no VPN Clients.
func (c console) unifiNetwork(ctx context.Context) CheckResult {
	const name = "UniFi Network"
	if err := c.reach(ctx, c.network); err != nil {
		return CheckResult{Name: name, Status: CheckWarn, Detail: fmt.Sprintf("%s: %v", c.network, err),
			Hint: "without UniFi Network on this console, as on a Protect-only NVR, sidegate manages no VPN Clients"}
	}
	return passed(name, c.network+" answers")
}

// reachNetwork asks UniFi Network's local Integration API. A running Network app answers 401/403 (or 200 JSON);
// a console without Network returns the portal's HTML 200, 404, 5xx or fails to connect.
func reachNetwork(ctx context.Context, endpoint string) error {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(endpoint, "/")+"/integration/v1/sites", nil)
	if err != nil {
		return err
	}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	// The certificate names the console, not the loopback address the endpoint is.
	transport.TLSClientConfig = &tls.Config{InsecureSkipVerify: true}
	client := http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Do(req)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			return errors.New("no answer in 3s")
		}
		// The URL is already in the line, so only what went wrong.
		if failed := (*url.Error)(nil); errors.As(err, &failed) {
			return failed.Err
		}
		return err
	}
	resp.Body.Close()
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return nil
	}
	if resp.StatusCode == http.StatusOK && strings.Contains(resp.Header.Get("Content-Type"), "json") {
		return nil
	}
	return fmt.Errorf("answered HTTP %d", resp.StatusCode)
}
