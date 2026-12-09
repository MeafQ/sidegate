package daemon

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	goruntime "runtime"
	"runtime/metrics"
	"strings"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

	"sidegate/internal/catalogue"
	"sidegate/internal/domain"
	"sidegate/internal/fetch"
)

const b06MaxSafeInteger uint64 = 1<<53 - 1

func b06Get(t *testing.T, r *rig, path string) *httptest.ResponseRecorder {
	t.Helper()
	if r.app.commands == nil {
		r.app.proof, r.app.bootstrap.BasePath = []byte("proof"), DefaultBasePath
		r.app.commands, r.app.manual = make(chan envelope), make(chan manualProbe)
		r.page = r.app.handler(nil, func() string { return "token" }, nil)
	}
	req := httptest.NewRequest(http.MethodGet, DefaultBasePath+path, nil)
	req.Header.Set(AuthHeader, "200")
	req.Header.Set(ProofHeader, "proof")
	rec := httptest.NewRecorder()
	r.page.ServeHTTP(rec, req)
	return rec
}

func b06Insert(t *testing.T, st *store, source string, at int64, outcome fetch.Outcome, added int, diagnostics, replaced []byte) {
	t.Helper()
	if diagnostics == nil {
		diagnostics = []byte("[]")
	}
	if _, err := st.writer.Exec(`INSERT INTO refresh_events(source, at, outcome, failure, wan_excluded, added, changed, missing, diagnostics, replaced) VALUES(?,?,?,?,?,?,?,?,?,?)`,
		source, at, int(outcome), "", 0, added, 0, 0, diagnostics, replaced); err != nil {
		t.Fatal(err)
	}
}

func b06Deref(v *uint64) any {
	if v == nil {
		return nil
	}
	return *v
}

