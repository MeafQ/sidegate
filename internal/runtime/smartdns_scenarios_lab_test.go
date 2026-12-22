//go:build linux && lab

package runtime

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/binary"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	goruntime "runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"golang.org/x/net/dns/dnsmessage"
	"golang.org/x/sys/unix"

	"sidegate/internal/domain"
	"sidegate/internal/smartdns"
)

const (
	resolver4 = "192.168.20.1:53"
	resolver6 = "[fd20::1]:53"
	wan4      = "11.0.0.10"
	wan6      = "fd30::10"
	exitPort  = 14443
	filterIP  = "192.168.20.99"
)

func labCheck(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func labCommand(t *testing.T, name string, args ...string) string {
	t.Helper()
	out, err := exec.CommandContext(t.Context(), name, args...).CombinedOutput()
	if err != nil {
		t.Fatalf("%s %v: %v\n%s", name, args, err, out)
	}
	return string(out)
}

type smartNet string

// Only socket creation and starting the exit need setns. Each socket keeps
// its original network after the calling thread returns to the gateway.
func (ns smartNet) enter(t *testing.T, f func()) {
	t.Helper()
	target, err := os.Open(string(ns))
	labCheck(t, err)
	defer target.Close()
	goruntime.LockOSThread()
	defer goruntime.UnlockOSThread()
	home, err := os.Open("/proc/thread-self/ns/net")
	labCheck(t, err)
	defer home.Close()
	labCheck(t, unix.Setns(int(target.Fd()), unix.CLONE_NEWNET))
	defer func() { labCheck(t, unix.Setns(int(home.Fd()), unix.CLONE_NEWNET)) }()
	f()
}

func (ns smartNet) dial(t *testing.T, network, addr string) net.Conn {
	t.Helper()
	var c net.Conn
	ns.enter(t, func() {
		var err error
		c, err = net.DialTimeout(network, addr, 2*time.Second)
		labCheck(t, err)
	})
	t.Cleanup(func() { c.Close() })
	return c
}

type smartLab struct {
	peer, peer2, wan smartNet
	w                *Worker
	blocks           chan smartdns.BlockEvent
}

func smartRunDir(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("/run", "sg-")
	labCheck(t, err)
	t.Cleanup(func() { os.RemoveAll(dir) })
	var fs unix.Statfs_t
	labCheck(t, unix.Statfs(dir, &fs))
	if fs.Type != unix.TMPFS_MAGIC {
		t.Fatalf("%s is not tmpfs", dir)
	}
	return dir
}

func newSmartLab(t *testing.T, runDir string) *smartLab {
	t.Helper()
	if os.Getenv("SIDEGATE_SMART_DNS_PEER") == "" {
		t.Skip("run lab/verify-smartdns.sh")
	}
	network := func(name string) smartNet {
		return smartNet("/proc/" + os.Getenv("SIDEGATE_SMART_DNS_"+name) + "/ns/net")
	}
	l := &smartLab{peer: network("PEER"), peer2: network("PEER2"), wan: network("WAN"), blocks: make(chan smartdns.BlockEvent, 8)}
	paths := []string{"/proc/1/ns/net", "/proc/self/ns/net", string(l.peer), string(l.peer2), string(l.wan)}
	for i, a := range paths {
		for _, b := range paths[:i] {
			if sameNamespace(a, b) {
				t.Fatalf("expected distinct networks for %s and %s", a, b)
			}
		}
	}
	oldAddrs, oldDump, oldReadRule, oldWriteRule := interfaceAddrs, linkDump, readHostRule, writeHostRule
	interfaceAddrs, linkDump, readHostRule, writeHostRule = readInterfaceAddrs, dumpLinks, getHostRule, setHostRule
	t.Cleanup(func() {
		interfaceAddrs, linkDump, readHostRule, writeHostRule = oldAddrs, oldDump, oldReadRule, oldWriteRule
	})

	// Give the real Worker a read-only view of this test's core. No command
	// may reach the guest service manager, including on an unexpected repair.
	bin := t.TempDir()
	unit := "#!/bin/sh\n[ \"$1\" = show ] && [ -n \"$LAB_CORE_PID\" ] || exit 1\n" +
		"if [ \"$LAB_CORE_PID\" = 0 ]; then echo ActiveState=inactive; exit 0; fi\n" +
		"echo ActiveState=active\necho MainPID=$LAB_CORE_PID\necho InvocationID=lab-$LAB_CORE_PID\n"
	labCheck(t, os.WriteFile(filepath.Join(bin, "systemctl"), []byte(unit), 0755))
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
	t.Setenv("LAB_CORE_PID", "")
	if runDir == "" {
		runDir = smartRunDir(t)
	}
	w, err := Open(Options{RunDir: runDir, DataDir: t.TempDir(), OnSmartDNSBlock: func(e smartdns.BlockEvent) {
		select {
		case l.blocks <- e:
		default:
			t.Error("unexpected flood of Smart DNS block events")
		}
	}})
	labCheck(t, err)
	l.w = w
	w.core.binary = xrayBin(t)
	t.Cleanup(func() {
		if err := w.stopSmartDNS(); err != nil {
			t.Error(err)
		}
		w.core.reads.Wait()
		w.core.api.closeIdle()
	})
	return l
}

var (
	labExitCertOnce sync.Once
	labExitCertPEM  []string
	labExitKeyPEM   []string
	labExitCertHash string
	labExitCertErr  error
)

func smartLabCert(t *testing.T) (certLines, keyLines []string, pin string) {
	t.Helper()
	labExitCertOnce.Do(func() {
		key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		if err != nil {
			labExitCertErr = err
			return
		}
		tmpl := &x509.Certificate{
			SerialNumber: big.NewInt(1),
			Subject:      pkix.Name{CommonName: "exit.lab"},
			DNSNames:     []string{"exit.lab"},
			IPAddresses:  []net.IP{net.ParseIP(wan4)},
			NotBefore:    time.Now().Add(-time.Hour),
			NotAfter:     time.Now().Add(24 * time.Hour),
			KeyUsage:     x509.KeyUsageDigitalSignature,
			ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		}
		der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
		if err != nil {
			labExitCertErr = err
			return
		}
		keyDER, err := x509.MarshalECPrivateKey(key)
		if err != nil {
			labExitCertErr = err
			return
		}
		sum := sha256.Sum256(der)
		labExitCertHash = hex.EncodeToString(sum[:])
		certPEM := string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}))
		keyPEM := string(pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER}))
		labExitCertPEM = strings.Split(strings.TrimSpace(certPEM), "\n")
		labExitKeyPEM = strings.Split(strings.TrimSpace(keyPEM), "\n")
	})
	labCheck(t, labExitCertErr)
	return labExitCertPEM, labExitKeyPEM, labExitCertHash
}

