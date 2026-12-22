package smartdns

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/netip"
	"strconv"
	"sync"
	"syscall"
	"time"

	"sidegate/internal/domain"
)

const maxWire = 1<<16 - 1

type sockets struct {
	tcp net.Listener
	udp *net.UDPConn
}

type udpSocket interface {
	ReadMsgUDPAddrPort([]byte, []byte) (int, int, int, netip.AddrPort, error)
	WriteMsgUDPAddrPort([]byte, []byte, netip.AddrPort) (int, int, error)
}

// Listener owns a single bridge's TCP and UDP sockets.
type Listener struct {
	server  *Server
	bridge  string
	port    uint16
	sockets []sockets
	ctx     context.Context
	cancel  context.CancelCauseFunc
	wg      sync.WaitGroup
	once    sync.Once
}

// Listen starts serving on the wildcard addresses of bridge, IPv4 and
// optionally IPv6. Port zero asks the OS for one port for all four sockets.
func (s *Server) Listen(bridge string, port uint16, ipv6 bool) (*Listener, error) {
	if bridge == "" {
		return nil, errors.New("smartdns: missing bridge")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil, net.ErrClosed
	}
	l := &Listener{server: s, bridge: bridge, port: port}
	l.ctx, l.cancel = context.WithCancelCause(context.Background())
	config := listenConfig(bridge)
	if err := l.bind(config, "4"); err != nil {
		l.stop(err)
		return nil, err
	}
	if ipv6 {
		if err := l.bind(config, "6"); err != nil {
			l.stop(err)
			return nil, err
		}
	}
	s.listeners[l] = struct{}{}
	for _, pair := range l.sockets {
		l.wg.Go(func() { l.accept(pair.tcp) })
		l.wg.Go(func() { l.receive(pair.udp) })
	}
	return l, nil
}

func (l *Listener) bind(config net.ListenConfig, family string) error {
	tcp, err := config.Listen(l.ctx, "tcp"+family, ":"+strconv.Itoa(int(l.port)))
	if err != nil {
		return err
	}
	l.port = uint16(tcp.Addr().(*net.TCPAddr).Port)
	udp, err := config.ListenPacket(l.ctx, "udp"+family, ":"+strconv.Itoa(int(l.port)))
	if err != nil {
		tcp.Close()
		return err
	}
	l.sockets = append(l.sockets, sockets{tcp, udp.(*net.UDPConn)})
	return nil
}

func (l *Listener) Port() uint16 { return l.port }

// Alive reports whether all bound transports are still serving.
func (l *Listener) Alive() bool { return l.ctx.Err() == nil }

// Err returns the first terminal socket error, or nil after a normal close.
func (l *Listener) Err() error {
	err := context.Cause(l.ctx)
	if err == context.Canceled {
		return nil
	}
	return err
}

// A serving loop can stop its siblings but cannot wait for itself.
func (l *Listener) stop(cause error) {
	l.once.Do(func() {
		l.cancel(cause)
		for _, pair := range l.sockets {
			pair.tcp.Close()
			pair.udp.Close()
		}
	})
}

func (l *Listener) Close() error {
	l.stop(nil)
	l.wg.Wait()
	l.server.mu.Lock()
	delete(l.server.listeners, l)
	l.server.mu.Unlock()
	return nil
}

// Close interrupts idle clients and in-flight upstream reads, and waits for
// all handlers, including event callbacks, before returning.
func (s *Server) Close() error {
	s.closeOnce.Do(func() {
		s.mu.Lock()
		s.closed = true
		var listeners []*Listener
		for l := range s.listeners {
			listeners = append(listeners, l)
		}
		s.mu.Unlock()
		for _, l := range listeners {
			l.Close()
		}
	})
	return nil
}

func transient(err error) bool {
	for _, e := range []error{syscall.EMFILE, syscall.ENFILE, syscall.ENOBUFS, syscall.ENOMEM, syscall.EAGAIN, syscall.EINTR, syscall.ECONNABORTED} {
		if errors.Is(err, e) {
			return true
		}
	}
	e, ok := errors.AsType[net.Error](err)
	return ok && (e.Timeout() || e.Temporary())
}

