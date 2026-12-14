package runtime

import (
	"context"
	"errors"
	"maps"
	"net/netip"
	"slices"
	"strings"
	"testing"

	"sidegate/internal/domain"
	"sidegate/internal/ingress"
	"sidegate/internal/netdiag"
)

func u64(v uint64) *uint64 { return &v }

var (
	vpnAllocation = domain.Allocation{Ordinal: 3, TPROXYPort: 61003, Ingress: domain.Ingress{Kind: domain.IngressVPNClient}}
	vpnMark       = flowMark(vpnAllocation)
)

// activityWorker is a Worker whose published topology maps vpnMark to slot "vpn" and the host's mark to
// "host", on core 4242, and whose kernel reads answer sockets, with the core holding owned.
func activityWorker(t *testing.T, sockets []netdiag.TCPSocket, owned map[uint32]bool) *Worker {
	t.Helper()
	w, err := Open(Options{DataDir: t.TempDir(), RunDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	w.topology.Store(&Topology{Epoch: "e1", CorePID: 4242, Slots: map[uint32]domain.SlotID{vpnMark: "vpn", hostFlowMark: "host"}})
	w.activity = activityReads{
		dump: func(context.Context, []uint8) ([]netdiag.TCPSocket, error) { return sockets, nil },
		owned: func(pid int) (map[uint32]bool, error) {
			if pid != 4242 {
				t.Errorf("read the sockets of %d, not the core's", pid)
			}
			return maps.Clone(owned), nil
		},
	}
	return w
}

func accepted(inode, mark uint32, local, remote string) netdiag.TCPSocket {
	return netdiag.TCPSocket{
		Inode: inode, Mark: mark, Marked: true,
		Local: netip.MustParseAddrPort(local), Remote: netip.MustParseAddrPort(remote),
		BytesReceived: u64(uint64(inode) * 10), BytesAcked: u64(uint64(inode) * 100),
	}
}

// A slot's TCP flow is a socket the core holds with the slot's flowMark, shown by where it was sent:
// never the client, and never a socket of the core's own outbounds, of another process, or of a mark
// no slot holds.
func TestActivityShowsOnlyTheCoresAcceptedSocketsOfEachSlot(t *testing.T) {
	serverMark := uint32(0x1234_0000) // A mark of the core's outbound to a server.
	sockets := []netdiag.TCPSocket{
		accepted(1, vpnMark, "93.184.216.34:443", "10.70.1.2:51000"),
		accepted(2, hostFlowMark, "[2001:db8::1]:80", "192.168.1.1:40000"),
		accepted(3, serverMark, "192.168.1.1:40001", "198.51.100.1:443"),
		accepted(4, vpnMark, "93.184.216.35:443", "10.70.1.2:51001"), // Not the core's.
		accepted(5, vpnMark+7, "93.184.216.36:443", "10.70.1.2:51002"),
		accepted(6, vpnMark, "127.0.0.1:61003", "127.0.0.1:52000"), // A dial of the inbound itself.
		accepted(7, 0, "192.168.1.1:22", "192.168.1.50:60000"),
	}
	sockets[0].BytesAcked = nil
	w := activityWorker(t, sockets, map[uint32]bool{1: true, 2: true, 3: true, 5: true, 6: true, 7: true})

	flows, tcp := w.Activity(context.Background())
	if !tcp {
		t.Fatal("a whole read on one topology reads as unavailable")
	}
	if len(flows) != 2 {
		t.Fatalf("flows %+v, want the two accepted sockets", flows)
	}
	vpn, host := flows[0], flows[1]
	if vpn.Slot != "vpn" || vpn.Network != "tcp" || vpn.Destination != "93.184.216.34:443" || *vpn.Up != 10 || vpn.Down != nil {
		t.Errorf("vpn flow %+v", vpn)
	}
	if host.Slot != "host" || host.Destination != "[2001:db8::1]:80" || *host.Up != 20 || *host.Down != 200 {
		t.Errorf("host flow %+v", host)
	}
	for _, f := range flows {
		if strings.Contains(f.Destination, "10.70.1.2") || strings.Contains(f.Destination, "192.168.1.1") {
			t.Errorf("a flow shows the client's address: %+v", f)
		}
	}
}

func TestActivityIdentifiesSocketLifetimes(t *testing.T) {
	sockets := []netdiag.TCPSocket{accepted(1, vpnMark, "203.0.113.1:443", "10.0.0.1:54321")}
	w := activityWorker(t, sockets, map[uint32]bool{1: true, 2: true})
	identity := func() string {
		t.Helper()
		flows, ok := w.Activity(t.Context())
		if !ok || len(flows) != 1 || flows[0].Identity == "" {
			t.Fatalf("missing flow identity: %+v", flows)
		}
		return flows[0].Identity
	}
	withoutCookie := identity()
	sockets[0].Remote = netip.MustParseAddrPort("10.0.0.1:54322")
	if identity() == withoutCookie {
		t.Fatal("without a cookie, different peers shared an identity")
	}
	sockets[0].Cookie[0] = 1
	first := identity()
	sockets[0].BytesReceived = u64(999)
	if identity() != first {
		t.Fatal("traffic changed the socket identity")
	}
	sockets[0].Cookie[7] = 2
	if identity() == first {
		t.Fatal("a replacement socket reused the inode and identity")
	}
	sockets[0].Cookie[7] = 0
	sockets[0].Inode = 2
	if identity() == first {
		t.Fatal("a different inode shared the socket identity")
	}
	sockets[0].Inode = 1
	next := w.currentTopology()
	next.Epoch = "e2"
	w.topology.Store(&next)
	if identity() == first {
		t.Fatal("socket identity survived a core restart")
	}
}

func TestLANFlowIdentityTracksTheMeter(t *testing.T) {
	f := ingress.Flow{ID: 1, Network: "udp", Destination: "dns.test:53"}
	first := lanFlow("proxy", f).Identity
	f.Down = 123
	if first == "" || lanFlow("proxy", f).Identity != first || lanFlow("other", f).Identity == first {
		t.Fatal("expected a stable identity within one slot")
	}
	f.ID++
	if lanFlow("proxy", f).Identity == first {
		t.Fatal("a new meter shared the old identity")
	}
}

func TestActivityReportsUnattributedSlotsAndCountsEachSocketOnce(t *testing.T) {
	first := accepted(1, vpnMark, "203.0.113.1:443", "10.0.0.1:54321")
	other := accepted(2, vpnMark+1, "203.0.113.2:443", "10.0.0.2:12345")
	w := activityWorker(t, []netdiag.TCPSocket{first, first, other}, map[uint32]bool{1: true, 2: true})
	flows, ok := w.Activity(t.Context())
	if ok || len(flows) != 1 || flows[0].Slot != "vpn" {
		t.Fatalf("expected just the confirmed slot in a partial sample, got %v %v", flows, ok)
	}
}

// A dump the kernel sent without marks can't name any socket's slot, so it shows none.
func TestActivityWithoutMarksIsUnavailable(t *testing.T) {
	s := accepted(1, 0, "93.184.216.34:443", "10.70.1.2:51000")
	s.Marked = false
	w := activityWorker(t, []netdiag.TCPSocket{s}, map[uint32]bool{1: true})
	if flows, tcp := w.Activity(context.Background()); tcp || len(flows) != 0 {
		t.Errorf("flows %+v, tcp %t", flows, tcp)
	}
}

// A topology published while the read ran may map marks otherwise, or name another start or process,
// so the read is dropped rather than shown on either.
func TestActivityDropsAReadAcrossATopologyChange(t *testing.T) {
	for name, change := range map[string]func(*Topology){
		"slots":  func(t *Topology) { t.Slots = map[uint32]domain.SlotID{vpnMark: "other"} },
		"epoch":  func(t *Topology) { t.Epoch = "e2" },
		"pid":    func(t *Topology) { t.CorePID = 4343 },
		"no map": func(t *Topology) { t.Slots = nil },
	} {
		t.Run(name, func(t *testing.T) {
			w := activityWorker(t, nil, map[uint32]bool{1: true})
			dump := []netdiag.TCPSocket{accepted(1, vpnMark, "93.184.216.34:443", "10.70.1.2:51000")}
			w.activity.dump = func(context.Context, []uint8) ([]netdiag.TCPSocket, error) {
				next := w.currentTopology()
				change(&next)
				w.topology.Store(&next)
				return dump, nil
			}
			if flows, tcp := w.Activity(context.Background()); tcp || len(flows) != 0 {
				t.Errorf("flows %+v, tcp %t", flows, tcp)
			}
		})
	}

	// A pass that publishes the same mapping anew changes nothing a socket is read by.
	w := activityWorker(t, nil, map[uint32]bool{1: true})
	w.activity.dump = func(context.Context, []uint8) ([]netdiag.TCPSocket, error) {
		next := w.currentTopology()
		next.Generation++
		w.topology.Store(&next)
		return []netdiag.TCPSocket{accepted(1, vpnMark, "93.184.216.34:443", "10.70.1.2:51000")}, nil
	}
	if flows, tcp := w.Activity(context.Background()); !tcp || len(flows) != 1 {
		t.Errorf("a republished topology: flows %+v, tcp %t", flows, tcp)
	}
}

// TCP is unavailable with no core, a failed or cancelled read, and a read nothing was published for.
func TestActivityUnavailable(t *testing.T) {
	failed := errors.New("inet_diag: netlink error")
	cases := map[string]func(w *Worker) context.Context{
		"no topology": func(w *Worker) context.Context { w.topology.Store(nil); return context.Background() },
		"no core":     func(w *Worker) context.Context { w.topology.Store(&Topology{Epoch: "e1"}); return context.Background() },
		"dump fails": func(w *Worker) context.Context {
			w.activity.dump = func(context.Context, []uint8) ([]netdiag.TCPSocket, error) { return nil, failed }
			return context.Background()
		},
		"fds fail": func(w *Worker) context.Context {
			w.activity.owned = func(int) (map[uint32]bool, error) { return nil, failed }
			return context.Background()
		},
		"cancelled": func(w *Worker) context.Context {
			ctx, cancel := context.WithCancel(context.Background())
			cancel()
			return ctx
		},
	}
	for name, setup := range cases {
		t.Run(name, func(t *testing.T) {
			w := activityWorker(t, []netdiag.TCPSocket{accepted(1, vpnMark, "93.184.216.34:443", "10.70.1.2:51000")}, map[uint32]bool{1: true})
			if flows, tcp := w.Activity(setup(w)); tcp || len(flows) != 0 {
				t.Errorf("flows %+v, tcp %t", flows, tcp)
			}
		})
	}
}

// A LAN slot's flows are its listener's sessions with their counters, shown whether or not the core's
// sockets could be read.
func TestActivityShowsLANSessionsEvenWithoutTCP(t *testing.T) {
	w := activityWorker(t, nil, nil)
	w.activity.dump = func(context.Context, []uint8) ([]netdiag.TCPSocket, error) { return nil, errors.New("no inet_diag") }
	proxy := &fakeListener{sessions: []ingress.Flow{{Network: "tcp", Destination: "example.com:443", Up: 5, Down: 700}}}
	forward := &fakeListener{sessions: []ingress.Flow{{Network: "udp", Destination: "10.0.0.9:53", Up: 40, Down: 90}}}
	idle := &fakeListener{}
	w.gates.listeners = map[string]listening{
		"lan4": {slot: "proxy", l: proxy},
		"lan5": {slot: "forward", l: forward},
		"lan6": {slot: "idle", l: idle},
	}
	flows, tcp := w.Activity(context.Background())
	if tcp {
		t.Error("a failed dump reads as available")
	}
	slices.SortFunc(flows, func(a, b Flow) int { return strings.Compare(string(a.Slot), string(b.Slot)) })
	want := []Flow{
		{Slot: "forward", Network: "udp", Destination: "10.0.0.9:53", Up: u64(40), Down: u64(90)},
		{Slot: "proxy", Network: "tcp", Destination: "example.com:443", Up: u64(5), Down: u64(700)},
	}
	if !slices.EqualFunc(flows, want, func(a, b Flow) bool {
		return a.Slot == b.Slot && a.Network == b.Network && a.Destination == b.Destination && *a.Up == *b.Up && *a.Down == *b.Down
	}) {
		t.Errorf("flows %+v", flows)
	}

	// The LAN and the core's sockets together, once the dump reads.
	w.activity.dump = func(context.Context, []uint8) ([]netdiag.TCPSocket, error) {
		return []netdiag.TCPSocket{accepted(1, vpnMark, "93.184.216.34:443", "10.70.1.2:51000")}, nil
	}
	w.activity.owned = func(int) (map[uint32]bool, error) { return map[uint32]bool{1: true}, nil }
	if flows, tcp := w.Activity(context.Background()); !tcp || len(flows) != 3 {
		t.Errorf("flows %+v, tcp %t", flows, tcp)
	}
}

// The listeners are asked outside mu, so a listener slow to answer holds no gate write.
func TestActivityAsksListenersOutsideTheGateLock(t *testing.T) {
	w := activityWorker(t, nil, nil)
	asked := make(chan struct{})
	release := make(chan struct{})
	w.gates.listeners = map[string]listening{"lan4": {slot: "proxy", l: &blockingListener{asked: asked, release: release}}}
	done := make(chan struct{})
	go func() {
		defer close(done)
		w.Activity(context.Background())
	}()
	<-asked
	w.gates.holds("lan4") // Takes mu.
	close(release)
	<-done
}

type blockingListener struct {
	fakeListener
	asked, release chan struct{}
}

func (b *blockingListener) Flows() []ingress.Flow {
	close(b.asked)
	<-b.release
	return nil
}

// finish maps each VPN Client or host slot the read shows to its flowMark, and no LAN slot, no slot it
// doesn't show, and nothing while the core isn't running.
func TestFinishPublishesTheSlotsOfEachMark(t *testing.T) {
	w, err := Open(Options{DataDir: t.TempDir(), RunDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	unshown := domain.Allocation{Ordinal: 4, TPROXYPort: 61004, Ingress: domain.Ingress{Kind: domain.IngressVPNClient}}
	lan := lanSlot("lan", 5, 1080, "")
	plan := Plan{generation: 1, slots: []SlotTarget{
		{Slot: domain.Slot{ID: "vpn", Allocation: vpnAllocation}},
		{Slot: domain.Slot{ID: "host", Allocation: domain.HostAllocation()}},
		{Slot: domain.Slot{ID: "unshown", Allocation: unshown}},
		{Slot: lan},
	}}
	core := coreObservation{Running: true, Epoch: "e1", PID: 4242, Applied: map[domain.SlotID]slotShown{"vpn": {}, "host": {}, "lan": {}}}
	report := w.finish(Report{}, plan, corePlan{}, nil, core, kernelObs{}, &view{read: &core}, nil, false)
	want := map[uint32]domain.SlotID{vpnMark: "vpn", hostFlowMark: "host"}
	if got := report.Topology.Slots; len(got) != len(want) || got[vpnMark] != "vpn" || got[hostFlowMark] != "host" {
		t.Errorf("slots %v, want %v", got, want)
	}
	if got := w.currentTopology().Slots; len(got) != len(want) {
		t.Errorf("published slots %v", got)
	}

	stopped := coreObservation{Epoch: "e1", Applied: core.Applied}
	if got := w.finish(Report{}, plan, corePlan{}, nil, stopped, kernelObs{}, &view{read: &stopped}, nil, false).Topology.Slots; got != nil {
		t.Errorf("a stopped core maps %v", got)
	}
}
