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

// nginxRig is unifi-core's hook directory beside a data dir, with a stand-in nginx first on PATH. It
// appends each call to calls, and nginx -t and -T fail while nginx-refuses exists, or while
// nginx-refuses-hook and our hook both do.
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
	nginx := fmt.Sprintf(`#!/bin/sh
echo "nginx $*" >>%q
case "$1" in
-t|-T) if [ -e %q ] || { [ -e %q ] && [ -e %q ]; }; then echo 'nginx: [emerg] refused' >&2; exit 1; fi;;
esac
`, r.calls, filepath.Join(root, "nginx-refuses"), filepath.Join(root, "nginx-refuses-hook"), HookPath(r.hooks))
	if err := os.WriteFile(filepath.Join(bin, "nginx"), []byte(nginx), 0o755); err != nil {
		t.Fatal(err)
	}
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

// A logged-out browser opening the page goes to UniFi's login; everything else that isn't an
// HTML navigation keeps nginx's 401.
func TestTheHookSendsALoggedOutBrowserToTheLogin(t *testing.T) {
	hook := string(renderHook("include auth.conf;", []byte("p")))
	page := hook[strings.Index(hook, "location ^~ "+DefaultBasePath+" {"):]
	page = page[:strings.Index(page, "\n}\n")]
	if !strings.Contains(page, "error_page 401 = @sidegate_login;") {
		t.Errorf("the page's location doesn't hand its 401 to the login:\n%s", page)
	}
	base := strings.TrimSuffix(DefaultBasePath, "/")
	login := regexp.MustCompile(`(?s)location @sidegate_login \{.*?set \$sidegate_back ` + regexp.QuoteMeta(DefaultBasePath) + `;.*?if \(\$request_uri ~ "\^\(` + regexp.QuoteMeta(DefaultBasePath) + `\[A-Za-z0-9/_\.~-\]\*\)\(\\\?\|\$\)"\) \{\s*set \$sidegate_back \$1;\s*\}\s*if \(\$http_accept ~\* "text/html"\) \{\s*return 302 /login\?redirect=\$sidegate_back;\s*\}\s*return 401;\s*\}`)
	if !login.MatchString(hook) {
		t.Errorf("the hook has no safe login location that whitelists $request_uri and sends only HTML navigations to /login?redirect=$sidegate_back:\n%s", hook)
	}
	if strings.Contains(hook, "redirect=$uri") {
		t.Errorf("the hook must not put decoded $uri in Location (header injection):\n%s", hook)
	}
	if !strings.Contains(hook, `sub_filter '<div id="portal-root"></div>'`) || !strings.Contains(hook, `var p="`+base+`"`) || !strings.Contains(hook, `document.baseURI`) || !strings.Contains(hook, `sidegate:bounce`) {
		t.Errorf("the hook lacks the portal-root bounce sub_filter for %s:\n%s", DefaultBasePath, hook)
	}
	if regexp.MustCompile(`(?m)^\s*sub_filter_once\b`).MatchString(hook) {
		t.Errorf("the hook must not set sub_filter_once (on is default and repeating it fails nginx -t):\n%s", hook)
	}
	if !strings.Contains(page, "proxy_intercept_errors off;") || regexp.MustCompile(`(?m)^\s*proxy_intercept_errors\s+on`).MatchString(page) {
		t.Errorf("the page doesn't keep proxy_intercept_errors off, so a server-level on would take the daemon's own 401s and 403s:\n%s", page)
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

// A command that opened the lock's file before another took the lock and removed the file as it let go
// doesn't hold the removed file: it holds the lock at the path, so a third command is busy.
func TestALockWhoseFileWentIsNoLock(t *testing.T) {
	path := filepath.Join(t.TempDir(), "lifecycle.lock")
	other := false
	lockOpened = func() {
		if other {
			return
		}
		other = true
		lock, err := HoldLifecycle(path, 0)
		if err != nil {
			t.Fatal(err)
		}
		if err := DropLifecycle(lock, path); err != nil {
			t.Fatal(err)
		}
	}
	defer func() { lockOpened = func() {} }()
	second, err := HoldLifecycle(path, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer second.Close()
	if !other {
		t.Fatal("no other command ran while the second had the file open, so this proves nothing")
	}
	if third, err := HoldLifecycle(path, 0); !errors.Is(err, ErrLifecycleBusy) {
		if third != nil {
			third.Close()
		}
		t.Errorf("a third command takes the lock while the second holds it: %v", err)
	}
}

// A command whose opened lock file was removed and recreated at the same path with a new inode
// retries and locks the replacement rather than failing with a nil error.
func TestALockWhoseFileWasReplacedReopens(t *testing.T) {
	path := filepath.Join(t.TempDir(), "lifecycle.lock")
	replaced := false
	lockOpened = func() {
		if replaced {
			return
		}
		replaced = true
		lock, err := HoldLifecycle(path, 0)
		if err != nil {
			t.Fatal(err)
		}
		if err := DropLifecycle(lock, path); err != nil {
			t.Fatal(err)
		}
		fresh, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE|os.O_EXCL, 0o600)
		if err != nil {
			t.Fatal(err)
		}
		if err := fresh.Close(); err != nil {
			t.Fatal(err)
		}
	}
	defer func() { lockOpened = func() {} }()
	held, err := HoldLifecycle(path, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer held.Close()
	if !replaced {
		t.Fatal("the lock file wasn't replaced mid-open, so this proves nothing")
	}
	if other, err := HoldLifecycle(path, 0); !errors.Is(err, ErrLifecycleBusy) {
		if other != nil {
			other.Close()
		}
		t.Errorf("another command took the replaced lock while it was held: %v", err)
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
