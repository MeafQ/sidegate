package daemon

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"reflect"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"sidegate/internal/domain"
	gateway "sidegate/internal/runtime"
	"sidegate/internal/smartdns"
	"sidegate/internal/unifi"
)

const (
	ownerToken = "owner-123456789012345"
	otherToken = "other-123456789012345"
)

type recordingRig struct {
	t                *testing.T
	app              *App
	h                http.Handler
	epoch            string
	scope            domain.SlotID
	gen              string
	q                *gateway.RecordingQueue
	flows            []gateway.Flow
	tcp              bool
	destroyAvailable bool
	closeFlows       func(context.Context, domain.SlotID, netip.Addr) (gateway.CloseFlowsReport, error)
	stops, reads     int
	onSample         func()
	onStop           func()
}

func (f *recordingRig) SetRecording(_ context.Context, gen string, scope domain.SlotID, q *gateway.RecordingQueue) (string, error) {
	f.gen, f.scope, f.q = gen, scope, q
	return f.epoch, nil
}

func (f *recordingRig) StopRecording(context.Context) error {
	if f.onStop != nil {
		f.onStop()
	}
	f.stops++
	f.q = nil
	return nil
}

func (f *recordingRig) TCPDestroyAvailable() bool { return f.destroyAvailable }

func (f *recordingRig) CloseSlotFlows(ctx context.Context, slot domain.SlotID, ip netip.Addr) (gateway.CloseFlowsReport, error) {
	return f.closeFlows(ctx, slot, ip)
}

func (f *recordingRig) CoreEpoch() string { return f.epoch }

func (f *recordingRig) Activity(context.Context) ([]gateway.Flow, bool) {
	f.reads++
	if f.onSample != nil {
		f.onSample()
	}
	return f.flows, f.tcp
}

func recordingTest(t *testing.T, test func(*testing.T, *recordingRig)) {
	t.Helper()
	synctest.Test(t, func(t *testing.T) {
		a := &App{bootstrap: Bootstrap{BasePath: DefaultBasePath}, proof: []byte("proof")}
		a.view.Store(&View{Slots: []SlotView{{ID: "vpn"}, {ID: "lan"}}})
		f := &recordingRig{app: a, t: t, epoch: "first", tcp: true}
		a.recordings.worker = f
		defer a.recordings.close()
		f.h = a.handler(nil, func() string { return "csrf" }, nil)
		test(t, f)
	})
}

func (f *recordingRig) request(action, token, body, csrf string, status int) string {
	f.t.Helper()
	method := http.MethodPost
	if action == "" {
		method = http.MethodGet
	}
	req := httptest.NewRequest(method, DefaultBasePath+"api/activity/recording"+action, strings.NewReader(body))
	req.Header.Set(AuthHeader, "owner")
	req.Header.Set(RoleHeader, "owner")
	req.Header.Set(ProofHeader, "proof")
	req.Header.Set(CSRFHeader, csrf)
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set(recordHeader, token)
	}
	rw := httptest.NewRecorder()
	f.h.ServeHTTP(rw, req)
	if rw.Code != status || rw.Header().Get("Cache-Control") != "no-store" || rw.Header().Get(RevisionHeader) != "" {
		f.t.Fatalf("%s: %d, %v, %.400s", action, rw.Code, rw.Header(), rw.Body.String())
	}
	return rw.Body.String()
}

func (f *recordingRig) view(action, body string) RecordingView {
	f.t.Helper()
	data := f.request(action, ownerToken, body, "csrf", 200)
	var v RecordingView
	if err := json.Unmarshal([]byte(data), &v); err != nil || v.Items == nil || v.Limit != 4096 {
		f.t.Fatalf("%v: %.400s", err, data)
	}
	ids := map[uint64]bool{0: true}
	for _, item := range v.Items {
		if item.Hits == 0 {
			f.t.Fatalf("row without a recorded hit: %+v", item)
		}
		if ids[item.ID] {
			f.t.Fatalf("a second row %d: %+v", item.ID, v.Items)
		}
		ids[item.ID] = true
	}
	return v
}

func generationBody(gen string) string { return fmt.Sprintf(`{"generation":%q}`, gen) }

func (f *recordingRig) emit(e gateway.RecordingEvent) {
	if e.At.IsZero() {
		e.At = time.Now().UTC()
	}
	queue := f.q
	queue.Events <- e
	select {
	case queue.Ready <- struct{}{}:
	default:
	}
}

func TestRecordingOwnership(t *testing.T) {
	recordingTest(t, func(t *testing.T, f *recordingRig) {
		if v := f.view("", ""); !reflect.DeepEqual(v, emptyRecording("idle")) {
			t.Fatal(v)
		}
		for _, token := range []string{"", "short", strings.Repeat("x", 129), "contains whitespace", "non-ascii-characters-🎈"} {
			f.request("/start", token, "{}", "csrf", 400)
		}
		for _, body := range []string{"null", `{"slot":null}`, `{"bad":""}`, `{"slot":"missing"}`} {
			f.request("/start", ownerToken, body, "csrf", 400)
		}
		f.request("/start", ownerToken, "{}", "wrong", 403)
		f.flows = []gateway.Flow{{Identity: "tcp:1", Slot: "vpn", Network: "tcp", Destination: "203.0.113.1:443"}, lanSample(1, 0, 0)}
		v := f.view("/start", `{"slot":"vpn"}`)
		if v.State != "recording" || v.Generation == "" || v.Generation != f.gen || v.Scope != "vpn" || f.scope != v.Scope || v.StoppedAt != nil || v.ExpiresAt.Sub(*v.StartedAt) != 10*time.Minute || !v.TCPAvailable || len(v.Items) != 0 || cap(f.q.Events) != 4096 {
			t.Fatal(v)
		}
		f.emit(gateway.RecordingEvent{Slot: "vpn", Network: "tcp", Destination: "203.0.113.1:443"})
		f.emit(lanEvent(2, false, 0, 0))
		if f.app.recordings.session.owner != sha256.Sum256([]byte(ownerToken)) {
			t.Fatal("wrong capability digest")
		}
		for _, token := range []string{"", otherToken} {
			data := f.request("", token, "", "", 200)
			want, _ := json.Marshal(emptyRecording("busy"))
			if data != string(want) {
				t.Fatalf("disclosed capture %s", data)
			}
		}
		body := generationBody(v.Generation)
		for action, payload := range map[string]string{"/start": "{}", "/clear": body, "/stop": body, "/end": ""} {
			f.request(action, ownerToken, payload, "", 403)
			f.request(action, "", payload, "csrf", 400)
			data := f.request(action, otherToken, payload, "csrf", 409)
			var refusal errorBody
			if json.Unmarshal([]byte(data), &refusal) != nil || refusal.Kind != "conflict" || refusal.Reason != RefusedBusy || strings.Contains(data, v.Generation) {
				t.Fatal(data)
			}
		}
		if f.reads != 1 || f.stops != 0 {
			t.Fatal("non-owner sampled or stopped")
		}
		got := f.view("/stop", body)
		if got.State != "stopped" || got.StoppedAt == nil || got.Interrupted || got.Expired || f.stops != 1 || f.q != nil || len(got.Items) != 1 || got.Items[0].Slot != "vpn" || *got.Items[0].OpenFlows != 0 {
			t.Fatal(got)
		}
		f.flows = nil
		if v := f.view("", ""); !reflect.DeepEqual(v, got) || f.reads != 2 {
			t.Fatal("frozen view changed", v)
		}
		if got := f.request("", otherToken, "", "", 200); !strings.Contains(got, `"state":"busy"`) || strings.Contains(got, "203.0.113") {
			t.Fatal(got)
		}
		if v := f.view("/clear", body); !reflect.DeepEqual(v, emptyRecording("idle")) {
			t.Fatal(v)
		}
	})
}

func TestRecordingEnd(t *testing.T) {
	recordingTest(t, func(t *testing.T, f *recordingRig) {
		idle := emptyRecording("idle")
		if v := f.view("/end", ""); !reflect.DeepEqual(v, idle) || f.stops != 0 {
			t.Fatal("nothing to end", v, f.stops)
		}
		for _, frozen := range []bool{false, true} {
			gen := f.view("/start", "{}").Generation
			f.emit(gateway.RecordingEvent{Slot: "vpn", Network: "tcp", Destination: "203.0.113.1:443"})
			if frozen {
				f.view("/stop", generationBody(gen))
			}
			f.stops = 0
			if v := f.view("/end", ""); !reflect.DeepEqual(v, idle) || f.app.recordings.session != nil || f.q != nil {
				t.Fatal("still there", v)
			}
			if want := map[bool]int{false: 1, true: 0}[frozen]; f.stops != want {
				t.Fatalf("frozen %v: the core stopped %d times, want %d", frozen, f.stops, want)
			}
		}
		if got := f.request("/start", otherToken, "{}", "csrf", 200); !strings.Contains(got, `"state":"recording"`) {
			t.Fatal("another tab can't record at once", got)
		}
	})
}

