package runtime

import (
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"sidegate/internal/domain"
)

// The sizes a sync checks room for are the sizes it writes.
func TestGeoSizesAreWhatIsWritten(t *testing.T) {
	long := strings.Repeat("a", 240) + ".example"
	var many []string
	for i := range 5000 {
		many = append(many, fmt.Sprintf("domain:h%d.example", i))
	}
	for name, domains := range map[string][]string{
		"none": {}, "both kinds": {"domain:a.example", "full:b.example"}, "a long name": {"full:" + long}, "many": many,
	} {
		if got, want := geoSiteSize(geoTag, domains), len(encodeGeoSite(geoTag, domains)); got != want {
			t.Errorf("%s: site size %d, encoded %d", name, got, want)
		}
	}
	for name, cidrs := range map[string][]string{
		"none": {}, "hosts and ranges": {"1.1.1.1/32", "8.8.0.0/16", "0.0.0.0/0"}, "a bad one": {"nonsense", "9.9.9.0/24"},
	} {
		if got, want := geoIPSize(geoTag, cidrs), len(encodeGeoIP(geoTag, cidrs)); got != want {
			t.Errorf("%s: IP size %d, encoded %d", name, got, want)
		}
	}
}

// The geo directory is a tmpfs in RAM: a sync that would leave less than geoHeadroom free beside the
// files the running core still reads writes nothing, and files already there need no room. Each new
// file takes whole blocks.
func TestASyncLeavesTheGeoDirectoryRoom(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "geo")
	const block = 4096
	reserve := uint64(geoHeadroom / block)
	free := diskSpace{blockSize: block}
	x := &xray{geoDir: dir, freeSpace: func(string) (diskSpace, bool) { return free, true }}
	d1, d2 := digestOf("aa"), digestOf("bb")
	rule := func(digest string) coreRule {
		return coreRule{ID: "r1", Digest: digest, Domains: []string{"domain:a.example", "full:b.example"}, IPs: []string{"1.1.1.0/24"}}
	}
	plan := corePlan{Slots: []coreSlot{{ID: "s", Rules: []coreRule{rule(d1)}}}}
	if need := geoSiteSize(geoTag, rule(d1).Domains) + geoIPSize(geoTag, rule(d1).IPs); need > block {
		t.Fatalf("the two files are %d bytes, which fit one block", need)
	}
	free.blocks = reserve + 1 // Room for both files' bytes, but not for the two blocks they take.
	if _, err := x.provide(plan, nil); !errors.Is(err, ErrGeoSpace) {
		t.Fatalf("two small files with one block free: %v", err)
	}
	if entries, _ := os.ReadDir(dir); len(entries) != 0 {
		t.Fatalf("a refused sync wrote %d files", len(entries))
	}
	free.blocks = reserve + 2
	if _, err := x.provide(plan, nil); err != nil {
		t.Fatalf("a sync with room: %v", err)
	}
	free.blocks = 0
	if _, err := x.provide(plan, nil); err != nil {
		t.Errorf("a sync of files already there: %v", err)
	}
	plan.Slots = append(plan.Slots, coreSlot{ID: "t", Rules: []coreRule{rule(d2)}})
	if _, err := x.provide(plan, nil); !errors.Is(err, ErrGeoSpace) {
		t.Errorf("a new generation beside the old with no room: %v", err)
	}
	x.freeSpace = func(string) (diskSpace, bool) { return diskSpace{}, false }
	if _, err := x.provide(plan, nil); err != nil {
		t.Errorf("a sync where the free space isn't known: %v", err)
	}
	if space, known := diskFree(dir); !known || space.blocks == 0 || space.blockSize == 0 {
		t.Errorf("statfs of a real directory: %+v, %t", space, known)
	}
}

// Free space is counted in blocks: figures whose product overflows a uint64 are a lot of room, and a
// filesystem that reports no block size has pages.
func TestGeoRoomIsCountedInBlocks(t *testing.T) {
	small := []uint64{1, 4096, 4097}
	for name, c := range map[string]struct {
		space diskSpace
		need  uint64
		ok    bool
	}{
		"blocks times size wraps to 4096": {diskSpace{blocks: 1<<52 + 1, blockSize: 4096}, 4, true},
		"the most of both":                {diskSpace{blocks: math.MaxUint64, blockSize: math.MaxUint64}, 3, true},
		"blocks too large to round up":    {diskSpace{blocks: 3, blockSize: math.MaxUint64}, 3, false},
		"no block size is a page":         {diskSpace{blocks: geoHeadroom/4096 + 4}, 4, true},
		"one block short":                 {diskSpace{blocks: geoHeadroom/4096 + 3, blockSize: 4096}, 4, false},
		"less than the reserve":           {diskSpace{blocks: 1, blockSize: 4096}, 4, false},
		"large blocks":                    {diskSpace{blocks: 4, blockSize: 4 << 20}, 3, false},
		"large blocks with room":          {diskSpace{blocks: 5, blockSize: 4 << 20}, 3, true},
	} {
		if need, ok := c.space.fits(small); need != c.need || ok != c.ok {
			t.Errorf("%s: %d blocks, %t; want %d, %t", name, need, ok, c.need, c.ok)
		}
	}
}

