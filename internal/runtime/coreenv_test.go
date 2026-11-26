package runtime

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"sidegate/internal/domain"
)

// envCore is an xray whose running core, pid 4242, is the pinned binary started with environ. A restart
// fails once while restart-fails exists beside calls, and takes the file away.
func envCore(t *testing.T, environ string) (*xray, string) {
	t.Helper()
	dir := t.TempDir()
	calls := filepath.Join(dir, "calls")
	fails := filepath.Join(dir, "restart-fails")
	bin := filepath.Join(dir, "bin")
	if err := os.MkdirAll(bin, 0o755); err != nil {
		t.Fatal(err)
	}
	systemctl := "#!/bin/sh\necho \"$*\" >>'" + calls + "'\n[ \"$1\" = show ] && printf 'ActiveState=active\\nMainPID=4242\\nInvocationID=e1\\n'\n" +
		"[ \"$1\" = restart ] && [ -e '" + fails + "' ] && rm '" + fails + "' && exit 1\nexit 0\n"
	if err := os.WriteFile(filepath.Join(bin, "systemctl"), []byte(systemctl), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	x := newXray(Options{DataDir: filepath.Join(dir, "data"), RunDir: filepath.Join(dir, "run")})
	if err := os.MkdirAll(filepath.Dir(x.binary), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(x.binary, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	x.proc = filepath.Join(dir, "proc")
	if err := os.MkdirAll(filepath.Join(x.proc, "4242"), 0o755); err != nil {
		t.Fatal(err)
	}
	pinned, err := filepath.EvalSymlinks(x.binary)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(pinned, filepath.Join(x.proc, "4242", "exe")); err != nil {
		t.Fatal(err)
	}
	if environ != "" {
		if err := os.WriteFile(filepath.Join(x.proc, "4242", "environ"), []byte(environ), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	x.api = fakeCore(t, func(string, []byte) ([]byte, string) { return nil, "0" })
	t.Cleanup(x.reads.Wait)
	return x, calls
}

// A pinned core an older unit started without the rule assets' environment, or with another, is outdated:
// it vouches for nothing it loaded. One started with it, or whose environment can't be read, isn't.
func TestACoreWithoutTheAssetEnvironmentIsOutdated(t *testing.T) {
	for name, c := range map[string]struct {
		environ  func(x *xray) string
		outdated bool
	}{
		"none":       {func(*xray) string { return "PATH=/usr/bin\x00HOME=/\x00" }, true},
		"another":    {func(*xray) string { return "XRAY_LOCATION_ASSET=/elsewhere/geo\x00" }, true},
		"its own":    {func(x *xray) string { return "PATH=/usr/bin\x00" + assetEnv(x.geoDir) + "\x00" }, false},
		"unreadable": {func(*xray) string { return "" }, false},
	} {
		t.Run(name, func(t *testing.T) {
			x, _ := envCore(t, "")
			if environ := c.environ(x); environ != "" {
				if err := os.WriteFile(filepath.Join(x.proc, "4242", "environ"), []byte(environ), 0o644); err != nil {
					t.Fatal(err)
				}
			}
			obs, err := settledUnit(t, x)
			if err != nil || !obs.Running || obs.Outdated != c.outdated || obs.staleEnv != c.outdated {
				t.Errorf("reads running %v, outdated %v, stale environment %v, error %v; want outdated %v", obs.Running, obs.Outdated, obs.staleEnv, err, c.outdated)
			}
		})
	}
}

// A core without the asset environment is restarted once a plan routes by rules, so it starts on the
// unit systemd holds now, and only once in a runtime's life however its unit reads after. A plan without
// rules leaves it running.
func TestACoreWithoutTheAssetEnvironmentRestartsOnceForRules(t *testing.T) {
	rule := coreRule{ID: "r1", Digest: strings.Repeat("ab", 32), Domains: []string{"domain:example.com"}}
	for name, c := range map[string]struct {
		slot     coreSlot
		restarts int
	}{
		"rules":    {coreSlot{ID: "slot1", Port: 12341, Selection: domain.Direct(), Rules: []coreRule{rule}}, 1},
		"no rules": {coreSlot{ID: "slot1", Port: 12341, Selection: domain.Direct()}, 0},
	} {
		t.Run(name, func(t *testing.T) {
			x, calls := envCore(t, "PATH=/usr/bin\x00")
			cp := corePlan{Slots: []coreSlot{c.slot}}
			p := passOn(x)
			ctx := context.Background()
			var steps []string
			for range 2 {
				_, did, _ := p.reconcile(ctx, cp, p.read(ctx, cp), false)
				steps = append(steps, did...)
			}
			raw, _ := os.ReadFile(calls)
			if n := strings.Count(string(raw), "restart "+CoreUnitName); n != c.restarts {
				t.Errorf("two passes restarted the core %d times, want %d:\n%s", n, c.restarts, raw)
			}
			if n := strings.Count(strings.Join(steps, "\n"), coreRestartStep); n != c.restarts {
				t.Errorf("two passes report %v, want %d restarts", steps, c.restarts)
			}
		})
	}
}

// A restart that fails leaves the core it meant to replace owed one: the next pass restarts it again, and
// once one lands no pass after restarts it.
func TestACoreWhoseRestartFailedRestartsOnTheNextPass(t *testing.T) {
	rule := coreRule{ID: "r1", Digest: strings.Repeat("ab", 32), Domains: []string{"domain:example.com"}}
	x, calls := envCore(t, "PATH=/usr/bin\x00")
	if err := os.WriteFile(filepath.Join(filepath.Dir(calls), "restart-fails"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	cp := corePlan{Slots: []coreSlot{{ID: "slot1", Port: 12341, Selection: domain.Direct(), Rules: []coreRule{rule}}}}
	p := passOn(x)
	ctx := context.Background()
	if _, _, err := p.reconcile(ctx, cp, p.read(ctx, cp), false); err == nil {
		t.Fatal("a pass whose restart failed reports no error")
	}
	var steps []string
	for range 2 {
		_, did, _ := p.reconcile(ctx, cp, p.read(ctx, cp), false)
		steps = append(steps, did...)
	}
	raw, _ := os.ReadFile(calls)
	if n := strings.Count(string(raw), "restart "+CoreUnitName); n != 2 {
		t.Errorf("three passes tried %d restarts, want the failed one and one more:\n%s", n, raw)
	}
	if n := strings.Count(strings.Join(steps, "\n"), coreRestartStep); n != 1 {
		t.Errorf("the passes after the failure report %v, want one restart", steps)
	}
}
