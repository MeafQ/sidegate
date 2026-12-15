package ingress

import (
	"bufio"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/netip"
	"strconv"
	"syscall"
)

const (
	socksVersion = 5

	methodNone     = 0x00
	methodPassword = 0x02
	methodRefused  = 0xff

	cmdConnect   = 1
	cmdAssociate = 3

	atypIPv4   = 1
	atypDomain = 3
	atypIPv6   = 4

	repOK          = 0
	repFailure     = 1
	repNotAllowed  = 2
	repUnreachable = 4
	repRefused     = 5
	repCommand     = 7
	repAddress     = 8
)

func (l *Listener) serveSOCKS(c net.Conn, br *bufio.Reader, r *clientReader) {
	if !l.socksAuth(c, br) {
		return
	}
	var head [3]byte
	if _, err := io.ReadFull(br, head[:]); err != nil || head[0] != socksVersion || head[2] != 0 {
		return
	}
	address, port, rep := readSOCKSAddr(br)
	if rep != repOK {
		writeSOCKS(c, rep, netip.AddrPort{})
		return
	}
	switch head[1] {
	case cmdConnect:
		l.socksConnect(c, br, r, address, port)
	case cmdAssociate:
		if !l.in.UDP {
			writeSOCKS(c, repCommand, netip.AddrPort{})
			return
		}
		l.associate(c, br, r, address, port)
	default:
		writeSOCKS(c, repCommand, netip.AddrPort{})
	}
}

// socksAuth negotiates the method and, when the slot has credentials, checks them (RFC 1929).
func (l *Listener) socksAuth(c net.Conn, br *bufio.Reader) bool {
	var head [2]byte
	if _, err := io.ReadFull(br, head[:]); err != nil || head[1] == 0 {
		return false
	}
	methods := make([]byte, head[1])
	if _, err := io.ReadFull(br, methods); err != nil {
		return false
	}
	want := byte(methodNone)
	if l.user != nil {
		want = methodPassword
	}
	for _, m := range methods {
		if m == want {
			if _, err := c.Write([]byte{socksVersion, want}); err != nil {
				return false
			}
			return want == methodNone || l.socksPassword(c, br)
		}
	}
	c.Write([]byte{socksVersion, methodRefused})
	return false
}

func (l *Listener) socksPassword(c net.Conn, br *bufio.Reader) bool {
	field := func() ([]byte, bool) {
		n, err := br.ReadByte()
		if err != nil || n == 0 {
			return nil, false
		}
		b := make([]byte, n)
		_, err = io.ReadFull(br, b)
		return b, err == nil
	}
	ver, err := br.ReadByte()
	if err != nil || ver != 1 {
		return false
	}
	user, ok := field()
	if !ok {
		return false
	}
	pass, ok := field()
	if !ok {
		return false
	}
	if !l.credentials(user, pass) {
		c.Write([]byte{1, 1})
		return false
	}
	_, err = c.Write([]byte{1, 0})
	return err == nil
}

// readSOCKSAddr reads ATYP, address and port. address is the host; port may be 0.
func readSOCKSAddr(br *bufio.Reader) (string, uint16, byte) {
	atyp, err := br.ReadByte()
	if err != nil {
		return "", 0, repFailure
	}
	var host []byte
	switch atyp {
	case atypIPv4:
		host = make([]byte, 4)
	case atypIPv6:
		host = make([]byte, 16)
	case atypDomain:
		n, err := br.ReadByte()
		if err != nil {
			return "", 0, repFailure
		}
		host = make([]byte, n)
	default:
		return "", 0, repAddress
	}
	var port [2]byte
	if _, err := io.ReadFull(br, host); err != nil {
		return "", 0, repFailure
	}
	if _, err := io.ReadFull(br, port[:]); err != nil {
		return "", 0, repFailure
	}
	h, ok := socksHost(atyp, host)
	if !ok {
		return "", 0, repAddress
	}
	return h, binary.BigEndian.Uint16(port[:]), repOK
}

func socksHost(atyp byte, b []byte) (string, bool) {
	switch atyp {
	case atypIPv4, atypIPv6:
		a, _ := netip.AddrFromSlice(b)
		return a.Unmap().String(), true
	default:
		h := string(b)
		return h, validHost(h)
	}
}