func smartLabServer(t *testing.T, port uint16) domain.Server {
	t.Helper()
	_, _, pin := smartLabCert(t)
	protocol, err := domain.NewProtocol(domain.VLESS, domain.NewSecret(liveUser), "", "", "")
	labCheck(t, err)
	hop := domain.Hop{ID: "root", Protocol: protocol, Transport: domain.Transport{Kind: domain.TCP},
		TLS:      domain.TLS{Enabled: true, ServerName: "exit.lab", PinnedCertSHA256: []string{pin}},
		Endpoint: domain.Endpoint{Host: wan4, Port: port}}
	return testServer(t, hop)
}

func smartLabPlan(t *testing.T, generation uint64, targets ...SlotTarget) *Plan {
	t.Helper()
	p, err := NewPlan(generation, targets, map[domain.ServerRef]domain.Server{testRef("srv"): smartLabServer(t, exitPort)}, nil)
	labCheck(t, err)
	return &p
}

func (l *smartLab) startCore(t *testing.T, p *Plan) *os.Process {
	t.Helper()
	x := l.launchCore(t, p)
	l.apply(t, p)
	return x
}

func (l *smartLab) launchCore(t *testing.T, p *Plan) *os.Process {
	t.Helper()
	w := l.w
	labCheck(t, prepareSockets(w.core.sockets))
	cp := w.corePlan(*p, time.Now(), nil)
	config, err := render(cp, w.core.sockets)
	labCheck(t, err)
	labCheck(t, writeAtomic(w.core.configPath, config))
	x := startXrayEnv(t, decode(t, config), []string{assetEnv(w.core.geoDir)})
	t.Setenv("LAB_CORE_PID", strconv.Itoa(x.Pid))
	return x
}

func (l *smartLab) apply(t *testing.T, p *Plan) {
	t.Helper()
	l.w.gates.take(p)
	r, err := l.w.pass(t.Context(), p)
	if err != nil || len(r.Slots) != len(p.slots) {
		t.Fatalf("generation %d: %+v, %v", p.generation, r, err)
	}
	for _, s := range r.Slots {
		if d := s.SmartDNS; d == nil || !d.DNSReady || !d.ProxyReady || d.Bridges[0].IPv6Redirect != d.DNSEnabled || s.ErrorCode != "" {
			t.Fatalf("slot %s: %+v, %s, steps %v", s.Slot, d, s.ErrorCode, r.Steps)
		}
	}
}

func (l *smartLab) prepare(t *testing.T, p *Plan) {
	t.Helper()
	w := l.w
	w.gates.take(p)
	base := p.kernel(func(SlotTarget) bool { return false }, true)
	obs, err := w.prepareSmartDNS(t.Context(), p, &Report{}, base, w.kernel.render(base))
	labCheck(t, err)
	if status, code := w.smartStatus(p.slots[0], obs); code != "" || !status.DNSReady {
		t.Fatalf("DNS did not open: %+v %s", status, code)
	}
}

// The same resolver serves the gateway's own forwarded queries on loopback
// and native clients on the bridges. Its TTL distinguishes the two paths.
func nativeDNS(t *testing.T) {
	t.Helper()
	for _, addr := range []string{"127.0.0.1:53", resolver4, resolver6, "192.168.21.1:53", "[fd21::1]:53"} {
		serveLabUDP(t, addr, wan4)
		ln, err := net.Listen("tcp", addr)
		labCheck(t, err)
		t.Cleanup(func() { ln.Close() })
		go func() {
			for {
				c, err := ln.Accept()
				if err != nil {
					return
				}
				go func() {
					defer c.Close()
					for {
						c.SetDeadline(time.Now().Add(5 * time.Second))
						wire, err := readDNSFrame(c)
						if err != nil {
							return
						}
						if _, err := c.Write(dnsFrame(nativeAnswer(wire, wan4))); err != nil {
							return
						}
					}
				}()
			}
		}()
	}
}

func serveLabUDP(t *testing.T, addr, answer string) {
	t.Helper()
	c, err := net.ListenPacket("udp", addr)
	labCheck(t, err)
	t.Cleanup(func() { c.Close() })
	go func() {
		var buf [1536]byte
		for {
			n, peer, err := c.ReadFrom(buf[:])
			if err != nil {
				return
			}
			c.WriteTo(nativeAnswer(buf[:n], answer), peer)
		}
	}()
}

func nativeAnswer(wire []byte, ip string) []byte {
	var m dnsmessage.Message
	if m.Unpack(wire) != nil || len(m.Questions) != 1 {
		return nil
	}
	q := m.Questions[0]
	m.Response, m.RecursionAvailable = true, true
	r := dnsmessage.Resource{Header: dnsmessage.ResourceHeader{Name: q.Name, Class: q.Class, TTL: 1800}}
	switch q.Type {
	case dnsmessage.TypeA:
		switch q.Name.String() {
		case "printer.localdomain.":
			ip = "192.168.20.50"
		case "nas.example.":
			ip = "192.168.21.2"
		}
		r.Body = &dnsmessage.AResource{A: netip.MustParseAddr(ip).As4()}
	case dnsmessage.TypeAAAA:
		r.Body = &dnsmessage.AAAAResource{AAAA: netip.MustParseAddr(wan6).As16()}
	default:
		// A leaked HTTPS/SVCB request cannot look like a synthesized NODATA.
		m.RCode = dnsmessage.RCodeNotImplemented
		return must(m.Pack())
	}
	m.Answers = []dnsmessage.Resource{r}
	return must(m.Pack())
}

func dnsFrame(wire []byte) []byte {
	return append(binary.BigEndian.AppendUint16(nil, uint16(len(wire))), wire...)
}

func readDNSFrame(c net.Conn) ([]byte, error) {
	var size [2]byte
	if _, err := io.ReadFull(c, size[:]); err != nil {
		return nil, err
	}
	buf := make([]byte, binary.BigEndian.Uint16(size[:]))
	_, err := io.ReadFull(c, buf)
	return buf, err
}

