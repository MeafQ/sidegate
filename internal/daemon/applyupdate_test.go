package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"sidegate/internal/lifecycle"
)

// The job's tests run a stand-in candidate, whose upgrade is a script: internal/install's tests run the
// real one under the job's lock and outcome file, and its recovery and put-back.

func TestAnUpdateLands(t *testing.T) {
	r := newUpdateRig(t)
	id := r.launched()
	var out bytes.Buffer
	if err := r.u.apply(context.Background(), id, &out); err != nil {
		t.Fatalf("%v\n%s", err, out.String())
	}
	r.systemd.says(unitGone)
	if now := lifecycle.CurrentRelease(r.data); now != "v0.0.2" {
		t.Errorf("current names %s", now)
	}
	if last := r.wantLast(UpdateLanded, ""); last.Attempt != id || last.Version != "v0.0.2" || last.Message != nil {
		t.Errorf("last %+v", last)
	}
	if _, err := os.Stat(attemptStaged(r.data, id)); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("what it staged stayed: %v", err)
	}
	if !r.lockIsFree() {
		t.Error("its lock stayed")
	}
	// The same job again, as a unit started twice would be, applies nothing.
	before := r.tree()
	if err := r.u.apply(context.Background(), id, io.Discard); err == nil || !sameTree(before, r.tree()) {
		t.Errorf("the job run again: %v", err)
	}
}

// A release whose core differs restarts the core, and the job runs only the update the owner confirmed so.
func TestAnUpdateWithANewCoreLandsAsConfirmed(t *testing.T) {
	r := newUpdateRig(t)
	r.m = r.server.publish(t, "v0.0.2", r.candidate("v0.0.2", r.server.address(), ":"), strings.Repeat("d", 64))
	one := lifecycle.CurrentRelease(r.data)
	r.mustCheck(false)
	if offer := r.mustView().Offer; offer == nil || !offer.RestartsCore {
		t.Fatalf("offered %+v", offer)
	}
	if err := r.applied(); err == nil {
		t.Error("an update that restarts the core ran as one that keeps it")
	}
	r.wantLast(UpdateFailed, ReasonPlanChanged)
	r.wantUntouched(one)
	if _, err := r.u.launch(context.Background(), "v0.0.2", true, false); err != nil {
		t.Fatal(err)
	}
	a, _ := readAttempt(r.data)
	var out bytes.Buffer
	if err := r.u.apply(context.Background(), a.Attempt, &out); err != nil {
		t.Fatalf("%v\n%s", err, out.String())
	}
	r.systemd.says(unitGone)
	r.wantLast(UpdateLanded, "")
}

