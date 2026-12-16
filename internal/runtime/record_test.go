package runtime

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"sidegate/internal/domain"
)

func TestRecordingRoutingIsLiveOnly(t *testing.T) {
	ref := testRef("server")
	plan := corePlan{
		Servers: map[domain.ServerRef]domain.Server{ref: testServer(t, vlessHop(t, "root", "198.51.100.1", ""))},
		Probes:  []domain.ServerRef{ref},
		Slots: []coreSlot{
			{ID: "a", Route: "home", Port: 1234, Selection: domain.Direct(), Rules: []coreRule{{ID: "r", Digest: "abcdef12", Domains: []string{"test.example"}, IPs: []string{"192.0.2.1"}, Selection: domain.Blocked()}}},
			{ID: "b", Listener: true, Selection: domain.Serving(ref)},
		},
	}
	x := &xray{sockets: shortDir(t)}
	boot, err := x.config(plan)
	if err != nil {
		t.Fatal(err)
	}
	plain := renderRouting(plan)["rules"].([]obj)
	if len(plain) != 5 {
		t.Fatalf("rules %+v", plain)
	}
	inbounds := renderInbounds(plan, x.sockets)
	keys := map[string]bool{rulesKey(plan): true}
	for _, spec := range []RecordingSpec{{"/record.sock", "gen1", "a"}, {"/record.sock", "gen1", ""}, {"/record.sock", "gen2", ""}, {"/other.sock", "gen2", ""}} {
		plan.Recording = &spec
		if key := rulesKey(plan); keys[key] {
			t.Fatal("unchanged routing key", spec)
		} else {
			keys[key] = true
		}
		recorded := rulesKey(plan)
		plan.Slots[0].Route = "other"
		if rulesKey(plan) == recorded {
			t.Fatal("route switch left the old recording webhook installed")
		}
		plan.Slots[0].Route = "home"
		routing := renderRouting(plan)["rules"].([]obj)
		for i, rule := range routing {
			hook, ok := rule["webhook"].(obj)
			slot, route, id := "a", "home", "r"
			if i >= 2 {
				id = ""
			}
			if i == 3 {
				slot, route = "b", ""
			}
			if ok != (i < 4 && spec.includes(domain.SlotID(slot))) {
				t.Fatalf("webhook on wrong rule %d: %+v", i, rule)
			}
			if ok && !reflect.DeepEqual(hook, obj{"url": spec.Socket + ":/event", "headers": obj{"X-Gen": spec.Generation, "X-Slot": slot, "X-Route": route, "X-Rule": id}}) {
				t.Fatalf("webhook %+v", hook)
			}
			delete(rule, "webhook")
		}
		if !reflect.DeepEqual(plain, routing) {
			t.Fatal("recording changed routing rules")
		}
		gotInbounds := renderInbounds(plan, x.sockets)
		if !spec.includes("b") {
			if !reflect.DeepEqual(gotInbounds, inbounds) {
				t.Fatal("recording changed unrecorded slot listening mode")
			}
		} else {
			wantSniff := obj{"enabled": true, "destOverride": []string{"http", "tls"}, "routeOnly": true}
			byTag := map[string]obj{}
			for _, in := range gotInbounds {
				byTag[in["tag"].(string)] = in
			}
			if _, ok := byTag["s.b.l.tcp"]; ok {
				t.Fatalf("recorded slot b kept plain TCP inbound: %+v", gotInbounds)
			}
			if !reflect.DeepEqual(byTag["s.b.l.tcp.s"]["sniffing"], wantSniff) {
				t.Fatalf("recorded slot b missing TCP sniffing: %+v", byTag["s.b.l.tcp.s"])
			}
		}
		config, err := x.config(plan)
		if err != nil || config.key != boot.key || !bytes.Equal(config.config, boot.config) {
			t.Fatalf("changed config cache: %v", err)
		}
		raw, err := render(plan, x.sockets)
		if err != nil || !bytes.Equal(raw, boot.config) || bytes.Contains(raw, []byte("webhook")) {
			t.Fatalf("changed boot config: %v", err)
		}
	}
}

