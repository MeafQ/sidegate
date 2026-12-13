package runtime

import (
	"bytes"
	"encoding/json"
	"io"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
	"testing"

	"sidegate/internal/domain"
)

// listenerPlan is a port slot "port" on srv and a listener slot "lan" on srv whose rule holds domains, so
// its TCP inbound sniffs.
func listenerPlan(t *testing.T) corePlan {
	cp := probeRulePlan(t)
	cp.Slots = []coreSlot{
		{ID: "port", Port: 12341, Mark: 0x101, Selection: cp.Slots[0].Selection},
		{ID: "lan", Listener: true, Selection: cp.Slots[0].Selection, Rules: []coreRule{
			{ID: "r1", Digest: strings.Repeat("ab", 32), Domains: []string{"example.com"}, Selection: domain.Direct()},
		}},
	}
	return cp
}

func TestAListenerSlotListensOnTwoPrivateSocketsAsItsOneUser(t *testing.T) {
	var config struct {
		Inbounds []struct {
			Tag, Listen, Protocol string
			Port                  *int
			Sniffing              map[string]any
			StreamSettings        map[string]any
			Settings              struct {
				Decryption string
				Clients    []struct{ ID, Email string }
			}
		}
		Routing struct {
			Rules []struct {
				RuleTag    string
				InboundTag []string
			}
		}
	}
	if err := json.Unmarshal(must(render(listenerPlan(t), testSockets)), &config); err != nil {
		t.Fatal(err)
	}
	byTag := map[string]int{}
	for i, in := range config.Inbounds {
		byTag[in.Tag] = i
	}
	for _, tag := range []string{inboundTag("lan", "tcp"), inboundTag("lan", "udp"), tcpListener("lan", listenMode{sniffs: true})} {
		if _, ok := byTag[tag]; ok {
			t.Errorf("a listener slot has the port inbound %s", tag)
		}
	}
	want := listeners("lan", listenMode{socket: true, sniffs: true})
	if !slices.Equal(want, []string{"s.lan.l.tcp.s", "s.lan.l.udp"}) {
		t.Fatalf("listener tags %v", want)
	}
	for n, tag := range want {
		i, ok := byTag[tag]
		if !ok {
			t.Fatalf("no inbound %s in %v", tag, byTag)
		}
		in, network := config.Inbounds[i], slotNetworks[n].name
		if in.Protocol != "vless" || in.Port != nil || in.StreamSettings != nil || in.Settings.Decryption != "none" {
			t.Errorf("%s: %+v", tag, in)
		}
		if path := listenerSocket(testSockets, "lan", network); in.Listen != path+",0600" || filepath.Dir(path) != testSockets {
			t.Errorf("%s listens on %q, want %s mode 0600", tag, in.Listen, path)
		}
		if len(in.Settings.Clients) != 1 || in.Settings.Clients[0].ID != uuidString(listenerUser("lan")) || in.Settings.Clients[0].Email != listenerEmail("lan") {
			t.Errorf("%s clients %+v", tag, in.Settings.Clients)
		}
		if (in.Sniffing != nil) != (network == "tcp") {
			t.Errorf("%s sniffing %v", tag, in.Sniffing)
		}
	}
	if listenerSocket(testSockets, "lan", "tcp") == listenerSocket(testSockets, "lan", "udp") ||
		listenerSocket(testSockets, "lan", "tcp") == listenerSocket(testSockets, "port", "tcp") {
		t.Error("two listener inbounds share a socket")
	}
	if listenerUser("lan") == listenerUser("port") {
		t.Error("two slots share a user")
	}
	for _, r := range config.Routing.Rules {
		if id, _ := ruleSlot(r.RuleTag); id == "lan" && !slices.Equal(r.InboundTag, matchedInbounds("lan")) {
			t.Errorf("%s matches %v", r.RuleTag, r.InboundTag)
		}
	}
}

