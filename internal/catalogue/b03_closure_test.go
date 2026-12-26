package catalogue

// B03: a feed's closures share one byte budget (W01-W04), names are cut to b03MaxLabel bytes (C31, W17),
// numbering is linear, and a parser panic is a malformed document (W05). Payloads are the audit's
// (RW1, W2-1, R06, RW4) at a reduced root count that still overruns the budget many times over.

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"runtime"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

	"sidegate/internal/domain"
	"sidegate/internal/fetch"
)

// b03MaxLabel is how many bytes of a name the document keeps.
const b03MaxLabel = 256

// b03Serve serves body gzipped over TLS.
func b03Serve(t *testing.T, body []byte) *httptest.Server {
	t.Helper()
	var gz bytes.Buffer
	w := gzip.NewWriter(&gz)
	_, _ = w.Write(body)
	_ = w.Close()
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Encoding", "gzip")
		_, _ = w.Write(gz.Bytes())
	}))
	t.Cleanup(srv.Close)
	return srv
}

// b03Measure runs fn and reports what it allocated and its peak HeapInuse above the start.
func b03Measure(fn func()) (total, peak uint64) {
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
	fn()
	close(stop)
	<-done
	var after runtime.MemStats
	runtime.ReadMemStats(&after)
	if p := high.Load(); p > before.HeapInuse {
		peak = p - before.HeapInuse
	}
	return after.TotalAlloc - before.TotalAlloc, peak
}

func b03Live() int64 {
	runtime.GC()
	runtime.GC()
	var ms runtime.MemStats
	runtime.ReadMemStats(&ms)
	return int64(ms.HeapAlloc)
}

// b03Xray is a hops-long Xray dialerProxy chain whose every hop carries stream, dialed by roots roots.
func b03Xray(hops, roots int, stream string) []byte {
	var out []string
	for h := 1; h <= hops; h++ {
		via := ""
		if h < hops {
			via = fmt.Sprintf(`,"sockopt":{"dialerProxy":"h%d"}`, h+1)
		}
		out = append(out, fmt.Sprintf(`{"tag":"h%d","protocol":"trojan","settings":{"servers":[{"address":"1.1.1.%d","port":443,"password":"p"}]},"streamSettings":{%s%s}}`,
			h, h, stream, via))
	}
	for r := 1; r <= roots; r++ {
		out = append(out, fmt.Sprintf(`{"tag":"r%d","protocol":"trojan","settings":{"servers":[{"address":"2.2.%d.%d","port":%d,"password":"p"}]},"streamSettings":{"network":"tcp","security":"tls","tlsSettings":{"serverName":"r.example"},"sockopt":{"dialerProxy":"h1"}}}`,
			r, (r>>8)&0xff, r&0xff, 10000+r))
	}
	return []byte(`{"outbounds":[` + strings.Join(out, ",") + `]}`)
}

// b03SingBox is b03Xray in sing-box, each hop carrying fields.
func b03SingBox(hops, roots int, fields string) []byte {
	var out []string
	for h := 1; h <= hops; h++ {
		detour := ""
		if h < hops {
			detour = fmt.Sprintf(`,"detour":"h%d"`, h+1)
		}
		out = append(out, fmt.Sprintf(`{"type":"trojan","tag":"h%d","server":"1.1.1.%d","server_port":443,"password":"p",%s%s}`, h, h, fields, detour))
	}
	for r := 1; r <= roots; r++ {
		out = append(out, fmt.Sprintf(`{"type":"trojan","tag":"r%d","server":"2.2.%d.%d","server_port":%d,"password":"p","tls":{"enabled":true,"server_name":"r.example"},"detour":"h1"}`,
			r, (r>>8)&0xff, r&0xff, 10000+r))
	}
	return []byte(`{"outbounds":[` + strings.Join(out, ",") + `]}`)
}

func b03Headers(n int) []byte {
	hdr := make(map[string]string, n)
	for i := range n {
		hdr[fmt.Sprintf("X-%04d", i)] = "v"
	}
	out, _ := json.Marshal(hdr)
	return out
}

