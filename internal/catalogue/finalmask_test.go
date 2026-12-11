package catalogue

import (
	"encoding/base64"
	"encoding/hex"
	"errors"
	"net/url"
	"reflect"
	"slices"
	"strings"
	"testing"

	"sidegate/internal/domain"
)

var (
	mldsaKey       = base64.RawURLEncoding.EncodeToString(slices.Repeat([]byte{7}, 1952))
	vlessKey       = base64.RawURLEncoding.EncodeToString(slices.Repeat([]byte{9}, 32))
	vlessEncrypted = "mlkem768x25519plus.native.0rtt." + vlessKey
)

const echList = "AEX+DQBB/zAAIAAg"

func oneHop(t *testing.T, body string) domain.Hop {
	t.Helper()
	return soleHop(t, parseOne, body)
}

// pastedHop is oneHop of pasted text, which may carry what a feed may not.
func pastedHop(t *testing.T, body string) domain.Hop {
	t.Helper()
	return soleHop(t, pastedOne, body)
}

func soleHop(t *testing.T, parse func(*testing.T, string) (Entry, []Diagnostic, error), body string) domain.Hop {
	t.Helper()
	e, diags, err := parse(t, body)
	if err != nil || len(diags) > 0 {
		t.Fatalf("err = %v, diagnostics = %+v", err, diags)
	}
	_, hops := e.Server.Closure()
	if len(hops) != 1 {
		t.Fatalf("hops = %+v, want one", hops)
	}
	return hops[0]
}

func refuses(t *testing.T, name, body string, code DiagnosticCode, field string) {
	t.Helper()
	_, diags, err := parseOne(t, body)
	if !errors.Is(err, ErrNoUsableEntries) || !slices.Equal(diags, []Diagnostic{diag(0, code, field)}) {
		t.Errorf("%s: err = %v, diagnostics = %+v, want %s %s", name, err, diags, code, field)
	}
}

func xrayVLESS(stream string) string {
	return `{"outbounds":[{"tag":"proxy","protocol":"vless","settings":{"address":"a.example.net","port":443,"id":"` + linkUUID + `"},"streamSettings":{` + stream + `}}]}`
}

func xrayHysteria(finalmask string) string {
	return `{"outbounds":[{"tag":"HY","protocol":"hysteria","settings":{"version":2,"address":"hy.example.net","port":8443},
		"streamSettings":{"network":"hysteria","security":"tls","tlsSettings":{"serverName":"hy.example.net","alpn":["h3"]},
		"hysteriaSettings":{"version":2,"auth":"p@ss"},"finalmask":` + finalmask + `}}]}`
}

func vlessLink(query string) string {
	return "vless://" + linkUUID + "@a.example.net:443?" + query + "#x"
}

func TestParseQuicParams(t *testing.T) {
	everything := `{"congestion":"Force-Brutal","bbrProfile":"Aggressive","brutalUp":" 100 Mbps ","brutalDown":"1g","brutalDisableLossCompensation":true,
		"initStreamReceiveWindow":16384,"maxStreamReceiveWindow":16385,"initConnectionReceiveWindow":16386,"maxConnectionReceiveWindow":16387,
		"maxIdleTimeout":30,"keepAlivePeriod":10,"disablePathMTUDiscovery":true,"disableChromeParrot":true,"disableGSO":true,
		"maxIncomingStreams":8,"disableStatelessReset":true`
	full := &domain.QuicParams{Congestion: "force-brutal", BBRProfile: "aggressive", BrutalUp: "100 mbps", BrutalDown: "1g", BrutalDisableLossCompensation: true,
		InitStreamReceiveWindow: 16384, MaxStreamReceiveWindow: 16385, InitConnectionReceiveWindow: 16386, MaxConnectionReceiveWindow: 16387,
		MaxIdleTimeout: 30, KeepAlivePeriod: 10, DisablePathMTUDiscovery: true, DisableChromeParrot: true, DisableGSO: true,
		DisableStatelessReset: true, MaxIncomingStreams: 8}
	for _, c := range []struct {
		name, quic string
		want       *domain.QuicParams
	}{
		{"everything", everything + `}`, full},
		{"debug is dropped", everything + `,"debug":true}`, full},
		{"only debug", `{"debug":true}`, nil},
		{"debug of any type", `{"debug":{"x":[1]}}`, nil},
		{"nothing", `{}`, nil},
		{"null", `null`, nil},
		{"a rate of zero", `{"brutalUp":"0 mbps"}`, nil},
	} {
		finalmask := `{"udp":[{"type":"salamander","settings":{"password":"obfs"}}],"quicParams":` + c.quic + `}`
		for form, body := range map[string]string{"xray": xrayHysteria(finalmask),
			"link": "hy2://p%40ss@hy.example.net:8443?sni=hy.example.net&alpn=h3&fm=" + url.QueryEscape(finalmask) + "#HY"} {
			t.Run(c.name+"/"+form, func(t *testing.T) {
				tr := oneHop(t, body).Transport
				if !reflect.DeepEqual(tr.FinalMask.Quic, c.want) || len(tr.FinalMask.UDP) != 1 || tr.FinalMask.UDP[0].Password().Reveal() != "obfs" {
					t.Errorf("quic = %+v, udp %+v, want %+v and obfs", tr.FinalMask.Quic, tr.FinalMask.UDP, c.want)
				}
			})
		}
	}
	// What the core's build checks is left to it: the pinned core judges the server.
	for name, quic := range map[string]string{
		"a congestion the core lacks": `{"congestion":"cubic"}`,
		"a long idle":                 `{"maxIdleTimeout":121}`,
		"an unknown field":            `{"udpHop":{"port":"1-2"}}`,
		"a field in another case":     `{"CONGESTION":"bbr"}`,
	} {
		if q := oneHop(t, xrayHysteria(`{"quicParams":`+quic+`}`)).Transport.FinalMask.Quic; name == "an unknown field" != (q == nil) {
			t.Errorf("%s: quic = %+v", name, q)
		}
	}
	for name, quic := range map[string]string{
		"a negative window":  `{"maxStreamReceiveWindow":-1}`,
		"a fractional idle":  `{"maxIdleTimeout":1.5}`,
		"a rate as a number": `{"brutalUp":100}`,
		"a list":             `[]`,
	} {
		refuses(t, name, xrayHysteria(`{"quicParams":`+quic+`}`), CodeUnsupportedOption, "finalmask.quicParams")
	}
	refuses(t, "on a TCP server", xrayVLESS(`"network":"raw","security":"tls","finalmask":{"quicParams":{"congestion":"bbr"}}`), CodeUnsupportedOption, "finalmask")
	refuses(t, "on a TCP link", vlessLink("security=tls&fm="+url.QueryEscape(`{"quicParams":{"congestion":"bbr"}}`)), CodeUnsupportedOption, "finalmask")
	xhttp := oneHop(t, xrayVLESS(`"network":"xhttp","security":"tls","finalmask":{"quicParams":{"congestion":"bbr"},"udp":[{"type":"salamander","settings":{"password":"obfs"}}]}`))
	if f := xhttp.Transport.FinalMask; f.Quic == nil || f.Quic.Congestion != "bbr" || len(f.UDP) != 1 {
		t.Errorf("an XHTTP hop, which may run over HTTP/3, lost its QUIC finalmask: %+v", f)
	}
}

