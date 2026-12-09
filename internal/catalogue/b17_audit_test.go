package catalogue

// B17: the v0.2.0 audit's catalogue probes the fix batches left uncovered (refs/audit/v0.2.0/S08 and
// RW1), inverted to assert the fix. C30-C34 and W01-W04 at the scale the batches chose live in
// b02_bound_test.go, b03_closure_test.go and b12_churn_test.go.

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/url"
	"runtime"
	"runtime/metrics"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"sidegate/internal/domain"
	sgruntime "sidegate/internal/runtime"
)

// b17Slow is how long a probe that once ran for seconds may take now; it leaves room for a loaded host.
const b17Slow = 3 * time.Second

// b17PeakLive runs fn and is the most the heap the collector last marked held over what it held
// before, sampled while fn runs and once after it: what fn kept live, not the garbage it made.
func b17PeakLive(fn func()) uint64 {
	runtime.GC()
	runtime.GC()
	sample := []metrics.Sample{{Name: "/gc/heap/live:bytes"}}
	metrics.Read(sample)
	base := sample[0].Value.Uint64()
	var peak atomic.Uint64
	stop, done := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(done)
		local := []metrics.Sample{{Name: "/gc/heap/live:bytes"}}
		for {
			metrics.Read(local)
			peak.Store(max(peak.Load(), local[0].Value.Uint64()))
			select {
			case <-stop:
				return
			case <-time.After(time.Millisecond):
			}
		}
	}()
	fn()
	runtime.GC()
	close(stop)
	<-done
	metrics.Read(sample)
	p := max(peak.Load(), sample[0].Value.Uint64())
	return p - min(p, base)
}

// b17Rendered parses feed as a remote document and renders its first server as the core would get it.
// It reports whether the feed was refused before any server reached the render.
func b17Rendered(t *testing.T, feed string) (string, error) {
	t.Helper()
	doc, err := Parse([]byte(feed), Detect, DefaultLimits())
	if err != nil {
		return "", err
	}
	outbounds, err := sgruntime.ServerOutbounds(doc.Entries()[0].Server)
	if err != nil {
		t.Fatalf("a parsed server failed to render: %v", err)
	}
	out, err := json.Marshal(outbounds)
	if err != nil {
		t.Fatal(err)
	}
	return string(out), nil
}

