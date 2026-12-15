package ingress

import (
	"errors"
	"net"
	"net/netip"
	"syscall"
)

func (l *Listener) serveForward(c net.Conn) {
	up, err := l.dialTCP(l.target, c)
	if err != nil {
		return
	}
	defer l.release(up)
	pipe(c, c, up, l.h.lim.tcpIdle)
}

// forwardUDP keeps one upstream flow per allowed peer; replies leave from the listening socket.
func (l *Listener) forwardUDP() {
	buf := make([]byte, 64<<10)
	for {
		n, from, err := l.udp.ReadFromUDPAddrPort(buf)
		if err != nil {
			if l.ctx.Err() != nil {
				return
			}
			if transient(err) || errors.Is(err, syscall.ECONNREFUSED) {
				continue
			}
			l.failed.CompareAndSwap(nil, &err)
			return
		}
		from = netip.AddrPortFrom(from.Addr().Unmap(), from.Port())
		if !l.permitIP(from.Addr()) {
			continue
		}
		l.flows.send(from.String(), l.target, from, nil, buf[:n])
	}
}