func TestListenerSocketsHaveOneLengthWhateverTheSlotsID(t *testing.T) {
	short := listenerSocket(testSockets, "a", "tcp")
	for _, id := range []domain.SlotID{"", domain.SlotID(strings.Repeat("x", 300)), "a,b/../c@d", "@abstract"} {
		path := listenerSocket(testSockets, id, "tcp")
		if len(path) != len(short) || filepath.Dir(path) != testSockets || strings.ContainsAny(filepath.Base(path), ",/@") {
			t.Errorf("slot %q listens on %q", id, path)
		}
	}
	if err := socketsFit(testSockets); err != nil {
		t.Fatal(err)
	}
	long := "/" + strings.Repeat("d", maxSocketPath)
	if socketsFit(long) == nil {
		t.Fatal("a socket past sun_path fits")
	}
	if _, err := render(listenerPlan(t), long); err == nil {
		t.Error("a listener slot rendered with sockets it can't bind")
	}
	ports := listenerPlan(t)
	ports.Slots = ports.Slots[:1]
	if _, err := render(ports, long); err != nil {
		t.Errorf("a plan with no listener slot refused: %v", err)
	}
}

func TestASlotsIDOfOneKindNeverListensAsTheOther(t *testing.T) {
	port, socket := listenMode{}, listenMode{socket: true}
	for _, c := range []struct {
		name     string
		inbounds []string
		mode     listenMode
		as       listenMode
		ok       bool
	}{
		{"a listener on its sockets", listeners("x", socket), socket, socket, true},
		{"a listener before its cutover", listeners("x", socket.resniffed()), socket, socket.resniffed(), true},
		{"a listener on the port inbounds its ID had", listeners("x", port), socket, socket.resniffed(), false},
		{"a listener on the sniffing port inbounds its ID had", listeners("x", port.resniffed()), socket, socket.resniffed(), false},
		{"a port slot on the sockets its ID had", listeners("x", socket), port, port.resniffed(), false},
		{"a listener beside what its ID had", slices.Concat(listeners("x", socket), listeners("x", port)), socket, socket.resniffed(), false},
		{"a port slot beside what its ID had", slices.Concat(listeners("x", socket), listeners("x", port)), port, port.resniffed(), false},
		{"a listener missing its UDP", listeners("x", socket)[:1], socket, socket.resniffed(), false},
	} {
		obs := coreObservation{inbounds: c.inbounds}
		if as, ok := obs.listens("x", c.mode); as != c.as || ok != c.ok {
			t.Errorf("%s: listens as %+v, %v; want %+v, %v", c.name, as, ok, c.as, c.ok)
		}
		shown := slotShown{mode: c.mode}
		if ruled := inboundList(c.inbounds).rulesOut("x", shown); ruled == obs.listening("x", c.mode) {
			t.Errorf("%s: the view rules it out %v, the read listening %v", c.name, ruled, obs.listening("x", c.mode))
		}
	}
	if slices.ContainsFunc(listeners("x", socket), func(tag string) bool { return slices.Contains(listeners("x", port), tag) }) {
		t.Error("a listener's tag is a port slot's")
	}
	for _, tag := range slices.Concat(listeners("x", socket), listeners("x", socket.resniffed())) {
		if id, ok := inboundSlot(tag); !ok || id != "x" {
			t.Errorf("%s is slot %q's", tag, id)
		}
	}
}

// vlessServer accepts on path and sends each request's header to got.
func vlessServer(t *testing.T, path string, got chan<- []byte) {
	t.Helper()
	l, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	go func() {
		for {
			conn, err := l.Accept()
			if err != nil {
				return
			}
			go func() {
				defer conn.Close()
				header := make([]byte, 1+16+1+1+2+1+4)
				if _, err := io.ReadFull(conn, header); err != nil {
					return
				}
				got <- header
				conn.Write([]byte{0, 0})
			}()
		}
	}()
}

func TestListenerDialSpeaksVLESSOnTheSocketForItsNetwork(t *testing.T) {
	sockets := shortDir(t)
	tcp, udp := make(chan []byte, 1), make(chan []byte, 1)
	vlessServer(t, listenerSocket(sockets, "lan", "tcp"), tcp)
	vlessServer(t, listenerSocket(sockets, "lan", "udp"), udp)
	dial := listenerDial(sockets, "lan")
	user := listenerUser("lan")
	for network, got := range map[string]chan []byte{"tcp": tcp, "udp": udp} {
		conn, err := dial(t.Context(), network, "203.0.113.9:443")
		if err != nil {
			t.Fatal(err)
		}
		header := <-got
		conn.Close()
		want, _ := vlessRequest(user, network, "203.0.113.9:443")
		if !bytes.Equal(header, want) {
			t.Errorf("%s: header %x, want %x", network, header, want)
		}
	}
	if _, err := dial(t.Context(), "tcp4", "203.0.113.9:443"); err == nil {
		t.Error("dialed tcp4")
	}
	if _, err := listenerDial(sockets, "other")(t.Context(), "tcp", "203.0.113.9:443"); err == nil {
		t.Error("a slot with no socket dialed")
	}
}