// lastdepFragment is a mask a real panel sends: Xray reads no interval, and drops it.
const lastdepFragment = `{"type":"fragment","settings":{"packets":"tlshello","length":"100-200","interval":"10-20"}}`

func TestParseFinalMasks(t *testing.T) {
	m := func(kind, settings string) domain.Mask {
		return domain.Mask{Type: kind, Settings: domain.NewCanonical(settings)}
	}
	for _, c := range []struct {
		name, finalmask string
		tcp, udp        []domain.Mask
	}{
		{"none", `{"tcp":[],"udp":null}`, nil, nil},
		{"a panel's fragment with an interval", `{"tcp":[` + lastdepFragment + `]}`,
			[]domain.Mask{m("fragment", `{"length":"100-200","packets":"tlshello"}`)}, nil},
		{"a fragment in Xray's spelling", `{"tcp":[{"type":"Fragment","settings":{"Packets":"TLSHello","LENGTH":"200-100","delay":10,"maxSplit":"3-6"}}]}`,
			[]domain.Mask{m("fragment", `{"delay":10,"length":"100-200","maxSplit":"3-6","packets":"TLSHello"}`)}, nil},
		{"spellings of nothing", `{"tcp":[{"type":"fragment","settings":{"length":"5","delay":"0","maxSplit":"","lengths":[]}}]}`,
			[]domain.Mask{m("fragment", `{"length":5}`)}, nil},
		{"the last of two keys", `{"tcp":[{"type":"fragment","settings":{"length":"5","Length":"6"}}]}`,
			[]domain.Mask{m("fragment", `{"length":6}`)}, nil},
		{"a fragment by segment", `{"tcp":[{"type":"fragment","settings":{"packets":"1-3","lengths":[0,"5-5","10-20"],"delays":["0",5]}}]}`,
			[]domain.Mask{m("fragment", `{"delays":[0,5],"lengths":[0,5,"10-20"],"packets":"1-3"}`)}, nil},
		{"masks in order", `{"tcp":[{"type":"fragment","settings":{"length":1}},{"type":"sudoku","settings":{"password":"s","paddingMin":2,"custom_table":"x"}},{"type":"fragment","settings":{"length":2}}]}`,
			[]domain.Mask{m("fragment", `{"length":1}`), m("sudoku", `{"custom_table":"x","paddingMin":2,"password":"s"}`), m("fragment", `{"length":2}`)}, nil},
		{"an xmc mask", `{"tcp":[{"type":"xmc","settings":{"hostname":"mc.example.net","password":"p","profiles":[{"username":"Steve","uuid":"u","texturesValue":"v","texturesSignature":"s","cape":1}]}}]}`,
			[]domain.Mask{m("xmc", `{"hostname":"mc.example.net","password":"p","profiles":[{"texturesSignature":"s","texturesValue":"v","username":"Steve","uuid":"u"}]}`)}, nil},
		{"a custom header", `{"tcp":[{"type":"header-custom","settings":{
			"clients":[[{"packet":[0,1,255]},{"type":"str","packet":"GET é"},{"type":"base64","packet":"AP8="}],[]],
			"servers":[[{"rand":4,"randRange":"48-57","capture":"nonce"},{"delay":"1-5"},{"reuse":"nonce","transform":null}]],
			"errors":[[{"transform":{"op":"concat","args":[{"bytes":[1]},{"transform":{"op":"xor","args":[{"u64":7},{"reuse":"nonce"}]}}]}}]]}}]}`,
			[]domain.Mask{m("header-custom", `{"clients":[[{"packet":[0,1,255]},{"packet":"GET é","type":"str"},{"packet":"AP8=","type":"base64"}],[]],`+
				`"errors":[[{"transform":{"args":[{"bytes":[1]},{"transform":{"args":[{"u64":7},{"reuse":"nonce"}],"op":"xor"}}],"op":"concat"}}]],`+
				`"servers":[[{"capture":"nonce","rand":4,"randRange":"48-57"},{"delay":"1-5"},{"reuse":"nonce"}]]}`)}, nil},
		{"udp masks", `{"udp":[{"type":"salamander","settings":{"password":"obfs","packetSize":"512-1200"}},` +
			`{"type":"noise","settings":{"reset":"5-10","noise":[{"rand":"10-20","delay":"1-5"},{"type":"exp","packet":"<r 10><c>"}]}},` +
			`{"type":"udphop","settings":{"mode":"intervalRemote","interval":"10-30","remoteIPs":["203.0.113.0/24"],"remotePorts":"20000-30000,443"}},` +
			`{"type":"sudoku","settings":{"password":"s"}},{"type":"header-custom","settings":{"mode":"prefix","client":[{"rand":4}]}}]}`,
			nil, []domain.Mask{m("salamander", `{"packetSize":"512-1200","password":"obfs"}`),
				m("noise", `{"noise":[{"delay":"1-5","rand":"10-20"},{"packet":"<r 10><c>","type":"exp"}],"reset":"5-10"}`),
				m("udphop", `{"interval":"10-30","mode":"intervalRemote","remoteIPs":["203.0.113.0/24"],"remotePorts":"20000-30000,443"}`),
				m("sudoku", `{"password":"s"}`), m("header-custom", `{"client":[{"rand":4}],"mode":"prefix"}`)}},
		{"no settings", `{"udp":[{"type":"noise"},{"type":"noise","settings":null}]}`, nil, []domain.Mask{m("noise", `{}`), m("noise", `{}`)}},
		{"an empty script", `{"udp":[{"type":"noise","settings":{"script":""}}]}`, nil, []domain.Mask{m("noise", `{}`)}},
	} {
		for form, body := range map[string]string{
			"xray": xrayVLESS(`"network":"xhttp","security":"tls","tlsSettings":{"serverName":"a.example.net"},"finalmask":` + c.finalmask),
			"link": vlessLink("type=xhttp&security=tls&sni=a.example.net&fm=" + url.QueryEscape(c.finalmask)),
		} {
			t.Run(c.name+"/"+form, func(t *testing.T) { // Pasted: a feed may not carry header-custom.
				if f := pastedHop(t, body).Transport.FinalMask; !reflect.DeepEqual(f.TCP, c.tcp) || !reflect.DeepEqual(f.UDP, c.udp) {
					t.Errorf("tcp = %v %+v, udp = %+v, want %+v and %+v", f.TCP, settingsOf(f.TCP), settingsOf(f.UDP), settingsOf(c.tcp), settingsOf(c.udp))
				}
			})
		}
	}
	for _, network := range []string{"raw", "ws", "grpc", "xhttp"} {
		h := oneHop(t, xrayVLESS(`"network":"`+network+`","security":"tls","finalmask":{"tcp":[`+lastdepFragment+`]}`))
		if len(h.Transport.FinalMask.TCP) != 1 {
			t.Errorf("%s: masks = %+v, want one", network, h.Transport.FinalMask)
		}
	}
	one := `{"type":"fragment","settings":{"length":"5"}}`
	item := func(s string) string {
		return `{"tcp":[{"type":"header-custom","settings":{"clients":[[` + s + `]]}}]}`
	}
	transform := `{"op":"x","args":[{"u64":1}]}`
	for range 8 {
		transform = `{"op":"x","args":[{"transform":` + transform + `}]}`
	}
	for _, c := range []struct{ name, finalmask, field string }{
		{"filter", `{"tcp":[{"type":"filter","settings":{}}]}`, "finalmask.filter"},
		{"xdns", `{"udp":[{"type":"xdns","settings":{"domains":[]}}]}`, "finalmask.xdns"},
		{"xicmp", `{"udp":[{"type":"xicmp","settings":{}}]}`, "finalmask.xicmp"},
		{"realm", `{"udp":[{"type":"realm","settings":{}}]}`, "finalmask.realm"},
		{"mkcp-legacy", `{"udp":[{"type":"mkcp-legacy","settings":{}}]}`, "finalmask.mkcp-legacy"},
		{"an unknown mask", `{"tcp":[{"type":"wormhole","settings":{}}]}`, "finalmask.other"},
		{"a udp mask on tcp's layer", `{"tcp":[{"type":"salamander","settings":{"password":"obfs"}}]}`, "finalmask.salamander"},
		{"a tcp mask on udp's layer", `{"udp":[` + one + `]}`, "finalmask.fragment"},
		{"a noise script", `{"udp":[{"type":"noise","settings":{"script":"return 1"}}]}`, "finalmask.noise"},
		{"a noise script in another case", `{"udp":[{"type":"noise","settings":{"script":"","Script":"return 1"}}]}`, "finalmask.noise"},
		{"a noise script null after", `{"udp":[{"type":"noise","settings":{"SCRIPT":"return 1","script":null}}]}`, "finalmask.noise"},
		{"a short salamander password", `{"udp":[{"type":"salamander","settings":{"password":"abc"}}]}`, "finalmask.salamander"},
		{"a port from the environment", `{"udp":[{"type":"udphop","settings":{"remotePorts":"ENV:PORTS"}}]}`, "finalmask.udphop"},
		{"two xmc masks", `{"tcp":[{"type":"xmc","settings":{}},{"type":"xmc","settings":{}}]}`, "finalmask.xmc"},
		{"nine masks", `{"tcp":[` + strings.Join(slices.Repeat([]string{one}, 9), ",") + `]}`, "finalmask"},
		{"a sockopt", `{"tcp":[{"type":"fragment","settings":{"length":"5","sockopt":{"mark":1}}}]}`, "finalmask"},
		{"a sockopt anywhere", `{"tcp":[` + one + `],"x":{"y":[{"SockOpt":1}]}}`, "finalmask"},
		{"a negative length", `{"tcp":[{"type":"fragment","settings":{"length":"-5-10"}}]}`, "finalmask.fragment"},
		{"a length over int32", `{"tcp":[{"type":"fragment","settings":{"length":"4294967297"}}]}`, "finalmask.fragment"},
		{"a length that is no range", `{"tcp":[{"type":"fragment","settings":{"length":"x"}}]}`, "finalmask.fragment"},
		{"a length that is a list", `{"tcp":[{"type":"fragment","settings":{"length":[1]}}]}`, "finalmask.fragment"},
		{"seventeen lengths", `{"tcp":[{"type":"fragment","settings":{"lengths":[` + strings.Repeat("1,", 16) + `1]}}]}`, "finalmask.fragment"},
		{"settings that are a list", `{"tcp":[{"type":"fragment","settings":[]}]}`, "finalmask.fragment"},
		{"a type that is no string", `{"tcp":[{"type":1}]}`, "finalmask"},
		{"masks that are no list", `{"tcp":{}}`, "finalmask"},
		{"too many random bytes", item(`{"rand":4097}`), "finalmask.header-custom"},
		{"a packet too long", item(`{"type":"str","packet":"` + strings.Repeat("x", 4097) + `"}`), "finalmask.header-custom"},
		{"a packet that is not its type", item(`{"type":"hex","packet":"xyz"}`), "finalmask.header-custom"},
		{"a packet of no byte", item(`{"packet":[256]}`), "finalmask.header-custom"},
		{"seventeen items", item(strings.Join(slices.Repeat([]string{`{"rand":1}`}, 17), ",")), "finalmask.header-custom"},
		{"seventeen sequences", item(`{"rand":1}` + strings.Repeat(`],[{"rand":1}`, 16)), "finalmask.header-custom"},
		{"a transform nine deep", item(`{"transform":` + transform + `}`), "finalmask.header-custom"},
		{"a mask document over its bound", `{"tcp":[` + one + `],` + strings.Repeat(" ", maxJSONBytes) + `"udp":[]}`, "finalmask"},
		{"a document too deep", `{"tcp":[` + one + `],"x":` + strings.Repeat("[", 70) + strings.Repeat("]", 70) + `}`, "finalmask"},
		{"a list", `[]`, "finalmask"},
	} {
		refuses(t, c.name, xrayHysteria(c.finalmask), CodeUnsupportedOption, c.field)
		if !strings.Contains(c.finalmask, `"tcp"`) || strings.Contains(c.finalmask, "salamander") {
			continue // Hysteria has no TCP layer, so its own refusal names the whole finalmask.
		}
		refuses(t, c.name, xrayVLESS(`"network":"raw","security":"tls","finalmask":`+c.finalmask), CodeUnsupportedOption, c.field)
		refuses(t, c.name, vlessLink("security=tls&fm="+url.QueryEscape(c.finalmask)), CodeUnsupportedOption, c.field)
	}
	for name, fm := range map[string]string{"not JSON": "fragment", "half a document": `{"tcp":[`, "two documents": `{} {}`} {
		refuses(t, name, vlessLink("security=tls&fm="+url.QueryEscape(fm)), CodeUnsupportedOption, "finalmask")
		refuses(t, name, "hy2://pw@hy.example.net?fm="+url.QueryEscape(fm)+"#x", CodeUnsupportedOption, "finalmask")
	}
	refuses(t, "a TCP mask on Hysteria", xrayHysteria(`{"tcp":[`+one+`]}`), CodeUnsupportedOption, "finalmask")
	refuses(t, "a UDP mask on WebSocket", xrayVLESS(`"network":"ws","security":"tls","finalmask":{"udp":[{"type":"noise"}]}`), CodeUnsupportedOption, "finalmask")
	fm := url.QueryEscape(`{"udp":[{"type":"salamander","settings":{"password":"other"}}]}`)
	refuses(t, "two Salamander passwords", "hy2://pw@hy.example.net?obfs=salamander&obfs-password=obfs&fm="+fm+"#x", CodeUnsupportedOption, "finalmask.salamander")
	if udp := oneHop(t, "hy2://pw@hy.example.net?obfs=salamander&obfs-password=other&fm="+fm+"#x").Transport.FinalMask.UDP; len(udp) != 1 || udp[0].Password().Reveal() != "other" {
		t.Errorf("one Salamander password said twice: %+v", udp)
	}
	noise := url.QueryEscape(`{"udp":[{"type":"noise","settings":{"noise":[{"rand":5}]}}]}`)
	udp := oneHop(t, "hy2://pw@hy.example.net?obfs=salamander&obfs-password=obfs&fm="+noise+"#x").Transport.FinalMask.UDP
	if len(udp) != 2 || udp[0].Type != domain.MaskNoise || udp[1].Type != domain.MaskSalamander || udp[1].Password().Reveal() != "obfs" {
		t.Errorf("an obfs password is a trailing Salamander mask: %+v", udp)
	}
}

