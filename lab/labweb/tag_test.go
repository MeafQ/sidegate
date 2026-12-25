package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// These run scripts/release-tag.sh in a repository of its own, whose origin is the rig's bare one, with the release
// workflow's gh stub.

// tagRepo is a clone at r's checkout with one commit, pushed to the branches named.
func tagRepo(t *testing.T, r *rig, branches ...string) (in func(args ...string) string) {
	t.Helper()
	r.checkout(t)
	in = func(args ...string) string {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = filepath.Join(r.dir, "work")
		cmd.Env = append(gitUser, "HOME="+r.dir, "PATH="+os.Getenv("PATH"))
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %v %s", args, err, out)
		}
		return strings.TrimSpace(string(out))
	}
	in("init", "-q", "-b", "work")
	in("add", ".")
	in("commit", "-q", "-m", "one")
	in("remote", "add", "origin", filepath.Join(r.dir, "remote.git"))
	for _, b := range branches {
		in("push", "-q", "origin", "HEAD:refs/heads/"+b)
	}
	return in
}

var gitUser = []string{"GIT_CONFIG_NOSYSTEM=1", "GIT_AUTHOR_NAME=t", "GIT_AUTHOR_EMAIL=t@example.test", "GIT_COMMITTER_NAME=t", "GIT_COMMITTER_EMAIL=t@example.test"}

// A tag is made only once the release workflow would take it: a new version, on a clean commit that origin's branch
// holds and branch CI passed on. A refused one is left neither here nor on origin.
func TestReleaseTagPushesOnlyWhatTheWorkflowWouldTake(t *testing.T) {
	const passed = "7 main completed success\n"
	for _, c := range []struct {
		name, tag, runs, watch string
		pushed                 []string // origin's branches, main unless it says
		published              []string
		change                 func(t *testing.T, r *rig, git func(...string) string)
		says                   string // when it refuses
	}{
		{name: "a stable release", tag: "v0.2.0", runs: passed},
		{name: "a candidate from its line", tag: "v0.2.0-rc.1", runs: "7 v0.2 completed success\n", pushed: []string{"main", "v0.2"}},
		{name: "CI still running", tag: "v0.2.0", runs: "7 main in_progress -\n", watch: "success"},
		{name: "CI running, then failed", tag: "v0.2.0", runs: "7 main in_progress -\n", watch: "failure", says: "re-run it"},
		{name: "CI failed", tag: "v0.2.0", runs: "7 main completed failure\n", says: "re-run it"},
		{name: "CI never ran", tag: "v0.2.0", says: "ci.yml has no run on"},
		{name: "not a version", tag: "v0.2", runs: passed, says: "isn't a release version"},
		{name: "already published", tag: "v0.2.0", runs: passed, published: []string{"v0.2.0"}, says: "v0.2.0 is already published"},
		{name: "a changed file", tag: "v0.2.0", runs: passed, says: "the working tree has changes", change: func(t *testing.T, r *rig, _ func(...string) string) {
			write(t, filepath.Join(r.dir, "work/new"), nil)
		}},
		{name: "a commit not pushed", tag: "v0.2.0", runs: passed, says: "isn't on main", change: func(_ *testing.T, _ *rig, git func(...string) string) {
			git("commit", "-q", "--allow-empty", "-m", "two")
		}},
		{name: "a stable release only on its line", tag: "v0.2.0", runs: "7 v0.2 completed success\n", pushed: []string{"main", "v0.2"}, says: "isn't on main", change: func(_ *testing.T, _ *rig, git func(...string) string) {
			git("commit", "-q", "--allow-empty", "-m", "two")
			git("push", "-q", "origin", "HEAD:refs/heads/v0.2")
		}},
		{name: "a candidate whose line is gone from origin", tag: "v0.2.0-rc.1", runs: "7 v0.2 completed success\n", pushed: []string{"main"}, says: "isn't on main or v0.2", change: func(t *testing.T, r *rig, git func(...string) string) {
			git("commit", "-q", "--allow-empty", "-m", "two")
			git("push", "-q", "origin", "HEAD:refs/heads/v0.2")
			git("fetch", "-q", "origin")
			r.git(t, "update-ref", "-d", "refs/heads/v0.2")
		}},
		{name: "origin pushes elsewhere", tag: "v0.2.0", runs: passed, says: "origin names two repositories, https://github.test/OWNER/sidegate and https://github.test/OWNER/other", change: func(_ *testing.T, r *rig, git func(...string) string) {
			git("remote", "set-url", "--push", "origin", filepath.Join(r.dir, "other.git"))
		}},
		{name: "origin pushes to another host", tag: "v0.2.0", runs: passed, says: "origin names two repositories, https://github.test/OWNER/sidegate and https://elsewhere.test/OWNER/sidegate", change: func(_ *testing.T, r *rig, git func(...string) string) {
			git("remote", "set-url", "--push", "origin", filepath.Join(r.dir, "elsewhere.git"))
		}},
		{name: "origin refuses the push", tag: "v0.2.0", runs: passed, says: "origin didn't take v0.2.0", change: func(t *testing.T, r *rig, _ func(...string) string) {
			hook := filepath.Join(r.dir, "remote.git/hooks/pre-receive")
			write(t, hook, []byte("#!/bin/sh\nexit 1\n"))
			if err := os.Chmod(hook, 0o755); err != nil {
				t.Fatal(err)
			}
		}},
	} {
		t.Run(c.name, func(t *testing.T) {
			t.Parallel()
			r := newRig(t, c.tag, c.published)
			r.runs, r.watch = c.runs, c.watch
			if c.pushed == nil {
				c.pushed = []string{"main"}
			}
			git := tagRepo(t, r, c.pushed...)
			if c.change != nil {
				c.change(t, r, git)
			}
			got, err := releaseTag(t, r)
			here, there := git("tag"), strings.TrimSpace(r.git(t, "for-each-ref", "--format=%(refname:short) %(objectname)", "refs/tags"))
			if c.says != "" {
				if err == nil || !strings.Contains(got, c.says) || here != "" || there != "" {
					t.Fatalf("%v, want a refusal saying %q; tags here %q, on origin %q\n%s", err, c.says, here, there, got)
				}
				return
			}
			if want := c.tag + " " + git("rev-parse", "HEAD"); err != nil || here != c.tag || there != want {
				t.Fatalf("%v; tags here %q, on origin %q, want %q\n%s", err, here, there, want, got)
			}
			if watched := slices.Contains(r.asked(t), "watch_7"); watched != (c.watch != "") {
				t.Errorf("watched run 7: %t", watched)
			}
		})
	}
}