type labDNS struct {
	net.Conn
	id uint16
}

func (ns smartNet) resolver(t *testing.T, network, addr string) *labDNS {
	t.Helper()
	return &labDNS{Conn: ns.dial(t, network, addr)}
}

func (d *labDNS) request(name string, typ dnsmessage.Type) dnsmessage.Message {
	d.id++
	return dnsmessage.Message{Header: dnsmessage.Header{ID: d.id, RecursionDesired: true},
		Questions: []dnsmessage.Question{{Name: dnsmessage.MustNewName(name + "."), Type: typ, Class: dnsmessage.ClassINET}}}
}

func (d *labDNS) ask(t *testing.T, name string, typ dnsmessage.Type) dnsmessage.Message {
	t.Helper()
	q := d.request(name, typ)
	wire := must(q.Pack())
	tcp := d.LocalAddr().Network() == "tcp"
	if tcp {
		wire = dnsFrame(wire)
	}
	labCheck(t, d.SetDeadline(time.Now().Add(3*time.Second)))
	_, err := d.Write(wire)
	labCheck(t, err)
	if tcp {
		wire, err = readDNSFrame(d.Conn)
	} else {
		wire = make([]byte, 1536)
		var n int
		n, err = d.Read(wire)
		wire = wire[:n]
	}
	if err != nil {
		t.Fatalf("%s %v via %s: %v", name, typ, d.RemoteAddr(), err)
	}
	var m dnsmessage.Message
	labCheck(t, m.Unpack(wire))
	if !m.Response || m.Truncated || m.ID != q.ID || !slices.Equal(m.Questions, q.Questions) {
		t.Fatalf("%s %v: invalid reply %+v", name, typ, m)
	}
	return m
}

func (d *labDNS) address(t *testing.T, name string, typ dnsmessage.Type, want string, ttl uint32) string {
	t.Helper()
	m := d.ask(t, name, typ)
	if m.RCode != dnsmessage.RCodeSuccess || len(m.Answers) != 1 {
		t.Fatalf("%s %v: expected one address, got %+v", name, typ, m)
	}
	r := m.Answers[0]
	var ip netip.Addr
	switch v := r.Body.(type) {
	case *dnsmessage.AResource:
		ip = netip.AddrFrom4(v.A)
	case *dnsmessage.AAAAResource:
		ip = netip.AddrFrom16(v.AAAA)
	}
	if r.Header.Name != m.Questions[0].Name || r.Header.Type != typ || ip.String() != want || r.Header.TTL != ttl {
		t.Fatalf("%s %v: got %s TTL %d, want %s TTL %d", name, typ, ip, r.Header.TTL, want, ttl)
	}
	return ip.String()
}

func (d *labDNS) fake(t *testing.T, name string) string {
	t.Helper()
	m := d.ask(t, name, dnsmessage.TypeA)
	if m.RCode != dnsmessage.RCodeSuccess || m.AuthenticData || len(m.Answers) != 1 {
		t.Fatalf("%s: expected one synthetic A, got %+v", name, m)
	}
	r := m.Answers[0]
	a, ok := r.Body.(*dnsmessage.AResource)
	if !ok || !smartdns.InPool(netip.AddrFrom4(a.A)) || r.Header.TTL < 30 || r.Header.TTL > 60 {
		t.Fatalf("%s: bad FakeIP answer %+v", name, r)
	}
	return netip.AddrFrom4(a.A).String()
}

func (d *labDNS) negative(t *testing.T, name string, typ dnsmessage.Type, code dnsmessage.RCode) {
	t.Helper()
	m := d.ask(t, name, typ)
	if m.RCode != code || m.AuthenticData || len(m.Answers) != 0 || len(m.Authorities) != 1 || m.Authorities[0].Header.Type != dnsmessage.TypeSOA {
		t.Fatalf("%s %v: expected negative answer %v, got %+v", name, typ, code, m)
	}
}

// Keep both ends of each native flow. Checking the source at the WAN rules
// out a successful echo via a local proxy, even before the restart.
func (l *smartLab) direct(t *testing.T, ip, source string) func(string) {
	t.Helper()
	addr := net.JoinHostPort(ip, "443")
	var ln *net.TCPListener
	var packet net.PacketConn
	l.wan.enter(t, func() {
		var err error
		packet, err = net.ListenPacket("udp", addr)
		labCheck(t, err)
		t.Cleanup(func() { packet.Close() })
		ln = labListen(t, addr)
	})
	tcp := l.peer.dial(t, "tcp", addr)
	udp := l.peer.dial(t, "udp", addr)
	remote := labAccept(t, ln, source)
	return func(stage string) {
		t.Helper()
		data := bytes.Repeat([]byte(stage), 1200/len(stage)+1)[:1200]
		for _, c := range []interface{ SetDeadline(time.Time) error }{tcp, udp, remote, packet} {
			labCheck(t, c.SetDeadline(time.Now().Add(3*time.Second)))
		}
		sendLab(t, tcp, data)
		echo := make([]byte, len(data))
		_, err := io.ReadFull(remote, echo)
		labCheck(t, err)
		sendLab(t, remote, echo)
		_, err = io.ReadFull(tcp, echo)
		labCheck(t, err)
		if !bytes.Equal(data, echo) {
			t.Fatalf("TCP %s during %s: bad echo", ip, stage)
		}
		sendLab(t, udp, data)
		buf := make([]byte, 2048)
		n, from, err := packet.ReadFrom(buf)
		labCheck(t, err)
		if from.String() != udp.LocalAddr().String() || !bytes.Equal(data, buf[:n]) {
			t.Fatalf("UDP %s during %s: unexpected datagram from %s", ip, stage, from)
		}
		_, err = packet.WriteTo(buf[:n], from)
		labCheck(t, err)
		n, err = udp.Read(buf)
		labCheck(t, err)
		if !bytes.Equal(data, buf[:n]) {
			t.Fatalf("UDP %s during %s: bad echo", ip, stage)
		}
	}
}

func labListen(t *testing.T, addr string) *net.TCPListener {
	t.Helper()
	ln, err := net.Listen("tcp", addr)
	labCheck(t, err)
	t.Cleanup(func() { ln.Close() })
	return ln.(*net.TCPListener)
}