func settingsOf(masks []domain.Mask) []string {
	var out []string
	for _, m := range masks {
		out = append(out, m.Type+" "+m.Settings.Reveal())
	}
	return out
}

// fragmentFeed is a config whose root dials through a freedom outbound, the way clients fragmented
// before Xray had a mask for it.
func fragmentFeed(root, freedom string) string {
	return `{"outbounds":[{"tag":"proxy",` + root + `},{"tag":"frag","protocol":"freedom",` + freedom + `}]}`
}

const fragmentRoot = `"protocol":"vless","settings":{"address":"a.example.net","port":443,"id":"` + linkUUID + `"},
	"streamSettings":{"network":"ws","security":"tls","tlsSettings":{"serverName":"a.example.net"},"sockopt":{"dialerProxy":"frag"}}`

func TestParseFreedomFragmentDialer(t *testing.T) {
	const fragment = `"fragment":{"packets":"1-3","length":"10-20","interval":"5","maxSplit":"3"}`
	want := []domain.Mask{{Type: domain.MaskFragment, Settings: domain.NewCanonical(`{"delay":5,"length":"10-20","maxSplit":3,"packets":"1-3"}`)}}
	for name, freedom := range map[string]string{
		"bare":                `"settings":{` + fragment + `}`,
		"with harmless parts": `"settings":{` + fragment + `,"domainStrategy":"UseIP","userLevel":0,"noises":[],"redirect":""},"streamSettings":{"network":"tcp","security":"none","sockopt":{"tcpNoDelay":true,"mark":255}}`,
	} {
		h := oneHop(t, fragmentFeed(fragmentRoot, freedom))
		if h.DialVia != "" || h.Transport.Kind != domain.WebSocket || !reflect.DeepEqual(h.Transport.FinalMask.TCP, want) {
			t.Errorf("%s: dials via %q with %v", name, h.DialVia, settingsOf(h.Transport.FinalMask.TCP))
		}
	}
	for name, freedom := range map[string]string{
		"no fragment":         `"settings":{"domainStrategy":"UseIP"}`,
		"no settings":         `"settings":null`,
		"noises":              `"settings":{` + fragment + `,"noises":[{"type":"rand","packet":"10-20"}]}`,
		"a redirect":          `"settings":{` + fragment + `,"redirect":"127.0.0.1:53"}`,
		"a proxy protocol":    `"settings":{` + fragment + `,"proxyProtocol":1}`,
		"final rules":         `"settings":{` + fragment + `,"finalRules":[{"action":"block"}]}`,
		"an unknown part":     `"settings":{` + fragment + `,"padding":true}`,
		"a chained dialer":    `"settings":{` + fragment + `},"streamSettings":{"sockopt":{"dialerProxy":"other"}}`,
		"a chained proxy":     `"settings":{` + fragment + `},"proxySettings":{"tag":"other"}`,
		"a mask of its own":   `"settings":{` + fragment + `},"streamSettings":{"finalmask":{"tcp":[{"type":"fragment","settings":{"length":"5"}}]}}`,
		"a transport":         `"settings":{` + fragment + `},"streamSettings":{"network":"ws"}`,
		"tls":                 `"settings":{` + fragment + `},"streamSettings":{"security":"tls"}`,
		"a length of zero":    `"settings":{"fragment":{"packets":"tlshello","length":"0","interval":"1"}}`,
		"a negative interval": `"settings":{"fragment":{"length":"5","interval":"-1"}}`,
		"no length":           `"settings":{"fragment":{"packets":"tlshello","interval":"1"}}`,
		"an unknown setting":  `"settings":{"fragment":{"length":"5","interval":"1","host1_header":"x"}}`,
	} {
		refuses(t, name, fragmentFeed(fragmentRoot, freedom), CodeUnresolvedDialer, "dialerProxy")
	}
	refuses(t, "a blackhole dialer", strings.Replace(fragmentFeed(fragmentRoot, `"settings":{`+fragment+`}`), `"freedom"`, `"blackhole"`, 1), CodeUnresolvedDialer, "dialerProxy")
	hysteria := `"protocol":"hysteria","settings":{"version":2,"address":"hy.example.net","port":443},"streamSettings":{"network":"hysteria","security":"tls",
		"hysteriaSettings":{"version":2,"auth":"x"},"sockopt":{"dialerProxy":"frag"}}`
	refuses(t, "under Hysteria", fragmentFeed(hysteria, `"settings":{`+fragment+`}`), CodeUnresolvedDialer, "dialerProxy")

	// The outbound's own masks stay above the dialer's, and a chain's last hop is the one that dials through it.
	own := strings.Replace(fragmentRoot, `"sockopt"`, `"finalmask":{"tcp":[{"type":"fragment","settings":{"length":"7"}}]},"sockopt"`, 1)
	masks := oneHop(t, fragmentFeed(own, `"settings":{`+fragment+`}`)).Transport.FinalMask.TCP
	if len(masks) != 2 || masks[0].Settings.Reveal() != `{"length":7}` || !reflect.DeepEqual(masks[1:], want) {
		t.Errorf("masks = %v, want its own and then the dialer's", settingsOf(masks))
	}
	chain := `{"outbounds":[{"tag":"exit","protocol":"trojan","settings":{"address":"e.example.net","port":443,"password":"pw"},"streamSettings":{"security":"tls","sockopt":{"dialerProxy":"proxy"}}},` +
		strings.TrimPrefix(fragmentFeed(fragmentRoot, `"settings":{`+fragment+`}`), `{"outbounds":[`)
	e, diags, err := parseOne(t, chain)
	if err != nil || len(diags) > 0 {
		t.Fatalf("chain: err = %v, diagnostics = %+v", err, diags)
	}
	if _, hops := e.Server.Closure(); len(hops) != 2 || hops[0].Transport.FinalMask.TCP != nil || !reflect.DeepEqual(hops[1].Transport.FinalMask.TCP, want) {
		t.Errorf("chain: hops = %+v", hops)
	}
}

