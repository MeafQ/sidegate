// Command sidegated is the gateway daemon. sidegate keeps each UniFi VPN client on a working
// proxy exit.
//
//	sidegated serve        what sidegated.service runs
//	sidegated dns-failopen --run-dir DIR the daemon unit's ExecStopPost restores native DNS
//	sidegated close-gates --run-dir DIR  the core unit's ExecStopPost; downs our pxa links and the host's rule
//	sidegate  status       what is installed, then GET /api/state over the daemon socket
//	sidegate               interactive recovery over the local daemon socket
//	sidegate  check        whether this console has what sidegate needs, read-only; exits 1 if it lacks any
//	sidegate  install [--bundle TARBALL] [--api-key-stdin] [--yes]
//	sidegate  upgrade --bundle TARBALL [--yes] [--expect RELEASE] [--restarts-core=yes|no] [--lock-fd N] [--outcome FILE]
//	sidegate  uninstall [--purge] [--yes]
//	sidegate  recover [--yes]   what the daemon unit runs before each start, from /data/sidegate/rollback
//	sidegate  update [--yes]    the newest release of the channel Settings chose, from the installed release
//	sidegated apply-update --attempt ID   the update job, which update and the page start
//	sidegated settle-update     what the update job's unit runs after it, from /data/sidegate/rollback
//	sidegate  version
//
// Every command takes --data-dir (default /data/sidegate), and no flag or word it doesn't list.
// Lifecycle commands print their plan and change nothing without --yes. Run them with the sidegate command from the
// bundle in hand, and update with the installed one. Each runs to its own end, where its rollback is, through
// a hangup of the session that started it and a terminal that is gone. install with no --bundle puts back what a firmware update removed.
package main

import (
	"bytes"
	"context"
	"embed"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"net"
	"net/http"
	"os"
	"os/signal"
	"runtime"
	"strings"
	"syscall"
	"time"

	"sidegate/internal/daemon"
	"sidegate/internal/hostcap"
	"sidegate/internal/install"
	gateway "sidegate/internal/runtime"
)

// scripts/build-page.sh fills page/ before a release build. Without it the daemon still
// runs, and answers that this build has no page.
//
//go:embed all:page
var pageFiles embed.FS

// scripts/build-bundle.sh sets both: the version, a tag such as v0.1.0 for a release, and the
// releases page a release trusts for its updates. A checkout build has no page.
var (
	version  = "dev"
	releases string
)

var build = daemon.Build{Version: version, Releases: releases}

// lifecycleCommands change or put back what the gateway runs, and a stop part way would skip their rollback.
var lifecycleCommands = map[string]bool{"install": true, "upgrade": true, "uninstall": true, "recover": true, "update": true}

