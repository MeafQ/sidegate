package runtime

import (
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"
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
	if err := x.syncGeo(plan); !errors.Is(err, ErrGeoSpace) {
		t.Fatalf("two small files with one block free: %v", err)
	}
	if entries, _ := os.ReadDir(dir); len(entries) != 0 {
		t.Fatalf("a refused sync wrote %d files", len(entries))
	}
	free.blocks = reserve + 2
	if err := x.syncGeo(plan); err != nil {
		t.Fatalf("a sync with room: %v", err)
	}
	free.blocks = 0
	if err := x.syncGeo(plan); err != nil {
		t.Errorf("a sync of files already there: %v", err)
	}
	plan.Slots = append(plan.Slots, coreSlot{ID: "t", Rules: []coreRule{rule(d2)}})
	if err := x.syncGeo(plan); !errors.Is(err, ErrGeoSpace) {
		t.Errorf("a new generation beside the old with no room: %v", err)
	}
	x.freeSpace = func(string) (diskSpace, bool) { return diskSpace{}, false }
	if err := x.syncGeo(plan); err != nil {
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
