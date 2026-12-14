package netdiag

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"syscall"
	"testing"
	"testing/synctest"
	"time"
)

// Exercise the real operation boundaries without requiring privileges or a
// Linux host. These tests use a fake SOCK_DESTROY descriptor.
type testDiag struct {
	*Diag
	opened, closed, destroys int
	destroyDelay             time.Duration
	openErr, destroyErr      error
	probeErr                 error
	probes                   []TCPSocket
	attempts                 []TCPSocket
	destroy                  func(TCPSocket) error
	dumpErr                  map[uint8]error
	sockets                  []TCPSocket
	log                      []string
}

func fakeDiag() *testDiag {
	f := &testDiag{dumpErr: map[uint8]error{}}
	f.Diag = New(func(format string, args ...any) { f.log = append(f.log, fmt.Sprintf(format, args...)) })
	f.open = func() (diagSocket, error) {
		f.opened++
		return f, f.openErr
	}
	f.owned = func(context.Context, int) (map[uint32]bool, error) { return map[uint32]bool{1: true, 2: true}, nil }
	return f
}

func (f *testDiag) close() { f.closed++ }
func (f *testDiag) dumpSockets(ctx context.Context, family, ext uint8, states uint32) ([]TCPSocket, error) {
	if _, ok := ctx.Deadline(); !ok {
		panic("unbounded dump")
	}
	return f.sockets, f.dumpErr[family]
}
func (f *testDiag) destroySocket(s TCPSocket) error {
	if s.Local.IsValid() && s.Local.Port() == 0 {
		f.probes = append(f.probes, s)
		return f.probeErr
	}
	f.attempts = append(f.attempts, s)
	f.destroys++
	time.Sleep(f.destroyDelay)
	if f.destroy != nil {
		return f.destroy(s)
	}
	return f.destroyErr
}

func errnoData(e syscall.Errno) []byte {
	return binary.NativeEndian.AppendUint32(nil, uint32(-int32(e)))
}

func TestMissingDiagProtocolStopsAllTCPCalls(t *testing.T) {
	f := fakeDiag()
	f.openErr = fmt.Errorf("socket: %w", syscall.EPROTONOSUPPORT)
	families := []uint8{AFInet, AFInet6}
	_, first := f.DumpTCP(families)
	_, live := f.DumpLiveTCP(t.Context(), []uint8{AFInet6})
	_, closeErr := f.CloseFlows(t.Context(), 7, 5)
	for _, err := range []error{first, live, closeErr} {
		if !errors.Is(err, ErrUnsupported) || !errors.Is(err, syscall.EPROTONOSUPPORT) {
			t.Errorf("lost protocol errno: %v", err)
		}
	}
	if caps := f.Capabilities(); caps != (Capabilities{TCPDump4: Unsupported, TCPDump6: Unsupported}) ||
		f.opened != 1 || len(f.log) != 2 {
		t.Fatalf("caps %+v, opens %d, log %v", caps, f.opened, f.log)
	}
	if fresh := fakeDiag().Capabilities(); fresh != (Capabilities{}) {
		t.Fatalf("new daemon inherited %+v", fresh)
	}
}

func TestMissingFamilyIsSpecificToDispatch(t *testing.T) {
	for _, missing := range []uint8{AFInet, AFInet6} {
		f := fakeDiag()
		f.dumpErr[missing] = dumpStatus(nlmsgError, 0, errnoData(syscall.ENOENT))
		f.sockets = []TCPSocket{{Inode: 1, Mark: 5, Marked: true}}
		families := []uint8{AFInet, AFInet6}
		for range 3 {
			got, err := f.DumpLiveTCP(t.Context(), families)
			if got != nil || !errors.Is(err, syscall.ENOENT) || !errors.Is(err, ErrUnsupported) {
				t.Fatalf("partial dump %v, error %v", got, err)
			}
		}
		if _, err := f.DumpTCP(families); !errors.Is(err, ErrUnsupported) || f.opened != 1 || f.closed != 1 || len(f.log) != 1 {
			t.Fatalf("signals retried a doomed dump: opened %d closed %d log %v err %v", f.opened, f.closed, f.log, err)
		}
		if missing == AFInet6 {
			if n, err := f.CloseFlows(t.Context(), 7, 5); n != 1 || err != nil || f.Capabilities() != (Capabilities{
				TCPDump4: Available, TCPDump6: Unsupported, SocketMarks: Available, TCPDestroy4: Available,
			}) {
				t.Fatalf("IPv6 disabled IPv4 close: n=%d err=%v caps=%+v", n, err, f.Capabilities())
			}
		} else {
			if _, err := f.CloseFlows(t.Context(), 7, 5); !errors.Is(err, ErrUnsupported) || f.opened != 1 {
				t.Fatalf("repeated IPv4 dump: %v", err)
			}
			if _, err := f.DumpTCP([]uint8{AFInet6}); err != nil || f.Capabilities().TCPDump6 != Available {
				t.Fatalf("IPv4 disabled IPv6: %v", err)
			}
		}
	}
}