// A slot whose list can't be written stays on the one the core verifiably feeds the same exit, or is left
// out. The others, and what they need written, lose nothing.
func TestAListThatCannotBeWrittenCostsItsSlotAlone(t *testing.T) {
	const block = 4096
	dir := filepath.Join(t.TempDir(), "geo")
	room := uint64(geoHeadroom/block) + 3
	x := &xray{geoDir: dir, freeSpace: func(string) (diskSpace, bool) {
		written, _ := os.ReadDir(dir)
		return diskSpace{blocks: room - uint64(len(written)), blockSize: block}, true
	}}
	srv, next := domain.Serving(testRef("srv")), domain.Serving(testRef("next"))
	old, big, small := digestOf("aa"), digestOf("bb"), digestOf("cc")
	var entries []string
	for i := range 1000 {
		entries = append(entries, fmt.Sprintf("domain:h%d.example", i))
	}
	slot := func(id domain.SlotID, sel domain.Selection, r coreRule) coreSlot {
		r.ID, r.Selection = "r", sel
		return coreSlot{ID: id, Selection: srv, Rules: []coreRule{r}}
	}
	onOld := func(id domain.SlotID, sel domain.Selection) coreSlot {
		return slot(id, sel, coreRule{Digest: old, IPs: []string{"1.1.1.0/24"}})
	}
	before, err := x.provide(corePlan{Slots: []coreSlot{onOld("held", srv)}}, nil)
	if err != nil {
		t.Fatal(err)
	}
	verified := map[domain.SlotID]slotShown{}
	for _, id := range []domain.SlotID{"held", "moved", "lost"} {
		s := onOld(id, srv)
		if id == "lost" {
			s.Rules[0].Digest = digestOf("dd") // Whose file is gone.
		}
		verified[id] = s.shown(s.lists())
	}
	tooBig := coreRule{Digest: big, Domains: entries, IPs: []string{"2.2.2.0/24"}}
	plan := corePlan{Slots: []coreSlot{slot("held", srv, tooBig), slot("moved", next, tooBig), slot("lost", srv, tooBig), slot("new", srv, tooBig),
		slot("fits", srv, coreRule{Digest: small, Domains: []string{"domain:a.example"}}), {ID: "plain", Selection: srv}}}
	got, err := x.provide(plan, verified)
	if !errors.Is(err, ErrGeoSpace) || strings.Count(err.Error(), "slot ") != 4 {
		t.Errorf("four slots without room: %v", err)
	}
	if want := []domain.SlotID{"moved", "lost", "new"}; !slices.Equal(got.Unlisted, want) {
		t.Errorf("left out %v, want %v", got.Unlisted, want)
	}
	lists := map[domain.SlotID][]shownList{}
	for _, s := range got.Slots {
		lists[s.ID] = s.lists()
	}
	if len(lists) != 3 || lists["plain"] != nil || len(lists["fits"]) != 1 || lists["fits"][0].digest != small ||
		!slices.EqualFunc(lists["held"], before.Slots[0].lists(), shownList.equal) {
		t.Errorf("planned %+v", lists)
	}
	if held := got.Slots[0]; held.sniffs() || held.Selection != srv || plan.Slots[0].Rules[0].Digest != big {
		t.Errorf("the held slot %+v, and the plan's own %+v", held, plan.Slots[0].Rules[0].Digest)
	}
	x.pruneGeo(got)
	if names := func() (names []string) {
		files, _ := os.ReadDir(dir)
		for _, f := range files {
			names = append(names, f.Name())
		}
		return names
	}(); !slices.Equal(names, []string{ipDat(old), siteDat(small)}) {
		t.Errorf("the core loads from %v", names)
	}
}

