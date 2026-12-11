package runtime

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"reflect"
	"slices"
	"strings"
	"testing"

	"sidegate/internal/domain"
)

// streamPath walks a rendered stream to one value, with "" when it is not there.
func streamPath(stream obj, path string) string {
	var at any = stream
	for key := range strings.SplitSeq(path, ".") {
		m, ok := at.(obj)
		if !ok {
			return ""
		}
		at = m[key]
	}
	if at == nil {
		return ""
	}
	return fmt.Sprint(at)
}

// sentinelNumber is within every bound a render puts on a number, so it renders as it is.
const sentinelNumber = 1021

// sentinelFor returns a value for a field that shows up wherever it renders.
func sentinelFor(field reflect.Value, name string) reflect.Value {
	text := "sentinel" + name
	switch field.Interface().(type) {
	case string:
		return reflect.ValueOf(text)
	case []string:
		return reflect.ValueOf([]string{text})
	case map[string]string:
		return reflect.ValueOf(map[string]string{"X-Sentinel": text})
	case domain.Secret:
		return reflect.ValueOf(domain.NewSecret(text))
	case bool:
		return reflect.ValueOf(true)
	case *domain.Reality:
		return reflect.ValueOf(&domain.Reality{PublicKey: text})
	case domain.FinalMask: // A TCP layer alone, which every kind but Hysteria has.
		return reflect.ValueOf(domain.FinalMask{TCP: []domain.Mask{{Type: domain.MaskFragment, Settings: domain.NewCanonical(`{"s":"` + text + `"}`)}}})
	case domain.Canonical:
		return reflect.ValueOf(domain.NewCanonical(`{"xSentinel":"` + text + `"}`))
	case []byte:
		return reflect.ValueOf([]byte(text))
	case int32:
		return reflect.ValueOf(int32(sentinelNumber))
	case int64:
		return reflect.ValueOf(int64(sentinelNumber))
	case uint64:
		return reflect.ValueOf(uint64(sentinelNumber))
	}
	panic("no sentinel for field " + name + ": add one")
}

func vlessHopWith(t *testing.T, tr domain.Transport, tls domain.TLS) domain.Hop {
	t.Helper()
	p, err := domain.NewProtocol(domain.VLESS, domain.NewSecret("6f1c1e52-0d3c-4b8e-9a51-2c1f7c0a5e11"), "", "", "")
	if err != nil {
		t.Fatal(err)
	}
	return domain.Hop{ID: "root", Endpoint: domain.Endpoint{Host: "x.example", Port: 443}, Protocol: p, Transport: tr, TLS: tls}
}

// expression says where one field of one kind must render. An empty path means the
// kind cannot express it, so a server that sets it is refused. value overrides the
// sentinel for a field that takes only certain values; shows is what then renders.
type expression struct{ path, value, shows string }

// transportFields is every Transport field of every kind. A field or kind added to
// the domain has no entry here and fails below until someone decides what it means.
var transportFields = map[domain.TransportKind]map[string]expression{
	domain.TCP: {"Path": {}, "Host": {}, "Service": {}, "Mode": {}, "Headers": {}, "Extra": {}, "FinalMask": {path: "finalmask.tcp"}},
	domain.WebSocket: {"Path": {path: "wsSettings.path"}, "Host": {path: "wsSettings.host"}, "Service": {}, "Mode": {},
		"Headers": {path: "wsSettings.headers"}, "Extra": {}, "FinalMask": {path: "finalmask.tcp"}},
	domain.GRPC: {"Path": {}, "Host": {path: "grpcSettings.authority"}, "Service": {path: "grpcSettings.serviceName"},
		"Mode": {path: "grpcSettings.multiMode", value: "multi", shows: "true"}, "Headers": {}, "Extra": {}, "FinalMask": {path: "finalmask.tcp"}},
	domain.XHTTP: {"Path": {path: "xhttpSettings.path"}, "Host": {path: "xhttpSettings.host"}, "Service": {},
		"Mode": {path: "xhttpSettings.mode"}, "Headers": {path: "xhttpSettings.headers"}, "Extra": {path: "xhttpSettings.xSentinel"},
		"FinalMask": {path: "finalmask.tcp"}},
	domain.Hysteria: {"Path": {}, "Host": {}, "Service": {}, "Mode": {}, "Headers": {}, "Extra": {}, "FinalMask": {}},
	domain.HTTPUpgrade: {"Path": {path: "httpupgradeSettings.path"}, "Host": {path: "httpupgradeSettings.host"}, "Service": {}, "Mode": {},
		"Headers": {path: "httpupgradeSettings.headers"}, "Extra": {}, "FinalMask": {path: "finalmask.tcp"}},
}