func TestInconclusiveDumpsNeverDisableDiagnostics(t *testing.T) {
	for _, failure := range []error{
		syscall.EAGAIN, syscall.ETIMEDOUT, context.DeadlineExceeded, syscall.EINTR,
		dumpStatus(nlmsgDone, dumpInterrupted, nil), dumpStatus(nlmsgDone, 0, errnoData(syscall.EOPNOTSUPP)),
		dumpStatus(nlmsgOverrun, 0, nil), dumpStatus(20, dumpInterrupted, nil),
		dumpStatus(nlmsgDone, 0, []byte{1}), dumpStatus(nlmsgError, 0, []byte{1}),
	} {
		f := fakeDiag()
		f.dumpErr[AFInet] = failure
		f.sockets = []TCPSocket{{Inode: 1, Mark: 5, Marked: true}}
		if _, err := f.CloseFlows(t.Context(), 7, 5); err == nil || !errors.Is(err, failure) || f.destroys != 0 || f.Capabilities() != (Capabilities{}) {
			t.Fatalf("failure=%v, err=%v, caps=%+v, destroys=%d", failure, err, f.Capabilities(), f.destroys)
		}
		f.dumpErr[AFInet] = nil
		if n, err := f.CloseFlows(t.Context(), 7, 5); n != 1 || err != nil || f.opened != 2 || len(f.log) != 0 {
			t.Fatalf("no recovery after %v: %v %+v", failure, err, f.Capabilities())
		}
	}
	for _, data := range [][]byte{nil, errnoData(0)} {
		if err := dumpStatus(nlmsgDone, 0, data); err != nil {
			t.Fatalf("clean completion rejected: %v", err)
		}
	}
}

func TestSocketMarksRequireEvidence(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := fakeDiag()
		if _, err := f.CloseFlows(t.Context(), 7, 5); err != nil || f.Capabilities() != (Capabilities{TCPDump4: Available}) {
			t.Fatalf("empty dump: %v %+v", err, f.Capabilities())
		}
		f.sockets = []TCPSocket{{Inode: 1}}
		if _, err := f.CloseFlows(t.Context(), 7, 5); !errors.Is(err, syscall.EACCES) || f.Capabilities().SocketMarks != Denied {
			t.Fatalf("missing mark: %v %+v", err, f.Capabilities())
		}
		f.sockets[0].Marked = true // An explicit zero is a mark, too.
		if _, err := f.DumpTCP([]uint8{AFInet}); err == nil || f.opened != 2 {
			t.Fatal("ignored mark cooldown")
		}
		time.Sleep(time.Minute)
		if _, err := f.DumpTCP([]uint8{AFInet}); err != nil || f.Capabilities().SocketMarks != Available || f.destroys != 0 {
			t.Fatalf("mark recovery: %v %+v", err, f.Capabilities())
		}
	})
}

func TestUnsupportedDestroyStopsAtFirstRefusalAndLeavesDumpsAvailable(t *testing.T) {
	for _, errno := range []syscall.Errno{syscall.EPROTONOSUPPORT, syscall.EOPNOTSUPP} {
		f := fakeDiag()
		f.sockets = []TCPSocket{{Inode: 1, Mark: 5, Marked: true}, {Inode: 2, Mark: 5, Marked: true}}
		f.destroyErr = fmt.Errorf("destroy: %w", errno)
		f.probeErr = errno
		for range 3 {
			if n, err := f.CloseFlows(t.Context(), 7, 5); n != 0 || !errors.Is(err, ErrUnsupported) || !errors.Is(err, errno) {
				t.Fatalf("closed %d, error %v", n, err)
			}
		}
		if len(f.probes) != 1 || f.destroys != 1 || f.opened != 1 || f.Capabilities().TCPDestroy4 != Unsupported || len(f.log) != 1 {
			t.Fatalf("opened=%d destroys=%d log=%v caps=%+v", f.opened, f.destroys, f.log, f.Capabilities())
		}
		if sockets, err := f.DumpTCP([]uint8{AFInet}); len(sockets) != 2 || err != nil {
			t.Fatalf("destroy disabled dumps: %v", err)
		}
	}
}

func TestOneDeadlineBoundsTheWholeDestroyBatch(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := fakeDiag()
		f.sockets = []TCPSocket{{Inode: 1, Mark: 5, Marked: true}, {Inode: 2, Mark: 5, Marked: true}}
		f.destroyDelay = dumpBound + time.Millisecond
		n, err := f.CloseFlows(t.Context(), 7, 5)
		if n != 1 || !errors.Is(err, context.DeadlineExceeded) || f.destroys != 1 || f.closed != 1 {
			t.Fatalf("closed %d, attempts %d, sockets released %d, error %v", n, f.destroys, f.closed, err)
		}
	})
}