func b06Rows(t *testing.T, st *store, source string) int {
	t.Helper()
	var n int
	if err := st.writer.QueryRow(`SELECT COUNT(*) FROM refresh_events WHERE source=?`, source).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// C55: a quota a v0.1.0 daemon stored past 2^53-1 reaches GET api/state as a count the page reads.
func TestB06StoredQuotaPastSafeIntegerServesSafe(t *testing.T) {
	r := newRig(t, t.TempDir())
	remoteSource(t, r, "acme")
	refreshed(t, r.c, "acme", parsedAcme(t, acmeText(t)), r.clock)
	at := r.clock.Format(time.RFC3339)
	body := fmt.Sprintf(`{"checked_at":%q,"updated_at":%q,"retry_after":"0001-01-01T00:00:00Z","metadata":{"Quota":{"Upload":9223372036854775807,"Download":2,"Limit":9223372036854775807,"ObservedAt":%q}}}`, at, at, at)
	if _, err := r.c.store.writer.Exec(`UPDATE fetch_state SET body=? WHERE source='acme'`, []byte(body)); err != nil {
		t.Fatal(err)
	}
	r = r.reopened()

	rec := b06Get(t, r, "api/state")
	if rec.Code != http.StatusOK {
		t.Fatalf("GET api/state: %d %s", rec.Code, rec.Body.String())
	}
	var view View
	if err := json.Unmarshal(rec.Body.Bytes(), &view); err != nil {
		t.Fatal(err)
	}
	found := false
	for _, s := range view.Sources {
		if s.ID != "acme" || s.Origin.RemoteOriginDTO == nil {
			continue
		}
		found = true
		q := s.Origin.Provider.Quota
		if q.Upload == nil || *q.Upload > b06MaxSafeInteger || q.Limit == nil || *q.Limit > b06MaxSafeInteger || q.Download == nil || *q.Download != 2 {
			t.Errorf("quota upload=%v download=%v limit=%v, want upload and limit at most %d and download 2", b06Deref(q.Upload), b06Deref(q.Download), b06Deref(q.Limit), b06MaxSafeInteger)
		}
	}
	if !found {
		t.Fatal("GET api/state has no remote source acme")
	}
}

// b06MovingDoc lists servers whose names stay while every address moves, so a refresh replaces each.
func b06MovingDoc(t *testing.T, servers, nonce int) catalogue.Document {
	t.Helper()
	pad := strings.Repeat("я", 300)
	var lines []string
	for i := range servers {
		lines = append(lines, fmt.Sprintf("trojan://secret%d-%d@h%d-%d.example.net:443?sni=h.example.net#S%d-%s", i, nonce, i, nonce, i, pad))
	}
	doc, err := catalogue.Parse([]byte(strings.Join(lines, "\n")), catalogue.Detect, catalogue.Limits{})
	if err != nil {
		t.Fatal(err)
	}
	return doc
}

// W23: a refresh that replaces every one of 400 servers stores at most 200, each label cut to 256 bytes.
func TestB06ReplacedCappedPerRefresh(t *testing.T) {
	r := newRig(t, t.TempDir())
	remoteSource(t, r, "acme")
	refreshed(t, r.c, "acme", b06MovingDoc(t, 400, 0), r.clock)
	r.clock = r.clock.Add(time.Hour)
	refreshed(t, r.c, "acme", b06MovingDoc(t, 400, 1), r.clock)
	var blob []byte
	if err := r.c.store.writer.QueryRow(`SELECT replaced FROM refresh_events WHERE replaced IS NOT NULL ORDER BY id DESC LIMIT 1`).Scan(&blob); err != nil {
		t.Fatal(err)
	}
	var entries []catalogue.Replaced
	if err := json.Unmarshal(blob, &entries); err != nil {
		t.Fatal(err)
	}
	if len(entries) != 200 {
		t.Errorf("stored %d replaced servers, want 200", len(entries))
	}
	for _, e := range entries {
		if len(e.Label) > 256 || len(e.Previous) > 256 || !utf8.ValidString(e.Label) || !utf8.ValidString(e.Previous) {
			t.Fatalf("labels %d and %d bytes, want at most 256 cut on a rune boundary", len(e.Label), len(e.Previous))
		}
	}
}

func b06HeapObjects() uint64 {
	s := []metrics.Sample{{Name: "/memory/classes/heap/objects:bytes"}}
	metrics.Read(s)
	return s[0].Value.Uint64()
}

// b06ReplacedHeap stores rows as v0.1.0 did, each naming 2000 replaced servers with labels of pad
// bytes, and reads GET api/replaced's events from them.
func b06ReplacedHeap(t *testing.T, pad, rows int) {
	ctx := context.Background()
	st, q, err := openStore(ctx, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer st.close()
	defer q.close()
	entries := make([]catalogue.Replaced, 2000)
	for i := range entries {
		entries[i] = catalogue.Replaced{Lineage: domain.LineageID(fmt.Sprintf("l%d", i)),
			Label: fmt.Sprintf("S%d-%s", i, strings.Repeat("x", pad)), Previous: fmt.Sprintf("P%d-%s", i, strings.Repeat("x", pad))}
	}
	blob, err := json.Marshal(entries)
	if err != nil {
		t.Fatal(err)
	}
	tx, err := st.writer.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	for i := range rows {
		if _, err := tx.Exec(`INSERT INTO refresh_events(source, at, outcome, failure, wan_excluded, added, changed, missing, diagnostics, replaced) VALUES(?,?,?,?,?,?,?,?,?,?)`,
			"acme", int64(i), int(fetch.Updated), "", 0, 0, 0, 0, []byte("[]"), blob); err != nil {
			t.Fatal(err)
		}
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	size := len(blob)
	blob, entries = nil, nil
	goruntime.GC()
	goruntime.GC()
	base := b06HeapObjects()
	var peak atomic.Uint64
	stop, done := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(done)
		tick := time.NewTicker(time.Millisecond)
		defer tick.Stop()
		for {
			if h := b06HeapObjects(); h > peak.Load() {
				peak.Store(h)
			}
			select {
			case <-stop:
				return
			case <-tick.C:
			}
		}
	}()
	events, err := q.replaced(ctx, maxSwitchEvents)
	close(stop)
	<-done
	if err != nil {
		t.Fatal(err)
	}
	goruntime.GC()
	held := int64(b06HeapObjects()) - int64(base)
	peaked := int64(peak.Load()) - int64(base)
	t.Logf("rows=%d of %d B: len=%d cap=%d peak=+%d KiB held=+%d KiB", rows, size, len(events), cap(events), peaked>>10, held>>10)
	if len(events) != maxSwitchEvents || cap(events) != maxSwitchEvents {
		t.Errorf("len %d cap %d, want both %d", len(events), cap(events), maxSwitchEvents)
	}
	if events[0].Server != "l0" || events[maxSwitchEvents-1].Server != domain.LineageID(fmt.Sprintf("l%d", maxSwitchEvents-1)) {
		t.Errorf("events run %s..%s, want the newest row's first %d", events[0].Server, events[len(events)-1].Server, maxSwitchEvents)
	}
	if peaked >= 16<<20 || held >= 16<<20 {
		t.Errorf("live heap peak +%d MiB, held +%d MiB; want both under 16 MiB", peaked>>20, held>>20)
	}
	goruntime.KeepAlive(events)
}

// W23: GET api/replaced over v0.1.0's rows stays under 16 MiB of live heap.
func TestB06ReplacedLiveHeap(t *testing.T) { b06ReplacedHeap(t, 200, 40) }

func TestB06ReplacedLiveHeapLongLabels(t *testing.T) { b06ReplacedHeap(t, 3500, 4) }

// W24: a refresh stores at most 200 of its document's diagnostics.
func TestB06DiagnosticsCappedPerRefresh(t *testing.T) {
	r := newRig(t, t.TempDir())
	remoteSource(t, r, "acme")
	lines := []string{"trojan://secret@a.example.net:443?sni=a.example.net#A"}
	for i := 1; i < 1000; i++ {
		lines = append(lines, fmt.Sprintf("trojan://@bad%d.example.net:0?sni=x#J%d", i, i))
	}
	doc, err := catalogue.Parse([]byte(strings.Join(lines, "\n")), catalogue.Detect, catalogue.Limits{})
	if err != nil {
		t.Fatal(err)
	}
	if len(doc.Diagnostics()) < 900 {
		t.Fatalf("fixture has %d diagnostics, want hundreds", len(doc.Diagnostics()))
	}
	refreshed(t, r.c, "acme", doc, r.clock)
	var n int
	if err := r.c.store.writer.QueryRow(`SELECT json_array_length(CAST(diagnostics AS TEXT)) FROM refresh_events ORDER BY id DESC LIMIT 1`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n != 200 {
		t.Errorf("stored %d diagnostics, want 200", n)
	}
}

// W24: deleting a source deletes its refresh history in the same commit.
func TestB06DeleteSourceDropsRefreshEvents(t *testing.T) {
	r := newRig(t, t.TempDir())
	remoteSource(t, r, "acme")
	for i := range 3 {
		refreshed(t, r.c, "acme", b06MovingDoc(t, 3, i), r.clock)
		r.clock = r.clock.Add(time.Hour)
	}
	if n := b06Rows(t, r.c.store, "acme"); n == 0 {
		t.Fatal("no refresh_events before the delete")
	}
	if _, err := r.c.accept(context.Background(), r.c.now(), DeleteSource{ID: "acme"}); err != nil {
		t.Fatal(err)
	}
	if n := b06Rows(t, r.c.store, "acme"); n != 0 {
		t.Errorf("%d refresh_events left for the deleted source, want 0", n)
	}
}

// W24: trimEvents keeps each source's newest 200 rows inside the retention window, and its newest
// Updated row however old, which lastDiffs reads.
func TestB06TrimEventsCapsEachSource(t *testing.T) {
	ctx := context.Background()
	st, q, err := openStore(ctx, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer st.close()
	defer q.close()
	b06Insert(t, st, "a", 1, fetch.Updated, 7, nil, nil)
	for i := range 1000 {
		b06Insert(t, st, "a", int64(10+i), fetch.Unchanged, 0, nil, nil)
	}
	for i := range 10 {
		b06Insert(t, st, "b", int64(10+i), fetch.Updated, i, nil, nil)
	}
	if err := st.trimEvents(ctx, time.UnixMilli(0)); err != nil {
		t.Fatal(err)
	}
	if n := b06Rows(t, st, "a"); n != 201 {
		t.Errorf("source a keeps %d rows, want its newest 200 and its last Updated", n)
	}
	if n := b06Rows(t, st, "b"); n != 10 {
		t.Errorf("source b keeps %d rows, want all 10", n)
	}
	var oldest int64
	if err := st.writer.QueryRow(`SELECT MIN(at) FROM refresh_events WHERE source='a' AND outcome=?`, int(fetch.Unchanged)).Scan(&oldest); err != nil {
		t.Fatal(err)
	}
	if oldest != 10+800 {
		t.Errorf("source a's oldest Unchanged row is at %d, want %d", oldest, 10+800)
	}
	diffs, err := q.lastDiffs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if diffs["a"].Added != 7 || diffs["b"].Added != 9 {
		t.Errorf("last diffs a=%d b=%d, want 7 and 9", diffs["a"].Added, diffs["b"].Added)
	}
}

// W25: lastDiffs reads each source's newest Updated row, the later-written one on a tie, and none for
// a source that never had one.
func TestB06LastDiffsPicksTheNewestUpdated(t *testing.T) {
	ctx := context.Background()
	st, q, err := openStore(ctx, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer st.close()
	defer q.close()
	b06Insert(t, st, "a", 3, fetch.Updated, 3, []byte(`[{"Entry":1,"Code":"invalid_server"}]`), nil)
	b06Insert(t, st, "a", 1, fetch.Updated, 1, nil, nil)
	b06Insert(t, st, "a", 5, fetch.Unchanged, 5, nil, nil)
	b06Insert(t, st, "b", 9, fetch.FetchFailed, 9, nil, nil)
	b06Insert(t, st, "c", 2, fetch.Updated, 2, nil, nil)
	b06Insert(t, st, "c", 2, fetch.Updated, 22, nil, nil)
	diffs, err := q.lastDiffs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(diffs) != 2 || diffs["a"].Added != 3 || diffs["a"].At != time.UnixMilli(3).UTC() || len(diffs["a"].Diagnostics) != 1 || diffs["c"].Added != 22 {
		t.Errorf("last diffs = %+v, want a's at 3 with its diagnostic and c's later one", diffs)
	}
}

// W25: lastDiffs stays fast when one source's last Updated row sits under thousands of newer rows,
// which a correlated MAX(at) walks once per row.
func TestB06LastDiffsSkewedIsFast(t *testing.T) {
	ctx := context.Background()
	st, q, err := openStore(ctx, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer st.close()
	defer q.close()
	const n = 2000
	tx, err := st.writer.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	insert := func(source string, at int64, outcome fetch.Outcome) {
		if _, err := tx.Exec(`INSERT INTO refresh_events(source, at, outcome, failure, wan_excluded, added, changed, missing, diagnostics, replaced) VALUES(?,?,?,?,?,?,?,?,?,?)`,
			source, at, int(outcome), "", 0, int(at), 0, 0, []byte("[]"), nil); err != nil {
			t.Fatal(err)
		}
	}
	for i := range n {
		insert("old", int64(i), fetch.Updated)
	}
	for i := range 4 * n {
		insert(fmt.Sprintf("s%d", i%4), int64(n+i), fetch.FetchFailed)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	diffs, err := q.lastDiffs(ctx)
	took := time.Since(start)
	if err != nil {
		t.Fatal(err)
	}
	if len(diffs) != 1 || diffs["old"].Added != n-1 {
		t.Errorf("last diffs = %+v, want old's newest", diffs)
	}
	if took > time.Second {
		t.Errorf("lastDiffs took %s over %d rows, want well under a second", took, 5*n)
	}
}
