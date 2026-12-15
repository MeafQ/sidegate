package smartdns

import (
	"syscall"

	"golang.org/x/net/ipv4"
	"golang.org/x/net/ipv6"
)

func packetInfoBuffer() []byte {
	// IPV6_PKTINFO is large enough for either family.
	return ipv6.NewControlMessage(ipv6.FlagDst | ipv6.FlagInterface)
}

// REDIRECT tracks the post-NAT destination, which may differ from the
// bridge's preferred source. Marshal a separate message for each worker.
func replyPacketInfo(oob []byte, flags int, is4 bool) ([]byte, bool) {
	if flags&syscall.MSG_CTRUNC != 0 {
		return nil, false
	}
	if is4 {
		var cm ipv4.ControlMessage
		if cm.Parse(oob) != nil || cm.Dst == nil || cm.IfIndex == 0 {
			return nil, false
		}
		cm.Src = cm.Dst
		return cm.Marshal(), true
	}
	var cm ipv6.ControlMessage
	if cm.Parse(oob) != nil || cm.Dst == nil || cm.IfIndex == 0 {
		return nil, false
	}
	cm.Src = cm.Dst
	return cm.Marshal(), true
}
