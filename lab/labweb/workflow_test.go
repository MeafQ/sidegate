package main

import (
	"cmp"
	"encoding/json"
	"fmt"
	"maps"
	"math/rand/v2"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"testing"

	"gopkg.in/yaml.v3"
)

// Run the workflow's own shell steps with bash -e. A pushed tag runs check-ci, then build, release and channel,
// and Run workflow runs channel alone. Each job starts in a new checkout and gets another's files only as an
// artifact. Only the tag ancestry check stubs git. The channel
// pushes to a bare repository. The gh stub lists "TAG DRAFT PRERELEASE" rows, honours --limit
// and answers -q with jq, and answers for ci.yml's runs. The build stubs log and write sidegate.json and SHA256SUMS.

const (
	tagStep     = "The tag is a new release version"
	branchStep  = "The tag is on its branch"
	publishStep = "Publish"
	channelStep = "Point the rc channel at the highest release"
	ciStep      = "Branch CI on the tag's commit"
	sum         = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
)

// ghStub logs to $SIDEGATE_TEST_CI_LOG what a run asked GitHub, keeps the releases in $SIDEGATE_TEST_RELEASES
// and their assets in $SIDEGATE_TEST_ASSETS/TAG. $SIDEGATE_TEST_LIST is how list answers: "fails",
// "fails-after-build", "truncated" (a line short of its count), "empty", "reversed", or as stored.
// At download, $SIDEGATE_TEST_FAIL can fail the read or let a competing publisher win the push.
// ci.yml's runs are "ID BRANCH STATUS CONCLUSION" lines in $SIDEGATE_TEST_RUNS, newest first, a conclusion not yet
// in as "-": api lists them all, as if they were the ones its query names, and watch ends the one it waits on as
// $SIDEGATE_TEST_WATCH says, a conclusion for any run or "ID:CONCLUSION ..." for each.
const ghStub = `log=$SIDEGATE_TEST_CI_LOG state=$SIDEGATE_TEST_RELEASES assets=$SIDEGATE_TEST_ASSETS runs=$SIDEGATE_TEST_RUNS
case "$1 ${2:-}" in
"api "*)
	echo "api $2" >>"$log"
	[ "$3" = --jq ] || exit 2
	jq -R -s 'split("\n") | map(select(length > 0) | split(" ") | {id: (.[0] | tonumber), head_branch: .[1], status: .[2], conclusion: (if .[3] == "-" then null else .[3] end)}) | {workflow_runs: .}' "$runs" | jq -r "$4"
	exit ;;
"run watch")
	echo "watch $3" >>"$log"
	ends=${SIDEGATE_TEST_WATCH#*"$3":}
	ends=${ends%% *}
	awk -v id="$3" -v c="$ends" '$1 == id { $3 = "completed"; $4 = c } { print }' "$runs" >"$runs.new" && mv "$runs.new" "$runs"
	[ "$ends" = success ]
	exit ;;
"repo view") case $3 in *other.git) echo https://github.test/OWNER/other ;; *elsewhere.git) echo https://elsewhere.test/OWNER/sidegate ;; *) echo https://github.test/OWNER/sidegate ;; esac; exit ;;
"run view")
	awk -v id="$3" '$1 == id && $4 != "-" { print $4 }' "$runs"
	exit ;;
esac
[ "$1" = release ] || exit 2
cmd=$2
shift 2
tag=
case ${1:-} in -*|"") ;; *) tag=$1; shift ;; esac
q=. limit=30 dir=. pre= draft= latest=- patterns= files=
while [ $# -gt 0 ]; do
	case $1 in
	--prerelease) pre=true ;; --prerelease=*) pre=${1#*=} ;;
	--draft) draft=true ;; --draft=*) draft=${1#*=} ;;
	--latest=*) latest=${1#*=} ;;
	--title|--notes-file|--json) shift ;;
	-q) q=$2; shift ;;
	--limit) limit=$2; shift ;;
	--dir) dir=$2; shift ;;
	--pattern) patterns="$patterns $2"; shift ;;
	--verify-tag|--yes) ;;
	-*) echo "gh stub: unknown flag $1" >&2; exit 2 ;;
	*) files="$files $1" ;;
	esac
	shift
done
has() { [ -n "$(awk -v t="$tag" '$1 == t' "$state")" ]; }
set_state() { awk -v t="$tag" -v c="$1" -v v="$2" '$1 == t { $c = v } { print }' "$state" >"$state.new" && mv "$state.new" "$state"; }
json() { jq -R -s 'split("\n") | map(select(length > 0) | split(" ") | {tagName: .[0], isDraft: (.[1] == "true"), isPrerelease: (.[2] == "true")})'; }
case $cmd in
list)
	echo list >>"$log"
	case ${SIDEGATE_TEST_LIST:-} in
	fails) exit 1 ;;
	fails-after-build) ! grep -q '^build$' "$log" || { echo "HTTP 502: Bad Gateway (https://api.github.com/graphql)" >&2; exit 1; } ;;
	empty) exit 0 ;;
	esac
	if [ "${SIDEGATE_TEST_LIST:-}" = reversed ]; then order="sed -n 1!G;h;\$p"; else order=cat; fi
	answer=$($order "$state" | head -n "$limit" | json | jq -r "$q")
	if [ "${SIDEGATE_TEST_LIST:-}" = truncated ]; then printf '%s\n' "$answer" | sed '$d'; else printf '%s\n' "$answer"; fi ;;
view)
	has || { echo "release not found" >&2; exit 1; }
	awk -v t="$tag" '$1 == t' "$state" | json | jq -r '.[0] | '"$q" ;;
delete)
	echo "delete $tag" >>"$log"
	awk -v t="$tag" '$1 != t' "$state" >"$state.new" && mv "$state.new" "$state"
	rm -rf "${assets:?}/$tag" ;;
create)
	echo "create $tag pre=${pre:-false}" >>"$log"
	! has || { echo "a release with the same tag name already exists: $tag" >&2; exit 1; }
	{ echo "$tag ${draft:-false} ${pre:-false}"; cat "$state"; } >"$state.new" && mv "$state.new" "$state"
	mkdir -p "$assets/$tag"
	for f in $files; do cp "$f" "$assets/$tag/"; done ;;
edit)
	echo "edit $tag latest=$latest pre=$pre" >>"$log"
	case $latest in true|false) ;; *) echo "--latest is $latest" >&2; exit 1 ;; esac
	[ -z "$draft" ] || set_state 2 "$draft"
	[ -z "$pre" ] || set_state 3 "$pre" ;;
download)
	echo "download $tag" >>"$log"
	has || { echo "release not found" >&2; exit 1; }
	case $SIDEGATE_TEST_FAIL in
	download) exit 1 ;;
	race)
		# Publish the draft and run its channel job before the first job can push.
		if grep -q ' true ' "$state"; then
			sed 's/ true / false /' "$state" >"$state.new" && mv "$state.new" "$state"
			SIDEGATE_TEST_FAIL= scripts/release-channel.sh || exit 1
		fi ;;
	esac
	got=0
	for p in $patterns; do
		[ -f "$assets/$tag/$p" ] || continue
		[ ! -e "$dir/$p" ] || { echo "$dir/$p already exists" >&2; exit 1; }
		cp "$assets/$tag/$p" "$dir/$p" && got=1
	done
	[ $got = 1 ] || { echo "no assets match the file pattern" >&2; exit 1; } ;;
*) exit 2 ;;
esac`

