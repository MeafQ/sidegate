package daemon

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"sidegate/internal/domain"
	gateway "sidegate/internal/runtime"
)

// pageAnswer is what a page write's route answered, and the view the page could read as it was written.
type pageAnswer struct {
	status   int
	body     string
	revision string
	view     View
}

// answerRecorder keeps the view the page could read as the answer was written.
type answerRecorder struct {
	*httptest.ResponseRecorder
	app  *App
	view View
}

func (a *answerRecorder) WriteHeader(code int) {
	a.view = a.app.Snapshot()
	a.ResponseRecorder.WriteHeader(code)
}

func (a *answerRecorder) answer() pageAnswer {
	return pageAnswer{a.Code, a.Body.String(), a.Header().Get(RevisionHeader), a.view}
}

// requestWith hands the page's handler a write with headers and a JSON body, as nginx does, and closes
// done once its caller is answered.
func (r *rig) requestWith(method, path, key string, headers map[string]string, body string) (*answerRecorder, <-chan struct{}) {
	return r.requestIn(context.Background(), method, path, key, headers, body)
}

// requestIn is requestWith from a client whose connection is ctx: cancelling it is the client leaving.
func (r *rig) requestIn(ctx context.Context, method, path, key string, headers map[string]string, body string) (*answerRecorder, <-chan struct{}) {
	if r.app.commands == nil {
		r.app.proof, r.app.bootstrap.BasePath = []byte("proof"), DefaultBasePath
		r.app.commands, r.app.manual = make(chan envelope), make(chan manualProbe)
		r.page = r.app.handler(nil, func() string { return "token" }, nil)
	}
	req := httptest.NewRequestWithContext(ctx, method, DefaultBasePath+path, strings.NewReader(body))
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	req.Header.Set(AuthHeader, "200")
	req.Header.Set(RoleHeader, "owner")
	req.Header.Set(ProofHeader, "proof")
	req.Header.Set(CSRFHeader, "token")
	req.Header.Set("Idempotency-Key", key)
	rec := &answerRecorder{ResponseRecorder: httptest.NewRecorder(), app: r.app}
	done := make(chan struct{})
	go func() {
		defer close(done)
		r.page.ServeHTTP(rec, req)
	}()
	return rec, done
}

// A command's caller hears once its turn has published the view at the answer's revision. What the turn
// does after that, the plans, records, trim and erase, comes after the answer: the caller hears while
// the runtime has yet to take the turn's plan, and a failure there stops the daemon without taking back
// an answer whose move is staged and published.
func TestACommandIsAnsweredOnceItsViewIsPublished(t *testing.T) {
	const direct = `{"kind":"setExit","exit":{"kind":"direct"},"duration":"always"}`
	wantDirect := func(t *testing.T, a pageAnswer) {
		t.Helper()
		revision, err := strconv.ParseUint(a.revision, 10, 64)
		if err != nil {
			t.Fatalf("the edit answered revision %q", a.revision)
		}
		if a.view.Revision < domain.IntentRevision(revision) {
			t.Errorf("as the edit's answer was written the view was at %d, before the answer's %d", a.view.Revision, revision)
		}
		for _, s := range a.view.Slots {
			if s.ID == "eu" && (s.Exit.Kind != "direct" || s.Server != nil) {
				t.Errorf("as the edit's answer was written the view had eu on %+v, server %v", s.Exit, s.Server)
			}
		}
	}

	held := newRig(t, t.TempDir())
	electA(t, held)
	held.c.goals = make(chan gateway.Plan)
	version := held.c.state.slots["eu"].Slot.Version
	rec, done := held.requestWith(http.MethodPut, "api/slots/eu", "plan-held", at(version), direct)
	turn := make(chan error, 1)
	go func() { turn <- held.c.take(context.Background(), <-held.app.commands) }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Error("the edit was answered only once the runtime took the turn's plan")
	}
	<-held.c.goals
	if err := <-turn; err != nil {
		t.Fatal(err)
	}
	<-done
	a := rec.answer()
	if a.status != http.StatusOK {
		t.Fatalf("the edit whose plan the runtime had yet to take answered %d %s", a.status, a.body)
	}
	wantDirect(t, a)

	r := newRig(t, t.TempDir())
	electA(t, r)
	mustExec(t, r.c.store.writer, `CREATE TRIGGER fail_plan BEFORE UPDATE ON meta WHEN NEW.key='runtime_generation' BEGIN SELECT RAISE(ABORT,'plan write fails'); END`)
	r.c.state.runtimeGeneration = r.c.state.generationCeiling // The next plan's generation needs the next block.
	rec, done = r.requestWith(http.MethodPut, "api/slots/eu", "plan-fails", at(r.c.state.slots["eu"].Slot.Version), direct)
	stopped := r.c.take(context.Background(), <-r.app.commands)
	<-done
	if stopped == nil {
		t.Fatal("the daemon went on after the plan failed to write")
	}
	a = rec.answer()
	if a.status != http.StatusOK {
		t.Fatalf("an edit whose move was staged answered %d %s", a.status, a.body)
	}
	wantDirect(t, a)
}