func recordingClient(t *testing.T, path string) func(string, string, string) {
	t.Helper()
	tr := &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", path)
	}}
	t.Cleanup(tr.CloseIdleConnections)
	client := http.Client{Transport: tr, Timeout: 2 * time.Second}
	return func(gen, slot, data string) {
		t.Helper()
		req, err := http.NewRequest(http.MethodPost, "http://local/event", strings.NewReader(data))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("X-Gen", gen)
		req.Header.Set("X-Slot", slot)
		req.Header.Set("X-Route", "home")
		req.Header.Set("X-Rule", "rule")
		resp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != 204 {
			t.Fatalf("status %d", resp.StatusCode)
		}
	}
}

const tlsRecording = `{"network":"tcp","protocol":"tls","inboundName":"dokodemo-door","inboundTag":"s.a.tcp.s","destination":"203.0.113.1:443","originalTarget":"tcp:203.0.113.1:443","routeTarget":"tcp:video.example:443","outboundTag":"direct.2000","ts":"2026-11-30T10:05:00Z"}`

func TestRecordingReceiver(t *testing.T) {
	dir := shortDir(t)
	w, err := Open(Options{DataDir: dir, RunDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	defer w.recording.shutdown()
	q := &RecordingQueue{Events: make(chan RecordingEvent, 1)}
	epoch, err := w.SetRecording(t.Context(), "g1", "a", q)
	if err != nil || epoch != "" {
		t.Fatalf("start before core: %q %v", epoch, err)
	}
	path := filepath.Join(dir, "record.sock")
	info, err := os.Stat(path)
	if err != nil || info.Mode().Perm() != 0600 {
		t.Fatalf("receiver permissions: %v %v", info, err)
	}
	send := recordingClient(t, path)
	send("stale", "a", tlsRecording)
	send("g1", "b", tlsRecording)
	send("g1", "a", strings.Replace(tlsRecording, `"dokodemo-door"`, "null", 1))
	send("g1", "a", strings.Replace(tlsRecording, `"tcp:203.0.113.1:443"`, "null", 1))
	send("g1", "a", tlsRecording+strings.Repeat(" ", 16<<10))
	send("g1", "a", "{")
	if len(q.Events) != 0 || q.Dropped.Load() != 0 {
		t.Fatal("synthetic, stale or invalid request counted")
	}
	send("g1", "a", tlsRecording)
	send("g1", "a", tlsRecording)
	if len(q.Events) != 1 || q.Dropped.Load() != 1 {
		t.Fatal("full queue did not drop exactly one route")
	}
	got := <-q.Events
	if got != (RecordingEvent{Slot: "a", Network: "tcp", Protocol: "tls", Route: "home", Rule: "rule", Destination: "video.example:443", OriginalDestination: "203.0.113.1:443", OutboundTag: "direct.2000", At: time.Date(2026, 11, 30, 10, 5, 0, 0, time.UTC)}) {
		t.Fatalf("TLS event %+v", got)
	}
	next := &RecordingQueue{Events: make(chan RecordingEvent, 1)}
	if _, err := w.SetRecording(t.Context(), "g2", "", next); err != nil {
		t.Fatal(err)
	}
	send("g1", "a", tlsRecording)
	send("g2", "b", `{"inboundName":"vless","inboundTag":"s.b.l.udp","network":"udp","originalTarget":"udp:192.0.2.2:53","routeTarget":"udp:192.0.2.3:53","outboundTag":"block","ts":1789000000000}`)
	if len(q.Events) != 0 || len(next.Events) != 1 {
		t.Fatal("generation crossed queues")
	}
	got = <-next.Events
	if got.Destination != "192.0.2.2:53" || got.OriginalDestination != "" || got.Network != "udp" || !got.LAN || got.At.UnixMilli() != 1789000000000 {
		t.Fatalf("UDP event %+v", got)
	}
	if err := w.StopRecording(t.Context()); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("receiver left behind: %v", err)
	}
}

func TestRecordingClientIP(t *testing.T) {
	const source = "10.70.3.2:50001"
	const dst = "203.0.113.1:443"
	const client = "192.168.1.5"
	for _, tc := range []struct {
		name, slot, tag, network, src, original string
		lookup, lan                             bool
		want                                    string
	}{
		{"sniffed VPN", "a", "s.a.tcp.s", "tcp", "tcp:" + source, "tcp:" + dst, true, false, client},
		{"UDP", "a", "s.a.udp", "udp", source, "udp:" + dst, true, false, client},
		{"expired", "a", "s.a.tcp", "tcp", source, dst, true, false, ""},
		{"UniFi OS", "gateway", "s.gateway.tcp.s", "tcp", source, dst, false, false, ""},
		{"UniFi OS UDP", "gateway", "s.gateway.udp", "udp", source, dst, false, false, ""},
		{"LAN", "a", "s.a.l.tcp.s", "tcp", source, dst, false, true, ""},
		{"LAN UDP", "a", "s.a.l.udp", "udp", source, dst, false, true, ""},
		{"missing source", "a", "s.a.tcp", "tcp", "", dst, false, false, ""},
		{"IPv6 source", "a", "s.a.tcp", "tcp", "[::1]:123", dst, false, false, ""},
		{"IPv6 destination", "a", "s.a.tcp", "tcp", source, "[::1]:443", false, false, ""},
		{"hostname", "a", "s.a.tcp", "tcp", source, "video.example:443", false, false, ""},
		{"no original", "a", "s.a.tcp", "tcp", source, "", false, false, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			body, err := json.Marshal(obj{"inboundName": "dokodemo-door", "inboundTag": tc.tag, "network": tc.network,
				"source": tc.src, "destination": dst, "originalTarget": tc.original, "routeTarget": "video.example:443"})
			if err != nil {
				t.Fatal(err)
			}
			req := httptest.NewRequest(http.MethodPost, "/event", bytes.NewReader(body))
			req.Header.Set("X-Gen", "g")
			req.Header.Set("X-Slot", tc.slot)
			rw := httptest.NewRecorder()
			q := &RecordingQueue{Events: make(chan RecordingEvent, 1)}
			var r recordingControl
			r.target.Store(&recordingTarget{&RecordingSpec{Generation: "g"}, q})
			called := false
			r.lookup = func(network string, src, target netip.AddrPort) (netip.Addr, bool) {
				if called || !rw.Flushed || network != tc.network || src.String() != source || target.String() != dst {
					t.Fatalf("lookup %s %s %s, flushed %t", network, src, target, rw.Flushed)
				}
				called = true
				return netip.MustParseAddr(client), tc.want != ""
			}
			r.receive(rw, req)
			if rw.Code != http.StatusNoContent || called != tc.lookup || len(q.Events) != 1 {
				t.Fatalf("status %d lookup %t events %d", rw.Code, called, len(q.Events))
			}
			if got := <-q.Events; got.ClientIP != tc.want || got.LAN != tc.lan || got.Destination != "video.example:443" {
				t.Fatalf("event %+v", got)
			}
		})
	}
}

