package catalogue

import (
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"sidegate/internal/domain"
)

// sameServer is a feed of n configs that each list one and the same server.
func sameServer(n int, name func(int) string) []byte {
	out := make([]string, n)
	for i := range out {
		out[i] = fmt.Sprintf(`{"remarks":%q,"outbounds":[{"tag":"p","protocol":"trojan","settings":{"address":"a.example.net","port":443,"password":"pw"}}]}`, name(i))
	}
	return []byte("[" + strings.Join(out, ",") + "]")
}

// A feed of as many configs as one may list, all of one server, reconciles in room that grows with its
// configs and not with their pairs. Read again it changes nothing: each config keeps the key at its place.
func TestConfigsOfOneServerReconcileInLinearRoom(t *testing.T) {
	doc, err := Parse(sameServer(2000, func(int) string { return "" }), Detect, Limits{})
	if err != nil || len(doc.entries) != 1 || len(doc.configs) != 2000 {
		t.Fatalf("err=%v entries=%d configs=%d", err, len(doc.entries), len(doc.configs))
	}
	first := Reconcile(nil, doc, source, 1, 1, t0, grace)
	previous := []domain.Lineage{first.Changes[0].Lineage}
	var again Reconciliation
	start := time.Now()
	total, peak := b03Measure(func() { again = Reconcile(previous, doc, source, 2, 2, t0.Add(time.Minute), grace) })
	t.Logf("%v, allocated %d MiB, peak %d MiB", time.Since(start).Round(time.Millisecond), total>>20, peak>>20)
	if total > 48<<20 || peak > 32<<20 {
		t.Errorf("allocated %d MiB, peak %d MiB", total>>20, peak>>20)
	}
	if len(again.Changes) != 0 || len(again.Restated) != 0 {
		t.Errorf("the same document again: %d changes, %d restated", len(again.Changes), len(again.Restated))
	}
	keys := map[domain.LineageID]bool{}
	for i, c := range again.Feed.Configs {
		if c.Key != first.Feed.Configs[i].Key {
			t.Fatalf("config %d went from the key %s to %s", i, first.Feed.Configs[i].Key, c.Key)
		}
		keys[c.Key] = true
	}
	if len(keys) != 2000 {
		t.Errorf("%d keys for 2000 configs", len(keys))
	}
}

// Past maxClaims configs of one server, a name still tells a config's key wherever the document moves it.
func TestANamedConfigKeepsItsKeyAmongManyOfItsServer(t *testing.T) {
	const n = 3 * maxClaims
	read := func(names ...int) Document {
		doc, err := Parse(sameServer(len(names), func(i int) string { return fmt.Sprint("config ", names[i]) }), Detect, Limits{})
		if err != nil {
			t.Fatal(err)
		}
		return doc
	}
	var order []int
	for i := range n {
		order = append(order, i)
	}
	first := Reconcile(nil, read(order...), source, 1, 1, t0, grace)
	slices.Reverse(order)
	again := Reconcile([]domain.Lineage{first.Changes[0].Lineage}, read(order...), source, 2, 2, t0.Add(time.Minute), grace)
	for i, c := range again.Feed.Configs {
		if was := first.Feed.Configs[n-1-i]; c.Name != was.Name || c.Key != was.Key {
			t.Fatalf("%q has the key %s, was %q at %s", c.Name, c.Key, was.Name, was.Key)
		}
	}
}

