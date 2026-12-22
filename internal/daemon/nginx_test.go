package daemon

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"
)

const networkFile = `location ^~ /proxy/network/ {
    include /data/unifi-core/config/http/cors.conf;
    include /data/unifi-core/config/http/auth.conf;
    include /data/unifi-core/config/http/proxy.conf;
}
`

// nginxRig is unifi-core's hook directory beside a data dir, with stand-ins for nginx and systemctl first
// on PATH. They append each call to calls, but for a read of nginx's unit, which answers what nginx-state
// holds. nginx -t and -T and the unit's start fail while nginx-refuses exists, or while nginx-refuses-hook
// and our hook both do, and only an nginx that runs reloads.
type nginxRig struct {
	t                        *testing.T
	root, data, hooks, calls string
}

func newNginxRig(t *testing.T) *nginxRig {
	t.Helper()
	root := t.TempDir()
	r := &nginxRig{t: t, root: root, data: filepath.Join(root, "data", "sidegate"), hooks: filepath.Join(root, "http"), calls: filepath.Join(root, "calls")}
	bin := filepath.Join(root, "bin")
	for _, dir := range []string{bin, r.hooks, r.data} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	refuses := fmt.Sprintf(`[ -e %q ] || { [ -e %q ] && [ -e %q ]; }`,
		filepath.Join(root, "nginx-refuses"), filepath.Join(root, "nginx-refuses-hook"), HookPath(r.hooks))
	for name, script := range map[string]string{
		"nginx": fmt.Sprintf(`#!/bin/sh
echo "nginx $*" >>%[1]q
case "$1" in
-t|-T) if %[2]s; then echo 'nginx: [emerg] refused' >&2; exit 1; fi;;
-s) [ "$(cat %[3]q)" = running ] || { echo 'nginx: [error] invalid PID number' >&2; exit 1; };;
esac
`, r.calls, refuses, r.statePath()),
		"systemctl": fmt.Sprintf(`#!/bin/sh
[ "$*" = "show nginx.service -p SubState" ] && { echo "SubState=$(cat %[3]q)"; exit; }
echo "systemctl $*" >>%[1]q
case "$*" in
"start nginx.service") if %[2]s; then echo failed >%[3]q; exit 1; fi; echo running >%[3]q;;
esac
`, r.calls, refuses, r.statePath()),
	} {
		if err := os.WriteFile(filepath.Join(bin, name), []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	r.nginxIs("running")
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
	if err := os.WriteFile(filepath.Join(r.hooks, "shared-runnable-network.conf"), []byte(networkFile), 0o644); err != nil {
		t.Fatal(err)
	}
	return r
}

func (r *nginxRig) callLog() string {
	raw, _ := os.ReadFile(r.calls)
	return string(raw)
}

func (r *nginxRig) clearCalls() { os.Remove(r.calls) }

func (r *nginxRig) statePath() string { return filepath.Join(r.root, "nginx-state") }

// nginxIs puts nginx's unit in one of systemd's sub-states.
func (r *nginxRig) nginxIs(state string) {
	r.t.Helper()
	if err := os.WriteFile(r.statePath(), []byte(state+"\n"), 0o644); err != nil {
		r.t.Fatal(err)
	}
}

func (r *nginxRig) nginxState() string {
	raw, _ := os.ReadFile(r.statePath())
	return strings.TrimSpace(string(raw))
}

func (r *nginxRig) mode(path string) os.FileMode {
	r.t.Helper()
	info, err := os.Stat(path)
	if err != nil {
		r.t.Fatal(err)
	}
	return info.Mode().Perm()
}

func inOrder(t *testing.T, log string, parts ...string) {
	t.Helper()
	at := 0
	for _, part := range parts {
		i := strings.Index(log[at:], part)
		if i < 0 {
			t.Errorf("%q isn't in order in:\n%s", part, log)
			return
		}
		at += i + len(part)
	}
}

func TestEnsureNginxPutsTheHookBack(t *testing.T) {
	r := newNginxRig(t)
	keeper := nginxKeeper{hookDir: r.hooks, dataDir: r.data, proof: []byte("p")}
	path := HookPath(r.hooks)
	ctx := context.Background()

	if err := keeper.ensureNginx(ctx); err != nil {
		t.Fatal(err)
	}
	inOrder(t, r.callLog(), "nginx -t", "nginx -s reload")
	hook, _ := os.ReadFile(path)
	if !strings.Contains(string(hook), "location ^~ "+DefaultBasePath+" {") || regexp.MustCompile(`@[A-Z_]+@`).Match(hook) {
		t.Errorf("the hook doesn't serve %s, or keeps a placeholder:\n%s", DefaultBasePath, hook)
	}

	r.clearCalls()
	if err := keeper.ensureNginx(ctx); err != nil {
		t.Fatal(err)
	}
	if r.callLog() != "" {
		t.Errorf("a right hook still called:\n%s", r.callLog())
	}

	os.Remove(path)
	if err := keeper.ensureNginx(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(path); err != nil {
		t.Error("the hook didn't come back")
	}
	inOrder(t, r.callLog(), "nginx -t", "nginx -s reload")

	r.clearCalls()
	os.Chmod(path, 0o644)
	if err := keeper.ensureNginx(ctx); err != nil {
		t.Fatal(err)
	}
	if mode := r.mode(path); mode != 0o600 {
		t.Errorf("a hook others could read stayed at %o", mode)
	}
}

// nginx refuses a config that includes a file that isn't there, and takes a glob that finds none. UniFi
// renaming its login include then closes our page, and not the console.
func TestTheHookIncludesTheLoginByAGlob(t *testing.T) {
	for include, want := range map[string]string{
		"include /data/unifi-core/config/http/auth.conf;": "include /data/unifi-core/config/http/auth.con[f];",
		"include auth.conf ;":                             "include auth.con[f];",
	} {
		hook := string(renderHook(include, []byte("p")))
		if n := strings.Count(hook, "\n    "+want+"\n"); n != 1 || strings.Contains(hook, "auth.conf") {
			t.Errorf("%s: the hook has %q %d times:\n%s", include, want, n, hook)
		}
		if matches, err := filepath.Match("auth.con[f]", "auth.conf"); err != nil || !matches {
			t.Errorf("the glob doesn't match auth.conf: %v", err)
		}
	}
}

// Nothing of ours changed, but nginx didn't start: UniFi put a file beside the hook that the hook doesn't
// go with, as a firmware update may. No reload reaches an nginx that isn't there.
func TestAnNginxThatIsDownStartsAgain(t *testing.T) {
	ctx := context.Background()
	for name, c := range map[string]struct {
		state, refuses string
		noLogin        bool
		calls          []string
		after          string
		hook, fails    bool
	}{
		"the hook keeps it from starting": {state: "failed", refuses: "nginx-refuses-hook",
			calls: []string{"nginx -t", "nginx -t", "systemctl reset-failed nginx.service", "systemctl start nginx.service"}, after: "running", fails: true},
		"systemd still tries": {state: "auto-restart", refuses: "nginx-refuses-hook",
			calls: []string{"nginx -t", "nginx -t", "systemctl reset-failed nginx.service", "systemctl start nginx.service"}, after: "running", fails: true},
		"what kept it from starting has passed": {state: "failed",
			calls: []string{"nginx -t", "systemctl reset-failed nginx.service", "systemctl start nginx.service"}, after: "running", hook: true},
		"UniFi's own config is broken": {state: "failed", refuses: "nginx-refuses",
			calls: []string{"nginx -t", "nginx -t"}, after: "failed", fails: true},
		"there is no login to copy": {state: "failed", noLogin: true,
			calls: []string{"nginx -t", "systemctl reset-failed nginx.service", "systemctl start nginx.service"}, after: "running", fails: true},
		"somebody stopped it": {state: "dead", refuses: "nginx-refuses-hook", after: "dead", hook: true},
		"it starts":           {state: "start-pre", refuses: "nginx-refuses-hook", after: "start-pre", hook: true},
	} {
		t.Run(name, func(t *testing.T) {
			r := newNginxRig(t)
			keeper := nginxKeeper{hookDir: r.hooks, dataDir: r.data, proof: []byte("p")}
			if err := keeper.ensureNginx(ctx); err != nil {
				t.Fatal(err)
			}
			r.clearCalls()
			r.nginxIs(c.state)
			if c.refuses != "" {
				os.WriteFile(filepath.Join(r.root, c.refuses), nil, 0o644)
			}
			if c.noLogin {
				os.Remove(filepath.Join(r.hooks, "shared-runnable-network.conf"))
			}
			if err := keeper.ensureNginx(ctx); (err != nil) != c.fails {
				t.Errorf("the keeper said %v", err)
			}
			want := ""
			for _, call := range c.calls {
				want += call + "\n"
			}
			if got := r.callLog(); got != want {
				t.Errorf("it called:\n%swant:\n%s", got, want)
			}
			if got := r.nginxState(); got != c.after {
				t.Errorf("nginx is %s, want %s", got, c.after)
			}
			if _, err := os.Stat(HookPath(r.hooks)); (err == nil) != c.hook {
				t.Errorf("the hook: %v, want it there: %v", err, c.hook)
			}
			if keeper.owed() {
				t.Error("a test of the hook is still owed")
			}
		})
	}
}

// Once UniFi's own config is whole again nginx starts at the next look, and doesn't wait out the hour our
// hook does.
func TestNginxStartsBeforeARefusedHookIsTriedAgain(t *testing.T) {
	r := newNginxRig(t)
	ctx := context.Background()
	keeper := nginxKeeper{hookDir: r.hooks, dataDir: r.data, proof: []byte("p")}
	r.nginxIs("failed")
	broken := filepath.Join(r.root, "nginx-refuses")
	os.WriteFile(broken, nil, 0o644)
	if err := keeper.ensureNginx(ctx); err == nil || r.nginxState() != "failed" {
		t.Fatalf("nginx is %s with a config it refuses: %v", r.nginxState(), err)
	}
	os.Remove(broken)
	if err := keeper.ensureNginx(ctx); err == nil {
		t.Error("the hook refused a moment ago isn't reported")
	}
	if r.nginxState() != "running" {
		t.Errorf("nginx is %s, and its config is whole", r.nginxState())
	}
	if _, err := os.Stat(HookPath(r.hooks)); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("the refused hook is back: %v", err)
	}
}

func TestRemovingTheHookStartsTheNginxItKeptDown(t *testing.T) {
	r := newNginxRig(t)
	os.WriteFile(HookPath(r.hooks), renderHook("include auth.conf;", []byte("p")), 0o600)
	os.WriteFile(filepath.Join(r.root, "nginx-refuses-hook"), nil, 0o644)
	r.nginxIs("failed")
	var out strings.Builder
	if err := RemoveHook(context.Background(), r.hooks, &out); err != nil || out.Len() > 0 {
		t.Errorf("%v, and it said %q", err, out.String())
	}
	if r.nginxState() != "running" {
		t.Errorf("nginx is %s, called:\n%s", r.nginxState(), r.callLog())
	}
}

func TestNginxSignInOnlyForHTML(t *testing.T) {
	hook := string(renderHook("include auth.conf;", []byte("p")))
	page, login, found := strings.Cut(hook, "location @sidegate_login {")
	if !found || !strings.Contains(page, "error_page 401 = @sidegate_login;") ||
		!strings.Contains(page, "proxy_intercept_errors off;") || strings.Contains(page, "proxy_intercept_errors on;") {
		t.Fatalf("nginx must intercept only its own 401: \n%s", hook)
	}
	for _, forbidden := range []string{"sub_filter", "$sidegate_back", "/login?", "portal-root"} {
		if strings.Contains(hook, forbidden) {
			t.Errorf("unexpected %q in hook", forbidden)
		}
	}
	match := regexp.MustCompile(`(?s)^\s*add_header Cache-Control "no-store" always;\s*default_type text/html;\s*if \(\$http_accept ~\* "text/html"\) \{\s*return 401 '([^']+)';\s*\}\s*return 401;\s*\}\s*$`).FindStringSubmatch(login)
	if match == nil {
		t.Fatalf("expected an HTML 401 and a bare 401 for other requests:\n%s", login)
	}
	body := match[1]
	if strings.Contains(body, "$") {
		t.Fatal("nginx would interpolate the sign-in page")
	}
	for _, want := range []string{
		"<title>Sidegate — Sign in</title>", "Sign in to UniFi OS to open Sidegate",
		`<a href="/login" target="_blank" rel="noopener">Sign in to UniFi OS</a>`,
		`<meta http-equiv="refresh" content="30">`, "color-scheme: light dark",
		`fetch("` + DefaultBasePath + `api/session"`, `credentials:"same-origin"`,
		`"focus"`, `"visibilitychange"`, "if (response.ok) location.reload()",
	} {
		if !strings.Contains(body, want) {
			t.Errorf("sign-in page missing %q", want)
		}
	}
}

func TestEnsureNginxReloadsOnlyWhatValidates(t *testing.T) {
	r := newNginxRig(t)
	keeper := nginxKeeper{hookDir: r.hooks, dataDir: r.data, proof: []byte("p")}
	path := HookPath(r.hooks)
	ctx := context.Background()
	os.WriteFile(filepath.Join(r.root, "nginx-refuses"), nil, 0o644)

	if err := keeper.ensureNginx(ctx); err == nil {
		t.Error("a refused hook passed")
	}
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Error("a refused hook stayed, and would fail UniFi's own next reload")
	}
	if strings.Contains(r.callLog(), "nginx -s") {
		t.Errorf("reloaded:\n%s", r.callLog())
	}

	r.clearCalls()
	if err := keeper.ensureNginx(ctx); err == nil {
		t.Error("a hook refused a moment ago was taken")
	}
	if r.callLog() != "" {
		t.Errorf("a refused hook was written again at once, and flash wears:\n%s", r.callLog())
	}

	hourAgo := time.Now().Add(-2 * hookRetryEvery)
	if err := os.Chtimes(refusedPath(r.data), hourAgo, hourAgo); err != nil {
		t.Fatal(err)
	}
	os.Remove(filepath.Join(r.root, "nginx-refuses"))
	if err := keeper.ensureNginx(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(path); err != nil {
		t.Error("the hook didn't come back after nginx recovered")
	}
}

// A daemon that crash-loops starts every 10 s, and each start is a new keeper. A hook nginx refused
// within the hour isn't written again by any of them, so the flash doesn't wear.
func TestARefusedHookOutlivesTheDaemonThatRefusedIt(t *testing.T) {
	r := newNginxRig(t)
	ctx := context.Background()
	os.WriteFile(filepath.Join(r.root, "nginx-refuses"), nil, 0o644)
	first := nginxKeeper{hookDir: r.hooks, dataDir: r.data, proof: []byte("p")}
	if err := first.ensureNginx(ctx); err == nil {
		t.Fatal("a refused hook passed")
	}
	r.clearCalls()
	next := nginxKeeper{hookDir: r.hooks, dataDir: r.data, proof: []byte("p")}
	if err := next.ensureNginx(ctx); err == nil {
		t.Error("the next daemon took a hook refused a moment ago")
	}
	if log := r.callLog(); log != "" {
		t.Errorf("the next daemon wrote the refused hook again:\n%s", log)
	}
	if _, err := os.Stat(HookPath(r.hooks)); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("the refused hook is back: %v", err)
	}
}

// A test of the hook that never ran is no refusal: the next daemon, with nginx healthy, puts the
// hook in at once.
func TestAHookTestThatDidntRunIsTriedAgain(t *testing.T) {
	for name, cut := range map[string]func(t *testing.T) context.Context{
		"cancelled": func(t *testing.T) context.Context {
			ctx, cancel := context.WithCancel(context.Background())
			cancel()
			return ctx
		},
		"nginx won't start": func(t *testing.T) context.Context {
			t.Setenv("PATH", t.TempDir())
			return context.Background()
		},
	} {
		t.Run(name, func(t *testing.T) {
			r := newNginxRig(t)
			path := os.Getenv("PATH")
			first := nginxKeeper{hookDir: r.hooks, dataDir: r.data, proof: []byte("p")}
			if err := first.ensureNginx(cut(t)); err == nil {
				t.Fatal("a hook whose test didn't run passed")
			}
			os.Setenv("PATH", path)
			next := nginxKeeper{hookDir: r.hooks, dataDir: r.data, proof: []byte("p")}
			if err := next.ensureNginx(context.Background()); err != nil {
				t.Errorf("the next daemon, with nginx healthy: %v", err)
			}
			if _, err := os.Stat(HookPath(r.hooks)); err != nil {
				t.Errorf("the hook isn't back: %v", err)
			}
		})
	}
}

func TestEnsureNginxClosesThePageWhenTheLoginContractGoes(t *testing.T) {
	r := newNginxRig(t)
	keeper := nginxKeeper{hookDir: r.hooks, dataDir: r.data, proof: []byte("p")}
	ctx := context.Background()
	if err := keeper.ensureNginx(ctx); err != nil {
		t.Fatal(err)
	}
	r.clearCalls()
	os.Remove(filepath.Join(r.hooks, "shared-runnable-network.conf"))
	if err := keeper.ensureNginx(ctx); err == nil {
		t.Error("no error with no network file")
	}
	if _, err := os.Stat(HookPath(r.hooks)); !errors.Is(err, os.ErrNotExist) {
		t.Error("the hook outlived the login it copied")
	}
	inOrder(t, r.callLog(), "nginx -t", "nginx -s reload")
}

func TestReadAuthInclude(t *testing.T) {
	for name, c := range map[string]struct {
		files map[string]string
		want  string
	}{
		"as the gateway has it": {map[string]string{"shared-runnable-network.conf": networkFile}, "include /data/unifi-core/config/http/auth.conf;"},
		"a relative include":    {map[string]string{"shared-runnable-network.conf": "  include auth.conf;\n"}, "include auth.conf;"},
		"the same in two files": {map[string]string{"shared-runnable-network.conf": networkFile, "shared-runnable-network-v2.conf": networkFile}, "include /data/unifi-core/config/http/auth.conf;"},
		"two different logins":  {map[string]string{"shared-runnable-network.conf": "include a/auth.conf;\ninclude b/auth.conf;\n"}, ""},
		"none":                  {map[string]string{"shared-runnable-network.conf": "include cors.conf;\n"}, ""},
		"only another app's":    {map[string]string{"shared-runnable-protect.conf": networkFile}, ""},
		"a commented one":       {map[string]string{"shared-runnable-network.conf": "# include auth.conf;\n"}, ""},
	} {
		dir := t.TempDir()
		for file, text := range c.files {
			os.WriteFile(filepath.Join(dir, file), []byte(text), 0o644)
		}
		got, err := ReadAuthInclude(dir)
		if got != c.want || (err != nil) != (c.want == "") {
			t.Errorf("%s: %q, %v", name, got, err)
		}
	}
}

// A hook a killed install wrote and nginx refuses would fail UniFi's own next reload. The next daemon start
// tests it, even with no hook dir in bootstrap.json, which a first install killed there never wrote: the
// hook goes, and nginx validates again.
func TestADaemonStartTestsTheHookAKilledInstallLeft(t *testing.T) {
	ctx := context.Background()
	r := newNginxRig(t)
	keeper := nginxKeeper{hookDir: r.hooks, dataDir: r.data, proof: []byte("p")}
	if err := keeper.owe(); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(HookPath(r.hooks), renderHook("include auth.conf;", keeper.proof), 0o600); err != nil {
		t.Fatal(err)
	}
	os.WriteFile(filepath.Join(r.root, "nginx-refuses-hook"), nil, 0o644)
	if _, err := RunTool(ctx, "nginx", "-t"); err == nil {
		t.Fatal("nginx takes what the killed install left, so this proves nothing")
	}
	app := &App{bootstrap: Bootstrap{DataDir: r.data}, proof: keeper.proof}
	if app.keepsNginx(ctx) {
		t.Error("a daemon with no hook dir keeps nginx")
	}
	if _, err := RunTool(ctx, "nginx", "-t"); err != nil {
		t.Errorf("after the daemon's start, nginx -t still fails: %v", err)
	}
	if _, err := os.Stat(owedPath(r.data)); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("the hook is still owed: %v", err)
	}
}

// A clock stepped back leaves the refusal's time ahead of now. That is no refusal within the hour,
// or the hook would stay out until the clock caught up.
func TestARefusalFromTheFutureIsNoRefusal(t *testing.T) {
	k := nginxKeeper{dataDir: t.TempDir()}
	hook := []byte("hook")
	path := refusedPath(k.dataDir)
	if err := os.WriteFile(path, hookDigest(hook), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, refused := k.refusedAgo(hook); !refused {
		t.Fatal("a refusal just now didn't count")
	}
	ahead := time.Now().Add(2 * hookRetryEvery)
	if err := os.Chtimes(path, ahead, ahead); err != nil {
		t.Fatal(err)
	}
	if ago, refused := k.refusedAgo(hook); refused {
		t.Errorf("a refusal stamped %v ahead counted as refused", -ago)
	}
}