func lanSample(id, up, down uint64) gateway.Flow {
	return gateway.Flow{Identity: fmt.Sprintf("lan:lan:%d", id), Slot: "lan", MeterID: id, Network: "udp", Destination: "dns.test:53", Up: &up, Down: &down}
}

func lanEvent(id uint64, closed bool, up, down uint64) gateway.RecordingEvent {
	return gateway.RecordingEvent{Slot: "lan", LAN: true, MeterID: id, Network: "udp", Destination: "dns.test:53", Closed: closed, Up: up, Down: down}
}

func TestRecordingMeterBaselineFinalBytesAndClear(t *testing.T) {
	recordingTest(t, func(t *testing.T, f *recordingRig) {
		f.tcp = false
		f.flows = []gateway.Flow{lanSample(1, 100, 200), lanSample(2, 4, 5)}
		f.onSample = func() {
			if f.q == nil {
				t.Fatal("sample before arming")
			}
			f.emit(lanEvent(2, false, 0, 0))
			f.emit(gateway.RecordingEvent{Slot: "lan", LAN: true, Network: "udp", Destination: "dns.test:53", OutboundTag: "direct.2000", Protocol: "dns"})
		}
		start := f.view("/start", "{}")
		f.onSample = nil
		check := func(v RecordingView, up, down uint64) {
			t.Helper()
			if len(v.Items) != 1 || v.TCPAvailable {
				t.Fatal(v)
			}
			row := v.Items[0]
			if row.Hits != 1 || *row.Up != up || *row.Down != down || *row.OpenFlows != 1 || row.LastRule != nil || row.LastExit.Kind != "direct" || row.Protocol != "dns" || !row.LastSeenAt.Equal(*start.StartedAt) {
				t.Fatalf("row %+v, bytes %d %d, open %d", row, *row.Up, *row.Down, *row.OpenFlows)
			}
		}
		check(start, 4, 5)
		f.flows = []gateway.Flow{lanSample(1, 108, 220), lanSample(2, 10, 12)}
		check(f.view("", ""), 10, 12)
		// The old meter closes during a sample that still includes it.
		f.onSample = func() { f.emit(lanEvent(1, true, 110, 230)) }
		check(f.view("", ""), 10, 12)
		f.onSample = nil
		f.flows = []gateway.Flow{lanSample(2, 12, 14)}
		check(f.view("", ""), 12, 14)
		old := f.q
		old.Dropped.Add(7)
		clear := f.view("/clear", generationBody(start.Generation))
		if clear.State != "recording" || clear.Generation == start.Generation || clear.Dropped != 0 || f.q == old || len(clear.Items) != 0 || !clear.ExpiresAt.Equal(*start.ExpiresAt) || f.reads != 5 {
			t.Fatal(clear)
		}
		old.Events <- lanEvent(3, false, 0, 0)
		f.emit(lanEvent(2, true, 90, 91))
		if v := f.view("", ""); len(v.Items) != 0 {
			t.Fatal("cleared meter returned", v)
		}
		f.request("/stop", ownerToken, generationBody(start.Generation), "csrf", 409)
		f.emit(lanEvent(4, false, 0, 0))
		f.q.Dropped.Add(3)
		f.onStop = func() { f.emit(lanEvent(4, true, 7, 8)) }
		got := f.view("/stop", generationBody(clear.Generation))
		if len(got.Items) != 1 || got.Dropped != 3 || *got.Items[0].Up != 7 || *got.Items[0].Down != 8 || got.Items[0].Hits != 1 || *got.Items[0].OpenFlows != 0 {
			t.Fatal(got)
		}
	})
}

func TestRecordingTransparentHitsAndSamples(t *testing.T) {
	recordingTest(t, func(t *testing.T, f *recordingRig) {
		const ip = "203.0.113.5:443"
		old := gateway.Flow{Identity: "tcp:old", Slot: "vpn", Network: "tcp", Destination: ip}
		f.flows = []gateway.Flow{old}
		start := f.view("/start", "{}")
		if len(start.Items) != 0 {
			t.Fatal(start)
		}
		e := gateway.RecordingEvent{Slot: "vpn", Network: "tcp", Destination: "video.test:443", OriginalDestination: ip, Protocol: "tls", Rule: "one", OutboundTag: "o.srv.abcdef0123456789", At: time.Now().UTC().Add(time.Second)}
		f.emit(e)
		e.At = e.At.Add(-time.Second)
		e.Rule = ""
		e.OutboundTag = "block"
		f.emit(e)
		f.flows = []gateway.Flow{old, {Identity: "tcp:1", Slot: "vpn", Network: "tcp", Destination: ip}, {Identity: "tcp:2", Slot: "vpn", Network: "tcp", Destination: ip}}
		for range 3 {
			v := f.view("", "")
			row := v.Items[0]
			if len(v.Items) != 1 || row.Hits != 2 || row.Destination != "video.test:443" || row.OriginalDestination != ip || row.Protocol != "tls" || *row.LastRule != "one" || *row.LastExit != (RecordingExit{Kind: "server", Server: "srv"}) || *row.OpenFlows != 2 || row.Up != nil || row.Down != nil || row.LastSeenAt.Sub(row.FirstSeenAt) != time.Second {
				t.Fatalf("%+v", v)
			}
		}
		f.tcp, f.flows = false, nil
		e.At = time.Now().UTC().Add(time.Second)
		f.emit(e)
		v := f.view("", "")
		if v.TCPAvailable || v.Items[0].OpenFlows != nil || v.Items[0].Hits != 3 || v.Items[0].LastRule != nil || v.Items[0].LastExit.Kind != "block" {
			t.Fatal(v)
		}
		f.tcp, f.flows = true, []gateway.Flow{old}
		if v = f.view("", ""); *v.Items[0].OpenFlows != 0 {
			t.Fatal("failed poll forgot an old socket", v)
		}
		f.flows = nil
		f.view("", "")
		f.flows = []gateway.Flow{old}
		if v = f.view("", ""); *v.Items[0].OpenFlows != 1 {
			t.Fatal("valid poll did not release an identity", v)
		}
		if v = f.view("/clear", generationBody(start.Generation)); len(v.Items) != 0 {
			t.Fatal(v)
		}
		f.emit(e)
		if v = f.view("", ""); *v.Items[0].OpenFlows != 0 || v.Items[0].Hits != 1 {
			t.Fatal("Clear kept a pre-existing socket", v)
		}
		if recordingExit("h.srv.abcdef.root") != nil || recordingExit("") != nil {
			t.Fatal("unknown exit was disclosed")
		}
	})
}

func TestRecordingUncertainBaselineLastsOneGeneration(t *testing.T) {
	recordingTest(t, func(t *testing.T, f *recordingRig) {
		old := gateway.Flow{Identity: "tcp:old", Slot: "vpn", Network: "tcp", Destination: "192.0.2.1:443"}
		var v RecordingView
		for i, valid := range []bool{false, true, false} {
			f.tcp, f.flows = valid, []gateway.Flow{lanSample(1, 100, 200)}
			if valid {
				f.flows = append(f.flows, old)
			}
			if i == 0 {
				v = f.view("/start", "{}")
			} else {
				v = f.view("/clear", generationBody(v.Generation))
			}
			if len(v.Items) != 0 || v.TCPAvailable != valid {
				t.Fatal(v)
			}
			id := uint64(i + 2)
			f.emit(gateway.RecordingEvent{Slot: "vpn", Network: "tcp", Destination: old.Destination})
			f.emit(lanEvent(id, false, 0, 0))
			f.tcp, f.flows = true, []gateway.Flow{old, lanSample(1, 300, 400), lanSample(id, 7, 9)}
			v = f.view("", "")
			if v.TCPAvailable != valid || len(v.Items) != 2 {
				t.Fatalf("good sample after baseline valid=%t: %+v", valid, v)
			}
			lan, vpn := v.Items[0], v.Items[1]
			if lan.Slot != "lan" || *lan.OpenFlows != 1 || *lan.Up != 7 || *lan.Down != 9 || lan.Hits != 1 {
				t.Fatal(lan)
			}
			if (vpn.OpenFlows != nil) != valid || valid && *vpn.OpenFlows != 0 {
				t.Fatalf("baseline valid %t: %+v", valid, vpn)
			}
		}
	})
}

func TestRecordingStopKeepsUncertainBaselineWarning(t *testing.T) {
	recordingTest(t, func(t *testing.T, f *recordingRig) {
		f.tcp = false
		start := f.view("/start", "{}")
		f.emit(gateway.RecordingEvent{Slot: "vpn", Network: "tcp", Destination: "192.0.2.1:443"})
		f.tcp = true
		stopped := f.view("/stop", generationBody(start.Generation))
		for _, v := range []RecordingView{stopped, f.view("", "")} {
			if v.State != "stopped" || v.TCPAvailable || len(v.Items) != 1 || v.Items[0].OpenFlows != nil {
				t.Fatalf("final sample lost the baseline warning: %+v", v)
			}
		}
	})
}