func TestRecordingWaitsForLiveRules(t *testing.T) {
	r := newCoreRig(t)
	w := r.w
	w.lockPath = filepath.Join(shortDir(t), "runtime.lock")
	defer w.recording.shutdown()
	plan := r.plan(1, Passage{}, Passage{})
	r.healthy(plan)
	w.core.reads.Wait()
	for len(w.wake) > 0 {
		<-w.wake
	}
	path := filepath.Join(filepath.Dir(w.lockPath), "record.sock")
	q := &RecordingQueue{Events: make(chan RecordingEvent, 4)}
	done := make(chan error, 1)
	awaitRequest := func() {
		t.Helper()
		select {
		case err := <-done:
			t.Fatalf("answered before rewrite: %v", err)
		case <-w.wake:
		case <-time.After(2 * time.Second):
			t.Fatal("request did not nudge worker")
		}
	}
	awaitAnswer := func() {
		t.Helper()
		select {
		case err := <-done:
			if err != nil {
				t.Fatal(err)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("request never completed")
		}
	}
	go func() {
		epoch, err := w.SetRecording(t.Context(), "gen", "slot1", q)
		if err == nil && epoch != "e1" {
			err = errors.New("wrong initial epoch")
		}
		done <- err
	}()
	awaitRequest()
	plain1, sniff1 := tcpListener("slot1", listenMode{}), tcpListener("slot1", listenMode{sniffs: true})
	plain2, sniff2 := tcpListener("slot2", listenMode{}), tcpListener("slot2", listenMode{sniffs: true})
	verify := func(active, expectCutover bool) {
		t.Helper()
		report, err := r.pass(plan)
		if err != nil || !slices.Contains(report.Steps, routingStep) || len(r.flagWrites()) != 0 {
			t.Fatalf("rewrite %v, flags %v, %v", report.Steps, r.flagWrites(), err)
		}
		data, err := os.ReadFile(r.path("payload"))
		if err != nil || !json.Valid(data) || bytes.Contains(data, []byte(`"webhook"`)) != active {
			t.Fatalf("live rules %s %v", data, err)
		}
		var sawInbound bool
		for _, step := range report.Steps {
			if strings.Contains(step, "restart") {
				t.Fatal(step)
			}
			if strings.Contains(step, "inbound") {
				sawInbound = true
			}
		}
		if sawInbound != expectCutover {
			t.Fatalf("inbound cutover=%t want %t, steps %v", sawInbound, expectCutover, report.Steps)
		}
		in := r.inbounds()
		if active {
			if !slices.Contains(in, sniff1) || slices.Contains(in, plain1) {
				t.Fatalf("recorded slot1 not sniffing: %v", in)
			}
		} else {
			if !slices.Contains(in, plain1) || slices.Contains(in, sniff1) {
				t.Fatalf("stopped slot1 still sniffing: %v", in)
			}
		}
		if !slices.Contains(in, plain2) || slices.Contains(in, sniff2) {
			t.Fatalf("unrecorded slot2 changed listening mode: %v", in)
		}
		disk, err := os.ReadFile(w.core.configPath)
		if err != nil || bytes.Contains(disk, []byte(`"webhook"`)) || bytes.Contains(disk, []byte(`"sniffing"`)) {
			t.Fatal("bad disk config", err)
		}
	}
	verify(true, true)
	awaitAnswer()
	plan = r.plan(2, MoveFrom(testRef("srv"), time.Now().Add(30*time.Second)), Passage{}, onNext)
	if report, err := r.pass(plan); err != nil || slices.Contains(report.Steps, routingStep) || r.override("slot1") != outboundTag(testRef("next")) {
		t.Fatalf("override: %v, %v", report.Steps, err)
	}
	ipOnly := ruleOn("r", "abcdef12", onSrv)
	ipOnly.Domains = nil
	plan = r.ruled(3, onNext, ipOnly)
	verify(true, false)
	go func() { done <- w.StopRecording(t.Context()) }()
	awaitRequest()
	r.write("land-and-fail", "")
	if _, err := r.pass(plan); err == nil {
		t.Fatal("failed adrules was acknowledged")
	}
	select {
	case <-done:
		t.Fatal("detached without acknowledgement")
	default:
	}
	recordingClient(t, path)("gen", "slot1", tlsRecording)
	if len(q.Events) != 1 {
		t.Fatal("closed receiver before confirmed rewrite")
	}
	os.Remove(r.path("land-and-fail"))
	verify(false, true)
	awaitAnswer()
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("receiver left behind: %v", err)
	}
}