func TestEveryTransportFieldRendersOrRefusesTheServer(t *testing.T) {
	for kind := domain.TCP; kind <= domain.HTTPUpgrade; kind++ {
		fields, ok := transportFields[kind]
		if !ok {
			t.Errorf("transport %d has no entry: say what each of its fields renders to", kind)
			continue
		}
		typ := reflect.TypeFor[domain.Transport]()
		for i := range typ.NumField() {
			name := typ.Field(i).Name
			if name == "Kind" {
				continue
			}
			want, ok := fields[name]
			if !ok {
				t.Errorf("transport %d: field %s has no entry: render it or refuse it", kind, name)
				continue
			}
			tr := domain.Transport{Kind: kind}
			field := reflect.ValueOf(&tr).Elem().Field(i)
			field.Set(sentinelFor(field, name))
			shows := "sentinel" + name
			if want.value != "" {
				field.SetString(want.value)
				shows = want.shows
			}
			stream, err := renderStream(vlessHopWith(t, tr, domain.TLS{}), true)
			switch {
			case want.path == "" && err == nil:
				t.Errorf("transport %d rendered %s=%v, which it cannot express, without refusing: %v", kind, name, field, stream)
			case want.path != "" && err != nil:
				t.Errorf("transport %d %s: %v", kind, name, err)
			case want.path != "" && !strings.Contains(streamPath(stream, want.path), shows):
				t.Errorf("transport %d dropped %s: %s is %q in %v", kind, name, want.path, streamPath(stream, want.path), stream)
			}
		}
	}
}

// tlsFields is every TLS field in each mode, keyed as transportFields is. Reality's
// own fields are in realityFields.
var tlsFields = map[string]map[string]string{
	"none": {"ServerName": "", "ALPN": "", "Fingerprint": "", "PinnedCertSHA256": "", "VerifyNames": "", "ECHConfigList": ""},
	"tls": {"ServerName": "tlsSettings.serverName", "ALPN": "tlsSettings.alpn", "Fingerprint": "tlsSettings.fingerprint",
		"PinnedCertSHA256": "tlsSettings.pinnedPeerCertSha256", "VerifyNames": "tlsSettings.verifyPeerCertByName",
		"ECHConfigList": "tlsSettings.echConfigList"},
	"reality": {"ServerName": "realitySettings.serverName", "ALPN": "", "Fingerprint": "realitySettings.fingerprint",
		"PinnedCertSHA256": "", "VerifyNames": "", "ECHConfigList": ""},
}

var realityFields = map[string]string{"PublicKey": "realitySettings.publicKey", "ShortID": "realitySettings.shortId", "SpiderX": "realitySettings.spiderX",
	"MLDSA65Verify": "realitySettings.mldsa65Verify"}

