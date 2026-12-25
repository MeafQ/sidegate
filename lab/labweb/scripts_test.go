package main

import (
	"cmp"
	"crypto/sha256"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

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

// quick.sh ended by a signal, alone or with its group as Ctrl-C sends it, ends all that both halves run, and leaves nothing.
func TestQuickEndsBothHalvesOnASignal(t *testing.T) {
	hang := `echo $$ >>"$PIDS"; exec sleep 60`
	for _, shell := range []string{"sh", "dash", "bash"} {
		for _, c := range []struct {
			name   string
			signal syscall.Signal
			group  bool
		}{{"TERM", syscall.SIGTERM, false}, {"HUP", syscall.SIGHUP, false}, {"INT to the group", syscall.SIGINT, true}} {
			t.Run(shell+" "+c.name, func(t *testing.T) {
				t.Parallel()
				root, _ := stubbed(t, []string{"quick.sh"}, map[string]string{"npm": hang, "node": "echo v1.2.3"})
				write(t, filepath.Join(root, "scripts/check-skeleton.sh"), []byte("#!/bin/sh\n"+hang+"\n"))
				os.Chmod(filepath.Join(root, "scripts/check-skeleton.sh"), 0o755)
				write(t, filepath.Join(root, ".nvmrc"), []byte("1.2.3\n"))
				tmp, pids := t.TempDir(), filepath.Join(root, "pids")
				if err := os.MkdirAll(filepath.Join(root, "web"), 0o755); err != nil {
					t.Fatal(err)
				}
				// A caller running under nohup or a background harness may have SIGHUP/SIGINT ignored, which POSIX
				// forbids a non-interactive shell from trapping; restore default dispositions before execing the shell.
				cmd := exec.Command("perl", "-e", `$SIG{HUP} = $SIG{INT} = $SIG{TERM} = "DEFAULT"; exec @ARGV or die $!`, shell, filepath.Join(root, "scripts/quick.sh"))
				cmd.Env = []string{"PATH=" + filepath.Join(filepath.Dir(root), "bin") + ":" + os.Getenv("PATH"), "TMPDIR=" + tmp, "PIDS=" + pids}
				cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
				if err := cmd.Start(); err != nil {
					t.Fatal(err)
				}
				var running []string
				for end := time.Now().Add(10 * time.Second); len(running) < 2; time.Sleep(20 * time.Millisecond) {
					if time.Now().After(end) {
						cmd.Process.Signal(syscall.SIGTERM)
						t.Fatalf("only %v started", running)
					}
					b, _ := os.ReadFile(pids)
					running = strings.Fields(string(b))
				}
				to := cmd.Process.Pid
				if c.group {
					to = -to
				}
				started := time.Now()
				if err := syscall.Kill(to, c.signal); err != nil {
					t.Fatal(err)
				}
				cmd.Wait()
				if got, want := cmd.ProcessState.ExitCode(), 128+int(c.signal); got != want || time.Since(started) > 10*time.Second {
					t.Errorf("exited %d after %s, want %d at once", got, time.Since(started), want)
				}
				for _, p := range running {
					pid, _ := strconv.Atoi(p)
					// Its parent may have gone first, which leaves init to reap it.
					for end := time.Now().Add(5 * time.Second); syscall.Kill(pid, 0) == nil; time.Sleep(20 * time.Millisecond) {
						if time.Now().After(end) {
							t.Errorf("%d still runs", pid)
							syscall.Kill(pid, syscall.SIGKILL)
							break
						}
					}
				}
				if left := names(t, tmp); len(left) != 0 {
					t.Errorf("left %v", left)
				}
			})
		}
	}
}

// A build of the page replaces the last whole, and one that fails or is interrupted leaves it. What a build killed at any
// point of the swap left is put right by the next, even one that itself fails.
func TestBuildPageSwapsThePageInWhole(t *testing.T) {
	for _, c := range []struct {
		name, vite, want string
		left             func(page, dist string) error // what a killed build left
	}{
		{name: "built", want: "new"},
		{name: "failed", vite: "exit 1", want: "old"},
		{name: "interrupted", vite: "kill -TERM $PPID", want: "old"},
		{name: "after one killed as it built", want: "new", left: func(_, dist string) error {
			return os.MkdirAll(filepath.Join(dist, "page.new/part"), 0o755)
		}},
		{name: "after one killed with the page aside", want: "new", left: func(page, dist string) error {
			return os.Rename(page, filepath.Join(dist, "page.old"))
		}},
		{name: "failed after one killed with the page aside", vite: "exit 1", want: "old", left: func(page, dist string) error {
			return os.Rename(page, filepath.Join(dist, "page.old"))
		}},
		{name: "after one killed before it removed the last page", want: "new", left: func(page, dist string) error {
			return os.CopyFS(filepath.Join(dist, "page.old"), os.DirFS(page))
		}},
	} {
		t.Run(c.name, func(t *testing.T) {
			root, run := pageRepo(t, c.vite)
			page, dist := filepath.Join(root, "cmd/sidegated/page"), filepath.Join(root, "dist")
			if c.left != nil {
				if err := cmp.Or(os.MkdirAll(dist, 0o755), c.left(page, dist)); err != nil {
					t.Fatal(err)
				}
			}
			got, err := run(nil, "build-page.sh")
			if (err == nil) != (c.want == "new") {
				t.Errorf("%v\n%s", err, got)
			}
			if held := names(t, page); !slices.Equal(held, []string{".gitignore", c.want}) {
				t.Errorf("the page holds %v, want .gitignore and %s", held, c.want)
			}
			if left := names(t, dist); slices.Contains(left, "page.old") || err == nil && !slices.Equal(left, []string{"page.lock"}) {
				t.Errorf("dist is left with %v", left)
			}
		})
	}
}

// A new page that can't be put in place leaves the last one there at once, not only once the next build puts it back.
func TestBuildPagePutsTheLastPageBack(t *testing.T) {
	root, run := pageRepo(t, "")
	mv := filepath.Join(filepath.Dir(root), "bin/mv")
	write(t, mv, []byte("#!/bin/sh\ncase $1 in */page.new) exit 1 ;; esac\nexec /bin/mv \"$@\"\n"))
	os.Chmod(mv, 0o755)
	if got, err := run(nil, "build-page.sh"); err == nil || !strings.Contains(got, "the last one stays") {
		t.Errorf("%v\n%s", err, got)
	}
	if held := names(t, filepath.Join(root, "cmd/sidegated/page")); !slices.Equal(held, []string{".gitignore", "old"}) {
		t.Errorf("the page holds %v", held)
	}
}

// Builds started at once run one at a time, and none finds another's half done.
func TestBuildPageRunsOneAtATime(t *testing.T) {
	root, run := pageRepo(t, `mkdir "$HOME/building" || exit; sleep 0.1; rmdir "$HOME/building"`)
	var builds sync.WaitGroup
	for range 5 {
		builds.Go(func() {
			if got, err := run(nil, "build-page.sh"); err != nil {
				t.Errorf("%v\n%s", err, got)
			}
		})
	}
	builds.Wait()
	if held := names(t, filepath.Join(root, "cmd/sidegated/page")); !slices.Equal(held, []string{".gitignore", "new"}) {
		t.Errorf("the page holds %v", held)
	}
}

// pageRepo holds a page of one file, old, and build-page.sh with a Vite that writes one, new, and then does as vite says.
func pageRepo(t *testing.T, vite string) (root string, run func(env []string, args ...string) (string, error)) {
	t.Helper()
	root, run = stubbed(t, []string{"build-page.sh"}, map[string]string{
		"npx": `while [ "$1" != --outDir ]; do shift; done; mkdir "$2" && echo page >"$2/new" || exit; ` + vite})
	write(t, filepath.Join(root, "cmd/sidegated/page/.gitignore"), []byte("*\n"))
	write(t, filepath.Join(root, "cmd/sidegated/page/old"), nil)
	if err := os.MkdirAll(filepath.Join(root, "web"), 0o755); err != nil {
		t.Fatal(err)
	}
	return root, run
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
	page := filepath.Join(root, "cmd/sidegated/page")
	const index = `<script src="/sidegate/theme.js"></script><script type="module" src="/sidegate/assets/a.js"></script><link rel="stylesheet" href="/sidegate/assets/a.css">`
	const relative = "<script\n type=\"module\" src=\"./assets/a.js\"></script><link rel=\"stylesheet\" href=\"assets/a.css?v=1\"><link rel=\"manifest\" href=\"assets/a.json\">"
	for _, c := range []struct {
		name, says string // what it lacks, or "" when it's bundled
		files      map[string]string
	}{
		{"no page", "index.html", nil},
		{"an empty index.html", "index.html", map[string]string{"index.html": "", "assets/a.js": "js"}},
		{"an index.html that loads no script", "script in index.html", map[string]string{"index.html": "page", "assets/a.js": "js"}},
		{"another script than it loads", "assets/a.js", map[string]string{"index.html": index, "assets/b.js": "js", "assets/a.css": "css"}},
		{"an empty script", "assets/a.js", map[string]string{"index.html": index, "assets/a.js": "", "assets/a.css": "css"}},
		{"a directory for its script", "assets/a.js", map[string]string{"index.html": index, "assets/a.js/x": "js", "assets/a.css": "css"}},
		{"no style", "assets/a.css", map[string]string{"index.html": index, "assets/a.js": "js"}},
		{"a script only preloaded", "script in index.html", map[string]string{"index.html": `<link rel="modulepreload" href="/sidegate/assets/a.js"><script>run()</script>`, "assets/a.js": "js"}},
		{"a script with css src", "script in index.html", map[string]string{"index.html": `<script src="assets/only.css"></script>`, "assets/only.css": "css"}},
		{"a script with href instead of src", "script in index.html", map[string]string{"index.html": `<script href="assets/unused.js"></script>`, "assets/unused.js": "js"}},
		{"a commented-out script", "script in index.html", map[string]string{"index.html": `<!-- <script src="assets/a.js"></script> -->`, "assets/a.js": "js"}},
		{"no style, named from here", "assets/a.css", map[string]string{"index.html": relative, "assets/a.js": "js"}},
		{"no script, named from here", "assets/a.js", map[string]string{"index.html": relative, "assets/a.css": "css"}},
		{"a whole page, named from here", "", map[string]string{"index.html": relative, "assets/a.js": "js", "assets/a.css": "css"}},
		{"a whole page", "", map[string]string{"index.html": index, "assets/a.js": "js", "assets/a.css": "css"}},
	} {
		os.RemoveAll(page)
		for f, body := range c.files {
			write(t, filepath.Join(page, f), []byte(body))
		}
		got, err := run(skip, "build-bundle.sh", "one")
		if c.says != "" && (err == nil || !strings.Contains(got, "has no "+c.says+";")) ||
			c.says == "" && (err != nil || !strings.Contains(got, "sidegate-one-arm64.tar.gz")) || strings.Contains(got, "built the page") {
			t.Errorf("%s: %v, want a refusal for %q\n%s", c.name, err, c.says, got)
		}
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
