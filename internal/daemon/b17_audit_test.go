package daemon

// B17: the v0.2.0 audit's daemon probes (refs/audit/v0.2.0/P1, RW1 and RW5), inverted to assert the
// fix. W23 and W24 at the scale B06 chose live in b06_events_test.go.

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/netip"
	"os"
	goruntime "runtime"
	"slices"
	"strings"
	"testing"

	"sidegate/internal/catalogue"
	"sidegate/internal/domain"
)

// p1Case is one paste of P1's corpus (testdata/p1-v010-corpus.json.gz): its text, whether v0.1.0
// (0ee42e30) accepted it, and each server v0.1.0 kept of it as v0.1.0's stored body, whose hops the
// test reads only to sort the servers it expects a paste and a feed to keep.
type p1Case struct {
	Name     string `json:"name"`
	Text     string `json:"text"`
	Accepted bool   `json:"accepted"`
	Lineages []struct {
		ID    string `json:"id"`
		Body  []byte `json:"body"`
		Label string `json:"label"`
	} `json:"lineages"`
}

func p1Corpus(t *testing.T) []p1Case {
	t.Helper()
	gz, err := os.ReadFile("testdata/p1-v010-corpus.json.gz")
	if err != nil {
		t.Fatal(err)
	}
	r, err := gzip.NewReader(bytes.NewReader(gz))
	if err != nil {
		t.Fatal(err)
	}
	raw, err := io.ReadAll(r)
	if err != nil {
		t.Fatal(err)
	}
	var cases []p1Case
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	return cases
}

// p1Hop is what p1Kind reads of a hop v0.1.0 stored.
type p1Hop struct {
	Host      string `json:"host"`
	Transport struct {
		Salamander string `json:"salamander"`
		TCPMasks   []struct {
			Type string `json:"type"`
		} `json:"tcpMasks"`
	} `json:"transport"`
	TLS struct {
		ECHConfigList string
	} `json:"tls"`
}

// p1Kind sorts a server v0.1.0 stored: a panel's notice at an unspecified address, which HEAD skips
// in a paste and a feed alike; a Hysteria2 server whose Salamander password is shorter than the
// core's 4 bytes, which HEAD refuses in both; one the feed rules refuse (C12: a non-public or local
// host, a socket path, header-custom; C13: an ECH config that is no static list); or an ordinary one.
func p1Kind(t *testing.T, body []byte) string {
	var stored struct {
		Hops []p1Hop `json:"hops"`
	}
	if err := json.Unmarshal(body, &stored); err != nil || len(stored.Hops) == 0 {
		t.Fatalf("stored body: %v", err)
	}
	for _, h := range stored.Hops {
		host := strings.Trim(strings.TrimSpace(h.Host), "[]")
		if ip, err := netip.ParseAddr(host); err == nil && ip.Unmap().IsUnspecified() {
			return "notice"
		}
		if p := h.Transport.Salamander; p != "" && len(p) < 4 {
			return "short"
		}
	}
	for _, h := range stored.Hops {
		host := strings.Trim(strings.TrimSpace(h.Host), "[]")
		ip, err := netip.ParseAddr(host)
		if err == nil && (ip.IsPrivate() || ip.IsLoopback() || ip.IsLinkLocalUnicast() || netip.MustParsePrefix("100.64.0.0/10").Contains(ip.Unmap())) ||
			strings.EqualFold(host, "localhost") || strings.HasPrefix(host, "/") || strings.HasPrefix(host, "@") {
			return "hostile"
		}
		for _, m := range h.Transport.TCPMasks {
			if m.Type == domain.MaskHeaderCustom {
				return "hostile"
			}
		}
		if e := h.TLS.ECHConfigList; e != "" {
			if _, err := base64.StdEncoding.DecodeString(e); err != nil {
				return "hostile"
			}
		}
	}
	return "ordinary"
}