func labAccept(t *testing.T, ln *net.TCPListener, source string) net.Conn {
	t.Helper()
	labCheck(t, ln.SetDeadline(time.Now().Add(5*time.Second)))
	c, err := ln.AcceptTCP()
	labCheck(t, err)
	t.Cleanup(func() { c.Close() })
	if got := c.RemoteAddr().(*net.TCPAddr).IP.String(); got != source {
		t.Fatalf("WAN saw %s, want %s", got, source)
	}
	return c
}

func sendLab(t *testing.T, c net.Conn, data []byte) {
	t.Helper()
	_, err := c.Write(data)
	labCheck(t, err)
}

// Only the named VLESS destinations can reach the payload server. Redirect
// on the exit itself keeps the reserved example domains off external DNS.
func (l *smartLab) exit(t *testing.T) *net.TCPListener {
	t.Helper()
	var ln *net.TCPListener
	certLines, keyLines, _ := smartLabCert(t)
	l.wan.enter(t, func() {
		ln = labListen(t, wan4+":8443")
		startXray(t, obj{
			"inbounds": []obj{{"listen": wan4, "port": exitPort, "protocol": "vless",
				"settings": obj{"decryption": "none", "clients": []obj{{"id": liveUser}}},
				"streamSettings": obj{
					"network":  "raw",
					"security": "tls",
					"tlsSettings": obj{
						"certificates": []obj{{"certificate": certLines, "key": keyLines}},
					},
				}}},
			"outbounds": []obj{{"tag": "reject", "protocol": "blackhole"},
				{"tag": "payload", "protocol": "freedom", "settings": obj{"redirect": ln.Addr().String()}}},
			"routing": obj{"rules": []obj{{"domain": []string{"full:proxy.example", "full:flip.example", "full:newly-proxied.example", "full:only20.example"},
				"port": "8443", "outboundTag": "payload"}}},
		})
	})
	return ln
}

func proxyStream(t *testing.T, peer smartNet, ln *net.TCPListener, ip string) (net.Conn, net.Conn) {
	t.Helper()
	c := peer.dial(t, "tcp", ip+":8443")
	labCheck(t, c.SetDeadline(time.Now().Add(15*time.Second)))
	// Request first. The server won't write until the upload has arrived.
	sendLab(t, c, []byte("GET"))
	server := labAccept(t, ln, wan4)
	labCheck(t, server.SetDeadline(time.Now().Add(15*time.Second)))
	var request [3]byte
	_, err := io.ReadFull(server, request[:])
	labCheck(t, err)
	if string(request[:]) != "GET" {
		t.Fatalf("exit got %q", request)
	}
	return c, server
}

func proxyEcho(t *testing.T, peer smartNet, ln *net.TCPListener, ip string) {
	t.Helper()
	c, server := proxyStream(t, peer, ln, ip)
	defer c.Close()
	defer server.Close()
	sendLab(t, server, []byte("OK"))
	var reply [2]byte
	_, err := io.ReadFull(c, reply[:])
	labCheck(t, err)
	if string(reply[:]) != "OK" {
		t.Fatalf("proxy returned %q", reply)
	}
}

func transferLab(t *testing.T, from, to net.Conn, direction string) {
	t.Helper()
	payload := make([]byte, 4<<20)
	rand.Read(payload)
	want := sha256.Sum256(payload)
	done := make(chan error, 1)
	go func() {
		_, err := from.Write(payload)
		done <- err
	}()
	h := sha256.New()
	_, err := io.CopyN(h, to, int64(len(payload)))
	labCheck(t, err)
	labCheck(t, <-done)
	if !bytes.Equal(h.Sum(nil), want[:]) {
		t.Fatalf("%s SHA-256 %x, want %x", direction, h.Sum(nil), want)
	}
	t.Logf("%s %d bytes SHA-256 %x", direction, len(payload), want)
}

// Send part of a download slice and withhold the rest. After delivery the
// relay must park in spliceDrain waiting on the Unix socket. Go reaches
// that wait after splice(2) returns EAGAIN. A buffered copy, another flow
// or splice in either Xray process cannot supply this stack.
func checkLabSplice(t *testing.T, c, server net.Conn) {
	t.Helper()
	sendLab(t, server, []byte("x"))
	var marker [1]byte
	_, err := io.ReadFull(c, marker[:])
	labCheck(t, err)
	if marker[0] != 'x' {
		t.Fatal("missing response marker")
	}
	buf := make([]byte, 1<<20)
	for end := time.Now().Add(2 * time.Second); time.Now().Before(end); time.Sleep(10 * time.Millisecond) {
		n := goruntime.Stack(buf, true)
		for stack := range bytes.SplitSeq(buf[:n], []byte("\n\n")) {
			if bytes.Contains(stack, []byte("sidegate/internal/ingress.download(")) && bytes.Contains(stack, []byte("internal/poll.spliceDrain(")) {
				t.Log("observed ingress.download waiting in internal/poll.spliceDrain")
				return
			}
		}
	}
	t.Fatal("no Unix-to-TCP splice in the live relay")
}

func (ns smartNet) reset(t *testing.T, ip string) {
	t.Helper()
	ns.resetAt(t, ip+":8443")
}

func (ns smartNet) resetAt(t *testing.T, addr string) {
	t.Helper()
	// An immediate reset can beat connect's return to userspace.
	var c net.Conn
	var err error
	deadline := time.Now().Add(2 * time.Second)
	ns.enter(t, func() { c, err = net.DialTimeout("tcp", addr, time.Until(deadline)) })
	if err == nil {
		defer c.Close()
		labCheck(t, c.SetReadDeadline(deadline))
		_, err = c.Read(make([]byte, 1))
	}
	if !errors.Is(err, syscall.ECONNRESET) {
		t.Fatalf("%s to %s: expected TCP reset, got %v", ns, addr, err)
	}
}

