package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"

	"sidegate/internal/domain"
	gateway "sidegate/internal/runtime"
)

func (f *recordingRig) closeRequest(slot, body, csrf, media string, status int, reason Reason) string {
	f.t.Helper()
	req := httptest.NewRequest(http.MethodPost, DefaultBasePath+"api/slots/"+slot+"/close-flows", strings.NewReader(body))
	req.Header.Set(AuthHeader, "owner")
	req.Header.Set(RoleHeader, "admin")
	req.Header.Set(ProofHeader, "proof")
	req.Header.Set(CSRFHeader, csrf)
	req.Header.Set("Content-Type", media)
	rw := httptest.NewRecorder()
	f.h.ServeHTTP(rw, req)
	data := rw.Body.String()
	if rw.Code != status || rw.Header().Get("Cache-Control") != "no-store" || rw.Header().Get("Content-Type") != "application/json" || rw.Header().Get(RevisionHeader) != "" || strings.Contains(data, "192.168.1.20") {
		f.t.Fatalf("%s %q: %d %v %s", slot, body, rw.Code, rw.Header(), data)
	}
	if status != 200 {
		var refusal errorBody
		if json.Unmarshal(rw.Body.Bytes(), &refusal) != nil || refusal.Reason != reason || status == 404 && refusal.Kind != "validation" || status == 503 && refusal.Kind != "unavailable" {
			f.t.Fatalf("refusal for %s %q: %s", slot, body, data)
		}
	}
	return data
}

func TestCloseFlowsHTTP(t *testing.T) {
	recordingTest(t, func(t *testing.T, f *recordingRig) {
		f.app.view.Store(&View{Slots: []SlotView{{ID: "vpn"}, {ID: "lan"}, {ID: "dns", Ingress: IngressDTO{Kind: "smartDns"}, SmartDNS: &SmartDNSDTO{Bridges: []SmartDNSBridgeDTO{{Bridge: "br10"}}}}, {ID: hostSlotID}}})
		client := netip.MustParseAddr("192.168.1.20")
		const target = `{"clientIP":"192.168.1.20"}`
		active := f.view("/start", "{}")
		calls := 0
		for _, tc := range []struct {
			slot   domain.SlotID
			body   string
			ip     netip.Addr
			report gateway.CloseFlowsReport
		}{
			{"vpn", target, client, gateway.CloseFlowsReport{TCPClosed: 3, TCPSkipped: 2, TCPSupported: true}},
			{"vpn", "{}", netip.Addr{}, gateway.CloseFlowsReport{UDPReset: true}},
			{"lan", target, client, gateway.CloseFlowsReport{TCPSupported: true, LANClosed: 1}},
			{"lan", "{ }", netip.Addr{}, gateway.CloseFlowsReport{TCPSupported: true, LANClosed: 4}},
			{"dns", target, client, gateway.CloseFlowsReport{TCPSupported: true, LANClosed: 1}},
			{"dns", "{}", netip.Addr{}, gateway.CloseFlowsReport{TCPSupported: true, LANClosed: 3}},
			{hostSlotID, "{}", netip.Addr{}, gateway.CloseFlowsReport{TCPClosed: 2, TCPSupported: true, UDPReset: true}},
		} {
			f.closeFlows = func(ctx context.Context, slot domain.SlotID, ip netip.Addr) (gateway.CloseFlowsReport, error) {
				if ctx.Err() != nil || slot != tc.slot || ip != tc.ip {
					t.Fatalf("unexpected target %v %v", slot, ip)
				}
				calls++
				return tc.report, nil
			}
			before := calls
			body := f.closeRequest(string(tc.slot), tc.body, "csrf", "application/json; charset=utf-8", 200, "")
			want, _ := json.Marshal(CloseFlowsView(tc.report))
			if body != string(want) || calls != before+1 {
				t.Fatalf("calls %d answer %s", calls-before, body)
			}
		}
		if v := f.view("", ""); v.Generation != active.Generation || v.State != "recording" || v.Interrupted || f.stops != 0 {
			t.Fatalf("interrupted %+v", v)
		}
	})
}