// orderedCore is a core whose `xray api` commands and gRPC writes land in one log, in the order made.
type orderedCore struct {
	x        *xray
	mu       sync.Mutex
	log      string
	override string // What every balancer reads back as.
}

func newOrderedCore(t *testing.T, override string) *orderedCore {
	t.Helper()
	dir := t.TempDir()
	c := &orderedCore{log: filepath.Join(dir, "xray.log"), override: override}
	if err := os.WriteFile(filepath.Join(dir, "xray"), []byte("#!/bin/sh\necho \"$* $(cat)\" >>"+c.log+"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	c.x = &xray{binary: filepath.Join(dir, "xray"), sockets: shortDir(t), api: fakeCore(t, func(method string, req []byte) ([]byte, string) {
		c.mu.Lock()
		defer c.mu.Unlock()
		switch method {
		case routingService + "GetBalancerInfo":
			return pbBytes(nil, 1, pbBytes(nil, 5, pbString(nil, 2, c.override))), "0"
		case handlerService + "RemoveInbound", handlerService + "RemoveOutbound", routingService + "OverrideBalancerTarget":
			var tags []string
			pbFields(req, func(_ int, v []byte) error { tags = append(tags, string(v)); return nil })
			c.append(t, "grpc "+strings.TrimPrefix(strings.TrimPrefix(method, handlerService), routingService)+" "+strings.Join(tags, " "))
		}
		return nil, "0"
	})}
	return c
}

