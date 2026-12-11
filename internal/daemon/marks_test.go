package daemon

import (
	"net/netip"
	"testing"
	"time"

	"sidegate/internal/domain"
	"sidegate/internal/netdiag"
)

// A core socket is its server's by its mark alone: two servers behind one address, and one the core
// reaches by a hostname, are each told apart, and a socket of no server's mark is no one's.
func TestASocketIsItsServersByItsMark(t *testing.T) {
	s := testLoop(t)
	s.now = func() time.Time { return t0 }
	shared := netip.MustParseAddrPort("198.51.100.1:443")
	named := netip.MustParseAddrPort("203.0.113.9:443") // Wherever the core resolved its hostname to.
	unacked, stalled, fine := uint32(1), stallAfter, time.Duration(0)
	sock := func(inode, mark uint32, remote netip.AddrPort, quiet *time.Duration) netdiag.TCPSocket {
		return netdiag.TCPSocket{Remote: remote, Inode: inode, Mark: mark, Unacked: &unacked, LastAckRecv: quiet}
	}
	feed, pasted, hostname := ref("feed"), ref("pasted"), ref("hostname")
	s.plan.Topology.CorePID, s.plan.Topology.Epoch = 1, "e1"
	s.plan.Topology.Marks = map[uint32]domain.ServerRef{0x8001: feed, 0xc002: pasted, 0x8003: hostname}
	s.socketsOf = func(int) (map[uint32]bool, error) {
		return map[uint32]bool{1: true, 2: true, 3: true, 4: true, 5: true}, nil
	}
	s.dump = func([]uint8) ([]netdiag.TCPSocket, error) {
		return []netdiag.TCPSocket{
			sock(1, 0x8001, shared, &stalled),
			sock(2, 0xc002, shared, &fine),
			sock(3, 0x8003, named, &stalled),
			sock(4, 0x8009, shared, &stalled), // A mark no server of the plan has, as a drained one's.
			sock(5, 0, shared, &stalled),      // The core's own, unmarked.
		}, nil
	}
	got := map[domain.ServerRef]bool{}
	for _, sig := range s.sampleSockets() {
		if !sig.AttributionCertain || sig.Verdict != domain.Failed {
			t.Errorf("suspicion %+v", sig)
		}
		got[sig.Server] = true
	}
	if len(got) != 2 || !got[feed] || !got[hostname] {
		t.Fatalf("suspected %v, want the feed server and the one by hostname", got)
	}
	if w := s.passive[pasted]; w == nil || w.stalled {
		t.Fatalf("the pasted server beside the stalled one at its address reads %+v", w)
	}
}
