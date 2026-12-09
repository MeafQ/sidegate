package catalogue

// The v0.2.0 audit's C30, C32 and C33 probes (refs/audit/v0.2.0/R06 and S08), inverted: each held
// while its defect stood, and asserts the fix. The Fetch probes run the path the daemon's fetch actor
// runs, over real HTTPS with DefaultLimits.

import (
	"bytes"
	"compress/gzip"
	"encoding/base64"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"sidegate/internal/catalogue/internal/yaml"
	"sidegate/internal/fetch"
)

// b02Ceiling is the parse ceiling TestParseFailsCheaplyOnHostileStructure holds every feed to.
const b02Ceiling = 64 << 20

func b02Serve(t *testing.T, body []byte) *httptest.Server {
	t.Helper()
	var gz bytes.Buffer
	w := gzip.NewWriter(&gz)
	w.Write(body)
	w.Close()
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Encoding", "gzip")
		w.Write(gz.Bytes())
	}))
	t.Cleanup(srv.Close)
	return srv
}

// b02Measure runs fn and reports its TotalAlloc, its peak HeapInuse above the start, and its time.
func b02Measure(fn func()) (total, peak uint64, dur time.Duration) {
	runtime.GC()
	var before runtime.MemStats
	runtime.ReadMemStats(&before)
	var high atomic.Uint64
	stop, done := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(done)
		var m runtime.MemStats
		for {
			runtime.ReadMemStats(&m)
			if m.HeapInuse > high.Load() {
				high.Store(m.HeapInuse)
			}
			select {
			case <-stop:
				return
			case <-time.After(5 * time.Millisecond):
			}
		}
	}()
	start := time.Now()
	fn()
	dur = time.Since(start)
	close(stop)
	<-done
	var after runtime.MemStats
	runtime.ReadMemStats(&after)
	if p := high.Load(); p > before.HeapInuse {
		peak = p - before.HeapInuse
	}
	return after.TotalAlloc - before.TotalAlloc, peak, dur
}

func b02Fetch(t *testing.T, body []byte) Refresh {
	t.Helper()
	srv := b02Serve(t, body)
	f := testFetcher(t, DefaultLimits())
	var r Refresh
	total, peak, dur := b02Measure(func() { r = fetchSource(t, f, srv.URL+"/sub/token", "", FetchState{}) })
	t.Logf("feed=%dKB -> outcome=%v failure=%q dur=%v TotalAlloc=%dMB peakHeap=%dMB",
		len(body)>>10, r.Outcome, r.Next.Status().FailureCode, dur.Round(time.Millisecond), total>>20, peak>>20)
	if peak > b02Ceiling {
		t.Errorf("a %d KB feed held %d MB live inside Fetch, want at most %d MB", len(body)>>10, peak>>20, b02Ceiling>>20)
	}
	if dur > 2*time.Second {
		t.Errorf("a %d KB feed took %v inside Fetch", len(body)>>10, dur)
	}
	return r
}

// b02Parse parses body and fails when it panics or allocates past the ceiling.
func b02Parse(t *testing.T, body []byte, pasted bool) (doc Document, err error) {
	t.Helper()
	if pasted {
		return b02ParseWith(t, body, func() (Document, error) { return ParsePasted(string(body), DefaultLimits()) })
	}
	return b02ParseAs(t, body, Detect)
}

// b02ParseAs is b02Parse of a feed read as format.
func b02ParseAs(t *testing.T, body []byte, format Format) (Document, error) {
	t.Helper()
	return b02ParseWith(t, body, func() (Document, error) { return Parse(body, format, DefaultLimits()) })
}

func b02ParseWith(t *testing.T, body []byte, parse func() (Document, error)) (doc Document, err error) {
	t.Helper()
	var recovered any
	total, _, _ := b02Measure(func() {
		defer func() { recovered = recover() }()
		doc, err = parse()
	})
	if recovered != nil {
		t.Fatalf("parse panicked on a %d-byte document: %v", len(body), recovered)
	}
	t.Logf("%d KB -> err=%v entries=%d TotalAlloc=%dMB", len(body)>>10, err, len(doc.entries), total>>20)
	if total > b02Ceiling {
		t.Errorf("a %d KB document allocated %d MB, want at most %d MB", len(body)>>10, total>>20, b02Ceiling>>20)
	}
	return doc, err
}

