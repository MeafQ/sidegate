package main

import (
	"cmp"
	"crypto/sha256"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

// stubbed is a repository holding the scripts named, and a bin of stubs that each log what they were called with to log.
func stubbed(t *testing.T, scripts []string, bin map[string]string) (root string, run func(env []string, args ...string) (string, error)) {
	t.Helper()
	dir := t.TempDir()
	root = filepath.Join(dir, "repo")
	for _, f := range scripts {
		write(t, filepath.Join(root, "scripts", f), file(t, repo, "scripts", f))
		os.Chmod(filepath.Join(root, "scripts", f), 0o755)
	}
	for name, body := range bin {
		write(t, filepath.Join(dir, "bin", name), []byte("#!/bin/sh\n"+body+"\n"))
		os.Chmod(filepath.Join(dir, "bin", name), 0o755)
	}
	return root, func(env []string, args ...string) (string, error) {
		cmd := exec.Command("sh", append([]string{filepath.Join(root, "scripts", args[0])}, args[1:]...)...)
		cmd.Env = append([]string{"PATH=" + filepath.Join(dir, "bin") + ":" + os.Getenv("PATH"), "HOME=" + dir, "LOG=" + filepath.Join(dir, "log")}, env...)
		os.Remove(filepath.Join(dir, "log"))
		out, err := cmd.CombinedOutput()
		b, _ := os.ReadFile(filepath.Join(dir, "log"))
		return string(out) + "\n--log--\n" + string(b), err
	}
}

// Each mode of quick.sh runs its half or halves, the browser suite only when full, and Go's tests afresh when full or on
// CI. Either half's failure fails a run of both.
func TestQuickRunsWhatItsModeSays(t *testing.T) {
	root, run := stubbed(t, []string{"quick.sh"}, map[string]string{
		"go":   `echo "go $*" >>"$LOG"; [ "$BREAK" != "go $1" ]`,
		"node": `[ "$1" != -v ] || { echo "${NODE:-v1.2.3}"; exit; }; echo "node $*" >>"$LOG"`,
		"npm":  `echo "npm $*" >>"$LOG"; [ "$BREAK" != "npm $1" ]`,
	})
	for _, f := range []string{"check-skeleton.sh", "check-writes.sh"} {
		write(t, filepath.Join(root, "scripts", f), []byte("#!/bin/sh\n"))
		os.Chmod(filepath.Join(root, "scripts", f), 0o755)
	}
	for _, d := range []string{"web", "lab/labweb"} {
		if err := os.MkdirAll(filepath.Join(root, d), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	write(t, filepath.Join(root, ".nvmrc"), []byte("1.2.3\n"))
	const (
		cached, fresh = "go test -short ./...\n", "go test -short -count=1 ./...\n"
		page, e2e     = "npm run -s test:contract\n", "npm run -s test:e2e\n"
		warning       = "WARNING: Node is v9.0.0"
	)
	for _, c := range []struct {
		name, mode  string
		env         []string
		has, hasNot []string
		fails       bool
	}{
		{name: "no mode", has: []string{cached, page, "go: PASS", "page: PASS"}, hasNot: []string{e2e}},
		{name: "both", mode: "both", has: []string{cached, page}, hasNot: []string{e2e}},
		{name: "go", mode: "go", has: []string{cached}, hasNot: []string{page}},
		{name: "go on CI", mode: "go", env: []string{"CI=true"}, has: []string{fresh}, hasNot: []string{page}},
		{name: "go-full", mode: "go-full", has: []string{fresh}, hasNot: []string{page}},
		{name: "page", mode: "page", has: []string{page}, hasNot: []string{"go test", e2e, "WARNING"}},
		{name: "page-full", mode: "page-full", has: []string{page, e2e}, hasNot: []string{"go test"}},
		{name: "full", mode: "full", has: []string{fresh, page, e2e}},
		{name: "a Go failure", env: []string{"BREAK=go test"}, has: []string{"FAIL: go\n", page}, fails: true},
		{name: "a page failure", env: []string{"BREAK=npm test"}, has: []string{"FAIL: page\n", cached}, hasNot: []string{page}, fails: true},
		{name: "another Node", mode: "page", env: []string{"NODE=v9.0.0"}, has: []string{warning, page}},
		{name: "another Node, held to it", mode: "page", env: []string{"NODE=v9.0.0", "STRICT_NODE=1"}, has: []string{warning}, hasNot: []string{page}, fails: true},
		{name: "an unknown mode", mode: "fast", has: []string{"usage: "}, hasNot: []string{"go test", page}, fails: true},
	} {
		t.Run(c.name, func(t *testing.T) {
			args := []string{"quick.sh"}
			if c.mode != "" {
				args = append(args, c.mode)
			}
			got, err := run(c.env, args...)
			if (err != nil) != c.fails {
				t.Errorf("%v, want a failure %t", err, c.fails)
			}
			for _, want := range c.has {
				if !strings.Contains(got, want) {
					t.Errorf("no %q", want)
				}
			}
			for _, not := range c.hasNot {
				if strings.Contains(got, not) {
					t.Errorf("has %q", not)
				}
			}
			if last := strings.LastIndex(got, "go test"); last >= 0 && err == nil && !strings.HasPrefix(got[last:], fresh) {
				t.Errorf("lab/labweb's tests may come from the cache")
			}
			if t.Failed() {
				t.Log(got)
			}
		})
	}
}

// A build of the page replaces the last whole, and one that fails or is interrupted leaves it.
func TestBuildPageSwapsThePageInWhole(t *testing.T) {
	for _, c := range []struct{ name, vite, want string }{
		{"built", "", "new"},
		{"failed", "exit 1", "old"},
		{"interrupted", "kill -TERM $PPID", "old"},
	} {
		t.Run(c.name, func(t *testing.T) {
			root, run := stubbed(t, []string{"build-page.sh"}, map[string]string{
				"npx": `while [ "$1" != --outDir ]; do shift; done; mkdir -p "$2" && echo page >"$2/new" || exit; ` + cmp.Or(c.vite, "exit 0")})
			page := filepath.Join(root, "cmd/sidegated/page")
			write(t, filepath.Join(page, ".gitignore"), []byte("*\n"))
			write(t, filepath.Join(page, "old"), nil)
			if err := os.MkdirAll(filepath.Join(root, "web"), 0o755); err != nil {
				t.Fatal(err)
			}
			got, err := run(nil, "build-page.sh")
			if (err == nil) != (c.want == "new") {
				t.Errorf("%v\n%s", err, got)
			}
			if held := names(t, page); !slices.Equal(held, []string{".gitignore", c.want}) {
				t.Errorf("the page holds %v, want .gitignore and %s", held, c.want)
			}
			if left := names(t, filepath.Join(root, "dist")); len(left) != 0 {
				t.Errorf("dist is left with %v", left)
			}
		})
	}
}

func names(t *testing.T, dir string) (all []string) {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		all = append(all, e.Name())
	}
	return all
}

// SKIP_PAGE_BUILD=1 bundles the page already built, and refuses a checkout that has none.
func TestBuildBundleTakesABuiltPage(t *testing.T) {
	root, run := stubbed(t, []string{"build-bundle.sh"}, map[string]string{
		"go": `while [ "$1" != -o ]; do shift; done; echo daemon >"$2"`})
	write(t, filepath.Join(root, "scripts/build-page.sh"), []byte("#!/bin/sh\necho built the page\n"))
	os.Chmod(filepath.Join(root, "scripts/build-page.sh"), 0o755)
	write(t, filepath.Join(root, "deploy/xray.pin"), []byte("XRAY_VERSION=v1\nXRAY_SHA256="+fmt.Sprintf("%x", sha256.Sum256([]byte("xray")))+"\n"))
	write(t, filepath.Join(root, "dist/xray-v1/xray"), []byte("xray"))
	if err := os.MkdirAll(filepath.Join(root, "web/node_modules"), 0o755); err != nil {
		t.Fatal(err)
	}
	skip := []string{"SKIP_PAGE_BUILD=1"}
	if got, err := run(nil, "build-bundle.sh", "one"); err != nil || !strings.Contains(got, "built the page") {
		t.Fatalf("by default: %v\n%s", err, got)
	}
	if got, err := run(skip, "build-bundle.sh", "one"); err == nil || !strings.Contains(got, "has no built page") {
		t.Fatalf("with no page: %v\n%s", err, got)
	}
	write(t, filepath.Join(root, "cmd/sidegated/page/index.html"), []byte("page"))
	write(t, filepath.Join(root, "cmd/sidegated/page/assets/a.js"), []byte("js"))
	if got, err := run(skip, "build-bundle.sh", "one"); err != nil || strings.Contains(got, "built the page") || !strings.Contains(got, "sidegate-one-arm64.tar.gz") {
		t.Fatalf("with a page: %v\n%s", err, got)
	}
}

// release-ci.sh takes a branch push's word for its commit, so only a PR's run may be cancelled or share a group: one that
// waits in a group is cancelled by the next even where cancel-in-progress is off.
func TestABranchPushsCIIsNeverCancelled(t *testing.T) {
	var w struct {
		Concurrency map[string]string
	}
	if err := yaml.Unmarshal(file(t, repo, ".github/workflows", "ci.yml"), &w); err != nil {
		t.Fatal(err)
	}
	if got := w.Concurrency["cancel-in-progress"]; got != "${{ github.event_name == 'pull_request' }}" {
		t.Errorf("ci.yml cancels a run in progress if %q", got)
	}
	if got := w.Concurrency["group"]; got != "${{ github.workflow }}-${{ github.event_name == 'pull_request' && github.ref || github.run_id }}" {
		t.Errorf("ci.yml's runs are grouped by %q", got)
	}
}

// Every job takes its Node from .nvmrc.
func TestTheWorkflowsTakeNodeFromOneFile(t *testing.T) {
	for _, f := range []string{"ci.yml", "release.yml", "pages.yml"} {
		var w struct {
			Jobs map[string]struct{ Steps []step }
		}
		if err := yaml.Unmarshal(file(t, repo, ".github/workflows", f), &w); err != nil {
			t.Fatal(err)
		}
		seen := 0
		for name, j := range w.Jobs {
			for _, s := range j.Steps {
				if !strings.HasPrefix(s.Uses, "actions/setup-node@") {
					continue
				}
				seen++
				if s.With["node-version-file"] != ".nvmrc" || s.With["node-version"] != "" {
					t.Errorf("%s's %s job sets up Node with %v", f, name, s.With)
				}
			}
		}
		if seen == 0 {
			t.Errorf("%s sets up no Node", f)
		}
	}
}
