package domain

import (
	"crypto/mlkem"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"slices"
	"strings"
	"testing"
)

func mask(kind, settings string) Mask { return Mask{Type: kind, Settings: NewCanonical(settings)} }

var (
	fragment   = mask(MaskFragment, `{"length":5}`)
	salamander = mask(MaskSalamander, `{"password":"obfs"}`)
)

func TestAMaskPrintsNoPassword(t *testing.T) {
	m := mask(MaskSalamander, `{"password":"hunter22"}`)
	if got := fmt.Sprint(m, []Mask{m}, m.Settings); strings.Contains(got, "hunter22") {
		t.Errorf("printed %q", got)
	}
	if b, err := json.Marshal(m); err != nil || strings.Contains(string(b), "hunter22") {
		t.Errorf("marshalled %s, %v", b, err)
	}
	for _, c := range []struct {
		m    Mask
		want string
	}{
		{m, "hunter22"},
		{mask(MaskSudoku, `{"ascii":"prefer_entropy","password":"s"}`), "s"},
		{mask(MaskXMC, `{"password":"x","profiles":[]}`), "x"},
		{mask(MaskNoise, `{"password":"not one"}`), ""},
		{mask(MaskSalamander, `{}`), ""},
	} {
		if got := c.m.Password().Reveal(); got != c.want {
			t.Errorf("%s: password %q, want %q", c.m.Type, got, c.want)
		}
	}
}

func TestBandwidth(t *testing.T) {
	for s, want := range map[string]uint64{"1000000": 125000, "8b": 1, "8 bps": 1, "8k": 1024, "8kb": 1024, "8 kbps": 1024, "100 mbps": 100 << 20 / 8,
		"1.5g": 3 << 30 / 16, "1tbps": 1 << 40 / 8, "0": 0} {
		if got, ok := Bandwidth(s); !ok || got != want {
			t.Errorf("%q = %d %v, want %d", s, got, ok, want)
		}
	}
	for _, s := range []string{"", "mbps", "-1", "1 mb/s", "1 Mbps", "1.2.3", "1pbps", "1e9", "nan", "inf", "99999999999999999999 tbps", "1\nmbps", "1 mbps "} {
		if got, ok := Bandwidth(s); ok {
			t.Errorf("%q = %d, want it refused", s, got)
		}
	}
}

func TestVLESSEncryption(t *testing.T) {
	dk, err := mlkem.GenerateKey768()
	if err != nil {
		t.Fatal(err)
	}
	x25519 := base64.RawURLEncoding.EncodeToString(slices.Repeat([]byte{9}, 32))
	kem := base64.RawURLEncoding.EncodeToString(dk.EncapsulationKey().Bytes())
	const native = "mlkem768x25519plus.native.0rtt."
	vless, err := NewProtocol(VLESS, NewSecret(testUUID), "", "", "")
	if err != nil {
		t.Fatal(err)
	}
	for _, s := range []string{native + x25519, native + kem, native + x25519 + "." + kem, "mlkem768x25519plus.xorpub.1rtt." + x25519,
		"mlkem768x25519plus.random.1rtt.100-111-1111.75-0-111.50-0-3333." + kem} {
		p, err := vless.WithVLESSEncryption(s)
		if err != nil || p.VLESSEncryption().Reveal() != s {
			t.Errorf("%.60s: %q, %v", s, p.VLESSEncryption(), err)
		}
	}
	for _, s := range []string{"", "none", "None"} {
		p, err := vless.WithVLESSEncryption(s)
		if err != nil || p != vless {
			t.Errorf("%q is no encryption: %v", s, err)
		}
	}
	for name, s := range map[string]string{
		"another scheme":                     "aes-128-gcm",
		"no key part":                        "mlkem768x25519plus.native.0rtt",
		"padding and no key, a core panic":   native + "100-111-1111",
		"one short part and no key":          native + "abc",
		"another mode":                       "mlkem768x25519plus.plain.0rtt." + x25519,
		"another handshake":                  "mlkem768x25519plus.native.600s." + x25519,
		"another key length":                 native + x25519[:40],
		"a key that is not base64url":        native + strings.Repeat("+", 43),
		"padding after the key":              native + x25519 + ".100-111-1111",
		"padding of two numbers":             native + "100-111." + x25519,
		"padding that is no number":          native + "a-b-c." + x25519,
		"a first padding that may be absent": native + "50-111-1111." + x25519,
		"a short first padding":              native + "100-34-1111." + x25519,
		"padding over the limit":             native + "100-35-65554." + x25519,
		"a space":                            native + x25519 + " ",
		"a newline":                          native + x25519[:20] + "\n" + x25519[20:],
		"over the length":                    native + x25519 + "." + kem + "." + kem + "." + kem,
	} {
		if _, err := vless.WithVLESSEncryption(s); !errors.Is(err, ErrInvalidProtocol) {
			t.Errorf("%s: err = %v, want ErrInvalidProtocol", name, err)
		}
	}
	trojan, _ := NewProtocol(Trojan, NewSecret("pw"), "", "", "")
	if _, err := trojan.WithVLESSEncryption(native + x25519); !errors.Is(err, ErrInvalidProtocol) {
		t.Errorf("trojan took VLESS encryption: %v", err)
	}
	if p, err := trojan.WithVLESSEncryption("none"); err != nil || p != trojan {
		t.Errorf("trojan with none: %v", err)
	}
}