// P1's corpus of pastes v0.1.0 accepted (LAN and loopback servers, ECH from a resolver, header-custom,
// shared hops, long remarks, every format), read by HEAD. Pasted, every server but a panel's notice
// and a Salamander password too short for the core is kept; as a feed, the ones the C12 and C13 rules
// name are refused, each with its reason, and every other server is kept.
func TestB17P1PastesKeepWhatFeedsRefuse(t *testing.T) {
	cases := p1Corpus(t)
	if len(cases) != 31 {
		t.Fatalf("corpus holds %d cases, want 31", len(cases))
	}
	hostileSeen := 0
	for _, c := range cases {
		t.Run(c.Name, func(t *testing.T) {
			if !c.Accepted {
				t.Fatal("the corpus holds only pastes v0.1.0 accepted")
			}
			kinds := map[string]int{}
			for _, l := range c.Lineages {
				kinds[p1Kind(t, l.Body)]++
			}
			hostileSeen += kinds["hostile"]
			kept := kinds["ordinary"] + kinds["hostile"]

			pasted, err := catalogue.ParsePasted(c.Text, catalogue.Limits{})
			if kept == 0 {
				if err != catalogue.ErrNoUsableEntries {
					t.Fatalf("pasted notices alone: err = %v, want %v", err, catalogue.ErrNoUsableEntries)
				}
			} else if err != nil || p1Known(pasted.Entries()) != kept {
				t.Fatalf("pasted: err = %v, %d servers, want the %d of %d v0.1.0 kept that are no notice nor short Salamander", err, p1Known(pasted.Entries()), kept, len(c.Lineages))
			}

			feed, err := catalogue.Parse([]byte(c.Text), catalogue.Detect, catalogue.Limits{})
			if kinds["ordinary"] == 0 {
				if err != catalogue.ErrNoUsableEntries {
					t.Fatalf("feed: err = %v, want %v", err, catalogue.ErrNoUsableEntries)
				}
			} else if err != nil || p1Known(feed.Entries()) != kinds["ordinary"] {
				t.Fatalf("feed: err = %v, %d servers, want the %d ordinary ones", err, p1Known(feed.Entries()), kinds["ordinary"])
			}
			refused, short := 0, 0
			for _, d := range feed.Diagnostics() {
				if d.Code == catalogue.CodeUnsupportedOption && slices.Contains([]string{"address", "finalmask.header-custom", "echConfigList"}, d.Field) {
					refused++
				}
				if d.Code == catalogue.CodeUnsupportedOption && d.Field == "finalmask.salamander" {
					short++
				}
			}
			if refused != kinds["hostile"] || short != kinds["short"] {
				t.Fatalf("feed refused %d servers for the C12 and C13 rules and %d for a short Salamander (%v), want %d and %d",
					refused, short, feed.Diagnostics(), kinds["hostile"], kinds["short"])
			}
		})
	}
	if hostileSeen == 0 {
		t.Fatal("no case holds a server the feed rules refuse")
	}
}

// p1Known counts the entries v0.1.0 could have kept: it had no HTTPUpgrade, so a server with a hop on
// it is one HEAD keeps beside them.
func p1Known(entries []catalogue.Entry) int {
	n := 0
	for _, e := range entries {
		_, hops := e.Server.Closure()
		if !slices.ContainsFunc(hops, func(h domain.Hop) bool { return h.Transport.Kind == domain.HTTPUpgrade }) {
			n++
		}
	}
	return n
}

// b17Chain is RW1's Xray dialerProxy chain: hops shared hops each carrying stream, dialed by roots roots.
func b17Chain(hops, roots int, stream string) []byte {
	var out []string
	for h := 1; h <= hops; h++ {
		via := ""
		if h < hops {
			via = fmt.Sprintf(`,"sockopt":{"dialerProxy":"h%d"}`, h+1)
		}
		out = append(out, fmt.Sprintf(`{"tag":"h%d","protocol":"trojan","settings":{"servers":[{"address":"1.1.1.%d","port":443,"password":"p"}]},"streamSettings":{%s%s}}`, h, h, stream, via))
	}
	for r := 1; r <= roots; r++ {
		out = append(out, fmt.Sprintf(`{"tag":"r%d","protocol":"trojan","settings":{"servers":[{"address":"2.2.%d.%d","port":%d,"password":"p"}]},"streamSettings":{"network":"tcp","security":"tls","tlsSettings":{"serverName":"r.example"},"sockopt":{"dialerProxy":"h1"}}}`,
			r, (r>>8)&0xff, r&0xff, 10000+r))
	}
	return []byte(`{"outbounds":[` + strings.Join(out, ",") + `]}`)
}