func builtPage() (fs.FS, error) { return fs.Sub(pageFiles, "page") }

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	// Each command defines only its own flags and takes no other argument, so a stray word, which
	// would end parsing and drop every flag after it, or another command's flag is refused.
	command, args := "", os.Args[1:]
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		command, args = args[0], args[1:]
	}
	if lifecycleCommands[command] {
		// An SSH session that drops hangs up, and what the command prints next meets a closed pipe. Ignored,
		// the one ends nothing and the other only loses the text.
		signal.Ignore(syscall.SIGHUP, syscall.SIGPIPE)
	}
	flags := flag.NewFlagSet(command, flag.ExitOnError)
	dataDir := flags.String("data-dir", install.DefaultDataDir, "persistent state and releases")
	bundle := func() *string { return flags.String("bundle", "", "staged release for install or upgrade") }
	yes := func() *bool { return flags.Bool("yes", false, "apply the printed lifecycle plan") }
	var run func() error
	switch command {
	case "serve":
		run = func() error { return serve(ctx, *dataDir) }
	case "dns-failopen":
		runDir := flags.String("run-dir", "", "runtime directory for pending DNS cleanup")
		run = func() error { return gateway.FailOpenDNS(ctx, *runDir) }
	case "close-gates":
		runDir := flags.String("run-dir", "", "the runtime's run dir, which holds the gate lock close-gates waits on")
		run = func() error { return closeGates(ctx, *runDir) }
	case "status":
		run = func() error { return status(ctx, *dataDir, os.Stdout) }
	case "":
		flags.Usage = func() {
			fmt.Fprintln(flags.Output(), "Run sidegate to open the interactive menu.\nusage: sidegate [status|check|install|upgrade|uninstall|recover|update|version] [flags]")
			flags.PrintDefaults()
		}
		// Restore normal terminal interrupts, including while waiting for a line.
		stop()
		run = func() error { return manage(context.Background(), *dataDir, os.Stdin, os.Stdout) }
	case "check":
		run = func() error { return check(ctx, *dataDir, os.Stdout) }
	case "install":
		bundle, yes := bundle(), yes()
		keyFromStdin := flags.Bool("api-key-stdin", false, "install reads UniFi's API key from stdin")
		run = func() error {
			request := install.LifecycleRequest{Action: install.Install, DataDir: *dataDir, BundlePath: *bundle, Build: build}
			if *keyFromStdin {
				request.APIKey = os.Stdin
			}
			return lifecycle(ctx, request, *yes)
		}
	case "upgrade":
		bundle, yes := bundle(), yes()
		expect := flags.String("expect", "", "upgrade refuses, as moved, unless this release is current")
		var restartsCore *bool
		flags.Func("restarts-core", "yes or no: upgrade refuses, as planChanged, unless its plan agrees", func(answer string) error {
			if answer != "yes" && answer != "no" {
				return errors.New("want yes or no")
			}
			yes := answer == "yes"
			restartsCore = &yes
			return nil
		})
		lockFD := flags.Int("lock-fd", 0, "the caller holds the lifecycle lock on this descriptor")
		outcome := flags.String("outcome", "", "upgrade writes {outcome, message} to this file when it ends")
		run = func() error {
			return lifecycle(ctx, install.LifecycleRequest{Action: install.Upgrade, DataDir: *dataDir, BundlePath: *bundle,
				Expect: *expect, RestartsCore: restartsCore, LockFD: *lockFD, Outcome: *outcome}, *yes)
		}
	case "uninstall":
		yes := yes()
		purge := flags.Bool("purge", false, "uninstall also removes saved sources, keys and our VPN Clients no route targets")
		run = func() error {
			return lifecycle(ctx, install.LifecycleRequest{Action: install.Uninstall, DataDir: *dataDir, Purge: *purge}, *yes)
		}
	case "recover":
		yes := yes()
		run = func() error {
			return lifecycle(ctx, install.LifecycleRequest{Action: install.Recover, DataDir: *dataDir}, *yes)
		}
	case "update":
		yes := yes()
		run = func() error { return daemon.RunUpdate(ctx, *dataDir, build, install.Installer{}, *yes, os.Stdout) }
	case "apply-update":
		attempt := flags.String("attempt", "", "the attempt to apply, whose record names the rest")
		run = func() error {
			return daemon.ApplyUpdate(ctx, *dataDir, build, install.Installer{}, *attempt, os.Stdout)
		}
	case "settle-update":
		run = func() error { return install.SettleUpdate(ctx, *dataDir, os.Stdout) }
	case "version":
		run = func() error {
			fmt.Println(version)
			if releases != "" {
				fmt.Println(releases)
			}
			return nil
		}
	default:
		fmt.Fprintf(os.Stderr, "unknown command %q\n", command)
		os.Exit(2)
	}
	flags.Parse(args)
	if flags.NArg() > 0 {
		fmt.Fprintf(os.Stderr, "%s takes flags only, not %q\n", command, flags.Arg(0))
		flags.Usage()
		os.Exit(2)
	}
	err := run()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		if other, ok := errors.AsType[*install.OtherReleaseError](err); ok {
			if other.UseUpdater {
				os.Exit(4)
			} // The installed updater needs no staged files.
			os.Exit(3) // deploy/install.sh keeps the checked bundle for an explicit upgrade.
		}
		os.Exit(1)
	}
}