func TestDestroyIsInconclusiveOnRaceOrTimeout(t *testing.T) {
	for _, failure := range []error{syscall.ENOENT, syscall.EAGAIN, context.DeadlineExceeded} {
		f := fakeDiag()
		f.sockets = []TCPSocket{{Inode: 1, Mark: 5, Marked: true}}
		f.destroyErr = failure
		if n, err := f.CloseFlows(t.Context(), 7, 5); n != 0 || (err == nil) != (failure == syscall.ENOENT) || f.Capabilities().TCPDestroy4 != Unknown {
			t.Fatalf("%v: closed %d, error %v, caps %+v", failure, n, err, f.Capabilities())
		}
		f.destroyErr = nil
		if n, err := f.CloseFlows(t.Context(), 7, 5); n != 1 || err != nil || f.Capabilities().TCPDestroy4 != Available {
			t.Fatalf("retry: closed %d, error %v, caps %+v", n, err, f.Capabilities())
		}
	}
}

// C41: keep trying after an individual failure, and ignore sockets that
// closed on their own after the dump.
func TestACloseDestroysEverySocketPastAFailure(t *testing.T) {
	sockets := []TCPSocket{{Inode: 1}, {Inode: 2}, {Inode: 3}, {Inode: 4}}
	fail := map[uint32]error{1: syscall.EIO, 2: syscall.ENOENT, 4: syscall.EPERM}
	var tried []uint32
	f := fakeDiag()
	f.destroy = func(s TCPSocket) error {
		tried = append(tried, s.Inode)
		return fail[s.Inode]
	}
	closed, err := f.destroyEach(t.Context(), f, sockets, nil)
	if !slices.Equal(tried, []uint32{1, 2, 3, 4}) || closed != 1 ||
		!errors.Is(err, syscall.EIO) || !errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.ENOENT) {
		t.Fatalf("tried %v closed %d error %v", tried, closed, err)
	}
}

func TestPermissionCooldownAndRecovery(t *testing.T) {
	for _, errno := range []syscall.Errno{syscall.EPERM, syscall.EACCES} {
		synctest.Test(t, func(t *testing.T) {
			f := fakeDiag()
			f.sockets = []TCPSocket{{Inode: 1, Mark: 5, Marked: true}}
			f.dumpErr[AFInet] = dumpStatus(nlmsgError, 0, errnoData(errno))
			for range 2 {
				for range 12 {
					if _, err := f.CloseFlows(t.Context(), 7, 5); !errors.Is(err, errno) || errors.Is(err, ErrUnsupported) {
						t.Fatalf("lost denial: %v", err)
					}
					time.Sleep(5 * time.Second)
				}
			}
			if f.opened != 2 || f.Capabilities().TCPDump4 != Denied || len(f.log) != 1 {
				t.Fatalf("opened %d caps %+v log %v", f.opened, f.Capabilities(), f.log)
			}
			f.dumpErr[AFInet] = nil
			f.destroyErr = errno
			for range 3 {
				if _, err := f.CloseFlows(t.Context(), 7, 5); !errors.Is(err, errno) {
					t.Fatalf("destroy: %v", err)
				}
			}
			if f.Capabilities().TCPDump4 != Available || f.Capabilities().TCPDestroy4 != Denied || f.destroys != 1 || len(f.log) != 3 {
				t.Fatalf("destroys %d caps %+v log %v", f.destroys, f.Capabilities(), f.log)
			}
			time.Sleep(time.Minute)
			f.destroyErr = nil
			if n, err := f.CloseFlows(t.Context(), 7, 5); n != 1 || err != nil || f.Capabilities().TCPDestroy4 != Available ||
				len(f.log) != 4 || !strings.Contains(f.log[3], "available again") {
				t.Fatalf("recovery: %v, %+v log %v", err, f.Capabilities(), f.log)
			}
		})
	}
}

func TestPermanentFailureSurvivesLateConcurrentResults(t *testing.T) {
	f := fakeDiag()
	var wg sync.WaitGroup
	for range 16 {
		wg.Go(func() {
			f.record(tcpDump4, syscall.EPROTONOSUPPORT)
			f.record(tcpDump4, nil)
			f.record(tcpDump4, syscall.EPERM)
			caps := f.Capabilities()
			if caps.TCPDump4 != Unsupported || !errors.Is(f.blocked(tcpDump4), ErrUnsupported) {
				t.Errorf("late result replaced permanent failure: %+v", caps)
			}
		})
	}
	wg.Wait()
	if len(f.log) != 1 {
		t.Fatalf("logged %v", f.log)
	}
}