// W01-W04: every amplifying field of a shared hop, through Fetch as the daemon's fetch actor runs it.
// Each is refused whole, and what refusing it leaves live stays far under 64 MiB.
func TestB03_FeedClosureBudgetRefusesSharedHopAmplification(t *testing.T) {
	packed := strings.Repeat("a,", 4999) + "a"
	pin := strings.Repeat("ab", 32)
	pins := strings.Repeat(pin+",", 499) + pin
	var items []string
	for range 14 {
		items = append(items, fmt.Sprintf(`{"type":"str","packet":%q}`, strings.Repeat("A", 4096)))
	}
	mask := fmt.Sprintf(`{"tcp":[{"type":"header-custom","settings":{"clients":[[%s]]}}]}`, strings.Join(items, ","))
	ranges := `["1000-2000"` + strings.Repeat(`,"1000-2000"`, 15) + `]`
	fragment := `{"type":"fragment","settings":{"lengths":` + ranges + `,"delays":` + ranges + `}}`
	fragments := `{"tcp":[` + strings.Join(slices.Repeat([]string{fragment}, 8), ",") + `]}`
	hdr := b03Headers(1000)
	var clash strings.Builder
	clash.WriteString("proxies:\n")
	var hdrLines strings.Builder
	for i := range 1000 {
		fmt.Fprintf(&hdrLines, "        X-%04d: v\n", i)
	}
	for h := 1; h <= 7; h++ {
		fmt.Fprintf(&clash, "  - name: h%d\n    type: trojan\n    server: 1.1.1.%d\n    port: 443\n    password: p\n    sni: a.example\n    network: ws\n    ws-opts:\n      path: /\n      headers:\n%s", h, h, hdrLines.String())
		if h < 7 {
			fmt.Fprintf(&clash, "    dialer-proxy: h%d\n", h+1)
		}
	}
	for r := 1; r <= 200; r++ {
		fmt.Fprintf(&clash, "  - name: r%d\n    type: trojan\n    server: 2.2.%d.%d\n    port: %d\n    password: p\n    sni: r.example\n    dialer-proxy: h1\n", r, (r>>8)&0xff, r&0xff, 10000+r)
	}
	const w03 = "W03 xray finalmask"
	for _, c := range []struct {
		name string
		raw  []byte
	}{
		{"W01 sing-box alpn", b03SingBox(7, 200, fmt.Sprintf(`"tls":{"enabled":true,"server_name":"a.example","alpn":%q}`, packed))},
		{"W01 xray verifyPeerCertByName", b03Xray(7, 200, fmt.Sprintf(`"network":"tcp","security":"tls","tlsSettings":{"serverName":"x.example","verifyPeerCertByName":%q}`, packed))},
		{"W01 xray pinnedPeerCertSha256", b03Xray(7, 200, fmt.Sprintf(`"network":"tcp","security":"tls","tlsSettings":{"serverName":"x.example","pinnedPeerCertSha256":%q}`, pins))},
		{"W02 xray headers", b03Xray(7, 200, fmt.Sprintf(`"network":"ws","wsSettings":{"path":"/","headers":%s},"security":"tls","tlsSettings":{"serverName":"a.example"}`, hdr))},
		{"W02 sing-box headers", b03SingBox(7, 200, fmt.Sprintf(`"tls":{"enabled":true,"server_name":"a.example"},"transport":{"type":"ws","path":"/","headers":%s}`, hdr))},
		{"W02 clash headers", []byte(clash.String())},
		{w03, b03Xray(7, 200, fmt.Sprintf(`"network":"tcp","security":"tls","tlsSettings":{"serverName":"example.com"},"finalmask":%s`, mask))},
		// Fragment masks a feed may carry, which only their settings' cost puts over the budget.
		{"W03 xray fragment finalmask", b03Xray(7, 1000, fmt.Sprintf(`"network":"tcp","security":"tls","tlsSettings":{"serverName":"example.com"},"finalmask":%s`, fragments))},
		{"W04 xray path", b03Xray(7, 200, fmt.Sprintf(`"network":"ws","wsSettings":{"path":%q},"security":"tls","tlsSettings":{"serverName":"a.example"}`, "/"+strings.Repeat("p", 16<<10-1)))},
	} {
		t.Run(c.name, func(t *testing.T) {
			if int64(len(c.raw)) > DefaultLimits().DecodedBytes {
				t.Fatalf("payload %d bytes is over DecodedBytes", len(c.raw))
			}
			srv := b03Serve(t, c.raw)
			f := testFetcher(t, DefaultLimits())
			before := b03Live()
			r := fetchSource(t, f, srv.URL+"/sub/token", "", FetchState{})
			live := b03Live() - before
			runtime.KeepAlive(r)
			want := fetch.FailTooLarge
			if c.name == w03 { // B13 refuses a feed's header-custom before the budget counts it.
				want = fetch.FailNoUsableEntries
			}
			if r.Outcome != fetch.FetchFailed || r.Next.Status().FailureCode != want {
				t.Fatalf("outcome=%v failure=%q entries=%d live=%d MiB, want refused as %s",
					r.Outcome, r.Next.Status().FailureCode, len(r.Document.Entries()), live>>20, want)
			}
			if live > 64<<20 {
				t.Fatalf("refusing held %d MiB live", live>>20)
			}
		})
	}
}