// Every refusal up to the candidate's own upgrade leaves the gateway as it was.
func TestEachRefusalOfTheJob(t *testing.T) {
	manifestSays := func(change func(*manifest)) func(*updateRig) {
		return func(r *updateRig) {
			m := r.m
			change(&m)
			r.server.latest(m)
		}
	}
	bundleIs := func(f http.HandlerFunc) func(*updateRig) {
		return func(r *updateRig) { r.server.answer("/releases/download/v0.0.2/"+r.m.Bundle, f) }
	}
	candidateIs := func(entries func(r *updateRig) string) func(*updateRig) {
		return func(r *updateRig) { r.m = r.server.publish(r.t, "v0.0.2", entries(r), installedCore) }
	}
	shared := newUpdateRig(t)
	for name, c := range map[string]struct {
		reason  UpdateReason
		arrange func(*updateRig)
	}{
		"the latest release moved on": {ReasonOfferChanged, manifestSays(func(m *manifest) { m.Version, m.Bundle = "v0.0.3", bundleName("v0.0.3") })},
		"no manifest":                 {ReasonDownloadFailed, func(r *updateRig) { r.server.answer(manifestPath(false), http.NotFound) }},
		"a manifest that isn't one":   {ReasonDownloadFailed, manifestSays(func(m *manifest) { m.SHA256 = "x" })},
		"a core restart nobody saw":   {ReasonPlanChanged, manifestSays(func(m *manifest) { m.Core = strings.Repeat("d", 64) })},
		"a core nobody can judge": {ReasonPlanChanged, func(r *updateRig) {
			r.u.installer = fakeInstaller{core: installedCore, err: errors.New("the journal can't be read")}
		}},
		"no room": {ReasonNoRoom, func(r *updateRig) {
			r.u.free = func(string) (uint64, error) { return 3*uint64(r.m.Size) + 64<<20 - 1, nil }
		}},
		"room that can't be read": {ReasonNoRoom, func(r *updateRig) { r.u.free = func(string) (uint64, error) { return 1 << 40, errors.New("statfs") } }},
		"no bundle":               {ReasonDownloadFailed, bundleIs(http.NotFound)},
		"a bundle redirected to http": {ReasonDownloadFailed, func(r *updateRig) {
			body, _ := os.ReadFile(r.candidate("v0.0.2", r.server.address(), ":"))
			r.server.redirect("/releases/download/v0.0.2/"+r.m.Bundle, plainly(r.t, body))
		}},
		"a bundle cut short": {ReasonDownloadFailed, bundleIs(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Length", "999999")
			w.Write([]byte("x"))
		})},
		"a bundle cut short, cleanly": {ReasonChecksum, bundleIs(func(w http.ResponseWriter, _ *http.Request) { w.Write([]byte("x")) })},
		"a changed bundle": {ReasonChecksum, func(r *updateRig) {
			bundleIs(func(w http.ResponseWriter, _ *http.Request) { w.Write(make([]byte, r.m.Size)) })(r)
		}},
		"a bundle that never ends":      {ReasonChecksum, bundleIs(func(w http.ResponseWriter, _ *http.Request) { io.Copy(w, zeroes{}) })},
		"a tag that isn't the bundle's": {ReasonWrongRelease, candidateIs(func(r *updateRig) string { return r.candidate("v0.0.3", r.server.address(), ":") })},
		"another releases address": {ReasonWrongRelease, candidateIs(func(r *updateRig) string {
			return r.candidate("v0.0.2", "https://elsewhere.test/releases", ":")
		})},
		"no releases address":          {ReasonWrongRelease, candidateIs(func(r *updateRig) string { return r.candidate("v0.0.2", "", ":") })},
		"a sidegated that doesn't run": {ReasonWrongRelease, candidateIs(func(r *updateRig) string { return r.bundle("not a program", []byte("not a program")) })},
		"a bundle that isn't one": {ReasonWrongRelease, candidateIs(func(r *updateRig) string {
			path := filepath.Join(r.root, "junk")
			os.WriteFile(path, []byte("junk"), 0o600)
			return path
		})},
	} {
		t.Run(name, func(t *testing.T) {
			r := shared.again(t)
			one := lifecycle.CurrentRelease(r.data)
			r.mustCheck(false)
			c.arrange(r)
			if err := r.applied(); err == nil {
				t.Error("the job passed")
			}
			if last := r.wantLast(UpdateFailed, c.reason); last.Message == nil || *last.Message == "" {
				t.Error("it gives no message")
			}
			r.wantUntouched(one)
			if c.reason == ReasonOfferChanged {
				// The next check is due at once, and offers what is there.
				if offer := r.mustView().Offer; offer != nil {
					t.Errorf("the page still offers %s", offer.Version)
				}
				r.clock = r.clock.Add(time.Minute)
				r.mustCheck(true)
				if offer := r.mustView().Offer; offer == nil || offer.Version != "v0.0.3" {
					t.Errorf("after the next load it offers %+v", offer)
				}
			}
		})
	}

	t.Run("not newer", func(t *testing.T) {
		r := newUpdateRig(t)
		one := lifecycle.CurrentRelease(r.data)
		r.u.build.Version = "v0.0.2"
		if err := r.applied(); err == nil {
			t.Error("the job passed")
		}
		r.wantLast(UpdateFailed, ReasonNotNewer)
		r.wantUntouched(one)
	})
	// The candidate's bundle is right, and its own upgrade refuses it.
	t.Run("refused by the upgrade", func(t *testing.T) {
		r := newUpdateRig(t)
		one := lifecycle.CurrentRelease(r.data)
		r.server.publish(t, "v0.0.2", r.candidate("v0.0.2", r.server.address(), `printf '{"outcome":"refused","message":"not pinned"}\n' >"$outcome"; exit 1`), installedCore)
		if err := r.applied(); err == nil {
			t.Error("the job passed")
		}
		r.wantLast(UpdateRefused, "")
		r.wantUntouched(one)
	})
}

