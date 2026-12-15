package runtime

import (
	"context"
	"errors"
	"fmt"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"syscall"
	"testing"

	"sidegate/internal/domain"
	"sidegate/internal/ingress"
)

// fakeListener is a bound listener whose Close a test can count, whose Alive it can end, and whose
// sessions it sets.
type fakeListener struct {
	mu       sync.Mutex
	closes   int
	dead     bool
	sessions []ingress.Flow
}

func (f *fakeListener) Flows() []ingress.Flow {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.sessions)
}

func (f *fakeListener) CloseClient(ip netip.Addr) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := len(f.sessions)
	f.sessions = slices.DeleteFunc(f.sessions, func(s ingress.Flow) bool { return s.ClientIP == ip.String() })
	return n - len(f.sessions)
}

func (f *fakeListener) CloseSessions() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := len(f.sessions)
	f.sessions = nil
	return n
}

func (f *fakeListener) Close() error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.closes++
	return nil
}

func (f *fakeListener) Alive() bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.closes == 0 && !f.dead
}

func (f *fakeListener) Status() []ingress.BridgeStatus {
	return []ingress.BridgeStatus{{Bridge: "br0", Bound: f.Alive()}}
}
func (f *fakeListener) Sync([]ingress.BridgeConfig) []ingress.BridgeStatus {
	f.mu.Lock()
	f.dead = false
	f.mu.Unlock()
	return f.Status()
}
func (f *fakeListener) closed() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.closes
}

// lanSlot is a LAN proxy on br0 at port, with a password by ref when ref is set.
func lanSlot(id domain.SlotID, ordinal uint8, port uint16, ref domain.SecretRef) domain.Slot {
	in := domain.Ingress{Kind: domain.IngressProxy, Interfaces: "br0", Port: port}
	if ref != "" {
		in.Username, in.Password = "user", ref
	}
	return domain.Slot{ID: id, Allocation: domain.Allocation{Ordinal: ordinal, Ingress: in}}
}

func lanTarget(slot domain.Slot, selection domain.Selection) SlotTarget {
	t := SlotTarget{Slot: slot, Selection: selection, Bridges: []BridgeBinding{testBinding("br0", "192.168.1.1/24")}}
	if ref := slot.Allocation.Ingress.Password; ref != "" {
		t.Password = domain.NewSecret("secret of " + string(ref))
	}
	return t
}

func lanServers(t *testing.T) map[domain.ServerRef]domain.Server {
	return map[domain.ServerRef]domain.Server{testRef("srv"): testServer(t, vlessHop(t, "root", "198.51.100.1", ""))}
}

func lanPlan(t *testing.T, generation uint64, slots []SlotTarget, removals ...domain.Slot) *Plan {
	t.Helper()
	p, err := NewPlan(generation, slots, lanServers(t), removals)
	if err != nil {
		t.Fatal(err)
	}
	return &p
}

// lanWorker is a Worker whose listeners are fakes, each bind recorded by gate, and whose binds fail with
// failing's error for a gate it names.
type lanWorker struct {
	*Worker
	mu      sync.Mutex
	bound   map[string][]*fakeListener
	failing map[uint16]error
	binding func(in domain.Ingress) // Runs inside each bind, before it lands.
}

