package netdiag

import (
	"context"
	"errors"
	"net/netip"
	"syscall"
	"testing"
	"time"
)

func TestABoundedDumpWaitsOnlyWhileItsContextAllows(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	for _, err := range []error{syscall.EAGAIN, syscall.EINTR} {
		if got := retryDump(ctx, err); got != nil {
			t.Errorf("%v ended a live dump: %v", err, got)
		}
	}
	if got := retryDump(ctx, syscall.ENOBUFS); !errors.Is(got, syscall.ENOBUFS) {
		t.Errorf("an overrun was retried: %v", got)
	}
	cancel()
	if got := retryDump(ctx, syscall.EAGAIN); !errors.Is(got, context.Canceled) {
		t.Errorf("a cancelled dump waited on: %v", got)
	}
	if _, err := DumpLiveTCP(ctx, []uint8{AFInet}); !errors.Is(err, context.Canceled) {
		t.Errorf("a cancelled dump ran: %v", err)
	}
}

// Cancel just after the send, so even an immediately readable dump must
// observe cancellation on the successful receive path.
type cancelOnRead struct {
	context.Context
	checks int
}

func (c *cancelOnRead) Err() error {
	c.checks++
	if c.checks > 1 {
		return context.Canceled
	}
	return nil
}

func testDiagSocket(t *testing.T) diagSocket {
	t.Helper()
	fd, err := openDiag()
	if unsupported(err) || errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.EACCES) {
		t.Skipf("no NETLINK_SOCK_DIAG access: %v", err)
	}
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(fd.close)
	return fd
}

func TestANetlinkReplyDoesNotOverrideCancellation(t *testing.T) {
	fd := testDiagSocket(t)
	ctx := &cancelOnRead{Context: t.Context()}
	if _, err := fd.dumpSockets(ctx, AFInet, 0, 1<<tcpEstablished); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled dump returned %v", err)
	}
}

func TestReadOnlyTCPDump(t *testing.T) {
	fd := testDiagSocket(t)
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	if _, err := fd.dumpSockets(ctx, AFInet, 1<<(attrTCPInfo-1), 1<<tcpEstablished); err != nil {
		if unsupported(err) || errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.EACCES) {
			t.Skipf("no TCP dump access: %v", err)
		}
		t.Fatal(err)
	}
}

// Ask for an absent documentation-network tuple. A privileged reader normally
// sees ENOENT, an unprivileged one gets the kernel's permission error.
func TestReadOnlyConntrackReply(t *testing.T) {
	c := newConntrack()
	defer c.close()
	nat := netip.MustParseAddrPort("192.0.2.1:49153")
	req, _ := conntrackRequest("tcp", nat, netip.MustParseAddrPort("203.0.113.20:443"), 1)
	b, err := c.exchange(req[:])
	if err == nil {
		_, err = conntrackSource(b, 1, nat.Addr())
	}
	if unsupported(err) || errors.Is(err, syscall.EINVAL) {
		t.Skipf("no conntrack GET: %v", err)
	}
	if err != nil && !errors.Is(err, syscall.ENOENT) && !errors.Is(err, syscall.EPERM) && !errors.Is(err, syscall.EACCES) {
		t.Fatal(err)
	}
	t.Logf("conntrack GET: %v", err)
}

func TestNonMatchingDestroyProbe(t *testing.T) {
	fd := testDiagSocket(t)
	err := probeDestroy4(fd)
	if unsupported(err) || errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.EACCES) {
		t.Skipf("no TCP destroy access: %v", err)
	}
	if !errors.Is(err, syscall.ENOENT) {
		t.Fatalf("SOCK_DESTROY probe: %v, want ENOENT", err)
	}
	t.Log("SOCK_DESTROY 127.0.0.1:0 -> 127.0.0.1:0, cookie zero: ENOENT")
}
