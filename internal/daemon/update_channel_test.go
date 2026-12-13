package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"sidegate/internal/lifecycle"
)

// headOf is a valid manifest of version, whose bundle isn't served.
func headOf(version string) manifest {
	return manifest{version, bundleName(version), 1, strings.Repeat("a", 64), strings.Repeat("b", 64)}
}

// The stable channel reads the release marked Latest alone, which names no release candidate. The
// candidates' reads it and the rc branch's, and takes the newer: the rc branch's may lag a release that
// graduated, and either may not be published yet. Any other failure of either is the check's.
func TestEachChannelReadsItsOwnHead(t *testing.T) {
	broken := func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(500) }
	garbled := func(w http.ResponseWriter, _ *http.Request) { w.Write([]byte("{")) }
	for name, c := range map[string]struct {
		candidates     bool
		stable, rc     string           // Each head's version, none when empty.
		stableAt, rcAt http.HandlerFunc // Each head's answer, in place of its version's.
		want           string
		failure        CheckFailure
	}{
		"stable":                                {false, "v0.0.2", "v0.0.3-rc.1", nil, nil, "v0.0.2", ""},
		"stable, its head a candidate":          {false, "v0.0.3-rc.1", "", nil, nil, "", CheckMalformed},
		"stable, with no head":                  {false, "", "v0.0.3-rc.1", nil, nil, "", CheckFilesUnavailable},
		"stable, its head garbled":              {false, "", "v0.0.3-rc.1", garbled, nil, "", CheckMalformed},
		"candidates":                            {true, "v0.0.2", "v0.0.3-rc.1", nil, nil, "v0.0.3-rc.1", ""},
		"candidates, graduated":                 {true, "v0.0.2", "v0.0.3", nil, nil, "v0.0.3", ""},
		"candidates, both at one release":       {true, "v0.0.3", "v0.0.3", nil, nil, "v0.0.3", ""},
		"candidates, the rc branch lagging":     {true, "v0.0.3", "v0.0.3-rc.2", nil, nil, "v0.0.3", ""},
		"candidates, a stable release newer":    {true, "v0.1.0", "v0.0.9-rc.1", nil, nil, "v0.1.0", ""},
		"candidates, with no head of their own": {true, "v0.0.2", "", nil, nil, "v0.0.2", ""},
		"candidates, with no stable release":    {true, "", "v0.0.1-rc.1", nil, nil, "v0.0.1-rc.1", ""},
		"candidates, with neither":              {true, "", "", nil, nil, "", CheckFilesUnavailable},
		"candidates, a tag that isn't one":      {true, "v0.0.2", "v0.0.3-rc1", nil, nil, "", CheckMalformed},
		"candidates, Latest a candidate":        {true, "v0.0.3-rc.1", "v0.0.3-rc.1", nil, nil, "", CheckMalformed},
		"candidates, the rc branch garbled":     {true, "v0.0.2", "", nil, garbled, "", CheckMalformed},
		"candidates, the rc branch broken":      {true, "v0.0.2", "", nil, broken, "", CheckUnreachable},
		"candidates, Latest broken":             {true, "", "v0.0.3-rc.1", broken, nil, "", CheckUnreachable},
		"candidates, Latest garbled":            {true, "", "v0.0.3-rc.1", garbled, nil, "", CheckMalformed},
	} {
		t.Run(name, func(t *testing.T) {
			s := newReleaseServer(t)
			if c.stable != "" {
				s.latest(headOf(c.stable))
			}
			if c.rc != "" {
				s.candidateHead(headOf(c.rc))
			}
			if c.stableAt != nil {
				s.answer(manifestPath(false), c.stableAt)
			}
			if c.rcAt != nil {
				s.answer(manifestPath(true), c.rcAt)
			}
			m, err := s.source().latest(context.Background(), c.candidates)
			switch {
			case c.failure == "" && (err != nil || m != headOf(c.want)):
				t.Errorf("read %+v: %v", m, err)
			case c.failure != "" && (err == nil || checkFailureOf(err) != c.failure):
				t.Errorf("failed as %v, want %s", err, c.failure)
			}
			stableServed, rcServed := c.stable != "" || c.stableAt != nil, c.rc != "" || c.rcAt != nil
			once := map[bool]int{true: 1}
			if s.fetchesOf(false) != once[stableServed] || s.fetchesOf(true) != once[c.candidates && rcServed] {
				t.Errorf("it read Latest %d times and the rc branch %d", s.fetchesOf(false), s.fetchesOf(true))
			}
		})
	}
}