func newLANWorker(t *testing.T) *lanWorker {
	t.Helper()
	w, err := Open(Options{DataDir: t.TempDir(), RunDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	lw := &lanWorker{Worker: w, bound: map[string][]*fakeListener{}, failing: map[uint16]error{}}
	w.gates.listen = func(in domain.Ingress, bridges []ingress.BridgeConfig, password domain.Secret, slot domain.SlotID) (lanListener, error) {
		if in.Password != "" && password.Reveal() != "secret of "+string(in.Password) {
			t.Errorf("slot %s bound with the wrong password", slot)
		}
		lw.mu.Lock()
		binding, fail := lw.binding, lw.failing[in.Port]
		lw.mu.Unlock()
		if binding != nil {
			binding(in)
		}
		if fail != nil {
			return nil, fail
		}
		l := &fakeListener{}
		lw.mu.Lock()
		defer lw.mu.Unlock()
		lw.bound[fmt.Sprintf("%s:%d", slot, in.Port)] = append(lw.bound[fmt.Sprintf("%s:%d", slot, in.Port)], l)
		return l, nil
	}
	return lw
}

// last is the newest listener bound for slot on port.
func (lw *lanWorker) last(t *testing.T, slot domain.SlotID, port uint16) *fakeListener {
	t.Helper()
	lw.mu.Lock()
	defer lw.mu.Unlock()
	ls := lw.bound[fmt.Sprintf("%s:%d", slot, port)]
	if len(ls) == 0 {
		t.Fatalf("nothing bound for %s on %d", slot, port)
	}
	return ls[len(ls)-1]
}

func confirmedOn(sel domain.Selection) confirmFunc {
	return func(context.Context, domain.SlotID) (slotShown, error) { return shownOn(sel), nil }
}

// opened takes plan as intake does and opens every LAN slot of it, as a pass that verified the core does.
func (lw *lanWorker) opened(t *testing.T, plan *Plan) ([]string, []error) {
	t.Helper()
	lw.gates.take(plan)
	return lw.openListeners(context.Background(), plan, func(SlotTarget) bool { return true }, confirmedOn(domain.Serving(testRef("srv"))))
}

func TestALANSlotIsPlannedWithNothingOfAVPNClients(t *testing.T) {
	srv := domain.Serving(testRef("srv"))
	ok := lanTarget(lanSlot("lan", domain.FirstListenerOrdinal, 1080, "ref1"), srv)
	if _, err := NewPlan(1, []SlotTarget{ok, workerTarget(workerSlot("vpn", 1), srv, Passage{})}, lanServers(t), nil); err != nil {
		t.Fatalf("a valid LAN slot beside a VPN Client was refused: %v", err)
	}
	cases := map[string]func(*SlotTarget){
		"an ordinal below the listeners'": func(t *SlotTarget) { t.Slot.Allocation.Ordinal = domain.HostOrdinal - 1 },
		"an ordinal past the listeners'":  func(t *SlotTarget) { t.Slot.Allocation.Ordinal = domain.LastListenerOrdinal + 1 },
		"a TPROXY port":                   func(t *SlotTarget) { t.Slot.Allocation.TPROXYPort = 12345 },
		"a peer port":                     func(t *SlotTarget) { t.Slot.Allocation.PeerListenPort = 51840 },
		"a tunnel":                        func(t *SlotTarget) { t.Slot.Allocation.Tunnel = netip.MustParsePrefix("10.70.10.0/30") },
		"WireGuard keys":                  func(t *SlotTarget) { t.Keys.Host = domain.NewSecret("host") },
		"an allocation's keys":            func(t *SlotTarget) { t.Slot.Allocation.Keys.ClientPublic = "client" },
		"a reference with no password":    func(t *SlotTarget) { t.Password = domain.Secret{} },
		"a password with no reference": func(t *SlotTarget) {
			*t = lanTarget(lanSlot("lan", domain.FirstListenerOrdinal, 1080, ""), t.Selection)
			t.Password = domain.NewSecret("stray")
		},
		"an ingress that doesn't validate": func(t *SlotTarget) { t.Slot.Allocation.Ingress.Interfaces = "eth0" },
	}
	for name, mutate := range cases {
		target := ok
		mutate(&target)
		if _, err := NewPlan(1, []SlotTarget{target}, lanServers(t), nil); err == nil {
			t.Errorf("a LAN slot with %s was planned", name)
		}
	}
	vpn := workerTarget(workerSlot("vpn", 1), srv, Passage{})
	vpn.Password = domain.NewSecret("stray")
	if _, err := NewPlan(1, []SlotTarget{vpn}, lanServers(t), nil); err == nil {
		t.Error("a VPN Client was planned with a password")
	}
	vpn = workerTarget(workerSlot("vpn", 1), srv, Passage{})
	vpn.Slot.Allocation.Ingress.Port = 1080
	if _, err := NewPlan(1, []SlotTarget{vpn}, lanServers(t), nil); err == nil {
		t.Error("a VPN Client was planned with listener settings")
	}
}

func TestALANSlotHasNoKernelPlumbingAndAListenerInTheCore(t *testing.T) {
	srv := domain.Serving(testRef("srv"))
	lan := lanTarget(lanSlot("lan", domain.FirstListenerOrdinal, 1080, ""), srv)
	vpn := workerTarget(workerSlot("vpn", 1), srv, Passage{})
	plan := lanPlan(t, 1, []SlotTarget{lan, vpn}, lanSlot("gone", domain.FirstListenerOrdinal+1, 1081, ""), workerSlot("old", 2))
	want := plan.kernel(func(SlotTarget) bool { return true }, true)
	if len(want.slots) != 1 || want.slots[0].Slot != "vpn" {
		t.Errorf("the kernel plumbs %v, want the VPN Client alone", want.slots)
	}
	if !slices.Equal(want.retired, []string{linkName(workerSlot("old", 2).Allocation)}) {
		t.Errorf("the kernel retires %v, want the VPN Client's link alone", want.retired)
	}
	cp := plan.core(backoffStart, nil, nil)
	for _, s := range cp.Slots {
		if s.Listener != (s.ID == "lan") || s.Listener && s.Port != 0 {
			t.Errorf("core slot %s: listener %t port %d", s.ID, s.Listener, s.Port)
		}
	}
	if gate := gateName(lan.Slot.Allocation); !listenerGate(gate) || listenerGate(gateName(vpn.Slot.Allocation)) || listenerGate(hostGate) {
		t.Errorf("gate %s isn't told apart as a listener's", gate)
	}
}

// Intake closes a listener at once on any change to what it was bound for, and on the plan's closing its
// slot, before any pass runs.
func TestIntakeClosesAListenerItsPlanNoLongerBindsAsItWas(t *testing.T) {
	srv := domain.Serving(testRef("srv"))
	slot := lanSlot("lan", domain.FirstListenerOrdinal, 1080, "ref1")
	moved, rekeyed := lanSlot("lan", domain.FirstListenerOrdinal, 1081, "ref1"), lanSlot("lan", domain.FirstListenerOrdinal, 1080, "ref2")
	widened := slot
	widened.Allocation.Ingress.Interfaces = "br0,br10"
	widenedTarget := lanTarget(widened, srv)
	widenedTarget.Bridges = append(widenedTarget.Bridges, BridgeBinding{
		Bridge:    "br10",
		Addresses: []netip.Addr{netip.MustParseAddr("10.0.10.1")},
		Prefixes:  []netip.Prefix{netip.MustParsePrefix("10.0.10.0/24")},
	})
	cases := map[string]struct {
		slots    []SlotTarget
		removals []domain.Slot
		kept     bool
	}{
		"the same listener":     {slots: []SlotTarget{lanTarget(slot, srv)}, kept: true},
		"an added network":      {slots: []SlotTarget{widenedTarget}, kept: true},
		"a moved port":          {slots: []SlotTarget{lanTarget(moved, srv)}},
		"a new password":        {slots: []SlotTarget{lanTarget(rekeyed, srv)}},
		"a removal":             {removals: []domain.Slot{slot}},
		"a slot no longer held": {},
		"a slot gone down":      {slots: []SlotTarget{lanTarget(slot, domain.Closed(domain.NoUsableServer))}},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			lw := newLANWorker(t)
			if _, errs := lw.opened(t, lanPlan(t, 1, []SlotTarget{lanTarget(slot, srv)})); errors.Join(errs...) != nil {
				t.Fatal(errs)
			}
			l := lw.last(t, "lan", 1080)
			lw.gates.take(lanPlan(t, 2, c.slots, c.removals...))
			if kept := l.closed() == 0 && lw.gates.holds(gateName(slot.Allocation)); kept != c.kept {
				t.Errorf("listener kept %t, want %t", kept, c.kept)
			}
		})
	}
}

