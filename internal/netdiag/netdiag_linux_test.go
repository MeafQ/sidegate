package netdiag

import (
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