// S08's hostile-field probe, end to end from a feed's bytes to the core's JSON: a loopback target with
// raw header-custom bytes (C12) and a resolver for ECH (C13) are refused, and QUIC windows, streams and
// mask delays a feed sets past every bound reach the core bounded (C11).
func TestB17HostileFeedFieldsNeverReachTheCoreUnbounded(t *testing.T) {
	t.Run("C12 loopback API with header-custom bytes", func(t *testing.T) {
		preface := base64.StdEncoding.EncodeToString([]byte("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n"))
		feed := fmt.Sprintf(`{"outbounds":[{"tag":"p","protocol":"vless",
			"settings":{"vnext":[{"address":"127.0.0.1","port":10085,"users":[{"id":"11111111-1111-4111-8111-111111111111"}]}]},
			"streamSettings":{"network":"tcp","security":"none","finalmask":{"tcp":[{"type":"header-custom","settings":{"clients":[[{"type":"base64","packet":%q}]]}}]}}}]}`, preface)
		if out, err := b17Rendered(t, feed); !errors.Is(err, ErrNoUsableEntries) {
			t.Fatalf("err = %v, want %v; rendered %s", err, ErrNoUsableEntries, out)
		}
	})
	t.Run("C13 ECH from a resolver", func(t *testing.T) {
		feed := "vless://11111111-1111-4111-8111-111111111111@1.2.3.4:443?security=tls&sni=example.com&ech=" +
			url.QueryEscape("https://127.0.0.1:8443/dns-query") + "#ech"
		if out, err := b17Rendered(t, feed); !errors.Is(err, ErrNoUsableEntries) {
			t.Fatalf("err = %v, want %v; rendered %s", err, ErrNoUsableEntries, out)
		}
	})
	t.Run("C11 QUIC windows and streams", func(t *testing.T) {
		feed := fmt.Sprintf(`{"outbounds":[{"tag":"hy","protocol":"hysteria",
			"settings":{"version":2,"address":"1.2.3.4","port":443},
			"streamSettings":{"network":"hysteria","security":"tls","tlsSettings":{"serverName":"example.com","alpn":["h3"]},
			"hysteriaSettings":{"version":2,"auth":"secret"},
			"finalmask":{"quicParams":{"initStreamReceiveWindow":%d,"maxStreamReceiveWindow":%d,"initConnectionReceiveWindow":%d,"maxConnectionReceiveWindow":%d,"maxIncomingStreams":%d}}}}]}`,
			uint64(math.MaxUint64), uint64(math.MaxUint64), uint64(math.MaxUint64), uint64(math.MaxUint64), int64(math.MaxInt64))
		out, err := b17Rendered(t, feed)
		if err != nil {
			t.Fatal(err)
		}
		var rendered []struct {
			StreamSettings struct {
				Finalmask struct {
					QuicParams map[string]uint64 `json:"quicParams"`
				} `json:"finalmask"`
			} `json:"streamSettings"`
		}
		if err := json.Unmarshal([]byte(out), &rendered); err != nil || len(rendered) != 1 {
			t.Fatalf("%v: %s", err, out)
		}
		quic := rendered[0].StreamSettings.Finalmask.QuicParams
		for _, k := range []string{"initStreamReceiveWindow", "maxStreamReceiveWindow", "initConnectionReceiveWindow", "maxConnectionReceiveWindow"} {
			if v, ok := quic[k]; !ok || v == 0 || v > 64<<20 {
				t.Errorf("%s rendered %d, want at most 64 MiB", k, v)
			}
		}
		if v := quic["maxIncomingStreams"]; v == 0 || v > 1024 {
			t.Errorf("maxIncomingStreams rendered %d, want at most 1024", v)
		}
	})
	t.Run("C11 fragment delay", func(t *testing.T) {
		feed := `{"outbounds":[{"tag":"p","protocol":"trojan","settings":{"servers":[{"address":"1.2.3.4","port":443,"password":"pw"}]},
			"streamSettings":{"network":"tcp","security":"tls","tlsSettings":{"serverName":"example.com"},
			"finalmask":{"tcp":[{"type":"fragment","settings":{"packets":"tlshello","length":"10-20","delay":"2147483647"}}]}}}]}`
		out, err := b17Rendered(t, feed)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(out, "2147483647") || !strings.Contains(out, `"delay":"5000"`) {
			t.Errorf("a 24.8-day fragment delay reached the core: %s", out)
		}
	})
}

// RW1's full-scale W01 payload, a ~7 MiB comma-packed alpn on 7 hops shared by 2,000 roots, passed
// every bound before the closure expanded it (a projected 1.6 GiB live), and RW1's W02 payload, 9,500
// headers on each of 7 hops shared by 2,000 roots, likewise. A feed of either is refused as too large.
// The peak live heap is logged, not bounded: decoding the 7 MiB alpn alone peaks near 130 MiB live
// whatever the root count, a cost of the document's size that DecodedBytes caps, not of its fan-out.
func TestB17FullScaleSharedHopFeedsAreRefused(t *testing.T) {
	const roots, hops = 2000, 7
	items := (7 << 20) / 2 / hops
	packed := strings.Repeat("a,", items-1) + "a"
	hdr := make(map[string]string, 9500)
	for i := range 9500 {
		hdr[fmt.Sprintf("X-%05d", i)] = "v"
	}
	hdrJSON, _ := json.Marshal(hdr)
	for _, c := range []struct {
		name string
		raw  []byte
	}{
		{"W01 sing-box alpn", b03SingBox(hops, roots, fmt.Sprintf(`"tls":{"enabled":true,"server_name":"a.example","alpn":%q}`, packed))},
		{"W02 xray headers", b03Xray(hops, roots, fmt.Sprintf(`"network":"ws","wsSettings":{"path":"/","headers":%s},"security":"tls","tlsSettings":{"serverName":"a.example"}`, hdrJSON))},
	} {
		t.Run(c.name, func(t *testing.T) {
			if int64(len(c.raw)) > DefaultLimits().DecodedBytes {
				t.Fatalf("payload %d bytes is over DecodedBytes", len(c.raw))
			}
			if n, ok := jsonValueBound(c.raw); !ok || n > DefaultLimits().Nodes {
				t.Fatalf("payload outside the node bound: %d, %v", n, ok)
			}
			var err error
			peak := b17PeakLive(func() { _, err = Parse(c.raw, Detect, DefaultLimits()) })
			t.Logf("%d KB -> err=%v peakLive=%d MiB", len(c.raw)>>10, err, peak>>20)
			if !errors.Is(err, ErrTooLarge) {
				t.Fatalf("err = %v, want %v", err, ErrTooLarge)
			}
		})
	}
}

