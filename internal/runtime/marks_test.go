package runtime

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"sidegate/internal/domain"
)

// A server keeps its ID while the core may hold it; a new one takes the next never handed out; and an
// ID given back waits markReuseAfter before another server takes it.
func TestAServerKeepsItsMarkWhileHeld(t *testing.T) {
	a, b, c, d := testRef("a"), testRef("b"), testRef("c"), testRef("d")
	now := backoffStart
	var book markBook
	first := marksOf(&book, map[domain.ServerRef]bool{a: false, b: true}, now)
	if first[a] != serverMark(1, false) || first[b] != serverMark(2, true) {
		t.Fatalf("first marks %v", first)
	}
	second := marksOf(&book, map[domain.ServerRef]bool{a: false, b: true, c: false}, now)
	if second[a] != first[a] || second[b] != first[b] || second[c] != serverMark(3, false) {
		t.Fatalf("marks moved: %v then %v", first, second)
	}
	third := marksOf(&book, map[domain.ServerRef]bool{a: false, c: false, d: false}, now)
	if third[d] != serverMark(4, false) {
		t.Fatalf("a new server took %#x, not the next never handed out", third[d])
	}
	for _, mark := range third {
		if mark&0x3c00 != 0 {
			t.Fatalf("mark %#x sets bits 10 to 13", mark)
		}
	}

	// With every ID handed out, a given-back one waits out the drain.
	book.next = maxMarkID + 1
	e := testRef("e")
	if got := marksOf(&book, map[domain.ServerRef]bool{a: false, c: false, d: false, e: false}, now.Add(markReuseAfter-time.Second)); got[e] != serverMark(0, false) {
		t.Fatalf("b's ID went to e %v before the drain was out", got[e])
	}
	if _, _, ok := markID(serverMark(0, false)); ok {
		t.Fatal("a class-only mark reads as a server's")
	}
	got, promoted := book.assign(map[domain.ServerRef]bool{a: false, c: false, d: false, e: false}, now.Add(markReuseAfter))
	if got[e] != serverMark(2, false) || !slices.Equal(promoted, []domain.ServerRef{e}) {
		t.Fatalf("e took %#x once b's ID was free, promoted %v; want %#x", got[e], promoted, serverMark(2, false))
	}
	if _, promoted := book.assign(map[domain.ServerRef]bool{a: false, c: false, d: false, e: false}, now.Add(markReuseAfter)); promoted != nil {
		t.Fatalf("promoted %v again", promoted)
	}
}

// marksOf is book's marks for held, now.
func marksOf(book *markBook, held map[domain.ServerRef]bool, now time.Time) map[domain.ServerRef]uint32 {
	marks, _ := book.assign(held, now)
	return marks
}

// A server that dialed with its class alone is added again once it has an ID, so its sockets read as its.
func TestAPromotedServerIsAddedAgain(t *testing.T) {
	w := &Worker{}
	w.marks.next = maxMarkID + 1 // Every ID is taken.
	feed := testRef("feed")
	servers := map[domain.ServerRef]domain.Server{feed: testServer(t, vlessHop(t, "root", "198.51.100.1", ""))}
	plan, err := NewPlan(1, nil, servers, nil)
	if err != nil {
		t.Fatal(err)
	}
	if cp := w.corePlan(plan, backoffStart, nil); cp.Marks[feed] != serverMark(0, false) || len(cp.Remark) != 0 {
		t.Fatalf("marks %v remark %v with no ID left", cp.Marks, cp.Remark)
	}
	w.marks.free = []freed{{id: 12, at: backoffStart}}
	if cp := w.corePlan(plan, backoffStart, nil); cp.Marks[feed] != serverMark(12, false) || !slices.Equal(cp.Remark, []domain.ServerRef{feed}) {
		t.Fatalf("marks %v remark %v once an ID was free", cp.Marks, cp.Remark)
	}
}

// A restarted daemon reads the marks its core's outbounds were given from the config the last process
// wrote, and keeps them, so no outbound has to be added again.
func TestARestartAdoptsTheMarksTheCoreDialsWith(t *testing.T) {
	feed, pasted, gone := testRef("feed"), testRef("pasted"), testRef("gone")
	servers := map[domain.ServerRef]domain.Server{
		feed:   testServer(t, vlessHop(t, "exit", "exit.example", "entry"), vlessHop(t, "entry", "entry.example", "")),
		pasted: testServer(t, vlessHop(t, "root", "nas.lan", "")),
		gone:   testServer(t, vlessHop(t, "root", "gone.example", "")),
	}
	marks := map[domain.ServerRef]uint32{feed: serverMark(7, false), pasted: serverMark(3, true), gone: serverMark(9, false)}
	plan := corePlan{Servers: servers, Probes: []domain.ServerRef{feed, gone, pasted}, Marks: marks}
	path := filepath.Join(t.TempDir(), "xray.json")
	if err := os.WriteFile(path, must(render(plan, testSockets)), 0o600); err != nil {
		t.Fatal(err)
	}
	file := readMarks(path)
	if file == nil {
		t.Fatal("the config's marks didn't read")
	}
	held := map[domain.ServerRef]bool{feed: false, pasted: true}
	outbounds := []string{outboundTag(feed), outboundTag(pasted), outboundTag(gone)}
	now := backoffStart
	var book markBook
	if remark := book.adopt(file, held, outbounds, now); len(remark) != 0 {
		t.Fatalf("remarked %v", remark)
	}
	got := marksOf(&book, held, now)
	if got[feed] != marks[feed] || got[pasted] != marks[pasted] {
		t.Fatalf("adopted marks %v, want %v", got, marks)
	}
	// The ID only an outbound outside the plan held waits as if given back, and IDs never handed out go first.
	fresh := testRef("fresh")
	held[fresh] = false
	if got := marksOf(&book, held, now); got[fresh] != serverMark(1, false) {
		t.Fatalf("a new server took %#x", got[fresh])
	}
	if !book.waiting(9) {
		t.Fatal("gone's ID is free while its outbound may hold sockets")
	}

	// With no config to read, every held outbound of the plan is added again with the book's mark, since the
	// core may dial it on the old layout's.
	if remark := (&markBook{}).adopt(nil, held, outbounds, now); !slices.Equal(remark, sortedRefs(map[domain.ServerRef]bool{feed: true, pasted: true})) {
		t.Fatalf("no file remarked %v, want feed and pasted", remark)
	}
	if missing := readMarks(filepath.Join(t.TempDir(), "none.json")); missing != nil {
		t.Fatalf("a missing config read as %v", missing)
	}
}

