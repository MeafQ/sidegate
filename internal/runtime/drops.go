package runtime

import (
	"cmp"
	"fmt"
	"maps"
	"slices"
	"sync"
	"time"

	"sidegate/internal/domain"
)

// dropsEvery is how often the log says what the limits dropped, so a flood can't fill it.
const dropsEvery = time.Minute

// drops counts what the limits on connections and DNS dropped since the log last said so.
type drops struct {
	mu   sync.Mutex
	n    map[drop]int
	said time.Time
}

type drop struct {
	slot domain.SlotID
	what string
}

func (d *drops) add(slot domain.SlotID, what string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.n == nil {
		d.n = map[drop]int{}
	}
	d.n[drop{slot, what}]++
}

func (d *drops) lines(now time.Time) []string {
	d.mu.Lock()
	defer d.mu.Unlock()
	if len(d.n) == 0 || now.Sub(d.said) < dropsEvery {
		return nil
	}
	var out []string
	for _, k := range slices.SortedFunc(maps.Keys(d.n), func(a, b drop) int {
		return cmp.Or(cmp.Compare(a.slot, b.slot), cmp.Compare(a.what, b.what))
	}) {
		out = append(out, fmt.Sprintf("dropped %d %s slot=%s", d.n[k], k.what, k.slot))
	}
	d.n, d.said = nil, now
	return out
}