func TestSmartDNSEndToEndDataPathLive(t *testing.T) {
	l := newSmartLab(t, "")
	nativeDNS(t)
	exit := l.exit(t)
	target := smartTarget(t, "")
	target.Bridges[0].LocalDomain = "localdomain"
	target.Rules = append(target.Rules, ruleOn("blocked", "88", domain.Blocked()),
		RuleTarget{ID: "wildcard", ListDigest: digestOf("99"), Domains: []string{"domain:localdomain"}, Selection: domain.Blocked()})
	p := smartLabPlan(t, 1, target)
	if spec := l.w.kernel.render(p.kernel(func(SlotTarget) bool { return true }, true)); len(spec.links) != 0 || len(spec.bridges) != 1 {
		t.Fatalf("expected only Smart DNS, got links %v bridges %v", spec.links, spec.bridges)
	}
	core := l.startCore(t, p)
	d4, d6 := l.peer.resolver(t, "udp", resolver4), l.peer.resolver(t, "udp", resolver6)
	v4 := d4.address(t, "direct.example", dnsmessage.TypeA, wan4, 300)
	v6 := d6.address(t, "direct.example", dnsmessage.TypeAAAA, wan6, 300)
	d4.address(t, "printer.localdomain", dnsmessage.TypeA, "192.168.20.50", 300)
	d4.negative(t, "blocked.example", dnsmessage.TypeA, dnsmessage.RCodeNameError)
	select {
	case e := <-l.blocks:
		if e.Slot != target.Slot.ID || e.Bridge != "br20" || e.ClientIP.String() != "192.168.20.2" || e.Domain != "blocked.example" || e.RuleID != "blocked" {
			t.Fatalf("unexpected block event %+v", e)
		}
	default:
		t.Fatal("missing synchronous block event")
	}
	if len(l.blocks) != 0 {
		t.Fatal("extra block events for Direct or local lookups")
	}
	fake := d4.fake(t, "proxy.example")
	for _, typ := range []dnsmessage.Type{dnsmessage.TypeAAAA, dnsmessage.TypeHTTPS, dnsmessage.TypeSVCB} {
		d6.negative(t, "proxy.example", typ, dnsmessage.RCodeSuccess)
	}
	for _, canary := range []string{"use-application-dns.net", "mask.icloud.com", "mask-h2.icloud.com"} {
		d4.negative(t, canary, dnsmessage.TypeA, dnsmessage.RCodeNameError)
	}
	d4.negative(t, "_dns.resolver.arpa", dnsmessage.TypeSVCB, dnsmessage.RCodeSuccess)

	native4, native6 := l.direct(t, v4, "192.168.20.2"), l.direct(t, v6, "fd20::2")
	exchange := func(stage string) {
		native4(stage)
		native6(stage)
		t.Logf("native IPv4/IPv6 TCP and UDP exchanged bytes %s", stage)
	}
	exchange("before restart")
	labCheck(t, core.Kill())
	t.Setenv("LAB_CORE_PID", "")
	l.w.coreRead.at = time.Now().Add(-2 * readBound)
	report, err := l.w.pass(t.Context(), p)
	if err == nil || len(report.Slots) != 1 || report.Slots[0].SmartDNS == nil || !report.Slots[0].SmartDNS.DNSReady || report.Slots[0].SmartDNS.ProxyReady {
		t.Fatalf("core outage: %+v, %v", report, err)
	}
	exchange("while Xray is down")
	if got := d4.fake(t, "proxy.example"); got != fake {
		t.Fatalf("outage changed %s to %s", fake, got)
	}
	l.peer.reset(t, fake)
	l.startCore(t, p)
	exchange("after restart")

	quic := l.peer.dial(t, "udp", fake+":443")
	labCheck(t, quic.SetDeadline(time.Now().Add(2*time.Second)))
	sendLab(t, quic, []byte("QUIC"))
	if _, err := quic.Read(make([]byte, 1)); !errors.Is(err, syscall.ECONNREFUSED) {
		t.Fatalf("FakeIP UDP/443: expected ICMP port unreachable, got %v", err)
	}
	c, server := proxyStream(t, l.peer, exit, fake)
	transferLab(t, c, server, "upload")
	checkLabSplice(t, c, server)
	transferLab(t, server, c, "download")
}

// A client that is done sending still gets what its server is slow to answer, and each side hears within
// seconds that the other closed. The core passes neither close on, so the relay's wait and the core's policy
// are what ends a connection.
func TestSmartDNSHalfCloseLive(t *testing.T) {
	l := newSmartLab(t, "")
	payload, _ := l.wanExit(t)
	target := smartTarget(t, "")
	target.Selection, target.Rules = domain.Serving(testRef("srv")), nil
	p := smartLabPlan(t, 1, target)
	l.launchCore(t, p)
	l.applyExit(t, p)
	hears := func(other, closed net.Conn, within time.Duration, what string) {
		t.Helper()
		at := time.Now()
		labCheck(t, closed.Close())
		if n, err := other.Read(make([]byte, 1)); n != 0 || err != io.EOF || time.Since(at) > within {
			t.Fatalf("%s after %v: %d bytes, %v", what, time.Since(at), n, err)
		}
		t.Logf("%s after %v", what, time.Since(at).Round(time.Millisecond))
	}

	c, server := proxyStream(t, l.peer, payload, wan4)
	hears(c, server, 5*time.Second, "a client heard of its server's close")
	c, server = proxyStream(t, l.peer, payload, wan4)
	hears(server, c, 10*time.Second, "a server heard of its client's close")
	c, server = proxyStream(t, l.peer, payload, wan4)
	labCheck(t, c.(*net.TCPConn).CloseWrite())
	time.Sleep(3500 * time.Millisecond)
	sendLab(t, server, []byte("late"))
	var reply [4]byte
	if _, err := io.ReadFull(c, reply[:]); err != nil || string(reply[:]) != "late" {
		t.Fatalf("an answer 3.5 s after its client was done sending came as %q, %v", reply, err)
	}
	hears(c, server, 5*time.Second, "a client that was done sending heard of its server's close")
}

// Lose just the readback that first contains the new user. All writes and
// the actual GetInboundUsers still run against the pinned process.
type holdSmartUser struct {
	http.RoundTripper
	email string
	err   error
}

func (h holdSmartUser) RoundTrip(req *http.Request) (*http.Response, error) {
	res, err := h.RoundTripper.RoundTrip(req)
	if err != nil || req.URL.Path != "/"+handlerService+"GetInboundUsers" {
		return res, err
	}
	body, err := io.ReadAll(res.Body)
	res.Body.Close()
	if err != nil {
		return nil, err
	}
	if bytes.Contains(body, []byte(h.email)) {
		return nil, h.err
	}
	res.Body = io.NopCloser(bytes.NewReader(body))
	return res, nil
}

