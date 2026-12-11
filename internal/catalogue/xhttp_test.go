package catalogue

import (
	"encoding/base64"
	"maps"
	"net/url"
	"testing"

	"sidegate/internal/domain"
)

// An XHTTP server keeps what Xray's SplitHTTPConfig reads: its headers at the top of xhttpSettings,
// and its other fields as the canonical extra. An extra object replaces all of them but host, path
// and mode, as the core reads it.
func TestParseXHTTPExtra(t *testing.T) {
	xhttp := func(settings string) string {
		return xrayVLESS(`"network":"xhttp","security":"tls","tlsSettings":{"serverName":"s"},"xhttpSettings":` + settings)
	}
	for _, c := range []struct {
		name, body       string
		path, host, mode string
		headers          map[string]string
		extra            string
	}{
		{"top-level headers and fields", xhttp(`{"path":"/x","host":"h.example","mode":"packet-up","headers":{"X-A":"1"},"xPaddingBytes":"100-1000","noGRPCHeader":true}`),
			"/x", "h.example", "packet-up", map[string]string{"X-A": "1"}, `{"noGRPCHeader":true,"xPaddingBytes":"100-1000"}`},
		{"an extra replaces all but host, path and mode", xhttp(`{"path":"/x","host":"h.example","mode":"stream-one","headers":{"X-A":"1"},"xPaddingBytes":"1-2",
			"extra":{"path":"/other","host":"o.example","mode":"packet-up","headers":{"X-B":"2"},"noSSEHeader":true}}`),
			"/x", "h.example", "stream-one", map[string]string{"X-B": "2"}, `{"noSSEHeader":true}`},
		{"Xray's spelling, sorted, a range of one written as a number, an unknown key dropped",
			xhttp(`{"path":"/x","XPADDINGBYTES":"7-7","xmux":{"MAXCONCURRENCY":"16-32","hKeepAlivePeriod":30},"unknown":1,"uplinkChunkSize":4096}`),
			"/x", "", "", nil, `{"uplinkChunkSize":4096,"xPaddingBytes":7,"xmux":{"hKeepAlivePeriod":30,"maxConcurrency":"16-32"}}`},
		{"splithttpSettings when xhttpSettings is absent", xrayVLESS(`"network":"splithttp","security":"tls","tlsSettings":{"serverName":"s"},"splithttpSettings":{"path":"/s","scMaxBufferedPosts":30}`),
			"/s", "", "", nil, `{"scMaxBufferedPosts":30}`},
		{"a link's extra", vlessLink("type=xhttp&path=%2Fx&host=h.example&mode=auto&security=tls&sni=s&extra=" +
			url.QueryEscape(`{"path":"/no","headers":{"X-C":"3"},"xPaddingBytes":"100-1000","xmux":{"maxConnections":4}}`)),
			"/x", "h.example", "", map[string]string{"X-C": "3"}, `{"xPaddingBytes":"100-1000","xmux":{"maxConnections":4}}`},
	} {
		h := oneHop(t, c.body)
		tr := h.Transport
		if tr.Kind != domain.XHTTP || tr.Path != c.path || tr.Host != c.host || tr.Mode != c.mode || !maps.Equal(tr.Headers, c.headers) || tr.Extra.Reveal() != c.extra {
			t.Errorf("%s: path %q host %q mode %q headers %v extra %s", c.name, tr.Path, tr.Host, tr.Mode, tr.Headers, tr.Extra.Reveal())
		}
	}
	if a, b := identityOf(t, vlessLink("type=xhttp&path=%2Fx&security=tls&sni=s&extra="+url.QueryEscape(`{"XPaddingBytes":"100-1000"}`))),
		identityOf(t, xhttp(`{"path":"/x","xPaddingBytes":"100-1000"}`)); a.Strong != b.Strong {
		t.Error("one extra spelled two ways is two servers")
	}
}

// VMess AEAD is all the core speaks: a positive alterId, which only legacy MD5 auth read, is ignored
// in every format rather than refused.
func TestParseVMessIgnoresAlterID(t *testing.T) {
	const id = "c3c3c3c3-0000-4000-8000-000000000002"
	link := func(aid string) string {
		return "vmess://" + base64.StdEncoding.EncodeToString([]byte(`{"v":"2","ps":"l","add":"a.example.net","port":"443","id":"`+id+
			`","aid":"`+aid+`","scy":"auto","net":"ws","path":"/ws","host":"a.example.net","tls":"tls","sni":"a.example.net"}`))
	}
	xray := func(aid string) string {
		return `{"outbounds":[{"tag":"v","protocol":"vmess","settings":{"vnext":[{"address":"a.example.net","port":443,"users":[{"id":"` + id + `","security":"auto","alterId":` + aid + `}]}]},
			"streamSettings":{"network":"ws","security":"tls","wsSettings":{"path":"/ws","host":"a.example.net"},"tlsSettings":{"serverName":"a.example.net"}}}]}`
	}
	clash := func(aid string) string {
		return "proxies:\n  - name: v\n    type: vmess\n    server: a.example.net\n    port: 443\n    uuid: " + id + "\n    alterId: " + aid +
			"\n    cipher: auto\n    tls: true\n    servername: a.example.net\n    network: ws\n    ws-opts:\n      path: /ws\n      headers:\n        Host: a.example.net\n"
	}
	singBox := func(aid string) string {
		return `{"outbounds":[{"type":"vmess","tag":"v","server":"a.example.net","server_port":443,"uuid":"` + id + `","security":"auto","alter_id":` + aid + `,
			"tls":{"enabled":true,"server_name":"a.example.net"},"transport":{"type":"ws","path":"/ws","headers":{"Host":"a.example.net"}}}]}`
	}
	for name, form := range map[string]func(string) string{"link": link, "xray": xray, "clash": clash, "sing-box": singBox} {
		if a, b := identityOf(t, form("0")), identityOf(t, form("64")); a.Strong != b.Strong {
			t.Errorf("%s: alterId 64 is another server than alterId 0", name)
		}
	}
}
