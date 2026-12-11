package catalogue

import (
	"encoding/json"
	"net/url"
	"testing"

	sgruntime "sidegate/internal/runtime"
)

// A server's own text, as a source's editor shows it, reads back as the same server: its masks, quic
// parameters and XHTTP extra as they were given, even past the bounds the core runs them within.
func TestAServersTextReadsBackAsItself(t *testing.T) {
	fm := func(finalmask string) string { return "&fm=" + url.QueryEscape(finalmask) }
	for name, body := range map[string]string{
		"fragment": vlessLink("security=tls&sni=s" + fm(`{"tcp":[{"type":"fragment","settings":{"packets":"tlshello","length":"100-200","delay":"100000-200000","maxSplit":"3"}}]}`)),
		"header-custom": vlessLink("security=tls&sni=s" + fm(`{"tcp":[{"type":"header-custom","settings":{"clients":[[{"packet":[1,2,3],"delay":99999},{"rand":16,"randRange":"48-57"}]],
			"servers":[[{"rand":4,"capture":"n"},{"reuse":"n"}]]}}]}`)),
		"sudoku and xmc": vlessLink("security=tls&sni=s" + fm(`{"tcp":[{"type":"sudoku","settings":{"password":"sudoku1","paddingMin":2}},{"type":"xmc","settings":{"password":"xmc-pass"}}]}`)),
		"hysteria": "hy2://pw@hy.example.net:8443?sni=s&alpn=h3&obfs=salamander&obfs-password=hy-obfs" + fm(`{"udp":[
			{"type":"noise","settings":{"noise":[{"rand":"10000-20000","delay":"90000"}]}},{"type":"udphop","settings":{"remotePorts":"20000-30000","interval":"5-10"}}],
			"quicParams":{"congestion":"bbr","maxIncomingStreams":100000,"maxStreamReceiveWindow":1099511627776}}`) + "#x",
		"xhttp": vlessLink("type=xhttp&path=%2Fx&host=h.example&mode=packet-up&security=tls&sni=s&extra=" +
			url.QueryEscape(`{"headers":{"X-A":"1"},"xPaddingBytes":"100-1000000","scMaxEachPostBytes":"1-99999999","xmux":{"maxConcurrency":"16-32"},"sessionIDLength":"1-100000"}`)),
	} {
		doc, err := ParsePasted(body, DefaultLimits())
		if err != nil || len(doc.Entries()) != 1 || len(doc.Diagnostics()) > 0 {
			t.Fatalf("%s: err = %v, diagnostics = %+v", name, err, doc.Diagnostics())
		}
		given := doc.Entries()[0]
		outbounds, err := sgruntime.ServerOutbounds(given.Server)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		text, err := json.Marshal(map[string]any{"outbounds": outbounds})
		if err != nil {
			t.Fatal(err)
		}
		again, err := ParsePasted(string(text), DefaultLimits())
		if err != nil || len(again.Entries()) != 1 || len(again.Diagnostics()) > 0 {
			t.Fatalf("%s: text %s reads back as err = %v, diagnostics = %+v", name, text, err, again.Diagnostics())
		}
		if got := again.Entries()[0].Identity; got.Strong != given.Identity.Strong || got.Endpoint != given.Identity.Endpoint {
			t.Errorf("%s: text %s reads back as another server", name, text)
		}
	}
}