// gitStub answers for origin's branches as $SIDEGATE_TEST_BRANCHES has them, "BRANCH:HOLDS ...": HOLDS is
// yes when the branch holds the tag's commit, no when not, and fails when git can't say.
const gitStub = `branch() { b=${1#refs/remotes/origin/}; echo "${b%^\{commit\}}"; }
case $1 in
rev-parse) b=$(branch "$4"); case " $SIDEGATE_TEST_BRANCHES " in *" $b:"*) echo 0123abcd ;; *) exit 1 ;; esac ;;
merge-base)
	b=$(branch "$4")
	case " $SIDEGATE_TEST_BRANCHES " in *" $b:yes "*) exit 0 ;; *" $b:fails "*) echo "fatal: bad object" >&2; exit 128 ;; *) exit 1 ;; esac ;;
*) exit 2 ;;
esac`

// manifest is the sidegate.json release-files.sh writes for tag.
func manifest(tag string) string {
	return fmt.Sprintf(`{"version":"%s","bundle":"sidegate-%s-arm64.tar.gz","size":1,"sha256":"%s","core":"%s"}`+"\n", tag, tag, sum, sum)
}

var (
	ciOnce sync.Once
	ciDir  string
	ciErr  error
)

// ciStubs is the release workflow's runner: gh, git and the two build scripts, written once.
func ciStubs(t *testing.T) string {
	t.Helper()
	ciOnce.Do(func() {
		// Under the shared stubs, so TestMain removes it.
		ciDir = filepath.Join(stubs(t), "release-ci")
		if ciErr = os.MkdirAll(filepath.Join(ciDir, "branch"), 0o755); ciErr != nil {
			return
		}
		files := fmt.Sprintf(`echo files >>"$SIDEGATE_TEST_CI_LOG"; mkdir -p "$4/files" && echo notes >"$4/NOTES.md" && echo x >"$4/files/install.sh" &&
printf '{"version":"%%s","bundle":"sidegate-%%s-arm64.tar.gz","size":1,"sha256":"%s","core":"%s"}\n' "$1" "$1" >"$4/files/sidegate.json" &&
echo "%s  sidegate-$1-arm64.tar.gz" >"$4/files/SHA256SUMS"`, sum, sum, sum)
		for name, body := range map[string]string{
			"gh": ghStub, "branch/git": gitStub,
			"build-bundle.sh":  `echo build >>"$SIDEGATE_TEST_CI_LOG"; echo "dist/sidegate-$1-arm64.tar.gz"`,
			"release-files.sh": files,
		} {
			if ciErr = os.WriteFile(filepath.Join(ciDir, name), []byte("#!/bin/sh\n"+body+"\n"), 0o755); ciErr != nil {
				return
			}
		}
	})
	if ciErr != nil {
		t.Fatal(ciErr)
	}
	return ciDir
}

type step struct {
	Name, Uses, Run string
	With, Env       map[string]string
}

// needs is a job's needs, one job or a list of them.
type needs []string

func (n *needs) UnmarshalYAML(v *yaml.Node) error {
	if v.Kind == yaml.ScalarNode {
		*n = needs{v.Value}
		return nil
	}
	return v.Decode((*[]string)(n))
}

type job struct {
	If          string
	Needs       needs
	Permissions map[string]string
	Concurrency struct {
		Group            string
		CancelInProgress bool `yaml:"cancel-in-progress"`
	}
	Steps []step
}

func workflowJobs(t *testing.T) map[string]job {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(repo, ".github/workflows/release.yml"))
	if err != nil {
		t.Fatal(err)
	}
	var w struct {
		Jobs map[string]job
	}
	if err := yaml.Unmarshal(b, &w); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"build", "release", "channel"} {
		if len(w.Jobs[name].Steps) == 0 {
			t.Fatalf("release.yml has no %s job steps", name)
		}
	}
	return w.Jobs
}

// rig is GitHub and a runner for one pushed tag: the releases, their assets, and what the run asked.
type rig struct {
	dir, tag, list, fail, branches string
	event, ref                     string // the run's event, push or workflow_dispatch, and its ref
	runs, watch                    string // ci.yml's runs, as the gh stub reads them, and how a watched one ends

	scripts map[string]string // what a checkout's scripts link to
}

type workflowRun struct {
	stopped, stderr string // the step that failed and what it said, or "" when every step passed
	stdout          map[string]string
	output          string // what the steps wrote to $GITHUB_OUTPUT
	log             []string
}

var expression = regexp.MustCompile(`\$\{\{\s*(.*?)\s*\}\}`)

// newRig has releases already on GitHub, each "TAG [draft] [pre] [bad] [bare] [assets]": a bad one's
// sidegate.json names another version, and a bare one has no assets. Past a hundred releases only those
// marked assets have any, so a long list stays quick to write.
func newRig(t *testing.T, tag string, releases []string) *rig {
	t.Helper()
	abs, err := filepath.Abs(repo)
	if err != nil {
		t.Fatal(err)
	}
	ci := ciStubs(t)
	r := &rig{dir: t.TempDir(), tag: tag, branches: "main:yes", event: "push", ref: "refs/tags/" + tag}
	r.scripts = map[string]string{"build-bundle.sh": filepath.Join(ci, "build-bundle.sh"), "release-files.sh": filepath.Join(ci, "release-files.sh")}
	for _, f := range []string{"release-latest.sh", "release-version.sh", "release-list.sh", "release-branch.sh", "release-channel.sh", "release-ci.sh", "release-tag.sh"} {
		r.scripts[f] = filepath.Join(abs, "scripts", f)
	}
	r.git(t, "init", "-q", "--bare")
	var state strings.Builder
	for _, rel := range releases {
		f := strings.Fields(rel)
		fmt.Fprintf(&state, "%s %v %v\n", f[0], slices.Contains(f, "draft"), slices.Contains(f, "pre"))
		if slices.Contains(f, "bare") || len(releases) > 100 && !slices.Contains(f, "assets") {
			continue
		}
		version := f[0]
		if slices.Contains(f, "bad") {
			version = "v0.0.0"
		}
		write(t, filepath.Join(r.dir, "assets", f[0], "sidegate.json"), []byte(manifest(version)))
		write(t, filepath.Join(r.dir, "assets", f[0], "SHA256SUMS"), []byte(sum+"  sidegate-"+f[0]+"-arm64.tar.gz\n"))
	}
	write(t, filepath.Join(r.dir, "releases"), []byte(state.String()))
	write(t, filepath.Join(r.dir, "log"), nil)
	return r
}

