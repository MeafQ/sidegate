package smartdns

import (
	"net/netip"
	"sync"
)

// Holder is whom something shared counts against: a client on a bridge.
// IPv6 clients are grouped by /64 so privacy-address rotation stays one client.
type Holder struct {
	Bridge string
	Client netip.Addr
}

func normHolder(from Holder) Holder {
	if from.Client.Is6() {
		from.Client = netip.PrefixFrom(from.Client.Unmap(), 64).Masked().Addr()
	}
	return from
}

// shares counts what is held of something there is only so much of: by client and, under no client, by
// bridge.
type shares map[Holder]int

// fits says from may take one more of the free ones. What is free beyond its bridge's own part is the room
// left on the bridge, and a client is refused once it holds as much as that. So one client gets a third at
// most and leaves the next on its bridge a ninth, and a bridge gets half at most, however many clients
// flood from it.
func (s shares) fits(free int, from Holder) bool {
	from = normHolder(from)
	return free-s[Holder{Bridge: from.Bridge}] > s[from]
}

func (s shares) add(from Holder, n int) {
	from = normHolder(from)
	for _, h := range [2]Holder{{Bridge: from.Bridge}, from} {
		if s[h] += n; s[h] == 0 {
			delete(s, h)
		}
	}
}

// places is a fixed number of places, such as the queries answered at once.
type places struct {
	mu   sync.Mutex
	free int
	held shares
}

func newPlaces(n int) *places { return &places{free: n, held: shares{}} }

func (p *places) take(from Holder) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.held.fits(p.free, from) {
		return false
	}
	p.free--
	p.held.add(from, 1)
	return true
}

func (p *places) give(from Holder) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.free++
	p.held.add(from, -1)
}
