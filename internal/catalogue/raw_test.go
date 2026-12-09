package catalogue

import (
	"errors"
	"os"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"testing"

	"sidegate/internal/domain"
)

var rawFixtures = map[string]Format{
	"3x-ui.b64": ShareLinks, "marzban.b64": ShareLinks, "hiddify.txt": ShareLinks, "remnawave-xray.json": XrayJSON,
	"acme-shape.json": XrayJSON, "sing-box.json": SingBoxJSON, "mihomo.yaml": ClashYAML, "sip008.json": SIP008,
}

// servers is what a document's entries are, as identity and revision, sorted: what a round trip keeps.
func servers(doc Document) []string {
	var out []string
	for _, e := range doc.entries {
		d := revisionDigest(e.Identity.Strong, e.Server)
		out = append(out, e.Identity.ProviderID+"/"+string(d[:]))
	}
	slices.Sort(out)
	return slices.Compact(out)
}

func serverOf(e Entry) string {
	d := revisionDigest(e.Identity.Strong, e.Server)
	return e.Identity.ProviderID + "/" + string(d[:])
}

func mustParse(t *testing.T, text string) Document {
	t.Helper()
	doc, err := ParsePasted(text, Limits{})
	if err != nil {
		t.Fatalf("Parse(%q) = %v", text, err)
	}
	return doc
}

// pastedFile is a fixture as the owner would paste it, so each entry has its Raw.
func pastedFile(t *testing.T, name string) Document {
	t.Helper()
	data, err := os.ReadFile("testdata/" + name)
	if err != nil {
		t.Fatal(err)
	}
	return mustParse(t, string(data))
}

func TestEveryEntryParsesBackFromItsRaw(t *testing.T) {
	for file, format := range rawFixtures {
		t.Run(file, func(t *testing.T) {
			for _, e := range pastedFile(t, file).entries {
				if got := sniff([]byte(e.Raw)); got != format {
					t.Fatalf("%s: raw reads as format %d, want %d:\n%s", e.Label, got, format, e.Raw)
				}
				back := mustParse(t, e.Raw)
				// A Clash proxy's text lists the proxies it dials through, and each of those is a server of its own.
				if format != ClashYAML && len(back.entries) != 1 {
					t.Fatalf("%s: raw lists %d servers, want 1:\n%s", e.Label, len(back.entries), e.Raw)
				}
				if got, want := serverOf(back.entries[0]), serverOf(e); got != want {
					t.Fatalf("%s: raw parses to another server:\n%s", e.Label, e.Raw)
				}
				if format == ShareLinks && strings.Contains(e.Raw, "\n") {
					t.Fatalf("%s: a link's raw is one line: %q", e.Label, e.Raw)
				}
			}
		})
	}
}

func TestCombineRoundTripsEveryFixture(t *testing.T) {
	for file := range rawFixtures {
		t.Run(file, func(t *testing.T) {
			doc := pastedFile(t, file)
			var raws []string
			for _, e := range doc.entries {
				raws = append(raws, e.Raw)
			}
			text, ok := Combine(raws)
			if !ok {
				t.Fatalf("Combine refused %s's own entries", file)
			}
			if got, want := servers(mustParse(t, text)), servers(doc); !slices.Equal(got, want) {
				t.Fatalf("Combine lost servers: %d back of %d\n%s", len(got), len(want), text)
			}
		})
	}
}

func TestBareOutboundsParseAsOneServer(t *testing.T) {
	xray := `{"tag": "solo", "protocol": "vless", "settings": {"vnext": [{"address": "a.example.net", "port": 443,
		"users": [{"id": "` + linkUUID + `", "encryption": "none"}]}]}, "streamSettings": {"security": "tls", "tlsSettings": {"serverName": "a.example.net"}}}`
	singBox := `{"type": "trojan", "tag": "solo", "server": "b.example.net", "server_port": 443, "password": "pw & more",
		"tls": {"enabled": true, "server_name": "b.example.net"}}`
	for _, c := range []struct {
		name, text string
		format     Format
	}{{"xray", xray, XrayJSON}, {"sing-box", singBox, SingBoxJSON}} {
		t.Run(c.name, func(t *testing.T) {
			if got := sniff([]byte(c.text)); got != c.format {
				t.Fatalf("sniff = %d, want %d", got, c.format)
			}
			doc := mustParse(t, c.text)
			if len(doc.entries) != 1 || doc.entries[0].Label != "solo" {
				t.Fatalf("entries = %+v", doc.entries)
			}
			raw := doc.entries[0].Raw
			if !strings.HasPrefix(raw, "{\n  \"outbounds\": [") || sniff([]byte(raw)) != c.format {
				t.Fatalf("raw isn't a document of one outbound:\n%s", raw)
			}
			if strings.Contains(raw, `\u0026`) {
				t.Fatalf("raw escapes what the owner typed:\n%s", raw)
			}
			if serverOf(mustParse(t, raw).entries[0]) != serverOf(doc.entries[0]) {
				t.Fatalf("raw parses to another server:\n%s", raw)
			}
		})
	}
}