// checkout is a job's own: the scripts, and nothing an earlier job made.
func (r *rig) checkout(t *testing.T) {
	t.Helper()
	at := filepath.Join(r.dir, "work/scripts")
	os.RemoveAll(filepath.Dir(at))
	os.MkdirAll(at, 0o755)
	for f, from := range r.scripts {
		if err := os.Symlink(from, filepath.Join(at, f)); err != nil {
			t.Fatal(err)
		}
	}
}

// artifact keeps a job's files or takes them back, as the action s uses does. Any other action does nothing here.
func (r *rig) artifact(t *testing.T, s step) {
	t.Helper()
	kept, path := filepath.Join(r.dir, "artifacts", s.With["name"]), filepath.Join(r.dir, "work", s.With["path"])
	var err error
	switch action, _, _ := strings.Cut(s.Uses, "@"); action {
	case "actions/upload-artifact":
		os.RemoveAll(kept)
		err = os.CopyFS(kept, os.DirFS(path))
	case "actions/download-artifact":
		err = os.CopyFS(path, os.DirFS(kept))
	}
	if err != nil {
		t.Fatalf("%s: %v", s.Uses, err)
	}
}

// env starts what the run asks GitHub afresh, and is what the stubs and a runner's own steps read.
func (r *rig) env(t *testing.T) []string {
	t.Helper()
	write(t, filepath.Join(r.dir, "log"), nil)
	write(t, filepath.Join(r.dir, "runs"), []byte(r.runs))
	write(t, filepath.Join(r.dir, "output"), nil)
	return []string{
		"PATH=" + ciStubs(t) + ":" + os.Getenv("PATH"), "HOME=" + r.dir, "TMPDIR=" + r.dir,
		"GITHUB_REF_NAME=" + r.tag, "GITHUB_REF=" + r.ref, "GITHUB_EVENT_NAME=" + r.event, "GITHUB_SHA=0123abcd", "GITHUB_SERVER_URL=https://github.test", "GITHUB_REPOSITORY=OWNER/sidegate",
		"GIT_REMOTE=" + filepath.Join(r.dir, "remote.git"),
		"SIDEGATE_TEST_CI_LOG=" + filepath.Join(r.dir, "log"), "SIDEGATE_TEST_RELEASES=" + filepath.Join(r.dir, "releases"),
		"SIDEGATE_TEST_ASSETS=" + filepath.Join(r.dir, "assets"), "SIDEGATE_TEST_LIST=" + r.list,
		"SIDEGATE_TEST_FAIL=" + r.fail, "SIDEGATE_TEST_BRANCHES=" + r.branches,
		"SIDEGATE_TEST_RUNS=" + filepath.Join(r.dir, "runs"), "SIDEGATE_TEST_WATCH=" + r.watch, "GITHUB_OUTPUT=" + filepath.Join(r.dir, "output"),
	}
}

// asked is what the run asked GitHub, a request a line, its spaces as underscores.
func (r *rig) asked(t *testing.T) (log []string) {
	t.Helper()
	for l := range strings.Lines(string(file(t, r.dir, "", "log"))) {
		log = append(log, strings.ReplaceAll(strings.TrimSpace(l), " ", "_"))
	}
	return log
}

// run runs the jobs named in order, as a run pushed now would, stopping at the first step that fails.
func (r *rig) run(t *testing.T, jobs ...string) workflowRun {
	t.Helper()
	github := map[string]string{"github.token": "a-token", "github.repository": "OWNER/sidegate", "github.ref_name": r.tag,
		"github.server_url": "https://github.test", "github.event_name": r.event, "github.ref": r.ref}
	env := r.env(t)
	all := workflowJobs(t)
	run := workflowRun{stdout: map[string]string{}}
	for _, name := range jobs {
		r.checkout(t)
		for i, s := range all[name].Steps {
			if s.Run == "" {
				r.artifact(t, s)
				continue
			}
			script := filepath.Join(r.dir, fmt.Sprintf("%s%d.sh", name, i))
			write(t, script, []byte(s.Run))
			cmd := exec.Command("bash", "-e", script)
			cmd.Dir = filepath.Join(r.dir, "work")
			cmd.Env = slices.Clone(env)
			if s.Name == branchStep {
				cmd.Env = append(cmd.Env, "PATH="+filepath.Join(ciStubs(t), "branch")+":"+os.Getenv("PATH"))
			}
			for k, v := range s.Env {
				v = expression.ReplaceAllStringFunc(v, func(e string) string {
					name := expression.FindStringSubmatch(e)[1]
					if _, ok := github[name]; !ok {
						t.Fatalf("step %q: no value for %s", s.Name, e)
					}
					return github[name]
				})
				cmd.Env = append(cmd.Env, k+"="+v)
			}
			var stdout, stderr strings.Builder
			cmd.Stdout, cmd.Stderr = &stdout, &stderr
			err := cmd.Run()
			run.stdout[s.Name] = stdout.String()
			if err != nil {
				run.stopped, run.stderr = s.Name, stderr.String()
				break
			}
		}
		if run.stopped != "" {
			break
		}
	}
	run.output = string(file(t, r.dir, "", "output"))
	run.log = r.asked(t)
	return run
}

func runWorkflow(t *testing.T, tag, list string, releases []string) workflowRun {
	t.Helper()
	r := newRig(t, tag, releases)
	r.list = list
	return r.run(t, "build", "release", "channel")
}

// releases is GitHub's list as "TAG DRAFT PRERELEASE" lines.
func (r *rig) releases(t *testing.T) []string {
	t.Helper()
	return strings.Split(strings.TrimSpace(string(file(t, r.dir, "", "releases"))), "\n")
}

func (r *rig) git(t *testing.T, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = r.dir
	cmd.Env = []string{"HOME=" + r.dir, "PATH=" + os.Getenv("PATH"), "GIT_DIR=" + filepath.Join(r.dir, "remote.git")}
	var stderr strings.Builder
	cmd.Stderr = &stderr
	b, err := cmd.Output()
	if err != nil {
		t.Fatalf("git %v: %v: %s", args, err, stderr.String())
	}
	return string(b)
}

// channel checks the entire tree and the winning release's exact bytes.
func (r *rig) channel(t *testing.T) string {
	t.Helper()
	if got := r.git(t, "ls-tree", "--name-only", "refs/heads/rc"); got != "sidegate.json\n" {
		t.Fatalf("rc holds %q", got)
	}
	b := r.git(t, "show", "refs/heads/rc:sidegate.json")
	var m struct{ Version string }
	if err := json.Unmarshal([]byte(b), &m); err != nil || b != string(file(t, r.dir, "assets/"+m.Version, "sidegate.json")) {
		t.Fatalf("rc's sidegate.json isn't a release's: %s", b)
	}
	return m.Version
}