func TestMalformedManifestNamesItsURL(t *testing.T) {
	s := newReleaseServer(t)
	for _, rc := range []bool{false, true} {
		s.serve(manifestPath(rc), []byte("{"))
		_, err := s.source().head(context.Background(), rc)
		want := s.URL + "/OWNER/sidegate" + manifestPath(rc) + ": "
		if err == nil || checkFailureOf(err) != CheckMalformed || !strings.HasPrefix(err.Error(), want) {
			t.Errorf("malformed manifest at %s: %v", manifestPath(rc), err)
		}
	}
}

// The candidates' two reads share one wait: a head that never answers ends the check when the stable
// check would, whichever it is.
func TestTheCandidatesWaitOnce(t *testing.T) {
	for _, rc := range []bool{false, true} {
		s := newReleaseServer(t)
		s.latest(headOf("v0.0.2"))
		s.candidateHead(headOf("v0.0.3-rc.1"))
		hang := make(chan struct{})
		s.answer(manifestPath(rc), func(w http.ResponseWriter, r *http.Request) {
			select {
			case <-hang:
			case <-r.Context().Done():
			}
		})
		ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
		start := time.Now()
		_, err := s.source().latest(ctx, true)
		cancel()
		close(hang)
		if err == nil || checkFailureOf(err) != CheckUnreachable || time.Since(start) > 5*time.Second {
			t.Errorf("with the rc branch's head hanging %t: %v after %s", rc, err, time.Since(start))
		}
	}
}

// An update never goes back, a candidate's own release is newer than it, the stable channel offers no
// candidate whatever its file says, and the candidates' offer the newer of both heads, whichever lags.
func TestTheOfferNeverGoesBackAndACandidateGraduates(t *testing.T) {
	for _, c := range []struct {
		running    string
		candidates bool
		stable, rc string // Each head's version, none when empty.
		offered    string
	}{
		{"v0.0.1", false, "v0.0.2", "", "v0.0.2"},
		{"v0.0.1", true, "v0.0.1", "v0.0.2-rc.1", "v0.0.2-rc.1"},
		{"v0.0.1", true, "", "v0.0.2-rc.1", "v0.0.2-rc.1"},
		{"v0.0.2-rc.1", true, "v0.0.1", "v0.0.2-rc.2", "v0.0.2-rc.2"},
		{"v0.0.2-rc.1", true, "v0.0.1", "v0.0.2", "v0.0.2"},
		{"v0.0.2-rc.1", true, "v0.0.2", "v0.0.2-rc.1", "v0.0.2"},
		{"v0.0.2-rc.1", true, "v0.0.2", "", "v0.0.2"},
		{"v0.0.2-rc.1", false, "v0.0.2", "", "v0.0.2"},
		{"v0.0.2", true, "v0.0.2", "v0.0.3-rc.1", "v0.0.3-rc.1"},
		{"v0.0.2-rc.2", true, "v0.0.1", "v0.0.2-rc.1", ""},
		{"v0.0.2-rc.2", true, "v0.0.1", "v0.0.2-rc.2", ""},
		{"v0.0.2-rc.1", false, "v0.0.1", "", ""},
		{"v0.0.2", true, "v0.0.2", "v0.0.2-rc.3", ""},
		{"v0.0.2", true, "v0.0.1", "v0.0.1", ""},
		{"v0.0.3-rc.1", true, "v0.0.2", "v0.0.2-rc.3", ""},
	} {
		r := newUpdateRig(t)
		r.version = c.running
		r.u = r.updater()
		r.rc.Store(c.candidates)
		head := func(version string) manifest {
			m := r.m
			m.Version, m.Bundle = version, bundleName(version)
			return m
		}
		if c.stable != "" {
			r.server.latest(head(c.stable))
		} else {
			r.server.answer(manifestPath(false), http.NotFound)
		}
		if c.rc != "" {
			r.server.candidateHead(head(c.rc))
		}
		r.mustCheck(false)
		if got := r.mustView().Offer; (got != nil) != (c.offered != "") || got != nil && got.Version != c.offered {
			t.Errorf("%s with candidates %t, the heads %q and %q: offered %+v", c.running, c.candidates, c.stable, c.rc, got)
		}
	}
	r := newUpdateRig(t)
	if offer := r.u.offerOf(context.Background(), "v0.0.3-rc.1", installedCore, false); offer != nil {
		t.Errorf("the stable channel offered %+v", offer)
	}
}

