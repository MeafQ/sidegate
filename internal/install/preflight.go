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
	"sidegate/internal/hostcap"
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

// console is what a preflight reads the console through, each read-only. A test fakes every one.
type console struct {
	goos, goarch  string
	dataDir       string
	hookDir       string
	network       string // UniFi Network's local endpoint, as bootstrap.json names it.
	proc, sys     string
	exists        func(path string) bool
	lookPath      func(name string) error
	run           func(ctx context.Context, name string, args ...string) (string, error)
	read          func(path string) ([]byte, error)
	free          func(path string) (uint64, error)
	authInclude   func(hookDir string) error
	workerGroup   func(ctx context.Context) (string, error) // nil during install: planInstall runs nginx -T after healing any leftover hook
	reach         func(ctx context.Context, url string) error
	dumpTCP       func(context.Context, []uint8) ([]netdiag.TCPSocket, error)
	dumpConntrack func() error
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
		dumpConntrack: func() error {
			_, err := netdiag.DumpConntrack(netdiag.AFInet)
			return err
		},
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

func (c console) capEnv() hostcap.Env {
	return hostcap.Env{
		Proc:          c.proc,
		Sys:           c.sys,
		Exists:        c.exists,
		LookPath:      c.lookPath,
		Run:           c.run,
		Read:          c.read,
		DumpConntrack: c.dumpConntrack,
	}
}

func (c console) check(ctx context.Context) Preflight {
	caps := hostcap.ProbeWith(ctx, c.capEnv())
	return Preflight{
		c.platform(ctx, caps.Kernel),
		c.systemd(),
		c.policyRouting(caps),
		c.netfilterBase(caps),
		c.nginx(ctx),
		c.disk(),
		c.timeout(),
		c.networkFeature(caps),
		c.vpnClientFeature(caps),
		c.gatewayFeature(caps),
		c.unifiNetwork(ctx),
		c.tcpDiagnostics(ctx),
	}
}

func passed(name, detail string) CheckResult {
	return CheckResult{Name: name, Status: CheckOK, Detail: detail}
}
func lacks(name, detail, hint string) CheckResult {
	return CheckResult{Name: name, Status: CheckFail, Detail: detail, Hint: hint}
}

func (c console) platform(ctx context.Context, kernel string) CheckResult {
	const name = "Linux arm64"
	if c.goos != "linux" || c.goarch != "arm64" {
		return lacks(name, fmt.Sprintf("%s/%s", c.goos, c.goarch), "sidegate runs on a UniFi OS console's arm64 Linux")
	}
	out, err := c.run(ctx, "uname", "-m")
	machine := strings.TrimSpace(out)
	if err != nil || machine != "aarch64" {
		return lacks(name, fmt.Sprintf("uname -m says %q", machine), "the kernel must be aarch64")
	}
	if kernel != "" {
		return passed(name, fmt.Sprintf("linux/arm64 (aarch64, %s)", kernel))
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

func (c console) policyRouting(caps hostcap.Report) CheckResult {
	const name = "Policy routing"
	if caps.PolicyRouting.Supported {
		return passed(name, "ip rule list answers")
	}
	if slices.Contains(caps.PolicyRouting.Missing, "ip") {
		return lacks(name, "no ip command", "install iproute2's ip")
	}
	return lacks(name, "ip rule list failed", "the kernel needs policy routing (CONFIG_IP_MULTIPLE_TABLES)")
}

func (c console) timeout() CheckResult {
	const name = "timeout"
	if c.lookPath(name) != nil {
		return lacks(name, "no timeout command", "the runtime needs coreutils timeout to bound gateway commands")
	}
	return passed(name, "command available")
}

// netfilterBase checks only the base rules every connection (including Proxy and Port forward) needs.
func (c console) netfilterBase(caps hostcap.Report) CheckResult {
	const name = "Netfilter"
	if !caps.Base.Supported {
		return lacks(name, "missing "+strings.Join(caps.Base.Missing, ", "), "every connection uses iptables and ip6tables for Xray's loopback guard")
	}
	backend := "iptables"
	if caps.IPTablesBackend != "" {
		backend = fmt.Sprintf("iptables (%s)", caps.IPTablesBackend)
	}
	return passed(name, backend+" and ip6tables with save/restore, filter, mark, addrtype, REJECT")
}

func (c console) networkFeature(caps hostcap.Report) CheckResult {
	const name = "Network"
	if !caps.Network.Supported {
		return CheckResult{
			Name:   name,
			Status: CheckWarn,
			Detail: "missing " + strings.Join(caps.Network.Missing, ", "),
			Hint:   "Proxy and Port forward still work; Network connections will be disabled",
		}
	}
	if !caps.IPv6NAT {
		return CheckResult{
			Name:   name,
			Status: CheckWarn,
			Detail: "IPv4 supported; IPv6 DNS redirect unavailable (missing ip6table_nat)",
			Hint:   "IPv4 Network routing works; IPv6 DNS on dual-stack networks won't redirect",
		}
	}
	return passed(name, "ipset, TPROXY, conntrack, IPv6 NAT")
}

func (c console) vpnClientFeature(caps hostcap.Report) CheckResult {
	const name = "VPN Client"
	if !caps.VPNClient.Supported {
		return CheckResult{
			Name:   name,
			Status: CheckWarn,
			Detail: "missing " + strings.Join(caps.VPNClient.Missing, ", "),
			Hint:   "Proxy and Port forward still work; VPN Client connections will be disabled",
		}
	}
	return passed(name, "wg, wireguard, TPROXY, owner")
}

func (c console) gatewayFeature(caps hostcap.Report) CheckResult {
	const name = "UniFi OS"
	if !caps.Gateway.Supported {
		return CheckResult{
			Name:   name,
			Status: CheckWarn,
			Detail: "missing " + strings.Join(caps.Gateway.Missing, ", "),
			Hint:   "Proxy and Port forward still work; UniFi OS exit will be disabled",
		}
	}
	return passed(name, "TPROXY, owner, connmark")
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
