package runtime

import (
	"context"
	"encoding/binary"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"sidegate/internal/domain"
)

// B09 repros: the core's owner guard must read back before the core runs (C02), a slot whose /30 the
// gateway already uses or UniFi refused writes no DROP (C07), and the API and the probe inbound are
// root-only Unix sockets under the run dir that the daemon dials and redials with each new core (W07).

// shortDir is a directory whose socket paths fit sun_path on every platform the tests run on.
func shortDir(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("/tmp", "sg")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	return dir
}

// socketCore serves an h2c gRPC core at path the way Xray's API does, a length-prefixed protobuf body
// and grpc-status in the trailers, answering each call as answer does. It counts the connections it
// accepts.
func socketCore(t *testing.T, path string, answer func(method string, req []byte) ([]byte, string)) func() int {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	l, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	accepted := 0
	counted := &countingListener{Listener: l, accepted: func() { mu.Lock(); accepted++; mu.Unlock() }}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if r.ProtoMajor != 2 || len(body) < 5 {
			http.Error(w, "not grpc", http.StatusBadRequest)
			return
		}
		resp, status := answer(r.URL.Path[1:], body[5:])
		w.Header().Set("Content-Type", "application/grpc")
		w.Header().Set("Trailer", "Grpc-Status, Grpc-Message")
		w.Write(append(binary.BigEndian.AppendUint32([]byte{0}, uint32(len(resp))), resp...))
		w.Header().Set("Grpc-Status", status)
		if status != "0" {
			w.Header().Set("Grpc-Message", "app/router: cannot find tag")
		}
	})}
	srv.Protocols = new(http.Protocols)
	srv.Protocols.SetUnencryptedHTTP2(true)
	go srv.Serve(counted)
	t.Cleanup(func() { srv.Close() })
	return func() int { mu.Lock(); defer mu.Unlock(); return accepted }
}

type countingListener struct {
	net.Listener
	accepted func()
}

func (l *countingListener) Accept() (net.Conn, error) {
	c, err := l.Listener.Accept()
	if err == nil {
		l.accepted()
	}
	return c, err
}

// flushedSave is what tool's -save prints of spec once a rebuild has emptied the named chains.
func flushedSave(spec kernelSpec, tool string, chains ...string) string {
	var out []string
	for _, line := range strings.Split(saveOf(spec, tool), "\n") {
		if !slices.ContainsFunc(chains, func(c string) bool { return strings.HasPrefix(line, "-A "+c+" ") }) {
			out = append(out, line)
		}
	}
	return strings.Join(out, "\n")
}