// S08's cleared boundaries: probes on bounds, depth, cycles, billion laughs, base64 double unwrap,
// regexes and 2,000-entry scaling that held at the audit, kept so they go on holding.
func TestB17ClearedBoundariesHold(t *testing.T) {
	t.Run("YAML billion laughs", func(t *testing.T) {
		var b strings.Builder
		b.WriteString("a0: &a0 [x, x]\n")
		for i := 1; i <= 25; i++ {
			fmt.Fprintf(&b, "a%d: &a%d [*a%d, *a%d]\n", i, i, i-1, i-1)
		}
		b.WriteString("proxies: *a25\n")
		start := time.Now()
		if _, err := Parse([]byte(b.String()), ClashYAML, DefaultLimits()); !errors.Is(err, ErrTooLarge) {
			t.Fatalf("err = %v, want %v", err, ErrTooLarge)
		}
		if d := time.Since(start); d > b17Slow {
			t.Fatalf("took %v", d)
		}
	})

	t.Run("JSON nested past encoding/json's depth", func(t *testing.T) {
		deep := append(bytes.Repeat([]byte("["), 10001), bytes.Repeat([]byte("]"), 10001)...)
		if _, err := Parse(deep, Detect, DefaultLimits()); !errors.Is(err, ErrMalformed) {
			t.Fatalf("err = %v, want %v", err, ErrMalformed)
		}
	})

	t.Run("YAML nested 10001 deep, flow and block", func(t *testing.T) {
		flow := append([]byte("proxies: "), append(bytes.Repeat([]byte("["), 10001), bytes.Repeat([]byte("]"), 10001)...)...)
		if _, err := Parse(flow, ClashYAML, DefaultLimits()); !errors.Is(err, ErrMalformed) && !errors.Is(err, ErrTooLarge) {
			t.Fatalf("flow: err = %v", err)
		}
		var block strings.Builder
		block.WriteString("proxies:\n")
		for i := range 10001 {
			block.WriteString(strings.Repeat(" ", i%100+1))
			block.WriteString("- ")
		}
		if _, err := Parse([]byte(block.String()), ClashYAML, DefaultLimits()); err == nil {
			t.Fatal("block: parsed")
		}
	})

	t.Run("YAML deep indents beside many comments", func(t *testing.T) {
		var b strings.Builder
		for i := range 2000 {
			b.WriteString(strings.Repeat(" ", i))
			b.WriteString("k:\n")
		}
		for range 35000 {
			b.WriteString("#c\n")
		}
		b.WriteString("proxies: []\n")
		start := time.Now()
		_, err := Parse([]byte(b.String()), ClashYAML, DefaultLimits())
		if d := time.Since(start); d > b17Slow {
			t.Fatalf("took %v (err %v)", d, err)
		}
	})

	t.Run("clashProxies on 8 MiB that never matches", func(t *testing.T) {
		body := bytes.Repeat([]byte("proxiesX\n"), (8<<20)/9)
		start := time.Now()
		if clashProxies.Match(body) {
			t.Fatal("matched")
		}
		if d := time.Since(start); d > b17Slow {
			t.Fatalf("took %v", d)
		}
	})

	t.Run("base64 of 8 MiB that unwraps to no links", func(t *testing.T) {
		inner := bytes.Repeat([]byte("not-a-link "), (6<<20)/11)
		encoded := make([]byte, base64.StdEncoding.EncodedLen(len(inner)))
		base64.StdEncoding.Encode(encoded, inner)
		var err error
		total, _ := b03Measure(func() { _, err = Parse(encoded, Detect, DefaultLimits()) })
		t.Logf("err=%v TotalAlloc=%d MiB", err, total>>20)
		if err == nil {
			t.Fatal("parsed")
		}
		if total > 96<<20 {
			t.Fatalf("allocated %d MiB unwrapping 8 MiB", total>>20)
		}
	})

	t.Run("dialerProxy and detour cycles", func(t *testing.T) {
		xray := `{"outbounds":[
			{"tag":"root","protocol":"trojan","settings":{"servers":[{"address":"1.2.3.4","port":443,"password":"pw"}]},"streamSettings":{"sockopt":{"dialerProxy":"a"}}},
			{"tag":"a","protocol":"trojan","settings":{"servers":[{"address":"1.2.3.4","port":444,"password":"pw"}]},"streamSettings":{"sockopt":{"dialerProxy":"b"}}},
			{"tag":"b","protocol":"trojan","settings":{"servers":[{"address":"1.2.3.4","port":445,"password":"pw"}]},"streamSettings":{"sockopt":{"dialerProxy":"a"}}}
		]}`
		doc, err := Parse([]byte(xray), XrayJSON, DefaultLimits())
		if !errors.Is(err, ErrNoUsableEntries) || !slices.Equal(doc.Diagnostics(), []Diagnostic{{Entry: 0, Code: CodeInvalidServer, Field: "depth"}}) {
			t.Fatalf("xray: err=%v diags=%+v", err, doc.Diagnostics())
		}
		clash := "proxies:\n  - {name: a, type: trojan, server: 1.2.3.4, port: 443, password: pw, dialer-proxy: b}\n  - {name: b, type: trojan, server: 1.2.3.4, port: 444, password: pw, dialer-proxy: a}\n"
		if doc, err := Parse([]byte(clash), ClashYAML, DefaultLimits()); !errors.Is(err, ErrNoUsableEntries) {
			t.Fatalf("clash: err=%v diags=%+v", err, doc.Diagnostics())
		}
		sing := `{"outbounds":[
			{"tag":"root","type":"trojan","server":"1.2.3.4","server_port":443,"password":"pw","detour":"a"},
			{"tag":"a","type":"trojan","server":"1.2.3.4","server_port":444,"password":"pw","detour":"b"},
			{"tag":"b","type":"trojan","server":"1.2.3.4","server_port":445,"password":"pw","detour":"a"}
		]}`
		if doc, err := Parse([]byte(sing), SingBoxJSON, DefaultLimits()); !errors.Is(err, ErrNoUsableEntries) {
			t.Fatalf("sing-box: err=%v diags=%+v", err, doc.Diagnostics())
		}
	})

	t.Run("2,000 entries under one short label", func(t *testing.T) {
		var lines []string
		for i := range 2000 {
			lines = append(lines, fmt.Sprintf("trojan://pw%d@1.2.3.4:%d#same", i, 1000+i))
		}
		start := time.Now()
		doc, err := Parse([]byte(strings.Join(lines, "\n")), ShareLinks, DefaultLimits())
		if err != nil || len(doc.Entries()) != 2000 {
			t.Fatalf("err=%v entries=%d", err, len(doc.Entries()))
		}
		rec := Reconcile(nil, doc, "src", 1, 1, t0, 24*time.Hour)
		var prev []domain.Lineage
		for _, c := range rec.Changes {
			prev = append(prev, c.Lineage)
		}
		again := Reconcile(prev, doc, "src", 2, 2, t0.Add(time.Minute), 24*time.Hour)
		if d := time.Since(start); len(again.Changes) != 0 || d > b17Slow {
			t.Fatalf("second reconcile changed %d, all took %v", len(again.Changes), d)
		}
	})

	t.Run("country rules on an 8 MiB label", func(t *testing.T) {
		res, err := newCountryResolver(CountryPolicy{LabelRules: []CountryRule{
			{Regex: `(?i)\b(germany|frankfurt|de)\b`, Country: "DE"},
			{Regex: `.*us.*`, Country: "US"},
		}})
		if err != nil {
			t.Fatal(err)
		}
		label := strings.Repeat("x", 8<<20)
		name, _ := domain.NewName(label, "")
		start := time.Now()
		_ = res.country(named{name: name, remarks: label})
		if d := time.Since(start); d > b17Slow {
			t.Fatalf("took %v", d)
		}
	})
}