func TestEveryTLSFieldRendersOrRefusesTheServer(t *testing.T) {
	typ := reflect.TypeFor[domain.TLS]()
	for mode, fields := range tlsFields {
		for i := range typ.NumField() {
			name := typ.Field(i).Name
			if name == "Enabled" || name == "Reality" {
				continue // These two choose the mode.
			}
			path, ok := fields[name]
			if !ok {
				t.Errorf("TLS mode %s: field %s has no entry: render it or refuse it", mode, name)
				continue
			}
			tls := domain.TLS{Enabled: mode != "none"}
			if mode == "reality" {
				tls.Reality = &domain.Reality{PublicKey: "key"}
			}
			field := reflect.ValueOf(&tls).Elem().Field(i)
			field.Set(sentinelFor(field, name))
			stream, err := renderStream(vlessHopWith(t, domain.Transport{Kind: domain.TCP}, tls), true)
			switch {
			case path == "" && err == nil:
				t.Errorf("TLS mode %s rendered %s without refusing: %v", mode, name, stream)
			case path != "" && err != nil:
				t.Errorf("TLS mode %s %s: %v", mode, name, err)
			case path != "" && !strings.Contains(streamPath(stream, path), "sentinel"+name):
				t.Errorf("TLS mode %s dropped %s: %s is %q", mode, name, path, streamPath(stream, path))
			}
		}
	}
	reality := reflect.TypeFor[domain.Reality]()
	for i := range reality.NumField() {
		name := reality.Field(i).Name
		path, ok := realityFields[name]
		if !ok {
			t.Errorf("Reality field %s has no entry", name)
			continue
		}
		r := domain.Reality{}
		value := "sentinel" + name
		if name == "SpiderX" {
			value = "/" + value // The core gets spiderX only as a path.
		}
		reflect.ValueOf(&r).Elem().Field(i).SetString(value)
		stream, err := renderStream(vlessHopWith(t, domain.Transport{Kind: domain.TCP}, domain.TLS{Enabled: true, Reality: &r}), true)
		if err != nil {
			t.Errorf("Reality %s: %v", name, err)
		} else if !strings.Contains(streamPath(stream, path), "sentinel"+name) {
			t.Errorf("Reality dropped %s: %s is %q", name, path, streamPath(stream, path))
		}
	}
}

// quicFields is the key each QuicParams field renders under. A field added to it has no entry here and
// fails below.
var quicFields = map[string]string{"Congestion": "congestion", "BBRProfile": "bbrProfile", "BrutalUp": "brutalUp", "BrutalDown": "brutalDown",
	"BrutalDisableLossCompensation": "brutalDisableLossCompensation", "InitStreamReceiveWindow": "initStreamReceiveWindow",
	"MaxStreamReceiveWindow": "maxStreamReceiveWindow", "InitConnectionReceiveWindow": "initConnectionReceiveWindow",
	"MaxConnectionReceiveWindow": "maxConnectionReceiveWindow", "MaxIdleTimeout": "maxIdleTimeout", "KeepAlivePeriod": "keepAlivePeriod",
	"DisablePathMTUDiscovery": "disablePathMTUDiscovery", "DisableChromeParrot": "disableChromeParrot", "DisableGSO": "disableGSO",
	"DisableStatelessReset": "disableStatelessReset", "MaxIncomingStreams": "maxIncomingStreams"}

func TestEveryQuicFieldRenders(t *testing.T) {
	typ := reflect.TypeFor[domain.QuicParams]()
	for i := range typ.NumField() {
		name := typ.Field(i).Name
		key, ok := quicFields[name]
		if !ok {
			t.Errorf("QuicParams.%s has no entry", name)
			continue
		}
		var q domain.QuicParams
		v := reflect.ValueOf(&q).Elem()
		v.Field(i).Set(sentinelFor(v.Field(i), name))
		for _, kind := range []domain.TransportKind{domain.Hysteria, domain.XHTTP} {
			stream, err := renderStream(vlessHopWith(t, domain.Transport{Kind: kind, FinalMask: domain.FinalMask{Quic: &q}}, domain.TLS{Enabled: true}), true)
			if err != nil {
				t.Fatal(err)
			}
			params := stream["finalmask"].(obj)["quicParams"].(obj)
			if len(params) != 1 || fmt.Sprint(params[key]) != fmt.Sprint(v.Field(i).Interface()) {
				t.Errorf("%d: QuicParams.%s renders %v, want %s alone", kind, name, params, key)
			}
		}
	}
}