// A listener binds outside the gate lock, so a plan or a close that comes while it binds keeps it from
// installing, and it closes.
func TestAListenerBoundAcrossACloseNeverInstalls(t *testing.T) {
	srv := domain.Serving(testRef("srv"))
	slot := lanSlot("lan", domain.FirstListenerOrdinal, 1080, "")
	for name, meanwhile := range map[string]func(lw *lanWorker){
		"a newer plan": func(lw *lanWorker) { lw.gates.take(lanPlan(t, 2, []SlotTarget{lanTarget(slot, srv)})) },
		"a close":      func(lw *lanWorker) { lw.gates.close(gateName(slot.Allocation)) },
		"a removal":    func(lw *lanWorker) { lw.gates.take(lanPlan(t, 2, nil, slot)) },
	} {
		t.Run(name, func(t *testing.T) {
			lw := newLANWorker(t)
			plan := lanPlan(t, 1, []SlotTarget{lanTarget(slot, srv)})
			lw.gates.take(plan)
			lw.binding = func(domain.Ingress) { meanwhile(lw) }
			target, _ := plan.target("lan")
			if _, err := lw.openListener(context.Background(), plan, target, confirmedOn(srv)); err == nil {
				t.Error("the opening landed across the close")
			}
			if lw.gates.holds(gateName(slot.Allocation)) || lw.last(t, "lan", 1080).closed() != 1 {
				t.Error("the listener bound across the close is still held or wasn't closed")
			}
		})
	}
}

