package rulelist

// B04: a hostile list's body is refused or read within a small live heap, however it amplifies:
// a compiled trie's shared prefixes (C24), a sing-box rule-set of many small rules (C25), a hosts
// line of many short names (W06); and a panic while reading one fails it as malformed (W05).

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net/http"
	"runtime"
	"runtime/metrics"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"sidegate/internal/domain"
	"sidegate/internal/fetch"
)

// b04PeakLive runs fn and is the most the heap the collector last marked held over what it held
// before, sampled while fn runs and once after it.
func b04PeakLive(fn func()) uint64 {
	runtime.GC()
	runtime.GC()
	sample := []metrics.Sample{{Name: "/gc/heap/live:bytes"}}
	metrics.Read(sample)
	base := sample[0].Value.Uint64()
	var peak uint64
	var mu sync.Mutex
	stop := make(chan struct{})
	var wg sync.WaitGroup
	wg.Go(func() {
		local := []metrics.Sample{{Name: "/gc/heap/live:bytes"}}
		tick := time.NewTicker(time.Millisecond)
		defer tick.Stop()
		for {
			metrics.Read(local)
			mu.Lock()
			peak = max(peak, local[0].Value.Uint64())
			mu.Unlock()
			select {
			case <-stop:
				return
			case <-tick.C:
			}
		}
	})
	fn()
	runtime.GC()
	close(stop)
	wg.Wait()
	metrics.Read(sample)
	peak = max(peak, sample[0].Value.Uint64())
	return peak - min(peak, base)
}

// b04PrefixBomb is a LOUDS trie of 750,000 keys, maxKeys of them, that share a 240-byte prefix: about
// 1 MiB that names some 180 MiB, each key a valid host name.
func b04PrefixBomb() (leaves, bitmap []uint64, labels []byte, leafCount int) {
	const chain = 240
	const b1, b2, b3, b4 = 25, 25, 25, 48
	leafCount = b1 * b2 * b3 * b4
	labels = make([]byte, 0, chain+b1+b1*b2+b1*b2*b3+leafCount)
	grow := func(bm *[]uint64, i int) {
		for len(*bm) <= i>>6 {
			*bm = append(*bm, 0)
		}
	}
	set := func(bm *[]uint64, i int) {
		grow(bm, i)
		(*bm)[i>>6] |= 1 << uint(i&63)
	}
	bit := 0
	node := func(degree int, base byte) {
		for i := range degree {
			grow(&bitmap, bit)
			bit++
			labels = append(labels, base+byte(i))
		}
		set(&bitmap, bit)
		bit++
	}
	for i := range chain {
		c := byte('A')
		if i%50 == 49 {
			c = '.'
		}
		node(1, c)
	}
	node(b1, 'a')
	for range b1 {
		node(b2, 'a')
	}
	for range b1 * b2 {
		node(b3, 'a')
	}
	for range b1 * b2 * b3 {
		node(b4, '0')
	}
	first := 1 + chain + b1 + b1*b2 + b1*b2*b3
	for i := range leafCount {
		set(&leaves, first+i)
		set(&bitmap, bit)
		bit++
	}
	return leaves, bitmap, labels, leafCount
}

func b04BombMRS() string {
	leaves, bitmap, labels, n := b04PrefixBomb()
	b := mrsHeader(mrsDomain, n)
	for _, words := range [][]uint64{leaves, bitmap} {
		u64(b, uint64(len(words)))
		binary.Write(b, binary.BigEndian, words)
	}
	u64(b, uint64(len(labels)))
	b.Write(labels)
	return zstdded(b.Bytes())
}

func b04BombSRS() string {
	leaves, bitmap, labels, _ := b04PrefixBomb()
	return srsFile(3, srsDefault(false, func(b *bytes.Buffer) {
		b.WriteByte(srsDomain)
		b.WriteByte(0)
		for _, words := range [][]uint64{leaves, bitmap} {
			uvarint(b, uint64(len(words)))
			binary.Write(b, binary.BigEndian, words)
		}
		uvarint(b, uint64(len(labels)))
		b.Write(labels)
	}))
}

func b04Gzipped(raw string) []byte {
	var gz bytes.Buffer
	zw, _ := gzip.NewWriterLevel(&gz, gzip.BestCompression)
	zw.Write([]byte(raw))
	zw.Close()
	return gz.Bytes()
}

// b04Read serves body, gzipped when it says so, and reads it as a single list, measuring the read.
func b04Read(t *testing.T, path string, body []byte, gzipped bool) (SourceRead, uint64) {
	t.Helper()
	f, srv := served(t, func(w http.ResponseWriter, _ *http.Request) {
		if gzipped {
			w.Header().Set("Content-Encoding", "gzip")
		}
		w.Write(body)
	})
	var got SourceRead
	peak := b04PeakLive(func() {
		got = f.Read(context.Background(), SourceRequest{Basis: SourceBasis{Source: "s1", Revision: 1},
			Location: domain.NewSecret(srv.URL + path), Holds: domain.HoldsSingle})
	})
	return got, peak
}

