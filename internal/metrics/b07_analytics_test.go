package metrics

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"runtime"
	"sync/atomic"
	"testing"
	"time"

	"sidegate/internal/domain"
)

// b07Fill writes hourly rollups for lineages x 2 targets from the hour from, for hours hours or until
// the file passes MaxBytes, as R08 did to fill metrics.db the way a large catalogue would.
func b07Fill(t *testing.T, w *Writer, from time.Time, lineages, hours int) int {
	t.Helper()
	ctx := context.Background()
	startHour := from.UnixMilli() / time.Hour.Milliseconds()
	rows := 0
	for h := int64(0); h < int64(hours); h++ {
		tx, err := w.db.Begin()
		if err != nil {
			t.Fatal(err)
		}
		st, err := tx.Prepare(`INSERT INTO rollup VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
		if err != nil {
			t.Fatal(err)
		}
		for l := range lineages {
			for _, tg := range []string{"t1", "t2"} {
				if _, err := st.Exec(startHour+h, fmt.Sprintf("lin-%020d", l), 3, tg, 4, 3, 0, 0, 120000, 3, 250000, 0, 0); err != nil {
					t.Fatal(err)
				}
				rows++
			}
		}
		st.Close()
		if err := tx.Commit(); err != nil {
			t.Fatal(err)
		}
		if size, _ := w.size(ctx); size > w.options.MaxBytes {
			break
		}
	}
	return rows
}

// b07Peak runs read and returns the most heap it held above what it found, sampled every millisecond.
func b07Peak(read func()) uint64 {
	runtime.GC()
	var base runtime.MemStats
	runtime.ReadMemStats(&base)
	var peak atomic.Uint64
	done := make(chan struct{})
	sampled := make(chan struct{})
	go func() {
		defer close(sampled)
		var m runtime.MemStats
		for {
			runtime.ReadMemStats(&m)
			if m.HeapAlloc > base.HeapAlloc && m.HeapAlloc-base.HeapAlloc > peak.Load() {
				peak.Store(m.HeapAlloc - base.HeapAlloc)
			}
			select {
			case <-done:
				return
			case <-time.After(time.Millisecond):
			}
		}
	}()
	read()
	close(done)
	<-sampled
	return peak.Load()
}

// C46: an unfiltered fine-step Series over a metrics.db that holds hundreds of lineages answers past no
// bucket bound, so one read holds hundreds of MiB. A read past the bound is refused, holding little.
func TestB07_C46_UnfilteredFineSeriesIsBounded(t *testing.T) {
	b07UnfilteredFineSeriesIsBounded(t, 24)
}

// R08's own fill: every hour of the week until the file passes MaxBytes, 624k rows.
func TestB07_C46_FullFileSeriesIsBounded(t *testing.T) {
	if testing.Short() {
		t.Skip("fills metrics.db to MaxBytes")
	}
	b07UnfilteredFineSeriesIsBounded(t, 14*24)
}

func b07UnfilteredFineSeriesIsBounded(t *testing.T, hours int) {
	path := filepath.Join(t.TempDir(), "metrics.db")
	opts := DefaultOptions()
	w, err := OpenWriter(path, opts)
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	now := time.Now().UTC().Truncate(time.Hour)
	// Rollups answer only past raw retention, so the fill starts 14 days back, as R08's did.
	rows := b07Fill(t, w, now.Add(-14*24*time.Hour), 2000, hours)
	r, err := OpenReader(path, opts)
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	ctx := context.Background()
	window := Window{From: now.Add(-14 * 24 * time.Hour), To: now, Step: 5 * time.Minute}

	var s Series
	peak := b07Peak(func() { s, err = r.Series(ctx, window, nil) })
	t.Logf("rows=%d buckets=%d peak=%d MiB err=%v", rows, len(s.Buckets), peak>>20, err)
	if !errors.Is(err, ErrTooMany) {
		t.Errorf("an unfiltered 5 m read of %d rows answered %d buckets and %v, want ErrTooMany", rows, len(s.Buckets), err)
	}
	if len(s.Buckets)+len(s.Traffic) > 1<<15 {
		t.Errorf("one Series held %d buckets", len(s.Buckets)+len(s.Traffic))
	}
	if peak > 32<<20 {
		t.Errorf("one Series held %d MiB of heap at its peak", peak>>20)
	}

	// One server's read of the same window still answers.
	one, err := r.Series(ctx, window, []domain.LineageID{"lin-00000000000000000007"})
	if err != nil {
		t.Fatalf("one lineage's read was refused: %v", err)
	}
	if want := 2 * min(hours, 14*24); len(one.Buckets) == 0 || len(one.Buckets) > want {
		t.Errorf("one lineage's read answered %d buckets, want 1..%d", len(one.Buckets), want)
	}
}