// A bind that fails costs its slot alone: it reports why, the other slot opens, and the code goes once a
// bind lands.
func TestABindFailureCostsItsSlotAlone(t *testing.T) {
	srv := domain.Serving(testRef("srv"))
	busy, fine := lanSlot("busy", domain.FirstListenerOrdinal, 1080, ""), lanSlot("fine", domain.FirstListenerOrdinal+1, 1081, "")
	for name, c := range map[string]struct {
		err     error
		code    string
		problem bool
	}{
		"a port in use": {err: fmt.Errorf("listen tcp 192.168.1.1:1080: %w", syscall.EADDRINUSE), code: ErrorCodePortBusy},
		"no interface":  {err: fmt.Errorf("br0: %w", ingress.ErrInterfaceDown), code: ErrorCodeInterfaceDown},
		"anything else": {err: errors.New("socket: too many open files"), code: ErrorCodeListenerFailed, problem: true},
	} {
		t.Run(name, func(t *testing.T) {
			lw := newLANWorker(t)
			lw.failing[1080] = c.err
			plan := lanPlan(t, 1, []SlotTarget{lanTarget(busy, srv), lanTarget(fine, srv)})
			steps, errs := lw.opened(t, plan)
			if got := lw.unbound["busy"]; got != c.code {
				t.Errorf("busy's code is %q, want %q", got, c.code)
			}
			if problem := errors.Join(errs...) != nil; problem != c.problem {
				t.Errorf("the pass's problems are %v", errs)
			}
			if !lw.gates.listening(gateName(fine.Allocation)) || !slices.Equal(steps, []string{"listener up lan11 slot=fine"}) {
				t.Errorf("the other slot didn't open: steps %q", steps)
			}
			lw.failing[1080] = nil
			if lw.opened(t, plan); lw.unbound["busy"] != "" || !lw.gates.listening(gateName(busy.Allocation)) {
				t.Errorf("a bind that landed left code %q", lw.unbound["busy"])
			}
		})
	}
}

