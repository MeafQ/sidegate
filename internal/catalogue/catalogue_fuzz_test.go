package catalogue

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"sidegate/internal/catalogue/internal/yaml"
	"sidegate/internal/domain"
)

const fuzzMaxLatency = time.Second

func seedFixtures(f *testing.F) [][]byte {
	f.Helper()
	entries, err := os.ReadDir("testdata")
	if err != nil {
		f.Fatalf("readdir testdata: %v", err)
	}
	var out [][]byte
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		data, err := os.ReadFile(filepath.Join("testdata", e.Name()))
		if err != nil {
			f.Fatalf("read testdata/%s: %v", e.Name(), err)
		}
		out = append(out, data)
	}
	return out
}

func validateDocument(t *testing.T, doc Document, err error, limits Limits, checkRaw bool) {
	t.Helper()
	entries := doc.Entries()
	if len(entries) > limits.Entries {
		t.Fatalf("entries = %d, exceeds limit %d", len(entries), limits.Entries)
	}
	for _, d := range doc.Diagnostics() {
		if d.Code == "" {
			t.Fatalf("empty diagnostic code: %+v", d)
		}
		if len(d.Field) > 32 || strings.ContainsAny(d.Field, "\r\n\x00") {
			t.Fatalf("unsafe diagnostic field: %+v", d)
		}
	}
	if err != nil {
		return
	}
	var rawTotal int64
	for i, e := range entries {
		root, hops := e.Server.Closure()
		if len(hops) == 0 || len(hops) > limits.GraphDepth {
			t.Fatalf("entry %d has %d hops (limit %d)", i, len(hops), limits.GraphDepth)
		}
		if _, verr := domain.NewServer(root, hops); verr != nil {
			t.Fatalf("entry %d failed domain.NewServer: %v", i, verr)
		}
		if checkRaw {
			rawTotal += int64(len(e.Raw))
		}
	}
	if checkRaw && rawTotal > limits.DecodedBytes {
		t.Fatalf("total Raw bytes = %d, exceeds limit %d", rawTotal, limits.DecodedBytes)
	}
}

func FuzzParse(f *testing.F) {
	for _, data := range seedFixtures(f) {
		for fmtID := range uint8(6) {
			f.Add(data, fmtID)
		}
	}
	f.Add([]byte("vless://11111111-1111-4111-8111-111111111111@1.2.3.4:443?type=tcp&security=tls#n1"), uint8(Detect))
	f.Add([]byte(`{"protocol":"vless","settings":{"address":"1.2.3.4","port":443,"id":"11111111-1111-4111-8111-111111111111"}}`), uint8(Detect))
	f.Add([]byte(`{"type":"trojan","tag":"t","server":"1.2.3.4","server_port":443,"password":"pw"}`), uint8(Detect))
	f.Add([]byte(`{"servers":[{"id":"1","remarks":"s","server":"1.2.3.4","server_port":8388,"password":"pw","method":"aes-128-gcm"}]}`), uint8(SIP008))
	f.Add([]byte("proxies:\n  - {name: a, type: trojan, server: 1.2.3.4, port: 443, password: pw}\n"), uint8(ClashYAML))
	f.Add([]byte(base64.StdEncoding.EncodeToString([]byte("trojan://pw@1.2.3.4:443#t"))), uint8(ShareLinks))

	limits := DefaultLimits()
	f.Fuzz(func(t *testing.T, data []byte, format uint8) {
		start := time.Now()
		doc, err := Parse(data, Format(format%6), limits)
		if dur := time.Since(start); dur > fuzzMaxLatency {
			t.Fatalf("Parse took %v (> %v) on %d bytes (format=%d)", dur, fuzzMaxLatency, len(data), format%6)
		}
		validateDocument(t, doc, err, limits, false)
	})
}

