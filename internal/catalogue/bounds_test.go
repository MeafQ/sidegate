package catalogue

import (
	"encoding/base64"
	"encoding/json"
	"maps"
	"net/url"
	"strings"
	"testing"

	"sidegate/internal/domain"
)

// An XHTTP post size whose low end is under 1, beside a high end set, passes the core's config test
// and panics it on the first dial, so it refuses the server in xhttpSettings, in their extra and in a
// link's extra alike.
func TestAnXHTTPPostSizeUnderOneIsRefused(t *testing.T) {
	xhttp := func(settings string) string {
		return xrayVLESS(`"network":"xhttp","security":"tls","tlsSettings":{"serverName":"s"},"xhttpSettings":` + settings)
	}
	for _, size := range []string{`"0-100"`, `"-5-100"`, `"-5"`, `"-10--1"`, `-1`, `"100-0"`} {
		post := `"scMaxEachPostBytes":` + size
		refuses(t, "settings "+size, xhttp(`{"mode":"packet-up","path":"/x",`+post+`}`), CodeUnsupportedOption, "extra")
		refuses(t, "extra "+size, xhttp(`{"mode":"packet-up","path":"/x","extra":{`+post+`}}`), CodeUnsupportedOption, "extra")
		refuses(t, "link "+size, vlessLink("type=xhttp&mode=packet-up&security=tls&sni=s&extra="+url.QueryEscape(`{`+post+`}`)), CodeUnsupportedOption, "extra")
	}
	for size, want := range map[string]string{`"1-100"`: `{"scMaxEachPostBytes":"1-100"}`, `"0"`: ``, `""`: ``, `null`: ``, `"-5-0"`: `{"scMaxEachPostBytes":"-5-0"}`} {
		if got := oneHop(t, xhttp(`{"path":"/x","scMaxEachPostBytes":`+size+`}`)).Transport.Extra.Reveal(); got != want {
			t.Errorf("%s: extra %s, want %s", size, got, want)
		}
	}
}

func udpHop(ports string) string {
	return `{"udp":[{"type":"udphop","settings":{"mode":"perconnremote","remotePorts":` + ports + `}}]}`
}

// The core holds each port of each range of a udphop's remotePorts, so a list of ranges it would
// expand past 65535 ports is refused, as is a port outside 1-65535 in either the string or the number
// form, and a range that runs backwards.
func TestAUDPHopPortListIsBounded(t *testing.T) {
	for _, ports := range []string{
		`"` + strings.Repeat("1-65535,", 999) + `1-65535"`, // 8 KB of text, 796 MB in the core.
		`"1-65535,1"`, `"30000-65535,1-30000"`, `"0"`, `"0-5"`, `"65536"`, `"1-65536"`, `"5-1"`, `"1 - 5"`, `"-5"`, `"5-"`,
		`"080"`, `"a"`, `"1-2-3"`, `"env:PORTS"`, `0`, `65536`, `4294967296`, `-1`, `1.5`, `true`, `[443]`,
	} {
		refuses(t, ports, xrayHysteria(udpHop(ports)), CodeUnsupportedOption, "finalmask.udphop")
	}
	for ports, want := range map[string]string{
		`"1-65535"`: `"1-65535"`, `"443, 8443-8445,"`: `"443, 8443-8445,"`, `"080-090"`: `"080-090"`, `20000`: `20000`,
		`"20000"`: `"20000"`, `65535`: `65535`, `""`: ``, `null`: ``,
	} {
		udp := oneHop(t, xrayHysteria(udpHop(ports))).Transport.FinalMask.UDP
		var s map[string]json.RawMessage
		if len(udp) != 1 || json.Unmarshal([]byte(udp[0].Settings.Reveal()), &s) != nil || string(s["remotePorts"]) != want {
			t.Errorf("%s: masks %v, want remotePorts %s", ports, settingsOf(udp), want)
		}
	}
}

// A feed's udphop may give its one port as a number, as it may as a string.
func TestAFeedUDPHopMayGiveItsPortAsANumber(t *testing.T) {
	for _, ports := range []string{`20000`, `"20000"`} {
		b13Kept(t, ports, b13Feed(b13Stream(`"network":"xhttp","finalmask":{"udp":[{"type":"udphop","settings":{"remotePorts":`+ports+`,"remoteIPs":["203.0.113.7"]}}]}`)), true)
	}
}

func noiseMask(items ...string) string {
	return `{"udp":[{"type":"noise","settings":{"noise":[` + strings.Join(items, ",") + `]}}]}`
}