func (c *orderedCore) append(t *testing.T, line string) {
	f, err := os.OpenFile(c.log, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
	if err != nil {
		t.Error(err)
		return
	}
	defer f.Close()
	f.WriteString(line + "\n")
}

func (c *orderedCore) lines(t *testing.T) []string {
	body, err := os.ReadFile(c.log)
	if err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
	return slices.DeleteFunc(strings.Split(string(body), "\n"), func(l string) bool { return l == "" })
}

// addedTags is the tags each `xray api adi` and `ado` line of lines adds, in order.
func addedTags(t *testing.T, lines []string, command string) []string {
	var tags []string
	for _, l := range lines {
		if !strings.HasPrefix(l, "api "+command+" ") {
			continue
		}
		_, payload, _ := strings.Cut(l, "stdin: ")
		var body struct{ Inbounds, Outbounds []struct{ Tag string } }
		if err := json.Unmarshal([]byte(payload), &body); err != nil {
			t.Fatal(err)
		}
		for _, o := range slices.Concat(body.Inbounds, body.Outbounds) {
			tags = append(tags, o.Tag)
		}
	}
	return tags
}

func TestASlotsIDChangingKindSwapsItsInboundsWithNoRuleMoved(t *testing.T) {
	for _, c := range []struct {
		name     string
		from, to bool
	}{{"a port slot becomes a listener", false, true}, {"a listener becomes a port slot", true, false}} {
		t.Run(c.name, func(t *testing.T) {
			core := newOrderedCore(t, outboundTag(testRef("srv")))
			cp := probeRulePlan(t)
			cp.Slots[0].Listener = c.to
			if c.to {
				cp.Slots[0].Port = 0
			}
			obs := readbackOf(cp)
			obs.inbounds = append(listeners("slot1", listenMode{socket: c.from}), probeTag)
			obs.Applied = map[domain.SlotID]slotShown{}
			if _, err := passOn(core.x).hotApply(t.Context(), cp, obs, false); err != nil {
				t.Fatal(err)
			}
			lines := core.lines(t)
			if got, want := addedTags(t, lines, "adi"), listeners("slot1", listenMode{socket: c.to}); !slices.Equal(got, want) {
				t.Errorf("added %v, want %v", got, want)
			}
			var removed []string
			for _, l := range lines {
				if tag, ok := strings.CutPrefix(l, "grpc RemoveInbound "); ok {
					removed = append(removed, tag)
				}
				if strings.HasPrefix(l, "api adrules") {
					t.Errorf("rewrote routing: %s", l)
				}
			}
			if want := listeners("slot1", listenMode{socket: c.from}); !slices.Equal(removed, want) {
				t.Errorf("removed %v, want %v", removed, want)
			}
			if i, j := slices.IndexFunc(lines, func(l string) bool { return strings.HasPrefix(l, "api adi") }),
				slices.IndexFunc(lines, func(l string) bool { return strings.HasPrefix(l, "grpc RemoveInbound") }); i < 0 || j < i {
				t.Errorf("the old kind's inbounds went before the new kind's came: %q", lines)
			}
		})
	}
}

func TestAListenerCutsOverOnItsOneSocket(t *testing.T) {
	core := newOrderedCore(t, outboundTag(testRef("srv")))
	cp := listenerPlan(t)
	cp.Slots = cp.Slots[1:]
	plain := listenMode{socket: true}
	obs := coreObservation{inbounds: append(listeners("lan", plain), probeTag)}
	if _, err := passOn(core.x).cutOver(t.Context(), cp, obs, true); err != nil {
		t.Fatal(err)
	}
	lines := core.lines(t)
	if len(lines) != 2 || lines[0] != "grpc RemoveInbound "+tcpListener("lan", plain) {
		t.Fatalf("cutover %q", lines)
	}
	_, payload, _ := strings.Cut(lines[1], "stdin: ")
	var body struct {
		Inbounds []struct{ Tag, Listen string }
	}
	if err := json.Unmarshal([]byte(payload), &body); err != nil || len(body.Inbounds) != 1 {
		t.Fatalf("add %q: %v", lines[1], err)
	}
	if in := body.Inbounds[0]; in.Tag != "s.lan.l.tcp.s" || in.Listen != listenerSocket(core.x.sockets, "lan", "tcp")+",0600" {
		t.Errorf("added %+v", in)
	}
}

func TestAListenersRelistenReplacesItsOwnUDPSocket(t *testing.T) {
	core := newOrderedCore(t, outboundTag(testRef("srv")))
	cp := listenerPlan(t)
	before := domain.CoreEpoch("e1")
	if err := passOn(core.x).relisten(t.Context(), cp.Slots[1], &before); err != nil {
		t.Fatal(err)
	}
	lines := core.lines(t)
	if len(lines) != 2 || lines[0] != "grpc RemoveInbound s.lan.l.udp" || !slices.Equal(addedTags(t, lines, "adi"), []string{"s.lan.l.udp"}) {
		t.Errorf("relisten %q", lines)
	}
}

func TestAnUnmarkedDirectIsReplacedBeforeItsRoutesMove(t *testing.T) {
	const legacy = "direct"
	core := newOrderedCore(t, legacy)
	cp := probeRulePlan(t)
	cp.Slots[0].Selection = domain.Direct()
	obs := readbackOf(cp)
	obs.outbounds = slices.DeleteFunc(slices.Clone(obs.outbounds), func(tag string) bool { return tag == directTag })
	obs.outbounds = append(obs.outbounds, legacy)
	obs.Applied = map[domain.SlotID]slotShown{}
	steps, err := passOn(core.x).hotApply(t.Context(), cp, obs, false)
	if err != nil {
		t.Fatal(err)
	}
	lines := core.lines(t)
	at := func(prefix string) int {
		return slices.IndexFunc(lines, func(l string) bool { return strings.HasPrefix(l, prefix) })
	}
	add, move, retire := at("api ado"), at("grpc OverrideBalancerTarget b.slot1 "+directTag), at("grpc RemoveOutbound "+legacy)
	if add < 0 || move < add || retire < move {
		t.Fatalf("add %d, move %d, retire %d: %q", add, move, retire, lines)
	}
	if got := addedTags(t, lines, "ado"); !slices.Equal(got, []string{directTag}) {
		t.Errorf("added %v", got)
	}
	_, payload, _ := strings.Cut(lines[add], "stdin: ")
	if !strings.Contains(payload, `"mark":8192`) {
		t.Errorf("the new direct dials unmarked: %s", payload)
	}
	if slices.ContainsFunc(lines, func(l string) bool {
		return strings.HasPrefix(l, "grpc RemoveInbound") || strings.HasPrefix(l, "api adrules")
	}) {
		t.Errorf("replacing direct touched a listener or the routing: %q", lines)
	}
	if !slices.Contains(steps, "core add outbound "+directTag) || !slices.Contains(steps, "core remove outbound "+legacy) {
		t.Errorf("steps %q", steps)
	}

	// A core that holds the marked direct is given none again.
	core = newOrderedCore(t, directTag)
	if _, err := passOn(core.x).hotApply(t.Context(), cp, readbackOf(cp), false); err != nil {
		t.Fatal(err)
	}
	if lines := core.lines(t); len(lines) != 0 {
		t.Errorf("a core already on the marked direct was changed: %q", lines)
	}
}

func TestStaleSocketsGoAndLiveOnesStay(t *testing.T) {
	dir := shortDir(t)
	touch := func(name string) string {
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		return path
	}
	live := touch(filepath.Base(listenerSocket(dir, "live", "udp")))
	lock, err := os.Create(live + ".lock")
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX); err != nil {
		t.Fatal(err)
	}
	stale := []string{touch(apiSocket), touch(probeSocket), touch(filepath.Base(listenerSocket(dir, "gone", "tcp")))}
	unlocked := touch(filepath.Base(listenerSocket(dir, "dead", "tcp")))
	if err := os.WriteFile(unlocked+".lock", nil, 0o600); err != nil {
		t.Fatal(err)
	}
	other := touch("xray.json")
	if err := removeSockets(dir); err != nil {
		t.Fatal(err)
	}
	for _, path := range append(stale, unlocked) {
		if _, err := os.Lstat(path); !os.IsNotExist(err) {
			t.Errorf("%s stayed: %v", path, err)
		}
	}
	for _, path := range []string{live, other} {
		if _, err := os.Lstat(path); err != nil {
			t.Errorf("%s went: %v", path, err)
		}
	}
	if err := removeSockets(filepath.Join(dir, "missing")); err != nil {
		t.Errorf("a missing directory: %v", err)
	}

	// An add clears what would keep its socket from binding, and only in the core's directory.
	c := passOn(&xray{sockets: dir})
	path := touch(filepath.Base(listenerSocket(dir, "lan", "tcp")))
	if err := c.clearSocket(listenerInbound("lan", "tcp", dir)); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(path); !os.IsNotExist(err) {
		t.Errorf("the stale socket stayed for the add: %v", err)
	}
	elsewhere := shortDir(t)
	foreign := filepath.Join(elsewhere, "l.sock")
	if err := os.WriteFile(foreign, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := c.clearSocket(obj{"tag": "s.lan.l.tcp", "listen": listenOn(foreign)}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(foreign); err != nil {
		t.Errorf("an add removed a socket outside the core's directory: %v", err)
	}
	if err := c.clearSocket(listenerInbound("live", "udp", dir)); err != nil || func() bool { _, err := os.Lstat(live); return err != nil }() {
		t.Errorf("an add removed a live socket: %v", err)
	}
}

func TestAKindChangeIsANewConfig(t *testing.T) {
	cp := probeRulePlan(t)
	x := &xray{sockets: testSockets}
	port, err := x.config(cp)
	if err != nil {
		t.Fatal(err)
	}
	cp.Slots[0].Listener, cp.Slots[0].Port = true, 0
	lan, err := x.config(cp)
	if err != nil {
		t.Fatal(err)
	}
	if port.key == lan.key || bytes.Equal(port.config, lan.config) {
		t.Error("a slot that changed kind kept its config")
	}
	if fullKey(cp) != fullKey(probeRulePlan(t)) {
		t.Error("a kind change reads as a new routing, which would rewrite every slot")
	}
}

func TestDirectsTagNamesItsMark(t *testing.T) {
	if directTag != "direct.2000" || directMark != 0x2000 {
		t.Fatalf("direct %s with mark %#x", directTag, directMark)
	}
	if directMark&(serverClassMask|markIDMask) != 0 || directMark == hostConntrackMark {
		t.Errorf("directMark %#x is a server's or the host's", directMark)
	}
}
