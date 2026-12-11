package runtime

import (
	"cmp"
	"encoding/json"
	"maps"
	"os"
	"slices"
	"strings"
	"time"

	"sidegate/internal/domain"
)

// A server's SO_MARK is serverMarkBit, pastedMarkBit for a server the owner pasted, and the server's own
// ID in the low ten bits, 1 to maxMarkID. Bits 10 to 13 stay zero, so no server mark reaches
// hostConntrackMark, and none of them is any slot's flowMark, tproxyMark or hostRouteMark, which all sit
// below 0x200, nor UniFi's marks or Tailscale's, which sit above 16 bits. markGuard matches the class
// under serverClassMask, and the signal loop reads a socket's server off its whole mark.
const (
	serverMarkBit   = 0x8000
	pastedMarkBit   = 0x4000
	serverClassMask = serverMarkBit | pastedMarkBit
	markIDMask      = 0x3ff
	maxMarkID       = markIDMask
	// markReuseAfter is how long a released ID waits before another server takes it, so a socket the
	// outbound that left still holds is never read as the new server's.
	markReuseAfter = drainInterval
)

// serverMark is the mark of the server with id, pasted or a feed's.
func serverMark(id uint16, pasted bool) uint32 {
	mark := uint32(serverMarkBit) | uint32(id)&markIDMask
	if pasted {
		mark |= pastedMarkBit
	}
	return mark
}

// markID reads a server mark back: its ID and whether it is pasted. False for anything else.
func markID(mark uint32) (uint16, bool, bool) {
	id := uint16(mark & markIDMask)
	ok := mark&^(serverClassMask|markIDMask) == 0 && mark&serverMarkBit != 0 && id != 0
	return id, mark&pastedMarkBit != 0, ok
}

// markBook hands out server marks. A server keeps its ID for as long as the core may hold its outbound:
// while a plan holds it and through its drain, so its outbound never has to be added again for a new
// mark. An ID the book took back waits markReuseAfter before another server takes it, and IDs never
// handed out go first, so one is reused as seldom as can be.
type markBook struct {
	of   map[domain.ServerRef]uint16
	next uint16  // The lowest ID never handed out.
	free []freed // IDs given back, oldest first.
}

// freed is an ID given back, which another server may take from at on.
type freed struct {
	id uint16
	at time.Time
}

// assign gives every server the core may hold now its mark: each in held keeps its ID, a new one takes
// the next, and one no longer held gives its ID back. held says whether each is pasted. A server no ID
// is left for dials with its class alone, which markGuard still filters and no socket is read as, and
// takes the first ID freed after: promoted names those, whose outbounds dial with their class alone
// until added again.
func (b *markBook) assign(held map[domain.ServerRef]bool, now time.Time) (marks map[domain.ServerRef]uint32, promoted []domain.ServerRef) {
	if b.of == nil {
		b.of = map[domain.ServerRef]uint16{}
	}
	for ref, id := range b.of {
		if _, kept := held[ref]; !kept {
			delete(b.of, ref)
			b.release(id, now)
		}
	}
	marks = make(map[domain.ServerRef]uint32, len(held))
	for _, ref := range sortedRefs(held) {
		id, ok := b.of[ref]
		if !ok || id == 0 {
			id = b.take(now)
			if ok && id != 0 {
				promoted = append(promoted, ref)
			}
			b.of[ref] = id
		}
		marks[ref] = serverMark(id, held[ref])
	}
	return marks, promoted
}

// take is the next ID to hand out, zero when every one is in use or still waiting.
func (b *markBook) take(now time.Time) uint16 {
	if b.next == 0 {
		b.next = 1
	}
	for b.next <= maxMarkID {
		id := b.next
		b.next++
		if !b.used(id) && !b.waiting(id) {
			return id
		}
	}
	for i, f := range b.free {
		if !now.Before(f.at) && !b.used(f.id) {
			b.free = append(b.free[:i:i], b.free[i+1:]...)
			return f.id
		}
	}
	return 0
}

// used says a server holds id now.
func (b *markBook) used(id uint16) bool {
	for _, have := range b.of {
		if have == id {
			return true
		}
	}
	return false
}

// waiting says id was given back and no server has taken it again.
func (b *markBook) waiting(id uint16) bool {
	return slices.ContainsFunc(b.free, func(f freed) bool { return f.id == id })
}

