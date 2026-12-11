package catalogue

// B13: a feed's server may not dial a non-public address, a socket path, or the env, nor send
// header-custom bytes, nor fetch its ECH config from a resolver (C12 layer 2, C13). Each hop of the
// closure is checked, a refusal skips that server alone, and pasted text keeps all of it.

import (
	"errors"
	"fmt"
	"net/url"
	"slices"
	"strings"
	"testing"

	"sidegate/internal/domain"
)

const b13Good = `{"tag":"good","protocol":"vless","settings":{"address":"a.example.net","port":443,"id":"` + linkUUID + `"}}`

// b13Feed is an Xray feed of a good server first and then the given outbounds.
func b13Feed(outbounds ...string) string {
	return `{"outbounds":[` + strings.Join(append([]string{b13Good}, outbounds...), ",") + `]}`
}

func b13At(host string) string {
	return fmt.Sprintf(`{"tag":"bad","protocol":"vless","settings":{"address":%q,"port":443,"id":%q}}`, host, linkUUID)
}

func b13Stream(stream string) string {
	return `{"tag":"bad","protocol":"vless","settings":{"address":"b.example.net","port":443,"id":"` + linkUUID + `"},"streamSettings":{` + stream + `}}`
}

const b13CustomHeader = `"finalmask":{"tcp":[{"type":"header-custom","settings":{"clients":[[{"type":"base64","packet":"UFJJICogSFRUUC8yLjANCg0KU00NCg0K"}]]}}]}`

func b13ECH(ech string) string {
	return b13Stream(fmt.Sprintf(`"security":"tls","tlsSettings":{"serverName":"b.example.net","echConfigList":%q}`, ech))
}

// b13Refused checks a feed keeps the good server and refuses the one after it for field.
func b13Refused(t *testing.T, name, body, field string) {
	t.Helper()
	doc, err := Parse([]byte(body), Detect, Limits{})
	if err != nil {
		t.Errorf("%s: err = %v, want the bad server skipped beside the good one", name, err)
		return
	}
	if entries := doc.Entries(); len(entries) != 1 {
		t.Errorf("%s: %d entries, want the good one alone", name, len(entries))
	}
	if want := []Diagnostic{diag(1, CodeUnsupportedOption, field)}; !slices.Equal(doc.Diagnostics(), want) {
		t.Errorf("%s: diagnostics = %+v, want %+v", name, doc.Diagnostics(), want)
	}
	refused := func(s domain.Skip) bool {
		return s.Reason == domain.SkipRefused && s.Code == string(CodeUnsupportedOption) && s.Field == field
	}
	if !slices.ContainsFunc(doc.configs, func(c config) bool { return slices.ContainsFunc(c.skipped, refused) }) {
		t.Errorf("%s: no config lists the server refused for %s", name, field)
	}
}

// b13Kept checks text parses with both servers and no diagnostic, as a feed when feed is set and
// as a paste otherwise.
func b13Kept(t *testing.T, name, body string, feed bool) {
	t.Helper()
	var doc Document
	var err error
	if feed {
		doc, err = Parse([]byte(body), Detect, Limits{})
	} else {
		doc, err = ParsePasted(body, Limits{})
	}
	if err != nil || len(doc.Entries()) != 2 || len(doc.Diagnostics()) != 0 {
		t.Errorf("%s (feed %v): err = %v, %d entries, diagnostics = %+v, want both servers", name, feed, err, len(doc.Entries()), doc.Diagnostics())
	}
}

var b13NonPublic = []string{
	"127.0.0.1", "127.255.255.254", " 127.0.0.1 ", "10.0.0.1", "172.16.5.4", "172.31.255.255", "192.168.1.1",
	"100.64.0.1", "100.127.255.254", "169.254.169.254", "0.1.2.3", "192.0.0.8", "198.18.0.1", "198.19.255.1",
	"224.0.0.1", "239.255.255.250", "240.0.0.1", "255.255.255.255",
	"::1", "[::1]", " [::1] ", "fe80::1", "fe80::1%eth0", "[fe80::1%25eth0]", "fc00::1", "fd12:3456::1", "ff02::1",
	"::ffff:127.0.0.1", "::ffff:192.168.1.1", "[::ffff:7f00:1]", "::ffff:10.1.2.3", "::127.0.0.1", "64:ff9b::7f00:1",
	"2002:7f00:1::1", "2002:c0a8:101::1",
	"localhost", "LOCALHOST.", "api.localhost",
	"/run/sidegate/xray.sock", " /tmp/x", "@xray-api", "env:HOME",
	// Empty once trimmed: Xray dials ":port", the gateway itself.
	" ", "\t", "[]", "[ ]",
	// A zone of spaces, or brackets inside brackets, reach the dialer as a loopback or LAN literal.
	" [::ffff:127.0.0.1% ] ", "[[::ffff:127.0.0.1% ]]", " [::1% ] ", "[[::1% ]]", " [::ffff:192.168.1.1% ] ", " [fc00::1% ] ",
	"[::1%]", "[[1.1.1.1]]", "b.example\t.net", "b.example .net",
	// Numbers a resolver reading addresses as inet_aton does takes for 127.0.0.1.
	"2130706433", "0x7f000001", "127.1", "0177.0.0.1", "0x7f.0.0.1", "127.0.0.1.", "a.0x7f",
}