// A listener that stops accepting is bound again; one whose gate is no longer to open closes, and its
// code goes with it.
func TestAListenerOpensOnlyWhereItsGateMayAndRebindsADeadOne(t *testing.T) {
	srv := domain.Serving(testRef("srv"))
	slot := lanSlot("lan", domain.FirstListenerOrdinal, 1080, "")
	lw := newLANWorker(t)
	plan := lanPlan(t, 1, []SlotTarget{lanTarget(slot, srv)})
	lw.opened(t, plan)
	first := lw.last(t, "lan", 1080)
	first.mu.Lock()
	first.dead = true
	first.mu.Unlock()
	lw.opened(t, plan)
	if second := lw.last(t, "lan", 1080); second != first || first.closed() != 0 || !lw.gates.listening(gateName(slot.Allocation)) {
		t.Error("a dead bridge was not repaired in place")
	}
	lw.unbound["lan"] = ErrorCodePortBusy
	steps, _ := lw.openListeners(context.Background(), plan, func(SlotTarget) bool { return false }, confirmedOn(srv))
	if lw.gates.holds(gateName(slot.Allocation)) || lw.unbound["lan"] != "" || !slices.Equal(steps, []string{"listener down lan10"}) {
		t.Errorf("a gate that may not open kept its listener or its code: steps %q", steps)
	}
}

// A LAN slot's close is its listener's, once the claim shows what the operation owes, and it is spent
// at once. A listener that holds nothing spends it with nothing to close, as does a removal.
func TestALandedCloseEndsEverySessionOfItsListener(t *testing.T) {
	srv := testRef("srv")
	slot := lanSlot("lan", domain.FirstListenerOrdinal, 1080, "")
	target := lanTarget(slot, domain.Serving(srv))
	target.CloseFlows = "op1"
	lw := newLANWorker(t)
	plan := lanPlan(t, 1, []SlotTarget{target}, lanSlot("gone", domain.FirstListenerOrdinal+1, 1081, ""))
	lw.opened(t, plan)
	cp := lw.corePlan(*plan, backoffStart, nil)
	ctx := context.Background()

	if steps, errs := lw.closeFlows(ctx, viewOn(lw.Worker, onCore(nil)), *plan, cp, kernelObs{readErr: errors.New("unread")}); len(steps) != 0 || errors.Join(errs...) != nil ||
		lw.last(t, "lan", 1080).closed() != 0 {
		t.Fatalf("a close landed with no claim: %q %v", steps, errs)
	}
	steps, errs := lw.closeFlows(ctx, viewOn(lw.Worker, onCore(map[domain.SlotID]domain.Selection{"lan": domain.Serving(srv)})), *plan, cp,
		kernelObs{readErr: errors.New("unread")})
	if errors.Join(errs...) != nil || !slices.Equal(steps, []string{"closed sessions slot=lan op=op1 listener=lan10"}) {
		t.Fatalf("the landed close: steps %q, errors %v", steps, errs)
	}
	if lw.last(t, "lan", 1080).closed() != 1 || !slices.Equal(lw.spentCloses("lan"), []domain.EventID{"op1"}) ||
		!slices.Equal(lw.spentCloses("gone"), []domain.EventID{removedFlows}) {
		t.Errorf("spent %v and %v", lw.spentCloses("lan"), lw.spentCloses("gone"))
	}
	if lw.opened(t, plan); !lw.gates.listening(gateName(slot.Allocation)) {
		t.Fatal("the closed listener didn't open again")
	}
	if steps, _ := lw.closeFlows(ctx, viewOn(lw.Worker, onCore(map[domain.SlotID]domain.Selection{"lan": domain.Serving(srv)})), *plan, cp, kernelObs{}); len(steps) != 0 {
		t.Errorf("a spent close closed again: %q", steps)
	}

	fresh := newLANWorker(t)
	fresh.gates.take(plan)
	if steps, _ := fresh.closeFlows(ctx, viewOn(fresh.Worker, onCore(map[domain.SlotID]domain.Selection{"lan": domain.Serving(srv)})), *plan, cp, kernelObs{}); len(steps) != 0 ||
		!slices.Equal(fresh.spentCloses("lan"), []domain.EventID{"op1"}) {
		t.Errorf("a close with no listener held: steps %q, spent %v", steps, fresh.spentCloses("lan"))
	}
}