// Every server a feed lists may dial through one hop that is costly to read and takes little room once
// read, or none for being refused. It is read once in every format, so reading costs what the document's
// size does.
func TestASharedHopIsReadOnce(t *testing.T) {
	const roots = 2000
	// What a parser reads and drops: a field no server has, a freedom outbound's own domain strategy.
	padding := strings.Repeat("x", 1<<20)
	xrayHop := func(settings, stream string) []byte {
		out := []string{fmt.Sprintf(`{"tag":"hop","protocol":"trojan","settings":%s,"streamSettings":{%s}}`, settings, stream)}
		for r := range roots {
			out = append(out, fmt.Sprintf(`{"tag":"r%d","protocol":"trojan","settings":{"address":"r.example.net","port":%d,"password":"pw"},"streamSettings":{"sockopt":{"dialerProxy":"hop"}}}`, r, 1000+r))
		}
		return []byte(`{"outbounds":[` + strings.Join(out, ",") + `]}`)
	}
	plain := `{"address":"h.example.net","port":443,"password":"pw"}`
	fragment := strings.Replace(string(xrayHop(plain, "")), `{"tag":"hop","protocol":"trojan","settings":`+plain, fmt.Sprintf(`{"tag":"hop","protocol":"freedom","settings":{"domainStrategy":%q,"fragment":{"packets":"tlshello","length":"1-3","interval":"1"}}`, padding[:maxJSONBytes-1024]), 1)
	hopping := func(ip string) []byte {
		mask := fmt.Sprintf(`{"type":"udphop","settings":{"ports":%q,"remoteIPs":["203.0.113.1",%q]}}`, strings.TrimSuffix(strings.Repeat("1000-2000,", 6000), ","), ip)
		return xrayHop(plain, `"finalmask":{"udp":[`+strings.Join(slices.Repeat([]string{mask}, domain.MaxMasks), ",")+`]}`)
	}
	singBox := []string{fmt.Sprintf(`{"tag":"hop","type":"trojan","server":"h.example.net","server_port":443,"password":"pw","tls":{"enabled":true,"server_name":"h.example.net","ech":{"enabled":true,"config":[%q,"!"]}}}`, "-----"+padding)}
	clash := []string{fmt.Sprintf("  - {name: hop, type: trojan, server: h.example.net, port: 443, password: pw, alpn: [%s]}", strings.TrimSuffix(strings.Repeat("'',", 150_000), ","))}
	for r := range roots {
		if r > 0 { // Clash lists the hop as a server too.
			clash = append(clash, fmt.Sprintf("  - {name: r%d, type: trojan, server: r.example.net, port: %d, password: pw, dialer-proxy: hop}", r, 1000+r))
		}
		singBox = append(singBox, fmt.Sprintf(`{"tag":"r%d","type":"trojan","server":"r.example.net","server_port":%d,"password":"pw","detour":"hop"}`, r, 1000+r))
	}
	for _, c := range []struct {
		name string
		raw  []byte
		want error
	}{
		{"Xray hop", xrayHop(fmt.Sprintf(`{"address":"h.example.net","port":443,"password":"pw","unread":%q}`, padding), ""), nil},
		{"Xray refused hop", xrayHop(fmt.Sprintf(`{"address":"h.example.net","port":0,"password":"pw","unread":%q}`, padding), ""), ErrNoUsableEntries},
		{"Xray fragment dialer", []byte(fragment), nil},
		{"Xray UDP hops to the LAN", hopping("192.168.1.1"), ErrNoUsableEntries},
		{"sing-box refused hop", []byte(`{"outbounds":[` + strings.Join(singBox, ",") + `]}`), ErrNoUsableEntries},
		{"Clash hop", []byte("proxies:\n" + strings.Join(clash, "\n") + "\n"), nil},
	} {
		t.Run(c.name, func(t *testing.T) {
			var doc Document
			var err error
			start := time.Now()
			total, _ := b03Measure(func() { doc, err = Parse(c.raw, Detect, Limits{}) })
			took := time.Since(start)
			t.Logf("%d KiB in %v, allocated %d MiB", len(c.raw)>>10, took.Round(time.Millisecond), total>>20)
			if !errors.Is(err, c.want) || err == nil && len(doc.entries) != roots || err != nil && len(doc.diagnostics) != roots {
				t.Fatalf("err=%v, %d servers, %d refused", err, len(doc.entries), len(doc.diagnostics))
			}
			if total > 256<<20 || took > b17Slow {
				t.Errorf("allocated %d MiB in %v", total>>20, took)
			}
		})
	}
}