func TestNewServerHoldsEvasionOptionsToTheirHops(t *testing.T) {
	key := base64.RawURLEncoding.EncodeToString(make([]byte, 1952))
	reality := func(verify string) func(*Hop) {
		return func(h *Hop) { h.TLS.Reality = &Reality{PublicKey: "pk", MLDSA65Verify: verify} }
	}
	ech := func(v string) func(*Hop) { return func(h *Hop) { h.TLS.ECHConfigList = v } }
	masks := func(kind TransportKind, f FinalMask) func(*Hop) {
		return func(h *Hop) { h.Transport.Kind, h.Transport.FinalMask = kind, f }
	}
	tcp := func(kind TransportKind, m ...Mask) func(*Hop) { return masks(kind, FinalMask{TCP: m}) }
	udp := func(kind TransportKind, m ...Mask) func(*Hop) { return masks(kind, FinalMask{UDP: m}) }
	quic := func(kind TransportKind) func(*Hop) {
		return masks(kind, FinalMask{Quic: &QuicParams{Congestion: "bbr"}})
	}
	extra := func(kind TransportKind, x string) func(*Hop) {
		return func(h *Hop) { h.Transport.Kind, h.Transport.Extra = kind, NewCanonical(x) }
	}
	encrypted := func(kind TransportKind, tls bool) func(*Hop) {
		return func(h *Hop) {
			p, _ := NewProtocol(VLESS, NewSecret(testUUID), "", "", VisionFlow)
			p, err := p.WithVLESSEncryption("mlkem768x25519plus.native.0rtt." + base64.RawURLEncoding.EncodeToString(slices.Repeat([]byte{9}, 32)))
			if err != nil {
				t.Fatal(err)
			}
			h.Protocol, h.Transport.Kind = p, kind
			if !tls {
				h.TLS = TLS{}
			}
		}
	}
	for _, c := range []struct {
		name     string
		hysteria bool
		change   func(*Hop)
		ok       bool
	}{
		{"tcp masks on tcp", false, tcp(TCP, fragment), true},
		{"tcp masks on websocket", false, tcp(WebSocket, fragment), true},
		{"tcp masks on httpupgrade", false, tcp(HTTPUpgrade, fragment), true},
		{"tcp masks on grpc", false, tcp(GRPC, fragment), true},
		{"tcp masks on xhttp", false, tcp(XHTTP, fragment), true},
		{"tcp masks on hysteria", true, tcp(Hysteria, fragment), false},
		{"every tcp mask", false, tcp(TCP, fragment, mask(MaskHeaderCustom, `{}`), mask(MaskSudoku, `{}`), mask(MaskXMC, `{}`)), true},
		{"eight tcp masks", false, tcp(TCP, slices.Repeat([]Mask{fragment}, 8)...), true},
		{"nine tcp masks", false, tcp(TCP, slices.Repeat([]Mask{fragment}, 9)...), false},
		{"two xmc masks", false, tcp(TCP, mask(MaskXMC, `{}`), mask(MaskXMC, `{}`)), false},
		{"a udp mask on tcp", false, tcp(TCP, salamander), false},
		{"an unknown tcp mask", false, tcp(TCP, mask("filter", `{}`)), false},
		{"settings that are no object", false, tcp(TCP, mask(MaskFragment, `[]`)), false},
		{"settings that are no JSON", false, tcp(TCP, mask(MaskFragment, `{`)), false},
		{"no settings", false, tcp(TCP, mask(MaskFragment, ``)), false},
		{"udp masks on hysteria", true, udp(Hysteria, salamander, mask(MaskNoise, `{}`), mask(MaskUDPHop, `{}`), mask(MaskSudoku, `{}`), mask(MaskHeaderCustom, `{}`)), true},
		{"udp masks on xhttp", false, udp(XHTTP, salamander), true},
		{"udp masks on websocket", false, udp(WebSocket, salamander), false},
		{"udp masks on httpupgrade", false, udp(HTTPUpgrade, salamander), false},
		{"quic on httpupgrade", false, quic(HTTPUpgrade), false},
		{"a tcp mask among udp ones", true, udp(Hysteria, fragment), false},
		{"nine udp masks", true, udp(Hysteria, slices.Repeat([]Mask{salamander}, 9)...), false},
		{"quic on hysteria", true, quic(Hysteria), true},
		{"quic on xhttp", false, quic(XHTTP), true},
		{"quic on tcp", false, quic(TCP), false},
		{"extra on xhttp", false, extra(XHTTP, `{"noSSEHeader":true}`), true},
		{"extra on websocket", false, extra(WebSocket, `{"noSSEHeader":true}`), false},
		{"extra on httpupgrade", false, extra(HTTPUpgrade, `{"noSSEHeader":true}`), false},
		{"extra that is no object", false, extra(XHTTP, `"x"`), false},
		{"a post-quantum key", false, reality(key), true},
		{"a short post-quantum key", false, reality(base64.RawURLEncoding.EncodeToString(make([]byte, 1951))), false},
		{"a padded post-quantum key", false, reality(key + "="), false},
		{"a post-quantum key over lines", false, reality(key[:10] + "\n" + key[10:]), false},
		{"ech", false, ech("example.com+https://1.1.1.1/dns-query"), true},
		{"ech on hysteria", true, ech("AEX+DQBB"), true},
		{"ech at its limit", false, ech(strings.Repeat("A", 4096)), true},
		{"ech over its limit", false, ech(strings.Repeat("A", 4097)), false},
		{"ech with a space", false, ech("AEX DQBB"), false},
		{"ech outside ascii", false, ech("AEXé"), false},
		{"ech with a control character", false, ech("AEX\x7f"), false},
		{"ech without tls", false, func(h *Hop) { h.TLS = TLS{ECHConfigList: "AEX+DQBB"} }, false},
		{"ech under reality", false, func(h *Hop) { reality("")(h); ech("AEX+DQBB")(h) }, false},
		{"vision over encryption without tls", false, encrypted(TCP, false), true},
		{"vision over encryption on xhttp", false, encrypted(XHTTP, true), true},
	} {
		h := vlessHop(t, "a", "")
		if c.hysteria {
			h = hysteriaHop(t)
		}
		c.change(&h)
		if _, err := NewServer(h.ID, []Hop{h}); (err == nil) != c.ok {
			t.Errorf("%s: err = %v, want ok=%v", c.name, err, c.ok)
		}
	}
}