func TestRecordingLimitsAndExpiry(t *testing.T) {
	t.Run("heartbeat", func(t *testing.T) {
		recordingTest(t, func(t *testing.T, f *recordingRig) {
			f.view("/start", "{}")
			time.Sleep(25 * time.Second)
			f.view("", "")
			time.Sleep(25 * time.Second)
			f.request("", otherToken, "", "", 200)
			time.Sleep(6 * time.Second)
			synctest.Wait()
			if f.stops != 1 || f.app.recordings.session != nil || f.view("", "").State != "idle" {
				t.Fatal("unattended session survived")
			}
		})
	})
	t.Run("maximum duration and frozen expiry", func(t *testing.T) {
		recordingTest(t, func(t *testing.T, f *recordingRig) {
			f.view("/start", "{}")
			for range 29 {
				time.Sleep(20 * time.Second)
				if f.view("", "").State != "recording" {
					t.Fatal("stopped early")
				}
			}
			time.Sleep(21 * time.Second)
			synctest.Wait()
			if v := f.view("", ""); f.stops != 1 || v.State != "stopped" || !v.Expired || v.Capped || v.Interrupted {
				t.Fatal("no automatic stop", v)
			}
			time.Sleep(50 * time.Second)
			if f.view("", "").State != "stopped" {
				t.Fatal("expired early")
			}
			time.Sleep(61 * time.Second)
			synctest.Wait()
			if f.app.recordings.session != nil {
				t.Fatal("frozen snapshot retained")
			}
		})
	})
	t.Run("restart", func(t *testing.T) {
		recordingTest(t, func(t *testing.T, f *recordingRig) {
			f.epoch = ""
			f.view("/start", "{}")
			f.app.recordings.mu.Lock()
			f.epoch = "first"
			f.app.recordings.mu.Unlock()
			time.Sleep(2 * time.Second)
			synctest.Wait()
			if f.stops != 0 {
				t.Fatal("initial core activation interrupted recording")
			}
			f.app.recordings.mu.Lock()
			f.epoch = "second"
			f.app.recordings.mu.Unlock()
			time.Sleep(2 * time.Second)
			synctest.Wait()
			if f.stops != 1 {
				t.Fatal("restart did not detach")
			}
			if v := f.view("", ""); !v.Interrupted || v.State != "stopped" || v.Capped || v.Expired {
				t.Fatal(v)
			}
		})
	})
	t.Run("cap", func(t *testing.T) {
		recordingTest(t, func(t *testing.T, f *recordingRig) {
			f.view("/start", "{}")
			for i := range 4096 {
				f.emit(gateway.RecordingEvent{Slot: "vpn", Network: "udp", Destination: fmt.Sprintf("dns%d.test:53", i)})
			}
			synctest.Wait()
			if f.stops != 1 || f.q != nil {
				t.Fatal("reaching limit did not detach")
			}
			v := f.view("", "")
			if v.State != "stopped" || !v.Capped || v.Interrupted || v.Expired || len(v.Items) != 4096 || v.Items[0].OpenFlows != nil {
				t.Fatalf("cap: %s %d", v.State, len(v.Items))
			}
		})
	})
	t.Run("bounded baseline", func(t *testing.T) {
		recordingTest(t, func(t *testing.T, f *recordingRig) {
			for i := range recordingBaselineLimit + 1 {
				f.flows = append(f.flows, gateway.Flow{Identity: fmt.Sprintf("tcp:%d", i), Slot: "vpn", Network: "tcp", Destination: "192.0.2.1:443"})
			}
			if v := f.view("/start", "{}"); len(v.Items) != 0 || v.Capped || len(f.app.recordings.session.ignored) != recordingBaselineLimit {
				t.Fatal("old sockets consumed rows or exceeded the baseline bound")
			}
			f.emit(gateway.RecordingEvent{Slot: "vpn", Network: "tcp", Destination: "192.0.2.1:443"})
			if v := f.view("", ""); v.Items[0].OpenFlows != nil {
				t.Fatal("attributed a socket outside the baseline bound", v)
			}
		})
	})
}

func TestRecordingSniffedLANDecisionDoesNotAddAHit(t *testing.T) {
	for _, first := range []bool{true, false} {
		t.Run(fmt.Sprintf("decision first %t", first), func(t *testing.T) {
			recordingTest(t, func(t *testing.T, f *recordingRig) {
				f.view("/start", "{}")
				meter := gateway.RecordingEvent{Slot: "lan", LAN: true, Network: "tcp", Destination: "192.0.2.3:443", MeterID: 32}
				decision := gateway.RecordingEvent{Slot: "lan", LAN: true, Network: "tcp", Destination: "video.test:443", OriginalDestination: meter.Destination, Protocol: "tls", OutboundTag: "block"}
				if first {
					f.emit(decision)
					if v := f.view("", ""); len(v.Items) != 0 {
						t.Fatal("decision without a LAN meter created a row", v)
					}
				}
				f.emit(meter)
				if !first {
					f.emit(decision)
				}
				meter.Closed, meter.Up, meter.Down = true, 55, 80
				f.emit(meter)
				v := f.view("", "")
				if len(v.Items) != 1 {
					t.Fatal(v)
				}
				row := v.Items[0]
				if row.Destination != decision.Destination || row.OriginalDestination != meter.Destination || row.Hits != 1 || *row.Up != 55 || *row.Down != 80 || *row.OpenFlows != 0 || row.LastExit.Kind != "block" {
					t.Fatal(row)
				}
			})
		})
	}
}

// A row is the same one to the page whatever name it learns, and another recording's rows are never taken for it.
func TestARowKeepsItsIDThroughEveryName(t *testing.T) {
	recordingTest(t, func(t *testing.T, f *recordingRig) {
		const ip, client = "192.0.2.3:443", "192.168.1.10"
		start := f.view("/start", "{}")
		row := func(destination string) uint64 {
			t.Helper()
			for _, item := range f.view("", "").Items {
				if item.Destination == destination {
					return item.ID
				}
			}
			t.Fatalf("no row to %s", destination)
			return 0
		}
		same := func(what string, got, want uint64) {
			t.Helper()
			if got != want {
				t.Errorf("%s: row %d is %d now", what, want, got)
			}
		}
		open := func(id uint64, destination string) gateway.RecordingEvent {
			e := gateway.RecordingEvent{Slot: "lan", LAN: true, Network: "tcp", ClientIP: client, Destination: destination, MeterID: id}
			f.emit(e)
			return e
		}
		named := func(e gateway.RecordingEvent, name string) gateway.RecordingEvent {
			e.Destination, e.OriginalDestination = name, e.Destination
			f.emit(e)
			return e
		}

		// A transparent row's address is its last decision's.
		hit := gateway.RecordingEvent{Slot: "vpn", Network: "tcp", Destination: "video.test:443", OriginalDestination: "192.0.2.1:443"}
		f.emit(hit)
		video := row("video.test:443")
		hit.OriginalDestination = "192.0.2.2:443"
		f.emit(hit)
		same("another address", row("video.test:443"), video)

		// The core's decision names a LAN flow it saw by address.
		open(1, ip)
		raw := row(ip)
		decision := gateway.RecordingEvent{Slot: "lan", LAN: true, Network: "tcp", Destination: "a.test:443", OriginalDestination: ip}
		f.emit(decision)
		same("named by the core", row("a.test:443"), raw)

		// The relay reads a name off the flow itself.
		second := open(2, "192.0.2.4:443")
		raw = row("192.0.2.4:443")
		named(second, "b.test:443")
		same("named by the relay", row("b.test:443"), raw)

		// A row another flow keeps under its address is still that row, and the name's is a new one.
		third := open(3, "192.0.2.5:443")
		open(4, "192.0.2.5:443")
		raw = row("192.0.2.5:443")
		named(third, "c.test:443")
		same("kept by another flow", row("192.0.2.5:443"), raw)
		if row("c.test:443") == raw {
			t.Error("two rows share an ID")
		}

		// One whose name is another row's joins that row.
		open(5, "d.test:443")
		known := row("d.test:443")
		open(6, "192.0.2.6:443")
		decision.Destination, decision.OriginalDestination = "d.test:443", "192.0.2.6:443"
		f.emit(decision)
		same("joined by another", row("d.test:443"), known)

		last := uint64(0)
		for _, item := range f.view("", "").Items {
			last = max(last, item.ID)
		}
		cleared := f.view("/clear", generationBody(start.Generation))
		f.emit(hit)
		if id := row("video.test:443"); id <= last {
			t.Errorf("after Clear a new row is %d, and %d was one's before", id, last)
		} else {
			last = id
		}
		f.view("/stop", generationBody(cleared.Generation))
		f.view("/start", "{}")
		f.emit(hit)
		if id := row("video.test:443"); id <= last {
			t.Errorf("in another recording a new row is %d, and %d was one's before", id, last)
		}
	})
}

