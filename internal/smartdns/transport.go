package smartdns

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"strconv"
	"sync"
	"time"
)

const maxWire = 1<<16 - 1

type sockets struct {
	tcp net.Listener
	udp *net.UDPConn
}

// Listener owns a single bridge's TCP and UDP sockets.
type Listener struct {
	server  *Server
	bridge  string
	port    uint16
	sockets []sockets
	ctx     context.Context
	cancel  context.CancelFunc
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
	l.ctx, l.cancel = context.WithCancel(context.Background())
	config := listenConfig(bridge)
	if err := l.bind(config, "4"); err != nil {
		l.stop()
		return nil, err
	}
	if ipv6 {
		if err := l.bind(config, "6"); err != nil {
			l.stop()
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

func (l *Listener) stop() {
	l.cancel()
	for _, pair := range l.sockets {
		pair.tcp.Close()
		pair.udp.Close()
	}
	l.wg.Wait()
}

func (l *Listener) Close() error {
	l.once.Do(func() {
		l.stop()
		l.server.mu.Lock()
		delete(l.server.listeners, l)
		l.server.mu.Unlock()
	})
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

// Bound outstanding datagrams and TCP connections globally. Do not accumulate
// queued goroutines or buffers when the upstream is slow.
func (l *Listener) acquire() bool {
	select {
	case l.server.workers <- struct{}{}:
		return true
	default:
		return false
	}
}

func (l *Listener) release() { <-l.server.workers }

func (l *Listener) receive(c *net.UDPConn) {
	buf := make([]byte, maxWire)
	for {
		n, addr, err := c.ReadFromUDPAddrPort(buf)
		if err != nil {
			return
		}
		if !l.acquire() {
			continue
		}
		wire := bytes.Clone(buf[:n])
		l.wg.Go(func() {
			defer l.release()
			reply := l.server.answer(l.ctx, l.bridge, addr.Addr(), "udp", wire)
			if reply != nil {
				c.WriteToUDPAddrPort(reply, addr)
			}
		})
	}
}

func (l *Listener) accept(tcp net.Listener) {
	for {
		c, err := tcp.Accept()
		if err != nil {
			return
		}
		if !l.acquire() {
			c.Close()
			continue
		}
		l.wg.Go(func() {
			defer l.release()
			defer c.Close()
			stop := context.AfterFunc(l.ctx, func() { c.Close() })
			defer stop()
			client := c.RemoteAddr().(*net.TCPAddr).AddrPort().Addr()
			for {
				c.SetReadDeadline(time.Now().Add(l.server.opts.Timeout))
				wire, err := readFrame(c)
				if err != nil {
					return
				}
				reply := l.server.answer(l.ctx, l.bridge, client, "tcp", wire)
				c.SetWriteDeadline(time.Now().Add(l.server.opts.Timeout))
				if reply == nil || writeFrame(c, reply) != nil {
					return
				}
			}
		})
	}
}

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
	buf := make([]byte, maxWire)
	n, err := c.Read(buf)
	return buf[:n], err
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