// A toggle shows nothing of the other channel: not its offer, its failure, nor when it checked, and a check
// of the new one is due at once. A failed check keeps its own channel's offer, and only that.
func TestAToggleShowsNothingOfTheOtherChannel(t *testing.T) {
	r := newUpdateRig(t)
	rc := r.server.release(t, "v0.0.3-rc.1", r.candidate("v0.0.3-rc.1", r.server.address(), ":"), installedCore)
	r.server.candidateHead(rc)
	wantOffer := func(version string, failure CheckFailure, why string) {
		t.Helper()
		view := r.mustView()
		switch {
		case version == "" && view.Offer != nil, version != "" && (view.Offer == nil || view.Offer.Version != version):
			t.Errorf("%s: offered %+v, want %q", why, view.Offer, version)
		case failure == "" && view.Check.Failure != nil, failure != "" && (view.Check.Failure == nil || *view.Check.Failure != failure):
			t.Errorf("%s: the check reads %+v, want %q", why, view.Check, failure)
		}
	}
	r.mustCheck(true)
	wantOffer("v0.0.2", "", "the stable check")
	r.rc.Store(true)
	if view := r.mustView(); view.Check.At != nil || view.Offer != nil || view.Check.Failure != nil {
		t.Errorf("after the toggle the view reads %+v", view)
	}
	r.mustCheck(true)
	if r.server.fetchesOf(true) != 1 {
		t.Fatal("the automatic check after the toggle wasn't due")
	}
	wantOffer("v0.0.3-rc.1", "", "the candidates' check")
	r.mustCheck(true)
	if r.server.fetchesOf(true) != 1 {
		t.Error("the candidates' automatic check was due twice a day")
	}

	r.server.answer(manifestPath(true), func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(500) })
	r.mustCheck(false)
	wantOffer("v0.0.3-rc.1", CheckUnreachable, "a failed candidates' check")

	r.rc.Store(false)
	wantOffer("", "", "back on the stable channel")
	r.server.answer(manifestPath(false), func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(500) })
	r.mustCheck(true)
	if r.server.fetchesOf(false) != 4 { // The stable check, the candidates' two, and this one.
		t.Error("the stable channel's check after the toggle wasn't due")
	}
	wantOffer("", CheckUnreachable, "a failed stable check")
	// A daemon that restarted reads the same.
	r.u = r.updater()
	wantOffer("", CheckUnreachable, "after a restart")
}

// A check of the other channel joins none that runs, and the one it took the place of keeps nothing.
func TestACheckOfTheOtherChannelJoinsNone(t *testing.T) {
	r := newUpdateRig(t)
	rc := r.server.release(t, "v0.0.3-rc.1", r.candidate("v0.0.3-rc.1", r.server.address(), ":"), installedCore)
	r.server.candidateHead(rc)
	asked, answer := make(chan struct{}), make(chan struct{})
	release := sync.OnceFunc(func() { close(answer) })
	defer release()
	raw, _ := json.Marshal(r.m)
	var held atomic.Bool
	r.server.answer(manifestPath(false), func(w http.ResponseWriter, _ *http.Request) {
		if held.CompareAndSwap(false, true) { // The stable check's read; the candidates' own answers at once.
			close(asked)
			<-answer
		}
		w.Write(raw)
	})
	stable := make(chan error, 1)
	go func() { stable <- r.u.check(context.Background(), false) }()
	<-asked
	r.rc.Store(true)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := r.u.check(ctx, true); err != nil {
		t.Fatalf("the candidates' check waited for the stable one: %v", err)
	}
	if offer := r.mustView().Offer; offer == nil || offer.Version != "v0.0.3-rc.1" {
		t.Fatalf("offered %+v", offer)
	}
	release()
	if err := <-stable; err != nil {
		t.Fatal(err)
	}
	if offer := r.mustView().Offer; offer == nil || offer.Version != "v0.0.3-rc.1" {
		t.Errorf("the stable check that ended later took check.json: offered %+v", offer)
	}
	r.rc.Store(false)
	if view := r.mustView(); view.Offer != nil || view.Check.At != nil {
		t.Errorf("the stable check that was replaced was kept: %+v", view)
	}
}

