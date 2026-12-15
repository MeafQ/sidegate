package ingress

import (
	"errors"
	"net"
	"net/netip"
	"syscall"

	"golang.org/x/net/ipv4"
)

func (l *Listener) serveForward(c net.Conn) {
	up, err := l.dialTCP(l.target, c)
	if err != nil {
		return
	}
	defer l.release(up)
	pipe(c, c, up, l.h.lim.tcpIdle)
}

func deliverForward(f *udpFlow, payload []byte) {
	b := f.owner.bridge
	var oob []byte
	if b.udp.LocalAddr().(*net.UDPAddr).IP.IsUnspecified() {
		oob = (&ipv4.ControlMessage{Src: net.IP(f.localDst.AsSlice()), IfIndex: b.link.index}).Marshal()
	}
	b.udp.WriteMsgUDPAddrPort(payload, oob, f.peer)
}

// A client can contact several gateway addresses from the same UDP port.
func (l *Listener) forwardUDP(b *bridgeBind) {
	buf := make([]byte, 64<<10)
	oob := ipv4.NewControlMessage(ipv4.FlagDst | ipv4.FlagInterface)
	local := b.udp.LocalAddr().(*net.UDPAddr).AddrPort().Addr().Unmap()
	for {
		n, oobn, flags, from, err := b.udp.ReadMsgUDPAddrPort(buf, oob)
		if err != nil {
			if b.ctx.Err() != nil {
				return
			}
			if transient(err) || errors.Is(err, syscall.ECONNREFUSED) {
				continue
			}
			b.failed.CompareAndSwap(nil, &err)
			return
		}
		from = netip.AddrPortFrom(from.Addr().Unmap(), from.Port())
		if !b.permitIP(from.Addr()) || flags&(syscall.MSG_CTRUNC|syscall.MSG_TRUNC) != 0 {
			continue
		}
		dst := local
		if local.IsUnspecified() {
			var cm ipv4.ControlMessage
			if cm.Parse(oob[:oobn]) != nil || cm.IfIndex != b.link.index || cm.Dst.To4() == nil {
				continue
			}
			dst = netip.AddrFrom4([4]byte(cm.Dst.To4()))
			if !b.ownsAddr(dst) {
				continue
			}
		}
		key := udpKey{bridge: b, peer: from, localDst: dst, target: l.target}
		l.flows.send(key, nil, buf[:n])
	}
}
