package runtime

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"path/filepath"
	"strconv"
	"sync"

	"sidegate/internal/domain"
	"sidegate/internal/ingress"
)

// RouteAt is ref's probe route on the core whose run dir is runDir, for a process other than the
// daemon that planned it, such as an update job. Its Epoch and Generation are unknown. A route the core
// doesn't hold fails its dial.
func RouteAt(runDir string, ref domain.ServerRef) ProbeRoute {
	return ProbeRoute{Server: ref, inbound: filepath.Join(coreSockets(runDir), probeSocket), user: probeUser(ref)}
}

// Dial opens a stream to address through the probe inbound's socket, so the core
// routes it out through r.Server's outbound. network is "tcp" or "udp"; a UDP stream frames
// each datagram with a two-byte length, as VLESS does. The hop to the core has no
// TLS. The response header is read lazily on the first Read, so a dial costs no
// round trip.
func (r ProbeRoute) Dial(ctx context.Context, network, address string) (net.Conn, error) {
	return vlessDial(ctx, r.inbound, r.user, network, address)
}

// listenerDial is a listener slot's dial into the core: each stream goes in by the slot's inbound for its
// network, on its socket under sockets, as the slot's one user, and the core routes it as the slot's.
// It speaks as ProbeRoute.Dial does. A slot the core doesn't serve, or serves as a port slot, has no
// socket there, so its dial fails.
func listenerDial(sockets string, slot domain.SlotID) ingress.Dial {
	user := listenerUser(slot)
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		if network != "tcp" && network != "udp" {
			return nil, fmt.Errorf("listener network %q is not tcp or udp", network)
		}
		return vlessDial(ctx, listenerSocket(sockets, slot, network), user, network, address)
	}
}

// Smart DNS resolves the winning rule before opening the stream. The user
// carries that decision to Xray, independent of the payload's Host or SNI.
func smartDNSUser(slot domain.SlotID, rule domain.RuleID) [16]byte {
	if rule == "" {
		return userID(sha256.Sum256([]byte("smartdns-default:" + string(slot))))
	}
	return userID(sha256.Sum256([]byte("smartdns-rule:" + string(slot) + ":" + string(rule))))
}

func smartDNSEmail(slot domain.SlotID, rule domain.RuleID) string {
	if rule == "" {
		return "sd." + string(slot)
	}
	return "sd." + string(slot) + ".r." + hex.EncodeToString([]byte(rule))
}

func smartDNSDial(sockets string, slot domain.SlotID) ingress.SmartDNSDial {
	return func(ctx context.Context, network string, rule domain.RuleID, address string) (net.Conn, error) {
		if network != "tcp" && network != "udp" {
			return nil, fmt.Errorf("Smart DNS network %q is not tcp or udp", network)
		}
		return vlessDial(ctx, listenerSocket(sockets, slot, network), smartDNSUser(slot, rule), network, address)
	}
}

// vlessDial opens a VLESS stream as user to address through the inbound listening at socket.
func vlessDial(ctx context.Context, socket string, user [16]byte, network, address string) (net.Conn, error) {
	header, err := vlessRequest(user, network, address)
	if err != nil {
		return nil, err
	}
	var d net.Dialer
	conn, err := d.DialContext(ctx, "unix", socket)
	if err != nil {
		return nil, err
	}
	if _, err := conn.Write(header); err != nil {
		conn.Close()
		return nil, err
	}
	c := &vlessConn{Conn: conn}
	if network == "udp" {
		return &vlessPacketConn{vlessConn: c, reader: bufio.NewReader(conn)}, nil
	}
	return c, nil
}

func vlessRequest(user [16]byte, network, address string) ([]byte, error) {
	command := map[string]byte{"tcp": 1, "udp": 2}[network]
	if command == 0 {
		return nil, fmt.Errorf("probe network %q is not tcp or udp", network)
	}
	host, portText, err := net.SplitHostPort(address)
	if err != nil {
		return nil, err
	}
	port, err := strconv.ParseUint(portText, 10, 16)
	if err != nil {
		return nil, fmt.Errorf("probe port %q: %w", portText, err)
	}
	b := append([]byte{0}, user[:]...)
	b = append(b, 0, command)
	b = binary.BigEndian.AppendUint16(b, uint16(port))
	switch addr, err := netip.ParseAddr(host); {
	case err == nil && addr.Is4():
		b = append(append(b, 1), addr.AsSlice()...)
	case err == nil:
		b = append(append(b, 3), addr.AsSlice()...)
	case len(host) == 0 || len(host) > 255:
		return nil, fmt.Errorf("probe host %q", host)
	default:
		b = append(append(b, 2, byte(len(host))), host...)
	}
	return b, nil
}

// vlessConn strips the response header (version, addon length, addons) before
// the first byte of payload.
type vlessConn struct {
	net.Conn
	once sync.Once
	err  error
}

// CloseWrite passes a client's end of request through the Unix socket without
// dropping replies still on the way back from the destination.
func (c *vlessConn) CloseWrite() error {
	w, ok := c.Conn.(interface{ CloseWrite() error })
	if !ok {
		return errors.ErrUnsupported
	}
	return w.CloseWrite()
}

func (c *vlessConn) readHeader() error {
	c.once.Do(func() {
		var h [2]byte
		if _, err := io.ReadFull(c.Conn, h[:]); err != nil {
			c.err = err
			return
		}
		if h[0] != 0 {
			c.err = errors.New("vless: unexpected response version")
			return
		}
		if h[1] != 0 {
			_, c.err = io.CopyN(io.Discard, c.Conn, int64(h[1]))
		}
	})
	return c.err
}

// ReadyRawConn is for the relay's download half. No payload has been
// buffered when the caller takes over the socket.
func (c *vlessConn) ReadyRawConn() (net.Conn, error) {
	if err := c.readHeader(); err != nil {
		return nil, err
	}
	return c.Conn, nil
}

func (c *vlessConn) Read(p []byte) (int, error) {
	if err := c.readHeader(); err != nil {
		return 0, err
	}
	return c.Conn.Read(p)
}

type vlessPacketConn struct {
	*vlessConn
	reader *bufio.Reader
}

// Keep each datagram in one write, including larger SOCKS and forward
// datagrams that can use the full VLESS length field.
func (c *vlessPacketConn) Write(p []byte) (int, error) {
	if len(p) > 0xffff {
		return 0, errors.New("vless: datagram too large")
	}
	frame := func(buf []byte) []byte {
		binary.BigEndian.PutUint16(buf, uint16(len(p)))
		copy(buf[2:], p)
		return buf[:2+len(p)]
	}
	var n int
	var err error
	// Calling the concrete core socket keeps the common frame on the stack.
	if socket, ok := c.Conn.(*net.UnixConn); ok && len(p) <= ingress.MaxUDPPayload {
		var buf [2 + ingress.MaxUDPPayload]byte
		n, err = socket.Write(frame(buf[:]))
	} else {
		n, err = c.Conn.Write(frame(make([]byte, 2+len(p))))
	}
	if n != 2+len(p) && err == nil {
		err = io.ErrShortWrite
	}
	return max(0, n-2), err
}

func (c *vlessPacketConn) Read(p []byte) (int, error) {
	if err := c.readHeader(); err != nil {
		return 0, err
	}
	var l [2]byte
	if _, err := io.ReadFull(c.reader, l[:]); err != nil {
		return 0, err
	}
	n := int(binary.BigEndian.Uint16(l[:]))
	if n > len(p) {
		return 0, io.ErrShortBuffer
	}
	return io.ReadFull(c.reader, p[:n])
}