// parseDatagram splits a SOCKS UDP request into its target and payload. hdr is
// the header, which replies from that target carry back.
func parseDatagram(b []byte) (address string, hdr, payload []byte, ok bool) {
	if len(b) < 4 || b[0] != 0 || b[1] != 0 || b[2] != 0 { // Fragments are dropped.
		return "", nil, nil, false
	}
	var n int
	switch b[3] {
	case atypIPv4:
		n = 4
	case atypIPv6:
		n = 16
	case atypDomain:
		if len(b) < 5 {
			return "", nil, nil, false
		}
		n = 1 + int(b[4])
	default:
		return "", nil, nil, false
	}
	end := 4 + n + 2
	if len(b) < end {
		return "", nil, nil, false
	}
	raw := b[4 : 4+n]
	if b[3] == atypDomain {
		raw = raw[1:]
	}
	host, ok := socksHost(b[3], raw)
	port := binary.BigEndian.Uint16(b[end-2 : end])
	if !ok || port == 0 {
		return "", nil, nil, false
	}
	return net.JoinHostPort(host, strconv.Itoa(int(port))), b[:end], b[end:], true
}

func writeSOCKS(c net.Conn, rep byte, bound netip.AddrPort) error {
	a := bound.Addr().Unmap()
	if !a.Is4() {
		a = netip.IPv4Unspecified()
	}
	ip := a.As4()
	b := []byte{socksVersion, rep, 0, atypIPv4, ip[0], ip[1], ip[2], ip[3], 0, 0}
	binary.BigEndian.PutUint16(b[8:], bound.Port())
	_, err := c.Write(b)
	return err
}

func socksRep(err error) byte {
	switch {
	case isTimeout(err) || errors.Is(err, context.DeadlineExceeded):
		return repUnreachable
	case errors.Is(err, syscall.ECONNREFUSED):
		return repRefused
	}
	return repFailure
}

func (l *Listener) socksConnect(c net.Conn, br *bufio.Reader, r *clientReader, host string, port uint16) {
	if port == 0 {
		writeSOCKS(c, repNotAllowed, netip.AddrPort{})
		return
	}
	r.stream(0)
	up, err := l.dialTCP(net.JoinHostPort(host, strconv.Itoa(int(port))), c)
	if err != nil {
		writeSOCKS(c, socksRep(err), netip.AddrPort{})
		return
	}
	defer l.release(up)
	if writeSOCKS(c, repOK, netip.AddrPort{}) != nil {
		return
	}
	pipe(c, br, up, l.h.lim.tcpIdle)
}

// associate serves UDP ASSOCIATE (RFC 1928 §7) on its own socket until the
// control connection ends. Only the control connection's host may use it, from
// the port it named or, when it named none, from the port of its first datagram.
func (l *Listener) associate(c net.Conn, br *bufio.Reader, r *clientReader, host string, port uint16) {
	s := l.owner(c)
	if s == nil {
		return
	}
	peerIP := s.peer
	if named, err := netip.ParseAddr(host); err != nil || !(named.IsUnspecified() || named.Unmap() == peerIP) {
		writeSOCKS(c, repNotAllowed, netip.AddrPort{})
		return
	}
	local := c.LocalAddr().(*net.TCPAddr).AddrPort().Addr().Unmap()
	pc, err := l.h.listenUDP(s.bridge.name, netip.AddrPortFrom(local, 0))
	if err != nil {
		writeSOCKS(c, repFailure, netip.AddrPort{})
		return
	}
	if !l.track(pc, s) {
		return
	}
	defer l.release(pc)

	var pinned netip.AddrPort
	if port != 0 {
		pinned = netip.AddrPortFrom(peerIP, port)
	}
	flows := &udpTable{l: l, owner: s, max: l.h.lim.udpFlows, flows: map[udpKey]*udpFlow{}, deliver: func(f *udpFlow, b []byte) {
		pc.WriteToUDPAddrPort(append(f.hdr[:len(f.hdr):len(f.hdr)], b...), f.peer)
	}}
	bound := pc.LocalAddr().(*net.UDPAddr).AddrPort()
	if writeSOCKS(c, repOK, bound) != nil {
		return
	}
	if !l.spawn(func() { relayAssociation(pc, peerIP, pinned, flows) }) {
		return
	}
	// The association lives as long as its control connection.
	r.stream(0)
	io.Copy(io.Discard, br)
}

func relayAssociation(pc *net.UDPConn, peerIP netip.Addr, pinned netip.AddrPort, flows *udpTable) {
	buf := make([]byte, 64<<10)
	for {
		n, from, err := pc.ReadFromUDPAddrPort(buf)
		if err != nil {
			if transient(err) || errors.Is(err, syscall.ECONNREFUSED) {
				continue
			}
			return
		}
		from = netip.AddrPortFrom(from.Addr().Unmap(), from.Port())
		if !pinned.IsValid() {
			if from.Addr() != peerIP {
				continue
			}
			pinned = from
		}
		if from != pinned {
			continue
		}
		address, hdr, payload, ok := parseDatagram(buf[:n])
		if !ok {
			continue
		}
		flows.send(udpKey{bridge: flows.owner.bridge, peer: pinned, target: address}, hdr, payload)
	}
}