// One server listed plain and through a fragment dialer is two, and the two ways of saying one
// fragment are one.
func TestAFragmentedServerIsItsOwn(t *testing.T) {
	plain := strings.Replace(fragmentRoot, `,"sockopt":{"dialerProxy":"frag"}`, "", 1)
	feed := func(outbounds string) []byte {
		return []byte(`{"outbounds":[{"tag":"proxy",` + plain + `},` + outbounds + `]}`)
	}
	dialer := feed(`{"tag":"proxy frag",` + fragmentRoot + `},{"tag":"frag","protocol":"freedom","settings":{"fragment":{"packets":"tlshello","length":"10-20","interval":"0"}}}`)
	doc, err := Parse(dialer, Detect, Limits{})
	if err != nil || len(doc.Entries()) != 2 {
		t.Fatalf("err = %v, entries = %d, want the plain server and the fragmented one", err, len(doc.Entries()))
	}
	a, b := doc.Entries()[0].Identity, doc.Entries()[1].Identity
	if a.Strong == b.Strong || a.Endpoint == b.Endpoint {
		t.Error("the plain server and the fragmented one have one identity")
	}
	r := newReconciled(t)
	r.apply(dialer)
	if len(r.lineages) != 2 {
		t.Errorf("lineages = %d, want 2", len(r.lineages))
	}
	native := strings.Replace(fragmentRoot, `"sockopt":{"dialerProxy":"frag"}`, `"finalmask":{"tcp":[{"type":"fragment","settings":{"packets":"tlshello","length":"10-20"}}]}`, 1)
	if got := identityOf(t, `{"outbounds":[{"tag":"x",`+native+`}]}`); got.Strong != b.Strong {
		t.Error("a fragment dialer and the same fragment mask are two servers")
	}
}