// b13Public routes out the WAN, documentation space among it.
var b13Public = []string{"1.1.1.1", "8.8.8.8", "100.128.0.1", "172.32.0.1", "192.0.2.1", "198.51.100.7", "203.0.113.9",
	"[2606:4700:4700::1111]", " [2606:4700::1] ", "1.1.1.1 ", "2a00:1450:4001::64", "2001:db8::1", "2002:101:101::1", "b.example.net",
	"localhost.example.net", "1.example.net", "0x7f.example.net", "xn--80ak6aa92e.com", "abc.0xg"}

// TestB13FeedRefusesNonPublicAddresses is C12: a hostile feed's server at the core's own API, or a
// LAN host, must not be dialed by the root core when it probes the server.
func TestB13FeedRefusesNonPublicAddresses(t *testing.T) {
	for _, host := range b13NonPublic {
		body := b13Feed(b13At(host))
		b13Refused(t, host, body, "address")
		b13Kept(t, host, body, false)
	}
	for _, host := range b13Public {
		b13Kept(t, host, b13Feed(b13At(host)), true)
	}
}

// TestB13FeedRefusesEveryHop checks the hops a server dials through, not its outer hop alone.
func TestB13FeedRefusesEveryHop(t *testing.T) {
	via := func(stream string) string {
		return `{"tag":"bad","protocol":"vless","settings":{"address":"b.example.net","port":443,"id":"` + linkUUID + `"},
			"streamSettings":{"sockopt":{"dialerProxy":"relay"}}},
			{"tag":"relay","protocol":"trojan","settings":{"address":"relay.example.net","port":443,"password":"pw"},
			"streamSettings":{"sockopt":{"dialerProxy":"inner"}}},
			{"tag":"inner","protocol":"trojan","settings":` + stream
	}
	cases := []struct{ name, inner, field string }{
		{"loopback inner hop", `{"address":"127.0.0.1","port":10085,"password":"pw"}}`, "address"},
		{"mapped inner hop", `{"address":"::ffff:192.168.1.1","port":443,"password":"pw"}}`, "address"},
		{"socket inner hop", `{"address":"@xray","port":443,"password":"pw"}}`, "address"},
		{"header-custom inner hop", `{"address":"c.example.net","port":443,"password":"pw"},"streamSettings":{` + b13CustomHeader + `}}`, "finalmask.header-custom"},
		{"resolver ECH inner hop", `{"address":"c.example.net","port":443,"password":"pw"},"streamSettings":{"security":"tls","tlsSettings":{"serverName":"c.example.net","echConfigList":"udp://10.0.0.1:53"}}}`, "echConfigList"},
	}
	for _, c := range cases {
		body := b13Feed(via(c.inner))
		b13Refused(t, c.name, body, c.field)
		b13Kept(t, c.name, body, false)
	}
	b13Kept(t, "public chain", b13Feed(via(`{"address":"c.example.net","port":443,"password":"pw"}}`)), true)
}

// TestB13FeedRefusesHeaderCustom is C12: header-custom puts raw bytes on the wire before the stream.
func TestB13FeedRefusesHeaderCustom(t *testing.T) {
	body := b13Feed(b13Stream(b13CustomHeader))
	b13Refused(t, "header-custom", body, "finalmask.header-custom")
	b13Kept(t, "header-custom", body, false)
	b13Kept(t, "fragment", b13Feed(b13Stream(`"finalmask":{"tcp":[{"type":"fragment","settings":{"length":"100-200"}}]}`)), true)
	udp := b13Feed(b13Stream(`"network":"xhttp","finalmask":{"udp":[{"type":"header-custom","settings":{"client":[{"type":"str","packet":"x"}]}}]}`))
	b13Refused(t, "header-custom on UDP", udp, "finalmask.header-custom")
	b13Kept(t, "header-custom on UDP", udp, false)
	for _, mask := range []string{`{"type":"sudoku","settings":{"password":"p"}}`, `{"type":"xmc","settings":{"password":"p"}}`} {
		b13Kept(t, mask, b13Feed(b13Stream(`"finalmask":{"tcp":[`+mask+`]}`)), true)
	}
	for _, mask := range []string{`{"type":"salamander","settings":{"password":"obfs"}}`, `{"type":"noise","settings":{"noise":[{"rand":10}]}}`, `{"type":"sudoku","settings":{}}`} {
		b13Kept(t, mask, b13Feed(b13Stream(`"network":"xhttp","finalmask":{"udp":[`+mask+`]}`)), true)
	}
}