const b02C30Feed = "proxies:\n  - [a]: b\n    <<: {}\n"

// C30: a merge beside a key no map can hold fails the document; it never panics.
func TestB02C30MergeBesideAnUnhashableKeyFails(t *testing.T) {
	for _, c := range []struct{ name, body string }{
		{"sequence key", b02C30Feed},
		{"mapping key", "proxies:\n  - {k: v}: b\n    <<: {}\n"},
		{"ws-opts headers", "proxies:\n  - name: p1\n    type: trojan\n    server: a.example.net\n    port: 443\n    password: pw\n" +
			"    network: ws\n    ws-opts:\n      headers:\n        [a]: b\n        <<: {}\n"},
	} {
		t.Run(c.name, func(t *testing.T) {
			for _, pasted := range []bool{false, true} {
				if _, err := b02Parse(t, []byte(c.body), pasted); err == nil {
					t.Errorf("pasted=%v: parsed without error", pasted)
				}
			}
		})
	}
}

// C30, in the YAML package: merge() reads the parent's keys, and a merged mapping's keys are checked
// against what it read.
func TestB02C30YAMLMergeKeysFail(t *testing.T) {
	for _, c := range []struct {
		name, doc string
		out       func() any
	}{
		{"parent key into a struct", "[a]: b\n<<: {}\n", func() any { return &struct{ A string }{} }},
		{"parent mapping key into a struct", "{k: v}: b\n<<: {}\n", func() any { return &struct{ A string }{} }},
		{"merged key into a map", "1: b\n<<: {[x]: y}\n", func() any { return new(any) }},
		{"merged list key into a map", "1: b\n<<: [{[x]: y}]\n", func() any { return new(any) }},
	} {
		t.Run(c.name, func(t *testing.T) {
			var err error
			func() {
				defer func() {
					if r := recover(); r != nil {
						t.Fatalf("Unmarshal panicked: %v", r)
					}
				}()
				err = yaml.Unmarshal([]byte(c.doc), c.out())
			}()
			if err == nil {
				t.Fatal("Unmarshal succeeded")
			}
		})
	}
}

// C30 through Fetch: the 31-byte feed fails as malformed.
func TestB02C30FetchFails(t *testing.T) {
	r := b02Fetch(t, []byte(b02C30Feed))
	if r.Outcome == fetch.Updated {
		t.Fatalf("outcome = %v, want a failure", r.Outcome)
	}
}

// b02BinaryAlias is R06's feed: one !!binary anchor aliased into every proxy's alpn.
func b02BinaryAlias(proxies int) []byte {
	var b strings.Builder
	fmt.Fprintf(&b, "blob: &big !!binary %s\nproxies:\n", base64.StdEncoding.EncodeToString(bytes.Repeat([]byte("A"), 256<<10)))
	for i := range proxies {
		fmt.Fprintf(&b, "  - {name: p%d, type: trojan, server: h.example.net, port: 443, password: pw, alpn: [*big]}\n", i)
	}
	return []byte(b.String())
}

// C32 through Fetch: the 432 KB feed that held 498 MB live is refused as too large.
func TestB02C32FetchBinaryAliasRefused(t *testing.T) {
	r := b02Fetch(t, b02BinaryAlias(1000))
	if r.Outcome == fetch.Updated || r.Next.Status().FailureCode != fetch.FailTooLarge {
		t.Fatalf("outcome = %v, failure = %q, want %q", r.Outcome, r.Next.Status().FailureCode, fetch.FailTooLarge)
	}
}