// guardKernel is a kernel holding slot1's link, whose tools read files in dir: iptables-save prints
// dir/iptables with filter's sidegate-input and sidegate-output flushed, each restore appends its
// payload to dir/restored, and wg fails while dir/wg-fails exists.
func guardKernel(t *testing.T) (*kernel, kernelSpec, string) {
	t.Helper()
	dir := t.TempDir()
	write := func(name, body string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(filepath.Join(dir, name)), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	k := &kernel{gateLock: filepath.Join(dir, "gates.lock"), gates: &gates{write: func(string, bool) error { return nil }}}
	p := labPlumbing(1, false)
	spec := k.render(kernelWant{slots: []plumbing{p}, core: true})
	a := p.Allocation
	write("dump", fmt.Sprintf("%s\tpublic\t%d\toff\n%s\t(none)\t(none)\t%s\t0\t0\t0\t%s\n", p.HostKey.Reveal(), a.PeerListenPort, a.Keys.ClientPublic, a.Tunnel, peerKeepalive))
	write("iptables", flushedSave(spec, "iptables", "sidegate-input", "sidegate-output"))
	write("ip6tables", saveOf(spec, "ip6tables"))
	write("rules", strings.Join(spec.rules, "\n")+"\n")
	write("routes", "2 default dev lo proto 85 scope 254\n")
	write("bin/wg", "#!/bin/sh\n[ -e "+dir+"/wg-fails ] && { echo wedged >&2; exit 1; }\ncat "+dir+"/dump\n")
	write("bin/iptables-save", "#!/bin/sh\ncat "+dir+"/iptables\n")
	write("bin/ip6tables-save", "#!/bin/sh\ncat "+dir+"/ip6tables\n")
	write("bin/iptables-restore", "#!/bin/sh\ncat >>"+dir+"/restored\n")
	write("bin/ip6tables-restore", "#!/bin/sh\ncat >>"+dir+"/restored\n")
	write("bin/ip", "#!/bin/sh\ncase \"$*\" in\n'-N rule show') cat "+dir+"/rules ;;\n'-N route show table 100') cat "+dir+"/routes ;;\n*) exit 0 ;;\nesac\n")
	t.Setenv("PATH", filepath.Join(dir, "bin")+string(os.PathListSeparator)+os.Getenv("PATH"))
	write("sys/pxa1/netdev_group", fmt.Sprintf("%d\n", linkGroup))
	write("sys/pxa1/flags", "0x1002\n")
	write("proc/all/rp_filter", "0\n")
	write("proc/pxa1/accept_local", "1\n")
	write("proc/pxa1/rp_filter", "0\n")
	savedSys, savedProc := sysNet, procConf
	sysNet, procConf = filepath.Join(dir, "sys"), filepath.Join(dir, "proc")
	t.Cleanup(func() { sysNet, procConf = savedSys, savedProc })
	return k, spec, dir
}

// C02: a UniFi rebuild flushed the guard. While the kernel reads a conflict, or its read fails past the
// chains, converge still writes the guard chain and its jump. It leaves every other chain alone when what
// every slot shares conflicts or went unread, and repairs them past a fault of the links' own.
func TestB09_C02_ConvergeRestoresTheGuardThroughAConflictOrAFailedRead(t *testing.T) {
	for name, c := range map[string]struct {
		file, body string
		shared     bool
	}{
		"conflict: all.rp_filter=1": {file: "proc/all/rp_filter", body: "1\n"},
		"conflict: foreign rule":    {file: "rules", body: "50:\tfrom all lookup 52\n" + markRule() + "\n" + ingressRule("pxa1") + "\n"},
		"conflict: foreign route":   {file: "routes", body: "2 192.0.2.1 dev lo proto 85 scope 254\n", shared: true},
		"link unread":               {file: "wg-fails"},
		"rules unread":              {file: "rules", body: "garbled\n", shared: true},
	} {
		t.Run(name, func(t *testing.T) {
			k, spec, dir := guardKernel(t)
			if err := os.WriteFile(filepath.Join(dir, c.file), []byte(c.body), 0o644); err != nil {
				t.Fatal(err)
			}
			have := k.observe(context.Background(), spec)
			_, steps, _ := k.converge(context.Background(), spec, have, nil)
			restored, _ := os.ReadFile(filepath.Join(dir, "restored"))
			if !slices.Contains(steps, "iptables filter sidegate-output write") || !strings.Contains(string(restored), ":sidegate-output - [0:0]\n") {
				t.Errorf("the core runs with no owner guard: steps %q, restored %q", steps, restored)
			}
			if strings.Contains(string(restored), "sidegate-input") == c.shared {
				t.Errorf("a chain that is no guard: written %t, want %t: %q", c.shared, !c.shared, restored)
			}
		})
	}
}

// guardRig is a coreRig whose guard a rebuild flushed and whose restores never land unless land
// exists, when each restore puts the whole spec back. systemctl records every verb, and a start or a
// stop changes the unit as systemd would.
func guardRig(t *testing.T, running bool) *coreRig {
	t.Helper()
	r := newCoreRig(t)
	targets := []SlotTarget{workerTarget(r.slots[0], domain.Serving(testRef("srv")), Passage{}), workerTarget(r.slots[1], domain.Serving(testRef("srv")), Passage{})}
	spec := (&kernel{}).render(Plan{slots: targets}.kernel(func(SlotTarget) bool { return false }, true))
	r.write("whole", saveOf(spec, "iptables"))
	r.write("kernel/iptables", flushedSave(spec, "iptables", "sidegate-output"))
	for _, tool := range []string{"iptables-restore", "ip6tables-restore"} {
		r.write("bin/"+tool, "#!/bin/sh\ncat >>"+r.path("restored")+"\n[ -e "+r.path("land")+" ] && cp "+r.path("whole")+" "+r.path("kernel/iptables")+"\nexit 0\n")
	}
	r.write("bin/systemctl", "#!/bin/sh\necho \"$*\" >>"+r.path("systemctl.calls")+"\n"+
		"case \"$1\" in\nshow) cat "+r.path("unit")+" ;;\n"+
		"start|restart) printf 'ActiveState=active\\nMainPID=4002\\nInvocationID=e2\\n' >"+r.path("unit")+" ;;\n"+
		"stop) printf 'ActiveState=inactive\\nMainPID=0\\nInvocationID=\\n' >"+r.path("unit")+" ;;\nesac\nexit 0\n")
	if !running {
		r.write("unit", "ActiveState=inactive\nMainPID=0\nInvocationID=\n")
	}
	r.w.core.judged.Store(book(map[domain.ServerRef]verdict{testRef("srv"): {state: verdictAccepted}, testRef("next"): {state: verdictAccepted}}))
	return r
}

func (r *coreRig) systemctlCalls() string {
	b, _ := os.ReadFile(r.path("systemctl.calls"))
	return string(b)
}

// C02: a core that isn't running doesn't start until its guard reads back first in OUTPUT, whatever the
// kernel conflicts with, and starts once it does.
func TestB09_C02_TheCoreStartsOnlyOnceItsGuardReadsBack(t *testing.T) {
	r := guardRig(t, false)
	r.write("proc/all/rp_filter", "1\n")
	p := r.plan(1, Passage{}, Passage{})
	r.pass(p)
	if calls := r.systemctlCalls(); strings.Contains(calls, "start "+CoreUnitName) {
		t.Fatalf("the core started with its guard unread: %q", calls)
	}
	r.write("land", "")
	r.pass(p)
	if calls := r.systemctlCalls(); !strings.Contains(calls, "start "+CoreUnitName) {
		t.Fatalf("the core never started once its guard read back: %q", calls)
	}
}

// C02: a running core whose guard is gone, and whose rewrite doesn't read back, is stopped.
func TestB09_C02_ARunningCoreStopsWhileItsGuardDoesNotReadBack(t *testing.T) {
	r := guardRig(t, true)
	r.pass(r.plan(1, Passage{}, Passage{}))
	if calls := r.systemctlCalls(); !strings.Contains(calls, "stop "+CoreUnitName) {
		t.Fatalf("the core kept running with no guard in OUTPUT: %q", calls)
	}
}

// C07: a slot UniFi refused has no client in its /30, so nothing there is ours to drop, and its listener
// port may be UniFi's own. Its link still gets its listener and egress rules only when plumbed.
func TestB09_C07_ASlotUniFiRefusedWritesNoDrop(t *testing.T) {
	refused, plumbed := workerSlot("slot1", 1), workerSlot("slot2", 2)
	plumbed.Allocation.Tunnel = netip.MustParsePrefix("10.200.0.4/30")
	plan, err := NewPlan(1, []SlotTarget{
		workerTarget(refused, domain.Closed(domain.PlumbingUnavailable), Passage{}),
		workerTarget(plumbed, domain.Direct(), Passage{}),
	}, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	spec := (&kernel{}).render(plan.kernel(func(SlotTarget) bool { return false }, true))
	for _, ref := range ownedChains {
		for _, line := range spec.chains[ref] {
			if strings.Contains(line, refused.Allocation.Tunnel.String()) || strings.Contains(line, fmt.Sprintf("--dport %d ", refused.Allocation.PeerListenPort)) {
				t.Errorf("a slot UniFi refused renders %q in %s %s", line, ref.tool, ref.chain)
			}
		}
	}
	if !slices.Contains(spec.chains[filterOutput], "-A sidegate-output -s "+plumbed.Allocation.Tunnel.String()+" ! -o lo -j DROP") {
		t.Errorf("a plumbed slot lost its egress DROP: %q", spec.chains[filterOutput])
	}
}

// W07: the API and the probe inbound listen on filesystem sockets in a root-only directory under the run
// dir, with Xray's 0600 suffix, never on loopback TCP and never on an abstract socket.
func TestB09_W07_TheCoreListensOnSocketsUnderTheRunDir(t *testing.T) {
	run := t.TempDir()
	x := newXray(Options{DataDir: t.TempDir(), RunDir: run})
	ref := testRef("srv")
	cp := corePlan{Servers: map[domain.ServerRef]domain.Server{ref: testServer(t, vlessHop(t, "root", "198.51.100.1", ""))}, Probes: []domain.ServerRef{ref}}
	r, err := x.config(cp)
	if err != nil {
		t.Fatal(err)
	}
	config := decode(t, r.config)
	if got, want := config["api"].(map[string]any)["listen"], filepath.Join(run, "core", "api.sock")+",0600"; got != want {
		t.Errorf("api listens on %v, want %s", got, want)
	}
	var probe map[string]any
	for _, in := range config["inbounds"].([]any) {
		if in.(map[string]any)["tag"] == probeTag {
			probe = in.(map[string]any)
		}
	}
	if got, want := probe["listen"], filepath.Join(run, "core", "probe.sock")+",0600"; got != want || probe["port"] != nil {
		t.Errorf("the probe inbound listens on %v port %v, want %s and no port", got, probe["port"], want)
	}
	if strings.Contains(string(r.config), "10085") || strings.Contains(string(r.config), "10086") || strings.Contains(string(r.config), `"@`) {
		t.Errorf("the config keeps a loopback or abstract listener:\n%s", r.config)
	}
}

// W07: the daemon reads the API over its socket, and `xray api` dials it as unix://.
func TestB09_W07_TheDaemonDialsTheAPISocket(t *testing.T) {
	run := shortDir(t)
	x := newXray(Options{DataDir: t.TempDir(), RunDir: run})
	socketCore(t, filepath.Join(run, "core", "api.sock"), func(method string, _ []byte) ([]byte, string) {
		return pbBytes(nil, 1, pbString(nil, 1, probeTag)), "0"
	})
	if tags, err := x.api.listInbounds(context.Background()); err != nil || !slices.Equal(tags, []string{probeTag}) {
		t.Errorf("listing over the socket: %v, %v", tags, err)
	}

	calls := filepath.Join(t.TempDir(), "calls")
	x.binary = filepath.Join(t.TempDir(), "xray")
	if err := os.WriteFile(x.binary, []byte("#!/bin/sh\necho \"$*\" >>"+calls+"\ncat >/dev/null\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := passOn(x).addConfig(context.Background(), noSlot, "ado", obj{"outbounds": []obj{}}); err != nil {
		t.Fatal(err)
	}
	got, _ := os.ReadFile(calls)
	if want := "--server=unix://" + filepath.Join(run, "core", "api.sock") + " "; !strings.Contains(string(got), want) {
		t.Errorf("xray api ran as %q, want %q", got, want)
	}
}

// W07: a probe route dials the probe socket.
func TestB09_W07_AProbeRouteDialsTheProbeSocket(t *testing.T) {
	run := shortDir(t)
	w, err := Open(Options{DataDir: t.TempDir(), RunDir: run})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(run, "core"), 0o700); err != nil {
		t.Fatal(err)
	}
	l, err := net.Listen("unix", filepath.Join(run, "core", "probe.sock"))
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	got := make(chan []byte, 1)
	go func() {
		c, err := l.Accept()
		if err != nil {
			return
		}
		defer c.Close()
		b := make([]byte, 64)
		n, _ := c.Read(b)
		got <- b[:n]
	}()
	ref := testRef("srv")
	core := coreObservation{Running: true, Epoch: "e1", PID: 4001, Probes: []domain.ServerRef{ref}}
	report := w.finish(Report{}, Plan{generation: 1}, corePlan{}, nil, core, kernelObs{}, &view{}, nil, false)
	if len(report.Topology.Probes) != 1 {
		t.Fatalf("probes %+v", report.Topology.Probes)
	}
	conn, err := report.Topology.Probes[0].Dial(context.Background(), "tcp", "example.com:80")
	if err != nil {
		t.Fatalf("dialing the probe route: %v", err)
	}
	defer conn.Close()
	if header := <-got; len(header) < 17 || [16]byte(header[1:17]) != probeUser(ref) {
		t.Errorf("the probe socket read %x, want the route's VLESS header", header)
	}
}

// W07: each new start of the core, by epoch or main process, drops the API connections kept for the
// last one, so no read or write rides a connection to a listener the new core doesn't hold.
func TestB09_W07_ANewCoreDropsTheIdleAPIConnection(t *testing.T) {
	run := shortDir(t)
	unit := filepath.Join(t.TempDir(), "unit")
	bin := t.TempDir()
	if err := os.WriteFile(filepath.Join(bin, "systemctl"), []byte("#!/bin/sh\ncat "+unit+"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	start := func(epoch string, pid int) {
		t.Helper()
		if err := os.WriteFile(unit, fmt.Appendf(nil, "ActiveState=active\nMainPID=%d\nInvocationID=%s\n", pid, epoch), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	x := newXray(Options{DataDir: t.TempDir(), RunDir: run})
	x.proc = t.TempDir()
	t.Cleanup(x.reads.Wait)
	accepted := socketCore(t, filepath.Join(run, "core", "api.sock"), func(string, []byte) ([]byte, string) { return nil, "0" })
	c := passOn(x)
	ctx := context.Background()
	start("e1", 4001)
	for range 2 {
		if _, err := c.observe(ctx, corePlan{}); err != nil {
			t.Fatal(err)
		}
	}
	if n := accepted(); n != 1 {
		t.Fatalf("two reads of one core took %d connections, want 1", n)
	}
	start("e1", 4002)
	if _, err := c.observe(ctx, corePlan{}); err != nil {
		t.Fatal(err)
	}
	start("e2", 4002)
	if _, err := c.observe(ctx, corePlan{}); err != nil {
		t.Fatal(err)
	}
	if n := accepted(); n != 3 {
		t.Errorf("a new main process and then a new start took %d connections in all, want a fresh one each: 3", n)
	}
	// An add's read of the start before it hears a new one as well.
	start("e3", 4003)
	if _, err := c.start(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := c.listInbounds(ctx); err != nil {
		t.Fatal(err)
	}
	if n := accepted(); n != 4 {
		t.Errorf("a list after a start read named a new core took %d connections in all, want 4", n)
	}
}

// W07: a core an older unit started listens where this daemon never dials, so it is restarted once on
// the unit systemd holds now, rules or not.
func TestB09_W07_ACoreAnOlderUnitStartedRestartsOnce(t *testing.T) {
	x, calls := envCore(t, "PATH=/usr/bin\x00")
	cp := corePlan{Slots: []coreSlot{{ID: "slot1", Port: 12341, Selection: domain.Direct()}}}
	p := passOn(x)
	ctx := context.Background()
	for range 2 {
		p.reconcile(ctx, cp, p.read(ctx, cp), false)
	}
	raw, _ := os.ReadFile(calls)
	if n := strings.Count(string(raw), "restart "+CoreUnitName); n != 1 {
		t.Errorf("two passes restarted a core an older unit started %d times, want 1:\n%s", n, raw)
	}
}

// W07: with the API and the probe on sockets, the owner guard keeps only the slots' TPROXY ports.
func TestB09_W07_TheGuardKeepsOnlyTheTPROXYPorts(t *testing.T) {
	k := &kernel{}
	spec := k.render(kernelWant{slots: []plumbing{labPlumbing(1, true)}, core: true})
	guard := spec.chains[filterOutput][:2]
	if want := "-A sidegate-output -d 127.0.0.1/32 -o lo -p tcp -m multiport --dports 12341 -m owner --uid-owner 1-4294967294 -j REJECT --reject-with tcp-reset"; guard[0] != want {
		t.Errorf("guard %q, want %q", guard[0], want)
	}
	if !strings.Contains(guard[1], "-p udp -m multiport --dports 12341 ") {
		t.Errorf("guard %q", guard[1])
	}
	for _, line := range slices.Concat(k.render(kernelWant{core: true}).chains[filterOutput], spec.chains[filterOutput]) {
		if strings.Contains(line, "10085") || strings.Contains(line, "10086") || strings.Contains(line, "--dports  ") || strings.HasSuffix(line, "--dports") {
			t.Errorf("the guard names a port nothing listens on, or none: %q", line)
		}
	}
}

// W07: the core's stop hook takes away the sockets a core that died left behind, so the next start binds.
func TestB09_W07_TheStopHookRemovesTheSocketsADeadCoreLeft(t *testing.T) {
	run := t.TempDir()
	saved := sysNet
	sysNet = t.TempDir()
	t.Cleanup(func() { sysNet = saved })
	dir := filepath.Join(run, "core")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"api.sock", "probe.sock"} {
		if err := os.WriteFile(filepath.Join(dir, name), nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := CloseGates(context.Background(), run); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"api.sock", "probe.sock"} {
		if _, err := os.Lstat(filepath.Join(dir, name)); !os.IsNotExist(err) {
			t.Errorf("%s outlived the stop hook: %v", name, err)
		}
	}
}

// W07: CloseGates run while a core is still live must not unlink sockets whose Xray lock file is held.
func TestB09_W07_CloseGatesKeepsLiveCoreSockets(t *testing.T) {
	run := t.TempDir()
	saved := sysNet
	sysNet = t.TempDir()
	t.Cleanup(func() { sysNet = saved })
	dir := filepath.Join(run, "core")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	var held []*os.File
	for _, name := range []string{"api.sock", "probe.sock"} {
		sock := filepath.Join(dir, name)
		if err := os.WriteFile(sock, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		lock, err := os.OpenFile(sock+".lock", os.O_CREATE|os.O_RDWR, 0o644)
		if err != nil {
			t.Fatal(err)
		}
		if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
			lock.Close()
			t.Fatal(err)
		}
		held = append(held, lock)
	}
	t.Cleanup(func() {
		for _, f := range held {
			f.Close()
		}
	})
	if err := CloseGates(context.Background(), run); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"api.sock", "probe.sock"} {
		if _, err := os.Lstat(filepath.Join(dir, name)); err != nil {
			t.Errorf("%s was removed while its lock was held: %v", name, err)
		}
	}
	for _, f := range held {
		f.Close()
	}
	held = nil
	if err := CloseGates(context.Background(), run); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"api.sock", "probe.sock"} {
		if _, err := os.Lstat(filepath.Join(dir, name)); !os.IsNotExist(err) {
			t.Errorf("%s outlived CloseGates after lock release: %v", name, err)
		}
	}
}

// C07: a slot whose /30 holds one of the gateway's own addresses writes no egress DROP or listener DROP,
// since the gateway's traffic from that address would die there. Another slot keeps its own.
func TestB09_C07_ASlotOverTheGatewaysOwnAddressWritesNoDrop(t *testing.T) {
	over, clear := labPlumbing(1, true), labPlumbing(2, true)
	spec := (&kernel{}).render(kernelWant{slots: []plumbing{over, clear}, core: true, local: []netip.Addr{netip.MustParseAddr("10.70.1.1")}})
	for _, ref := range ownedChains {
		for _, line := range spec.chains[ref] {
			if strings.Contains(line, "10.70.1.0/30") || strings.Contains(line, "--dport 51831 ") {
				t.Errorf("a slot over the gateway's 10.70.1.1 renders %q in %s %s", line, ref.tool, ref.chain)
			}
		}
	}
	if !slices.Contains(spec.chains[filterOutput], "-A sidegate-output -s 10.70.2.0/30 ! -o lo -j DROP") {
		t.Errorf("the other slot lost its DROP: %q", spec.chains[filterOutput])
	}
}

// C07: the kernel read names the gateway's own addresses, those of a VPN Client's, our links' and
// loopback aside: a client's address is in its own slot's /30 by design.
func TestB09_C07_TheKernelReadsTheGatewaysOwnAddresses(t *testing.T) {
	k, spec, _ := guardKernel(t)
	saved := interfaceAddrs
	interfaceAddrs = func() (map[string][]netip.Prefix, error) {
		return map[string][]netip.Prefix{
			"br0":    {netip.MustParsePrefix("10.70.1.1/24"), netip.MustParsePrefix("fd00::1/64")},
			"wgclt1": {netip.MustParsePrefix("10.70.1.2/30")},
			"pxa1":   {netip.MustParsePrefix("10.70.1.1/30")},
			"lo":     {netip.MustParsePrefix("127.0.0.1/8")},
		}, nil
	}
	t.Cleanup(func() { interfaceAddrs = saved })
	have := k.observe(context.Background(), spec)
	if !slices.Equal(have.local, []netip.Addr{netip.MustParseAddr("10.70.1.1"), netip.MustParseAddr("fd00::1")}) {
		t.Errorf("local addresses %v, read error %v", have.local, have.readErr)
	}
}

// W07: a core the installer restarted onto a config an older daemon wrote runs with this unit but listens
// on loopback, never on the socket. Once it has held nothing there for the wait a start gets, it is
// restarted onto this config; within the wait it is only unread. A restart that still binds nothing
// fails the pass once the wait runs out, and never reads as an API that came up.
func TestB09_W07_ACoreThatNeverBindsTheSocketIsRestarted(t *testing.T) {
	shortWait(t)
	x, calls := envCore(t, "")
	x.api = newCoreAPI(closedSocket(t))
	cp := corePlan{Slots: []coreSlot{{ID: "slot1", Port: 12341, Selection: domain.Direct()}}}
	p := passOn(x)
	ctx := context.Background()
	if _, err := p.observe(ctx, cp); err == nil {
		t.Fatal("a core still within its wait reads")
	}
	x.missing.since = x.missing.since.Add(-apiTimeout)
	obs, err := p.observe(ctx, cp)
	if err != nil || !obs.elsewhere {
		t.Fatalf("a core that never bound its socket reads elsewhere %v, error %v", obs.elsewhere, err)
	}
	began := time.Now()
	obs, steps, err := p.reconcile(ctx, cp, obs, false)
	if err == nil || obs.elsewhere || !slices.Equal(steps, []string{coreRestartStep}) {
		t.Errorf("a restart that never bound its socket reconciles to steps %q, elsewhere %v, error %v; want the restart alone and an error", steps, obs.elsewhere, err)
	}
	if waited := time.Since(began); waited < apiTimeout {
		t.Errorf("gave the restarted core %v, want the whole wait %v", waited, apiTimeout)
	}
	if raw, _ := os.ReadFile(calls); strings.Count(string(raw), "restart "+CoreUnitName) != 1 {
		t.Errorf("the core wasn't restarted onto this config once:\n%s", raw)
	}
}

// W07: a core this daemon starts under a unit still without the asset environment listens on the
// socket all the same. The start waits for its API to answer there rather than reading it as listening
// elsewhere, and neither that pass nor the next restarts it.
func TestB09_W07_ACoreStartedUnderAnOlderUnitIsAwaitedOnItsSocket(t *testing.T) {
	x, calls := envCore(t, "PATH=/usr/bin\x00")
	dir := filepath.Dir(calls)
	started := filepath.Join(dir, "started")
	systemctl := "#!/bin/sh\necho \"$*\" >>'" + calls + "'\ncase \"$1\" in\n" +
		"show) if [ -e '" + started + "' ]; then printf 'ActiveState=active\\nMainPID=4242\\nInvocationID=e1\\n'; " +
		"else printf 'ActiveState=inactive\\nMainPID=0\\nInvocationID=\\n'; fi;;\n" +
		"start) touch '" + started + "';;\nesac\nexit 0\n"
	if err := os.WriteFile(filepath.Join(dir, "bin", "systemctl"), []byte(systemctl), 0o755); err != nil {
		t.Fatal(err)
	}
	socket := closedSocket(t)
	x.api = newCoreAPI(socket)
	cp := corePlan{Slots: []coreSlot{{ID: "slot1", Port: 12341, Selection: domain.Direct()}}}
	p := passOn(x)
	ctx := context.Background()
	obs, err := p.observe(ctx, cp)
	if err != nil || obs.Running {
		t.Fatalf("a stopped core reads running %v, error %v", obs.Running, err)
	}
	type result struct {
		obs   coreObservation
		steps []string
		err   error
	}
	done := make(chan result, 1)
	go func() {
		obs, steps, err := p.reconcile(ctx, cp, obs, false)
		done <- result{obs, steps, err}
	}()
	for deadline := time.Now().Add(apiTimeout); ; time.Sleep(20 * time.Millisecond) {
		if _, err := os.Stat(started); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the core was never started")
		}
	}
	select {
	case r := <-done:
		t.Fatalf("the start returned before its socket answered: steps %q, elsewhere %v, error %v", r.steps, r.obs.elsewhere, r.err)
	case <-time.After(300 * time.Millisecond):
	}
	accepted := socketCore(t, socket, func(string, []byte) ([]byte, string) { return nil, "0" })
	r := <-done
	if r.err != nil || r.obs.elsewhere || !r.obs.Running || len(r.steps) == 0 || r.steps[0] != coreStartStep || accepted() == 0 {
		t.Errorf("the start reconciles to steps %q, running %v, elsewhere %v, error %v, %d API connections", r.steps, r.obs.Running, r.obs.elsewhere, r.err, accepted())
	}
	if obs, err = p.observe(ctx, cp); err != nil || obs.elsewhere {
		t.Errorf("the core this daemon started reads elsewhere %v, error %v", obs.elsewhere, err)
	}
	if raw, _ := os.ReadFile(calls); strings.Contains(string(raw), "restart") {
		t.Errorf("the core this daemon started was restarted:\n%s", raw)
	}
}

// shortWait shortens the wait a started core gets to answer for one test.
func shortWait(t *testing.T) {
	saved := apiTimeout
	apiTimeout = 500 * time.Millisecond
	t.Cleanup(func() { apiTimeout = saved })
}