// A feed's udphop sends the stream to the addresses it lists in place of the server's, so each must be on
// the internet, as the server's own address must.
func TestB13FeedRefusesAPrivateUDPHop(t *testing.T) {
	hop := func(ips string) string {
		return b13Feed(b13Stream(`"network":"xhttp","finalmask":{"udp":[{"type":"udphop","settings":{"remotePorts":"20000-30000","remoteIPs":` + ips + `}}]}`))
	}
	for _, ips := range []string{`["127.0.0.1"]`, `["203.0.113.7","10.0.0.0/8"]`, `["0.0.0.0/0"]`, `["::1"]`, `["fd00::/8"]`, `["2000::/2"]`,
		`["2002::/16"]`, `["fe80::1%eth0"]`, `["::ffff:192.168.1.1"]`, `["gateway.lan"]`} {
		b13Refused(t, ips, hop(ips), "finalmask.udphop")
		b13Kept(t, ips, hop(ips), false)
	}
	for _, ips := range []string{`[]`, `["203.0.113.7"]`, `["203.0.113.0/24","2001:db8::/32"]`, `["2002:cb00:7107::1"]`} {
		b13Kept(t, ips, hop(ips), true)
	}
}

// TestB13FeedRefusesResolverECH is C13: a feed's ECH config is a static base64 ECHConfigList, never a
// resolver the core would query.
func TestB13FeedRefusesResolverECH(t *testing.T) {
	for _, ech := range []string{
		"https://1.1.1.1/dns-query", "https://127.0.0.1:8443/dns-query", "b.example.net+https://10.0.0.1/dns-query",
		"udp://10.0.0.1:53", "udp://127.0.0.1:10085", "h2c://127.0.0.1:10085/xray.app.router.command.RoutingService/x",
		"tcp://127.0.0.1:10085", "dns://192.168.1.1", "quic+local://1.1.1.1", "1.1.1.1:53", "AEX+DQBB/zAAIA", "not-base64!",
	} {
		body := b13Feed(b13ECH(ech))
		b13Refused(t, ech, body, "echConfigList")
		b13Kept(t, ech, body, false)
	}
	b13Kept(t, "static", b13Feed(b13ECH(echList)), true)
}

// TestB13FeedScopeAcrossFormats checks share links and Clash, which build hops apart from Xray JSON.
func TestB13FeedScopeAcrossFormats(t *testing.T) {
	links := "vless://" + linkUUID + "@a.example.net:443?security=tls#good\n" +
		"vless://" + linkUUID + "@[::ffff:127.0.0.1]:10085?security=tls#bad\n"
	doc, err := Parse([]byte(links), Detect, Limits{})
	if err != nil || len(doc.Entries()) != 1 || !slices.Equal(doc.Diagnostics(), []Diagnostic{diag(1, CodeUnsupportedOption, "address")}) {
		t.Errorf("links: err = %v, %d entries, diagnostics = %+v", err, len(doc.Entries()), doc.Diagnostics())
	}
	echLink := "vless://" + linkUUID + "@a.example.net:443?security=tls#good\n" +
		"vless://" + linkUUID + "@b.example.net:443?security=tls&sni=b.example.net&ech=" + url.QueryEscape("b.example.net+https://10.0.0.1/dns-query") + "#bad\n"
	doc, err = Parse([]byte(echLink), Detect, Limits{})
	if err != nil || len(doc.Entries()) != 1 || !slices.Equal(doc.Diagnostics(), []Diagnostic{diag(1, CodeUnsupportedOption, "echConfigList")}) {
		t.Errorf("ech link: err = %v, %d entries, diagnostics = %+v", err, len(doc.Entries()), doc.Diagnostics())
	}
	clash := "proxies:\n" +
		"- {name: good, type: trojan, server: a.example.net, port: 443, password: pw}\n" +
		"- {name: bad, type: trojan, server: 192.168.1.1, port: 443, password: pw}\n"
	doc, err = Parse([]byte(clash), Detect, Limits{})
	if err != nil || len(doc.Entries()) != 1 || !slices.Equal(doc.Diagnostics(), []Diagnostic{diag(1, CodeUnsupportedOption, "address")}) {
		t.Errorf("clash: err = %v, %d entries, diagnostics = %+v", err, len(doc.Entries()), doc.Diagnostics())
	}
	for name, body := range map[string]string{"links": links, "ech link": echLink, "clash": clash} {
		if doc, err := ParsePasted(body, Limits{}); err != nil || len(doc.Entries()) != 2 {
			t.Errorf("pasted %s: err = %v, %d entries", name, err, len(doc.Entries()))
		}
	}
}

// TestB13FeedOfOnlyRefusedServers is a feed whose every server is refused: no usable entries, with a
// reason for each, never a malformed document.
func TestB13FeedOfOnlyRefusedServers(t *testing.T) {
	body := `{"outbounds":[` + b13At("127.0.0.1") + `]}`
	doc, err := Parse([]byte(body), Detect, Limits{})
	if !errors.Is(err, ErrNoUsableEntries) || !slices.Equal(doc.Diagnostics(), []Diagnostic{diag(0, CodeUnsupportedOption, "address")}) {
		t.Errorf("err = %v, diagnostics = %+v", err, doc.Diagnostics())
	}
}