func TestAMergedEntryKeepsItsFirstRaw(t *testing.T) {
	first := "trojan://pw@a.example.net:443?sni=a.example.net#First"
	doc := mustParse(t, first+"\ntrojan://pw@a.example.net:443?sni=a.example.net#Second\n")
	if len(doc.entries) != 1 || doc.entries[0].Raw != first {
		t.Fatalf("entries = %+v", doc.entries)
	}
}

func TestClashRawExpandsAliases(t *testing.T) {
	text := "base: &base\n  type: trojan\n  port: 443\n  password: pw\nproxies:\n" +
		"  - {<<: *base, name: A, server: a.example.net, sni: a.example.net}\n" +
		"  - name: B\n    <<: *base\n    server: b.example.net\n    sni: b.example.net\n    dialer-proxy: A\n"
	doc := mustParse(t, text)
	if len(doc.entries) != 2 {
		t.Fatalf("entries = %d", len(doc.entries))
	}
	for _, e := range doc.entries {
		if strings.Contains(e.Raw, "*base") || strings.Contains(e.Raw, "{") || strings.Contains(e.Raw, `\U`) || !strings.HasPrefix(e.Raw, "proxies:\n  - ") {
			t.Fatalf("%s: raw isn't plain block YAML:\n%s", e.Label, e.Raw)
		}
		back := mustParse(t, e.Raw)
		if serverOf(back.entries[0]) != serverOf(e) {
			t.Fatalf("%s: raw parses to another server:\n%s", e.Label, e.Raw)
		}
	}
	b := doc.entries[slices.IndexFunc(doc.entries, func(e Entry) bool { return e.Label == "B" })]
	if strings.Count(b.Raw, "name:") != 2 {
		t.Fatalf("B's raw lacks the proxy it dials through:\n%s", b.Raw)
	}
}