func TestSmartDNSCloseFlows(t *testing.T) {
	recordingTest(t, func(t *testing.T, f *recordingRig) {
		for _, tc := range []struct {
			exit   domain.Exit
			closed int
		}{
			{domain.DirectExit(), 0},
			{domain.ServerExit("de"), 2},
			{domain.GroupExit("eu"), 3},
			{domain.BlockExit(), 0},
		} {
			slot := SlotView{ID: "dns", Exit: exitDTO(tc.exit), Ingress: IngressDTO{Kind: "smartDns"},
				SmartDNS: &SmartDNSDTO{Bridges: []SmartDNSBridgeDTO{{Bridge: "br0"}}, IPEnabled: !tc.exit.Direct(), DNSReady: true, ProxyReady: true}}
			f.app.view.Store(&View{Slots: []SlotView{slot}})
			report := gateway.CloseFlowsReport{TCPSupported: !tc.exit.Direct(), LANClosed: tc.closed}
			calls := 0
			f.closeFlows = func(_ context.Context, id domain.SlotID, ip netip.Addr) (gateway.CloseFlowsReport, error) {
				if id != slot.ID || ip.IsValid() {
					t.Fatalf("close target %v %v", id, ip)
				}
				calls++
				return report, nil
			}
			body := f.closeRequest("dns", "{}", "csrf", "application/json", 200, "")
			var got CloseFlowsView
			if err := json.Unmarshal([]byte(body), &got); err != nil || calls != 1 || got != CloseFlowsView(report) {
				t.Fatalf("%s: calls %d, answer %s", tc.exit.Kind(), calls, body)
			}
		}
	})
}

func TestCloseFlowsRefusals(t *testing.T) {
	recordingTest(t, func(t *testing.T, f *recordingRig) {
		f.app.view.Store(&View{Slots: []SlotView{{ID: "vpn"}, {ID: hostSlotID}}})
		f.closeFlows = func(context.Context, domain.SlotID, netip.Addr) (gateway.CloseFlowsReport, error) {
			t.Fatal("invalid request reached the worker")
			return gateway.CloseFlowsReport{}, nil
		}
		const media = "application/json"
		const target = `{"clientIP":"192.168.1.20"}`
		f.closeRequest("vpn", target, "", media, 403, RefusedToken)
		f.closeRequest("vpn", target, "wrong", media, 403, RefusedToken)
		f.closeRequest("vpn", target, "csrf", "", 415, RefusedNotJSON)
		f.closeRequest("vpn", "{}", "csrf", "text/plain", 415, RefusedNotJSON)
		f.closeRequest("missing", "{}", "csrf", media, 404, RefusedSlotGone)
		f.closeRequest("gateway", target, "csrf", media, 400, RefusedBadQuery)
		for _, body := range []string{"", "null", "[]", "false", "{}{}", "{", `{"extra":null}`, `{"clientIP":null}`, `{"clientIP":0}`, `{"clientIP":""}`, `{"ClientIP":"192.168.1.20"}`,
			`{"clientIP":"192.168.1.20","extra":1}`, `{"clientIP":null,"clientIP":"192.168.1.20"}`} {
			f.closeRequest("vpn", body, "csrf", media, 400, RefusedMalformed)
		}
		for _, ip := range []string{"localhost", "garbage", "192.168.01.20", "192.168.1.20:80", "192.168.1.20 ", "::1", "::ffff:192.168.1.20", "2001:db8::1", "0.0.0.0", "127.1.2.3"} {
			f.closeRequest("vpn", `{"clientIP":"`+ip+`"}`, "csrf", media, 400, RefusedBadQuery)
		}
		f.closeFlows = func(context.Context, domain.SlotID, netip.Addr) (gateway.CloseFlowsReport, error) {
			return gateway.CloseFlowsReport{}, gateway.ErrInvalidClientTarget
		}
		f.closeRequest("vpn", target, "csrf", media, 400, RefusedBadQuery)
		f.closeFlows = func(context.Context, domain.SlotID, netip.Addr) (gateway.CloseFlowsReport, error) {
			return gateway.CloseFlowsReport{}, errors.New("failed for 192.168.1.20")
		}
		f.closeRequest("vpn", target, "csrf", media, 503, RefusedUnavailable)
		f.app.recordings.worker = nil
		f.closeRequest("vpn", "{}", "csrf", media, 503, RefusedUnavailable)
		if f.view("", "").TCPDestroyAvailable {
			t.Fatal("advertised TCP close without worker")
		}
	})
}

func TestRecordingShowsCurrentDestroyCapability(t *testing.T) {
	recordingTest(t, func(t *testing.T, f *recordingRig) {
		f.destroyAvailable = true
		f.tcp = false
		check := func(action, body string) RecordingView {
			t.Helper()
			v := f.view(action, body)
			if v.TCPDestroyAvailable != f.destroyAvailable || v.TCPAvailable {
				t.Fatalf("%s: %+v", action, v)
			}
			return v
		}
		check("", "")
		v := check("/start", "{}")
		check("", "")
		v = check("/clear", generationBody(v.Generation))
		check("/stop", generationBody(v.Generation))
		f.destroyAvailable = false
		check("", "")
		f.destroyAvailable = true
		check("/clear", generationBody(v.Generation))
	})
}