func FuzzParsePasted(f *testing.F) {
	for _, data := range seedFixtures(f) {
		f.Add(string(data))
	}
	f.Add("vless://11111111-1111-4111-8111-111111111111@1.2.3.4:443?type=ws&path=/ws&security=tls#ws1")
	f.Add("hysteria2://auth@1.2.3.4:443?sni=example.com#hy1")
	f.Add("proxies:\n  - {name: hop, type: trojan, server: 1.2.3.4, port: 443, password: pw}\n  - {name: leaf, type: trojan, server: 5.6.7.8, port: 443, password: pw, dialer-proxy: hop}\n")
	f.Add(`{"protocol":"trojan","settings":{"servers":[{"address":"1.2.3.4","port":443,"password":"pw"}]}}`)

	limits := DefaultLimits()
	f.Fuzz(func(t *testing.T, text string) {
		start := time.Now()
		doc, err := ParsePasted(text, limits)
		if dur := time.Since(start); dur > fuzzMaxLatency {
			t.Fatalf("ParsePasted took %v (> %v) on %d bytes", dur, fuzzMaxLatency, len(text))
		}
		validateDocument(t, doc, err, limits, true)
	})
}

func FuzzClashYAML(f *testing.F) {
	if data, err := os.ReadFile("testdata/mihomo.yaml"); err == nil {
		f.Add(data)
	}
	f.Add([]byte("proxies:\n  - name: p1\n    type: vless\n    server: 1.2.3.4\n    port: 443\n    uuid: 11111111-1111-4111-8111-111111111111\n"))
	f.Add([]byte("base: &b\n  type: trojan\n  server: 1.2.3.4\n  port: 443\n  password: pw\nproxies:\n  - <<: *b\n    name: a\n"))
	f.Add([]byte("proxies:\n  - {name: a, type: trojan, server: 1.2.3.4, port: 443, password: pw, alpn: [h2, http/1.1]}\n"))
	f.Add([]byte("proxies: []\n---\n# trailing\n"))
	f.Add([]byte("%TAG !t! tag:example.com,2026:\n---\nproxies: []\n"))
	f.Add([]byte("a: &a [1, 2]\nb: &b [*a, *a]\nproxies: []\n"))

	limits := DefaultLimits()
	f.Fuzz(func(t *testing.T, data []byte) {
		if int64(len(data)) > limits.DecodedBytes {
			return
		}
		start := time.Now()
		dec := yaml.NewDecoder(bytes.NewReader(data))
		dec.Budget(limits.Nodes)
		for {
			var node yaml.Node
			err := dec.Decode(&node)
			if err == io.EOF || err != nil {
				break
			}
		}
		if dur := time.Since(start); dur > fuzzMaxLatency {
			t.Fatalf("yaml.Decoder took %v (> %v) on %d bytes", dur, fuzzMaxLatency, len(data))
		}

		start = time.Now()
		doc, err := Parse(data, ClashYAML, limits)
		if dur := time.Since(start); dur > fuzzMaxLatency {
			t.Fatalf("Parse(ClashYAML) took %v (> %v) on %d bytes", dur, fuzzMaxLatency, len(data))
		}
		validateDocument(t, doc, err, limits, false)
	})
}