// The closure budget is a feed's alone (C42): pasted text keeps the raw budget it had and nothing more.
func TestB03_PastedTextHasNoClosureBudget(t *testing.T) {
	packed := strings.Repeat("a,", 4999) + "a"
	raw := b03Xray(7, 40, fmt.Sprintf(`"network":"tcp","security":"tls","tlsSettings":{"serverName":"x.example","verifyPeerCertByName":%q}`, packed))
	if _, err := Parse(raw, Detect, Limits{}); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("feed: err=%v, want ErrTooLarge", err)
	}
	doc, err := ParsePasted(string(raw), Limits{})
	if err != nil || len(doc.Entries()) != 40 {
		t.Fatalf("paste: err=%v entries=%d, want 40 servers", err, len(doc.Entries()))
	}
}

// RW1's paste stays refused by the raw budget, as before B03.
func TestB03_PastedSharedHopRefusedByRawBudget(t *testing.T) {
	packed := strings.Repeat("a,", 4999) + "a"
	raw := b03Xray(7, 2000, fmt.Sprintf(`"network":"tcp","security":"tls","tlsSettings":{"serverName":"x.example","verifyPeerCertByName":%q}`, packed))
	if _, err := ParsePasted(string(raw), Limits{}); err != ErrTooLarge {
		t.Fatalf("pasted shared-hop fan-out: err=%v, want ErrTooLarge", err)
	}
}

// A feed under the budget, its hops shared as providers share them, still parses whole.
func TestB03_FeedUnderClosureBudgetParses(t *testing.T) {
	raw := b03Xray(7, 2000, `"network":"ws","wsSettings":{"path":"/ws","headers":{"X-A":"1","X-B":"2"}},"security":"tls","tlsSettings":{"serverName":"x.example","alpn":["h2","http/1.1"]}`)
	doc, err := Parse(raw, Detect, Limits{})
	if err != nil || len(doc.Entries()) != 2000 {
		t.Fatalf("err=%v entries=%d, want 2000 servers", err, len(doc.Entries()))
	}
}

func b03Cut(t *testing.T, what, s string) {
	t.Helper()
	if len(s) > b03MaxLabel || !utf8.ValidString(s) || len(s) < b03MaxLabel-utf8.UTFMax {
		t.Fatalf("%s: %d bytes, valid UTF-8 %v; want cut to at most %d bytes on a rune boundary", what, len(s), utf8.ValidString(s), b03MaxLabel)
	}
}

// C31 and W17: remarks, a root's tag, a skipped outbound's tag and a share link's name are cut to
// b03MaxLabel bytes on a rune boundary, in a feed and in a paste alike, and never refused.
func TestB03_LabelsCutOnRuneBoundary(t *testing.T) {
	long := "a" + strings.Repeat("é", 4<<10) // Byte b03MaxLabel falls inside an é.
	xray := fmt.Sprintf(`{"remarks":%q,"outbounds":[{"tag":%q,"protocol":"trojan","settings":{"servers":[{"address":"1.2.3.4","port":443,"password":"p"}]}},{"tag":%q,"protocol":"freedom"}]}`,
		long, long+"root", long+"helper")
	for _, pasted := range []bool{false, true} {
		b := &builder{limits: DefaultLimits().withDefaults(), elements: 16000}
		if pasted {
			b.rawBytes = DefaultLimits().DecodedBytes
		}
		if err := b.parse([]byte(xray), Detect, true); err != nil {
			t.Fatalf("pasted=%v: %v", pasted, err)
		}
		c := b.doc.configs[0]
		b03Cut(t, "remarks", c.name)
		b03Cut(t, "root tag", b.doc.entries[0].Seen[0].Tag)
		b03Cut(t, "skipped tag", c.skipped[0].Tag)
	}
	doc, err := Parse([]byte("trojan://p@1.2.3.4:443#"+strings.Repeat("%C3%A9", 4<<10)), Detect, Limits{})
	if err != nil {
		t.Fatal(err)
	}
	b03Cut(t, "share link name", doc.entries[0].Seen[0].ConfigName)
	b03Cut(t, "share link label", doc.entries[0].Label)
}