func serve(ctx context.Context, dataDir string) error {
	install.RestoreCommand(dataDir, os.Stderr)
	app, err := open(ctx, dataDir)
	if err != nil {
		return err
	}
	defer app.Close()
	return app.Run(ctx)
}

// open is the daemon serve runs, with this build's page and version.
func open(ctx context.Context, dataDir string) (*daemon.App, error) {
	b, err := daemon.LoadBootstrap(dataDir)
	if err != nil {
		return nil, err
	}
	page, err := builtPage()
	if err != nil {
		return nil, err
	}
	app, err := daemon.Open(ctx, b)
	if err != nil {
		return nil, err
	}
	app.SetPage(page)
	app.SetBuild(build, install.Installer{})
	if runtime.GOOS == "linux" {
		app.SetCapabilityProber(hostcap.Probe)
	}
	return app, nil
}

// closeGates reads no state file, so the stop hook works even when /data or the
// daemon's bootstrap is unreadable.
func closeGates(ctx context.Context, runDir string) error {
	if runDir == "" {
		return errors.New("close-gates needs --run-dir")
	}
	return gateway.CloseGates(ctx, runDir)
}

// local asks the running daemon over its socket with the hook's own proof, which only root can read.
type local struct {
	dataDir string
	b       daemon.Bootstrap
	client  http.Client
}

func dialLocal(dataDir string) (*local, error) {
	b, err := daemon.LoadBootstrap(dataDir)
	if err != nil {
		return nil, err
	}
	return &local{dataDir: dataDir, b: b, client: http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", b.ListenSocket)
	}}, Timeout: 10 * time.Second}}, nil
}