func TestCombine(t *testing.T) {
	link := func(host string) string { return "trojan://pw@" + host + ":443?sni=" + host + "#" + host }
	xray := func(remarks, tag, host string) string {
		doc := mustParse(t, `{"remarks": "`+remarks+`", "outbounds": [{"tag": "`+tag+`", "protocol": "trojan",
			"settings": {"servers": [{"address": "`+host+`", "port": 443, "password": "pw"}]},
			"streamSettings": {"security": "tls", "tlsSettings": {"serverName": "`+host+`"}}}]}`)
		return doc.entries[0].Raw
	}
	singBox := func(tag, host string) string {
		return mustParse(t, `{"type": "trojan", "tag": "`+tag+`", "server": "`+host+`", "server_port": 443, "password": "pw",
			"tls": {"enabled": true, "server_name": "`+host+`"}}`).entries[0].Raw
	}
	clash := func(name, host string) string {
		return mustParse(t, "proxies:\n  - {name: "+name+", type: trojan, server: "+host+", port: 443, password: pw, sni: "+host+"}\n").entries[0].Raw
	}
	sip := func(host string) string {
		return mustParse(t, `{"version": 1, "servers": [{"server": "`+host+`", "server_port": 8388, "password": "pw", "method": "aes-256-gcm"}]}`).entries[0].Raw
	}
	if text, ok := Combine(nil); text != "" || !ok {
		t.Fatalf("Combine(nil) = %q, %v", text, ok)
	}
	if text, ok := Combine([]string{link("a.example.net")}); text != link("a.example.net") || !ok {
		t.Fatalf("Combine(one) = %q, %v", text, ok)
	}
	if text, ok := Combine([]string{link("a.example.net"), link("b.example.net")}); text != link("a.example.net")+"\n"+link("b.example.net") || !ok {
		t.Fatalf("links = %q, %v", text, ok)
	}
	if _, ok := Combine([]string{link("a.example.net"), singBox("b", "b.example.net")}); ok {
		t.Fatal("mixed formats combined")
	}
	if text, _ := Combine([]string{xray("", "a", "a.example.net"), xray("", "b", "b.example.net")}); !strings.HasPrefix(text, "{\n  \"outbounds\"") {
		t.Fatalf("unremarked Xray configs aren't one config:\n%s", text)
	}
	if text, _ := Combine([]string{xray("A", "proxy", "a.example.net"), xray("B", "proxy", "b.example.net")}); !strings.HasPrefix(text, "[") {
		t.Fatalf("remarked Xray configs aren't listed:\n%s", text)
	}
	if text, _ := Combine([]string{xray("", "proxy", "a.example.net"), xray("", "proxy", "b.example.net")}); !strings.HasPrefix(text, "[") {
		t.Fatalf("Xray configs of one tag aren't listed:\n%s", text)
	}
	if _, ok := Combine([]string{singBox("same", "a.example.net"), singBox("same", "b.example.net")}); ok {
		t.Fatal("two sing-box outbounds of one tag combined")
	}
	if _, ok := Combine([]string{clash("same", "a.example.net"), clash("same", "b.example.net")}); ok {
		t.Fatal("two Clash proxies of one name combined")
	}
	cases := map[string][]string{
		"links":    {link("a.example.net"), link("b.example.net")},
		"xray":     {xray("", "a", "a.example.net"), xray("B", "b", "b.example.net"), xray("", "a", "c.example.net")},
		"sing-box": {singBox("a", "a.example.net"), singBox("b", "b.example.net"), singBox("", "c.example.net")},
		"clash":    {clash("a", "a.example.net"), clash("b", "b.example.net")},
		"sip008":   {sip("a.example.net"), sip("b.example.net")},
	}
	for name, raws := range cases {
		text, ok := Combine(raws)
		if !ok {
			t.Fatalf("%s: refused", name)
		}
		var want []string
		for _, raw := range raws {
			want = append(want, servers(mustParse(t, raw))...)
		}
		slices.Sort(want)
		if got := servers(mustParse(t, text)); !slices.Equal(got, want) {
			t.Fatalf("%s: %d servers back of %d:\n%s", name, len(got), len(want), text)
		}
	}
}

func TestAddedEditedRemovedKeepEveryOtherLineage(t *testing.T) {
	const source = domain.SourceID("m")
	base := Reconcile(nil, mustParse(t, "trojan://pw@a.example.net:443?sni=a.example.net#A\ntrojan://pw@b.example.net:443?sni=b.example.net#B\n"), source, 1, 1, t0, 0)
	var lineages []domain.Lineage
	for _, c := range base.Changes {
		lineages = append(lineages, c.Lineage)
	}
	a := lineages[slices.IndexFunc(lineages, func(l domain.Lineage) bool { return l.Label == "A" })]

	added := Added(lineages, base.Feed, mustParse(t, "trojan://pw@c.example.net:443?sni=c.example.net#C\n"), source, 2, 2, t0)
	if len(added.Changes) != 1 || added.Changes[0].Previous != nil || added.Changes[0].Lineage.Label != "C" || added.Entries[0] != added.Changes[0].Lineage.ID {
		t.Fatalf("added = %+v", added)
	}
	if got := len(added.Feed.Configs); got != 3 || added.Feed.Configs[2].Place != 3 || added.Changes[0].Lineage.Seen[0].ConfigPlace != 3 ||
		!reflect.DeepEqual(added.Feed.Configs[:2], base.Feed.Configs) {
		t.Fatalf("feed = %+v", added.Feed)
	}

	edited := Edited(lineages, added.Feed, a, mustParse(t, "trojan://pw@z.example.net:8443?sni=z.example.net#Z\n"), 3, 3, t0)
	if len(edited.Changes) != 1 || edited.Changes[0].Lineage.ID != a.ID || edited.Changes[0].Lineage.Label != "Z" ||
		edited.Changes[0].Previous == nil || *edited.Changes[0].Previous != a.Ref || edited.Changes[0].Lineage.Ref == a.Ref {
		t.Fatalf("edited = %+v", edited)
	}
	names := func(f domain.Feed) []string {
		var out []string
		for _, c := range f.Configs {
			out = append(out, c.Name)
		}
		return out
	}
	if got := names(edited.Feed); !slices.Equal(got, []string{"B", "C", "Z"}) {
		t.Fatalf("edited feed = %v", got)
	}

	removed := Removed(edited.Feed, edited.Changes[0].Lineage, 4, t0)
	if gone := removed.Changes[0].Lineage; gone.ID != a.ID || gone.Presence != domain.Tombstone || gone.Identity != (domain.Identity{}) {
		t.Fatalf("removed = %+v", removed.Changes)
	}
	if got := names(removed.Feed); !slices.Equal(got, []string{"B", "C"}) {
		t.Fatalf("removed feed = %v", got)
	}
}

