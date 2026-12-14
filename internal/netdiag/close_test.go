package netdiag

import (
	"context"
	"encoding/binary"
	"errors"
	"net/netip"
	"slices"
	"sync"
	"syscall"
	"testing"
	"testing/synctest"
	"time"
)

func TestProbeTCPDestroy(t *testing.T) {
	for _, tc := range []struct {
		err     error
		state   Availability
		allowed bool
	}{
		{syscall.ENOENT, Unknown, true},
		{syscall.EAGAIN, Unknown, true},
		{syscall.EOPNOTSUPP, Unsupported, false},
		{syscall.EPROTONOSUPPORT, Unsupported, false},
		{syscall.EPERM, Denied, false},
		{syscall.EACCES, Denied, false},
	} {
		t.Run(tc.err.Error(), func(t *testing.T) {
			f := fakeDiag()
			f.probeErr = tc.err
			var wg sync.WaitGroup
			for range 10 {
				wg.Go(func() {
					if got := f.ProbeTCPDestroy(); got != tc.allowed {
						t.Errorf("allowed=%t", got)
					}
				})
			}
			wg.Wait()
			if f.Capabilities() != (Capabilities{TCPDestroy4: tc.state}) || f.opened != 1 || f.closed != 1 || f.destroys != 0 || len(f.probes) != 1 {
				t.Fatalf("caps=%+v opens=%d closes=%d destroys=%d probes=%d", f.Capabilities(), f.opened, f.closed, f.destroys, len(f.probes))
			}
			end := netip.MustParseAddrPort("127.0.0.1:0")
			want := TCPSocket{Local: end, Remote: end, id: [48]byte{4: 127, 7: 1, 20: 127, 23: 1}}
			if f.probes[0] != want {
				t.Fatalf("probe %v -> %v, id=%x", f.probes[0].Local, f.probes[0].Remote, f.probes[0].id)
			}
		})
	}
	for _, feature := range []feature{tcpDump4, tcpDestroy4} {
		for _, err := range []error{syscall.EPERM, syscall.EOPNOTSUPP} {
			f := fakeDiag()
			f.record(feature, err)
			if f.ProbeTCPDestroy() || f.opened != 0 {
				t.Fatalf("probed despite %v: %v", feature, err)
			}
		}
	}
	f := fakeDiag()
	f.record(tcpDestroy4, nil)
	if !f.ProbeTCPDestroy() || f.opened != 0 {
		t.Fatal("probed after a successful destroy")
	}
}

func TestDestroyProbeDenialExpires(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := fakeDiag()
		f.probeErr = syscall.EPERM
		if f.ProbeTCPDestroy() {
			t.Fatal("denied")
		}
		time.Sleep(time.Minute - time.Second)
		if f.ProbeTCPDestroy() {
			t.Fatal("ignored cooldown")
		}
		time.Sleep(time.Second)
		if !f.ProbeTCPDestroy() {
			t.Fatal("permission failure was permanent")
		}
	})
}

func TestTimeWaitDoesNotPoisonDestroy(t *testing.T) {
	f := fakeDiag()
	f.probeErr = syscall.ENOENT
	f.sockets = []TCPSocket{{Inode: 1, Mark: 5, Marked: true}, {Inode: 2, Mark: 5, Marked: true}}
	f.destroy = func(s TCPSocket) error {
		if s.Inode == 1 {
			return syscall.EOPNOTSUPP
		}
		return nil
	}
	for range 2 {
		n, err := f.CloseFlows(t.Context(), 7, 5)
		if n != 1 || err != nil || f.Capabilities().TCPDestroy4 != Available {
			t.Fatalf("closed=%d err=%v caps=%+v", n, err, f.Capabilities())
		}
	}
	if f.destroys != 4 || len(f.probes) != 2 || len(f.log) != 0 {
		t.Fatalf("attempts=%d probes=%d log=%v", f.destroys, len(f.probes), f.log)
	}
	f.probeErr = syscall.EAGAIN
	if _, err := f.CloseFlows(t.Context(), 7, 5); !errors.Is(err, syscall.EAGAIN) || f.destroys != 5 || !f.ProbeTCPDestroy() {
		t.Fatalf("lost probe ACK: %v, %+v", err, f.Capabilities())
	}
}

type lookupFunc func([]byte) ([]byte, error)

func (lookupFunc) close()                                 {}
func (fn lookupFunc) exchange(req []byte) ([]byte, error) { return fn(req) }

func clientSocket() TCPSocket {
	s := TCPSocket{Inode: 1, Mark: 5, Marked: true, Cookie: [8]byte{1, 2, 3, 4, 5, 6, 7, 8},
		Local: netip.MustParseAddrPort("203.0.113.20:443"), Remote: netip.MustParseAddrPort("10.70.7.2:49153")}
	copy(s.id[40:], s.Cookie[:])
	return s
}

