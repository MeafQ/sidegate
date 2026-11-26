package daemon

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime/debug"
	"testing"
)

// hostTools is the directory of the install rigs' stand-in nginx and systemctl, written by the first rig.
// macOS takes a fifth of a second to admit a file it has not run before, so every rig runs the same two.
var hostTools string

func TestMain(m *testing.M) {
	// The virtual-clock timelines allocate much and hold little, so at 100 they mostly collect.
	debug.SetGCPercent(400)
	code := m.Run()
	if hostTools != "" {
		os.RemoveAll(hostTools)
	}
	os.Exit(code)
}

// linkHostTools puts the stand-ins in bin, each a link whose own path tells it its rig.
func linkHostTools(t *testing.T, bin string) {
	t.Helper()
	if hostTools == "" {
		dir, err := os.MkdirTemp("", "host-tools-")
		if err != nil {
			t.Fatal(err)
		}
		hostTools = dir
		for name, text := range hostToolTexts() {
			if err := os.WriteFile(filepath.Join(dir, name), []byte(text), 0o755); err != nil {
				t.Fatal(err)
			}
		}
	}
	for name := range hostToolTexts() {
		if err := os.Symlink(filepath.Join(hostTools, name), filepath.Join(bin, name)); err != nil {
			t.Fatal(err)
		}
	}
}

// hostToolTexts are the stand-ins' scripts. Each reads its rig's root from the path it was run by.
func hostToolTexts() map[string]string {
	r := rigAt(nil, "$root")
	nginx := fmt.Sprintf(`#!/bin/sh
root=${0%%/bin/*}
echo "nginx $*" >>%q
case "$1" in
-t|-T) [ "$1" = -t ] && echo "owed $([ -e %q ] && echo yes || echo no)" >>%q
    [ "$1" = -t ] && [ -e %q ] && { kill -9 "$PPID"; while kill -0 "$PPID" 2>/dev/null; do sleep 0.01; done; exit 1; }
    [ ! -e %q ] && { [ ! -e %q ] || [ ! -e %q ]; } || { echo 'nginx: [emerg] refused' >&2; exit 1; }
    if [ "$1" = -T ]; then echo 'user nobody;'; fi;;
esac
`, r.calls, filepath.Join(r.data, "nginx-owed"), r.calls, filepath.Join(r.root, "nginx-kills"), filepath.Join(r.root, "nginx-refuses"), filepath.Join(r.root, "nginx-refuses-hook"), filepath.Join(r.hooks, hookName))
	systemctl := fmt.Sprintf(`#!/bin/sh
root=${0%%/bin/*}
echo "systemctl $*" >>%q
pid=$(cat %q 2>/dev/null)
case "$1 $2" in
"show sidegate-core.service") if [ -n "$pid" ] && [ -e %[16]q ]; then exe=$(readlink %[4]q/$pid/exe); pid=$$; mkdir -p %[4]q/$pid && ln -sfn "$exe" %[4]q/$pid/exe; fi
    echo "MainPID=${pid:-0}";;
"try-restart sidegate-core.service") if [ -n "$pid" ]; then ln -sfn "$(readlink -f %[3]q)" %[4]q/$pid/exe; if grep -q dies %[3]q; then rm -f %[2]q; fi; fi;;
"start sidegate-core.service") mkdir -p %[4]q/4242 && ln -sfn "$(readlink -f %[3]q)" %[4]q/4242/exe && echo 4242 >%[2]q; if grep -q dies %[3]q; then rm -f %[2]q; fi;;
"restart sidegated.service") echo "refused $([ -e %[5]q ] && echo yes || echo no)" >>%q; [ ! -e %q ] || exit 1
    daemon=%q; if [ -e "$daemon" ]; then printf '%%s\n%%s' "$(readlink -f "$daemon")" "$(cat "$daemon")" >%q; else rm -f %q; fi;;
"stop sidegated.service") rm -f %q;;
"daemon-reload ") [ ! -e %q ] || exit 1; rm -rf %q; cp -R %q %q;;
"show sidegated.service") [ -e %[9]q ] && echo MainPID=4343 || echo MainPID=0;;
esac
`, r.calls, filepath.Join(r.root, "core-pid"), filepath.Join(r.data, "current", bundleCore), filepath.Join(r.root, "proc"), refusedPath(r.data), r.calls, filepath.Join(r.root, "restart-fails"),
		filepath.Join(r.data, "current", bundleDaemon), r.daemonRuns(), r.daemonRuns(), r.daemonRuns(), filepath.Join(r.root, "reload-fails"), r.loaded(), r.units, r.loaded(), filepath.Join(r.root, "core-flaps"))
	return map[string]string{"nginx": nginx, "systemctl": systemctl}
}