// A slot whose new lists don't all fit serves on the whole policy it was verified on, or not at all. With A
// moving from X to Y and B from Y to X and Z, A's new list beside B's old one would leave both on Y, and X to
// the default.
func TestAPolicyIsHeldWholeOrNotAtAll(t *testing.T) {
	const block = 4096
	srv, other := domain.Serving(testRef("srv")), domain.Serving(testRef("other"))
	list := func(id domain.RuleID, sel domain.Selection, head string, ips ...string) coreRule {
		return coreRule{ID: id, Selection: sel, Digest: digestOf(head), IPs: ips}
	}
	slot := func(def domain.Selection, rules ...coreRule) coreSlot {
		return coreSlot{ID: "slot1", Selection: def, Rules: rules}
	}
	const x, y, z = "1.1.1.0/24", "2.2.2.0/24", "3.3.3.0/24"
	was := slot(domain.Direct(), list("A", srv, "aa", x), list("B", domain.Blocked(), "bb", y))
	newA, newB := list("A", srv, "cc", y), list("B", domain.Blocked(), "dd", x, z)
	moved := func(r coreRule, sel domain.Selection) coreRule { r.Selection = sel; return r }
	for _, c := range []struct {
		name string
		now  coreSlot
		held bool
	}{
		{"redistributed", slot(domain.Direct(), newA, newB), true},
		{"reordered", slot(domain.Direct(), newB, newA), true},
		{"the default moved", slot(other, newA, newB), false},
		{"the rule whose list is there moved", slot(domain.Direct(), moved(newA, other), newB), false},
		{"the rule whose list isn't moved", slot(domain.Direct(), newA, moved(newB, other)), false},
		{"a rule went", slot(domain.Direct(), newB), false},
		{"a rule came", slot(domain.Direct(), newA, newB, list("C", srv, "aa", x)), false},
		{"a rule was replaced", slot(domain.Direct(), newA, list("C", domain.Blocked(), "dd", x, z)), false},
	} {
		t.Run(c.name, func(t *testing.T) {
			dir := filepath.Join(t.TempDir(), "geo")
			w := &xray{geoDir: dir}
			// The verified policy's lists are there, and A's new one, as after it was written for another slot.
			for _, s := range []coreSlot{was, slot(srv, newA)} {
				if _, err := w.provide(corePlan{Slots: []coreSlot{s}}, nil); err != nil {
					t.Fatal(err)
				}
			}
			w.freeSpace = func(string) (diskSpace, bool) { return diskSpace{blocks: geoHeadroom / block, blockSize: block}, true }
			got, err := w.provide(corePlan{Slots: []coreSlot{c.now}}, map[domain.SlotID]slotShown{"slot1": was.shown(was.lists())})
			if !errors.Is(err, ErrGeoSpace) {
				t.Fatalf("the list had room: %v", err)
			}
			if !c.held {
				if len(got.Slots) != 0 || !slices.Equal(got.Unlisted, []domain.SlotID{"slot1"}) {
					t.Fatalf("served %+v, left out %v", got.Slots, got.Unlisted)
				}
				return
			}
			if len(got.Slots) != 1 || !got.Slots[0].shown(got.Slots[0].lists()).equal(was.shown(was.lists())) {
				t.Fatalf("served %+v, left out %v, want the verified policy %+v", got.Slots, got.Unlisted, was)
			}
		})
	}
}

// One slot's list that can't be written used to stop every change to the core, another's failover too.
func TestAFailoverLandsBesideAListThatCannotBeWritten(t *testing.T) {
	r := newCoreRig(t)
	r.healthy(r.plan(1, Passage{}, Passage{}))
	next := domain.Serving(testRef("next"))
	ruled := func(generation uint64, head string, two domain.Selection) *Plan {
		t.Helper()
		one := workerTarget(r.slots[0], onSrv, Passage{})
		one.Rules = []RuleTarget{ruleOn("r1", head, onSrv)}
		p, err := NewPlan(generation, []SlotTarget{one, workerTarget(r.slots[1], two, Passage{})}, r.servers, nil)
		if err != nil {
			t.Fatal(err)
		}
		return &p
	}
	geo := r.w.core.geoDir
	r.writeAt(geo, "in the way")
	report, err := r.pass(ruled(2, "aa", next))
	one, two := r.slot(report, "slot1"), r.slot(report, "slot2")
	if err == nil || one.Phase != Closed || one.ErrorCode != ErrorCodeRulesetUnwritten || r.up("pxa1") {
		t.Errorf("the slot whose list isn't there: %+v, %v", one, err)
	}
	if two.Phase != Ready || two.Applied != next || two.ErrorCode != "" {
		t.Errorf("the slot beside it: %+v, %v", two, err)
	}

	if err := os.Remove(geo); err != nil {
		t.Fatal(err)
	}
	report, err = r.pass(ruled(2, "aa", next))
	if one = r.slot(report, "slot1"); err != nil || one.Phase != Ready || one.ErrorCode != "" || one.AppliedDigests["r1"] != digestOf("aa") {
		t.Fatalf("once the list is written: %+v, %v", one, err)
	}
	r.w.core.freeSpace = func(string) (diskSpace, bool) { return diskSpace{}, true }
	report, err = r.pass(ruled(3, "bb", onSrv))
	one, two = r.slot(report, "slot1"), r.slot(report, "slot2")
	if !errors.Is(err, ErrGeoSpace) || one.Phase != Ready || one.ErrorCode != "" || one.AppliedDigests["r1"] != digestOf("aa") || !r.up("pxa1") {
		t.Errorf("the slot that serves on its last list: %+v, %v", one, err)
	}
	if two.Phase != Ready || two.Applied != onSrv {
		t.Errorf("the slot beside it moves back: %+v, %v", two, err)
	}
	r.w.core.freeSpace = nil
	report, err = r.pass(ruled(3, "bb", onSrv))
	if one = r.slot(report, "slot1"); err != nil || one.Phase != Ready || one.AppliedDigests["r1"] != digestOf("bb") {
		t.Errorf("once there is room: %+v, %v", one, err)
	}
}