func TestParsePostQuantumReality(t *testing.T) {
	link := vlessLink("security=reality&pbk=" + realityKey + "&sni=www.example.com&fp=chrome&pqv=" + mldsaKey)
	xray := xrayVLESS(`"security":"reality","realitySettings":{"serverName":"www.example.com","publicKey":"` + realityKey + `","fingerprint":"chrome","mldsa65Verify":"` + mldsaKey + `"}`)
	for form, body := range map[string]string{"link": link, "xray": xray} {
		if h := oneHop(t, body); h.TLS.Reality == nil || h.TLS.Reality.MLDSA65Verify != mldsaKey {
			t.Errorf("%s: reality = %+v", form, h.TLS.Reality)
		}
	}
	if identityOf(t, link).Strong != identityOf(t, xray).Strong {
		t.Error("the two forms are two servers")
	}
	refuses(t, "a short key", strings.Replace(link, mldsaKey, mldsaKey[:100], 1), CodeMalformedEntry, "mldsa65Verify")
	refuses(t, "a short key in JSON", strings.Replace(xray, mldsaKey, mldsaKey[:100], 1), CodeMalformedEntry, "mldsa65Verify")
	refuses(t, "a padded key", strings.Replace(link, mldsaKey, mldsaKey+"%3D", 1), CodeMalformedEntry, "mldsa65Verify")
	refuses(t, "under TLS", vlessLink("security=tls&pqv="+mldsaKey), CodeUnsupportedOption, "mldsa65Verify")
}