func TestSmartDNSRouteFlipsAndCrossVLANLive(t *testing.T) {
	l := newSmartLab(t, "")
	nativeDNS(t)
	exit := l.exit(t)
	proxy := domain.Serving(testRef("srv"))
	a, b := smartTarget(t, ""), smartTarget(t, "")
	b.Slot.ID = "second"
	var err error
	b.Slot.Allocation, err = domain.AllocateSmartDNS([]domain.Allocation{a.Slot.Allocation}, domain.Ingress{
		Kind: domain.IngressSmartDNS, Interfaces: "br21",
	}, domain.FirstListenerOrdinal+1)
	labCheck(t, err)
	b.Bridges = []BridgeBinding{testBinding("br21", "192.168.21.1/24")}
	a.Rules = append(a.Rules, ruleOn("only20", "20", proxy), ruleOn("flip", "21", proxy))
	b.Rules = append(b.Rules, ruleOn("only20", "20", domain.Blocked()))
	original := smartLabPlan(t, 1, a, b)
	l.startCore(t, original)
	d := l.peer.resolver(t, "udp", resolver4)
	other := l.peer2.resolver(t, "udp", "192.168.21.1:53")
	only := d.fake(t, "only20.example")
	proxyEcho(t, l.peer, exit, only)
	other.negative(t, "only20.example", dnsmessage.TypeA, dnsmessage.RCodeNameError)
	// A working proxy on br21 distinguishes policy refusal from a dead relay.
	proxyEcho(t, l.peer2, exit, other.fake(t, "proxy.example"))
	l.peer2.reset(t, only)

	flip := d.fake(t, "flip.example")
	proxyEcho(t, l.peer, exit, flip)
	a.Rules[len(a.Rules)-1].Selection = domain.Direct()
	l.apply(t, smartLabPlan(t, 2, a, b))
	l.peer.reset(t, flip)
	d.address(t, "flip.example", dnsmessage.TypeA, wan4, 300)

	const added = "newly-proxied"
	d.address(t, added+".example", dnsmessage.TypeA, wan4, 300)
	a.Rules = append(a.Rules, ruleOn(added, "22", proxy))
	next := smartLabPlan(t, 3, a, b)
	user := smartDNSAccount(a.Slot.ID, added)
	api := l.w.core.api
	checkUser := func(want bool) {
		t.Helper()
		users, err := api.socketUsers(t.Context(), socketTag(a.Slot.ID, "tcp"))
		labCheck(t, err)
		if slices.Contains(users, user) != want {
			t.Fatalf("expected %s present=%v, got %+v", user.email, want, users)
		}
	}
	checkUser(false)
	l.w.gates.take(next)
	lost := errors.New("withheld VLESS user readback")
	transport := api.client.Transport
	api.client.Transport = holdSmartUser{transport, user.email, lost}
	report, err := l.w.pass(t.Context(), next)
	api.client.Transport = transport
	if !errors.Is(err, lost) {
		t.Fatalf("expected missing readback, got %+v, %v", report, err)
	}
	checkUser(true)
	d.address(t, added+".example", dnsmessage.TypeA, wan4, 300)
	l.apply(t, next)
	proxyEcho(t, l.peer, exit, d.fake(t, added+".example"))

	// Roll back while interception is active and reuse the original answer.
	rollback := original.WithGeneration(4)
	l.apply(t, &rollback)
	checkUser(false)
	d.address(t, added+".example", dnsmessage.TypeA, wan4, 300)
	proxyEcho(t, l.peer, exit, flip)
}

func (l *smartLab) observe(t *testing.T, p *Plan) kernelObs {
	t.Helper()
	k := l.w.kernel
	obs := k.observe(t.Context(), k.render(p.kernel(func(SlotTarget) bool { return false }, true)))
	labCheck(t, obs.readErr)
	return obs
}

// Count before TPROXY and after routing. These rules only count, so they
// cannot enforce the result. Keep them outside every chain being flushed.
func watchFakeWAN(t *testing.T) func(string) {
	t.Helper()
	prefix := smartdns.ReservedPrefix.String()
	labCommand(t, "iptables", "-t", "raw", "-I", "PREROUTING", "-i", "br20", "-d", prefix)
	labCommand(t, "iptables", "-t", "mangle", "-I", "POSTROUTING", "-o", "wan0", "-d", prefix)
	count := func(table, chain string) uint64 {
		t.Helper()
		save := labCommand(t, "iptables-save", "-c", "-t", table)
		for line := range strings.SplitSeq(save, "\n") {
			words := strings.Fields(line)
			if field(words, "-A") == chain && field(words, "-d") == prefix {
				n, _, ok := strings.Cut(strings.TrimPrefix(words[0], "["), ":")
				if ok {
					v, err := strconv.ParseUint(n, 10, 64)
					labCheck(t, err)
					return v
				}
			}
		}
		t.Fatalf("missing %s %s counter:\n%s", table, chain, save)
		return 0
	}
	var last uint64
	return func(stage string) {
		t.Helper()
		in, out := count("raw", "PREROUTING"), count("mangle", "POSTROUTING")
		t.Logf("%s: FakeIP packets br20=%d wan0=%d", stage, in, out)
		if in <= last || out != 0 {
			t.Fatalf("expected new FakeIP traffic on br20 and none on wan0, previous input %d", last)
		}
		last = in
	}
}