// An attempt that found its channel's head moved on supersedes that channel's offer alone.
func TestSupersessionIsOfItsChannel(t *testing.T) {
	r := newUpdateRig(t)
	r.mustCheck(false)
	if _, err := r.u.launch(context.Background(), "v0.0.2", false, true); err != nil {
		t.Fatal(err)
	}
	a, _ := readAttempt(r.data)
	if err := writeJSON(attemptOutcome(r.data, a.Attempt), updateFailure{ReasonOfferChanged, os.ErrNotExist}.end()); err != nil {
		t.Fatal(err)
	}
	r.systemd.says(unitGone)
	if offer := r.mustView().Offer; offer == nil || offer.Version != "v0.0.2" {
		t.Errorf("the candidates' attempt superseded the stable offer: %+v", offer)
	}
	r.mustCheck(true)
	if r.server.fetchesOf(false) != 1 {
		t.Error("the candidates' attempt made a stable check due")
	}
	// Of its own channel, it does.
	r.rc.Store(true)
	r.server.candidateHead(r.m)
	r.mustCheck(false)
	if offer := r.mustView().Offer; offer != nil {
		t.Errorf("a superseded offer stayed: %+v", offer)
	}
	r.mustCheck(true)
	if r.server.fetchesOf(true) != 2 {
		t.Error("a superseded offer didn't make a check due")
	}
}

