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
	"sidegate/internal/durable"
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

// console is what a preflight checks the console through; capability probing runs in a scratch netns and may autoload kernel modules. A test fakes every one.
type console struct {
	goos, goarch string
	dataDir      string
	hookDir      string
	network      string // UniFi Network's local endpoint, as bootstrap.json names it.
	probe        func(context.Context) hostcap.Report
	exists       func(path string) bool
	lookPath     func(name string) error
	run          func(ctx context.Context, name string, args ...string) (string, error)
	free         func(path string) (uint64, error)
	authInclude  func(hookDir string) error
	workerGroup  func(ctx context.Context) (string, error) // nil during install: planInstall runs nginx -T after healing any leftover hook
	reach        func(ctx context.Context, url string) error
	dumpTCP      func(context.Context, []uint8) ([]netdiag.TCPSocket, error)
}

func liveConsole(dataDir, hookDir, network string) console {
	return console{
		goos: runtime.GOOS, goarch: runtime.GOARCH, dataDir: dataDir, hookDir: hookDir, network: network,
		exists:   func(path string) bool { _, err := os.Stat(path); return err == nil },
		lookPath: func(name string) error { _, err := exec.LookPath(name); return err },
		run:      daemon.RunTool,
		probe:    hostcap.Probe,
		free:     durable.FreeSpace,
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
	caps := c.probe(ctx)
	return Preflight{
		c.platform(ctx, caps.Kernel),
		c.systemd(),
		c.policyRouting(caps),
		c.netfilterBase(caps),
		c.nginx(ctx),
		c.disk(),
		c.timeout(),
		c.unifiGateway(ctx),
		c.unifiNetwork(ctx),
		optional("Network", caps.Network, "ipset, TPROXY, conntrack", "Network connections"),
		optional("VPN Client", caps.VPNClient, "wg, wireguard, TPROXY, owner", "VPN Client connections"),
		optional("UniFi OS", caps.Gateway, "TPROXY, owner, connmark", "The UniFi OS exit"),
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
		return passed(name, "ip -N rule show answers")
	}
	if caps.PolicyRouting.Indeterminate {
		return lacks(name, probeFailure(caps.PolicyRouting), "check that ip -N rule show answers")
	}
	if slices.Contains(caps.PolicyRouting.Missing, "ip") {
		return lacks(name, "no ip command", "install iproute2's ip")
	}
	return lacks(name, "ip -N rule show failed", "the kernel needs policy routing (CONFIG_IP_MULTIPLE_TABLES)")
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
		return lacks(name, probeFailure(caps.Base), "every connection uses iptables and ip6tables for Xray's loopback guard")
	}
	backend := "iptables"
	if caps.IPTablesBackend != "" {
		backend = fmt.Sprintf("iptables (%s)", caps.IPTablesBackend)
	}
	return passed(name, backend+" and ip6tables with save/restore, filter, mark, addrtype, REJECT")
}

func probeFailure(f hostcap.Feature) string {
	detail := strings.Join(f.Missing, ", ")
	if f.Indeterminate {
		return "could not probe (" + detail + ")"
	}
	return "missing " + detail
}

func optional(name string, f hostcap.Feature, detail, feature string) CheckResult {
	if f.Supported {
		return passed(name, detail)
	}
	result := CheckResult{Name: name, Status: CheckWarn, Detail: probeFailure(f)}
	if f.ConfirmedUnsupported() {
		result.Hint = feature + " will be disabled."
	}
	return result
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

func (c console) loaded(ctx context.Context, unit string) bool {
	out, err := c.run(ctx, "systemctl", "show", "-p", "LoadState", "--value", unit)
	return err == nil && strings.TrimSpace(out) == "loaded"
}

const gatewayHint = "Sidegate requires an integrated ARM64 UniFi OS Cloud Gateway with local UniFi Network. Cloud Key, UNVR, UNAS and standalone UXG are unsupported."

func (c console) unifiGateway(ctx context.Context) CheckResult {
	const name = "UniFi Gateway"
	if c.loaded(ctx, "udapi-server.service") {
		return passed(name, "udapi-server.service loaded")
	}
	if out, err := c.run(ctx, "iptables-save"); err == nil {
		for line := range strings.Lines(out) {
			if strings.HasPrefix(line, ":UBIOS_") {
				return passed(name, "UBIOS firewall chains present")
			}
		}
	}
	return lacks(name, "no udapi-server.service or UBIOS firewall chains", gatewayHint)
}

func (c console) unifiNetwork(ctx context.Context) CheckResult {
	const name = "UniFi Network"
	if !c.loaded(ctx, "unifi.service") {
		return lacks(name, "unifi.service is not loaded", gatewayHint)
	}
	if err := c.reach(ctx, c.network); err != nil {
		return CheckResult{Name: name, Status: CheckWarn, Detail: "installed, API not answering yet: " + err.Error()}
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
		// Only report the cause of the local connection failure.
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