// countJSONReadValues walks valid JSON with encoding/json's tokenizer and counts
// every value and key under the keys jsonValueBound does not skip, plus tracks
// maximum nesting depth. A root object whose last outbounds key (matched as
// encoding/json does, after unescaping) is absent or null is read whole as one
// outbound, so every value in it counts.
func countJSONReadValues(data []byte) (values int, maxDepth int, ok bool) {
	dec := json.NewDecoder(bytes.NewReader(data))
	configDepth := 1
	if len(data) > 0 && data[0] == '[' {
		configDepth = 2
	}
	type frame struct {
		delim     byte
		expectKey bool
		skipping  bool
	}
	var stack []frame
	all := 0
	// outbounds is the root object's last outbounds value: 0 absent, 'n' null,
	// 'l' anything else. pendingList marks that the next root value is it.
	var outbounds byte
	pendingList := false
	isSkipping := func() bool {
		for _, fr := range stack {
			if fr.skipping {
				return true
			}
		}
		return false
	}
	for {
		tok, err := dec.Token()
		if err == io.EOF {
			if configDepth == 1 && outbounds != 'l' {
				return all, maxDepth, true
			}
			return values, maxDepth, true
		}
		if err != nil {
			return values, maxDepth, false
		}
		if d, isDelim := tok.(json.Delim); !isDelim || d == '{' || d == '[' {
			all++
		}
		if pendingList {
			pendingList = false
			outbounds = 'l'
			if tok == nil {
				outbounds = 'n'
			}
		}
		switch v := tok.(type) {
		case json.Delim:
			switch v {
			case '{', '[':
				if len(stack) > 0 && stack[len(stack)-1].delim == '{' && !stack[len(stack)-1].expectKey {
					stack[len(stack)-1].expectKey = true
				}
				if !isSkipping() {
					values++
				}
				stack = append(stack, frame{delim: byte(v), expectKey: v == '{'})
				if len(stack) > maxDepth {
					maxDepth = len(stack)
				}
			case '}', ']':
				if len(stack) == 0 {
					return values, maxDepth, false
				}
				stack = stack[:len(stack)-1]
				if len(stack) == configDepth && stack[len(stack)-1].delim == '{' {
					stack[len(stack)-1].skipping = false
				}
			}
		default:
			if len(stack) > 0 && stack[len(stack)-1].delim == '{' && stack[len(stack)-1].expectKey {
				key, _ := v.(string)
				stack[len(stack)-1].expectKey = false
				if configDepth == 1 && len(stack) == 1 && bytes.EqualFold([]byte(key), jsonListKey) {
					pendingList = true
				}
				if len(stack) == configDepth && !isSkipping() {
					if !matchKey([]byte(key), jsonConfigKeys) {
						stack[len(stack)-1].skipping = true
					} else {
						values++
					}
				} else if !isSkipping() {
					values++
				}
			} else {
				if !isSkipping() {
					values++
				}
				if len(stack) > 0 && stack[len(stack)-1].delim == '{' {
					stack[len(stack)-1].expectKey = true
					if len(stack) == configDepth {
						stack[len(stack)-1].skipping = false
					}
				}
			}
		}
	}
}

func FuzzJSONValueBound(f *testing.F) {
	for _, data := range seedFixtures(f) {
		f.Add(data)
	}
	f.Add([]byte(`{"outbounds":[{"protocol":"vless"}]}`))
	f.Add([]byte(`[{"remarks":"r","outbounds":[1,2,3],"routing":{"rules":[1,2,3,4,5]}}]`))
	f.Add([]byte(`{"outb\u006funds":[1,2,3],"OUTBOUNDS":[4,5]}`))
	f.Add([]byte(`{"a":{"b":{"c":1}},"servers":[{"id":"1"}]}`))
	f.Add([]byte(`{"proxies":[{"name":"a","headers":{"k":"v"}}]}`))
	f.Add([]byte(`{"a":1,"outbounds":[],"b":[1,2,3]}`))
	f.Add([]byte(`{"a":{"b":[1,2,3]},"outbounds":null}`))
	f.Add([]byte(`{"outbounds":[1],"a":[1,2,3],"OUTBOUNDS":null}`))
	f.Add([]byte(`{"outb\u006funds":null,"a":[1,2,3]}`))

	f.Fuzz(func(t *testing.T, data []byte) {
		trimmed := bytes.TrimSpace(bytes.TrimPrefix(data, []byte("\xef\xbb\xbf")))
		if len(trimmed) == 0 || (trimmed[0] != '{' && trimmed[0] != '[') {
			_, _ = jsonValueBound(data)
			return
		}
		if !json.Valid(trimmed) {
			_, _ = jsonValueBound(trimmed)
			return
		}
		start := time.Now()
		bound, ok := jsonValueBound(trimmed)
		if dur := time.Since(start); dur > fuzzMaxLatency {
			t.Fatalf("jsonValueBound took %v (> %v) on %d bytes", dur, fuzzMaxLatency, len(trimmed))
		}
		actual, maxDepth, decoded := countJSONReadValues(trimmed)
		if !decoded {
			return
		}
		if maxDepth <= jsonMaxDepth && !ok {
			t.Fatalf("jsonValueBound rejected valid JSON at depth %d (<= %d): %q", maxDepth, jsonMaxDepth, trimmed)
		}
		if maxDepth > jsonMaxDepth && ok {
			t.Fatalf("jsonValueBound accepted JSON at depth %d (> %d)", maxDepth, jsonMaxDepth)
		}
		if ok && bound < actual {
			t.Fatalf("jsonValueBound undercounted: bound=%d < actual=%d for %q", bound, actual, trimmed)
		}
	})
}