const b04SmallHeap = 64 << 20

// C24: a 1.2 KiB .mrs or 3.3 KiB .srs whose keys share one long prefix is refused before it holds
// what its keys spell out.
func TestB04_ACompiledPrefixBombIsRefusedWithinASmallHeap(t *testing.T) {
	for name, payload := range map[string]string{".mrs": b04BombMRS(), ".srs": b04BombSRS()} {
		if len(payload) > 4<<10 {
			t.Fatalf("%s: payload %d B", name, len(payload))
		}
		got, peak := b04Read(t, "/x"+name, []byte(payload), false)
		t.Logf("%s body=%d B: outcome=%v failure=%q peakLive=%d MiB", name, len(payload), got.Outcome, got.Next.Failure, peak>>20)
		if got.Outcome != fetch.FetchFailed || !slices.Contains([]string{string(fetch.FailTooLarge), string(fetch.FailTooManyEntries)}, got.Next.Failure) {
			t.Errorf("%s: outcome %v failure %q", name, got.Outcome, got.Next.Failure)
		}
		if peak > b04SmallHeap {
			t.Errorf("%s: held %d MiB live", name, peak>>20)
		}
	}
}

// C24: the walk stops at maxKeys, not one past it, and a key that is no host name is never stored.
func TestB04_TheKeyCapsHoldAsTheKeysAreStored(t *testing.T) {
	c := newCollector(context.Background())
	for i := range maxKeys - 1 {
		if err := c.unmatched(Invalid); err != nil {
			t.Fatalf("key %d: %v", i, err)
		}
	}
	if err := c.unmatched(Invalid); !errors.Is(err, ErrTooManyEntries) {
		t.Errorf("key maxKeys: %v", err)
	}
	c = newCollector(context.Background())
	for _, name := range []string{"bad_name.example", strings.Repeat("a", maxLabel+1) + ".example", "-x.example"} {
		if err := c.full(name); err != nil {
			t.Fatal(err)
		}
	}
	if len(c.exact) != 0 || c.skipped != skips(0, 0, 3) {
		t.Errorf("stored %v, skipped %+v", c.exact, c.skipped)
	}
}

// C25: an 8 MiB sing-box rule-set of a million one-field rules, 12 KiB gzipped, is read one rule at
// a time.
func TestB04_ASingBoxRuleSetBombIsReadWithinASmallHeap(t *testing.T) {
	const item = `{"a":0},`
	var b strings.Builder
	b.WriteString(`{"rules":[`)
	b.WriteString(strings.Repeat(item, (MaxRemoteBytes-32)/len(item)))
	b.WriteString(`{"a":0}]}`)
	body := b04Gzipped(b.String())
	got, peak := b04Read(t, "/x.json", body, true)
	t.Logf("json gz=%d B: outcome=%v failure=%q peakLive=%d MiB", len(body), got.Outcome, got.Next.Failure, peak>>20)
	if got.Outcome != fetch.FetchFailed || got.Next.Failure != string(fetch.FailNoUsableEntries) {
		t.Errorf("outcome %v failure %q", got.Outcome, got.Next.Failure)
	}
	if peak > b04SmallHeap {
		t.Errorf("held %d MiB live", peak>>20)
	}
}

// W06: an 8 MiB hosts line of short names, 8 KiB gzipped, is read within a small heap.
func TestB04_AHostsLineOfManyNamesIsReadWithinASmallHeap(t *testing.T) {
	const prefix, token = "0.0.0.0 ", "AA "
	raw := prefix + strings.Repeat(token, (MaxRemoteBytes-len(prefix)-16)/len(token)) + "ok.example\n"
	got, peak := b04Read(t, "/hosts.txt", b04Gzipped(raw), true)
	t.Logf("hosts: outcome=%v failure=%q peakLive=%d MiB", got.Outcome, got.Next.Failure, peak>>20)
	if got.Outcome != fetch.Updated || !slices.Equal(got.Single.Domains, []string{"full:ok.example"}) {
		t.Errorf("%+v", got.Next)
	}
	if peak > 48<<20 {
		t.Errorf("held %d MiB live", peak>>20)
	}
}