// A press that meets a toggle starts nothing, a job reads the head of the channel it was offered on
// whatever the owner chose since, and the update that runs and the last that ended stay in view across one.
func TestAPressAndAToggle(t *testing.T) {
	ctx := context.Background()
	t.Run("a press after a toggle", func(t *testing.T) {
		r := newUpdateRig(t)
		r.mustCheck(false)
		r.rc.Store(true)
		if _, refused := r.u.press(ctx, "v0.0.2", false); refused == nil || !strings.Contains(string(refused.Body), string(RefusedNothingNewer)) {
			t.Errorf("a press of the stable offer: %+v", refused)
		}
		if len(r.systemd.launches()) != 0 {
			t.Error("it started a job")
		}
	})
	t.Run("a toggle during a press", func(t *testing.T) {
		r := newUpdateRig(t)
		r.mustCheck(false)
		calls := 0
		r.u.selected = func() updateChannel { calls++; return updateChannel{Candidates: calls > 1} }
		if _, refused := r.u.press(ctx, "v0.0.2", false); refused == nil || !strings.Contains(string(refused.Body), string(RefusedOfferChanged)) {
			t.Errorf("a press the toggle met: %+v", refused)
		}
		if a, _ := readAttempt(r.data); a != nil || len(r.systemd.launches()) != 0 {
			t.Errorf("it started %+v", a)
		}
	})
	t.Run("a job pinned to its channel", func(t *testing.T) {
		r := newUpdateRig(t)
		r.rc.Store(true)
		r.server.latest(headOf("v0.0.1"))
		rc := r.server.release(t, "v0.0.2-rc.1", r.candidate("v0.0.2-rc.1", r.server.address(), ":"), installedCore)
		r.server.candidateHead(rc)
		r.mustCheck(false)
		view, refused := r.u.press(ctx, "v0.0.2-rc.1", false)
		if refused != nil || view.Running == nil {
			t.Fatalf("%+v %+v", view, refused)
		}
		if a, _ := readAttempt(r.data); !a.Candidates || a.Version != "v0.0.2-rc.1" {
			t.Errorf("the attempt is %+v", a)
		}
		// The owner turns candidates off while it runs: it stays in view, and a press is answered with it.
		r.rc.Store(false)
		r.mustCheck(false)
		if again, refused := r.u.press(ctx, "v0.0.2", false); refused != nil || again.Running == nil || again.Running.Attempt != view.Running.Attempt {
			t.Errorf("a press of the stable offer while it runs: %+v %+v", again, refused)
		}
		var out bytes.Buffer
		if err := r.u.apply(ctx, view.Running.Attempt, &out); err != nil {
			t.Fatalf("%v\n%s", err, out.String())
		}
		r.systemd.says(unitGone)
		if now := lifecycle.CurrentRelease(r.data); now != "v0.0.2-rc.1" {
			t.Errorf("current names %s", now)
		}
		if r.server.fetchesOf(true) != 2 || !strings.Contains(out.String(), "the release candidates") {
			t.Errorf("the job read %d candidates' heads:\n%s", r.server.fetchesOf(true), out.String())
		}
		if last := r.wantLast(UpdateLanded, ""); last.Version != "v0.0.2-rc.1" {
			t.Errorf("last %+v", last)
		}
	})
	t.Run("a candidates' job of the release its rc head lags", func(t *testing.T) {
		r := newUpdateRig(t)
		r.rc.Store(true)
		r.server.candidateHead(r.server.release(t, "v0.0.2-rc.1", r.candidate("v0.0.2-rc.1", r.server.address(), ":"), installedCore))
		r.mustCheck(false)
		view, refused := r.u.press(ctx, "v0.0.2", false)
		if refused != nil || view.Running == nil {
			t.Fatalf("the graduated release isn't offered: %+v %+v", view, refused)
		}
		if err := r.u.apply(ctx, view.Running.Attempt, io.Discard); err != nil {
			t.Fatal(err)
		}
		r.systemd.says(unitGone)
		if now := lifecycle.CurrentRelease(r.data); now != "v0.0.2" {
			t.Errorf("current names %s", now)
		}
		r.wantLast(UpdateLanded, "")
	})
	t.Run("a job whose channel moved on", func(t *testing.T) {
		r := newUpdateRig(t)
		r.server.latest(headOf("v0.0.1"))
		one := lifecycle.CurrentRelease(r.data)
		r.server.candidateHead(r.server.release(t, "v0.0.2-rc.1", r.candidate("v0.0.2-rc.1", r.server.address(), ":"), installedCore))
		if _, err := r.u.launch(ctx, "v0.0.2-rc.1", false, true); err != nil {
			t.Fatal(err)
		}
		r.server.candidateHead(r.server.release(t, "v0.0.2-rc.2", r.candidate("v0.0.2-rc.2", r.server.address(), ":"), installedCore))
		a, _ := readAttempt(r.data)
		if err := r.u.apply(ctx, a.Attempt, io.Discard); err == nil {
			t.Error("it applied a candidate its channel no longer names")
		}
		r.systemd.says(unitGone)
		r.wantLast(UpdateFailed, ReasonOfferChanged)
		r.wantUntouched(one)
	})
	t.Run("a stable job and a candidate on the stable head", func(t *testing.T) {
		r := newUpdateRig(t)
		one := lifecycle.CurrentRelease(r.data)
		if _, err := r.u.launch(ctx, "v0.0.2-rc.1", false, false); err != nil {
			t.Fatal(err)
		}
		r.server.latest(r.server.release(t, "v0.0.2-rc.1", r.candidate("v0.0.2-rc.1", r.server.address(), ":"), installedCore))
		a, _ := readAttempt(r.data)
		if err := r.u.apply(ctx, a.Attempt, io.Discard); err == nil {
			t.Error("a stable job applied a candidate")
		}
		r.systemd.says(unitGone)
		r.wantLast(UpdateFailed, ReasonDownloadFailed)
		r.wantUntouched(one)
	})
}