func FuzzParseLink(f *testing.F) {
	seeds := []string{
		"vless://11111111-1111-4111-8111-111111111111@de1.example.net:443?type=tcp&security=reality&pbk=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&sid=0123456789abcdef&sni=example.com&fp=chrome#DE",
		"vless://11111111-1111-4111-8111-111111111111@de1.example.net:443?type=ws&path=/ws;ed=2048&host=cdn.example.net&security=tls&alpn=h2,http/1.1#WS",
		"trojan://secret@nl1.example.net:443?type=grpc&serviceName=svc&mode=multi&sni=nl1.example.net#NL",
		"vmess://11111111-1111-4111-8111-111111111111@vm.example.net:443?type=ws&security=tls&encryption=auto#VM",
		"vmess://" + base64.StdEncoding.EncodeToString([]byte(`{"v":"2","ps":"legacy","add":"1.2.3.4","port":443,"id":"11111111-1111-4111-8111-111111111111","aid":0,"net":"tcp"}`)),
		"ss://" + base64.StdEncoding.EncodeToString([]byte("aes-128-gcm:pass")) + "@1.2.3.4:8388#SS1",
		"ss://" + base64.StdEncoding.EncodeToString([]byte("aes-128-gcm:pass@1.2.3.4:8388")) + "#SS2",
		"ss://2022-blake3-aes-128-gcm:secret@1.2.3.4:8388#SS2022",
		"hysteria2://auth@hy.example.net:443?sni=hy.example.net&obfs=salamander&obfs-password=obfspw#HY2",
		"hy2://user:pass@hy.example.net?insecure=1&pinSHA256=0000000000000000000000000000000000000000000000000000000000000000#HY2Pin",
		"wireguard://key@1.2.3.4:51820#WG",
	}
	for _, s := range seeds {
		f.Add(s)
	}
	f.Fuzz(func(t *testing.T, line string) {
		if int64(len(line)) > DefaultLimits().DecodedBytes {
			return
		}
		start := time.Now()
		d, err := parseLink(line)
		if dur := time.Since(start); dur > fuzzMaxLatency {
			t.Fatalf("parseLink took %v (> %v) on %d bytes", dur, fuzzMaxLatency, len(line))
		}
		if err != nil {
			var r rejection
			if !errors.As(err, &r) || r.code == "" || len(r.field) > 32 {
				t.Fatalf("unsafe parseLink error: %v", err)
			}
			return
		}
		if len(d.hops) != 1 {
			t.Fatalf("parseLink returned %d hops, want 1", len(d.hops))
		}
		_, _ = domain.NewServer(d.root, d.hops)
	})
}