func TestRecordingAdoptionAndTimedOutDetach(t *testing.T) {
	r := newCoreRig(t)
	w := r.w
	w.lockPath = filepath.Join(shortDir(t), "runtime.lock")
	defer w.recording.shutdown()
	q := &RecordingQueue{Events: make(chan RecordingEvent, 1)}
	if epoch, err := w.SetRecording(t.Context(), "early", "", q); err != nil || epoch != "" {
		t.Fatalf("early arm %q %v", epoch, err)
	}
	path := w.recording.desired.Load().Socket
	plan := r.plan(1, Passage{}, Passage{})
	report, err := r.pass(plan)
	if err != nil || !slices.Contains(report.Steps, routingStep) || w.CoreEpoch() != "e1" {
		t.Fatalf("adoption %v, %v", report.Steps, err)
	}
	data, err := os.ReadFile(r.path("payload"))
	if err != nil || !bytes.Contains(data, []byte(`"X-Gen":"early"`)) {
		t.Fatalf("missing adopted webhook %v", err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := w.StopRecording(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("detach %v", err)
	}
	recordingClient(t, path)("early", "slot1", tlsRecording)
	if len(q.Events) != 0 || w.recording.target.Load() != nil {
		t.Fatal("retaining events after timeout")
	}
	if report, err = r.pass(plan); err != nil || !slices.Contains(report.Steps, routingStep) {
		t.Fatalf("no retry %v, %v", report.Steps, err)
	}
	if _, err = os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("receiver not closed after retry: %v", err)
	}
}

func TestRecordingWorkerShutdown(t *testing.T) {
	dir := shortDir(t)
	w, err := Open(Options{DataDir: dir, RunDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = w.SetRecording(t.Context(), "active", "", &RecordingQueue{Events: make(chan RecordingEvent, 1)}); err != nil {
		t.Fatal(err)
	}
	path := w.recording.desired.Load().Socket
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err = w.Run(ctx, nil, nil, nil); err != nil {
		t.Fatal(err)
	}
	if _, err = os.Stat(path); !errors.Is(err, os.ErrNotExist) || w.recording.target.Load() != nil {
		t.Fatalf("receiver remained on shutdown: %v", err)
	}
}

func TestRecordingSniffingKeepsRuledSlotsAndHealsCrash(t *testing.T) {
	t.Run("ruled slot keeps sniffing without cutover", func(t *testing.T) {
		r := newCoreRig(t)
		w := r.w
		w.lockPath = filepath.Join(shortDir(t), "runtime.lock")
		defer w.recording.shutdown()
		plan := r.ruled(1, onSrv, ruleOn("r1", "aaaaaaaa", domain.Blocked()))
		r.adopted(plan)
		w.core.reads.Wait()
		for len(w.wake) > 0 {
			<-w.wake
		}
		q := &RecordingQueue{Events: make(chan RecordingEvent, 4)}
		done := make(chan error, 1)
		go func() {
			_, err := w.SetRecording(t.Context(), "gen", "slot1", q)
			done <- err
		}()
		<-w.wake
		report, err := r.pass(plan)
		if err != nil || !slices.Contains(report.Steps, routingStep) || len(r.flagWrites()) != 0 {
			t.Fatalf("start: steps %v flags %v err %v", report.Steps, r.flagWrites(), err)
		}
		for _, step := range report.Steps {
			if strings.Contains(step, "inbound") {
				t.Fatalf("already-sniffing slot cut over on start: %v", report.Steps)
			}
		}
		if err := <-done; err != nil {
			t.Fatal(err)
		}
		go func() { done <- w.StopRecording(t.Context()) }()
		<-w.wake
		report, err = r.pass(plan)
		if err != nil || !slices.Contains(report.Steps, routingStep) || len(r.flagWrites()) != 0 {
			t.Fatalf("stop: steps %v flags %v err %v", report.Steps, r.flagWrites(), err)
		}
		for _, step := range report.Steps {
			if strings.Contains(step, "inbound") {
				t.Fatalf("already-sniffing slot cut over on stop: %v", report.Steps)
			}
		}
		if err := <-done; err != nil {
			t.Fatal(err)
		}
		if !slices.Contains(r.inbounds(), tcpListener("slot1", listenMode{sniffs: true})) {
			t.Fatalf("ruled slot lost sniffing: %v", r.inbounds())
		}
	})

	t.Run("adoption heals sniffing left by crashed recording", func(t *testing.T) {
		r := newCoreRig(t)
		plan := r.plan(1, Passage{}, Passage{})
		r.healthy(plan)
		// Simulate core left with slot1 sniffing from a previous daemon that crashed mid-recording.
		plain1, sniff1 := tcpListener("slot1", listenMode{}), tcpListener("slot1", listenMode{sniffs: true})
		in := slices.Clone(r.inbounds())
		for i, tag := range in {
			if tag == plain1 {
				in[i] = sniff1
			}
		}
		r.write("inbounds", strings.Join(in, "\n")+"\n")
		report, err := r.pass(plan)
		if err != nil || len(r.flagWrites()) != 0 || r.slot(report, "slot1").Phase != Ready {
			t.Fatalf("heal: %+v, flags %v, err %v", report.Slots, r.flagWrites(), err)
		}
		if got := r.inbounds(); !slices.Contains(got, plain1) || slices.Contains(got, sniff1) {
			t.Fatalf("adoption did not restore plain TCP inbound: %v", got)
		}
	})
}