func wrote(log []string) bool {
	return slices.ContainsFunc(log, func(l string) bool {
		return !strings.HasPrefix(l, "list") && !strings.HasPrefix(l, "download") && l != "build" && l != "files"
	})
}

// A release is published once, a candidate as a prerelease, and Latest is decided against every stable release
// published at that moment. A tag that can't be released stops before anything is built. Then rc points at the
// highest release published, whatever order GitHub lists them in.
func TestTheWorkflowPublishesATagOnceAndMarksLatestOnlyAboveEveryPublishedOne(t *testing.T) {
	var many []string
	for i := 999; i >= 0; i-- {
		many = append(many, fmt.Sprintf("v1.0.%d", i))
	}
	var limit []string
	for i := range 10000 {
		limit = append(limit, fmt.Sprintf("v0.0.%d", i))
	}
	for _, c := range []struct {
		name, tag  string
		published  []string
		list       string
		branches   string
		latest     string // when it publishes
		channel    string // when it publishes: what rc then names
		stop, says string // when it stops
	}{
		{name: "the first release", tag: "v0.1.0", latest: "true", channel: "v0.1.0"},
		{name: "a newer release", tag: "v0.2.0", published: []string{"v0.1.0"}, latest: "true", channel: "v0.2.0"},
		{name: "an older tag that finishes after a newer one", tag: "v0.1.1", published: []string{"v0.2.0", "v0.1.0"}, latest: "false", channel: "v0.2.0"},
		{name: "a higher tag whose run failed left its draft", tag: "v0.2.1", published: []string{"v0.3.0 draft", "v0.2.0"}, latest: "true", channel: "v0.2.1"},
		{name: "its own draft from a failed run", tag: "v0.2.0", published: []string{"v0.2.0 draft", "v0.1.0"}, latest: "true", channel: "v0.2.0"},
		{name: "ordered by number, not text", tag: "v0.10.0", published: []string{"v0.9.9", "v0.2.0"}, latest: "true", channel: "v0.10.0"},
		{name: "below by number, above by text", tag: "v0.9.0", published: []string{"v0.10.0"}, latest: "false", channel: "v0.10.0"},
		{name: "a published tag's leading zeros", tag: "v0.9.0", published: []string{"v0.010.0"}, latest: "false", channel: "v0.9.0"},
		{name: "a major above minors", tag: "v1.0.0", published: []string{"v0.99.99"}, latest: "true", channel: "v1.0.0"},
		{name: "prereleases and other tags don't count", tag: "v0.3.0", published: []string{"v9.0.0 pre", "nightly", "v0.2.0"}, latest: "true", channel: "v0.3.0"},
		{name: "v2.0.0 published before a thousand others", tag: "v1.1.0", published: append(slices.Clone(many), "v2.0.0 assets"), latest: "false", channel: "v2.0.0"},
		{name: "listed in reverse", tag: "v0.1.1", published: []string{"v0.2.0", "v0.1.0", "v0.2.1-rc.1 pre"}, list: "reversed", latest: "false", channel: "v0.2.1-rc.1"},
		{name: "a candidate", tag: "v0.2.0-rc.1", published: []string{"v0.1.0"}, latest: "false", channel: "v0.2.0-rc.1"},
		{name: "the first release is a candidate", tag: "v0.1.0-rc.0", latest: "false", channel: "v0.1.0-rc.0"},
		{name: "a later candidate", tag: "v0.2.0-rc.10", published: []string{"v0.2.0-rc.9 pre", "v0.1.0"}, latest: "false", channel: "v0.2.0-rc.10"},
		{name: "an earlier candidate that finishes last", tag: "v0.2.0-rc.9", published: []string{"v0.2.0-rc.10 pre", "v0.1.0"}, latest: "false", channel: "v0.2.0-rc.10"},
		{name: "a stable release after its candidates", tag: "v0.2.0", published: []string{"v0.2.0-rc.999999999 pre", "v0.1.0"}, latest: "true", channel: "v0.2.0"},
		{name: "a stable release below a candidate", tag: "v0.1.1", published: []string{"v0.2.0-rc.1 pre", "v0.1.0"}, latest: "true", channel: "v0.2.0-rc.1"},
		{name: "a candidate below a stable release", tag: "v0.1.1-rc.1", published: []string{"v0.2.0", "v0.1.0"}, latest: "false", channel: "v0.2.0"},
		{name: "a candidate whose stable release is a draft", tag: "v0.2.0-rc.2", published: []string{"v0.2.0 draft", "v0.2.0-rc.1 pre"}, latest: "false", channel: "v0.2.0-rc.2"},
		{name: "a candidate from its release branch", tag: "v0.2.1-rc.1", published: []string{"v0.3.0", "v0.2.0"}, branches: "main:no v0.2:yes", latest: "false", channel: "v0.3.0"},
		{name: "a candidate from main with no release branch", tag: "v0.2.1-rc.1", branches: "main:yes", latest: "false", channel: "v0.2.1-rc.1"},
		{name: "a stable-shaped prerelease isn't the channel's", tag: "v0.2.0-rc.1", published: []string{"v0.9.0 pre", "v0.1.0"}, latest: "false", channel: "v0.2.0-rc.1"},
		{name: "a candidate-shaped stable release isn't the channel's", tag: "v0.2.0", published: []string{"v0.9.0-rc.1", "v0.1.0"}, latest: "true", channel: "v0.2.0"},
		{name: "the list fails at publish", tag: "v0.2.0", published: []string{"v0.1.0"}, list: "fails-after-build", stop: publishStep, says: "can't read the published releases"},
		{name: "the list fails at the start", tag: "v0.2.0", published: []string{"v0.1.0"}, list: "fails", stop: tagStep, says: "can't read the published releases"},
		{name: "the list is a line short", tag: "v0.2.0", published: []string{"v0.1.0"}, list: "truncated", stop: tagStep, says: "counted 1 releases but listed 0"},
		{name: "the list is empty", tag: "v0.2.0", published: []string{"v0.1.0"}, list: "empty", stop: tagStep, says: "has no count"},
		{name: "as many releases as the list reads", tag: "v1.0.0", published: limit, stop: tagStep, says: "10000 releases or more"},
		{name: "a rerun of a published tag", tag: "v0.1.0", published: []string{"v0.1.0"}, stop: tagStep, says: "v0.1.0 is already published"},
		{name: "a rerun of a published candidate", tag: "v0.1.0-rc.1", published: []string{"v0.1.0-rc.1 pre"}, stop: tagStep, says: "v0.1.0-rc.1 is already published"},
		{name: "a tag with a published one's numbers", tag: "v0.1.0", published: []string{"v0.01.0"}, stop: tagStep, says: "has the numbers of the published v0.01.0"},
		{name: "a candidate with a published one's numbers", tag: "v0.1.0-rc.1", published: []string{"v0.1.0-rc.01 pre"}, stop: tagStep, says: "has the numbers of the published v0.1.0-rc.01"},
		{name: "a candidate after its stable release", tag: "v0.2.0-rc.3", published: []string{"v0.2.0", "v0.2.0-rc.2 pre"}, stop: tagStep, says: "is a candidate for v0.2.0, and v0.2.0 is already published"},
		{name: "a candidate after its stable release published as a prerelease", tag: "v0.2.0-rc.3", published: []string{"v0.2.0 pre"}, stop: tagStep, says: "v0.2.0 is already published"},
		{name: "a stable release off main", tag: "v0.2.1", branches: "main:no v0.2:yes", stop: branchStep, says: "isn't on main"},
		{name: "a candidate on neither branch", tag: "v0.2.1-rc.1", branches: "main:no v0.2:no", stop: branchStep, says: "isn't on main or v0.2"},
		{name: "a candidate on another line's branch", tag: "v0.2.1-rc.1", branches: "main:no v0.3:yes", stop: branchStep, says: "isn't on main or v0.2"},
		{name: "no origin/main", tag: "v0.2.1", branches: "v0.2:yes", stop: branchStep, says: "no origin/main"},
		{name: "git can't say", tag: "v0.2.1-rc.1", branches: "main:fails v0.2:yes", stop: branchStep, says: "can't say whether"},
		{name: "a leading zero", tag: "v01.0.0", stop: tagStep, says: "isn't a release version"},
		{name: "a leading zero in the last number", tag: "v1.0.00", stop: tagStep, says: "isn't a release version"},
		{name: "a leading zero in the candidate's number", tag: "v1.0.0-rc.01", stop: tagStep, says: "isn't a release version"},
		{name: "two numbers", tag: "v0.1", stop: tagStep, says: "isn't a release version"},
		{name: "four numbers", tag: "v0.1.0.1", stop: tagStep, says: "isn't a release version"},
		{name: "no v", tag: "0.1.0", stop: tagStep, says: "isn't a release version"},
		{name: "a candidate with no dot", tag: "v0.1.0-rc1", stop: tagStep, says: "isn't a release version"},
		{name: "a beta", tag: "v0.1.0-beta.1", stop: tagStep, says: "isn't a release version"},
	} {
		t.Run(c.name, func(t *testing.T) {
			t.Parallel()
			r := newRig(t, c.tag, c.published)
			r.list, r.branches = c.list, cmp.Or(c.branches, "main:yes")
			run := r.run(t, "build", "release", "channel")
			if c.stop == "" {
				pre := strings.Contains(c.tag, "-rc.")
				want := fmt.Sprintf("edit_%s_latest=%s_pre=%t", c.tag, c.latest, pre)
				if run.stopped != "" || !slices.Contains(run.log, want) || !slices.Contains(run.log, fmt.Sprintf("create_%s_pre=%t", c.tag, pre)) {
					t.Fatalf("stopped at %q: %s\nlog %v, want %s", run.stopped, run.stderr, run.log, want)
				}
				if !slices.Contains(r.releases(t), fmt.Sprintf("%s false %t", c.tag, pre)) {
					t.Errorf("%s isn't published as a %s: %v", c.tag, map[bool]string{true: "prerelease", false: "stable release"}[pre], r.releases(t))
				}
				if got := r.channel(t); got != c.channel {
					t.Errorf("rc names %s, want %s; log %v", got, c.channel, run.log)
				}
				if got := run.stdout[channelStep]; got != "" {
					t.Errorf("the channel step printed %q", got)
				}
				return
			}
			if run.stopped != c.stop || !strings.Contains(run.stderr, c.says) {
				t.Fatalf("stopped at %q saying %q, want %q saying %q; log %v", run.stopped, run.stderr, c.stop, c.says, run.log)
			}
			if wrote(run.log) || c.stop != publishStep && slices.Contains(run.log, "build") {
				t.Errorf("a stopped run wrote, or built a tag refused at the start: %v", run.log)
			}
		})
	}
}