// C31 at R06's scale: 100 servers under one 1 MiB remarks, and 2,000 under 4 KiB, hold little.
func TestB03_SharedRemarksHoldLittle(t *testing.T) {
	feed := func(n, l int) []byte {
		var b strings.Builder
		fmt.Fprintf(&b, `{"remarks":%q,"outbounds":[`, strings.Repeat("A", l))
		for i := range n {
			if i > 0 {
				b.WriteByte(',')
			}
			fmt.Fprintf(&b, `{"protocol":"trojan","settings":{"servers":[{"address":"1.2.3.4","port":%d,"password":"pw"}]}}`, 1000+i)
		}
		b.WriteString("]}")
		return []byte(b.String())
	}
	for _, c := range []struct{ n, l int }{{100, 1 << 20}, {2000, 4 << 10}} {
		srv := b03Serve(t, feed(c.n, c.l))
		f := testFetcher(t, DefaultLimits())
		var r Refresh
		total, peak := b03Measure(func() { r = fetchSource(t, f, srv.URL+"/sub/token", "", FetchState{}) })
		if r.Outcome != fetch.Updated || len(r.Document.Entries()) != c.n {
			t.Fatalf("N=%d: outcome=%v entries=%d", c.n, r.Outcome, len(r.Document.Entries()))
		}
		if total > 64<<20 || peak > 64<<20 {
			t.Fatalf("N=%d L=%d: allocated %d MiB, peak %d MiB, want under 64", c.n, c.l, total>>20, peak>>20)
		}
	}
}

// number gives one label's servers 2, 3 and on in identity order, skipping labels others ask for,
// in a number of allocations linear in the servers.
func TestB03_NumberIsLinear(t *testing.T) {
	identity := func(i int) domain.Identity {
		var id domain.Identity
		id.Strong[0], id.Strong[1] = byte(i>>8), byte(i)
		return id
	}
	a, _ := domain.NewName("A", "")
	a2, _ := domain.NewName("A 2", "")
	servers := []named{{name: a}, {name: a}, {name: a2}, {name: a}}
	number(servers, []domain.Identity{identity(0), identity(1), identity(2), identity(3)})
	var got []string
	for _, n := range servers {
		got = append(got, n.numbered())
	}
	if strings.Join(got, "|") != "A|A 3|A 2|A 4" {
		t.Fatalf("numbered %q", got)
	}
	const n = 5000
	ids := make([]domain.Identity, n)
	for i := range ids {
		ids[i] = identity(i)
	}
	allocs := testing.AllocsPerRun(1, func() {
		servers := make([]named, n)
		for i := range servers {
			servers[i].name = a
		}
		number(servers, ids)
	})
	if allocs > 20*n {
		t.Fatalf("numbering %d servers of one label took %.0f allocations, want linear", n, allocs)
	}
}

const b03PanicBody = "trojan://p@1.2.3.4:443#Edge"

// W05: a document that panics a parser is malformed, on a feed and on a paste alike. A country rule
// with no pattern panics inside parse, past its recover, once the document has an entry to name.
func TestB03_ParsePanicIsMalformed(t *testing.T) {
	for _, pasted := range []bool{false, true} {
		if _, err := parse([]byte(b03PanicBody), Detect, Limits{}, &countryResolver{}, parseOptions{pasted: pasted}); err != nil {
			t.Fatalf("pasted=%v: body without the broken rule: err=%v, want nil", pasted, err)
		}
		countries := &countryResolver{rules: []countryRule{{code: "DE"}}}
		run := func() error {
			_, err := parse([]byte(b03PanicBody), Detect, Limits{}, countries, parseOptions{pasted: pasted})
			return err
		}
		var err error
		func() {
			defer func() {
				if p := recover(); p != nil {
					err = fmt.Errorf("panicked: %v", p)
				}
			}()
			err = run()
		}()
		if !errors.Is(err, ErrMalformed) {
			t.Fatalf("pasted=%v: err=%v, want ErrMalformed", pasted, err)
		}
	}
}