func FuzzFinalMask(f *testing.F) {
	f.Add([]byte(``))
	f.Add([]byte(`{"tcp":[{"type":"fragment","settings":{"packets":"tlshello","length":"10-20","delay":"1-5","interval":"3"}}]}`))
	f.Add([]byte(`{"tcp":[{"type":"header-custom","settings":{"clients":[[{"type":"str","packet":"GET / HTTP/1.1\r\n\r\n"}]]}}]}`))
	f.Add([]byte(`{"tcp":[{"type":"header-custom","settings":{"clients":[[{"rand":16,"randRange":"65-90","capture":"v1"}],[{"reuse":"v1","delay":"5-10","transform":{"op":"x","args":[{"u64":1}]}}]]}}]}`))
	f.Add([]byte(`{"udp":[{"type":"salamander","settings":{"password":"secret"}}],"quicParams":{"congestion":"brutal","brutalUp":"100mbps","maxIdleTimeout":30,"debug":true}}`))
	f.Add([]byte(`{"udp":[{"type":"noise","settings":{"noise":[{"rand":"10-20","delay":"5"}],"Script":""}},{"type":"udphop","settings":{"remotePorts":"1000-2000","remoteIPs":["1.1.1.0/24"]}}]}`))
	f.Add([]byte(`{"tcp":[{"type":"sudoku","settings":{"password":"p","customTables":["a"]}},{"type":"xmc","settings":{"password":"p","profiles":[{"username":"abc"}]}}]}`))

	f.Fuzz(func(t *testing.T, raw []byte) {
		start := time.Now()
		m, err := parseFinalMask(raw)
		if dur := time.Since(start); dur > fuzzMaxLatency {
			t.Fatalf("parseFinalMask took %v (> %v) on %d bytes", dur, fuzzMaxLatency, len(raw))
		}
		if err != nil {
			var r rejection
			if !errors.As(err, &r) || r.code == "" || len(r.field) > 32 {
				t.Fatalf("unsafe parseFinalMask error: %v", err)
			}
			return
		}
		for _, layer := range []struct {
			name     string
			masks    []domain.Mask
			policies map[string]maskPolicy
		}{{"tcp", m.TCP, tcpMaskPolicies}, {"udp", m.UDP, udpMaskPolicies}} {
			if len(layer.masks) > domain.MaxMasks {
				t.Fatalf("%d %s masks", len(layer.masks), layer.name)
			}
			for _, mask := range layer.masks {
				settings := mask.Settings.Reveal()
				if _, ok := layer.policies[mask.Type]; !ok || strings.Contains(strings.ToLower(settings), "sockopt") {
					t.Fatalf("accepted a %s mask %q: %s", layer.name, mask.Type, settings)
				}
				// The canonical form reads back as itself.
				again, err := parseFinalMask([]byte(`{"` + layer.name + `":[{"type":"` + mask.Type + `","settings":` + settings + `}]}`))
				if err != nil {
					t.Fatalf("canonical %s settings refused: %s: %v", mask.Type, settings, err)
				}
				back := again.TCP
				if layer.name == "udp" {
					back = again.UDP
				}
				if len(back) != 1 || back[0].Settings.Reveal() != settings {
					t.Fatalf("canonical %s settings %s read back as %+v", mask.Type, settings, back)
				}
			}
		}
		h := vlessXHTTPHop(t)
		h.Transport.FinalMask = m
		if _, err := domain.NewServer(h.ID, []domain.Hop{h}); err != nil {
			t.Fatalf("an XHTTP hop refused the finalmask %+v: %v", m, err)
		}
	})
}

// vlessXHTTPHop is a hop that carries every layer of a finalmask.
func vlessXHTTPHop(t *testing.T) domain.Hop {
	t.Helper()
	spec, err := domain.NewProtocol(domain.VLESS, domain.NewSecret(linkUUID), "", "", "")
	if err != nil {
		t.Fatal(err)
	}
	return domain.Hop{ID: "proxy", Endpoint: domain.Endpoint{Host: "a.example.net", Port: 443}, Protocol: spec,
		Transport: domain.Transport{Kind: domain.XHTTP, Path: "/"}, TLS: domain.TLS{Enabled: true, ServerName: "a.example.net"}}
}

func FuzzCombine(f *testing.F) {
	f.Add(
		"trojan://pw1@1.2.3.4:443#a",
		"trojan://pw2@5.6.7.8:443#b",
	)
	f.Add(
		`{"outbounds":[{"tag":"a","protocol":"trojan","settings":{"servers":[{"address":"1.2.3.4","port":443,"password":"pw1"}]}}]}`,
		`{"outbounds":[{"tag":"b","protocol":"trojan","settings":{"servers":[{"address":"5.6.7.8","port":443,"password":"pw2"}]}}]}`,
	)
	f.Add(
		`{"outbounds":[{"type":"trojan","tag":"a","server":"1.2.3.4","server_port":443,"password":"pw1"}]}`,
		`{"outbounds":[{"type":"trojan","tag":"b","server":"5.6.7.8","server_port":443,"password":"pw2"}]}`,
	)
	f.Add(
		"proxies:\n  - name: a\n    type: trojan\n    server: 1.2.3.4\n    port: 443\n    password: pw1\n",
		"proxies:\n  - name: b\n    type: trojan\n    server: 5.6.7.8\n    port: 443\n    password: pw2\n",
	)
	f.Add(
		`{"version":1,"servers":[{"id":"1","remarks":"a","server":"1.2.3.4","server_port":8388,"password":"pw1","method":"aes-128-gcm"}]}`,
		`{"version":1,"servers":[{"id":"2","remarks":"b","server":"5.6.7.8","server_port":8388,"password":"pw2","method":"aes-128-gcm"}]}`,
	)

	limits := DefaultLimits()
	f.Fuzz(func(t *testing.T, a, b string) {
		if int64(len(a)) > limits.DecodedBytes || int64(len(b)) > limits.DecodedBytes {
			return
		}
		start := time.Now()
		_, _ = Combine([]string{a, b})
		if dur := time.Since(start); dur > fuzzMaxLatency {
			t.Fatalf("Combine took %v (> %v)", dur, fuzzMaxLatency)
		}

		// Also test Combine on valid Entry.Raw outputs from ParsePasted.
		da, errA := ParsePasted(a, limits)
		db, errB := ParsePasted(b, limits)
		if errA == nil && errB == nil && len(da.Entries()) > 0 && len(db.Entries()) > 0 {
			start = time.Now()
			out, ok := Combine([]string{da.Entries()[0].Raw, db.Entries()[0].Raw})
			if dur := time.Since(start); dur > fuzzMaxLatency {
				t.Fatalf("Combine(Raw) took %v (> %v)", dur, fuzzMaxLatency)
			}
			if ok {
				_, _ = Parse([]byte(out), Detect, limits)
			}
		}
	})
}

