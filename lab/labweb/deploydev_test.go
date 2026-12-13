package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// These run scripts/deploy-dev.sh from a copy of the repository's script with a build-bundle.sh that prints a
// fake bundle. ssh and scp stand in for a gateway whose /data is a directory here: ssh runs its command with
// /data/ read as that directory, and scp copies into it. Each records what it was given in $DEPLOY_TEST_LOG.

const devBundle = "sidegate-dev-abc1234-arm64.tar.gz"

type devRig struct {
	root, data, log, upgraded, path string
}

func newDevRig(t *testing.T) devRig {
	t.Helper()
	dir := t.TempDir()
	r := devRig{root: filepath.Join(dir, "repo"), data: filepath.Join(dir, "data"), log: filepath.Join(dir, "log"), upgraded: filepath.Join(dir, "upgraded")}
	write(t, filepath.Join(r.root, "scripts/deploy-dev.sh"), file(t, repo, "scripts", "deploy-dev.sh"))
	bundle := fakeBundle(t, "dev-abc1234", fakeXray)
	write(t, filepath.Join(r.root, "scripts/build-bundle.sh"), []byte("#!/bin/sh\necho build >>\"$DEPLOY_TEST_LOG\"\necho 'npm says hi'\necho "+bundle+"\n"))
	os.Chmod(filepath.Join(r.root, "scripts/build-bundle.sh"), 0o755)
	if err := os.MkdirAll(r.data, 0o755); err != nil {
		t.Fatal(err)
	}
	bin := filepath.Join(dir, "bin")
	for name, body := range map[string]string{
		"ssh": `[ "$#" = 3 ] && [ "$1" = -- ] || { echo "ssh $*" >>"$DEPLOY_TEST_LOG"; exit 255; }
echo "ssh $2" >>"$DEPLOY_TEST_LOG"
case $3 in *mktemp*) [ -z "${DEPLOY_TEST_DIR_SAYS:-}" ] || { echo "$DEPLOY_TEST_DIR_SAYS"; exit 0; } ;; esac
command=$(printf '%s' "$3" | sed "s|/data/|$DEPLOY_TEST_DATA/|g")
said=$(sh -c "$command") && ended=0 || ended=$?
[ -z "$said" ] || printf '%s\n' "$said" | sed "s|$DEPLOY_TEST_DATA/|/data/|g"
exit $ended`,
		"scp": `[ "$#" = 4 ] && [ "$1" = -q ] && [ "$2" = -- ] || { echo "scp $*" >>"$DEPLOY_TEST_LOG"; exit 1; }
echo "scp ${4%%:*}" >>"$DEPLOY_TEST_LOG"
[ -z "${DEPLOY_TEST_SCP_FAILS:-}" ] || exit 1
to=$(printf '%s' "${4#*:}" | sed "s|^/data/|$DEPLOY_TEST_DATA/|")
cp "$3" "$to" && { [ -z "${DEPLOY_TEST_SCP_CHANGES:-}" ] || echo x >>"$to"; }`,
		"sha256sum": `shasum -a 256 "$@"`,
	} {
		write(t, filepath.Join(bin, name), []byte("#!/bin/sh\n"+body+"\n"))
		os.Chmod(filepath.Join(bin, name), 0o755)
	}
	r.path = bin + ":" + os.Getenv("PATH")
	return r
}

func (r devRig) run(t *testing.T, args []string, env ...string) (int, string) {
	t.Helper()
	cmd := exec.Command("sh", append([]string{filepath.Join(r.root, "scripts/deploy-dev.sh")}, args...)...)
	cmd.Env = append(os.Environ(), append([]string{"PATH=" + r.path, "DEPLOY_TEST_LOG=" + r.log, "DEPLOY_TEST_DATA=" + r.data,
		"SIDEGATE_TEST_UPGRADED=" + r.upgraded}, env...)...)
	out, err := cmd.CombinedOutput()
	code := 0
	if exit, ok := err.(*exec.ExitError); ok {
		code = exit.ExitCode()
	} else if err != nil {
		t.Fatal(err)
	}
	return code, string(out)
}

// calls are what the build, ssh and scp were asked, in order.
func (r devRig) calls() string {
	b, _ := os.ReadFile(r.log)
	return strings.ReplaceAll(strings.TrimSpace(string(b)), "\n", ", ")
}

// staged is what is left in the gateway's /data.
func (r devRig) staged(t *testing.T) []string {
	t.Helper()
	entries, err := os.ReadDir(r.data)
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, e := range entries {
		names = append(names, e.Name())
	}
	return names
}