// W06, C25: a large body that is no compiled rule-set is parsed through the heavy gate too; a small one
// is not.
func TestB04_ALargeTextOrJSONBodyWaitsForTheGate(t *testing.T) {
	f := NewFetcher(t.TempDir(), nil)
	f.heavy <- struct{}{} // Another decoding holds the gate.
	defer func() { <-f.heavy }()
	for name, body := range map[string]string{
		"hosts": "0.0.0.0 " + strings.Repeat("a.example ", MaxProfileBytes/10+1),
		"json":  `{"rules":[` + strings.Repeat(`{"domain":"a.example"},`, MaxProfileBytes/23+1) + `{}]}`,
		"lines": strings.Repeat("a.example\n", MaxProfileBytes/10+1),
	} {
		ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
		_, _, err := f.single(ctx, bufio.NewReader(strings.NewReader(body)))
		cancel()
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Errorf("%s: parsed beside another decoding: %v", name, err)
		}
	}
	for _, body := range []string{"example.com\n", `{"rules":[{"domain":"a.example"}]}`} {
		if got, _, err := f.single(context.Background(), bufio.NewReader(strings.NewReader(body))); err != nil || len(got.Domains) != 1 {
			t.Errorf("a small list beside a decoding: %+v, %v", got, err)
		}
	}
}

// A streamed rule-set still never broadens a rule: a conditional, logical or inverted one is skipped
// whole, wherever its condition stands among its fields, and refused when pasted.
func TestB04_ConditionalAndInvertedRulesStayFailClosed(t *testing.T) {
	json := `{"version":2,"rules":[
		{"domain":["ok.example"],"ip_cidr":"203.0.113.0/24"},
		{"domain":["port.example"],"port":[443]},
		{"port":[443],"domain_suffix":"port2.example"},
		{"type":"logical","mode":"and","rules":[{"domain":"logical.example"}]},
		{"domain":"invert.example","invert":true},
		{"domain":"empty.example","port":[],"invert":false,"network":"","x":null,"y":{}},
		null
	]}`
	p, err := Parse(json, false)
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{"full:empty.example", "full:ok.example"}; !slices.Equal(p.Domains, want) || !slices.Equal(p.IPs, []string{"203.0.113.0/24"}) || p.Skipped != skips(0, 0, 4) {
		t.Errorf("read %+v", p)
	}
	if _, err := Parse(json, true); !errors.As(err, new(LineError)) || err.(LineError).Fault != Conditional {
		t.Errorf("pasted: %v", err)
	}
	for _, bad := range []string{`{"rules":[{"domain":"a.example"},5]}`, `{"rules":{}}`, `{"version":"x","rules":[{"domain":"a.example"}]}`, `{"rules":[{"domain":"a.example"}]} x`} {
		if _, err := Parse(bad, false); !errors.Is(err, ErrNoEntries) {
			t.Errorf("%s: %v", bad, err)
		}
	}
	if p, err := Parse(`{"rules":[{"domain":["a.example",5]},{"domain":"b.example"}]}`, false); err != nil || !slices.Equal(p.Domains, []string{"full:b.example"}) || p.Skipped != skips(0, 0, 1) {
		t.Errorf("a rule of a wrong type: %+v, %v", p, err)
	}
	inverted := srsFile(3,
		srsDefault(true, func(b *bytes.Buffer) { b.WriteByte(srsDomain); srsTrie(b, "inverted.example") }),
		srsLogical(srsDefault(false, func(b *bytes.Buffer) { b.WriteByte(srsDomain); srsTrie(b, "logical.example") })),
		srsDefault(false, func(b *bytes.Buffer) { b.WriteByte(srsDomain); srsTrie(b, "kept.example") }))
	if p, err := Parse(inverted, false); err != nil || !slices.Equal(p.Domains, []string{"full:kept.example"}) || p.Skipped != skips(0, 0, 2) {
		t.Errorf("srs: %+v, %v", p, err)
	}
}

// panicky is a body whose read panics, as a decoder fault would.
type panicky struct{}

func (panicky) Read([]byte) (int, error) { panic("decoder fault") }

type panicTransport struct{}

func (panicTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	return &http.Response{StatusCode: http.StatusOK, Header: http.Header{}, Body: io.NopCloser(panicky{}), Request: r, ContentLength: -1}, nil
}

// W05: a panic while a feed is read fails that read as malformed, and the reader goes on.
func TestB04_APanicWhileReadingFailsTheReadAsMalformed(t *testing.T) {
	f := NewFetcher(t.TempDir(), nil)
	f.now = func() time.Time { return t0 }
	f.client.Direct().Transport = panicTransport{}
	var got SourceRead
	func() {
		defer func() {
			if r := recover(); r != nil {
				t.Fatalf("the panic escaped Read: %v", r)
			}
		}()
		got = f.Read(context.Background(), SourceRequest{Basis: SourceBasis{Source: "s1", Revision: 1},
			Location: domain.NewSecret("https://list.example/x.txt"), State: domain.FeedFetch{Failures: 1}})
	}()
	if got.Outcome != fetch.FetchFailed || got.Next.Failure != string(fetch.FailMalformed) || got.Next.Failures != 2 ||
		got.Next.CheckedAt != t0 || got.Basis != (SourceBasis{Source: "s1", Revision: 1}) {
		t.Errorf("%+v", got)
	}
}