// C32: what aliases expand to counts against DecodedBytes across the whole document, so no proxy's
// decode, and no server's text, holds more than the feed's bytes again.
func TestB02C32AliasAmplificationRefused(t *testing.T) {
	plain := func(size, proxies int, field string) []byte {
		var b strings.Builder
		fmt.Fprintf(&b, "blob: &big %s\nproxies:\n", strings.Repeat("B", size))
		for i := range proxies {
			fmt.Fprintf(&b, "  - {name: p%d, type: trojan, server: h.example.net, port: 443, password: pw, %s: *big}\n", i, field)
		}
		return []byte(b.String())
	}
	ignored := func() []byte {
		var b strings.Builder
		fmt.Fprintf(&b, "blob: &big %s\nproxies:\n  - name: p0\n    type: trojan\n    server: h.example.net\n    port: 443\n"+
			"    password: pw\n    extra: [", strings.Repeat("B", 256<<10))
		for i := range 400 {
			if i > 0 {
				b.WriteByte(',')
			}
			b.WriteString("*big")
		}
		b.WriteString("]\n")
		return []byte(b.String())
	}
	for _, c := range []struct {
		name   string
		body   []byte
		pasted bool
	}{
		{"binary into alpn", b02BinaryAlias(400), false},
		{"binary into alpn, pasted", b02BinaryAlias(400), true},
		{"string into sni", plain(256<<10, 400, "sni"), false},
		{"string spread thin across proxies", plain(8<<10, 1100, "sni"), false},
		{"string into an ignored field, pasted", ignored(), true},
	} {
		t.Run(c.name, func(t *testing.T) {
			if _, err := b02Parse(t, c.body, c.pasted); !errors.Is(err, ErrTooLarge) {
				t.Fatalf("err = %v, want %v", err, ErrTooLarge)
			}
		})
	}
}

// C32: anchors as providers write them, a shared base merged into each proxy and a group list
// reused, still parse.
func TestB02C32OrdinaryAnchorsParse(t *testing.T) {
	var b strings.Builder
	b.WriteString("base: &base\n  type: vless\n  port: 443\n  network: ws\n  tls: true\n  client-fingerprint: chrome\n" +
		"  ws-opts: {path: /ws, headers: {User-Agent: Mozilla/5.0}}\nproxies:\n")
	for i := range 2000 {
		fmt.Fprintf(&b, "  - {<<: *base, name: \"DE %d\", server: de%d.example.net, uuid: %s, servername: de%d.example.net}\n", i, i, uuid(i), i)
	}
	b.WriteString("proxy-groups:\n  - name: ALL\n    type: select\n    proxies: &all\n")
	for i := range 2000 {
		fmt.Fprintf(&b, "      - DE %d\n", i)
	}
	for g := range 4 {
		fmt.Fprintf(&b, "  - {name: G%d, type: url-test, proxies: *all}\n", g)
	}
	doc, err := Parse([]byte(b.String()), Detect, DefaultLimits())
	if err != nil || len(doc.entries) != 2000 {
		t.Fatalf("err = %v, entries = %d, want 2000", err, len(doc.entries))
	}
	if doc, err = ParsePasted(b.String(), DefaultLimits()); err != nil || len(doc.entries) != 2000 {
		t.Fatalf("pasted: err = %v, entries = %d, want 2000", err, len(doc.entries))
	}
}

// C32: a server's text is written no further than the bytes it may take, and past them it is
// one byte longer, which the caller refuses.
func TestB02C32ClashRawWriterBounded(t *testing.T) {
	var root yaml.Node
	if err := yaml.Unmarshal([]byte("proxies:\n  - {name: a, type: trojan, server: h.example.net, port: 443, password: pw, sni: "+
		strings.Repeat("s", 64<<10)+"}\n"), &root); err != nil {
		t.Fatal(err)
	}
	list, _ := proxyList(&root)
	if raw := clashRaw(list, 1<<10); len(raw) != 1<<10+1 {
		t.Fatalf("len(raw) = %d, want %d", len(raw), 1<<10+1)
	}
	if raw := clashRaw(list, 1<<20); !strings.HasPrefix(raw, "proxies:\n  - name: a\n") || len(raw) < 64<<10 {
		t.Fatalf("raw under its bound:\n%.200s", raw)
	}
}

// C42: the migration of a v0.1.0 paste, read before aliases were charged and before each server
// kept its text, lifts both, so text v0.1.0 kept still parses.
func TestB02C42MigrationLimitsLiftAliasCharge(t *testing.T) {
	var b strings.Builder
	fmt.Fprintf(&b, "note: &note %s\nproxies:\n", strings.Repeat("n", 64<<10))
	for i := range 200 {
		fmt.Fprintf(&b, "  - {name: p%d, type: trojan, server: h%d.example.net, port: 443, password: pw, x-note: *note}\n", i, i)
	}
	text := b.String()
	if _, err := ParsePasted(text, DefaultLimits()); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("DefaultLimits: err = %v, want %v", err, ErrTooLarge)
	}
	doc, err := ParsePasted(text, MigrationLimits())
	if err != nil || len(doc.entries) != 200 {
		t.Fatalf("MigrationLimits: err = %v, entries = %d, want 200", err, len(doc.entries))
	}
	for _, e := range doc.entries {
		if !strings.Contains(e.Raw, strings.Repeat("n", 64<<10)) {
			t.Fatalf("%s: raw lacks the aliased note", e.Label)
		}
	}
}

