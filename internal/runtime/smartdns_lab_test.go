//go:build linux && lab

package runtime

import (
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"sidegate/internal/domain"
	"sidegate/internal/netdiag"
)

// An isolated gateway with br20 (192.168.20.1/24, fd20::1/64), a peer
// namespace (.2, ::2), and a matching sidegated binary in the working dir.
func TestSmartDNSKernelLive(t *testing.T) {
	peer := os.Getenv("SIDEGATE_SMART_DNS_PEER")
	if peer == "" {
		t.Skip("requires isolated Smart DNS peer")
	}
	if sameNamespace("/proc/self/ns/net", "/proc/1/ns/net") || sameNamespace("/proc/self/ns/net", "/proc/"+peer+"/ns/net") {
		t.Fatal("expected isolated gateway and peer")
	}
	oldAddrs, oldDump, oldReadRule, oldWriteRule := interfaceAddrs, linkDump, readHostRule, writeHostRule
	interfaceAddrs, linkDump, readHostRule, writeHostRule = readInterfaceAddrs, dumpLinks, getHostRule, setHostRule
	defer func() {
		interfaceAddrs, linkDump, readHostRule, writeHostRule = oldAddrs, oldDump, oldReadRule, oldWriteRule
	}()
	run := func(name string, args ...string) string {
		t.Helper()
		out, err := exec.CommandContext(t.Context(), name, args...).CombinedOutput()
		if err != nil {
			t.Fatalf("%s %v: %v\n%s", name, args, err, out)
		}
		return string(out)
	}
	// Native resolver echo sockets keep real conntrack entries on either family.
	for _, addr := range []string{"192.168.20.1:53", "[fd20::1]:53"} {
		c, err := net.ListenPacket("udp", addr)
		if err != nil {
			t.Fatal(err)
		}
		defer c.Close()
		go func() {
			var buf [512]byte
			for {
				n, src, err := c.ReadFrom(buf[:])
				if err != nil {
					return
				}
				c.WriteTo(buf[:n], src)
			}
		}()
	}
	run("iptables", "-t", "nat", "-A", "PREROUTING", "-i", "br20", "-p", "tcp", "--dport", "53", "-j", "REDIRECT", "--to-ports", "55999")
	run("ip6tables", "-A", "INPUT", "-m", "conntrack", "--ctstate", "ESTABLISHED", "-j", "ACCEPT")
	tgt := smartTarget(t, "")
	servers := lanServers(t)
	hop := vlessHop(t, "root", "198.51.100.1", "")
	hop.TLS.PinnedCertSHA256 = nil
	servers[testRef("srv")] = testServer(t, hop)
	plan, err := NewPlan(1, []SlotTarget{tgt}, servers, nil)
	if err != nil {
		t.Fatal(err)
	}
	w, err := Open(Options{DataDir: t.TempDir(), RunDir: shortDir(t)})
	if err != nil {
		t.Fatal(err)
	}
	defer w.stopSmartDNS()
	w.gates.take(&plan)
	prep := func() {
		t.Helper()
		var r Report
		base := plan.kernel(func(SlotTarget) bool { return false }, true)
		if _, err := w.prepareSmartDNS(t.Context(), &plan, &r, base, w.kernel.render(base)); err != nil {
			t.Fatal(err)
		}
		t.Log(r.Steps)
	}
	sample := func() kernelObs {
		t.Helper()
		obs := w.kernel.observe(t.Context(), w.kernel.render(plan.kernel(func(SlotTarget) bool { return false }, true)))
		if obs.readErr != nil {
			t.Fatal(obs.readErr)
		}
		return obs
	}
	queries := func(redirected bool) {
		t.Helper()
		run("nsenter", "-t", peer, "-n", "python3", "-c", fmt.Sprintf(`
import socket
wire=bytes.fromhex("abcd01000001000000000000")+b"\x03hit\x05check\x08sidegate\x08internal\x00\x00\x01\x00\x01"
for af,src,dst in [(2,"192.168.20.2","192.168.20.1"),(10,"fd20::2","fd20::1")]:
    with socket.socket(af,socket.SOCK_DGRAM) as s:
        s.settimeout(2)
        s.bind((src,40530))
        s.connect((dst,53))
        s.send(wire)
        answer=s.recv(512)
        assert (answer.endswith(b"\x7f\x00\x00\x01") if "%t"=="true" else answer==wire),answer
`, redirected))
	}
	id := func(family uint8, source string, port uint16) uint32 {
		t.Helper()
		entries, err := netdiag.DumpConntrack(family)
		if err != nil {
			t.Fatal(err)
		}
		for _, e := range entries {
			if e.Orig.SrcIP.String() == source && e.Orig.SrcPort == port && e.Orig.DstPort == 53 {
				return e.ID
			}
		}
		return 0
	}
	queries(false)
	run("python3", "-c", "import socket;s=socket.socket(2,2);s.bind(('192.168.20.1',40531));s.settimeout(2);s.sendto(b'native',('192.168.20.1',53));s.recv(99)")
	gateway := id(netdiag.AFInet, "192.168.20.1", 40531)
	if gateway == 0 {
		t.Fatal("missing gateway flow")
	}
	check := func(expect bool) {
		t.Helper()
		if id(netdiag.AFInet, "192.168.20.1", 40531) != gateway {
			t.Fatal("gateway flow changed")
		}
		if (id(netdiag.AFInet, "192.168.20.2", 40530) != 0) != expect || (id(netdiag.AFInet6, "fd20::2", 40530) != 0) != expect {
			t.Fatalf("expected client tuples present=%v\n%s\n%s", expect, run("conntrack", "-L"), run("conntrack", "-L", "-f", "ipv6"))
		}
	}
	check(true)
	prep()
	check(false)
	queries(true)
	check(true)
	obs := sample()
	s, code := w.smartStatus(tgt, obs)
	if code != "" || !s.DNSReady || !s.Bridges[0].IPv6Redirect || s.ProxyReady || dnsPackets(t, "iptables", "br20") == 0 || dnsPackets(t, "ip6tables", "br20") == 0 || s.Bridges[0].IPv4Probe.Nonce != "hit" || s.Bridges[0].IPv6Probe.Nonce != "hit" {
		t.Fatalf("status %+v code %s\n%v", s, code, obs.chains)
	}
	if err := CloseGates(t.Context(), w.dns.options.RunDir); err != nil {
		t.Fatal(err)
	}
	queries(true)
	run("nsenter", "-t", peer, "-n", "python3", "-c", `
import socket
with socket.socket(2,2) as s:
    s.settimeout(2)
    s.connect(("198.18.1.2",443))
    s.send(b"quic")
    try: s.recv(512)
    except ConnectionRefusedError: pass
    else: raise AssertionError("expected reverse NAT ICMP rejection")
with socket.socket() as s:
    s.settimeout(2)
    try:
        s.connect(("198.18.1.2",53))
        s.recv(512)
    except ConnectionResetError: pass
    else: raise AssertionError("unmapped TCP did not reset")
`)
	nat := run("iptables-save", "-c", "-t", "nat")
	if !strings.Contains(nat, "[0:0] -A PREROUTING -i br20 -p tcp -m tcp --dport 53 -j REDIRECT --to-ports 55999") || !strings.Contains(nat, "[1:") {
		t.Fatal(nat)
	}
	t.Log(nat)

	// Give the Worker a real core with an isolated unit reader. No test
	// command reaches the VM's systemd or its actual gateway services.
	bin := t.TempDir()
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
	unit := func(body string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(bin, "systemctl"), []byte("#!/bin/sh\n"+body), 0755); err != nil {
			t.Fatal(err)
		}
	}
	unit("exit 1")
	blind := func() {
		t.Helper()
		w.coreRead.at = time.Now().Add(-2 * readBound)
		report, err := w.pass(t.Context(), &plan)
		if err == nil || !report.Slots[0].SmartDNS.DNSReady || report.Slots[0].SmartDNS.ProxyReady {
			t.Fatalf("blind core: %+v, %v", report, err)
		}
	}
	blind()
	if os.Getenv("XRAY_BIN") != "" {
		w.core.binary = xrayBin(t)
		defer w.core.api.closeIdle()
		defer w.core.reads.Wait()
		if err := prepareSockets(w.core.sockets); err != nil {
			t.Fatal(err)
		}
		cp := w.corePlan(plan, time.Now(), nil)
		x := startXrayEnv(t, decode(t, must(render(cp, w.core.sockets))), []string{assetEnv(w.core.geoDir)})
		unit(fmt.Sprintf("[ \"$1\" = show ] || exit 1\necho ActiveState=active\necho MainPID=%d\necho InvocationID=live", x.Pid))
		report, err := w.pass(t.Context(), &plan)
		if err != nil || !report.Slots[0].SmartDNS.ProxyReady {
			t.Fatalf("real core: %+v, %v", report, err)
		}
		query := func() string {
			return strings.TrimSpace(run("nsenter", "-t", peer, "-n", "dig", "+short", "+tries=1", "+time=2", "@192.168.20.1", "proxy.example", "A"))
		}
		ip := query()
		if !strings.HasPrefix(ip, "198.18.") && !strings.HasPrefix(ip, "198.19.") {
			t.Fatalf("unexpected A %q", ip)
		}
		if err := x.Kill(); err != nil {
			t.Fatal(err)
		}
		unit("exit 1")
		blind()
		if got := query(); got != ip {
			t.Fatalf("core outage changed %s to %s", ip, got)
		}
		t.Logf("pinned core readback and outage retained %s", ip)
	}
	run("./sidegated", "dns-failopen", "--run-dir", w.dns.options.RunDir)
	check(false)
	queries(false)
	for _, ref := range []chainRef{natPrerouting, natPrerouting6, filterInput, filterInput6, manglePrerouting} {
		open := w.kernel.render(plan.kernel(func(SlotTarget) bool { return false }, true))
		if got := sample().chains[ref]; !slices.Equal(got, open.chains[ref]) {
			t.Fatalf("after crash hook %v: %v", ref, got)
		}
	}
	if !sample().bridgeRouting("br20", true) {
		t.Fatal("lost routing on fail-open")
	}
	prep()
	check(false)
	queries(true)
	if err := w.stopSmartDNS(); err != nil {
		t.Fatal(err)
	}

	check(false)
	queries(false)
	if !sample().bridgeRouting("br20", true) {
		t.Fatal("lost guard on shutdown")
	}
	// With a restricted list, a native client on the same bridge must
	// retain its exact tuple through both directions of the transition.
	run("nsenter", "-t", peer, "-n", "ip", "addr", "add", "192.168.20.3/24", "dev", "client")
	run("nsenter", "-t", peer, "-n", "python3", "-c", "import socket;s=socket.socket(2,2);s.bind(('192.168.20.3',40530));s.settimeout(2);s.sendto(b'excluded',('192.168.20.1',53));s.recv(99)")
	excluded := id(netdiag.AFInet, "192.168.20.3", 40530)
	v6 := id(netdiag.AFInet6, "fd20::2", 40530)
	if excluded == 0 || v6 == 0 {
		t.Fatal("no excluded flow")
	}
	tgt = smartTarget(t, "192.168.20.2/32")
	next, err := NewPlan(2, []SlotTarget{tgt}, servers, nil)
	if err != nil {
		t.Fatal(err)
	}
	plan = next
	w.gates.take(&plan)
	blind()
	if id(netdiag.AFInet, "192.168.20.2", 40530) != 0 || id(netdiag.AFInet, "192.168.20.3", 40530) != excluded || id(netdiag.AFInet6, "fd20::2", 40530) != v6 {
		t.Fatal("restricted recovery crossed client scope")
	}
	run("nsenter", "-t", peer, "-n", "dig", "+short", "+tries=1", "+time=2", "-b", "192.168.20.2#40530", "@192.168.20.1", "allowed.check.sidegate.internal", "A")
	if id(netdiag.AFInet, "192.168.20.2", 40530) == 0 {
		t.Fatal("no allowed DNS tuple")
	}
	run("ip", "route", "add", "blackhole", "198.19.8.0/24", "table", "333")
	report, _ := w.pass(t.Context(), &plan)
	if report.Slots[0].ErrorCode != ErrorCodeSmartDNSOverlap || report.Slots[0].SmartDNS.DNSReady {
		t.Fatalf("overlap: %+v", report)
	}
	if id(netdiag.AFInet, "192.168.20.2", 40530) != 0 || id(netdiag.AFInet, "192.168.20.3", 40530) != excluded || id(netdiag.AFInet6, "fd20::2", 40530) != v6 {
		t.Fatal("restricted fail-open crossed client scope")
	}
	run("ip", "route", "del", "blackhole", "198.19.8.0/24", "table", "333")
	blind()
	removed, err := NewPlan(3, nil, nil, []domain.Slot{tgt.Slot})
	if err != nil {
		t.Fatal(err)
	}
	w.gates.take(&removed)
	report, _ = w.pass(t.Context(), &removed)
	if !slices.Contains(report.Deleted, tgt.Slot.ID) || !slices.Contains(sample().rules, smartDNSGuardRule()) {
		t.Fatalf("removal lost cached guard: %+v", report)
	}
	uninstall := w.kernel.render(kernelWant{})
	after, _, err := w.kernel.converge(t.Context(), uninstall, sample(), nil)
	if err != nil || after.readErr != nil || len(diff(uninstall, after)) != 0 {
		t.Fatalf("teardown: %v %v %v", err, after.readErr, diff(uninstall, after))
	}
}
