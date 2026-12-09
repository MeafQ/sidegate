package daemon

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"testing"
	"time"

	"sidegate/internal/domain"
)

func b07Window(from, to time.Time, bucket string) string {
	return url.Values{"from": {from.Format(time.RFC3339)}, "to": {to.Format(time.RFC3339)}, "bucket": {bucket}}.Encode()
}

// C46: GET api/analytics with no lineage at 5 m steps answers every lineage's every step, so its
// size grows with steps x lineages. Past the bound it is refused; one server's read still answers,
// and the per-source read the page's week asks answers per source, not per server.
func TestB07_C46_FineUnfilteredAnalyticsIsRefused(t *testing.T) {
	now := time.Now().UTC().Truncate(5 * time.Minute)
	const lineages, steps = 400, 100
	from := now.Add(-steps * 5 * time.Minute)
	r := newRigAt(t, t.TempDir(), now)
	seeded := make([]domain.Lineage, 0, lineages)
	signals := make([]domain.Signal, 0, lineages*steps)
	ping := 25 * time.Millisecond
	for i := range lineages {
		id := fmt.Sprintf("srv-%03d", i)
		seeded = append(seeded, lineage(t, id, "good", "DE", fmt.Sprintf("198.51.%d.%d", 100+i/250, i%250+1)))
		for s := range steps {
			signals = append(signals, domain.Signal{Stamp: domain.Stamp{At: from.Add(time.Duration(s) * 5 * time.Minute)},
				Server: domain.ServerRef{Lineage: domain.LineageID(id)}, Kind: domain.ActiveProbe, Purpose: domain.Heartbeat,
				Target: "t1", Verdict: domain.Succeeded, Ping: &ping})
		}
	}
	r.seed(seeded...)
	for i := 0; i < len(signals); i += 500 {
		sampled(t, r, signals[i:min(i+500, len(signals))]...)
	}

	window := b07Window(from, now, "300s")
	if rec := b06Get(t, r, "api/analytics?"+window); rec.Code != http.StatusBadRequest {
		t.Errorf("an unfiltered 5 m read of %d lineages x %d steps answered %d in %d bytes, want 400", lineages, steps, rec.Code, rec.Body.Len())
	} else if refused := b07Refusal(t, rec.Body.Bytes()); refused.Kind != "validation" || refused.Reason != string(RefusedBadQuery) {
		t.Errorf("refusal: %+v", refused)
	}
	one := b06Get(t, r, "api/analytics?"+window+"&lineage=srv-007")
	if one.Code != http.StatusOK {
		t.Fatalf("one server's read answered %d: %s", one.Code, one.Body)
	}
	var report AnalyticsReport
	if err := json.Unmarshal(one.Body.Bytes(), &report); err != nil {
		t.Fatal(err)
	}
	if len(report.Buckets) != steps {
		t.Errorf("one server's read answered %d buckets, want %d", len(report.Buckets), steps)
	}

	week := b06Get(t, r, "api/analytics/sources?"+b07Window(from, now, "900s"))
	if week.Code != http.StatusOK {
		t.Fatalf("the per-source read answered %d: %s", week.Code, week.Body)
	}
	if got := b07Buckets(t, week.Body.Bytes()); len(got) > steps/3+1 {
		t.Errorf("the per-source read answered %d buckets for one source over %d steps", len(got), steps/3+1)
	}
}

type b07Bucket struct {
	Start             time.Time       `json:"start"`
	Source            domain.SourceID `json:"source"`
	ForcedSwitchAways uint64          `json:"forcedSwitchAways"`
	ServedSeconds     float64         `json:"servedSeconds"`
}

func b07Buckets(t *testing.T, body []byte) []b07Bucket {
	t.Helper()
	var raw struct {
		Buckets []map[string]json.RawMessage `json:"buckets"`
	}
	if err := json.Unmarshal(body, &raw); err != nil {
		t.Fatal(err)
	}
	var out struct {
		Buckets []b07Bucket `json:"buckets"`
	}
	if err := json.Unmarshal(body, &out); err != nil {
		t.Fatal(err)
	}
	for _, b := range raw.Buckets {
		keys := make([]string, 0, len(b))
		for k := range b {
			keys = append(keys, k)
		}
		slices.Sort(keys)
		if !slices.Equal(keys, []string{"forcedSwitchAways", "servedSeconds", "source", "start"}) {
			t.Fatalf("a per-source bucket carries %v", keys)
		}
	}
	return out.Buckets
}

func b07Refusal(t *testing.T, body []byte) struct{ Kind, Reason string } {
	t.Helper()
	var refused struct{ Kind, Reason string }
	if err := json.Unmarshal(body, &refused); err != nil {
		t.Fatal(err)
	}
	return refused
}

// The source list and each source's heading count one source's failovers from the per-source read:
// it holds what the per-server read holds, summed by source, one bucket per source and step.
func TestB07_C46_SourceAggregateCountsWhatServersDo(t *testing.T) {
	r, _ := sharedMove(t)
	r.reportApplied("eu")
	r.reportApplied("two")
	r.clock = r.clock.Add(20 * time.Minute)
	from, to := t0.Add(-24*time.Hour), r.clock.Add(time.Hour)

	full := b06Get(t, r, "api/analytics?"+b07Window(from, to, "900s"))
	if full.Code != http.StatusOK {
		t.Fatalf("the per-server read answered %d: %s", full.Code, full.Body)
	}
	var report AnalyticsReport
	if err := json.Unmarshal(full.Body.Bytes(), &report); err != nil {
		t.Fatal(err)
	}
	type key struct {
		start  int64
		source domain.SourceID
	}
	want := map[key]b07Bucket{}
	for _, b := range report.Buckets {
		k := key{b.Start.UnixMilli(), b.Source}
		w := want[k]
		w.Start, w.Source = b.Start, b.Source
		w.ForcedSwitchAways += b.ForcedSwitchAways
		w.ServedSeconds += b.ServedSeconds
		want[k] = w
	}

	week := b06Get(t, r, "api/analytics/sources?"+b07Window(from, to, "900s"))
	if week.Code != http.StatusOK {
		t.Fatalf("the per-source read answered %d: %s", week.Code, week.Body)
	}
	got := map[key]b07Bucket{}
	var failovers uint64
	for _, b := range b07Buckets(t, week.Body.Bytes()) {
		k := key{b.Start.UnixMilli(), b.Source}
		if _, twice := got[k]; twice {
			t.Fatalf("two buckets for %s at %s", b.Source, b.Start)
		}
		got[k] = b
		failovers += b.ForcedSwitchAways
	}
	if failovers == 0 {
		t.Fatalf("the failover to b counts nowhere: %+v", got)
	}
	if len(got) != len(want) {
		t.Errorf("per-source buckets %d, per-server buckets by source %d", len(got), len(want))
	}
	for k, w := range want {
		if g := got[k]; !g.Start.Equal(w.Start) || g.ForcedSwitchAways != w.ForcedSwitchAways || g.ServedSeconds != w.ServedSeconds {
			t.Errorf("%s at %s: per-source %+v, per-server summed %+v", k.source, w.Start, g, w)
		}
	}
}