// do sends one request to path under the base path, with header and body, and decodes a 2xx answer
// into out. Another answer is an error that says the daemon's own message.
func (l *local) do(ctx context.Context, method, path string, header http.Header, body []byte, out any) error {
	req, err := http.NewRequestWithContext(ctx, method, "http://sidegated"+l.b.BasePath+path, bytes.NewReader(body))
	if err != nil {
		return err
	}
	maps.Copy(req.Header, header)
	if err := daemon.VouchLocally(l.dataDir, req.Header); err != nil {
		return fmt.Errorf("the nginx proof can't be read: %w", err)
	}
	resp, err := l.client.Do(req)
	if err != nil {
		return fmt.Errorf("the daemon isn't answering on %s: %w", l.b.ListenSocket, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		var refusal struct {
			Message string `json:"message"`
		}
		if json.NewDecoder(resp.Body).Decode(&refusal) == nil && refusal.Message != "" {
			return &localRefusal{resp.StatusCode, refusal.Message}
		}
		return &localRefusal{status: resp.StatusCode}
	}
	if err := json.NewDecoder(resp.Body).Decode(out); err != nil {
		return fmt.Errorf("the daemon's answer can't be read: %w", err)
	}
	return nil
}

type localRefusal struct {
	status  int
	message string
}

func (e *localRefusal) Error() string {
	if e.message == "" {
		return fmt.Sprintf("the daemon answered HTTP %d", e.status)
	}
	return fmt.Sprintf("the daemon answered HTTP %d: %s", e.status, e.message)
}

// status prints what is installed, then the daemon's state.
func status(ctx context.Context, dataDir string, out io.Writer) error {
	install.Status(ctx, dataDir, out)
	l, err := dialLocal(dataDir)
	if err != nil {
		return err
	}
	var view daemon.View
	if err := l.do(ctx, http.MethodGet, "api/state", nil, nil, &view); err != nil {
		return err
	}
	printStatus(out, view)
	return nil
}

// check prints the console's preflight, and fails when it lacks a hard requirement. A warning alone passes.
func check(ctx context.Context, dataDir string, out io.Writer) error {
	report, err := install.CheckConsole(ctx, dataDir)
	if err != nil {
		return err
	}
	report.Print(out)
	if failed := report.Failed(); len(failed) > 0 {
		return fmt.Errorf("check failed: %d hard requirement(s) missing", len(failed))
	}
	return nil
}

func printStatus(out io.Writer, view daemon.View) {
	fmt.Fprintf(out, "wan %s, revision %d\n", view.WAN, view.Revision)
	if f := view.StorageFault; f != nil {
		fmt.Fprintf(out, "storage %s since %s, so nothing is saved\n", f.Kind, f.Since.Format(time.RFC3339))
	}
	for _, s := range view.Slots {
		applied := "none"
		if s.AppliedServer != nil {
			applied = string(*s.AppliedServer)
		} else if kind := s.Runtime.Applied.Kind; s.SmartDNS != nil && (kind == "direct" || kind == "block") {
			applied = kind
		}
		fmt.Fprintf(out, "slot %s %q %s %s applied=%s ", s.ID, s.Name, s.Status, s.Runtime.Phase, applied)
		if unsupported(s) {
			fmt.Fprint(out, "unsupported ")
		}
		if s.SmartDNS != nil || len(s.Endpoints) != 0 {
			var names, faults []string
			add := func(name, code string) {
				names = append(names, name)
				if code != "" {
					faults = append(faults, name+":"+code)
				}
			}
			if dns := s.SmartDNS; dns != nil {
				for _, b := range dns.Bridges {
					add(b.Bridge, b.ErrorCode)
				}
				state := func(ready bool) string {
					if ready {
						return "ready"
					}
					return "down"
				}
				interception := func(enabled bool) string {
					if !enabled {
						return "off"
					}
					return state(dns.DNSReady)
				}
				fmt.Fprintf(out, "smartDns %s dns=%s ip=%s proxy=%s", strings.Join(names, ","), interception(dns.DNSEnabled), interception(dns.IPEnabled), state(dns.ProxyReady))
				if dns.IPv6Blocked {
					fmt.Fprint(out, " ipv6=blocked")
				}
			} else {
				for _, b := range s.Endpoints {
					add(b.Bridge, b.ErrorCode)
				}
				fmt.Fprintf(out, "%s %s port=%d", s.Ingress.Kind, strings.Join(names, ","), s.Ingress.Port)
			}
			if len(faults) != 0 {
				fmt.Fprint(out, " faults=", strings.Join(faults, ","))
			}
			fmt.Fprintln(out)
			continue
		}
		if s.Unifi == nil {
			fmt.Fprintln(out, s.Ingress.Kind)
			continue
		}
		network := "no VPN Client"
		if s.Runtime.NetworkID != nil {
			network = "VPN Client " + *s.Runtime.NetworkID
		}
		client := s.Unifi.Client
		if s.Unifi.Trouble != nil {
			client += ", " + string(*s.Unifi.Trouble)
		}
		fmt.Fprintf(out, "%s, client %s\n", network, client)
	}
	for _, s := range view.Sources {
		fetch := "pasted"
		if s.Origin.RemoteOriginDTO != nil {
			fetch = "ok"
			if s.Origin.Fetch.FailureCode != nil {
				fetch = string(*s.Origin.Fetch.FailureCode)
			}
		}
		fmt.Fprintf(out, "source %s %q %d servers, %d missing, last fetch %s\n", s.ID, s.Name, s.Stored, s.Missing, fetch)
	}
	for _, f := range view.VPNClients.Foreign {
		if f.Trouble != nil {
			fmt.Fprintf(out, "client %s %q %s\n", f.ID, f.Name, *f.Trouble)
		}
	}
}

// lifecycle with --yes plans again under the lifecycle lock, so the plan it prints is the one it runs.
func lifecycle(ctx context.Context, request install.LifecycleRequest, apply bool) error {
	request.Out = os.Stdout
	if apply {
		if runtime.GOOS != "linux" || os.Geteuid() != 0 {
			return errors.New("applying a lifecycle plan needs root on the gateway")
		}
		return install.RunLifecycle(ctx, request)
	}
	plan, err := install.PlanLifecycle(ctx, request)
	if err != nil {
		return err
	}
	plan.Print(os.Stdout)
	fmt.Println("Nothing changed. Run again with --yes to apply.")
	return nil
}