func TestRecordingSharedAddressHasNoInventedFlowCounts(t *testing.T) {
	recordingTest(t, func(t *testing.T, f *recordingRig) {
		f.view("/start", "{}")
		for _, name := range []string{"a.test:443", "b.test:443"} {
			f.emit(gateway.RecordingEvent{Slot: "vpn", Network: "tcp", Destination: name, OriginalDestination: "192.0.2.1:443"})
		}
		f.flows = []gateway.Flow{{Slot: "vpn", Network: "tcp", Destination: "192.0.2.1:443"}}
		v := f.view("", "")
		if len(v.Items) != 2 || v.Items[0].OpenFlows != nil || v.Items[1].OpenFlows != nil {
			t.Fatal(v)
		}
	})
}

func TestRecordingSharedLANDecision(t *testing.T) {
	for before := 0; before <= 2; before++ {
		t.Run(fmt.Sprintf("%d meters before webhook", before), func(t *testing.T) {
			recordingTest(t, func(t *testing.T, f *recordingRig) {
				start := *f.view("/start", "{}").StartedAt
				first, second := lanEvent(1, false, 0, 0), lanEvent(2, false, 0, 0)
				first.ClientIP, second.ClientIP = "192.168.1.20", "192.168.1.10"
				first.At, second.At = start, start.Add(time.Second)
				first.Destination, second.Destination = "192.0.2.1:53", "192.0.2.1:53"
				decision := gateway.RecordingEvent{Slot: "lan", LAN: true, Network: "udp", Destination: "dns.test:53",
					OriginalDestination: first.Destination, Protocol: "dns", Rule: "fresh", OutboundTag: "direct.2000", At: start.Add(time.Second)}
				meters := []gateway.RecordingEvent{first, second}
				for _, m := range meters[:before] {
					f.emit(m)
				}
				f.emit(decision)
				stale := decision
				stale.Rule, stale.OutboundTag, stale.At = "stale", "block", start
				f.emit(stale)
				for _, m := range meters[before:] {
					f.emit(m)
				}
				f.flows = []gateway.Flow{lanSample(1, 7, 8), lanSample(2, 12, 13)}
				v := f.view("", "")
				if len(v.Items) != 2 {
					t.Fatalf("shared webhook created or lost a row: %+v", v.Items)
				}
				for _, row := range v.Items {
					if row.Hits != 1 || row.Protocol != "dns" || row.LastRule == nil || *row.LastRule != "fresh" || row.LastExit.Kind != "direct" ||
						row.OriginalDestination != first.Destination || row.Destination != decision.Destination || *row.OpenFlows != 1 {
						t.Fatalf("route or counts: %+v", row)
					}
				}
				b, a := v.Items[0], v.Items[1]
				if b.ClientIP != second.ClientIP || *b.Up != 12 || *b.Down != 13 || !b.FirstSeenAt.Equal(second.At) || !b.LastSeenAt.Equal(second.At) ||
					a.ClientIP != first.ClientIP || *a.Up != 7 || *a.Down != 8 || !a.FirstSeenAt.Equal(first.At) || !a.LastSeenAt.Equal(first.At) {
					t.Fatalf("shared bytes or times: %+v", v.Items)
				}
				second.Closed, second.Up, second.Down = true, 15, 16
				f.emit(second)
				f.flows = f.flows[:1]
				decision.Rule, decision.At = "updated", start.Add(2*time.Second)
				f.emit(decision)
				v = f.view("", "")
				b, a = v.Items[0], v.Items[1]
				if len(v.Items) != 2 || *b.LastRule != "fresh" || *a.LastRule != "updated" || *b.OpenFlows != 0 || *b.Up != 15 || *b.Down != 16 ||
					*a.OpenFlows != 1 || *a.Up != 7 || *a.Down != 8 || !a.LastSeenAt.Equal(first.At) {
					t.Fatal(v.Items)
				}
			})
		})
	}
}

func TestRecordingLANDecisionKeepsFinishedClient(t *testing.T) {
	recordingTest(t, func(t *testing.T, f *recordingRig) {
		f.view("/start", "{}")
		first := lanEvent(1, false, 0, 0)
		first.ClientIP = "192.168.1.10"
		f.emit(first)
		decision := gateway.RecordingEvent{Slot: first.Slot, LAN: true, Network: first.Network, Destination: first.Destination,
			OriginalDestination: "192.0.2.1:53", Protocol: "dns", Route: "home", Rule: "a", OutboundTag: "o.alpha.123"}
		f.emit(decision)
		f.flows = []gateway.Flow{lanSample(1, 1, 2)}
		if v := f.view("", ""); len(v.Items) != 1 || *v.Items[0].OpenFlows != 1 {
			t.Fatal(v.Items)
		}
		first.Closed = true
		f.emit(first)
		time.Sleep(lanDecisionWindow + time.Second)
		second := lanEvent(2, false, 0, 0)
		second.ClientIP = "192.168.1.20"
		f.emit(second)
		decision.OriginalDestination, decision.Protocol = "", "quic"
		decision.Route, decision.Rule, decision.OutboundTag = "work", "b", "o.beta.456"
		f.emit(decision)
		f.flows = []gateway.Flow{lanSample(2, 3, 4)}
		v := f.view("", "")
		if len(v.Items) != 2 {
			t.Fatal(v.Items)
		}
		b, a := v.Items[0], v.Items[1]
		if a.ClientIP != first.ClientIP || a.LastExit.Server != "alpha" || *a.LastRule != "a" || *a.LastRoute != "home" ||
			a.OriginalDestination != "192.0.2.1:53" || a.Protocol != "dns" || *a.OpenFlows != 0 ||
			b.ClientIP != second.ClientIP || b.LastExit.Server != "beta" || *b.LastRule != "b" || *b.LastRoute != "work" {
			t.Fatalf("decisions crossed clients: %+v", v.Items)
		}
	})
}

func TestRecordingRepeatShortLANFlow(t *testing.T) {
	for _, tc := range []struct {
		name string
		gap  time.Duration
		raw  bool
	}{
		{"same destination", time.Millisecond, false},
		{"reused decision", time.Millisecond, true},
		{"merge into finished row", lanDecisionWindow + time.Second, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			recordingTest(t, func(t *testing.T, f *recordingRig) {
				f.view("/start", "{}")
				m := lanEvent(1, false, 0, 0)
				m.ClientIP = "192.168.1.10"
				e := gateway.RecordingEvent{Slot: m.Slot, LAN: true, Network: m.Network, Destination: m.Destination,
					Protocol: "dns", Route: "home", Rule: "a", OutboundTag: "o.alpha.123"}
				if tc.raw {
					m.Destination = "192.0.2.1:53"
					e.OriginalDestination = m.Destination
				}
				f.emit(m)
				f.emit(e)
				m.Closed = true
				f.emit(m)
				time.Sleep(tc.gap)
				m.MeterID, m.Closed = 2, false
				f.emit(m)
				m.Closed = true
				f.emit(m)
				time.Sleep(time.Millisecond)
				e.Route, e.Rule, e.OutboundTag, e.Protocol = "work", "b", "o.beta.456", "quic"
				if !tc.raw {
					e.OriginalDestination = "192.0.2.2:53"
				}
				f.emit(e)
				v := f.view("", "")
				if len(v.Items) != 1 {
					t.Fatal(v.Items)
				}
				a := v.Items[0]
				if a.Hits != 2 || *a.OpenFlows != 0 || a.LastExit.Server != "beta" || *a.LastRule != "b" || *a.LastRoute != "work" ||
					a.Protocol != "quic" || a.OriginalDestination != e.OriginalDestination || a.Destination != e.Destination {
					t.Fatalf("repeat lost its decision: %+v", a)
				}

				time.Sleep(time.Millisecond)
				m.ClientIP, m.MeterID, m.Closed = "192.168.1.20", 3, false
				f.emit(m)
				e.Route, e.Rule, e.OutboundTag = "guest", "c", "o.gamma.789"
				f.emit(e)
				v = f.view("", "")
				if len(v.Items) != 2 || v.Items[0].ClientIP != m.ClientIP || v.Items[0].LastExit.Server != "gamma" ||
					v.Items[1].ClientIP != a.ClientIP || v.Items[1].LastExit.Server != "beta" || *v.Items[1].LastRule != "b" || *v.Items[1].LastRoute != "work" {
					t.Fatalf("later client changed a finished decision: %+v", v.Items)
				}
			})
		})
	}
}