func b17Live() int64 {
	goruntime.GC()
	goruntime.GC()
	var ms goruntime.MemStats
	goruntime.ReadMemStats(&ms)
	return int64(ms.HeapAlloc)
}

// W03 and W04: RW1 committed a shared-hop feed to state.db (1.75 GiB of rows at full scale) and
// restarted on it (1.81 GiB live at boot). RW1's payloads are refused now; the largest such feed the
// closure budget admits stores and boots within a small heap.
func TestB17SharedHopFeedPersistsAndBootsSmall(t *testing.T) {
	path16k := `"network":"ws","wsSettings":{"path":"/` + strings.Repeat("p", 16<<10-1) + `"},"security":"tls","tlsSettings":{"serverName":"a.example"}`
	items := make([]string, 14)
	for i := range items {
		items[i] = fmt.Sprintf(`{"type":"str","packet":%q}`, strings.Repeat("A", 4096))
	}
	mask := `"network":"tcp","security":"tls","tlsSettings":{"serverName":"example.com"},"finalmask":{"tcp":[{"type":"header-custom","settings":{"clients":[[` +
		strings.Join(items, ",") + `]]}}]}`
	for name, raw := range map[string][]byte{"W04 16 KiB path, 2,000 roots": b17Chain(7, 2000, path16k), "W03 header-custom, 200 roots": b17Chain(7, 200, mask)} {
		if _, err := catalogue.Parse(raw, catalogue.Detect, catalogue.DefaultLimits()); err == nil {
			t.Errorf("%s: RW1's feed parsed", name)
		}
	}

	// About 1 KiB of path per hop: 2,000 roots of 7 hops, just inside the closure budget.
	raw := b17Chain(7, 2000, `"network":"ws","wsSettings":{"path":"/`+strings.Repeat("p", 1000)+`"},"security":"tls","tlsSettings":{"serverName":"a.example"}`)
	doc, err := catalogue.Parse(raw, catalogue.Detect, catalogue.DefaultLimits())
	if err != nil || len(doc.Entries()) != 2000 {
		t.Fatalf("a feed inside the budget: err = %v, %d servers", err, len(doc.Entries()))
	}
	ctx := context.Background()
	dir := t.TempDir()
	r := newRig(t, dir)
	remoteSource(t, r, "s")
	refreshed(t, r.c, "s", doc, r.clock)
	doc = catalogue.Document{}
	var rows int
	var sum int64
	if err := r.app.state.reader.QueryRowContext(ctx, `SELECT count(*), sum(length(body)) FROM lineages WHERE source='s'`).Scan(&rows, &sum); err != nil {
		t.Fatal(err)
	}
	r.close()
	before := b17Live()
	again := newRig(t, dir)
	live := b17Live() - before
	defer again.close()
	t.Logf("rows=%d bodies=%d MiB bootLive=%d MiB", rows, sum>>20, live>>20)
	if rows != 2000 || len(again.c.world.catalogue.Source("s")) < 2000 {
		t.Fatalf("stored %d lineages, recovered %d, want 2000", rows, len(again.c.world.catalogue.Source("s")))
	}
	if sum > 64<<20 {
		t.Errorf("stored %d MiB of lineage bodies, want under 64", sum>>20)
	}
	if live > 64<<20 {
		t.Errorf("booting held %d MiB live, want under 64", live>>20)
	}
	goruntime.KeepAlive(again)
}

// W23 at RW5's own scale: GET api/replaced over 200 rows, each naming 2,000 replaced servers with
// 200-byte labels (RW5: +387 MiB live).
func TestB17ReplacedLiveHeapAtAuditScale(t *testing.T) { b06ReplacedHeap(t, 200, maxSwitchEvents) }
