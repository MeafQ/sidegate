package runtime

import (
	"errors"
	"fmt"
	"maps"
	"sync"
	"time"

	"sidegate/internal/domain"
)

// gates is the one writer of this process's gates: each VPN Client slot's pxa link flag, the host
// slot's rule, and each LAN slot's listener. A gate is named as gateName names it. The newest plan, the
// claims, and every up and down this process writes change under mu, so an opening that began before a
// plan or a deadline closed its slot cannot land after the close. Nothing under mu runs a tool or binds
// a socket, and no caller holds mu across a core call, so intake waits at most one flag or rule write,
// one listener's close, or one event heard.
type gates struct {
	mu     sync.Mutex
	plan   *Plan
	claims claims
	write  func(link string, up bool) error // SIOCSIFFLAGS. Tests and the lab wrap it.
	rule   func(up bool) (bool, error)      // RTM_NEWRULE and RTM_DELRULE of hostRule, saying whether one landed. Tests wrap it.
	// listen binds a LAN slot's listener, whose sessions dial the slot's core route. Tests wrap it.
	listen    func(in domain.Ingress, password domain.Secret, slot domain.SlotID) (socketListener, error)
	listeners map[string]listening // Each LAN gate that holds a listener, by name.
	// lapses counts each LAN gate's closes, whether or not one was held, so a listener bound outside mu
	// installs only while no close came between its bind and its install.
	lapses   map[string]uint64
	detached []socketListener // Listeners closed under mu, which release closes once mu is let go.
}

// claims is what the gates trust across passes. of is what the last good read after repair showed
// each slot applied on, every route of it and the rules that lead to them, which intake trusts. vouched
// is the part of of the unread gate may ride past a deadline: a slot leaves it at any write to it and at
// any answer that rules out what of holds for it, and comes back on a good full read that shows just
// that. epoch is the start the publishing read named.
type claims struct {
	of      map[domain.SlotID]slotShown
	vouched map[domain.SlotID]bool
	epoch   domain.CoreEpoch
}

// writeLink is what a Worker's gates write with, the ioctl. A lab build wraps it (gates_lab.go).
var writeLink = setFlag

// newest is the newest plan intake took, or nil before the first.
func (g *gates) newest() *Plan {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.plan
}

// take is intake's one step. It stores a new plan, or keeps the newest at a deadline when p is nil,
// closes every owned link the plan doesn't let be up, and returns the plan's next deadline, or zero
// when it has none. It reads the clock once it holds mu, so a deadline that came due while it waited
// on an opening closes now.
func (g *gates) take(p *Plan) time.Time {
	defer g.release()
	g.mu.Lock()
	defer g.mu.Unlock()
	if p != nil {
		g.plan = p
	}
	if g.plan == nil {
		return time.Time{}
	}
	now := time.Now()
	g.closeForbidden(now)
	next, _ := g.plan.nextDeadline(now)
	return next
}

// closeForbidden closes every owned gate the newest plan refuses at now under the claims, and every
// listener it no longer holds as it was bound. mu is held.
func (g *gates) closeForbidden(now time.Time) {
	if g.plan == nil {
		return
	}
	for _, gate := range g.plan.closing(now, g.claims.of) {
		_, _ = g.set(gate, false)
	}
	g.retainListeners()
}

// publish stores what a good read after repair showed, once a pass, every slot of it vouched.
func (g *gates) publish(c claims) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.claims = c
}

// hear is the cross-pass half of the one transition. A failed add drops its slot, and a start other
// than the claims', or no running core, drops every claim: each closes at once what the plan then
// forbids, since a deadline may already have been spent while the claim stood. A write or an answer
// against any route of a slot ends its unread ride, and a good read on the claims' start that shows it
// as claimed brings the ride back.
func (g *gates) hear(e event) {
	defer g.release()
	g.mu.Lock()
	defer g.mu.Unlock()
	switch e := e.(type) {
	case addFailed:
		if _, held := g.claims.of[e.slot]; held {
			delete(g.claims.of, e.slot)
			delete(g.claims.vouched, e.slot)
			g.closeForbidden(time.Now())
		}
	case startRead:
		g.restart(e.epoch)
	case goodRead:
		if g.restart(e.obs.Epoch) {
			return
		}
		for id, held := range g.claims.of {
			if shown, ok := e.obs.Applied[id]; ok && shown.equal(held) {
				g.claims.vouched[id] = true
			}
		}
	case wrote:
		maps.DeleteFunc(g.claims.vouched, func(id domain.SlotID, _ bool) bool { return e.touches(id) })
	case answer:
		maps.DeleteFunc(g.claims.vouched, func(id domain.SlotID, _ bool) bool { return e.rulesOut(id, g.claims.of[id]) })
	}
}