func (l *Listener) retry(err error, delay *time.Duration) bool {
	if l.ctx.Err() != nil {
		return false
	}
	if errors.Is(err, net.ErrClosed) {
		l.stop(nil)
		return false
	}
	if !transient(err) {
		l.stop(err)
		return false
	}
	*delay = min(250*time.Millisecond, max(5*time.Millisecond, 2*(*delay)))
	select {
	case <-time.After(*delay):
		return true
	case <-l.ctx.Done():
		return false
	}
}

func (l *Listener) slot() domain.SlotID { return l.server.Policy(Endpoint{l.bridge, l.port}).Slot }

func (l *Listener) receive(c udpSocket) {
	buf := make([]byte, maxWire)
	oob := packetInfoBuffer()
	var delay time.Duration
	for {
		n, oobn, flags, addr, err := c.ReadMsgUDPAddrPort(buf, oob)
		if err != nil {
			if l.retry(err, &delay) {
				continue
			}
			return
		}
		delay = 0
		info, ok := replyPacketInfo(oob[:oobn], flags, addr.Addr().Is4())
		if !ok {
			continue
		}
		from := Holder{l.bridge, addr.Addr().Unmap()}
		if !l.server.queries.take(from) {
			l.server.dropped(l.slot(), "DNS queries")
			continue
		}
		wire := bytes.Clone(buf[:n])
		l.wg.Go(func() {
			defer l.server.queries.give(from)
			reply := l.server.answer(l.ctx, Endpoint{l.bridge, l.port}, from.Client, "udp", wire)
			if reply != nil {
				c.WriteMsgUDPAddrPort(reply, info, addr)
			}
		})
	}
}

func (l *Listener) accept(tcp net.Listener) {
	var delay time.Duration
	for {
		c, err := tcp.Accept()
		if err != nil {
			if l.retry(err, &delay) {
				continue
			}
			return
		}
		delay = 0
		from := Holder{l.bridge, c.RemoteAddr().(*net.TCPAddr).AddrPort().Addr().Unmap()}
		if !l.server.conns.take(from) {
			c.Close()
			l.server.dropped(l.slot(), "DNS connections")
			continue
		}
		l.wg.Go(func() {
			defer l.server.conns.give(from)
			defer c.Close()
			stop := context.AfterFunc(l.ctx, func() { c.Close() })
			defer stop()
			for {
				c.SetReadDeadline(time.Now().Add(l.server.opts.Timeout))
				wire, err := readFrame(c)
				if err != nil {
					return
				}
				reply := l.server.answer(l.ctx, Endpoint{l.bridge, l.port}, from.Client, "tcp", wire)
				c.SetWriteDeadline(time.Now().Add(l.server.opts.Timeout))
				if reply == nil || writeFrame(c, reply) != nil {
					return
				}
			}
		})
	}
}

var upstreamBuffers = sync.Pool{New: func() any { return new([maxWire]byte) }}

func (s *Server) exchange(ctx context.Context, network string, wire []byte) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, s.opts.Timeout)
	defer cancel()
	var d net.Dialer
	c, err := d.DialContext(ctx, network, s.opts.Upstream)
	if err != nil {
		return nil, err
	}
	defer c.Close()
	stop := context.AfterFunc(ctx, func() { c.Close() })
	defer stop()
	if network == "tcp" {
		if err := writeFrame(c, wire); err != nil {
			return nil, err
		}
		return readFrame(c)
	}
	if _, err := c.Write(wire); err != nil {
		return nil, err
	}
	buf := upstreamBuffers.Get().(*[maxWire]byte)
	defer upstreamBuffers.Put(buf)
	n, err := c.Read(buf[:])
	return bytes.Clone(buf[:n]), err
}

func readFrame(r io.Reader) ([]byte, error) {
	var prefix [2]byte
	if _, err := io.ReadFull(r, prefix[:]); err != nil {
		return nil, err
	}
	buf := make([]byte, binary.BigEndian.Uint16(prefix[:]))
	_, err := io.ReadFull(r, buf)
	return buf, err
}

func writeFrame(c net.Conn, wire []byte) error {
	var prefix [2]byte
	binary.BigEndian.PutUint16(prefix[:], uint16(len(wire)))
	bufs := net.Buffers{prefix[:], wire}
	_, err := bufs.WriteTo(c)
	return err
}