func TestRecordingLANDecisionAfterClose(t *testing.T) {
	recordingTest(t, func(t *testing.T, f *recordingRig) {
		f.view("/start", "{}")
		meter := lanEvent(1, false, 0, 0)
		meter.ClientIP, meter.Destination = "192.168.1.10", "192.0.2.1:53"
		f.emit(meter)
		meter.Closed = true
		f.emit(meter)
		time.Sleep(lanDecisionWindow + time.Second)
		meter.ClientIP, meter.MeterID, meter.Closed = "192.168.1.20", 2, false
		f.emit(meter)
		meter.Closed = true
		f.emit(meter)
		f.emit(gateway.RecordingEvent{Slot: meter.Slot, LAN: true, Network: meter.Network, Destination: "dns.test:53",
			OriginalDestination: meter.Destination, OutboundTag: "block"})
		v := f.view("", "")
		if len(v.Items) != 2 || v.Items[0].Destination != "dns.test:53" || v.Items[0].LastExit == nil ||
			v.Items[1].Destination != meter.Destination || v.Items[1].LastExit != nil {
			t.Fatalf("only the recent close can take a late decision: %+v", v.Items)
		}
	})
}

func TestRecordingMergesLANMetersForOnePeer(t *testing.T) {
	recordingTest(t, func(t *testing.T, f *recordingRig) {
		start := *f.view("/start", "{}").StartedAt
		named := lanEvent(1, false, 0, 0)
		named.ClientIP = "192.168.1.10"
		f.emit(named)
		raw := named
		raw.Destination, raw.At = "192.0.2.1:53", start.Add(time.Second)
		for _, id := range []uint64{2, 3} {
			raw.MeterID = id
			f.emit(raw)
		}
		other := raw
		other.ClientIP, other.MeterID = "192.168.1.20", 4
		f.emit(other)
		f.flows = []gateway.Flow{lanSample(1, 1, 2), lanSample(2, 3, 4), lanSample(3, 5, 6), lanSample(4, 7, 8)}
		if v := f.view("", ""); len(v.Items) != 3 {
			t.Fatal(v.Items)
		}
		raw.Closed, raw.Up, raw.Down = true, 6, 7
		f.emit(raw)
		f.emit(gateway.RecordingEvent{Slot: named.Slot, LAN: true, Network: named.Network, Destination: named.Destination,
			OriginalDestination: raw.Destination, OutboundTag: "block", At: start.Add(2 * time.Second)})
		v := f.view("", "")
		if len(v.Items) != 2 {
			t.Fatal(v.Items)
		}
		a, b := v.Items[0], v.Items[1]
		if a.ClientIP != named.ClientIP || a.Destination != named.Destination || a.Hits != 3 || *a.OpenFlows != 2 ||
			*a.Up != 10 || *a.Down != 13 || !a.FirstSeenAt.Equal(start) || !a.LastSeenAt.Equal(raw.At) || a.LastExit.Kind != "block" ||
			b.ClientIP != other.ClientIP || b.Destination != named.Destination || b.Hits != 1 || *b.OpenFlows != 1 || *b.Up != 7 || *b.Down != 8 {
			t.Fatal(v.Items)
		}
		f.flows[1] = lanSample(2, 9, 12)
		if a = f.view("", "").Items[0]; *a.Up != 16 || *a.Down != 21 || *a.OpenFlows != 2 {
			t.Fatal("meter deltas after merge", a)
		}
		raw.MeterID, raw.Up, raw.Down, raw.At = 2, 10, 13, start.Add(4*time.Second)
		f.emit(raw)
		if a = f.view("", "").Items[0]; *a.Up != 17 || *a.Down != 22 || *a.OpenFlows != 1 || !a.LastSeenAt.Equal(raw.At) {
			t.Fatal("close after merge", a)
		}
	})
}

// A blocked hit makes a row that counts no bytes, which a flow to the same name can then join.
func TestRecordingMergesALANMeterIntoABlockedRow(t *testing.T) {
	recordingTest(t, func(t *testing.T, f *recordingRig) {
		f.view("/start", `{}`)
		meter := lanEvent(7, false, 0, 0)
		meter.Destination = "192.0.2.3:53"
		f.emit(gateway.RecordingEvent{Slot: "lan", Network: "udp", Destination: "dns.test:53", OutboundTag: "block"})
		f.emit(meter)
		f.emit(gateway.RecordingEvent{Slot: "lan", LAN: true, Network: "udp", Destination: "dns.test:53", OriginalDestination: meter.Destination, OutboundTag: "o.de.5f2c"})
		meter.Closed, meter.Up, meter.Down = true, 12, 34
		f.emit(meter)
		items := f.view("", "").Items
		if len(items) != 1 || items[0].Hits != 2 || *items[0].Up != 12 || *items[0].Down != 34 || items[0].LastExit.Kind != "server" {
			t.Fatalf("%+v", items)
		}
	})
}

func TestRecordingLANDecisionExpires(t *testing.T) {
	recordingTest(t, func(t *testing.T, f *recordingRig) {
		f.view("/start", "{}")
		m := lanEvent(1, false, 0, 0)
		m.ClientIP, m.Destination = "192.168.1.10", "192.0.2.1:53"
		e := gateway.RecordingEvent{Slot: m.Slot, LAN: true, Network: m.Network, Destination: "old.example:53", OriginalDestination: m.Destination}
		f.emit(e)
		time.Sleep(lanDecisionWindow + time.Second)
		f.emit(m)
		if v := f.view("", ""); len(v.Items) != 1 || v.Items[0].Destination != m.Destination {
			t.Fatal("reused old hostname", v)
		}
		e.Destination = "new.example:53"
		f.emit(e)
		if v := f.view("", ""); len(v.Items) != 1 || v.Items[0].Destination != e.Destination {
			t.Fatal(v)
		}
	})
}

func TestRecordingTransparentClientsShareAnAddress(t *testing.T) {
	recordingTest(t, func(t *testing.T, f *recordingRig) {
		f.view("/start", "{}")
		e := gateway.RecordingEvent{Slot: "vpn", Network: "tcp", Destination: "video.example:443", OriginalDestination: "192.0.2.1:443",
			ClientIP: "192.168.1.20", OutboundTag: "block"}
		f.emit(e)
		f.emit(e)
		e.ClientIP, e.OutboundTag = "192.168.1.10", "direct.2000"
		f.emit(e)
		f.flows = []gateway.Flow{{Slot: "vpn", Network: "tcp", Destination: e.OriginalDestination}}
		for range 3 {
			v := f.view("", "")
			if len(v.Items) != 2 {
				t.Fatal(v)
			}
			a, b := v.Items[0], v.Items[1]
			if a.ClientIP != "192.168.1.10" || a.Hits != 1 || a.LastExit.Kind != "direct" || a.OpenFlows != nil ||
				b.ClientIP != "192.168.1.20" || b.Hits != 2 || b.LastExit.Kind != "block" || b.OpenFlows != nil {
				t.Fatal(v.Items)
			}
		}
	})
}

func TestRecordingClientNames(t *testing.T) {
	recordingTest(t, func(t *testing.T, f *recordingRig) {
		ip := netip.MustParseAddr("192.168.1.10")
		r := &f.app.recordings
		release := make(chan struct{})
		calls := 0
		r.clientNames = func(ctx context.Context) (map[netip.Addr]string, error) {
			calls++
			switch calls {
			case 1:
				select {
				case <-release:
					return map[netip.Addr]string{ip: "Laptop"}, nil
				case <-ctx.Done():
					return nil, ctx.Err()
				}
			case 2:
				return map[netip.Addr]string{ip: "stale"}, context.DeadlineExceeded
			default:
				return map[netip.Addr]string{ip: "Desk"}, nil
			}
		}
		start := f.view("/start", "{}")
		synctest.Wait()
		if calls != 1 || !time.Now().Equal(*start.StartedAt) {
			t.Fatal("Start waited on UniFi or skipped the read", calls)
		}
		m := lanEvent(1, false, 0, 0)
		m.ClientIP = ip.String()
		f.emit(m)
		f.emit(gateway.RecordingEvent{Slot: "vpn", Network: "tcp", Destination: "example.org:443", ClientIP: ip.String()})
		f.emit(gateway.RecordingEvent{Slot: hostSlotID, Network: "tcp", Destination: "example.org:443"})
		check := func(v RecordingView, name string) {
			t.Helper()
			if len(v.Items) != 3 {
				t.Fatal(v)
			}
			for _, item := range v.Items {
				if item.Slot == hostSlotID {
					if item.ClientIP != "" || item.ClientName != "" {
						t.Fatal("gateway acquired a client", item)
					}
				} else if item.ClientIP != ip.String() || item.ClientName != name {
					t.Fatalf("want %q: %+v", name, item)
				}
			}
		}
		check(f.view("", ""), "")
		close(release)
		synctest.Wait()
		check(f.view("", ""), "Laptop")
		time.Sleep(time.Until(start.StartedAt.Add(29 * time.Second)))
		check(f.view("", ""), "Laptop")
		time.Sleep(time.Second)
		f.request("", otherToken, "", "", 200)
		synctest.Wait()
		if calls != 1 {
			t.Fatal("early refresh or a non-owner triggered it", calls)
		}
		f.view("", "")
		synctest.Wait()
		check(f.view("", ""), "")
		if calls != 2 {
			t.Fatal("refresh didn't run once", calls)
		}
		time.Sleep(20 * time.Second)
		check(f.view("", ""), "")
		time.Sleep(time.Until(start.StartedAt.Add(time.Minute)))
		f.view("", "")
		synctest.Wait()
		check(f.view("", ""), "Desk")
		check(f.view("/stop", generationBody(start.Generation)), "Desk")
		synctest.Wait()
		if r.session.names != nil || r.session.cancelNames != nil {
			t.Fatal("stopped session kept the UniFi cache")
		}
		time.Sleep(31 * time.Second)
		check(f.view("", ""), "Desk")
		if calls != 3 {
			t.Fatal("frozen recording refreshed", calls)
		}
	})
}