// A mask's settings render as they were kept, in the core's spelling, and in the order of their layer.
func TestEveryMaskRendersItsSettings(t *testing.T) {
	tcp := []domain.Mask{
		{Type: domain.MaskFragment, Settings: domain.NewCanonical(`{"length":"100-200","packets":"tlshello"}`)},
		{Type: domain.MaskSudoku, Settings: domain.NewCanonical(`{"paddingMin":2,"password":"s"}`)},
		{Type: domain.MaskXMC, Settings: domain.NewCanonical(`{"password":"x","profiles":[{"username":"Steve"}]}`)},
		{Type: domain.MaskHeaderCustom, Settings: domain.NewCanonical(`{"clients":[[{"packet":[1,2]}]]}`)},
	}
	udp := []domain.Mask{
		{Type: domain.MaskNoise, Settings: domain.NewCanonical(`{"noise":[{"rand":"10-20"}]}`)},
		{Type: domain.MaskUDPHop, Settings: domain.NewCanonical(`{"remotePorts":"20000-30000"}`)},
		{Type: domain.MaskSalamander, Settings: domain.NewCanonical(`{"packetSize":"512-1200","password":"obfs"}`)},
	}
	stream, err := renderStream(vlessHopWith(t, domain.Transport{Kind: domain.XHTTP, Path: "/", FinalMask: domain.FinalMask{TCP: tcp, UDP: udp}}, domain.TLS{Enabled: true}), true)
	if err != nil {
		t.Fatal(err)
	}
	b, err := json.Marshal(stream["finalmask"])
	if err != nil {
		t.Fatal(err)
	}
	want := `{"tcp":[{"settings":{"length":"100-200","packets":"tlshello"},"type":"fragment"},{"settings":{"paddingMin":2,"password":"s"},"type":"sudoku"},` +
		`{"settings":{"password":"x","profiles":[{"username":"Steve"}]},"type":"xmc"},{"settings":{"clients":[[{"packet":[1,2]}]]},"type":"header-custom"}],` +
		`"udp":[{"settings":{"noise":[{"rand":"10-20"}]},"type":"noise"},{"settings":{"remotePorts":"20000-30000"},"type":"udphop"},` +
		`{"settings":{"packetSize":"512-1200","password":"obfs"},"type":"salamander"}]}`
	if string(b) != want {
		t.Errorf("finalmask\n%s\nwant\n%s", b, want)
	}
	if _, err := renderStream(vlessHopWith(t, domain.Transport{Kind: domain.WebSocket, FinalMask: domain.FinalMask{UDP: udp}}, domain.TLS{}), true); err == nil {
		t.Error("a WebSocket hop rendered UDP masks it can never apply")
	}
}

// An XHTTP hop's extra renders flat in its settings, as the core reads it, with what it would hold for
// each request bounded for the core alone.
func TestAnXHTTPExtraRendersFlat(t *testing.T) {
	extra := domain.NewCanonical(`{"noSSEHeader":true,"sessionIDLength":"8-100000","xPaddingBytes":"100-1000000000","xmux":{"maxConcurrency":"16-32"}}`)
	hop := vlessHopWith(t, domain.Transport{Kind: domain.XHTTP, Path: "/x", Host: "h.example", Mode: "packet-up", Headers: map[string]string{"X-A": "1"}, Extra: extra}, domain.TLS{Enabled: true})
	for core, want := range map[bool]string{
		true:  `{"headers":{"X-A":"1"},"host":"h.example","mode":"packet-up","noSSEHeader":true,"path":"/x","sessionIDLength":"8-64","xPaddingBytes":"100-65536","xmux":{"maxConcurrency":"16-32"}}`,
		false: `{"headers":{"X-A":"1"},"host":"h.example","mode":"packet-up","noSSEHeader":true,"path":"/x","sessionIDLength":"8-100000","xPaddingBytes":"100-1000000000","xmux":{"maxConcurrency":"16-32"}}`,
	} {
		stream, err := renderStream(hop, core)
		if err != nil {
			t.Fatal(err)
		}
		if b, _ := json.Marshal(stream["xhttpSettings"]); string(b) != want {
			t.Errorf("core %v: xhttpSettings\n%s\nwant\n%s", core, b, want)
		}
	}
}