func FuzzReconcileIdempotent(f *testing.F) {
	f.Add([]byte{0, 1, 2, 3, 4, 5}, []byte{0, 1, 2, 3, 4, 5}, uint8(0))
	f.Add([]byte{1, 1, 0, 2, 0, 1}, []byte{1, 2, 0, 0, 0, 1}, uint8(1))
	f.Add([]byte{0, 0, 1, 0, 1, 1, 1, 0, 2, 0, 1, 1}, []byte{0, 0, 0, 0, 1, 1}, uint8(2))
	// The rest list Reality servers: a pool relabelled, one shrunk to another server name, and a lone re-pick.
	f.Add([]byte{1, 0, 0, 1, 0, 0, 2, 0, 0, 2, 0, 0}, []byte{2, 0, 0, 1, 0, 0, 1, 0, 0, 2, 0, 0}, uint8(3))
	f.Add([]byte{0, 0, 0, 1, 0, 0, 0, 1, 0, 2, 0, 0}, []byte{0, 2, 0, 3, 0, 0}, uint8(4))
	f.Add([]byte{0, 0, 0, 1, 0, 0}, []byte{0, 1, 0, 2, 0, 1}, uint8(3))
	// A lone exit relabelled, then renamed and re-picked on every refresh, and one relabelled as it is re-picked.
	f.Add([]byte{1, 0, 0, 0, 0, 0}, []byte{2, 4, 0, 4, 0, 4}, uint8(3))
	f.Add([]byte{1, 0, 0, 0, 0, 0}, []byte{5, 4, 0, 5, 4, 0}, uint8(3))

	now := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	grace := 24 * time.Hour
	const (
		srcA = domain.SourceID("source-a")
		srcB = domain.SourceID("source-b")
	)

	flags := []string{"", "🇩🇪 ", "🇳🇱 ", "🇯🇵 "}
	buildDoc := func(spec []byte, reality bool) Document {
		if reality {
			var lines []string
			for i := 0; i+5 < len(spec) && len(lines) < 8; i += 6 {
				lines = append(lines, vless(fmt.Sprintf("%snode-%d", flags[spec[i]%4], spec[i+1]%4), "host", fmt.Sprintf("h%d.example.net", spec[i+2]%2),
					"sni", fmt.Sprintf("s%d.example.org", spec[i+3]%4), "id", uuid(int(spec[i+4]%2)), "sid", fmt.Sprintf("%02x", spec[i+5]%3)))
			}
			if doc, err := Parse([]byte(strings.Join(lines, "\n")), ShareLinks, DefaultLimits()); err == nil {
				return doc
			}
			spec = nil
		}
		if len(spec) == 0 {
			doc, _ := Parse([]byte(`{"servers":[]}`), SIP008, DefaultLimits())
			return doc
		}
		type srv struct {
			ID         string `json:"id"`
			Remarks    string `json:"remarks"`
			Server     string `json:"server"`
			ServerPort int    `json:"server_port"`
			Password   string `json:"password"`
			Method     string `json:"method"`
		}
		var list []srv
		for i := 0; i+5 < len(spec) && len(list) < 8; i += 6 {
			id := ""
			if spec[i]%4 != 0 {
				id = fmt.Sprintf("id-%d", spec[i]%4)
			}
			remarks := fmt.Sprintf("node-%d", spec[i+1]%4)
			host := fmt.Sprintf("h%d.example.net", spec[i+2]%4)
			port := 443 + int(spec[i+3]%4)
			pass := fmt.Sprintf("pw-%d", spec[i+4]%4)
			method := "aes-128-gcm"
			if spec[i+5]%2 == 1 {
				method = "aes-256-gcm"
			}
			list = append(list, srv{ID: id, Remarks: remarks, Server: host, ServerPort: port, Password: pass, Method: method})
		}
		raw, _ := json.Marshal(map[string]any{"servers": list})
		doc, err := Parse(raw, SIP008, DefaultLimits())
		if err != nil {
			doc, _ = Parse([]byte(`{"servers":[]}`), SIP008, DefaultLimits())
		}
		return doc
	}

	applyRec := func(prev map[domain.LineageID]domain.Lineage, rec Reconciliation) map[domain.LineageID]domain.Lineage {
		next := maps.Clone(prev)
		for _, c := range rec.Changes {
			next[c.Lineage.ID] = c.Lineage
		}
		for _, l := range rec.Restated {
			next[l.ID] = l
		}
		return next
	}

	f.Fuzz(func(t *testing.T, prevSpec, docSpec []byte, mode uint8) {
		reality := mode/3%2 == 1
		docPrev := buildDoc(prevSpec, reality)
		docNext := buildDoc(docSpec, reality)

		// Seed an unrelated source B lineage to assert cross-source isolation.
		otherDoc, _ := Parse([]byte(`{"servers":[{"id":"other-1","remarks":"other","server":"other.example.net","server_port":8388,"password":"otherpw","method":"aes-128-gcm"}]}`), SIP008, DefaultLimits())
		state := map[domain.LineageID]domain.Lineage{}
		recB := Reconcile(nil, otherDoc, srcB, 1, 1, now, grace)
		state = applyRec(state, recB)
		otherIDs := map[domain.LineageID]bool{}
		for id, l := range state {
			if l.Source == srcB {
				otherIDs[id] = true
			}
		}

		// Seed source A from docPrev, optionally transitioning some entries to Missing/Tombstone.
		rec0 := Reconcile(slices.Collect(maps.Values(state)), docPrev, srcA, 1, 2, now, grace)
		state = applyRec(state, rec0)
		if mode%3 == 1 {
			// Drop all of source A once so they become Missing within grace.
			empty, _ := Parse([]byte(`{"servers":[]}`), SIP008, DefaultLimits())
			recDrop := Reconcile(slices.Collect(maps.Values(state)), empty, srcA, 2, 3, now.Add(time.Minute), grace)
			state = applyRec(state, recDrop)
		} else if mode%3 == 2 {
			// Advance past grace so Missing ones bury on next reconcile.
			empty, _ := Parse([]byte(`{"servers":[]}`), SIP008, DefaultLimits())
			recDrop := Reconcile(slices.Collect(maps.Values(state)), empty, srcA, 2, 3, now.Add(-2*grace), grace)
			state = applyRec(state, recDrop)
		}

		checkOtherUntouched := func(pass string, rec Reconciliation) {
			for _, c := range rec.Changes {
				if otherIDs[c.Lineage.ID] || c.Lineage.Source == srcB {
					t.Fatalf("%s touched other source in Changes: %+v", pass, c.Lineage.ID)
				}
			}
			for _, l := range rec.Restated {
				if otherIDs[l.ID] || l.Source == srcB {
					t.Fatalf("%s touched other source in Restated: %+v", pass, l.ID)
				}
			}
			for _, id := range rec.Ambiguous {
				if otherIDs[id] {
					t.Fatalf("%s touched other source in Ambiguous: %v", pass, id)
				}
			}
			for _, rep := range rec.Replaced {
				if otherIDs[rep.Lineage] {
					t.Fatalf("%s touched other source in Replaced: %v", pass, rep.Lineage)
				}
			}
		}

		at := domain.CatalogueRevision(4)
		// refreshed applies doc, then the same document again at the same time, which must produce zero churn.
		refreshed := func(pass string, doc Document, when time.Time) {
			rec1 := Reconcile(slices.Collect(maps.Values(state)), doc, srcA, 3, at, when, grace)
			checkOtherUntouched(pass, rec1)
			state2 := applyRec(state, rec1)
			checkMatches(t, pass, state, state2, doc, rec1, srcA, when)

			rec2 := Reconcile(slices.Collect(maps.Values(state2)), doc, srcA, 4, at+1, when, grace)
			checkOtherUntouched(pass+" again", rec2)
			// A Reality pick the document lacks counts one more refresh without it, and nothing else moves.
			restated := 0
			for _, l := range rec2.Restated {
				was := state2[l.ID]
				if !sameLineage(l, was) || !slices.Equal(l.Seen, was.Seen) || l.Naming != was.Naming || l.Reality == nil {
					restated++
				}
			}
			if len(rec2.Changes) != 0 || restated != 0 || !slices.Equal(rec2.Entries, rec1.Entries) {
				t.Fatalf("%s: second Reconcile of same document produced churn: changes=%d restated=%d ambiguous=%v",
					pass, len(rec2.Changes), len(rec2.Restated), rec2.Ambiguous)
			}
			state, at = applyRec(state2, rec2), at+2
		}
		refreshed("pass1", docNext, now.Add(2*time.Minute))
		for turn := 1; turn <= 6; turn++ {
			spec := docSpec
			if turn%3 == 0 {
				spec = prevSpec
			}
			refreshed(fmt.Sprintf("turn %d", turn), buildDoc(turned(spec, turn), reality), now.Add(time.Duration(turn)*7*time.Hour))
		}
	})
}

