//go:build linux && lab

package runtime

import (
	"errors"
	"io"
	"net"
	"net/netip"
	"os"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"golang.org/x/net/dns/dnsmessage"

	"sidegate/internal/domain"
	"sidegate/internal/netdiag"
)

// Run via lab/verify-smartdns.sh. The gateway, two LAN peers and WAN each
// have a private network namespace. The WAN exit only serves this test.
func TestSmartDNSIPSetLive(t *testing.T) {
	l := newSmartLab(t, "")
	w := l.w
	nativeDNS(t)
	const (
		client  = "192.168.20.2"
		blocked = "11.0.0.12"
		flip    = "11.0.0.20"
		native  = "11.0.0.24"
	)
	var payload, changing *net.TCPListener
	var proxyUDP, blockedUDP *net.UDPConn
	cert, key, _ := smartLabCert(t)
	l.wan.enter(t, func() {
		for _, ip := range []string{blocked, flip, native} {
			labCommand(t, "ip", "addr", "add", ip+"/32", "dev", "web")
		}
		payload = labListen(t, wan4+":8443")
		changing = labListen(t, flip+":8443")
		for _, ip := range []string{wan4, blocked} {
			labUDP(t, ip+":443")
		}
		proxyUDP, blockedUDP = labUDP(t, wan4+":5353"), labUDP(t, blocked+":5353")
		startXray(t, obj{
			"inbounds": []obj{{"listen": wan4, "port": exitPort, "protocol": "vless",
				"settings": obj{"decryption": "none", "clients": []obj{{"id": liveUser}}},
				"streamSettings": obj{"network": "raw", "security": "tls",
					"tlsSettings": obj{"certificates": []obj{{"certificate": cert, "key": key}}}}}},
			"outbounds": []obj{{"protocol": "freedom", "sendThrough": wan4}},
		})
	})

	labCommand(t, "ip", "route", "add", "blackhole", "198.19.1.0/24", "table", "333")
	labCommand(t, "ipset", "create", "sg4_111111111111", "hash:net")
	labCommand(t, "ipset", "create", "sg4_222222222222_next", "hash:net")
	labCommand(t, "ipset", "create", "sg4_foreign", "hash:net")
	target := smartTarget(t, "")
	target.Rules = []RuleTarget{
		{ID: "native", ListDigest: digestOf("ab"), IPs: []string{"11.0.0.16/29", native + "/32"}, Selection: domain.Direct()},
		{ID: "proxy", ListDigest: digestOf("cd"), IPs: []string{wan4 + "/32", flip + "/32", "11.0.0.24/29", "11.0.0.1/32"}, Selection: domain.Serving(testRef("srv"))},
		{ID: "block", ListDigest: digestOf("ef"), IPs: []string{blocked + "/31"}, Selection: domain.Blocked()},
	}
	p := smartLabPlan(t, 1, target)
	apply := func(ready bool) Report {
		t.Helper()
		w.gates.take(p)
		report, err := w.pass(t.Context(), p)
		if (err == nil) != ready || len(report.Slots) != 1 {
			t.Fatalf("pass %+v, %v", report, err)
		}
		s := report.Slots[0]
		if d := s.SmartDNS; d == nil || d.DNSEnabled || !d.IPEnabled || !d.DNSReady || d.Bridges[0].IPv6Redirect ||
			d.ProxyReady != ready || s.Phase != Ready || !s.NetworkEstablished || s.ErrorCode != "" {
			t.Fatalf("bridge %+v, status %+v, err %v, steps %v", s, d, err, report.Steps)
		}
		return report
	}
	start := func() *os.Process {
		t.Helper()
		labCheck(t, prepareSockets(w.core.sockets))
		config, err := render(w.corePlan(*p, time.Now(), nil), w.core.sockets)
		labCheck(t, err)
		labCheck(t, writeAtomic(w.core.configPath, config))
		x := startXrayEnv(t, decode(t, config), []string{assetEnv(w.core.geoDir)})
		t.Setenv("LAB_CORE_PID", strconv.Itoa(x.Pid))
		apply(true)
		return x
	}
	check := func() string {
		t.Helper()
		obs := l.observe(t, p)
		labCheck(t, obs.ipsetErr)
		base := p.kernel(func(SlotTarget) bool { return false }, true)
		base.local = obs.local
		spec := w.kernel.render(w.dnsShape(base, obs, false))
		b := w.dns.bound[smartBridgeKey{target.Slot.ID, "br20"}]
		name := ipSetName(b.ipMatcher)
		if b.listener != nil || w.dns.pool != nil || len(obs.ipsets) != 1 || obs.ipsets[name].references == 0 ||
			!ready(spec, obs, target.Slot.ID) || len(diff(spec, obs)) != 0 || slices.Contains(obs.rules, smartDNSGuardRule()) {
			t.Fatalf("kernel readback: sets %v rules %v changes %v\n%v", obs.ipsets, obs.rules, diff(spec, obs), obs.chains)
		}
		for _, ref := range []chainRef{natPrerouting, natPrerouting6, filterInput, filterInput6, manglePrerouting} {
			lines := strings.Join(obs.chains[ref], "\n")
			if strings.Contains(lines, "--dport 53 ") || strings.Contains(lines, "--ctorigdstport 53 ") || strings.Contains(lines, "198.18.") {
				t.Fatalf("DNS interception in %s: %s", ref.table, lines)
			}
		}
		for _, line := range obs.chains[filterInput] {
			t.Log(line)
		}
		return name
	}
	core := start()
	old := check()
	if r := apply(true); len(r.Steps) != 0 {
		t.Fatalf("steady state rewrote %v", r.Steps)
	}
	for _, dst := range []string{resolver4, resolver6} {
		for _, network := range []string{"tcp", "udp"} {
			l.peer.resolver(t, network, dst).address(t, "proxy.example", dnsmessage.TypeA, wan4, 1800)
		}
	}
	t.Log("IP-only bridge used native IPv4 and IPv6 resolvers over TCP and UDP")
	for ip, want := range map[string]bool{wan4: true, blocked: true, flip: false, native: false, "11.0.0.25": true, "11.0.0.1": false} {
		_, err := w.kernel.run(t.Context(), nil, "ipset", "test", old, ip)
		if (err == nil) != want {
			t.Fatalf("ipset %s %s want %v, got %v", old, ip, want, err)
		}
	}
	direct := l.direct(t, native, client)
	direct("before restart")
	block := func() {
		t.Helper()
		l.peer.reset(t, blocked)
		select {
		case e := <-l.blocks:
			if e.ClientIP.String() != client || e.Network != "tcp" || e.Domain != blocked+":8443" || e.RuleID != "block" || e.Bridge != "br20" || e.Slot != target.Slot.ID || e.At.IsZero() {
				t.Fatalf("block event %+v", e)
			}
		default:
			t.Fatal("missing block event")
		}
	}
	block()
	for _, ip := range []string{blocked, wan4} {
		l.peer.quicRefused(t, ip)
	}
	clientUDP := l.udpClient(t, client)
	l.blockedUDP(t, clientUDP, blockedUDP, target.Slot.ID)
	udpExchange(t, clientUDP, proxyUDP, wan4+":5353", wan4, []byte("proxy"))
	t.Log("UDP/5353 arrived from the VLESS exit, Block dropped and reported UDP")
	labCheck(t, core.Kill())
	t.Setenv("LAB_CORE_PID", "")
	w.coreRead.at = time.Now().Add(-2 * readBound)
	apply(false)
	block()
	l.peer.reset(t, wan4)
	direct("during outage")
	core = start()
	direct("after restart")
	t.Log("Direct TCP and UDP survived Xray restart, Block reset TCP and recorded both hits, UDP/443 returned ECONNREFUSED")

	c, server := proxyStream(t, l.peer, payload, wan4)
	transferLab(t, c, server, "upload")
	checkLabSplice(t, c, server)
	transferLab(t, server, c, "download")

	// The broad Direct wins over flip/32. Keep a second VLAN's connection
	// to the very same destination live while enrolling only br20.
	first := l.peer.dial(t, "tcp", flip+":8443")
	labAccept(t, changing, client)
	other := l.peer2.dial(t, "tcp", flip+":8443")
	labAccept(t, changing, "192.168.21.2")
	tuple := func(c net.Conn) uint32 {
		t.Helper()
		dump, err := netdiag.DumpConntrack(netdiag.AFInet)
		labCheck(t, err)
		for _, e := range dump {
			o := e.Orig
			if o.Proto == syscall.IPPROTO_TCP && o.DstIP.String() == flip && o.DstPort == 8443 &&
				netip.AddrPortFrom(o.SrcIP, o.SrcPort) == c.LocalAddr().(*net.TCPAddr).AddrPort() {
				return e.ID
			}
		}
		return 0
	}
	untouched := tuple(other)
	if tuple(first) == 0 || untouched == 0 {
		t.Fatal("native TCP tuples missing before revision")
	}
	target.Rules[0].IPs = []string{native + "/32"}
	target.Rules[0].ListDigest = digestOf("12")
	p = smartLabPlan(t, 2, target)
	report := apply(true)
	next := check()
	if old == next || tuple(first) != 0 || tuple(other) != untouched {
		t.Fatalf("set switch %s -> %s, tuples %d %d, steps %v", old, next, tuple(first), tuple(other), report.Steps)
	}
	labCheck(t, first.SetDeadline(time.Now().Add(2*time.Second)))
	_, err := first.Write([]byte("old flow"))
	if err == nil {
		_, err = first.Read(make([]byte, 1))
	}
	if !errors.Is(err, syscall.ECONNRESET) {
		t.Fatalf("Direct to Proxy did not reset the old flow: %v", err)
	}
	ended := func(c net.Conn) {
		t.Helper()
		labCheck(t, c.SetReadDeadline(time.Now().Add(2*time.Second)))
		if _, err := c.Read(make([]byte, 1)); !errors.Is(err, io.EOF) && !errors.Is(err, syscall.ECONNRESET) {
			t.Fatalf("a relayed session outlived the edit that moved it: %v", err)
		}
	}
	// The sweep took its conntrack entry too, and the rule it is on still takes it.
	transferLab(t, c, server, "upload across the edit")
	proxyEcho(t, l.peer, changing, flip)
	direct("after edit")
	t.Logf("Direct precedence in both orders, %s -> %s, old flow reset and br21 conntrack ID preserved", old, next)

	taken, _ := proxyStream(t, l.peer, changing, flip)
	labCommand(t, "ip", "addr", "add", flip+"/32", "dev", "lo")
	apply(true)
	if again := check(); again == next {
		t.Fatalf("the gateway's own %s is still in %s", flip, again)
	}
	ended(taken)
	labCheck(t, c.SetDeadline(time.Now().Add(15*time.Second)))
	labCheck(t, server.SetDeadline(time.Now().Add(15*time.Second)))
	transferLab(t, server, c, "download across a new address of the gateway's")
	labCommand(t, "ip", "addr", "del", flip+"/32", "dev", "lo")

	labCheck(t, core.Kill())
	t.Setenv("LAB_CORE_PID", "0")
	labCheck(t, w.stopSmartDNS())
	// Uninstall starts a fresh worker with no in-memory set inventory.
	uninstall, err := Open(Options{DataDir: t.TempDir(), RunDir: smartRunDir(t), Teardown: true})
	labCheck(t, err)
	empty, err := NewPlan(3, nil, nil, []domain.Slot{target.Slot})
	labCheck(t, err)
	uninstall.gates.take(&empty)
	r, err := uninstall.pass(t.Context(), &empty)
	labCheck(t, err)
	after := uninstall.kernel.observe(t.Context(), kernelSpec{})
	labCheck(t, after.readErr)
	if len(diff(kernelSpec{}, after)) != 0 || strings.TrimSpace(labCommand(t, "ipset", "list", "-n")) != "sg4_foreign" {
		t.Fatalf("teardown left kernel state %+v", after)
	}
	t.Logf("teardown %v", r.Steps)
}