func TestDeployDevUpgradesTheGatewayToTheBuiltBundle(t *testing.T) {
	r := newDevRig(t)
	code, out := r.run(t, []string{"root@gw"})
	if code != 0 || !strings.Contains(out, "deploy-dev: root@gw runs "+devBundle) {
		t.Fatalf("exit %d\n%s", code, out)
	}
	if got := r.calls(); got != "build, ssh root@gw, scp root@gw, ssh root@gw" {
		t.Errorf("it ran %s", got)
	}
	upgraded := string(file(t, r.upgraded, "", ""))
	if !strings.HasPrefix(upgraded, "upgrade --bundle "+r.data+"/sidegate-dev.") || !strings.HasSuffix(upgraded, "/"+devBundle+" --yes\n") {
		t.Errorf("the upgrade ran with %q", upgraded)
	}
	if left := r.staged(t); len(left) != 0 {
		t.Errorf("it left %v in /data", left)
	}
}

// However the upgrade ends, once the bundle is staged nothing of it stays behind, and only a staged bundle whose
// digest is the built one's is upgraded to.
func TestDeployDevRemovesWhatItStaged(t *testing.T) {
	for _, c := range []struct {
		name, env, says, calls string
		upgrades               bool
	}{
		{"the upgrade fails", "SIDEGATE_TEST_UPGRADE_EXIT=1", "the upgrade on root@gw stopped", "build, ssh root@gw, scp root@gw, ssh root@gw", true},
		{"the copy fails", "DEPLOY_TEST_SCP_FAILS=1", "the bundle didn't copy to root@gw", "build, ssh root@gw, scp root@gw, ssh root@gw", false},
		{"the copy arrives changed", "DEPLOY_TEST_SCP_CHANGES=1", "the bundle arrived changed", "build, ssh root@gw, scp root@gw, ssh root@gw", false},
	} {
		t.Run(c.name, func(t *testing.T) {
			r := newDevRig(t)
			code, out := r.run(t, []string{"root@gw"}, c.env)
			if code != 1 || !strings.Contains(out, c.says) {
				t.Errorf("exit %d, want 1 saying %q\n%s", code, c.says, out)
			}
			if got := r.calls(); got != c.calls {
				t.Errorf("it ran %s, want %s", got, c.calls)
			}
			if _, err := os.Stat(r.upgraded); (err == nil) != c.upgrades {
				t.Errorf("upgraded: %v, want %t", err, c.upgrades)
			}
			if left := r.staged(t); len(left) != 0 {
				t.Errorf("it left %v in /data", left)
			}
		})
	}
}

// A host that ssh or scp could take as an option, a path or two words is refused before anything builds or connects,
// and a staging directory that mktemp could not have made is neither used nor removed.
func TestDeployDevRefusesWhatItCannotTrust(t *testing.T) {
	for _, c := range []struct {
		name  string
		args  []string
		env   string
		code  int
		calls string
	}{
		{name: "no host", code: 2},
		{name: "two hosts", args: []string{"gw", "gw2"}, code: 2},
		{name: "an empty host", args: []string{""}, code: 1},
		{name: "an option", args: []string{"-oProxyCommand=touch /tmp/x"}, code: 1},
		{name: "a bare option", args: []string{"-v"}, code: 1},
		{name: "a path", args: []string{"gw:/etc"}, code: 1},
		{name: "two words", args: []string{"gw rm"}, code: 1},
		{name: "a second line", args: []string{"gw\n-oProxyCommand=x"}, code: 1},
		{name: "a command", args: []string{"gw;id"}, code: 1},
		{name: "a quote", args: []string{"gw'"}, code: 1},
		{name: "staging outside /data", args: []string{"gw"}, env: "DEPLOY_TEST_DIR_SAYS=/", code: 1, calls: "build, ssh gw"},
		{name: "staging with a quote", args: []string{"gw"}, env: "DEPLOY_TEST_DIR_SAYS=/data/sidegate-dev.ab'; x", code: 1, calls: "build, ssh gw"},
		{name: "staging too long", args: []string{"gw"}, env: "DEPLOY_TEST_DIR_SAYS=/data/sidegate-dev.abcdefg", code: 1, calls: "build, ssh gw"},
		{name: "staging one level up", args: []string{"gw"}, env: "DEPLOY_TEST_DIR_SAYS=/data/sidegate-dev.ab/../", code: 1, calls: "build, ssh gw"},
	} {
		t.Run(c.name, func(t *testing.T) {
			r := newDevRig(t)
			code, out := r.run(t, c.args, c.env)
			if code != c.code || r.calls() != c.calls {
				t.Errorf("exit %d, ran %q, want %d and %q\n%s", code, r.calls(), c.code, c.calls, out)
			}
		})
	}
}