func TestAVLESSHopCarriesItsEncryption(t *testing.T) {
	encryption := "mlkem768x25519plus.native.0rtt." + base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{9}, 32))
	for _, want := range []string{"none", encryption} {
		hop := vlessHopWith(t, domain.Transport{Kind: domain.TCP}, domain.TLS{})
		var err error
		if hop.Protocol, err = hop.Protocol.WithVLESSEncryption(want); err != nil {
			t.Fatal(err)
		}
		out, err := renderHop("t", hop)
		if err != nil {
			t.Fatal(err)
		}
		if got := out["settings"].(obj)["vnext"].([]obj)[0]["users"].([]obj)[0]["encryption"]; got != want {
			t.Errorf("encryption %v, want %s", got, want)
		}
		if got := redactCredentials("unsupported "+encryption, testServer(t, hop)); want == encryption && strings.Contains(got, encryption) {
			t.Errorf("the reason quotes the encryption: %q", got)
		}
	}
}

func TestAHysteriaHopCarriesItsAuthAndOffersH3(t *testing.T) {
	p, err := domain.NewProtocol(domain.Hysteria2, domain.NewSecret("p@ss"), "", "", "")
	if err != nil {
		t.Fatal(err)
	}
	hop := func(alpn ...string) domain.Hop {
		return domain.Hop{ID: "root", Endpoint: domain.Endpoint{Host: "x.example", Port: 8443}, Protocol: p,
			Transport: domain.Transport{Kind: domain.Hysteria}, TLS: domain.TLS{Enabled: true, ServerName: "x.example", ALPN: alpn}}
	}
	out, err := renderHop("t", hop())
	if err != nil {
		t.Fatal(err)
	}
	if out["protocol"] != "hysteria" || fmt.Sprint(out["settings"].(obj)["version"]) != "2" || out["settings"].(obj)["address"] != "x.example" {
		t.Errorf("outbound %v", out)
	}
	stream := out["streamSettings"].(obj)
	if got := streamPath(stream, "hysteriaSettings.auth"); got != "p@ss" {
		t.Errorf("auth %q", got)
	}
	if got := streamPath(stream, "tlsSettings.alpn"); got != "[h3]" {
		t.Errorf("no ALPN given: rendered %q, want h3 or the server refuses the handshake", got)
	}
	if _, err := renderHop("t", hop("h3", "h2")); err != nil {
		t.Errorf("ALPN naming h3: %v", err)
	}
	if _, err := renderHop("t", hop("h2")); err == nil {
		t.Error("ALPN without h3 rendered, and it can never connect")
	}
}

func TestSetFieldsNamesNoCredential(t *testing.T) {
	names := setFields(domain.Transport{FinalMask: domain.FinalMask{UDP: []domain.Mask{{Type: domain.MaskSalamander, Settings: domain.NewCanonical(`{"password":"hunter2"}`)}}}})
	if !slices.Equal(names, []string{"FinalMask"}) {
		t.Errorf("names %q", names)
	}
}

// The core runs Vision with -udp443, so the host slot's TURN and WebRTC reach the server; no flow and a
// flow that already says it render as given. A server's own text keeps the flow it was given.
func TestTheCoreRunsVisionWithUDP443(t *testing.T) {
	flowOf := func(o obj) any { return o["settings"].(obj)["vnext"].([]obj)[0]["users"].([]obj)[0]["flow"] }
	for given, want := range map[string]any{
		"":                            nil,
		domain.VisionFlow:             "xtls-rprx-vision-udp443",
		domain.VisionFlow + "-udp443": "xtls-rprx-vision-udp443",
	} {
		p, err := domain.NewProtocol(domain.VLESS, domain.NewSecret("6f1c1e52-0d3c-4b8e-9a51-2c1f7c0a5e11"), "", "", given)
		if err != nil {
			t.Fatal(err)
		}
		h := domain.Hop{ID: "root", Endpoint: domain.Endpoint{Host: "x.example", Port: 443}, Protocol: p,
			Transport: domain.Transport{Kind: domain.TCP}, TLS: domain.TLS{Enabled: true, ServerName: "x.example"}}
		o, err := renderHop("t", h)
		if err != nil {
			t.Fatalf("flow %q: %v", given, err)
		}
		if got := flowOf(o); got != want {
			t.Errorf("flow %q runs as %v, want %v", given, got, want)
		}
		text, err := ServerOutbounds(testServer(t, h))
		if err != nil {
			t.Fatal(err)
		}
		if got, _ := flowOf(text[0]).(string); got != given {
			t.Errorf("flow %q reads as %q in the server's text", given, got)
		}
	}
}