// turned is a fuzzed document's spec at a later refresh: each byte whose 4 bit is set moves on by turn,
// so a server may be relabelled, renamed, moved, re-picked or rotated while the rest stay.
func turned(spec []byte, turn int) []byte {
	out := slices.Clone(spec)
	for i, b := range out {
		if b&4 != 0 {
			out[i] = b&^3 | (b+byte(turn))&3
		}
	}
	return out
}

// checkMatches checks a refresh of source that took before to after: no match crosses a veto, each entry of
// a connection listed more than once is dialed as listed, and a lone exit is matched to the one present
// lineage of its endpoint when that lineage and the entry both rule out every missing one.
func checkMatches(t *testing.T, pass string, before, after map[domain.LineageID]domain.Lineage, doc Document, rec Reconciliation, source domain.SourceID, now time.Time) {
	t.Helper()
	strong, endpoint := map[domain.Digest]int{}, map[domain.Digest]int{}
	for _, e := range doc.entries {
		strong[e.Identity.Strong]++
		endpoint[e.Identity.Endpoint]++
	}
	holders := map[domain.Digest][]domain.Lineage{}
	for _, l := range before {
		if _, buried := l.Buried(now); l.Source == source && l.Presence != domain.Tombstone && !buried {
			holders[l.Identity.Endpoint] = append(holders[l.Identity.Endpoint], l)
		}
	}
	for j, id := range rec.Entries {
		e := doc.entries[j]
		entry := entryCandidate(e)
		if old, ok := before[id]; ok && lineageCandidate(old).vetoed(entry) {
			t.Fatalf("%s: %q in %+v took the lineage of %q in %+v", pass, e.Label, e.Country, old.Label, old.Country)
		}
		if l := after[id]; strong[e.Identity.Strong] > 1 && realityScope(l.Server) != entry.scope {
			t.Fatalf("%s: %q is stored with another entry's server name", pass, e.Label)
		}
		if entry.scope == "" || endpoint[e.Identity.Endpoint] > 1 {
			continue
		}
		var here []domain.Lineage
		for _, l := range holders[e.Identity.Endpoint] {
			if l.Presence == domain.Present {
				here = append(here, l)
			}
		}
		if len(here) != 1 || lineageCandidate(here[0]).vetoed(entry) {
			continue
		}
		lone := !slices.ContainsFunc(holders[e.Identity.Endpoint], func(l domain.Lineage) bool {
			o := lineageCandidate(l)
			return l.ID != here[0].ID && !(o.vetoed(lineageCandidate(here[0])) && o.vetoed(entry))
		})
		if lone && id != here[0].ID {
			t.Fatalf("%s: the lone exit %q left the lineage of %q", pass, e.Label, here[0].Label)
		}
	}
}