func TestParseECH(t *testing.T) {
	q := url.QueryEscape(echList)
	pem := `"-----BEGIN ECH CONFIGS-----","AEX+DQBB/zAA","IAAg","-----END ECH CONFIGS-----"`
	singBox := func(ech string) string {
		return `{"outbounds":[{"type":"vless","tag":"x","server":"a.example.net","server_port":443,"uuid":"` + linkUUID + `",
			"tls":{"enabled":true,"server_name":"a.example.net","ech":` + ech + `}}]}`
	}
	clash := func(ech string) string {
		return "proxies:\n- {name: x, type: vless, server: a.example.net, port: 443, uuid: " + linkUUID + ", tls: true, servername: a.example.net, ech-opts: " + ech + "}\n"
	}
	forms := map[string]string{
		"ech":                  vlessLink("security=tls&sni=a.example.net&ech=" + q),
		"echConfigList":        vlessLink("security=tls&sni=a.example.net&echConfigList=" + q),
		"xray":                 xrayVLESS(`"security":"tls","tlsSettings":{"serverName":"a.example.net","echConfigList":"` + echList + `"}`),
		"clash":                clash(`{enable: true, config: ` + echList + `}`),
		"sing-box lines":       singBox(`{"enabled":true,"config":[` + pem + `]}`),
		"sing-box text":        singBox(`{"enabled":true,"config":"` + strings.ReplaceAll(strings.Trim(pem, `"`), `","`, `\n`) + `\n"}`),
		"sing-box bare base64": singBox(`{"enabled":true,"config":"` + echList + `"}`),
	}
	strong := map[domain.Digest]bool{}
	for form, body := range forms {
		if h := oneHop(t, body); h.TLS.ECHConfigList != echList || !h.TLS.Enabled {
			t.Errorf("%s: tls = %+v", form, h.TLS)
		}
		strong[identityOf(t, body).Strong] = true
	}
	if len(strong) != 1 {
		t.Errorf("the forms of one server have %d strong identities, want 1", len(strong))
	}
	if h := oneHop(t, "hy2://pw@hy.example.net?sni=hy.example.net&ech="+q+"#x"); h.TLS.ECHConfigList != echList {
		t.Errorf("hysteria2: tls = %+v", h.TLS)
	}
	if h := pastedHop(t, vlessLink("security=tls&ech="+url.QueryEscape("example.com+https://1.1.1.1/dns-query"))); h.TLS.ECHConfigList != "example.com+https://1.1.1.1/dns-query" {
		t.Errorf("a resolver: tls = %+v", h.TLS)
	}
	for name, body := range map[string]string{"clash off": clash(`{enable: false, config: ` + echList + `}`), "sing-box off": singBox(`{"enabled":false,"config":5}`)} {
		if h := oneHop(t, body); h.TLS.ECHConfigList != "" {
			t.Errorf("%s: tls = %+v", name, h.TLS)
		}
	}
	// Xray reads tlsSettings under TLS alone.
	if h := oneHop(t, xrayVLESS(`"security":"none","tlsSettings":{"echConfigList":"`+echList+`"}`)); h.TLS.ECHConfigList != "" {
		t.Errorf("no TLS: tls = %+v", h.TLS)
	}
	refuses(t, "a raw plus", vlessLink("security=tls&ech="+echList), CodeMalformedEntry, "echConfigList")
	refuses(t, "over the length", vlessLink("security=tls&ech="+strings.Repeat("A", 4097)), CodeMalformedEntry, "echConfigList")
	refuses(t, "under Reality", vlessLink("security=reality&pbk="+realityKey+"&sni=s&ech="+q), CodeUnsupportedOption, "echConfigList")
	refuses(t, "without TLS", vlessLink("ech="+q), CodeUnsupportedOption, "echConfigList")
	refuses(t, "clash that asks a resolver", clash(`{enable: true}`), CodeUnsupportedOption, "ech-opts")
	refuses(t, "sing-box that asks a resolver", singBox(`{"enabled":true}`), CodeUnsupportedOption, "ech")
	refuses(t, "sing-box that names a file", singBox(`{"enabled":true,"config_path":"/ech.pem"}`), CodeUnsupportedOption, "ech")
	refuses(t, "sing-box with no text", singBox(`{"enabled":true,"config":5}`), CodeUnsupportedOption, "ech")
}