func TestSmartDNSWANLeakAndTCPFailOpenLive(t *testing.T) {
	l := newSmartLab(t, "")
	nativeDNS(t)
	if route := labCommand(t, "ip", "-4", "route", "get", "198.18.1.2", "from", "192.168.20.2", "iif", "br20"); !strings.Contains(route, "dev wan0") {
		t.Fatalf("before guard installation, expected default route via wan0, got %s", route)
	}
	target := smartTarget(t, "")
	p := smartLabPlan(t, 1, target)
	l.prepare(t, p)
	udp := l.peer.resolver(t, "udp", resolver4)
	tcp := l.peer.resolver(t, "tcp", resolver4)
	fake := tcp.fake(t, "proxy.example")
	udp.address(t, "proxy.example", dnsmessage.TypeA, fake, 60)
	labCommand(t, "./sidegated", "dns-failopen", "--run-dir", l.w.dns.options.RunDir)
	// Removing the NAT tuple doesn't send a packet. Make another request
	// on the old stream to elicit the native TCP stack's reset.
	q := tcp.request("proxy.example", dnsmessage.TypeA)
	labCheck(t, tcp.SetDeadline(time.Now().Add(2*time.Second)))
	_, err := tcp.Write(dnsFrame(must(q.Pack())))
	if err == nil {
		_, err = readDNSFrame(tcp.Conn)
	}
	if !errors.Is(err, syscall.ECONNRESET) && !errors.Is(err, io.EOF) {
		t.Fatalf("old redirected DNS stream: want ECONNRESET or EOF, got %v", err)
	}
	fresh := func() *labDNS { return l.peer.resolver(t, "tcp", resolver4) }
	fresh().address(t, "proxy.example", dnsmessage.TypeA, wan4, 1800)
	udp.address(t, "proxy.example", dnsmessage.TypeA, wan4, 1800)
	l.prepare(t, p)
	fresh().address(t, "proxy.example", dnsmessage.TypeA, fake, 60)
	udp.address(t, "proxy.example", dnsmessage.TypeA, fake, 60)
	labCheck(t, l.w.stopSmartDNS())
	udp.address(t, "proxy.example", dnsmessage.TypeA, wan4, 1800)
	l.prepare(t, p)
	udp.address(t, "proxy.example", dnsmessage.TypeA, fake, 60)

	// Uninstall from an active redirect. Unlike an ordinary slot removal,
	// teardown must retire the cached-address guard as well.
	removed, err := NewPlan(2, nil, nil, []domain.Slot{target.Slot})
	labCheck(t, err)
	t.Setenv("LAB_CORE_PID", "0")
	l.w.dns.options.Teardown = true
	l.w.gates.take(&removed)
	report, err := l.w.pass(t.Context(), &removed)
	labCheck(t, err)
	after := l.observe(t, &removed)
	if !slices.Contains(report.Deleted, target.Slot.ID) || after.hasSmartDNS(target.Slot.Allocation) || slices.Contains(after.rules, smartDNSGuardRule()) {
		t.Fatalf("incomplete teardown: %+v, rules %v, chains %v", report, after.rules, after.chains)
	}
	udp.address(t, "proxy.example", dnsmessage.TypeA, wan4, 1800)
	l.w.dns.options.Teardown = false
	reinstalled := p.WithGeneration(3)
	p = &reinstalled
	l.prepare(t, p)

	status := func() *SmartDNSStatus {
		s, _ := l.w.smartStatus(target, l.observe(t, p))
		return s
	}
	udp.address(t, "seen.check.sidegate.internal", dnsmessage.TypeA, "127.0.0.1", 0)
	if s := status(); s.Bridges[0].ContentFiltering || s.Bridges[0].IPv4Probe.Nonce != "seen" {
		t.Fatalf("probe before Content Filtering: %+v", s)
	}
	serveLabUDP(t, "192.168.20.1:55999", filterIP)
	const filter = "UBIOS_DNSFILTER_JUMP"
	labCommand(t, "iptables", "-t", "nat", "-N", filter)
	labCommand(t, "iptables", "-t", "nat", "-A", filter, "-p", "udp", "--dport", "53", "-j", "REDIRECT", "--to-ports", "55999")
	labCommand(t, "iptables", "-t", "nat", "-I", "PREROUTING", "1", "-i", "br20", "-j", filter)
	// A new tuple must traverse the competing jump. Require a real answer
	// from the dummy resolver, not a lost packet mistaken for a hijack.
	diverted := l.peer.resolver(t, "udp", resolver4)
	diverted.address(t, "diverted.check.sidegate.internal", dnsmessage.TypeA, filterIP, 1800)
	if s := status(); !s.Bridges[0].ContentFiltering || s.Bridges[0].IPv4Probe.Nonce != "seen" {
		t.Fatalf("Content Filtering did not intercept the new nonce: %+v", s)
	}
	labCommand(t, "iptables", "-t", "nat", "-D", "PREROUTING", "-i", "br20", "-j", filter)

	watch := watchFakeWAN(t)
	relay := l.w.dns.bound[smartBridgeKey{target.Slot.ID, "br20"}].relay
	labCheck(t, relay.Close())
	probe := func(stage string) {
		t.Helper()
		if relay.Alive() || !l.observe(t, p).bridgeRouting("br20", true) {
			t.Fatalf("%s: need stopped listener and pref 100 unreachable", stage)
		}
		l.peer.enter(t, func() {
			c, err := net.DialTimeout("tcp4", fake+":443", 750*time.Millisecond)
			if err == nil {
				c.Close()
				t.Fatalf("%s: FakeIP TCP unexpectedly connected", stage)
			}
		})
		watch(stage + " TCP")
		datagram := l.peer.dial(t, "udp", fake+":443")
		sendLab(t, datagram, []byte(stage))
		watch(stage + " UDP")
	}
	probe("listener stopped")
	for _, table := range []string{"mangle", "nat"} {
		labCommand(t, "iptables", "-t", table, "-F", "sidegate-prerouting")
	}
	probe("PREROUTING chains flushed")
}

// This process owns both the DNS listener and the WAL. The parent never
// lets it reach Pool.Close or any of the Worker's normal cleanup.
func TestSmartDNSWALChild(t *testing.T) {
	dir := os.Getenv("SIDEGATE_SMART_DNS_WAL")
	if dir == "" {
		t.Skip("started by TestSmartDNSCrashWALAndColdBootLive")
	}
	l := newSmartLab(t, dir)
	if os.Getenv("SIDEGATE_SHARED") != "" {
		a, b := sharedLabTargets(t)
		l.prepare(t, sharedLabPlan(t, 1, []SlotTarget{a, b}))
	} else {
		l.prepare(t, smartLabPlan(t, 1, smartTarget(t, "")))
	}
	ready := os.NewFile(3, "ready")
	_, err := ready.Write([]byte{1})
	labCheck(t, err)
	ready.Close()
	<-t.Context().Done()
}