func TestAServerDetachesItsMasks(t *testing.T) {
	build := func() Hop {
		h := hysteriaHop(t)
		h.Transport.FinalMask = FinalMask{UDP: []Mask{salamander, mask(MaskNoise, `{}`)}, Quic: &QuicParams{Congestion: "bbr"}}
		return h
	}
	h := build()
	server, err := NewServer(h.ID, []Hop{h})
	if err != nil {
		t.Fatal(err)
	}
	spoil := func(h Hop) {
		h.Transport.FinalMask.UDP[0] = fragment
		h.Transport.FinalMask.Quic.Congestion = "reno"
	}
	spoil(h)
	_, hops := server.Closure()
	spoil(hops[0])
	if _, hops := server.Closure(); !reflect.DeepEqual(hops[0].Transport, build().Transport) {
		t.Errorf("a caller's write reached the server: %+v", hops[0].Transport)
	}
}

// HopPorts counts what Xray's PortList holds, and refuses a list the core would hold more ports of than
// MaxHopPorts, or a port outside 1-65535 in either form.
func TestHopPorts(t *testing.T) {
	for v, want := range map[any]int{
		json.Number("20000"): 1, json.Number("65535"): 1, "20000": 1, "1-65535": 65535, "443, 8443-8445,": 4,
		"080-090": 11, "": 0, " , ": 0, "30000-65535,1-29999": 65535,
	} {
		if got, ok := HopPorts(v); !ok || got != want {
			t.Errorf("%#v: %d %v, want %d", v, got, ok, want)
		}
	}
	for _, v := range []any{
		strings.Repeat("1-65535,", 999) + "1-65535", "1-65535,1", "30000-65535,1-30000", "0", "0-5", "65536", "1-65536",
		"5-1", "1 - 5", "-5", "5-", "080", "a", "1-2-3", "env:PORTS", "ENV:x", "4294967296-4294967297",
		json.Number("0"), json.Number("65536"), json.Number("4294967296"), json.Number("-1"), 443, nil,
	} {
		if got, ok := HopPorts(v); ok {
			t.Errorf("%#v: %d ports, want refused", v, got)
		}
	}
}

// NoiseExpSize is the most an exp noise packet builds, its segments read as Xray's parseNoiseExp reads
// them, and refuses one the core refuses.
func TestNoiseExpSize(t *testing.T) {
	for exp, want := range map[string]int{
		"<r 4096>": 4096, "<r 1-4097>": 4097, "<r 65535><r 65535>": 131070, strings.Repeat("<r 65535>", 6000): 6000 * 65535,
		" <b 0x0d 0a> <t><c> <n><rc 10-20><rd 5> < r 7 > ": 2 + 4 + 4 + 8 + 20 + 5 + 7, "<b 0X00>": 1, "<r +5>": 5, "<r 05>": 5,
	} {
		if got, ok := NoiseExpSize(exp); !ok || got != want {
			t.Errorf("%.40q: %d %v, want %d", exp, got, ok, want)
		}
	}
	for _, exp := range []string{
		"", "  ", "<x 5>", "<r>", "<r 5-1>", "<r -1-5>", "<r -5>", "<r 65536>", "<r 1 - 5>", "junk<r 5>", "<r 5>junk",
		"<t 1>", "<c x>", "<n 8>", "<b>", "<b zz>", "<b 0>", "<R 5>", "<r 5",
	} {
		if got, ok := NoiseExpSize(exp); ok {
			t.Errorf("%q: %d bytes, want refused", exp, got)
		}
	}
}