// release gives id back, to be taken again once markReuseAfter has passed. If id is already waiting,
// its hold-off is extended rather than duplicated.
func (b *markBook) release(id uint16, now time.Time) {
	if id == 0 {
		return
	}
	until := now.Add(markReuseAfter)
	for i := range b.free {
		if b.free[i].id == id {
			if until.After(b.free[i].at) {
				b.free[i].at = until
			}
			return
		}
	}
	b.free = append(b.free, freed{id: id, at: until})
}

// adopt takes up the marks a running core's outbounds were given, as the config the last process wrote
// names them, so a restart keeps every server the core holds on its mark. held is the plan's servers and
// whether each is pasted, and outbounds is what the core holds. A server whose outbound the core holds
// with no mark this book can keep, its class's or another's ID, is returned: its outbound has to be added
// again. An ID only a server outside the plan held waits as one given back does, since its outbound may
// still hold sockets. A server an earlier pass marked while the core couldn't be read gives up an ID the
// file names, so no two servers ever share one. With no file to read, no mark the core dials with can be
// told, so every outbound it holds of the plan is added again with the book's.
func (b *markBook) adopt(file map[string]uint32, held map[domain.ServerRef]bool, outbounds []string, now time.Time) []domain.ServerRef {
	if b.of == nil {
		b.of = map[domain.ServerRef]uint16{}
	}
	holds := setOf(outbounds)
	var remark []domain.ServerRef
	if file == nil {
		for _, ref := range sortedRefs(held) {
			if holds[outboundTag(ref)] {
				remark = append(remark, ref)
			}
		}
		return remark
	}
	claimed := map[uint16]bool{}
	adopted := map[domain.ServerRef]bool{}
	var dropped []uint16
	for _, ref := range sortedRefs(held) {
		if !holds[outboundTag(ref)] {
			continue
		}
		id, ok := fileMark(file, ref, held[ref])
		if !ok || claimed[id] {
			remark = append(remark, ref)
			continue
		}
		if had, marked := b.of[ref]; marked && had != id {
			dropped = append(dropped, had)
		}
		claimed[id], b.of[ref], adopted[ref] = true, id, true
	}
	for _, mark := range file {
		if id, _, ok := markID(mark); ok && !claimed[id] {
			claimed[id] = true
			b.release(id, now)
		}
	}
	for ref, id := range b.of {
		if !adopted[ref] && claimed[id] {
			delete(b.of, ref)
		}
	}
	for _, id := range dropped {
		if !claimed[id] {
			b.release(id, now)
		}
	}
	return remark
}

// sortedRefs is set's servers in tag order, so IDs go out the same way for the same plans.
func sortedRefs(set map[domain.ServerRef]bool) []domain.ServerRef {
	return slices.SortedFunc(maps.Keys(set), func(a, b domain.ServerRef) int { return cmp.Compare(outboundTag(a), outboundTag(b)) })
}

// fileMark is the one ID every hop of ref that dials for itself carries in file, of ref's class.
func fileMark(file map[string]uint32, ref domain.ServerRef, pasted bool) (uint16, bool) {
	var id uint16
	root, own := outboundTag(ref), "h."+refTag(ref)+"."
	for tag, mark := range file {
		if tag != root && !strings.HasPrefix(tag, own) {
			continue
		}
		got, wasPasted, ok := markID(mark)
		if !ok || wasPasted != pasted || id != 0 && got != id {
			return 0, false
		}
		id = got
	}
	return id, id != 0
}

// readMarks reads the mark each outbound of the config at path dials with, nil when it can't be read.
func readMarks(path string) map[string]uint32 {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	var config struct {
		Outbounds []struct {
			Tag            string `json:"tag"`
			StreamSettings struct {
				Sockopt struct {
					Mark uint32 `json:"mark"`
				} `json:"sockopt"`
			} `json:"streamSettings"`
		} `json:"outbounds"`
	}
	if json.Unmarshal(data, &config) != nil {
		return nil
	}
	out := map[string]uint32{} // Never nil: a config with no marks says each outbound has none.
	for _, o := range config.Outbounds {
		if o.StreamSettings.Sockopt.Mark != 0 {
			out[o.Tag] = o.StreamSettings.Sockopt.Mark
		}
	}
	return out
}