func TestEveryFixtureFileIsCovered(t *testing.T) {
	files, err := os.ReadDir("testdata")
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range files {
		if f.IsDir() {
			continue
		}
		if _, ok := rawFixtures[f.Name()]; !ok {
			t.Errorf("testdata/%s has no round trip", f.Name())
		}
	}
}

func TestClashRawKeepsFlagsAsTyped(t *testing.T) {
	for _, e := range pastedFile(t, "mihomo.yaml").entries {
		if strings.Contains(e.Raw, `\U`) {
			t.Fatalf("%s: raw escapes its name:\n%s", e.Label, e.Raw)
		}
	}
}

// A feed is read at every refresh and its text never shown, so its entries build no Raw.
func TestAFeedKeepsNoRaw(t *testing.T) {
	for file := range rawFixtures {
		for _, e := range parseFile(t, file).entries {
			if e.Raw != "" {
				t.Fatalf("%s: %s has a raw", file, e.Label)
			}
		}
	}
}

// Each server's text repeats every hop it dials through, so many servers through one large hop would
// hold that hop many times. A paste's raws together stay within the document's decoded budget.
func TestPastedRawsStayWithinTheDecodedBudget(t *testing.T) {
	trojan := func(tag, host, password, via string) string {
		dial := ""
		if via != "" {
			dial = `, "proxySettings": {"tag": "` + via + `"}`
		}
		return `{"tag": "` + tag + `", "protocol": "trojan", "settings": {"servers": [{"address": "` + host + `", "port": 443, "password": "` + password + `"}]},
			"streamSettings": {"security": "tls", "tlsSettings": {"serverName": "` + host + `"}}` + dial + `}`
	}
	outbounds := []string{trojan("hop", "hop.example.net", strings.Repeat("h", 16<<10), "")}
	const roots = 40
	for i := range roots {
		outbounds = append(outbounds, trojan("r"+strconv.Itoa(i), "r"+strconv.Itoa(i)+".example.net", "pw", "hop"))
	}
	text := `{"outbounds": [` + strings.Join(outbounds, ",") + `]}`
	limits := Limits{DecodedBytes: 256 << 10} // The document is 30 KB; its raws together would be over 640 KB.
	if _, err := ParsePasted(text, limits); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("a paste whose raws outgrow the budget = %v, want ErrTooLarge", err)
	}
	doc, err := Parse([]byte(text), Detect, limits)
	if err != nil || len(doc.entries) != roots {
		t.Fatalf("the same document as a feed = %d entries, %v", len(doc.entries), err)
	}
	for _, e := range doc.entries {
		if e.Raw != "" {
			t.Fatalf("a feed entry has a raw of %d bytes", len(e.Raw))
		}
	}
	pasted, err := ParsePasted(text, Limits{})
	if err != nil || len(pasted.entries) != roots || !strings.Contains(pasted.entries[0].Raw, `"tag": "hop"`) {
		t.Fatalf("the paste under the default budget = %d entries, %v", len(pasted.entries), err)
	}
}