// An outbound the core holds with the old layout's mark, the other class's, or an ID another server
// already took, has to be added again with its own.
func TestAnOutboundOnAMarkTheBookCantKeepIsRemarked(t *testing.T) {
	old, flipped, clash, fine, unheld := testRef("old"), testRef("flipped"), testRef("clash"), testRef("fine"), testRef("unheld")
	file := map[string]uint32{
		outboundTag(old):     0x1fe,
		outboundTag(flipped): serverMark(4, true),
		outboundTag(clash):   serverMark(5, false),
		outboundTag(fine):    serverMark(5, false),
		outboundTag(unheld):  serverMark(6, false),
	}
	held := map[domain.ServerRef]bool{old: false, flipped: false, clash: false, fine: false}
	outbounds := []string{outboundTag(old), outboundTag(flipped), outboundTag(clash), outboundTag(fine)}
	var book markBook
	remark := book.adopt(file, held, outbounds, backoffStart)
	slices.SortFunc(remark, func(a, b domain.ServerRef) int { return strings.Compare(outboundTag(a), outboundTag(b)) })
	if want := []domain.ServerRef{fine, flipped, old}; !slices.Equal(remark, want) { // clash sorts first and keeps 5.
		t.Fatalf("remarked %v, want %v", remark, want)
	}
	got := marksOf(&book, held, backoffStart)
	if got[clash] != serverMark(5, false) {
		t.Fatalf("clash lost its mark: %#x", got[clash])
	}
	for _, ref := range remark {
		if id, _, ok := markID(got[ref]); !ok || id == 5 || id == 4 || id == 6 {
			t.Errorf("%s took %#x, an ID a held outbound may still dial with", ref, got[ref])
		}
	}
}

// A pass that couldn't read the core marked servers from a fresh book; adopting the core's file after
// takes the IDs it names back, so the earlier pass's server on one of them takes a new one.
func TestAdoptingAfterAnUnreadPassNeverSharesAnID(t *testing.T) {
	a, b, c := testRef("a"), testRef("b"), testRef("c")
	now := backoffStart
	var book markBook
	held := map[domain.ServerRef]bool{a: false, b: false, c: false}
	first := marksOf(&book, held, now) // a=1, b=2, c=3 before the core could be read.
	if first[a] != serverMark(1, false) || first[c] != serverMark(3, false) {
		t.Fatalf("first marks %v", first)
	}
	// The core holds b on 1 and c on 3; a isn't in it.
	file := map[string]uint32{outboundTag(b): serverMark(1, false), outboundTag(c): serverMark(3, false)}
	if remark := book.adopt(file, held, []string{outboundTag(b), outboundTag(c)}, now); len(remark) != 0 {
		t.Fatalf("remarked %v", remark)
	}
	got := marksOf(&book, held, now)
	if got[b] != serverMark(1, false) || got[c] != serverMark(3, false) {
		t.Fatalf("adopted marks %v", got)
	}
	seen := map[uint32]domain.ServerRef{}
	for ref, mark := range got {
		if other, dup := seen[mark]; dup {
			t.Fatalf("%s and %s share %#x", ref, other, mark)
		}
		seen[mark] = ref
	}
	if !book.waiting(2) {
		t.Fatal("b's unread-pass ID 2 wasn't given back")
	}
	if got[a] == serverMark(2, false) {
		t.Fatal("a took b's ID 2 before its drain was out")
	}
}

// A remarked server's outbound is taken away and added again in the same pass, now with its mark.
func TestHotApplyAddsARemarkedOutboundAgain(t *testing.T) {
	r := newCoreRig(t)
	p := r.plan(1, Passage{}, Passage{})
	r.healthy(p)
	srv := testRef("srv")
	c := r.w.corePass()
	ctx := context.Background()
	cp := r.w.corePlan(*p, backoffStart, nil)
	cp.Remark = []domain.ServerRef{srv}
	obs := c.read(ctx, cp)
	if obs.readErr != nil {
		t.Fatal(obs.readErr)
	}
	steps, err := c.hotApply(ctx, cp, obs, false)
	if err != nil {
		t.Fatalf("hot apply: %v (steps %v)", err, steps)
	}
	tag := outboundTag(srv)
	if !slices.Contains(steps, "core remove outbound "+tag) || !slices.Contains(steps, "core add outbound "+tag) {
		t.Fatalf("steps %v, want %s taken away and added again", steps, tag)
	}
	if !slices.Equal(c.remarked, []domain.ServerRef{srv}) {
		t.Fatalf("remarked %v", c.remarked)
	}
}