// b02SingBoxHeaders is S08's single sing-box outbound whose ws headers map fills size.
func b02SingBoxHeaders(size int) []byte {
	var b bytes.Buffer
	b.WriteString(`{"type":"vless","server":"1.2.3.4","server_port":443,"uuid":"11111111-1111-4111-8111-111111111111","transport":{"type":"ws","headers":{`)
	for i := 0; b.Len() < size-64; i++ {
		if i > 0 {
			b.WriteByte(',')
		}
		fmt.Fprintf(&b, `"k%d":"v"`, i)
	}
	b.WriteString(`}}}`)
	return b.Bytes()
}

// C33 through Fetch: the single-outbound 8 MiB feed that peaked at 404 MB is refused as too large,
// as cheaply as the same payload under outbounds.
func TestB02C33FetchSingleOutboundRefused(t *testing.T) {
	for _, c := range []struct {
		name string
		body []byte
	}{
		{"xray single", repeated(`{"protocol":"vless","settings":{"vnext":[`, "0", ",", `]}}`, 8<<20)},
		{"xray wrapped", repeated(`{"outbounds":[{"protocol":"vless","settings":{"vnext":[`, "0", ",", `]}}]}`, 8<<20)},
	} {
		t.Run(c.name, func(t *testing.T) {
			if r := b02Fetch(t, c.body); r.Next.Status().FailureCode != fetch.FailTooLarge {
				t.Fatalf("outcome = %v, failure = %q, want %q", r.Outcome, r.Next.Status().FailureCode, fetch.FailTooLarge)
			}
		})
	}
}

// C33: a root that is one outbound alone is read whole, so every key of it counts.
func TestB02C33SingleOutboundBounded(t *testing.T) {
	for _, c := range []struct {
		name string
		body []byte
	}{
		{"xray vnext", repeated(`{"protocol":"vless","settings":{"vnext":[`, "0", ",", `]}}`, 8<<20)},
		{"xray vnext with remarks", repeated(`{"remarks":"r","protocol":"vless","settings":{"vnext":[`, "0", ",", `]}}`, 8<<20)},
		{"xray vnext with null outbounds", repeated(`{"outbounds":null,"protocol":"vless","settings":{"vnext":[`, "0", ",", `]}}`, 8<<20)},
		{"xray vnext with outbounds listed, then null", repeated(`{"outbounds":[],"outbounds":null,"protocol":"vless","settings":{"vnext":[`, "0", ",", `]}}`, 8<<20)},
		{"xray vnext with outbounds listed, then null escaped", repeated(`{"outbounds":[],"\u006futbounds":null,"protocol":"vless","settings":{"vnext":[`, "0", ",", `]}}`, 8<<20)},
		{"sing-box headers", b02SingBoxHeaders(4 << 20)},
	} {
		t.Run(c.name, func(t *testing.T) {
			if n, ok := jsonValueBound(c.body); !ok || n <= DefaultLimits().Nodes {
				t.Errorf("jsonValueBound = (%d, %v), want past %d", n, ok, DefaultLimits().Nodes)
			}
			if _, err := b02Parse(t, c.body, false); !errors.Is(err, ErrTooLarge) {
				t.Fatalf("err = %v, want %v", err, ErrTooLarge)
			}
		})
	}
}