// A Clash proxy's text lists the proxy it dials through, which reads as a server of its own. As the
// text of one server, it is that proxy alone.
func TestLoneIsTheServerEveryOtherIsAHopOf(t *testing.T) {
	doc := mustParse(t, "proxies:\n"+
		"  - {name: hop, type: trojan, server: hop.example.net, port: 443, password: pw, sni: hop.example.net}\n"+
		"  - {name: exit, type: trojan, server: exit.example.net, port: 443, password: pw, sni: exit.example.net, dialer-proxy: hop}\n")
	exit := doc.entries[slices.IndexFunc(doc.entries, func(e Entry) bool { return e.Label == "exit" })]
	text := mustParse(t, exit.Raw)
	if len(text.entries) != 2 {
		t.Fatalf("exit's text lists %d servers, want it and its hop", len(text.entries))
	}
	lone, ok := text.Lone()
	if !ok || len(lone.entries) != 1 || lone.entries[0].Label != "exit" || serverOf(lone.entries[0]) != serverOf(exit) {
		t.Fatalf("Lone = %+v, %v", lone.entries, ok)
	}
	if len(lone.configs) != 1 || lone.entries[0].Seen[0].Config != 0 || lone.configs[0].name != "exit" {
		t.Fatalf("Lone's configs = %+v", lone.configs)
	}
	if _, ok := mustParse(t, "trojan://pw@a.example.net:443?sni=a.example.net#A\ntrojan://pw@b.example.net:443?sni=b.example.net#B\n").Lone(); ok {
		t.Fatal("two servers read as one")
	}
}

// A server that is also another's hop stays a server of its own in the combined text, and a hop that is
// no server of the source never becomes one.
func TestCombineKeepsAHopThatIsAServer(t *testing.T) {
	xrayHop := `{"tag": "hop", "protocol": "trojan", "settings": {"servers": [{"address": "hop.example.net", "port": 443, "password": "pw"}]},
		"streamSettings": {"security": "tls", "tlsSettings": {"serverName": "hop.example.net"}}}`
	xrayExit := `{"outbounds": [{"tag": "exit", "protocol": "trojan", "settings": {"servers": [{"address": "exit.example.net", "port": 443, "password": "pw"}]},
		"streamSettings": {"security": "tls", "tlsSettings": {"serverName": "exit.example.net"}}, "proxySettings": {"tag": "hop"}}, ` + xrayHop + `]}`
	singHop := `{"type": "trojan", "tag": "hop", "server": "hop.example.net", "server_port": 443, "password": "pw", "tls": {"enabled": true, "server_name": "hop.example.net"}}`
	singExit := `{"outbounds": [{"type": "trojan", "tag": "exit", "server": "exit.example.net", "server_port": 443, "password": "pw", "detour": "hop",
		"tls": {"enabled": true, "server_name": "exit.example.net"}}, ` + singHop + `]}`
	clashHop := "proxies:\n  - {name: hop, type: trojan, server: hop.example.net, port: 443, password: pw, sni: hop.example.net}\n"
	clashExit := "proxies:\n  - {name: exit, type: trojan, server: exit.example.net, port: 443, password: pw, sni: exit.example.net, dialer-proxy: hop}\n" +
		"  - {name: hop, type: trojan, server: hop.example.net, port: 443, password: pw, sni: hop.example.net}\n"
	entry := func(text, label string) Entry {
		doc := mustParse(t, text)
		return doc.entries[slices.IndexFunc(doc.entries, func(e Entry) bool { return e.Label == label })]
	}
	for name, c := range map[string]struct{ hop, exit string }{"xray": {xrayHop, xrayExit}, "clash": {clashHop, clashExit}} {
		hop, exit := entry(c.hop, "hop"), entry(c.exit, "exit")
		want := []string{serverOf(hop), serverOf(exit)}
		slices.Sort(want)
		text, ok := Combine([]string{hop.Raw, exit.Raw})
		if !ok {
			t.Fatalf("%s: Combine refused", name)
		}
		if got := servers(mustParse(t, text)); !slices.Equal(got, want) {
			t.Fatalf("%s: %d servers back of 2:\n%s", name, len(got), text)
		}
	}
	// One sing-box document would list the hop once, as the exit's detour, so the source's text lists
	// each server as an Xray config of its own.
	if _, ok := Combine([]string{entry(singHop, "hop").Raw, entry(singExit, "exit").Raw}); ok {
		t.Fatal("sing-box combined a server that another dials through")
	}
	if _, ok := Combine([]string{entry(clashExit, "exit").Raw}); ok {
		t.Fatal("a Clash proxy's text alone, which lists its hop as a server the source hasn't, combined")
	}
}