func TestRecordingNameLookupTimeoutAndCancellation(t *testing.T) {
	recordingTest(t, func(t *testing.T, f *recordingRig) {
		r := &f.app.recordings
		ended := make(chan error, 2)
		r.clientNames = func(ctx context.Context) (map[netip.Addr]string, error) {
			<-ctx.Done()
			ended <- ctx.Err()
			return map[netip.Addr]string{netip.MustParseAddr("192.168.1.10"): "late"}, nil
		}
		start := f.view("/start", "{}")
		m := lanEvent(1, false, 0, 0)
		m.ClientIP = "192.168.1.10"
		f.emit(m)
		f.view("", "")
		time.Sleep(2 * time.Second)
		synctest.Wait()
		if len(ended) != 1 || <-ended != context.DeadlineExceeded || r.session.names != nil {
			t.Fatal("deadline ignored or timed-out result published")
		}
		time.Sleep(20 * time.Second)
		f.view("", "")
		time.Sleep(8 * time.Second)
		f.view("", "")
		synctest.Wait()
		v := f.view("/stop", generationBody(start.Generation))
		synctest.Wait()
		if len(ended) != 1 || <-ended != context.Canceled || r.session.names != nil || v.Items[0].ClientName != "" {
			t.Fatal("Stop failed to cancel a refresh", v)
		}
	})
}

type namedSyncer struct {
	*recordingSyncer
	name string
}

func (s *namedSyncer) ClientNames(context.Context) (map[netip.Addr]string, error) {
	return map[netip.Addr]string{netip.MustParseAddr("192.168.1.10"): s.name}, nil
}

func TestRecordingUsesCurrentUniFiClient(t *testing.T) {
	var key unifiKey
	read := key.clientNames
	check := func(want string) {
		t.Helper()
		got, err := read(t.Context())
		if err != nil || got[netip.MustParseAddr("192.168.1.10")] != want {
			t.Fatalf("want %q: %v, %v", want, got, err)
		}
	}
	check("")
	key.saved(&recordingSyncer{}, time.Now())
	check("")
	key.saved(&namedSyncer{name: "First"}, time.Now())
	check("First")
	key.saved(&namedSyncer{name: "Replacement"}, time.Now())
	check("Replacement")
}

// borrowedSyncer answers a read the way its test says to, once the test has seen it asked.
type borrowedSyncer struct {
	*recordingSyncer
	asked  chan context.Context
	answer func(context.Context) error
}

func (s *borrowedSyncer) ClientNames(ctx context.Context) (map[netip.Addr]string, error) {
	s.asked <- ctx
	return map[netip.Addr]string{netip.MustParseAddr("192.168.1.10"): "Kept"}, s.answer(ctx)
}

func (s *borrowedSyncer) Clients(ctx context.Context) ([]unifi.ClientInfo, error) {
	s.asked <- ctx
	return []unifi.ClientInfo{{Name: "Kept"}}, s.answer(ctx)
}

// The page's picker and the recorder ask with the controller's key, so its end is theirs at once, and what
// UniFi still answers it with is nobody's.
func TestABorrowedKeyEndsWithTheKey(t *testing.T) {
	for name, next := range map[string]unifi.Syncer{"removed": nil, "replaced": &recordingSyncer{}} {
		for _, late := range []bool{false, true} { // late is UniFi's answer coming all the same.
			t.Run(fmt.Sprintf("%s, late %t", name, late), func(t *testing.T) {
				var key unifiKey
				let := make(chan struct{})
				syncer := &borrowedSyncer{asked: make(chan context.Context, 2), answer: func(ctx context.Context) error {
					if late {
						<-let
						return nil
					}
					<-ctx.Done()
					return ctx.Err()
				}}
				key.saved(syncer, time.Now())
				_, pass := key.lease()
				var reads sync.WaitGroup
				reads.Go(func() {
					want := errKeyChanged
					if next == nil {
						want = errNoUniFiKey
					}
					if got, err := key.clients(t.Context()); len(got) != 0 || !errors.Is(err, want) {
						t.Errorf("the picker read %v, error %v, want %v", got, err, want)
					}
				})
				reads.Go(func() {
					if got, err := key.clientNames(t.Context()); len(got) != 0 || (err == nil) != (next == nil) {
						t.Errorf("the recorder read %v, error %v", got, err)
					}
				})
				borrowed := []context.Context{<-syncer.asked, <-syncer.asked}
				key.saved(next, time.Now())
				for _, ctx := range append(borrowed, pass) {
					if ctx.Err() == nil {
						t.Error("a request with the old key goes on")
					}
				}
				close(let)
				reads.Wait()
				if syncer, lease := key.lease(); syncer != next || lease.Err() != nil {
					t.Errorf("the next lease is of %v, ended %v", syncer, lease.Err())
				}
			})
		}
	}
	var key unifiKey
	syncer := &borrowedSyncer{asked: make(chan context.Context, 1), answer: func(ctx context.Context) error { <-ctx.Done(); return ctx.Err() }}
	key.saved(syncer, time.Now())
	ctx, cancel := context.WithTimeout(t.Context(), time.Millisecond)
	defer cancel()
	if _, err := key.clients(ctx); !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("a read past its own deadline: %v", err)
	}
	if _, lease := key.lease(); lease.Err() != nil {
		t.Error("a caller's end ended the key's lease")
	}
}

// Every borrower and every pass gets a key with its own lease, however the key changes under them.
func TestALeaseIsOfTheKeyItComesWith(t *testing.T) {
	var key unifiKey
	var uses sync.WaitGroup
	done := make(chan struct{})
	for range 4 {
		uses.Go(func() {
			for {
				select {
				case <-done:
					return
				default:
				}
				syncer, lease := key.lease()
				if again, next := key.lease(); (again == syncer) != (next == lease) {
					t.Errorf("same key %t, same lease %t", again == syncer, next == lease)
					return
				}
			}
		})
	}
	for i := range 500 {
		key.saved(&namedSyncer{name: fmt.Sprint(i)}, time.Now())
	}
	close(done)
	uses.Wait()
}

