package netdiag

import (
	"context"
	"errors"
	"slices"
	"syscall"
	"testing"
)

// C41: a close tries SOCK_DESTROY on every socket it picked, past any that fails, and answers every
// failure but a socket that already closed.
func TestACloseDestroysEverySocketPastAFailure(t *testing.T) {
	sockets := []TCPSocket{{Inode: 1}, {Inode: 2}, {Inode: 3}, {Inode: 4}}
	fail := map[uint32]error{1: syscall.EOPNOTSUPP, 2: syscall.ENOENT, 4: syscall.EPERM}
	var tried []uint32
	closed, err := destroyEach(sockets, func(s TCPSocket) error {
		tried = append(tried, s.Inode)
		return fail[s.Inode]
	})
	if !slices.Equal(tried, []uint32{1, 2, 3, 4}) {
		t.Fatalf("tried %v, want every socket", tried)
	}
	if closed != 1 {
		t.Errorf("closed %d, want the one that answered", closed)
	}
	if !errors.Is(err, syscall.EOPNOTSUPP) || !errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.ENOENT) {
		t.Errorf("error %v, want both failures and not the socket that closed on its own", err)
	}
	if closed, err := destroyEach(sockets, func(TCPSocket) error { return nil }); closed != 4 || err != nil {
		t.Errorf("a clean close: %d, %v", closed, err)
	}
}

// A bounded dump tries a send or receive again only while its context allows, and only after a timeout
// or an interrupt; an unbounded one, DumpTCP's and a close's, fails at once as it always has.
func TestABoundedDumpWaitsOnlyWhileItsContextAllows(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	bounded := dumpLimits{wait: ctx.Err}
	for _, err := range []error{syscall.EAGAIN, syscall.EINTR} {
		if got := bounded.retry(err); got != nil {
			t.Errorf("%v ended a live dump: %v", err, got)
		}
		if got := (dumpLimits{}).retry(err); !errors.Is(got, err) {
			t.Errorf("an unbounded dump retried %v", err)
		}
	}
	if got := bounded.retry(syscall.ENOBUFS); !errors.Is(got, syscall.ENOBUFS) {
		t.Errorf("an overrun was retried: %v", got)
	}
	cancel()
	if got := bounded.retry(syscall.EAGAIN); !errors.Is(got, context.Canceled) {
		t.Errorf("a cancelled dump waited on: %v", got)
	}
	if _, err := DumpLiveTCP(ctx, []uint8{AFInet}); !errors.Is(err, context.Canceled) {
		t.Errorf("a cancelled dump ran: %v", err)
	}
}

// Even a small, immediately readable dump must observe cancellation on the
// successful receive path, without having to wait for a socket timeout.
func TestANetlinkReplyDoesNotOverrideCancellation(t *testing.T) {
	fd, err := openDiag()
	if err != nil {
		t.Fatal(err)
	}
	defer syscall.Close(fd)
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := dumpFamilies(fd, []uint8{AFInet}, dumpLimits{wait: ctx.Err}); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled dump returned %v", err)
	}
}