// Another tag's run can publish while this one is built. What is out when its turn comes decides.
func TestAReleaseIsDecidedAgainstWhatCameOutWhileItWasBuilt(t *testing.T) {
	for _, c := range []struct{ name, tag, meanwhile, latest, says string }{
		{name: "a higher release", tag: "v0.2.0", meanwhile: "v0.3.0", latest: "false"},
		{name: "a lower release", tag: "v0.2.0", meanwhile: "v0.1.1", latest: "true"},
		{name: "the candidate's stable release", tag: "v0.2.0-rc.3", meanwhile: "v0.2.0", says: "v0.2.0 is already published"},
		{name: "the same tag", tag: "v0.2.0", meanwhile: "v0.2.0", says: "v0.2.0 is already published"},
	} {
		t.Run(c.name, func(t *testing.T) {
			t.Parallel()
			r := newRig(t, c.tag, []string{"v0.1.0"})
			if run := r.run(t, "build"); run.stopped != "" || wrote(run.log) {
				t.Fatalf("stopped at %q: %s; log %v", run.stopped, run.stderr, run.log)
			}
			write(t, filepath.Join(r.dir, "releases"), []byte(c.meanwhile+" false false\nv0.1.0 false false\n"))
			run := r.run(t, "release")
			if c.says != "" {
				if run.stopped != publishStep || !strings.Contains(run.stderr, c.says) || wrote(run.log) {
					t.Fatalf("stopped at %q saying %q, want %q; log %v", run.stopped, run.stderr, c.says, run.log)
				}
				return
			}
			if want := fmt.Sprintf("edit_%s_latest=%s_pre=false", c.tag, c.latest); run.stopped != "" || !slices.Contains(run.log, want) {
				t.Fatalf("stopped at %q: %s; log %v, want %s", run.stopped, run.stderr, run.log, want)
			}
		})
	}
}

// A release is built where the token can only read. A job whose token can write uses GitHub's own actions to check
// out and to take the build's files, and builds, installs and runs nothing of them.
func TestNothingIsBuiltWhereTheTokenCanWrite(t *testing.T) {
	building := regexp.MustCompile(`\b(npm|npx|node|go|tar)\b|build-|release-files`)
	jobs := workflowJobs(t)
	for name, j := range jobs {
		if !slices.Contains(slices.Collect(maps.Values(j.Permissions)), "write") {
			continue
		}
		for _, s := range j.Steps {
			action, _, _ := strings.Cut(s.Uses, "@")
			if !slices.Contains([]string{"", "actions/checkout", "actions/download-artifact"}, action) || building.MatchString(s.Run) {
				t.Errorf("the %s job can write, and has the step %q %s", name, s.Name, s.Uses)
			}
		}
	}
	if got := jobs["build"].Permissions; !maps.Equal(got, map[string]string{"contents": "read"}) {
		t.Errorf("the build job's token has %v", got)
	}
}

