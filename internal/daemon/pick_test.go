package daemon

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"sidegate/internal/domain"
)

func TestAPickStepsAsItsTableSays(t *testing.T) {
	now := t0.Add(time.Hour)
	said := t0.Add(-time.Minute)
	a, b := ref("a"), ref("b")
	aAgain := domain.ServerRef{Lineage: a.Lineage, Digest: domain.Digest{9}}
	live := hold{At: t0, For: pinFor}
	fresh := hold{At: now, For: pinFor}
	ended := hold{At: now.Add(-pinFor), For: pinFor}
	ahead := hold{At: now.Add(time.Hour), For: pinFor}
	queued := func(move domain.ServerRef, h hold) handPick {
		return handPick{at: queuedPick{move: move, hold: h}, said: said}
	}
	held := func(server domain.LineageID, h hold) handPick {
		return handPick{at: heldPick{server: server, hold: h}, said: said}
	}
	none := handPick{said: said}
	began := now.Add(-time.Second)
	for _, c := range []struct {
		name     string
		from     handPick
		ev       pickEvent
		want     handPick
		wantSaid time.Time
	}{
		{"a press on the server whose hold lasts restarts it from now", held("a", live), pressed{a, began, pinFor}, queued(a, fresh), began},
		{"a shorter press on the held server restarts it shorter", held("a", live), pressed{a, began, time.Hour}, queued(a, hold{At: now, For: time.Hour}), began},
		{"a longer press on the held server restarts it longer", held("a", hold{At: t0, For: 4 * time.Hour}), pressed{a, began, pinFor}, queued(a, fresh), began},
		{"a press while queued on the same server restarts the hold", queued(a, live), pressed{aAgain, began, time.Hour}, queued(aAgain, hold{At: now, For: time.Hour}), began},
		{"a press on another server starts its own hold", held("a", live), pressed{b, began, 4 * time.Hour}, queued(b, hold{At: now, For: 4 * time.Hour}), began},
		{"a press past the hold's end starts a new one", held("a", ended), pressed{a, began, pinFor}, queued(a, fresh), began},
		{"a press with nothing held holds its server", none, pressed{a, began, pinFor}, queued(a, fresh), began},
		{"a press on a move a Clear dropped holds it again", queued(a, hold{}), pressed{a, began, pinFor}, queued(a, fresh), began},
		{"a Clear of the held hold ends it", held("a", live), cleared{"a", live.endsAt()}, none, now},
		{"a Clear of a queued hold keeps the move", queued(a, live), cleared{"a", live.endsAt()}, queued(a, hold{}), now},
		{"a Clear of another server is no word", held("a", live), cleared{"b", live.endsAt()}, held("a", live), said},
		{"a Clear of another deadline is no word", held("a", live), cleared{"a", live.endsAt().Add(time.Second)}, held("a", live), said},
		{"a Clear past the hold's day is no word", held("a", ended), cleared{"a", ended.endsAt()}, held("a", ended), said},
		{"a Clear of nothing is no word", none, cleared{"a", live.endsAt()}, none, said},
		{"an evaluate on the move holds it", queued(a, live), settledOn{domain.Serving(a)}, held("a", live), said},
		{"an evaluate on another revision of the move holds it", queued(a, live), settledOn{domain.Serving(aAgain)}, held("a", live), said},
		{"an evaluate ends a move a Clear dropped", queued(a, hold{}), settledOn{domain.Serving(a)}, none, said},
		{"an evaluate ends a move whose hold's day is over", queued(a, ended), settledOn{domain.Serving(a)}, none, said},
		{"an evaluate off the move ends it", queued(a, live), settledOn{domain.Serving(b)}, none, said},
		{"an evaluate on a closed owner ends a move", queued(a, live), settledOn{domain.Closed(domain.ConfirmedDead)}, none, said},
		{"an evaluate on the held server keeps it", held("a", live), settledOn{domain.Serving(aAgain)}, held("a", live), said},
		{"an evaluate off the held server ends it", held("a", live), settledOn{domain.Serving(b)}, none, said},
		{"an evaluate on a closed owner ends a hold", held("a", live), settledOn{domain.Closed(domain.ConfirmedDead)}, none, said},
		{"an evaluate past the day ends a hold", held("a", ended), settledOn{domain.Serving(a)}, none, said},
		{"an evaluate leaves none as none", none, settledOn{domain.Serving(a)}, none, said},
		{"a new Exit forgets a hold and the last word", held("a", live), choseAnew{}, handPick{}, time.Time{}},
		{"a new Exit forgets a move", queued(a, live), choseAnew{}, handPick{}, time.Time{}},
		{"a restart forgets the last word", held("a", live), restarted{}, held("a", live), time.Time{}},
		{"a restart begins a held hold from the future now", held("a", ahead), restarted{}, held("a", fresh), time.Time{}},
		{"a restart begins a queued hold from the future now", queued(a, ahead), restarted{}, queued(a, fresh), time.Time{}},
		{"a restart drops a held hold whose day ran out", held("a", ended), restarted{}, handPick{}, time.Time{}},
		{"a restart keeps a queued move whose hold's day ran out", queued(a, ended), restarted{}, queued(a, hold{}), time.Time{}},
	} {
		t.Run(c.name, func(t *testing.T) {
			got := c.from.step(now, c.ev)
			if !got.sameStored(c.want) || !got.said.Equal(c.wantSaid) {
				t.Errorf("%+v steps to %+v, want %+v said at %s", c.from, got, c.want, c.wantSaid)
			}
		})
	}
}

func TestAHoldLastsExactlyItsLength(t *testing.T) {
	for _, length := range Holds {
		h := hold{At: t0, For: length}
		for _, c := range []struct {
			after time.Duration
			want  bool
		}{{-time.Hour, true}, {0, true}, {length / 2, true}, {length - time.Nanosecond, true}, {length, false}, {length + time.Hour, false}} {
			if got := h.holds(t0.Add(c.after)); got != c.want {
				t.Errorf("a %s hold %s after it began holds %v, want %v", length, c.after, got, c.want)
			}
		}
		if got := h.endsAt(); !got.Equal(t0.Add(length)) {
			t.Errorf("a %s hold ends at %s, want %s after it began", length, got, length)
		}
	}
	if (hold{}).holds(t0) {
		t.Error("the zero hold holds")
	}
	if (hold{At: t0}).holds(t0) {
		t.Error("a hold of no length, as a row stored before holds had one loads, holds")
	}
}

func TestOnlyPickGoAndCodecGoBuildAPick(t *testing.T) {
	files, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range files {
		if strings.HasSuffix(f, "_test.go") || f == "pick.go" || f == "codec.go" {
			continue
		}
		src, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		for _, built := range []string{"queuedPick{", "heldPick{"} {
			if strings.Contains(string(src), built) {
				t.Errorf("%s builds a %s}: only step and the codec make a pick", f, built)
			}
		}
	}
}
