package ingress

import (
	"errors"
	"net"
	"syscall"
	"testing"

	"golang.org/x/sys/unix"
)

func TestSmartDNSTransparentSocket(t *testing.T) {
	const mark = 0x173
	cfg := net.ListenConfig{Control: bindTransparent("lo", mark)}
	ln, err := cfg.Listen(t.Context(), "tcp4", "127.0.0.1:0")
	if errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.EACCES) {
		t.Skip("transparent socket requires network capabilities")
	}
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	client := dialTCP(t, ln.Addr().String())
	defer client.Close()
	peer, err := ln.Accept()
	if err != nil {
		t.Fatal(err)
	}
	defer peer.Close()
	for _, sock := range []syscall.Conn{ln.(*net.TCPListener), peer.(*net.TCPConn)} {
		raw, err := sock.SyscallConn()
		if err != nil {
			t.Fatal(err)
		}
		if err := raw.Control(func(fd uintptr) {
			if got, err := unix.GetsockoptString(int(fd), unix.SOL_SOCKET, unix.SO_BINDTODEVICE); err != nil || got != "lo" {
				t.Errorf("%T bound to %q: %v", sock, got, err)
			}
			if got, err := unix.GetsockoptInt(int(fd), unix.SOL_IP, unix.IP_TRANSPARENT); err != nil || got != 1 {
				t.Errorf("%T transparent %d: %v", sock, got, err)
			}
			if got, err := unix.GetsockoptInt(int(fd), unix.SOL_SOCKET, unix.SO_MARK); err != nil || got != mark {
				t.Errorf("%T mark %#x: %v", sock, got, err)
			}
			if sock == peer.(*net.TCPConn) {
				if got, err := unix.GetsockoptInt(int(fd), unix.SOL_SOCKET, unix.SO_KEEPALIVE); err != nil || got != 1 {
					t.Errorf("accepted socket keepalive %d: %v", got, err)
				}
			}
		}); err != nil {
			t.Fatal(err)
		}
	}
}