// A channel job that loses a push must choose the winner again, even if its own download succeeded.
func TestTheChannelRetriesFromFreshReleases(t *testing.T) {
	r := newRig(t, "", []string{"v0.2.0 draft", "v0.2.0-rc.1 pre"})
	r.fail = "race"
	run := r.dispatch(t, "refs/heads/main")
	want := []string{"list", "download_v0.2.0-rc.1", "list", "download_v0.2.0", "list", "download_v0.2.0"}
	if run.stopped != "" || !slices.Equal(run.log, want) {
		t.Fatalf("stopped at %q: %s, log %v, want %v", run.stopped, run.stderr, run.log, want)
	}
	if got := r.channel(t); got != "v0.2.0" || r.git(t, "rev-list", "--count", "rc") != "1\n" {
		t.Errorf("rc names %s, want only the competing publisher's stable release", got)
	}
}

func TestTheChannelRefusesAFailedFetch(t *testing.T) {
	r := newRig(t, "", []string{"v0.2.0"})
	// The remote advertises a tip but can't supply its object.
	tip := strings.Repeat("a", 40) + "\n"
	write(t, filepath.Join(r.dir, "remote.git/refs/heads/rc"), []byte(tip))
	run := r.dispatch(t, "refs/heads/main")
	if run.stopped != channelStep || !strings.Contains(run.stderr, "can't fetch") || len(run.log) != 0 {
		t.Fatalf("stopped at %q saying %q, log %v", run.stopped, run.stderr, run.log)
	}
	if got := r.git(t, "rev-parse", "refs/heads/rc"); got != tip {
		t.Fatalf("rc moved to %s", got)
	}
}

func TestTheChannelRecoversFromAFailedDownload(t *testing.T) {
	r := newRig(t, "v0.2.0", []string{"v0.1.0"})
	if run := r.run(t, "channel", "build", "release"); run.stopped != "" {
		t.Fatalf("stopped at %q: %s", run.stopped, run.stderr)
	}
	r.fail = "download"
	run := r.run(t, "channel")
	if run.stopped != channelStep || !strings.Contains(run.stderr, "can't download") || r.channel(t) != "v0.1.0" {
		t.Fatalf("stopped at %q saying %q, log %v", run.stopped, run.stderr, run.log)
	}
	r.fail = ""
	if run := r.run(t, "channel"); run.stopped != "" || r.channel(t) != "v0.2.0" {
		t.Fatalf("rerun stopped at %q: %s", run.stopped, run.stderr)
	}
}

// The channel never takes its file from a release it can't trust.
func TestTheChannelRefusesWhatItCantTrust(t *testing.T) {
	for _, c := range []struct {
		name      string
		published []string
		says      string
	}{
		{name: "a release whose sidegate.json names another", published: []string{"v0.3.0 bad", "v0.2.0"}, says: "v0.3.0's sidegate.json doesn't name sidegate-v0.3.0-arm64.tar.gz"},
		{name: "a release with no sidegate.json", published: []string{"v0.3.0 bare", "v0.2.0"}, says: "can't download v0.3.0's"},
	} {
		t.Run(c.name, func(t *testing.T) {
			t.Parallel()
			r := newRig(t, "v0.2.0", c.published)
			before := string(file(t, r.dir, "", "releases"))
			run := r.run(t, "channel")
			if run.stopped != channelStep || !strings.Contains(run.stderr, c.says) {
				t.Fatalf("stopped at %q saying %q, want %q", run.stopped, run.stderr, c.says)
			}
			if wrote(run.log) || string(file(t, r.dir, "", "releases")) != before || r.git(t, "for-each-ref") != "" {
				t.Errorf("a refused run wrote: %v", run.log)
			}
		})
	}
	for name, replacement := range map[string][2]string{
		"bad core digest":   {`"core":"` + sum, `"core":"` + strings.Repeat("A", 64)},
		"short core digest": {`"core":"` + sum, `"core":"abc`},
		"oversized bundle":  {`"size":1`, `"size":268435457`},
		"fractional size":   {`"size":1`, `"size":1.5`},
		"empty bundle":      {`"size":1`, `"size":0`},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			r := newRig(t, "", []string{"v0.2.0"})
			bad := strings.Replace(manifest("v0.2.0"), replacement[0], replacement[1], 1)
			write(t, filepath.Join(r.dir, "assets/v0.2.0/sidegate.json"), []byte(bad))
			run := r.run(t, "channel")
			if run.stopped != channelStep || !strings.Contains(run.stderr, "sidegate.json") || r.git(t, "for-each-ref") != "" {
				t.Fatalf("stopped at %q saying %q, log %v", run.stopped, run.stderr, run.log)
			}
		})
	}
	t.Run("a SHA256SUMS that names another bundle", func(t *testing.T) {
		r := newRig(t, "v0.2.0", []string{"v0.2.0"})
		write(t, filepath.Join(r.dir, "assets/v0.2.0/SHA256SUMS"), []byte(sum+"  sidegate-v0.1.0-arm64.tar.gz\n"))
		if run := r.run(t, "channel"); run.stopped != channelStep || !strings.Contains(run.stderr, "SHA256SUMS doesn't hold") || wrote(run.log) || r.git(t, "for-each-ref") != "" {
			t.Fatalf("stopped at %q saying %q; log %v", run.stopped, run.stderr, run.log)
		}
	})
	t.Run("no release yet", func(t *testing.T) {
		r := newRig(t, "v0.2.0", []string{"v0.2.0 draft", "nightly"})
		if run := r.run(t, "channel"); run.stopped != "" || wrote(run.log) || r.git(t, "for-each-ref") != "" {
			t.Fatalf("stopped at %q: %s; log %v", run.stopped, run.stderr, run.log)
		}
	})
}

// Each release run decides against what is published when it runs, one at a time; and the channel's runs too, in
// a group of their own, so a channel job never waits on, or replaces, a release job.
func TestTheWorkflowRunsOneReleaseAndOneChannelAtATime(t *testing.T) {
	jobs := workflowJobs(t)
	release, channel := jobs["release"], jobs["channel"]
	if release.Concurrency.Group == "" || release.Concurrency.CancelInProgress {
		t.Errorf("the release job's concurrency: %+v", release.Concurrency)
	}
	if !slices.Equal(release.Needs, needs{"build"}) || release.Permissions["contents"] != "write" {
		t.Errorf("the release job needs %q with %v", release.Needs, release.Permissions)
	}
	if channel.Concurrency.Group != "release-channel" || channel.Concurrency.CancelInProgress || channel.Concurrency.Group == release.Concurrency.Group {
		t.Errorf("the channel job's concurrency: %+v", channel.Concurrency)
	}
	if !slices.Equal(channel.Needs, needs{"release"}) || channel.Permissions["contents"] != "write" {
		t.Errorf("the channel job needs %q with %v", channel.Needs, channel.Permissions)
	}
}