func TestParseVLESSEncryption(t *testing.T) {
	xray := `{"outbounds":[{"tag":"x","protocol":"vless","settings":{"vnext":[{"address":"a.example.net","port":443,"users":[{"id":"` + linkUUID +
		`","flow":"xtls-rprx-vision","encryption":"` + vlessEncrypted + `"}]}]},"streamSettings":{"network":"xhttp","xhttpSettings":{"path":"/x"}}}]}`
	forms := map[string]string{
		"link": vlessLink("type=xhttp&path=%2Fx&flow=xtls-rprx-vision&encryption=" + vlessEncrypted),
		"xray": xray,
		"clash": "proxies:\n- {name: x, type: vless, server: a.example.net, port: 443, uuid: " + linkUUID + ", flow: xtls-rprx-vision, encryption: " + vlessEncrypted +
			", network: xhttp, xhttp-opts: {path: /x}}\n",
	}
	strong := map[domain.Digest]bool{}
	for form, body := range forms {
		if h := oneHop(t, body); h.Protocol.VLESSEncryption().Reveal() != vlessEncrypted {
			t.Errorf("%s: encryption = %q", form, h.Protocol.VLESSEncryption().Reveal())
		}
		strong[identityOf(t, body).Strong] = true
	}
	if len(strong) != 1 {
		t.Errorf("the forms of one server have %d strong identities, want 1", len(strong))
	}
	if h := oneHop(t, vlessLink("security=tls&encryption=NONE")); !h.Protocol.VLESSEncryption().IsZero() {
		t.Error("none is an encryption")
	}
	for name, v := range map[string]string{"another scheme": "aes-128-gcm", "no key": "mlkem768x25519plus.native.0rtt.100-111-1111", "a bad key": vlessEncrypted + "A"} {
		refuses(t, name, vlessLink("security=tls&encryption="+v), CodeUnsupportedOption, "encryption")
	}
	refuses(t, "vision over xhttp without it", vlessLink("type=xhttp&flow=xtls-rprx-vision&security=tls"), CodeInvalidServer, "")
}

// Every new option tells servers apart, and a key its provider rotates leaves the endpoint's identity alone.
// Pasted: a feed may not carry header-custom or a short ECH value.
func TestEvasionOptionsAreIdentity(t *testing.T) {
	tcp := func(settings string) string {
		return vlessLink("security=tls&sni=s&fm=" + url.QueryEscape(`{"tcp":[`+settings+`]}`))
	}
	custom := func(list string, item string) string {
		return tcp(`{"type":"header-custom","settings":{"` + list + `":[[` + item + `]]}}`)
	}
	quic := func(params string) string {
		return "hy2://pw@hy.example.net?sni=s&fm=" + url.QueryEscape(`{"quicParams":{`+params+`}}`) + "#x"
	}
	udp := func(masks string) string {
		return "hy2://pw@hy.example.net?sni=s&fm=" + url.QueryEscape(`{"udp":[`+masks+`]}`) + "#x"
	}
	xhttp := func(extra string) string {
		return vlessLink("type=xhttp&path=%2Fx&security=tls&sni=s&extra=" + url.QueryEscape(extra))
	}
	bodies := []string{
		vlessLink("security=tls&sni=s"),
		tcp(`{"type":"fragment","settings":{"length":"5"}}`), tcp(`{"type":"fragment","settings":{"length":"6"}}`),
		tcp(`{"type":"fragment","settings":{"packets":"tlshello","length":"5"}}`), tcp(`{"type":"fragment","settings":{"length":"5","delay":"6"}}`),
		tcp(`{"type":"fragment","settings":{"length":"5","maxSplit":"6"}}`), tcp(`{"type":"fragment","settings":{"lengths":["5"]}}`),
		tcp(`{"type":"fragment","settings":{"length":"5","delays":["5"]}}`),
		tcp(`{"type":"fragment","settings":{"length":"5"}},{"type":"fragment","settings":{"length":"5"}}`),
		custom("clients", `{"rand":1}`), custom("servers", `{"rand":1}`), custom("errors", `{"rand":1}`), custom("clients", `{"rand":2}`),
		custom("clients", `{"rand":1,"randRange":"0-9"}`), custom("clients", `{"rand":1,"delay":1}`), custom("clients", `{"rand":1,"capture":"a"}`),
		custom("clients", `{"reuse":"a"}`), custom("clients", `{"packet":[1]}`), custom("clients", `{"rand":1},{"rand":1}`), custom("clients", `{"rand":1}],[{"rand":1}`),
		"hy2://pw@hy.example.net?sni=s#x",
		quic(`"congestion":"bbr"`), quic(`"bbrProfile":"standard"`), quic(`"brutalUp":"1g"`), quic(`"brutalDown":"1g"`), quic(`"brutalDisableLossCompensation":true`),
		quic(`"initStreamReceiveWindow":20000`), quic(`"maxStreamReceiveWindow":20000`), quic(`"initConnectionReceiveWindow":20000`), quic(`"maxConnectionReceiveWindow":20000`),
		quic(`"maxIdleTimeout":10`), quic(`"keepAlivePeriod":10`), quic(`"disablePathMTUDiscovery":true`), quic(`"disableChromeParrot":true`), quic(`"disableGSO":true`),
		quic(`"disableStatelessReset":true`), quic(`"maxIncomingStreams":10`),
		vlessLink("security=reality&sni=s&pbk=" + realityKey), vlessLink("security=reality&sni=s&pbk=" + realityKey + "&pqv=" + mldsaKey),
		vlessLink("security=tls&sni=s&ech=AEX"), vlessLink("security=tls&sni=s&encryption=" + vlessEncrypted),
		tcp(`{"type":"sudoku","settings":{"password":"pass1"}}`), tcp(`{"type":"xmc","settings":{"password":"pass1"}}`),
		tcp(`{"type":"sudoku","settings":{"password":"pass1","paddingMin":1}}`),
		udp(`{"type":"salamander","settings":{"password":"pass1"}}`), udp(`{"type":"sudoku","settings":{"password":"pass1"}}`),
		udp(`{"type":"salamander","settings":{"password":"pass1","packetSize":1200}}`),
		udp(`{"type":"noise","settings":{"noise":[{"rand":"10-20"}]}}`), udp(`{"type":"noise","settings":{"noise":[{"rand":"10-21"}]}}`),
		udp(`{"type":"udphop","settings":{"remotePorts":"20000-30000","interval":30}}`), udp(`{"type":"udphop","settings":{"remotePorts":"20000-30001","interval":30}}`),
		udp(`{"type":"salamander","settings":{"password":"pass1"}},{"type":"salamander","settings":{"password":"pass1"}}`),
		xhttp(`{}`), xhttp(`{"xPaddingBytes":"100-1000"}`), xhttp(`{"xPaddingBytes":"100-1001"}`), xhttp(`{"noGRPCHeader":true}`),
	}
	strong, endpoint := map[domain.Digest]string{}, map[domain.Digest]string{}
	for _, body := range bodies {
		id := pastedIdentityOf(t, body)
		if other, ok := strong[id.Strong]; ok {
			t.Errorf("one strong identity for\n%s\n%s", other, body)
		}
		if other, ok := endpoint[id.Endpoint]; ok {
			t.Errorf("one endpoint identity for\n%s\n%s", other, body)
		}
		strong[id.Strong], endpoint[id.Endpoint] = body, body
	}
	for name, pair := range map[string][2]string{
		"ech":        {vlessLink("security=tls&sni=s&ech=AEX"), vlessLink("security=tls&sni=s&ech=AEY")},
		"encryption": {vlessLink("security=tls&sni=s&encryption=" + vlessEncrypted), vlessLink("security=tls&sni=s&encryption=" + strings.Replace(vlessEncrypted, "CQ", "Cg", 1))},
		"salamander": {udp(`{"type":"salamander","settings":{"password":"pass1"}}`), udp(`{"type":"salamander","settings":{"password":"pass2"}}`)},
		"obfs":       {"hy2://pw@hy.example.net?sni=s&obfs=salamander&obfs-password=pass1#x", "hy2://pw@hy.example.net?sni=s&obfs=salamander&obfs-password=pass2#x"},
		"sudoku":     {tcp(`{"type":"sudoku","settings":{"password":"pass1"}}`), tcp(`{"type":"sudoku","settings":{"password":"pass2"}}`)},
		"xmc":        {tcp(`{"type":"xmc","settings":{"password":"pass1"}}`), tcp(`{"type":"xmc","settings":{"password":"pass2"}}`)},
	} {
		a, b := pastedIdentityOf(t, pair[0]), pastedIdentityOf(t, pair[1])
		if a.Strong == b.Strong || a.Endpoint != b.Endpoint {
			t.Errorf("%s: a rotated key is a new revision of one endpoint, got strong same %v, endpoint same %v", name, a.Strong == b.Strong, a.Endpoint == b.Endpoint)
		}
	}
}