func crashDuringDNS(t *testing.T, dir string, check func()) {
	t.Helper()
	ready, signal, err := os.Pipe()
	labCheck(t, err)
	defer ready.Close()
	defer signal.Close()
	cmd := exec.CommandContext(t.Context(), os.Args[0], "-test.run=^TestSmartDNSWALChild$", "-test.timeout=30s")
	cmd.Env = append(os.Environ(), "SIDEGATE_SMART_DNS_WAL="+dir)
	cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
	cmd.ExtraFiles = []*os.File{signal}
	labCheck(t, cmd.Start())
	defer func() {
		if cmd.ProcessState == nil {
			cmd.Process.Kill()
			cmd.Wait()
		}
	}()
	signal.Close()
	labCheck(t, ready.SetReadDeadline(time.Now().Add(20*time.Second)))
	_, err = io.ReadFull(ready, make([]byte, 1))
	labCheck(t, err)
	check()
	labCheck(t, cmd.Process.Kill())
	if err := cmd.Wait(); err == nil || cmd.ProcessState.Sys().(syscall.WaitStatus).Signal() != syscall.SIGKILL {
		t.Fatalf("expected SIGKILL, got %v", err)
	}
}

func verifyLabWAL(t *testing.T, path string, ip netip.Addr) {
	t.Helper()
	now := time.Now()
	recoverPool := func() *smartdns.Pool {
		t.Helper()
		pool, err := smartdns.OpenPool(path, smartdns.PoolOptions{Now: func() time.Time { return now }})
		labCheck(t, err)
		return pool
	}
	pin := func(p *smartdns.Pool) func() {
		t.Helper()
		name, release, ok := p.Pin(ip)
		if !ok || name != "proxy.example" {
			t.Fatalf("replayed %s as %q, want proxy.example", ip, name)
		}
		return release
	}
	// Pin before any allocation: hashing the same name on a fresh boot
	// could otherwise make a completely empty WAL look durable.
	pool := recoverPool()
	pin(pool)()
	labCheck(t, pool.Close())
	valid, err := os.ReadFile(path)
	labCheck(t, err)
	f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0)
	labCheck(t, err)
	_, err = f.WriteString("corrupt\t00000000\n123\tpartial")
	labCheck(t, errors.Join(err, f.Close()))
	pool = recoverPool()
	defer pool.Close()
	release := pin(pool)
	repaired, err := os.ReadFile(path)
	labCheck(t, err)
	if !bytes.Equal(repaired, valid) {
		t.Fatalf("WAL tail survived recovery: %q", repaired)
	}

	// These names share proxy.example's preferred slot in the full pool
	// (FNV-1a modulo 130815). Advance the pool clock, never the VM clock.
	allocate := func(name string) netip.Addr {
		t.Helper()
		addr, err := pool.Allocate(name, smartdns.Holder{Bridge: "br0", Client: ip})
		labCheck(t, err)
		return addr
	}
	now = now.Add(time.Hour)
	if other := allocate("x34574.example"); other == ip {
		t.Fatal("collision evicted an active flow")
	}
	pin(pool)()
	release()
	now = now.Add(time.Hour)
	if other := allocate("x53198.example"); other == ip {
		t.Fatal("retired address reused during quarantine")
	}
	if _, _, ok := pool.Pin(ip); ok {
		t.Fatal("idle mapping survived eviction")
	}
	now = now.Add(smartdns.DefaultQuarantine + time.Second)
	if got := allocate("x93866.example"); got != ip {
		t.Fatalf("expected reuse of %s after quarantine, got %s", ip, got)
	}
}

func TestSmartDNSCrashWALAndColdBootLive(t *testing.T) {
	l := newSmartLab(t, "")
	nativeDNS(t)
	exit := l.exit(t)
	dir := smartRunDir(t)
	d := l.peer.resolver(t, "udp", resolver4)
	var fake string
	crashDuringDNS(t, dir, func() { fake = d.fake(t, "proxy.example") })
	labCommand(t, "./sidegated", "dns-failopen", "--run-dir", dir)
	d.address(t, "proxy.example", dnsmessage.TypeA, wan4, 1800)
	verifyLabWAL(t, filepath.Join(dir, "fakeip.wal"), netip.MustParseAddr(fake))
	t.Logf("recovered %s from tmpfs after SIGKILL and corrupt tail", fake)

	// The parent starts with its own empty run directory. Even with a
	// verified core and a working exit the stale address must reset.
	l.startCore(t, smartLabPlan(t, 1, smartTarget(t, "")))
	watch := watchFakeWAN(t)
	l.peer.reset(t, fake)
	watch("cold boot")
	proxyEcho(t, l.peer, exit, d.fake(t, "proxy.example"))
}

// Direct and Block decisions belong to the gateway. No unit start or
// inbound readback should be needed to apply an edit or report it landed.
func TestSmartDNSLocalPolicyLive(t *testing.T) {
	l := newSmartLab(t, "")
	nativeDNS(t)
	t.Setenv("LAB_CORE_PID", "0")
	var blocked *net.UDPConn
	l.wan.enter(t, func() { blocked = labUDP(t, wan4+":5353") })
	target := smartTarget(t, "")
	target.Rules = []RuleTarget{
		{ID: "block", ListDigest: digestOf("ab"), IPs: []string{wan4 + "/32"}, Selection: domain.Blocked()},
		{ID: "local", ListDigest: digestOf("cd"), Domains: []string{"full:edit.example"}, Selection: domain.Direct()},
	}
	apply := func(generation uint64) {
		t.Helper()
		p, err := NewPlan(generation, []SlotTarget{target}, nil, nil)
		labCheck(t, err)
		if p.NeedsCore(time.Now()) {
			t.Fatal("local-only policy requested Xray")
		}
		l.apply(t, &p)
		r, err := l.w.pass(t.Context(), &p)
		labCheck(t, err)
		s := r.Slots[0]
		if len(r.Steps) != 0 || r.Topology.CorePID != 0 || !s.Applied.IsDirect() ||
			!s.Rules["block"].IsBlocked() || s.Rules["local"] != target.Rules[1].Selection {
			t.Fatalf("local-only pass %+v", r)
		}
	}
	apply(1)
	l.blockedUDP(t, l.udpClient(t, "192.168.20.2"), blocked, target.Slot.ID)
	d := l.peer.resolver(t, "udp", resolver4)
	d.address(t, "edit.example", dnsmessage.TypeA, wan4, 300)
	target.Rules[1].Selection = domain.Blocked()
	apply(2)
	d.negative(t, "edit.example", dnsmessage.TypeA, dnsmessage.RCodeNameError)
	t.Log("IP Block and Direct-to-Block DNS edit applied without Xray or steady-state rewrites")
}