func TestSmartDNSRecording(t *testing.T) {
	recordingTest(t, func(t *testing.T, f *recordingRig) {
		r := &f.app.recordings
		client := netip.MustParseAddr("192.168.1.23")
		r.clientNames = func(context.Context) (map[netip.Addr]string, error) {
			return map[netip.Addr]string{client: "TV"}, nil
		}
		ev := smartdns.BlockEvent{Slot: "lan", Bridge: "br0", ClientIP: netip.MustParseAddr("::ffff:192.168.1.23"), Network: "dns", Domain: "ads.example", RuleID: "ads", At: time.Now()}
		r.smartDNSBlock(ev)
		active := f.view("/start", `{"slot":"lan"}`)
		synctest.Wait()
		if len(active.Items) != 0 {
			t.Fatal("hit before recording")
		}
		other := ev
		other.Slot = "vpn"
		r.smartDNSBlock(other)
		f.emit(gateway.RecordingEvent{Slot: "lan", Network: "dns", Protocol: "dns", Destination: "direct.example", OutboundTag: "direct.2000"})
		f.emit(gateway.RecordingEvent{Slot: "lan", Network: "dns", Protocol: "dns", Destination: "proxy.example", OutboundTag: "o.server.5f2c"})
		r.smartDNSBlock(ev)
		ev.At, ev.RuleID = ev.At.Add(time.Second), "revised"
		r.smartDNSBlock(ev)
		f.emit(gateway.RecordingEvent{Slot: "lan", LAN: true, Network: "tcp", Destination: "video.example:443", Rule: "stream", OutboundTag: "o.server.5f2c"})
		f.emit(gateway.RecordingEvent{Slot: "lan", LAN: true, Network: "tcp", Destination: "video.example:443", ClientIP: client.String(), MeterID: 7})
		f.flows = []gateway.Flow{{Slot: "lan", Network: "tcp", Destination: "video.example:443", MeterID: 7, Up: ptrTo(uint64(200)), Down: ptrTo(uint64(500))}}
		v := f.view("", "")
		if len(v.Items) != 2 || v.Dropped != 0 {
			t.Fatalf("unexpected rows %+v", v)
		}
		dns, tcp := v.Items[0], v.Items[1]
		if dns.Slot != "lan" || dns.Network != "dns" || dns.Protocol != "dns" || dns.ClientIP != client.String() || dns.ClientName != "TV" ||
			dns.Destination != ev.Domain || dns.Hits != 2 || dns.LastRule == nil || *dns.LastRule != ev.RuleID || dns.LastExit == nil || *dns.LastExit != (RecordingExit{Kind: "block"}) ||
			dns.Up != nil || dns.Down != nil || dns.OpenFlows != nil || !dns.LastSeenAt.Equal(ev.At) || dns.LastSeenAt.Sub(dns.FirstSeenAt) != time.Second {
			t.Fatalf("DNS %+v", dns)
		}
		if tcp.Network != "tcp" || tcp.ClientIP != client.String() || tcp.ClientName != "TV" || tcp.Destination != "video.example:443" ||
			tcp.Hits != 1 || *tcp.LastRule != "stream" || tcp.LastExit.Server != "server" || *tcp.Up != 200 || *tcp.Down != 500 || *tcp.OpenFlows != 1 {
			t.Fatalf("TCP %+v", tcp)
		}
		old := f.q
		next := f.view("/clear", generationBody(v.Generation))
		r.smartDNSBlock(ev)
		if len(next.Items) != 0 || len(old.Events) != 0 || len(f.view("", "").Items) != 1 {
			t.Fatal("clear did not rotate the DNS sink")
		}
		frozen := f.view("/stop", generationBody(next.Generation))
		r.smartDNSBlock(ev)
		if r.dns.Load() != nil || !reflect.DeepEqual(frozen, f.view("", "")) {
			t.Fatal("frozen capture changed")
		}
	})
}

func TestSmartDNSRecordingRelayDecisions(t *testing.T) {
	recordingTest(t, func(t *testing.T, f *recordingRig) {
		f.view("/start", `{"slot":"lan"}`)
		const client = "192.168.1.23"
		const ip, name = "11.0.0.12:443", "cdn.example:443"
		// A default proxy decision can arrive before its meter. The mirrored
		// Direct decision here follows its meter instead.
		f.emit(gateway.RecordingEvent{Slot: "lan", LAN: true, Network: "tcp", Destination: ip, OutboundTag: "o.de.5f2c"})
		f.emit(gateway.RecordingEvent{Slot: "lan", LAN: true, Network: "tcp", Destination: ip, ClientIP: client, MeterID: 1})
		f.emit(gateway.RecordingEvent{Slot: "lan", LAN: true, Network: "tcp", Destination: name, ClientIP: client, MeterID: 2})
		f.emit(gateway.RecordingEvent{Slot: "lan", LAN: true, Network: "tcp", Destination: name, Rule: "cdn", OutboundTag: "direct.2000"})
		v := f.view("", "")
		if len(v.Items) != 2 || v.Dropped != 0 {
			t.Fatalf("relay rows %+v", v)
		}
		proxy, direct := v.Items[0], v.Items[1]
		if proxy.Destination != ip || proxy.Hits != 1 || proxy.ClientIP != client || proxy.LastRule != nil ||
			proxy.LastExit == nil || *proxy.LastExit != (RecordingExit{Kind: "server", Server: "de"}) {
			t.Fatalf("default proxy %+v", proxy)
		}
		if direct.Destination != name || direct.Hits != 1 || direct.ClientIP != client || direct.LastRule == nil || *direct.LastRule != "cdn" ||
			direct.LastExit == nil || *direct.LastExit != (RecordingExit{Kind: "direct"}) {
			t.Fatalf("mirrored Direct %+v", direct)
		}
	})
}

// A webhook names only the address, so two names behind one are told apart by the rule dialed for.
func TestSmartDNSRecordingNamesOnOneAddress(t *testing.T) {
	recordingTest(t, func(t *testing.T, f *recordingRig) {
		start := *f.view("/start", "{}").StartedAt
		const ip, client = "203.0.113.8:443", "192.168.1.23"
		direct := gateway.RecordingEvent{Slot: "lan", LAN: true, Network: "tcp", Destination: ip, Rule: "native", OutboundTag: "direct.2000", At: start}
		proxy := direct
		proxy.Rule, proxy.OutboundTag = "", "o.de.5f2c"
		f.emit(direct)
		f.emit(proxy)
		for i, c := range []struct {
			name string
			rule domain.RuleID
		}{{"native.example:443", "native"}, {"other.example:443", ""}, {"late.example:443", "vpn"}, {"ads.example:443", "vpn"}} {
			e := gateway.RecordingEvent{Slot: "lan", LAN: true, Network: "tcp", ClientIP: client, Destination: ip, MeterID: uint64(i + 1), Dialed: &c.rule, At: start.Add(time.Millisecond),
				Asked: c.name, Protocol: "tls"}
			f.emit(e)
		}
		late := direct
		late.Rule, late.OutboundTag, late.At = "vpn", "o.us.5f2c", start.Add(2*time.Millisecond)
		f.emit(late)
		(&f.app.recordings).smartDNSBlock(smartdns.BlockEvent{Slot: "lan", ClientIP: netip.MustParseAddr(client), Network: "tcp",
			Domain: "ads.example:443", OriginalDestination: ip, Protocol: "tls", RuleID: "ads", At: start.Add(3 * time.Millisecond)})
		rows := map[string]RecordingItem{}
		v := f.view("", "")
		for _, item := range v.Items {
			rows[item.Destination] = item
		}
		if len(v.Items) != 4 || len(rows) != 4 {
			t.Fatalf("rows %+v", v.Items)
		}
		for name, want := range map[string]struct {
			rule domain.RuleID
			exit RecordingExit
			hits uint64
		}{
			"native.example:443": {"native", RecordingExit{Kind: "direct"}, 1},
			"late.example:443":   {"vpn", RecordingExit{Kind: "server", Server: "us"}, 1},
			"other.example:443":  {"", RecordingExit{Kind: "server", Server: "de"}, 1},
			"ads.example:443":    {"ads", RecordingExit{Kind: "block"}, 2},
		} {
			item := rows[name]
			if (item.LastRule == nil) != (want.rule == "") || item.LastRule != nil && *item.LastRule != want.rule || item.LastExit == nil || *item.LastExit != want.exit || item.Hits != want.hits ||
				item.OriginalDestination != ip || item.Protocol != "tls" || item.ClientIP != client || item.ByAddress {
				t.Errorf("%s: %+v", name, item)
			}
		}
	})
}

// One client's connections to one address, open together: a nameless one through the VPN, one whose name a
// Direct rule takes, and one that says that name only once its exit is picked. Each keeps its own exit,
// however the opens and the core's decisions interleave.
func TestSmartDNSRecordingExitsOnOneAddress(t *testing.T) {
	const ip, client, name = "203.0.113.8:443", "192.168.1.23", "native.example:443"
	base := gateway.RecordingEvent{Slot: "lan", LAN: true, Network: "tcp"}
	decision := func(rule domain.RuleID, tag string) gateway.RecordingEvent {
		e := base
		e.Destination, e.Rule, e.OutboundTag = ip, rule, tag
		return e
	}
	open := func(id uint64, rule domain.RuleID, asked string) gateway.RecordingEvent {
		e := base
		e.ClientIP, e.Destination, e.MeterID, e.Dialed, e.Asked = client, ip, id, &rule, asked
		if asked != "" {
			e.Protocol = "tls"
		}
		return e
	}
	vpn, direct := decision("", "o.de.5f2c"), decision("native", "direct.2000")
	opaque, named, late := open(1, "", ""), open(2, "native", name), open(3, "", "")
	said := late
	said.Destination, said.OriginalDestination, said.Protocol = name, ip, "tls"
	for what, events := range map[string][]gateway.RecordingEvent{
		"decisions first":        {vpn, direct, opaque, named, late, said},
		"decisions first, named": {direct, vpn, named, opaque, late, said},
		"opens first":            {opaque, named, late, said, vpn, direct},
		"opens first, named":     {named, opaque, late, said, direct, vpn},
		"each in turn":           {opaque, vpn, named, direct, late, said, vpn},
		"each in turn, named":    {named, direct, opaque, vpn, late, vpn, said},
		"both open, then each":   {opaque, named, direct, vpn, late, vpn, said},
	} {
		t.Run(what, func(t *testing.T) {
			recordingTest(t, func(t *testing.T, f *recordingRig) {
				f.view("/start", "{}")
				for _, e := range events {
					f.emit(e)
				}
				for id := range uint64(3) {
					f.flows = append(f.flows, lanSample(id+1, 10*(id+1), 0))
				}
				got := map[string]string{}
				for _, item := range f.view("", "").Items {
					exit := "none"
					if item.LastExit != nil {
						exit = item.LastExit.Kind + string(item.LastExit.Server)
					}
					if item.LastRule != nil {
						exit += " by " + string(*item.LastRule)
					}
					got[fmt.Sprintf("%s at %q, by address %t", item.Destination, item.OriginalDestination, item.ByAddress)] =
						fmt.Sprintf("%s, %d hits, %d up", exit, item.Hits, *item.Up)
				}
				want := map[string]string{
					ip + ` at "", by address false`:             "serverde, 1 hits, 10 up",
					name + ` at "` + ip + `", by address false`: "direct by native, 1 hits, 20 up",
					name + ` at "` + ip + `", by address true`:  "serverde, 1 hits, 30 up",
				}
				if !reflect.DeepEqual(got, want) {
					t.Errorf("got %v, want %v", got, want)
				}
			})
		})
	}
}