// updaterTags is the updater's own table of tags, and whether each is a release's.
func updaterTags(t *testing.T) (tags []struct {
	Tag     string
	Release bool
}) {
	t.Helper()
	if err := json.Unmarshal(file(t, repo, "internal/version/testdata", "release-tags.json"), &tags); err != nil || len(tags) == 0 {
		t.Fatalf("release-tags.json: %v, %d tags", err, len(tags))
	}
	return tags
}

// The workflow's first step, release-latest.sh itself and release-files.sh take a tag exactly when the updater
// does, as internal/version's TestReleaseTags holds it to the same table. So nothing is published
// that can't be installed.
func TestTheScriptsTakeTheTagsTheUpdaterDoes(t *testing.T) {
	releases := "https://example.test/OWNER/sidegate/releases"
	root := scriptRoot(t, nil)
	for _, c := range updaterTags(t) {
		t.Run(fmt.Sprintf("%q", c.Tag), func(t *testing.T) {
			t.Parallel()
			said := func(by string, took bool, says string) {
				t.Helper()
				if took != c.Release || !took && !strings.Contains(says, "isn't a release version") {
					t.Errorf("%s takes it: %t, want %t: %s", by, took, c.Release, says)
				}
			}
			r := runWorkflow(t, c.Tag, "", nil)
			said("the workflow", r.stopped == "", r.stderr)
			if !c.Release && r.stopped != tagStep {
				t.Errorf("the workflow stopped at %q", r.stopped)
			}
			var bundle string
			if c.Release {
				bundle = fakeBundle(t, c.Tag, fakeXray)
			}
			got, err := releaseFilesRun(root, c.Tag, releases, bundle, filepath.Join(t.TempDir(), "release"), c.Tag+"\n"+releases+"\n")
			said("release-files.sh", err == nil, got)
		})
	}
}

// release-version.sh's keys sort releases as the updater does: internal/version's own ascending list, in any
// order given, sorts back to itself, one key per release. Validating prints nothing, so a caller's stdout is its own.
func TestTheVersionKeysSortAsTheUpdaterDoes(t *testing.T) {
	var ascending []string
	if err := json.Unmarshal(file(t, repo, "internal/version/testdata", "ascending.json"), &ascending); err != nil || len(ascending) < 2 {
		t.Fatalf("ascending.json: %v, %d tags", err, len(ascending))
	}
	script := filepath.Join(repo, "scripts/release-version.sh")
	var keys []string
	for _, tag := range ascending {
		out, err := exec.Command("sh", script, "--key", tag).Output()
		if err != nil || !regexp.MustCompile(`^[0-9]{9}\.[0-9]{9}\.[0-9]{9}\.[0-9]{10}\n$`).Match(out) {
			t.Fatalf("--key %s: %v %q", tag, err, out)
		}
		keys = append(keys, strings.TrimSpace(string(out)))
		if out, err := exec.Command("sh", script, tag).Output(); err != nil || len(out) != 0 {
			t.Errorf("%s: %v, printed %q", tag, err, out)
		}
	}
	for i := 1; i < len(keys); i++ {
		if keys[i-1] >= keys[i] {
			t.Errorf("%s's key %s isn't below %s's %s", ascending[i-1], keys[i-1], ascending[i], keys[i])
		}
	}
	shuffled := slices.Clone(ascending)
	rand.Shuffle(len(shuffled), func(i, j int) { shuffled[i], shuffled[j] = shuffled[j], shuffled[i] })
	cmd := exec.Command("sh", script, "--keys")
	cmd.Stdin = strings.NewReader(strings.Join(shuffled, " false false\n") + " false false\nnightly false false\n")
	out, err := cmd.Output()
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(string(out)), "\n")
	slices.Sort(lines)
	var sorted []string
	for _, l := range lines {
		sorted = append(sorted, strings.Fields(l)[1])
	}
	if !slices.Equal(sorted, ascending) {
		t.Errorf("--keys sorts %v as %v", shuffled, sorted)
	}
}

// GitHub runs each block with bash, and each keeps to what dash takes too.
func TestEveryWorkflowStepParses(t *testing.T) {
	for name, j := range workflowJobs(t) {
		for _, s := range j.Steps {
			if s.Run == "" {
				continue
			}
			for _, shell := range []string{"bash", "sh", "dash"} {
				cmd := exec.Command(shell, "-n")
				cmd.Stdin = strings.NewReader(s.Run)
				if got, err := cmd.CombinedOutput(); err != nil {
					t.Errorf("%s -n on %s's %q: %v %s", shell, name, s.Name, err, got)
				}
			}
		}
	}
}

const (
	dispatchStep = "Run workflow is from main"
	pushOnly     = "github.event_name == 'push'"
	checksIf     = "github.event_name == 'push' && needs.check-ci.outputs.reuse != 'true'"
	buildIf      = "${{ !cancelled() && github.event_name == 'push' && needs.check-ci.result == 'success' && (needs.checks.result == 'success' || (needs.check-ci.outputs.reuse == 'true' && needs.checks.result == 'skipped')) }}"
	releaseIf    = "${{ !cancelled() && needs.build.result == 'success' }}"
	channelIf    = "${{ !cancelled() && (needs.release.result == 'success' || github.event_name == 'workflow_dispatch') }}"
)

// Run workflow takes no input, so it names no version, and skips every job but the channel's: nothing is
// built, tagged or published. The channel job runs on it alone, and on a tag's run only once its release is.
// A tag is built once check-ci passed, and checks passed or were skipped for the branch CI that did, and released
// once it's built. release says so itself, since a skipped checks would skip it too.
func TestRunWorkflowReachesTheChannelAlone(t *testing.T) {
	b, err := os.ReadFile(filepath.Join(repo, ".github/workflows/release.yml"))
	if err != nil {
		t.Fatal(err)
	}
	var w struct {
		On map[string]any
	}
	if err := yaml.Unmarshal(b, &w); err != nil {
		t.Fatal(err)
	}
	if dispatch, ok := w.On["workflow_dispatch"]; !ok || dispatch != nil || len(w.On) != 2 || w.On["push"] == nil {
		t.Errorf("the workflow runs on %v; want a pushed tag, and Run workflow with no inputs", w.On)
	}
	ifs := map[string]string{"check-ci": pushOnly, "checks": checksIf, "build": buildIf, "release": releaseIf, "channel": channelIf}
	jobs := workflowJobs(t)
	if len(jobs) != len(ifs) {
		t.Errorf("the workflow's jobs are %v", slices.Sorted(maps.Keys(jobs)))
	}
	for name, j := range jobs {
		want := ifs[name]
		if j.If != want {
			t.Errorf("the %s job runs if %q, want %q", name, j.If, want)
		}
	}
}