func TestCloseClientFlows(t *testing.T) {
	s := clientSocket()
	client := netip.MustParseAddr("192.168.1.10")
	for _, tc := range []struct {
		name                     string
		change                   func(*TCPSocket)
		lookupErr                syscall.Errno
		destroyErr, probeErr     error
		queries, closed, skipped int
	}{
		{name: "match", queries: 1, closed: 1},
		{name: "raced", queries: 1, closed: 1, destroyErr: syscall.ENOENT},
		{name: "time wait", queries: 1, closed: 1, destroyErr: syscall.EOPNOTSUPP, probeErr: syscall.ENOENT},
		{name: "expired", queries: 1, skipped: 1, lookupErr: syscall.ENOENT},
		{name: "lookup denied", queries: 1, skipped: 1, lookupErr: syscall.EPERM},
		{name: "wrong peer", skipped: 1, change: func(s *TCPSocket) { s.Remote = netip.MustParseAddrPort("10.70.7.1:49153") }},
		{name: "no cookie", skipped: 1, change: func(s *TCPSocket) { s.Cookie = [8]byte{} }},
		{name: "wildcard cookie", skipped: 1, change: func(s *TCPSocket) { s.Cookie = wildcardCookie }},
		{name: "other mark", change: func(s *TCPSocket) { s.Mark++ }},
		{name: "other process", change: func(s *TCPSocket) { s.Inode = 3 }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := fakeDiag()
			f.sockets = []TCPSocket{s}
			if tc.change != nil {
				tc.change(&f.sockets[0])
			}
			ct := &fakeConntrack{replyErr: tc.lookupErr}
			f.ct = lookupFunc(func(req []byte) ([]byte, error) {
				want, _ := conntrackRequest("tcp", s.Remote, s.Local, 1)
				if !slices.Equal(req, want[:]) {
					t.Fatalf("reply tuple %x", req)
				}
				return ct.exchange(req)
			})
			f.destroyErr, f.probeErr = tc.destroyErr, tc.probeErr
			n, skip, err := f.CloseClientFlows(t.Context(), 7, 5, netip.MustParseAddr("::ffff:10.70.7.2"), client)
			if n != tc.closed || skip != tc.skipped || err != nil || ct.calls != tc.queries || f.destroys != n || n > 0 && f.attempts[0] != s {
				t.Fatalf("closed=%d skipped=%d err=%v queries=%d attempts=%v", n, skip, err, ct.calls, f.attempts)
			}
			if tc.destroyErr != nil && f.Capabilities().TCPDestroy4 != Unknown {
				t.Fatal("race proved permission")
			}
		})
	}
}

func TestCloseClientNeverWidensOrDestroysAfterCancellation(t *testing.T) {
	s := clientSocket()
	client := netip.MustParseAddr("192.168.1.10")
	f := fakeDiag()
	f.sockets = []TCPSocket{s, s, s}
	f.ct = &fakeConntrack{}
	if n, skipped, err := f.CloseClientFlows(t.Context(), 7, 5, s.Remote.Addr(), client.Next()); err != nil || n != 0 || skipped != 0 || f.destroys != 0 {
		t.Fatalf("other client: %d %d %v", n, skipped, err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	f.ct = lookupFunc(func(req []byte) ([]byte, error) {
		cancel()
		b := conntrackReply(binary.NativeEndian.Uint32(req[8:]), client)
		return b[:], nil
	})
	if _, _, err := f.CloseClientFlows(ctx, 7, 5, s.Remote.Addr(), client); !errors.Is(err, context.Canceled) || f.destroys != 0 {
		t.Fatalf("cancelled lookup destroyed %d: %v", f.destroys, err)
	}
	f.ct = &fakeConntrack{}
	f.destroyErr, f.probeErr = syscall.EOPNOTSUPP, syscall.EOPNOTSUPP
	for range 2 {
		if _, _, err := f.CloseClientFlows(t.Context(), 7, 5, s.Remote.Addr(), client); !errors.Is(err, ErrUnsupported) || f.destroys != 1 || len(f.probes) != 1 {
			t.Fatalf("unsupported destroyed %d: %v", f.destroys, err)
		}
	}
}

func TestCloseClientRefreshesOwnershipAndSkipsAmbiguousTuple(t *testing.T) {
	f := fakeDiag()
	s := clientSocket()
	other := s
	other.Inode = 2
	other.Remote = netip.MustParseAddrPort("10.70.7.2:49154")
	f.sockets = []TCPSocket{other, s}
	reads := 0
	f.owned = func(ctx context.Context, pid int) (map[uint32]bool, error) {
		reads++
		if pid != 7 {
			t.Fatal(pid)
		}
		if _, ok := ctx.Deadline(); !ok {
			t.Fatal("unbounded ownership read")
		}
		return map[uint32]bool{1: reads == 1, 2: true}, nil
	}
	client := netip.MustParseAddr("192.168.1.10")
	f.ct = lookupFunc(func(req []byte) ([]byte, error) {
		b := conntrackReply(binary.NativeEndian.Uint32(req[8:]), client)
		if binary.BigEndian.Uint16(req[68:]) == other.Remote.Port() {
			// Duplicate CTA_TUPLE_ORIG invalidates even a matching source.
			bad := append(b[:], b[36:]...)
			binary.NativeEndian.PutUint32(bad, uint32(len(bad)))
			return bad, nil
		}
		return b[:], nil
	})
	for _, want := range []int{1, 0} {
		n, skipped, err := f.CloseClientFlows(t.Context(), 7, 5, s.Remote.Addr(), client)
		if err != nil || n != want || skipped != 1 || !slices.Equal(f.attempts, []TCPSocket{s}) {
			t.Fatalf("closed %d, skipped %d, err %v, attempts %+v", n, skipped, err, f.attempts)
		}
	}
}