func TestSmartDNSRecordingIPBlocks(t *testing.T) {
	recordingTest(t, func(t *testing.T, f *recordingRig) {
		r := &f.app.recordings
		r.clientNames = func(context.Context) (map[netip.Addr]string, error) {
			return map[netip.Addr]string{netip.MustParseAddr("192.168.1.23"): "TV"}, nil
		}
		f.view("/start", `{"slot":"lan"}`)
		synctest.Wait()
		start := time.Now()
		blocks := map[string]string{"tcp": "11.0.0.12:8443", "udp": "11.0.0.12:5353"}
		for network, dst := range blocks {
			ev := smartdns.BlockEvent{Slot: "lan", Bridge: "br0", ClientIP: netip.MustParseAddr("::ffff:192.168.1.23"),
				Network: network, Domain: dst, RouteID: "policy", RuleID: "old", At: start}
			r.smartDNSBlock(ev)
			ev.ClientIP, ev.RuleID, ev.At = netip.MustParseAddr("192.168.1.23"), "deny", start.Add(time.Second)
			r.smartDNSBlock(ev)
		}
		v := f.view("", "")
		if len(v.Items) != len(blocks) || v.Dropped != 0 {
			t.Fatalf("unexpected rows %+v", v)
		}
		for _, row := range v.Items {
			if row.Slot != "lan" || row.ClientIP != "192.168.1.23" || row.ClientName != "TV" ||
				row.Destination != blocks[row.Network] || row.Protocol != "" || row.Hits != 2 ||
				row.LastRoute == nil || *row.LastRoute != "policy" || row.LastRule == nil || *row.LastRule != "deny" || row.LastExit == nil || *row.LastExit != (RecordingExit{Kind: "block"}) ||
				row.Up != nil || row.Down != nil || !row.FirstSeenAt.Equal(start) || !row.LastSeenAt.Equal(start.Add(time.Second)) {
				t.Fatalf("IP block %+v", row)
			}
		}
		// A later catch-all Block on the same destination clears the old rule.
		for network, dst := range blocks {
			r.smartDNSBlock(smartdns.BlockEvent{Slot: "lan", Bridge: "br0", ClientIP: netip.MustParseAddr("192.168.1.23"),
				Network: network, Domain: dst, At: start.Add(2 * time.Second)})
		}
		body := f.request("", ownerToken, "", "csrf", 200)
		if strings.Count(body, `"lastRoute":null`) != len(blocks) || strings.Count(body, `"lastRule":null`) != len(blocks) || strings.Count(body, `"lastExit":{"kind":"block"}`) != len(blocks) {
			t.Fatalf("catch-all Block %s", body)
		}
	})
}

func TestSmartDNSRecordingNeverWaitsForRecorder(t *testing.T) {
	recordingTest(t, func(t *testing.T, f *recordingRig) {
		r := &f.app.recordings
		f.view("/start", "{}")
		r.mu.Lock()
		var group sync.WaitGroup
		for range 8 {
			group.Go(func() {
				ev := smartdns.BlockEvent{Slot: "lan", ClientIP: netip.MustParseAddr("fe80::1%br0"), Domain: "ads.example", RuleID: "ads", At: time.Now()}
				for range recordingLimit/8 + 1 {
					r.smartDNSBlock(ev)
				}
			})
		}
		group.Wait()
		r.mu.Unlock()
		got := f.view("", "")
		if got.Dropped != 8 || len(got.Items) != 1 || got.Items[0].Hits != recordingLimit || got.Items[0].ClientIP != "fe80::1" ||
			got.Items[0].Network != "dns" || got.Items[0].Protocol != "dns" {
			t.Fatalf("bounded queue %+v", got)
		}
		r.close()
		if r.dns.Load() != nil {
			t.Fatal("discarded session retained a sink")
		}
	})
}

func TestSmartDNSRecordingObservedNames(t *testing.T) {
	for _, first := range []bool{false, true} {
		t.Run(fmt.Sprintf("decision first %t", first), func(t *testing.T) {
			recordingTest(t, func(t *testing.T, f *recordingRig) {
				start := *f.view("/start", "{}").StartedAt
				const ip, a, b = "203.0.113.8:443", "192.168.1.10", "192.168.1.20"
				decision := gateway.RecordingEvent{Slot: "lan", Network: "tcp", LAN: true, Destination: ip, Route: "split", Rule: "by-ip", OutboundTag: "o.de.5f2c"}
				if first {
					f.emit(decision)
				}
				open := func(id uint64, client, dst string) gateway.RecordingEvent {
					e := gateway.RecordingEvent{Slot: "lan", Network: "tcp", LAN: true, ClientIP: client, Destination: dst, MeterID: id, At: start.Add(time.Duration(id) * time.Millisecond)}
					f.emit(e)
					f.flows = append(f.flows, gateway.Flow{Slot: "lan", Network: "tcp", MeterID: id, Destination: dst, Up: ptrTo(id), Down: ptrTo(id * 10)})
					return e
				}
				one, two := open(1, a, ip), open(2, b, ip)
				three, four := open(3, a, ip), open(4, a, ip)
				open(5, a, ip) // No visible name.
				if rows := f.view("", "").Items; len(rows) != 2 || *rows[0].Up != 13 {
					t.Fatal(rows)
				}
				name := func(e gateway.RecordingEvent, host string) {
					e.OriginalDestination, e.Destination, e.Protocol = e.Destination, host, "tls"
					f.emit(e)
				}
				name(two, "two.example:443")
				name(three, "three.example:443")
				name(four, "one.example:443")
				name(one, "one.example:443")
				name(one, "ignored.example:443")
				one.Closed, one.Up, one.Down, one.At = true, 9, 90, start.Add(time.Second)
				f.emit(one)
				f.flows = f.flows[1:]
				if !first {
					f.emit(decision)
				}
				v := f.view("", "")
				if len(v.Items) != 4 {
					t.Fatal(v.Items)
				}
				for _, row := range v.Items {
					if row.LastRoute == nil || *row.LastRoute != "split" || row.LastRule == nil || *row.LastRule != "by-ip" || row.LastExit == nil || row.LastExit.Server != "de" || *row.OpenFlows != 1 || *row.Down != 10*(*row.Up) {
						t.Fatal(row)
					}
					if row.Destination != ip && (row.OriginalDestination != ip || row.Protocol != "tls") || row.ByAddress != (row.Destination != ip) {
						t.Fatal(row)
					}
					switch row.Destination {
					case "one.example:443":
						if row.ClientIP != a || row.Hits != 2 || *row.Up != 13 || !row.FirstSeenAt.Equal(start.Add(time.Millisecond)) || !row.LastSeenAt.Equal(one.At) {
							t.Fatal(row)
						}
					case "two.example:443":
						if row.ClientIP != b || row.Hits != 1 || *row.Up != 2 {
							t.Fatal(row)
						}
					case "three.example:443":
						if row.ClientIP != a || row.Hits != 1 || *row.Up != 3 {
							t.Fatal(row)
						}
					case ip:
						if row.ClientIP != a || row.Hits != 1 || *row.Up != 5 || row.OriginalDestination != "" || row.Protocol != "" || !row.FirstSeenAt.Equal(start.Add(5*time.Millisecond)) {
							t.Fatal(row)
						}
					default:
						t.Fatal(row)
					}
				}
				// The same name via FakeIP and another real address has different routing inputs.
				open(6, a, "one.example:443")
				name(open(7, a, "203.0.113.9:443"), "one.example:443")
				if rows := f.view("", "").Items; len(rows) != 6 {
					t.Fatal(rows)
				}
				f.view("/clear", generationBody(v.Generation))
				name(two, "stale.example:443")
				two.Closed = true
				f.emit(two)
				if rows := f.view("", "").Items; len(rows) != 0 {
					t.Fatal(rows)
				}
			})
		})
	}
}