// A tag that's out already, here or on origin, is left as it is.
func TestReleaseTagNeverMovesATag(t *testing.T) {
	for _, c := range []struct{ where, says string }{{"here", "a tag v0.2.0 here"}, {"origin", "origin has a tag v0.2.0"}} {
		t.Run(c.where, func(t *testing.T) {
			r := newRig(t, "v0.2.0", nil)
			r.runs = "7 main completed success\n"
			git := tagRepo(t, r, "main")
			was := git("rev-parse", "HEAD")
			if c.where == "here" {
				git("tag", "v0.2.0")
			} else {
				git("push", "-q", "origin", "HEAD:refs/tags/v0.2.0")
			}
			git("commit", "-q", "--allow-empty", "-m", "two")
			git("push", "-q", "origin", "HEAD:refs/heads/main")
			if got, err := releaseTag(t, r); err == nil || !strings.Contains(got, c.says) {
				t.Fatalf("%v, want a refusal saying %q\n%s", err, c.says, got)
			}
			var at string
			if c.where == "here" {
				at = git("rev-parse", "v0.2.0")
			} else {
				at = strings.TrimSpace(r.git(t, "rev-parse", "v0.2.0"))
			}
			if at != was {
				t.Errorf("v0.2.0 moved from %s to %s", was, at)
			}
		})
	}
}

// Only the release's tag is pushed, whatever git's own settings would send along.
func TestReleaseTagPushesNoOtherTag(t *testing.T) {
	r := newRig(t, "v0.2.0", nil)
	r.runs = "7 main completed success\n"
	git := tagRepo(t, r, "main")
	git("tag", "-a", "-m", "mine", "mine")
	git("config", "push.followTags", "true")
	if got, err := releaseTag(t, r); err != nil {
		t.Fatalf("%v\n%s", err, got)
	}
	if got := r.git(t, "tag"); got != "v0.2.0\n" {
		t.Errorf("origin has the tags %q", got)
	}
}

func releaseTag(t *testing.T, r *rig) (string, error) {
	t.Helper()
	cmd := exec.Command("sh", filepath.Join(r.dir, "work/scripts/release-tag.sh"), r.tag)
	cmd.Dir = r.dir
	cmd.Env = append(r.env(t), gitUser...)
	got, err := cmd.CombinedOutput()
	return string(got), err
}