// restart empties the claims when epoch isn't the start they stand on, and says whether it did. The
// first start named drops nothing, since there is nothing yet.
func (g *gates) restart(epoch domain.CoreEpoch) bool {
	if epoch == g.claims.epoch {
		return false
	}
	held := len(g.claims.of) > 0
	g.claims = claims{of: map[domain.SlotID]slotShown{}, vouched: map[domain.SlotID]bool{}, epoch: epoch}
	if held {
		g.closeForbidden(time.Now())
	}
	return true
}

// vouches is what the unread gate may ride past a deadline on for slot, route by route: its claim while
// vouched, else unclaimed.
func (g *gates) vouches(slot domain.SlotID) slotShown {
	g.mu.Lock()
	defer g.mu.Unlock()
	if !g.claims.vouched[slot] {
		return unclaimed
	}
	return g.claims.of[slot]
}

// stale is an opening's first step, before its confirmation reads the core: why no read could let it
// land, a newer plan or a deadline that holds slot closed whatever the read shows.
func (g *gates) stale(planned *Plan, slot domain.SlotID) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	t, _ := planned.target(slot)
	return g.refuses(planned, slot, t.reached())
}

// open is an opening's last step, taken under the gate lock once its confirmation has read fresh. It
// sets slot's gate up only while planned is the newest plan and lets slot be up on fresh. A move past
// its deadline may still open on its Selection, because only an open gate on its server can report that
// move applied.
func (g *gates) open(planned *Plan, slot domain.SlotID, fresh slotShown) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	if err := g.refuses(planned, slot, fresh); err != nil {
		return err
	}
	t, _ := planned.target(slot)
	_, err := g.set(gateName(t.Slot.Allocation), true)
	return err
}

// refuses says why slot's link may not come up for planned now, on a read that showed shown. mu is held.
func (g *gates) refuses(planned *Plan, slot domain.SlotID, shown slotShown) error {
	t, ok := planned.target(slot)
	switch {
	case g.plan != planned:
		return fmt.Errorf("a newer plan holds %s closed until the next pass", slot)
	case !ok:
		return fmt.Errorf("slot %s isn't planned", slot)
	case !t.mayBeUp(time.Now(), shown):
		return fmt.Errorf("%s is past its deadline", slot)
	}
	return nil
}

// close sets gate down, saying whether it changed anything. It is every down a pass writes. A
// listener's close has ended its sessions by the time it returns.
func (g *gates) close(gate string) (bool, error) {
	g.mu.Lock()
	changed, err := g.set(gate, false)
	g.mu.Unlock()
	return changed, errors.Join(err, g.release())
}

// set is every gate write. The host's is its rule, which names marker, so a delete takes no rule but
// ours. A link's reads its group just before the ioctl and writes only a link in ours: another program
// can take the name between the pass's read and the write. A LAN slot's is its listener, which set only
// closes: one opens through its own opening, which binds outside mu. It says whether the write changed
// anything: a rule's add or delete may find nothing to do, a listener's close may find none held, and a
// link's flag is taken to have moved. mu is held.
func (g *gates) set(gate string, up bool) (bool, error) {
	switch {
	case gate == hostGate:
		return g.rule(up)
	case listenerGate(gate) && up:
		return false, fmt.Errorf("listener %s opens only through its opening", gate)
	case listenerGate(gate):
		return g.closeListener(gate), nil
	}
	if !linkOwned(gate) {
		return false, fmt.Errorf("link %s isn't in our group, so its flag is left as it is", gate)
	}
	err := g.write(gate, up)
	return err == nil, err
}