// update over SSH reads the channel Settings stored, read-only, and says so; one it can't read is the stable
// releases, and it says that too.
func TestUpdateOverSSHReadsTheStoredChannel(t *testing.T) {
	ctx := context.Background()
	withState := func(t *testing.T, statements ...string) string {
		t.Helper()
		dir := t.TempDir()
		db, err := openState(StatePath(dir), "")
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		for _, statement := range statements {
			if _, err := db.ExecContext(ctx, statement); err != nil {
				t.Fatal(err)
			}
		}
		return dir
	}
	table := `CREATE TABLE settings(id INTEGER PRIMARY KEY CHECK(id=1), body BLOB NOT NULL)`
	for name, c := range map[string]struct {
		dir        func(*testing.T) string
		candidates bool
		says       string
	}{
		"on": {func(t *testing.T) string {
			return withState(t, table, `INSERT INTO settings VALUES(1, '{"releaseCandidates":true}')`)
		}, true, "Release candidates are on"},
		"off": {func(t *testing.T) string {
			return withState(t, table, `INSERT INTO settings VALUES(1, '{"releaseCandidates":false}')`)
		}, false, ""},
		"a row that says nothing of it": {func(t *testing.T) string { return withState(t, table, `INSERT INTO settings VALUES(1, '{}')`) }, false, ""},
		"no state.db":                   {func(t *testing.T) string { return t.TempDir() }, false, "can't be read"},
		"no settings row":               {func(t *testing.T) string { return withState(t, table) }, false, "can't be read"},
		"no settings table":             {func(t *testing.T) string { return withState(t, `CREATE TABLE x(y)`) }, false, "can't be read"},
		"a row that isn't JSON":         {func(t *testing.T) string { return withState(t, table, `INSERT INTO settings VALUES(1, 'x')`) }, false, "can't be read"},
	} {
		t.Run(name, func(t *testing.T) {
			dir := c.dir(t)
			before, _ := os.ReadFile(StatePath(dir))
			var out bytes.Buffer
			if got := storedChannel(ctx, dir, &out); got != c.candidates || (c.says == "") != (out.Len() == 0) || !strings.Contains(out.String(), c.says) {
				t.Errorf("candidates %t, said %q", got, out.String())
			}
			if after, _ := os.ReadFile(StatePath(dir)); !bytes.Equal(before, after) {
				t.Error("it changed state.db")
			}
			if entries, _ := os.ReadDir(dir); len(before) == 0 && len(entries) != 0 {
				t.Errorf("it made %d files", len(entries))
			}
		})
	}
}

// update over SSH on the candidates' channel plans the newer of both heads, and its job reads that channel.
func TestUpdateOverSSHOfTheCandidates(t *testing.T) {
	ctx := context.Background()
	r := newUpdateRig(t)
	r.rc.Store(true)
	rc := r.server.release(t, "v0.0.2-rc.1", r.candidate("v0.0.2-rc.1", r.server.address(), ":"), installedCore)
	r.server.candidateHead(rc)
	var out bytes.Buffer
	if err := r.u.update(ctx, false, &out); err != nil || !strings.Contains(out.String(), "update v0.0.1 to v0.0.2,") {
		t.Errorf("the plan with the rc head lagging: %v\n%s", err, out.String())
	}
	r.server.latest(headOf("v0.0.1"))
	out.Reset()
	if err := r.u.update(ctx, false, &out); err != nil || !strings.Contains(out.String(), "update v0.0.1 to v0.0.2-rc.1") || r.server.fetchesOf(false) != 2 || r.server.fetchesOf(true) != 2 {
		t.Errorf("the plan: %v\n%s", err, out.String())
	}
	r.server.candidateHead(manifest{"v0.0.1-rc.1", bundleName("v0.0.1-rc.1"), 1, strings.Repeat("a", 64), installedCore})
	out.Reset()
	if err := r.u.update(ctx, false, &out); err != nil || !strings.Contains(out.String(), "Nothing in the release candidates is newer than sidegate v0.0.1") {
		t.Errorf("an older candidate: %v\n%s", err, out.String())
	}
	r.server.candidateHead(rc)
	id, err := r.u.launch(ctx, "v0.0.2-rc.1", false, true)
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		r.u.apply(ctx, id, io.Discard)
		r.systemd.says(unitGone)
	}()
	out.Reset()
	if err := r.u.follow(ctx, id, &out); err != nil || !strings.Contains(out.String(), "v0.0.2-rc.1 is installed") {
		t.Errorf("followed: %v\n%s", err, out.String())
	}
}