// C33: routing beside a listed config still counts for nothing, and a single outbound of ordinary
// size still parses.
func TestB02C33ListedRootsSkipUnreadKeys(t *testing.T) {
	routing := repeated(`{"outbounds":[{"protocol":"trojan","settings":{"servers":[{"address":"a.example.net","port":443,"password":"pw"}]}}],`+
		`"routing":{"rules":[`, `{"domain":["x"]}`, ",", `]}}`, 4<<20)
	if n, ok := jsonValueBound(routing); !ok || n > 100 {
		t.Fatalf("listed root: jsonValueBound = (%d, %v), want its outbounds alone", n, ok)
	}
	for _, body := range []string{
		`{"protocol":"trojan","settings":{"servers":[{"address":"a.example.net","port":443,"password":"pw"}]}}`,
		`{"type":"trojan","server":"a.example.net","server_port":443,"password":"pw","tls":{"enabled":true}}`,
	} {
		if doc, err := b02Parse(t, []byte(body), false); err != nil || len(doc.entries) != 1 {
			t.Fatalf("%s: err = %v, entries = %d", body, err, len(doc.entries))
		}
	}
}

// C33: only outbounds keeps the Xray and sing-box parsers from reading the root as one outbound
// alone, so a root listing servers or proxies beside one still counts every key.
func b02ListedElsewhere(key string) []byte {
	return repeated(`{"`+key+`":[],"type":1,"protocol":"vless","settings":{"vnext":[`, "0", ",", `]}}`, 8<<20)
}

func TestB02C33FetchServersOrProxiesBesideOutboundRefused(t *testing.T) {
	for _, key := range []string{"servers", "proxies"} {
		t.Run(key, func(t *testing.T) {
			if r := b02Fetch(t, b02ListedElsewhere(key)); r.Next.Status().FailureCode != fetch.FailTooLarge {
				t.Fatalf("outcome = %v, failure = %q, want %q", r.Outcome, r.Next.Status().FailureCode, fetch.FailTooLarge)
			}
		})
	}
}

func TestB02C33ServersOrProxiesBesideOutboundBounded(t *testing.T) {
	for _, c := range []struct {
		name   string
		body   []byte
		format Format
	}{
		{"xray servers", repeated(`{"servers":[],"protocol":"vless","settings":{"vnext":[`, "0", ",", `]}}`, 8<<20), XrayJSON},
		{"xray proxies", repeated(`{"proxies":[],"protocol":"vless","settings":{"vnext":[`, "0", ",", `]}}`, 8<<20), XrayJSON},
		{"sing-box servers", append([]byte(`{"servers":[],`), b02SingBoxHeaders(4 << 20)[1:]...), SingBoxJSON},
		{"sing-box proxies", append([]byte(`{"proxies":[],`), b02SingBoxHeaders(4 << 20)[1:]...), SingBoxJSON},
	} {
		t.Run(c.name, func(t *testing.T) {
			if n, ok := jsonValueBound(c.body); !ok || n <= DefaultLimits().Nodes {
				t.Errorf("jsonValueBound = (%d, %v), want past %d", n, ok, DefaultLimits().Nodes)
			}
			if _, err := b02ParseAs(t, c.body, c.format); !errors.Is(err, ErrTooLarge) {
				t.Fatalf("err = %v, want %v", err, ErrTooLarge)
			}
		})
	}
}

// C33: outbounds of any other value is no list, and the parsers read nothing else of the root.
func TestB02C33OutboundsNotAListFailsCheaply(t *testing.T) {
	for _, value := range []string{`{}`, `"x"`, `1`, `true`} {
		for _, format := range []Format{XrayJSON, SingBoxJSON} {
			body := repeated(`{"outbounds":`+value+`,"type":"vless","protocol":"vless","settings":{"vnext":[`, "0", ",", `]}}`, 8<<20)
			if _, err := b02ParseAs(t, body, format); !errors.Is(err, ErrMalformed) {
				t.Errorf("outbounds %s as %v: err = %v, want %v", value, format, err, ErrMalformed)
			}
		}
	}
}

// C33: SIP008 and Clash JSON feeds still pass the bound.
func TestB02C33ServersAndProxiesFeedsParse(t *testing.T) {
	for _, body := range []string{
		`{"version":1,"servers":[{"server":"a.example.net","server_port":8388,"password":"pw","method":"aes-256-gcm"}],"bytes_used":1}`,
		`{"proxies":[{"name":"a","type":"trojan","server":"a.example.net","port":443,"password":"pw"}],"rules":["MATCH,DIRECT"]}`,
	} {
		if doc, err := b02Parse(t, []byte(body), false); err != nil || len(doc.entries) != 1 {
			t.Fatalf("%s: err = %v, entries = %d", body, err, len(doc.entries))
		}
	}
}