// dispatch is Run workflow on ref: the channel job alone, as GitHub skips the rest.
func (r *rig) dispatch(t *testing.T, ref string) workflowRun {
	t.Helper()
	r.event, r.ref, r.tag = "workflow_dispatch", ref, strings.TrimPrefix(ref, "refs/heads/")
	return r.run(t, "channel")
}

// Each change has exactly the previous tip as its parent, even when a withdrawal moves
// the version backwards. Repeating any step leaves the branch untouched.
func TestRunWorkflowRepointsTheChannel(t *testing.T) {
	r := newRig(t, "", []string{"v0.2.0-rc.1 pre", "v0.2.0-rc.2 pre", "v0.2.0"})
	const (
		one    = "v0.2.0-rc.1 false true\n"
		two    = "v0.2.0-rc.2 false true\n"
		stable = "v0.2.0 false false\n"
	)
	parent := ""
	for _, c := range []struct{ releases, want string }{
		{one, "v0.2.0-rc.1"},
		{one + two, "v0.2.0-rc.2"},
		{one + two + stable, "v0.2.0"},
		{one + two, "v0.2.0-rc.2"},
		{one + "v0.2.0-rc.2 true true\n", "v0.2.0-rc.1"},
		{"", ""},
	} {
		write(t, filepath.Join(r.dir, "releases"), []byte(c.releases))
		for i := range 2 {
			run := r.dispatch(t, "refs/heads/main")
			if run.stopped != "" || wrote(run.log) {
				t.Fatalf("stopped at %q: %s, log %v", run.stopped, run.stderr, run.log)
			}
			tip := strings.TrimSpace(r.git(t, "rev-parse", "refs/heads/rc"))
			if i == 0 {
				if got := strings.TrimSpace(r.git(t, "log", "-1", "--format=%P", "rc")); got != parent {
					t.Fatalf("rc pointing at %q has parents %q, want %q", c.want, got, parent)
				}
				parent = tip
			} else if tip != parent {
				t.Fatalf("rerun changed rc from %s to %s", parent, tip)
			}
			if c.want == "" {
				if got := r.git(t, "ls-tree", "rc"); got != "" {
					t.Fatalf("after withdrawing all releases rc holds %s", got)
				}
			} else if got := r.channel(t); got != c.want {
				t.Fatalf("rc names %s, want %s", got, c.want)
			}
		}
	}
}

// A tag's run takes a push's ci.yml run on its commit, on main or the tag's own vX.Y, for its checks: one that
// passed, or one still running that then passes. One that failed fails the run, and with none to take checks run.
func TestATagTakesBranchCIOnItsCommit(t *testing.T) {
	for _, c := range []struct {
		name, tag, runs, watch string
		want                   string // the reuse output, or "" when the step fails
	}{
		{"passed on main", "v0.2.0", "7 main completed success\n", "", "true"},
		{"none ran", "v0.2.0", "", "", "false"},
		{"passed on its line", "v0.2.0", "7 v0.2 completed success\n", "", "true"},
		{"passed on its line, failed on main", "v0.2.0", "8 main completed failure\n7 v0.2 completed success\n", "", "true"},
		{"passed on another line or branch", "v0.2.0", "7 v0.3 completed success\n8 feature completed success\n9 v0.2-fix completed success\n", "", "false"},
		{"a candidate's passed on its line", "v0.2.0-rc.1", "7 v0.2 completed success\n", "", "true"},
		{"a candidate's passed on another line", "v0.2.0-rc.1", "7 v0.3 completed success\n", "", "false"},
		{"passed once re-run", "v0.2.0", "8 main completed success\n7 main completed failure\n", "", "true"},
		{"cancelled", "v0.2.0", "7 main completed cancelled\n", "", "false"},
		{"failed", "v0.2.0", "7 main completed failure\n", "", ""},
		{"running, then passed", "v0.2.0", "7 main in_progress -\n", "success", "true"},
		{"queued, then passed", "v0.2.0-rc.1", "7 v0.2 queued -\n", "success", "true"},
		{"running, then failed", "v0.2.0", "7 main in_progress -\n", "failure", ""},
		{"running on both, then passed on one", "v0.2.0", "7 main in_progress -\n8 v0.2 in_progress -\n", "7:failure 8:success", "true"},
		{"running, then cancelled", "v0.2.0", "7 main in_progress -\n", "cancelled", "false"},
		{"running, then timed out", "v0.2.0", "7 main in_progress -\n", "timed_out", ""},
		{"running on both, then passed on one, cancelled on the other", "v0.2.0", "7 main in_progress -\n8 v0.2 in_progress -\n", "7:cancelled 8:success", "true"},
		{"running on both, then failed on one, cancelled on the other", "v0.2.0", "7 main in_progress -\n8 v0.2 in_progress -\n", "7:failure 8:cancelled", ""},
		{"failed, and re-run elsewhere, then cancelled", "v0.2.0", "7 main in_progress -\n6 v0.2 completed failure\n", "cancelled", ""},
		{"running on both, then failed", "v0.2.0", "7 main in_progress -\n8 v0.2 in_progress -\n", "failure", ""},
	} {
		t.Run(c.name, func(t *testing.T) {
			r := newRig(t, c.tag, nil)
			r.runs, r.watch = c.runs, c.watch
			run := r.run(t, "check-ci")
			if c.want == "" {
				if run.stopped != ciStep || !strings.Contains(run.stderr, "re-run it, then the release") || run.output != "" {
					t.Fatalf("stopped at %q saying %q, output %q", run.stopped, run.stderr, run.output)
				}
			} else if run.stopped != "" || run.output != "reuse="+c.want+"\n" {
				t.Fatalf("stopped at %q saying %q, output %q, want reuse=%s", run.stopped, run.stderr, run.output, c.want)
			}
			if want := "api_repos/OWNER/sidegate/actions/workflows/ci.yml/runs?event=push&head_sha=0123abcd&per_page=100"; len(run.log) == 0 || run.log[0] != want {
				t.Errorf("asked GitHub %v, want %s first", run.log, want)
			}
			if watched := slices.Contains(run.log, "watch_7"); watched != (c.watch != "") {
				t.Errorf("watched run 7: %t, log %v", watched, run.log)
			}
		})
	}
}

func TestRunWorkflowRefusesABranchButMain(t *testing.T) {
	r := newRig(t, "", []string{"v0.2.0"})
	run := r.dispatch(t, "refs/heads/v0.2")
	if run.stopped != dispatchStep || !strings.Contains(run.stderr, "not refs/heads/v0.2") || len(run.log) != 0 || r.git(t, "for-each-ref") != "" {
		t.Fatalf("stopped at %q saying %q, log %v", run.stopped, run.stderr, run.log)
	}
}