// An exp noise packet's segments are each up to 65535 random bytes, which the core builds for every
// packet, so one is refused when its segments at their largest are over domain.MaxNoisePacket bytes,
// or the core would refuse it. A packet of any other type is bounded once decoded.
func TestANoisePacketIsBounded(t *testing.T) {
	exp := func(packet string) string { return `{"type":"exp","packet":` + packet + `}` }
	str := func(s string) string { return `"` + s + `"` }
	for name, item := range map[string]string{
		"6000 random segments":                   exp(str(strings.Repeat("<r 65535>", 6000))), // 393 MB a packet, 891 MB in the core.
		"one random segment over":                exp(`"<r 4097>"`),
		"segments over together":                 exp(`"<r 4000><rc 50-90><rd 7>"`),
		"a range over at its high end":           exp(`"<r 1-4097>"`),
		"nonces over":                            exp(str(strings.Repeat("<n>", 513))),
		"bytes over":                             exp(str("<b " + strings.Repeat("00", 4097) + ">")),
		"an exp in another case":                 `{"TYPE":"Exp","packet":"<r 65535><r 65535>"}`,
		"an unknown segment":                     exp(`"<x 5>"`),
		"a random segment with no size":          exp(`"<r>"`),
		"a range backwards":                      exp(`"<r 5-1>"`),
		"a negative size":                        exp(`"<r -1-5>"`),
		"a size over 65535":                      exp(`"<r 65536>"`),
		"text outside a segment":                 exp(`"junk<r 5>"`),
		"no segment":                             exp(`"  "`),
		"a null packet":                          exp(`null`),
		"no packet":                              `{"type":"exp"}`,
		"a packet that is no string":             exp(`[1,2]`),
		"a timestamp with an argument":           exp(`"<t 1>"`),
		"bytes that are no hex":                  exp(`"<b zz>"`),
		"no bytes":                               exp(`"<b>"`),
		"a string over":                          `{"type":"str","packet":"` + strings.Repeat("x", 4097) + `"}`,
		"hex over":                               `{"type":"hex","packet":"` + strings.Repeat("ab", 4097) + `"}`,
		"base64 over":                            `{"type":"base64","packet":"` + base64.StdEncoding.EncodeToString(make([]byte, 4097)) + `"}`,
		"bytes as base64 over, of the type none": `{"packet":"` + base64.StdEncoding.EncodeToString(make([]byte, 4097)) + `"}`,
		"a packet not its type":                  `{"type":"hex","packet":"xyz"}`,
	} {
		refuses(t, name, xrayHysteria(noiseMask(item)), CodeUnsupportedOption, "finalmask.noise")
	}
	for name, item := range map[string]string{
		"random bytes at the bound": exp(`"<r 4096>"`),
		"every segment":             exp(`" <b 0x0d 0a> <t><c> <n><rc 10-20><rd 5> < r 7 > "`),
		"nonces at the bound":       exp(str(strings.Repeat("<n>", 512))),
		"a string at the bound":     `{"type":"str","packet":"` + strings.Repeat("x", 4096) + `"}`,
	} {
		if udp := oneHop(t, xrayHysteria(noiseMask(item))).Transport.FinalMask.UDP; len(udp) != 1 {
			t.Errorf("%s: masks %v, want the noise", name, settingsOf(udp))
		}
	}
}

// A key said twice is read as encoding/json reads it into Xray's types: an object into the struct or
// map the first left, a list or a value whole, and null leaves a string as it was.
func TestARepeatedKeyIsReadAsTheCoreReadsIt(t *testing.T) {
	xhttp := func(settings string) domain.Transport {
		return oneHop(t, xrayVLESS(`"network":"xhttp","security":"tls","tlsSettings":{"serverName":"s"},"xhttpSettings":`+settings)).Transport
	}
	for name, c := range map[string]struct {
		settings, extra string
		headers         map[string]string
	}{
		"an object merged":           {`{"xmux":{"maxConcurrency":5},"xmux":{"maxConnections":3}}`, `{"xmux":{"maxConcurrency":5,"maxConnections":3}}`, nil},
		"an object merged in a case": {`{"xmux":{"maxConcurrency":5},"XMUX":{"MaxConcurrency":"6-7"}}`, `{"xmux":{"maxConcurrency":"6-7"}}`, nil},
		"a field set to zero after":  {`{"xmux":{"maxConcurrency":5,"maxConnections":3},"xmux":{"maxConcurrency":0}}`, `{"xmux":{"maxConnections":3}}`, nil},
		"an object kept under null":  {`{"xmux":{"maxConcurrency":5},"xmux":null}`, `{"xmux":{"maxConcurrency":5}}`, nil},
		"a map merged":               {`{"headers":{"X-A":"1"},"headers":{"X-B":"2","X-A":"3"}}`, ``, map[string]string{"X-A": "3", "X-B": "2"}},
		"a map dropped by null":      {`{"headers":{"X-A":"1"},"headers":null,"headers":{"X-B":"2"}}`, ``, map[string]string{"X-B": "2"}},
	} {
		if tr := xhttp(c.settings); tr.Extra.Reveal() != c.extra || !maps.Equal(tr.Headers, c.headers) {
			t.Errorf("%s: extra %s headers %v, want %s %v", name, tr.Extra.Reveal(), tr.Headers, c.extra, c.headers)
		}
	}
	if tr := xhttp(`{"path":"/a","path":null,"host":"h.example","HOST":null,"mode":"packet-up","mode":null}`); tr.Path != "/a" || tr.Host != "h.example" || tr.Mode != "packet-up" {
		t.Errorf("null after a string: path %q host %q mode %q, want the strings kept", tr.Path, tr.Host, tr.Mode)
	}
	for name, c := range map[string]struct{ finalmask, want string }{
		"a list replaced":         {`{"tcp":[{"type":"fragment","settings":{"lengths":[1,2],"lengths":[3]}}]}`, `{"lengths":[3]}`},
		"a null packet kept":      {noiseMask(`{"packet":null}`), `{"noise":[{"packet":null}]}`},
		"a packet null after one": {noiseMask(`{"type":"str","packet":"x","packet":null}`), `{"noise":[{"packet":null,"type":"str"}]}`},
		"a type kept under null":  {`{"udp":[{"type":"noise","type":null,"settings":{}}]}`, `{}`},
	} {
		f := oneHop(t, xrayVLESS(`"network":"xhttp","security":"tls","tlsSettings":{"serverName":"s"},"finalmask":`+c.finalmask)).Transport.FinalMask
		if got := settingsOf(append(f.TCP, f.UDP...)); len(got) != 1 || !strings.HasSuffix(got[0], " "+c.want) {
			t.Errorf("%s: settings %v, want %s", name, got, c.want)
		}
	}
}