type zeroes struct{}

func (zeroes) Read(p []byte) (int, error) { return len(p), nil }

// The read stops one byte past the size the manifest gives.
func TestADownloadReadsAtMostItsSize(t *testing.T) {
	s := newReleaseServer(t)
	read := make(chan int, 1)
	s.answer("/releases/download/v0.0.2/"+bundleName("v0.0.2"), func(w http.ResponseWriter, _ *http.Request) {
		n := 0
		for {
			wrote, err := w.Write(make([]byte, 64<<10))
			n += wrote
			if err != nil || n > 64<<20 {
				read <- n
				return
			}
		}
	})
	path := filepath.Join(t.TempDir(), "bundle")
	err := s.source().download(context.Background(), manifest{"v0.0.2", bundleName("v0.0.2"), 100, strings.Repeat("a", 64), strings.Repeat("b", 64)}, path)
	var failed updateFailure
	if !errors.As(err, &failed) || failed.reason != ReasonChecksum {
		t.Fatalf("failed as %v", err)
	}
	if info, err := os.Stat(path + ".part"); err != nil || info.Size() != 101 {
		t.Errorf("it kept %v %v", info, err)
	}
	if n := <-read; n > 64<<20 {
		t.Errorf("it took %d bytes", n)
	}
}

// The job touches nothing until it holds the lock: it waits out another lifecycle command, and what that
// command changed decides. An uninstall leaves it nothing to do, and an upgrade over SSH makes it moved.
func TestAJobWaitsForTheLockAndReadsWhatIsThere(t *testing.T) {
	start := func(r *updateRig) (release func(), ended chan error) {
		lock, err := lifecycle.Hold(r.lockPath(), 0)
		if err != nil {
			r.t.Fatal(err)
		}
		a, _ := readAttempt(r.data)
		before := r.tree()
		ended = make(chan error, 1)
		go func() { ended <- r.u.apply(context.Background(), a.Attempt, io.Discard) }()
		time.Sleep(250 * time.Millisecond)
		if !sameTree(before, r.tree()) {
			r.t.Error("the job changed a file before it held the lock")
		}
		return func() { lifecycle.Drop(lock, r.lockPath()) }, ended
	}
	t.Run("uninstalled", func(t *testing.T) {
		r := newUpdateRig(t)
		r.launched()
		release, ended := start(r)
		if err := os.RemoveAll(r.data); err != nil {
			t.Fatal(err)
		}
		release()
		if err := <-ended; err == nil {
			t.Error("the job ran")
		}
		if _, err := os.Stat(r.data); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("the job made %s again: %v", r.data, err)
		}
		if _, err := os.Stat(r.lockPath()); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("the job left the lock's file: %v", err)
		}
	})
	t.Run("upgraded over SSH", func(t *testing.T) {
		r := newUpdateRig(t)
		r.launched()
		release, ended := start(r)
		// The upgrade by hand makes another release current under the lock.
		if err := os.MkdirAll(lifecycle.ReleaseDir(r.data, "by-hand"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Remove(filepath.Join(r.data, "current")); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(filepath.Join("releases", "by-hand"), filepath.Join(r.data, "current")); err != nil {
			t.Fatal(err)
		}
		os.RemoveAll(lifecycle.ReleaseDir(r.data, "one"))
		release()
		if err := <-ended; err == nil {
			t.Error("the job ran")
		}
		r.systemd.says(unitGone)
		r.wantLast(UpdateFailed, ReasonMoved)
		r.wantUntouched("by-hand")
		if n := r.server.asked(manifestName); n != 0 {
			t.Errorf("it asked %d times for a release it can't install", n)
		}
	})
	t.Run("another attempt took its place", func(t *testing.T) {
		r := newUpdateRig(t)
		first := r.launched()
		r.systemd.says(unitGone)
		r.launched()
		before := r.tree()
		if err := r.u.apply(context.Background(), first, io.Discard); err == nil || !sameTree(before, r.tree()) {
			t.Errorf("the first attempt's job: %v", err)
		}
	})
}

// An install, upgrade or uninstall over SSH during the download is busy.
func TestTheJobHoldsTheLockWhileItDownloads(t *testing.T) {
	r := newUpdateRig(t)
	asked, answer := make(chan struct{}), make(chan struct{})
	r.server.answer("/releases/download/v0.0.2/"+r.m.Bundle, func(w http.ResponseWriter, r *http.Request) {
		close(asked)
		<-answer
		http.NotFound(w, r)
	})
	id := r.launched()
	ended := make(chan error, 1)
	go func() { ended <- r.u.apply(context.Background(), id, io.Discard) }()
	<-asked
	if _, err := lifecycle.Hold(r.lockPath(), 0); !errors.Is(err, lifecycle.ErrBusy) {
		t.Errorf("a lifecycle command during the download: %v", err)
	}
	close(answer)
	<-ended
}

// A stop during the download ends the attempt stopped, and one during the upgrade goes on to the upgrade,
// which is waited out: it puts the old release back.
func TestAStoppedJob(t *testing.T) {
	t.Run("in the download", func(t *testing.T) {
		r := newUpdateRig(t)
		one := lifecycle.CurrentRelease(r.data)
		ctx, stop := context.WithCancel(context.Background())
		r.server.answer("/releases/download/v0.0.2/"+r.m.Bundle, func(w http.ResponseWriter, r *http.Request) {
			stop()
			<-r.Context().Done()
		})
		if err := r.u.apply(ctx, r.launched(), io.Discard); err == nil {
			t.Error("the job passed")
		}
		r.systemd.says(unitGone)
		r.wantLast(UpdateFailed, ReasonStopped)
		r.wantUntouched(one)
	})
	t.Run("in the upgrade", func(t *testing.T) {
		r := newUpdateRig(t)
		one := lifecycle.CurrentRelease(r.data)
		// Past its boundary the upgrade puts the old release back on a SIGTERM, and says so.
		r.m = r.server.publish(t, "v0.0.2", r.candidate("v0.0.2", r.server.address(), `trap 'ln -sfn releases/one "$data/current"; printf '"'"'{"outcome":"rolledBack","message":"stopped"}\n'"'"' >"$outcome"; exit 1' TERM
    ln -sfn releases/v0.0.2 "$data/current"
    while :; do sleep 0.01; done`), installedCore)
		ctx, stop := context.WithCancel(context.Background())
		defer stop()
		go func() {
			for lifecycle.CurrentRelease(r.data) == one {
				time.Sleep(time.Millisecond)
			}
			stop()
		}()
		var out bytes.Buffer
		if err := r.u.apply(ctx, r.launched(), &out); err == nil {
			t.Error("the job passed")
		}
		r.systemd.says(unitGone)
		if end := r.mustView().Last; end == nil || end.Outcome != UpdateRolledBack {
			t.Fatalf("it ended %+v\n%s", end, out.String())
		}
		if now := lifecycle.CurrentRelease(r.data); now != one {
			t.Errorf("current names %s", now)
		}
	})
}

// An upgrade that dies before it says how it ended: with no journal it changed nothing, and the attempt is
// stopped. With one, the attempt says nothing yet: it was cut short in its switch, which the stop-post and
// the recovery put back, as internal/install's tests take it.
func TestAnUpgradeThatDiesWithoutAWord(t *testing.T) {
	t.Run("before its journal", func(t *testing.T) {
		r := newUpdateRig(t)
		one := lifecycle.CurrentRelease(r.data)
		r.m = r.server.publish(t, "v0.0.2", r.candidate("v0.0.2", r.server.address(), "kill -9 $$"), installedCore)
		if err := r.applied(); err == nil {
			t.Error("the job passed")
		}
		if last := r.wantLast(UpdateFailed, ReasonStopped); !strings.Contains(*last.Message, "signal: killed") {
			t.Errorf("it says %s", *last.Message)
		}
		r.wantUntouched(one)
	})
	t.Run("in its switch", func(t *testing.T) {
		r := newUpdateRig(t)
		r.m = r.server.publish(t, "v0.0.2", r.candidate("v0.0.2", r.server.address(), `mkdir "$data/rollback"; kill -9 $$`), installedCore)
		if err := r.applied(); err == nil || !strings.Contains(err.Error(), "ended in its switch") {
			t.Errorf("the job: %v", err)
		}
		r.wantLast(UpdateFailed, ReasonInterrupted)
	})
}

// update over SSH: the plan changes nothing, --yes follows the job to its end, and only a landing is success.
func TestUpdateOverSSH(t *testing.T) {
	ctx := context.Background()
	run := func(r *updateRig, apply bool) (string, error) {
		var out bytes.Buffer
		err := r.u.update(ctx, apply, &out)
		return out.String(), err
	}
	r := newUpdateRig(t)
	before := r.tree()
	out, err := run(r, false)
	if err != nil || !strings.Contains(out, "update v0.0.1 to v0.0.2, whose notes are "+r.server.address()+"/tag/v0.0.2") || !strings.Contains(out, "The core stays running: VPN Client and UniFi OS flows stay up, unless the new release starts it with other settings, which takes one restart; LAN listeners and Network routing reconnect.") || !strings.Contains(out, "Nothing changed") {
		t.Errorf("the plan: %v\n%s", err, out)
	}
	if !sameTree(before, r.tree()) || len(r.systemd.launches()) != 0 {
		t.Error("the plan changed something")
	}
	for name, c := range map[string]struct {
		change func(*updateRig)
		says   string
	}{
		"a development build": {func(r *updateRig) { r.u.build = Build{Version: "dev-1234"} }, "takes no updates"},
		"a bundle's own":      {func(r *updateRig) { r.u.release = nil }, "current/sidegate update"},
		"a release that isn't current": {func(r *updateRig) {
			other := "0123456789ab"
			r.u.release = &other
		}, "current/sidegate update"},
		"no manifest": {func(r *updateRig) { r.server.answer(manifestPath(false), http.NotFound) }, "nothing changed"},
	} {
		r := newUpdateRig(t)
		c.change(r)
		if out, err := run(r, true); err == nil || !strings.Contains(err.Error(), c.says) {
			t.Errorf("%s: %v\n%s", name, err, out)
		}
	}
	m := r.m
	m.Version, m.Bundle = "v0.0.1", bundleName("v0.0.1")
	r.server.latest(m)
	if out, err := run(r, true); err != nil || !strings.Contains(out, "Nothing in the stable releases is newer than sidegate v0.0.1") || len(r.systemd.launches()) != 0 {
		t.Errorf("nothing newer: %v %s", err, out)
	}
	r.server.latest(r.m)
	if os.Geteuid() != 0 {
		if _, err := run(r, true); err == nil || !strings.Contains(err.Error(), "root") {
			t.Errorf("not root: %v", err)
		}
	}

	follow := func(r *updateRig) (string, error) {
		id := r.launched()
		go func() {
			r.u.apply(ctx, id, io.Discard)
			r.systemd.says(unitGone)
		}()
		var out bytes.Buffer
		err := r.u.follow(ctx, id, &out)
		return out.String(), err
	}
	if out, err := follow(newUpdateRig(t)); err != nil || !strings.Contains(out, "v0.0.2 is installed") {
		t.Errorf("followed to its landing: %v %s", err, out)
	}
	bad := newUpdateRig(t)
	bad.server.answer("/releases/download/v0.0.2/"+bad.m.Bundle, http.NotFound)
	if out, err := follow(bad); err == nil || !strings.Contains(err.Error(), "downloadFailed") {
		t.Errorf("followed to its failure: %v %s", err, out)
	}
}

// The routes: what each answers, and the checks in front of it.
func TestTheUpdateRoutes(t *testing.T) {
	h, server := newPageDaemon(t)
	app, _ := h.current()
	r := newUpdateRig(t)
	app.updates = r.u
	body := func(reply answer) (view UpdateView) {
		t.Helper()
		if err := json.Unmarshal([]byte(reply.body), &view); err != nil {
			t.Fatalf("%+v: %v", reply, err)
		}
		return view
	}
	post := func(path, body string) answer { return mutate(t, server.URL, http.MethodPost, path, "", nil, body) }

	if view := body(read(t, server.URL, "api/update")); !view.Releases || view.Version != "v0.0.1" || view.Check.At != nil || view.Offer != nil || view.Last != nil {
		t.Errorf("at first %+v", view)
	}
	settings, _ := json.Marshal(app.Settings())
	if !strings.Contains(string(settings), `"checkForUpdates":true`) {
		t.Fatalf("settings %s", settings)
	}
	set := func(on bool) {
		t.Helper()
		settings := app.Settings()
		if _, err := app.Execute(context.Background(), PutUpdatePreferences{Expected: settings.Revision, CheckForUpdates: on, ReleaseCandidates: settings.ReleaseCandidates}); err != nil {
			t.Fatal(err)
		}
	}
	set(false)
	if reply := post("api/update/check", `{"auto":true}`); reply.status != 200 || r.server.manifests() != 0 || body(reply).Check.At != nil {
		t.Errorf("an automatic check turned off: %+v, %d fetches", reply, r.server.manifests())
	}
	if reply := post("api/update/check", `{"auto":false}`); reply.status != 200 || r.server.manifests() != 1 || body(reply).Offer == nil {
		t.Errorf("a press with it off: %+v, %d fetches", reply, r.server.manifests())
	}
	set(true)
	r.clock = r.clock.Add(checkEvery)
	for range 2 {
		if reply := post("api/update/check", `{"auto":true}`); reply.status != 200 || r.server.manifests() != 2 {
			t.Errorf("an automatic check with it on: %+v, %d fetches", reply, r.server.manifests())
		}
	}
	for _, c := range []struct{ path, body string }{{"api/update/check", ``}, {"api/update/check", `{}`}, {"api/update/check", `{"auto":"no"}`}, {"api/update/check", `{"auto":true,"x":1}`},
		{"api/update", ``}, {"api/update", `{"version":"v0.0.2"}`}, {"api/update", `{"restartsCore":false}`}, {"api/update", `{"version":"v0.0.2","restartsCore":false,"attempt":"x"}`}} {
		if reply := post(c.path, c.body); reply.status != 400 || !strings.Contains(reply.body, "malformed") {
			t.Errorf("%s %s: %+v", c.path, c.body, reply)
		}
	}
	for _, path := range []string{"api/update/check", "api/update"} {
		if reply := mutate(t, server.URL, http.MethodPost, path, "", map[string]string{CSRFHeader: "stale"}, `{"auto":true}`); reply.status != 403 || !strings.Contains(reply.body, "csrf") {
			t.Errorf("%s with another token: %+v", path, reply)
		}
	}
	if len(r.systemd.launches()) != 0 {
		t.Fatal("a refused request started a job")
	}
	if view := body(read(t, server.URL, "api/update")); view.Guide == nil || *view.Guide != strings.TrimSuffix(r.server.address(), "/releases")+"/blob/v0.0.1/docs/operate.md" {
		t.Errorf("the recovery guide: %+v", view)
	}
	first := post("api/update", `{"version":"v0.0.2","restartsCore":false}`)
	again := post("api/update", `{"version":"v0.0.2","restartsCore":false}`)
	if first.status != 202 || again.status != 202 || first.body != again.body || body(first).Running == nil || len(r.systemd.launches()) != 1 {
		t.Errorf("a press and another: %+v %+v", first, again)
	}
	r.systemd.showErr = errors.New("no bus")
	if reply := read(t, server.URL, "api/update"); reply.status != 503 {
		t.Errorf("with systemd silent: %+v", reply)
	}
	r.systemd.showErr = nil

	app.SetBuild(Build{Version: "dev-1234"}, nil)
	if view := body(read(t, server.URL, "api/update")); view != (UpdateView{Version: "dev-1234"}) {
		t.Errorf("a development build says %+v", view)
	}
	if reply := post("api/update/check", `{"auto":true}`); reply.status != 200 || body(reply).Releases {
		t.Errorf("its automatic check: %+v", reply)
	}
	for path, body := range map[string]string{"api/update/check": `{"auto":false}`, "api/update": `{"version":"v0.0.2","restartsCore":false}`} {
		if reply := post(path, body); reply.status != 422 || !strings.Contains(reply.body, string(RefusedNoReleases)) {
			t.Errorf("its %s: %+v", path, reply)
		}
	}
}