// The report reads a LAN slot's gate from its listener: Ready on a claim, its bind's code while it can't
// bind, and its removal deleted once no listener is held.
func TestTheReportReadsALANSlotFromItsListener(t *testing.T) {
	srv := testRef("srv")
	up, down := lanSlot("up", domain.FirstListenerOrdinal, 1080, ""), lanSlot("down", domain.FirstListenerOrdinal+1, 1081, "")
	gone := lanSlot("gone", domain.FirstListenerOrdinal+2, 1082, "")
	lw := newLANWorker(t)
	lw.failing[1081] = syscall.EADDRINUSE
	plan := lanPlan(t, 1, []SlotTarget{lanTarget(up, domain.Serving(srv)), lanTarget(down, domain.Serving(srv))}, gone)
	lw.opened(t, plan)
	c := viewOn(lw.Worker, onCore(map[domain.SlotID]domain.Selection{"up": domain.Serving(srv), "down": domain.Serving(srv)}))
	report := lw.finish(Report{}, *plan, corePlan{}, nil, coreObservation{}, kernelObs{readErr: errors.New("unread")}, c.view, nil, false)
	got := map[domain.SlotID]SlotReport{}
	for _, s := range report.Slots {
		got[s.Slot] = s
	}
	if s := got["up"]; s.Phase != Ready || !s.NetworkEstablished || s.ErrorCode != "" {
		t.Errorf("the open listener reads %+v", s)
	}
	if s := got["down"]; s.Phase != Closed || s.NetworkEstablished || s.ErrorCode != ErrorCodePortBusy {
		t.Errorf("the busy listener reads %+v", s)
	}
	if !slices.Equal(report.Deleted, []domain.SlotID{"gone"}) {
		t.Errorf("deleted %v, want the removed listener's slot", report.Deleted)
	}
}

// A plan names a LAN slot's password by reference alone: one that keeps the reference asks nothing new,
// and a new reference does.
func TestAListenerIdentityHoldsItsPasswordByReference(t *testing.T) {
	srv := domain.Serving(testRef("srv"))
	sent := lanPlan(t, 1, []SlotTarget{lanTarget(lanSlot("lan", domain.FirstListenerOrdinal, 1080, "ref1"), srv)}).Identity()
	same := lanTarget(lanSlot("lan", domain.FirstListenerOrdinal, 1080, "ref1"), srv)
	same.Password = domain.NewSecret("whatever")
	if !sent.Covers(*lanPlan(t, 2, []SlotTarget{same})) {
		t.Error("the same reference asked for a generation")
	}
	if sent.Covers(*lanPlan(t, 2, []SlotTarget{lanTarget(lanSlot("lan", domain.FirstListenerOrdinal, 1080, "ref2"), srv)})) {
		t.Error("a new password reference asked nothing")
	}
	if sent.Covers(*lanPlan(t, 2, []SlotTarget{lanTarget(lanSlot("lan", domain.FirstListenerOrdinal, 1081, "ref1"), srv)})) {
		t.Error("a moved port asked nothing")
	}
	if strings.Contains(fmt.Sprintf("%#v", sent), "secret of") {
		t.Error("the identity holds the password")
	}
}

// The Worker's stop closes its listeners, which are this process's.
func TestStoppingTheWorkerClosesItsListeners(t *testing.T) {
	lw := newLANWorker(t)
	slot := lanSlot("lan", domain.FirstListenerOrdinal, 1080, "")
	lw.opened(t, lanPlan(t, 1, []SlotTarget{lanTarget(slot, domain.Serving(testRef("srv")))}))
	lw.gates.closeListeners()
	if lw.gates.holds(gateName(slot.Allocation)) || lw.last(t, "lan", 1080).closed() != 1 {
		t.Error("a listener outlived its Worker")
	}
}