// A stored server's digest is its reference. Schema 21 installs clean, so these are the digests it
// stores; a change to them is a change of schema.
func TestIdentityWithoutEvasionOptionsIsUnchanged(t *testing.T) {
	for _, c := range []struct{ body, strong, endpoint string }{
		{"vless://" + linkUUID + "@de1.example.net:443?type=tcp&security=reality&sni=www.example.com&pbk=" + realityKey + "&sid=6ba85179e30d4fc2&fp=chrome&flow=xtls-rprx-vision#DE",
			"71fb497d76c3c630b992cbaa35caa9c80371333cac0a69993232421007a4aa12", "68a7dd2c58c30da5192ec315f875816ff189750815d740b6ad934c64bfc4c6ce"},
		{"trojan://pw@a.example.net:443?type=ws&path=%2Fws&host=cdn.example.net&sni=a.example.net&alpn=h2#T",
			"ecc28b673f34bcb1b26b3068c014289042833c35d3d63cc6f6c649abe8c6e86b", "7cfbfdf891dd61b7ec97f05466cd25e3a2f1a789db8eef6df4a7871b40a5036f"},
		{hysteria2Forms["link"],
			"4baa7829765932fa0f133110632935fc8496557d7cf55576f182ec0db0ce9c28", "2fe2f6c277a1ed299342160189740f427a125019d38bd6a0d953e1d608da792a"},
	} {
		id := identityOf(t, c.body)
		if hex.EncodeToString(id.Strong[:]) != c.strong || hex.EncodeToString(id.Endpoint[:]) != c.endpoint {
			t.Errorf("%s: strong %x endpoint %x, want the digests of the build before", c.body, id.Strong, id.Endpoint)
		}
	}
}

// A panel's [Обход] servers: Xray configs over tcp+tls and ws+tls, each fragmenting its TLS hello with
// an interval the core reads no more. As a feed, both are kept, the interval dropped.
func TestParseALastdepFeed(t *testing.T) {
	config := func(remark, stream string) string {
		return `{"remarks":"` + remark + `","outbounds":[{"tag":"proxy","protocol":"vless","settings":{"vnext":[{"address":"a.example.net","port":443,
			"users":[{"id":"` + linkUUID + `","encryption":"none"}]}]},"streamSettings":{` + stream + `,"security":"tls","tlsSettings":{"serverName":"a.example.net","fingerprint":"chrome"},
			"finalmask":{"tcp":[{"type":"fragment","settings":{"packets":"tlshello","length":"100-200","interval":"10-20"}}]}}},
			{"tag":"direct","protocol":"freedom"},{"tag":"block","protocol":"blackhole"}],"routing":{"rules":[{"outboundTag":"direct","ip":["geoip:private"]}]}}`
	}
	doc, err := Parse([]byte(`[`+config("[Обход] TCP", `"network":"tcp"`)+`,`+config("[Обход] WS", `"network":"ws","wsSettings":{"path":"/ws","host":"a.example.net"}`)+`]`), Detect, Limits{})
	if err != nil || len(doc.Diagnostics()) > 0 || len(doc.Entries()) != 2 {
		t.Fatalf("err = %v, diagnostics = %+v, %d servers", err, doc.Diagnostics(), len(doc.Entries()))
	}
	for _, e := range doc.Entries() {
		_, hops := e.Server.Closure()
		if got := settingsOf(hops[0].Transport.FinalMask.TCP); !slices.Equal(got, []string{`fragment {"length":"100-200","packets":"tlshello"}`}) {
			t.Errorf("%s: masks %v", e.Label, got)
		}
	}
}
