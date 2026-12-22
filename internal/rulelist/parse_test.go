package rulelist

import (
	"errors"
	"fmt"
	"reflect"
	"slices"
	"strings"
	"testing"

	"sidegate/internal/domain"
)

func TestParseReadsWhatTheCoreMatches(t *testing.T) {
	for _, c := range []struct {
		entry, domain, ip string
	}{
		{entry: "example.com", domain: "domain:example.com"},
		{entry: "YouTube.COM", domain: "domain:youtube.com"},
		{entry: "DOMAIN:RU", domain: "domain:ru"},
		{entry: "Full:WWW.Example.com", domain: "full:www.example.com"},
		{entry: "a.b.example.com", domain: "domain:a.b.example.com"},
		{entry: ".example.com", domain: "domain:example.com"},
		{entry: "*.example.com", domain: "domain:example.com"},
		{entry: "xn--80ak6aa92e.com", domain: "domain:xn--80ak6aa92e.com"},
		{entry: "XN--80AK6AA92E.com", domain: "domain:xn--80ak6aa92e.com"},
		{entry: "пример.рф", domain: "domain:xn--e1afmkfd.xn--p1ai"},
		{entry: "ПриМер.РФ", domain: "domain:xn--e1afmkfd.xn--p1ai"},
		{entry: "*.пример.рф", domain: "domain:xn--e1afmkfd.xn--p1ai"},
		{entry: "full:www.пример.рф", domain: "full:www.xn--e1afmkfd.xn--p1ai"},
		{entry: "||пример.рф^", domain: "domain:xn--e1afmkfd.xn--p1ai"},
		{entry: "0.0.0.0 ПРИМЕР.рф", domain: "full:xn--e1afmkfd.xn--p1ai"},
		{entry: "- '+.РФ'", domain: "domain:xn--p1ai"},
		{entry: "DOMAIN,пример.рф,DIRECT", domain: "full:xn--e1afmkfd.xn--p1ai"},
		{entry: `{"version":2,"rules":[{"domain_suffix":".рф"}]}`, domain: "domain:xn--p1ai"},
		{entry: "bücher.example", domain: "domain:xn--bcher-kva.example"},
		{entry: "BU\u0308CHER.example", domain: "domain:xn--bcher-kva.example"}, // Decomposed.
		{entry: "straße.example", domain: "domain:xn--strae-oqa.example"},
		{entry: "例え。jp", domain: "domain:xn--r8jz45g.jp"},
		// Case folds as a browser folds it, not as Unicode's own lower case does.
		{entry: "İ.example", domain: "domain:xn--i-9bb.example"},
		{entry: "WWW.İSTANBUL.Example", domain: "domain:www.xn--istanbul-o0e.example"},
		{entry: "*.İ.example", domain: "domain:xn--i-9bb.example"},
		{entry: "+.İ", domain: "domain:xn--i-9bb"},
		{entry: "FULL:İ.EXAMPLE", domain: "full:xn--i-9bb.example"},
		{entry: "||İ.example^", domain: "domain:xn--i-9bb.example"},
		{entry: "Domain-Suffix,İ.example", domain: "domain:xn--i-9bb.example"},
		{entry: "0.0.0.0 İ.example", domain: "full:xn--i-9bb.example"},
		{entry: `{"version":2,"rules":[{"domain":"İ.example"}]}`, domain: "full:xn--i-9bb.example"},
		{entry: `{"version":2,"rules":[{"domain_suffix":".İ.example"}]}`, domain: "domain:xn--i-9bb.example"},
		{entry: "Xn--I-9BB.example", domain: "domain:xn--i-9bb.example"},
		{entry: "example.ΟΔΟΣ", domain: "domain:example.xn--pxavbq"},
		{entry: "ẞ.example", domain: "domain:xn--zca.example"},
		{entry: "r3---sn.пример.рф", domain: "domain:r3---sn.xn--e1afmkfd.xn--p1ai"},
		{entry: "0.example.com", domain: "domain:0.example.com"},
		{entry: "domain:example.com", domain: "domain:example.com"},
		{entry: "domain:ru", domain: "domain:ru"},
		{entry: "full:www.example.com", domain: "full:www.example.com"},
		{entry: "  example.com\t", domain: "domain:example.com"},
		{entry: "example.com\r", domain: "domain:example.com"},
		{entry: "example.com # a comment", domain: "domain:example.com"},
		{entry: "example.com\t#x", domain: "domain:example.com"},
		{entry: "1.1.1.1", ip: "1.1.1.1/32"},
		{entry: "1.1.1.1/32", ip: "1.1.1.1/32"},
		{entry: "8.8.8.8/24", ip: "8.8.8.0/24"},
		{entry: "8.0.0.0/7", ip: "8.0.0.0/7"},
		{entry: "1.1.1.1 # dns", ip: "1.1.1.1/32"},
		{entry: "172.32.0.0/16", ip: "172.32.0.0/16"},
		{entry: "100.128.0.0/9", ip: "100.128.0.0/9"},
		{entry: "223.255.255.255", ip: "223.255.255.255/32"},
		// A suffix by its syntax may be a single label.
		{entry: "+.youtube", domain: "domain:youtube"},
		{entry: "+.YANDEX", domain: "domain:yandex"},
		{entry: "- '+.xbox'", domain: "domain:xbox"},
		{entry: "DOMAIN-SUFFIX,psk", domain: "domain:psk"},
		{entry: "DOMAIN-SUFFIX,.psk,DIRECT", domain: "domain:psk"},
		{entry: "HOST-SUFFIX,xn--p1ai", domain: "domain:xn--p1ai"},
		{entry: `{"version":2,"rules":[{"domain_suffix":"yandex"}]}`, domain: "domain:yandex"},
		{entry: `{"version":2,"rules":[{"domain_suffix":[".xbox"]}]}`, domain: "domain:xbox"},
	} {
		for _, strict := range []bool{true, false} {
			p, err := Parse(c.entry, strict)
			var domains, ips []string
			if c.domain != "" {
				domains = []string{c.domain}
			}
			if c.ip != "" {
				ips = []string{c.ip}
			}
			if err != nil || !slices.Equal(p.Domains, domains) || !slices.Equal(p.IPs, ips) || p.Skipped != skips(0, 0, 0) {
				t.Errorf("%q, strict %v: %+v, %v", c.entry, strict, p, err)
			}
		}
	}
}

func TestParseRefusesPastedTextByLineAndSkipsTheSameLineOfARemoteList(t *testing.T) {
	long := strings.Repeat("a", 64)
	wide := strings.Repeat("abcdefgh.", 28) + "com" // 255 bytes.
	for _, c := range []struct {
		entry string
		fault Fault
	}{
		{"localhost", Invalid},
		{".ru", Invalid},
		{"*.ru", Invalid},
		{"*", Pattern},
		{"*.*.example.com", Pattern},
		{"example..com", Invalid},
		{"example.com.", Invalid},
		{"-a.example.com", Invalid},
		{"a-.example.com", Invalid},
		{long + ".example.com", Invalid},
		{wide, Invalid},
		{"пример.рф.", Invalid},
		{"пример..рф", Invalid},
		{"-пример.рф", Invalid},
		{"пример-.рф", Invalid},
		{"при_мер.рф", Invalid},
		{"пример.рф/path", Invalid},
		{"рф", Invalid},
		{"full:рф", Invalid},
		{"\u202eпример.рф", Invalid},
		{"אבa.example", Invalid}, // Right to left, then left to right.
		{"xn--\u00fc.example", Invalid},
		{"\xff\xfe.example", Invalid},
		{strings.Repeat("я", 64) + ".рф", Invalid},
		{strings.Repeat("пример.", 60) + "рф", Invalid},
		{"foo_bar.example.com", Invalid},
		{"example.com/path", Invalid},
		{"https://example.com", Invalid},
		{"example.com:443", Invalid},
		{"example.com other.com", Invalid},
		{"example.com#glued", Invalid},
		{"domain:", Invalid},
		{"domain:.example.com", Invalid},
		{"domain:*.example.com", Pattern},
		{"full:", Invalid},
		{"full:ru", Invalid},
		{"youtube", Invalid},
		{"- youtube", Invalid},
		{"DOMAIN,youtube", Invalid},
		{"+.", Invalid},
		{"+.123", Invalid},
		{"+.bad_label", Invalid},
		{"+.-xbox", Invalid},
		{"DOMAIN-SUFFIX,bad label", Invalid},
		{"regexp:^ads", Pattern},
		{"keyword:ads", Pattern},
		{"dotless:ads", Pattern},
		{"ads*.example.com", Pattern},
		{"||ads*.example.com^", Pattern},
		{"/banner[0-9]+/", Pattern},
		{"DOMAIN-KEYWORD,ads", Pattern},
		{"DOMAIN-REGEX,^ads", Pattern},
		{"DOMAIN-WILDCARD,*.ads.*", Pattern},
		{"PROCESS-NAME,curl", Invalid},
		{"||example.com^$third-party", Invalid},
		{"geosite:netflix", Invalid},
		{"geoip:us", Invalid},
		{"domain:example.com @cn", Invalid},
		{"1.2.3", Invalid},
		{"1.2.3.4.5", Invalid},
		{"256.1.1.1", Invalid},
		{"1.1.1.1/33", Invalid},
		{"1.1.1.1/", Invalid},
		{"01.1.1.1", Invalid},

		{"0.0.0.0/0", Private},
		{"0.0.0.0", Private},
		{"10.0.0.0/7", Private},
		{"10.1.2.3", Private},
		{"8.0.0.0/5", Private},
		{"100.64.0.1", Private},
		{"127.0.0.1", Private},
		{"169.254.169.254", Private},
		{"172.16.0.0/12", Private},
		{"172.31.255.255", Private},
		{"192.168.1.1", Private},
		{"192.0.0.0/8", Private},
		{"198.18.0.1", Private},
		{"198.18.0.0/15", Private},
		{"198.19.255.254", Private},
		{"198.16.0.0/13", Private},
		{"224.0.0.1", Private},
		{"255.255.255.255", Private},

		{"2001:db8::1", IPv6},
		{"2606:4700::/32", IPv6},
		{"::1", IPv6},
		{"::/0", IPv6},
		{"::ffff:1.1.1.1", IPv6},
		{"fe80::1%eth0", IPv6},
	} {
		text := "# list\n\nexample.com\n" + c.entry + "\n1.1.1.1\n"
		var line LineError
		if c.fault == IPv6 {
			// Pasted text skips and counts an IPv6 line, as a remote list does.
			if p, err := Parse(text, true); err != nil || p.Skipped != skips(1, 0, 0) || len(p.Domains) != 1 || len(p.IPs) != 1 {
				t.Errorf("pasted %q: %+v, %v", c.entry, p, err)
			}
		} else if _, err := Parse(text, true); !errors.As(err, &line) || line != (LineError{Line: 4, Fault: c.fault}) {
			t.Errorf("pasted %q: %v", c.entry, err)
		}
		p, err := Parse(text, false)
		want := map[Fault]domain.Skipped{IPv6: skips(1, 0, 0), Pattern: skips(0, 1, 0), Invalid: skips(0, 0, 1), Private: skips(0, 0, 1)}[c.fault]
		if err != nil || p.Skipped != want || len(p.Domains) != 1 || len(p.IPs) != 1 {
			t.Errorf("remote %q: %+v, %v", c.entry, p, err)
		}
	}
}

func TestALineErrorsWords(t *testing.T) {
	for fault, want := range map[Fault]string{Invalid: "Invalid entry on line 3", Private: "Private IP range on line 3", Conditional: "Unsupported rule condition on line 3", Pattern: "Invalid entry on line 3"} {
		if got := (LineError{Line: 3, Fault: fault}).Error(); got != want {
			t.Errorf("%q, want %q", got, want)
		}
	}
}

// A pasted JSON rule-set is refused by the line of what is at fault, not of the text's start.
func TestAPastedRuleSetIsRefusedByItsLine(t *testing.T) {
	for _, c := range []struct {
		name, rules string // From line 3.
		want        LineError
	}{
		{"an entry in an array", `{"domain": ["a.example",
			"b.example",
			"no entry"]}`, LineError{Line: 5, Fault: Invalid}},
		{"a private range in a later rule", `{"domain": "a.example"},
			{"domain_suffix": "b.example",
			 "ip_cidr": "10.0.0.0/8"}`, LineError{Line: 5, Fault: Private}},
		{"a condition", `{"domain": "a.example"},
			{"domain": "b.example",
			 "port": [
				443
			 ]}`, LineError{Line: 5, Fault: Conditional}},
		{"a logical rule", `{"domain": "a.example"},
			{"type": "logical", "rules": []}`, LineError{Line: 4, Fault: Conditional}},
		{"a keyword", `{"domain": "a.example",
			"domain_keyword": [
				"ads"
			]}`, LineError{Line: 5, Fault: Pattern}},
		{"a number among the strings", `{"domain": ["a.example",
			5]}`, LineError{Line: 4, Fault: Invalid}},
		{"an object for a string", `{"domain": "a.example"},
			{"domain_regex":
				{"a": 1}}`, LineError{Line: 5, Fault: Invalid}},
		{"a missing comma", `{"domain": "a.example"}
			{"domain": "b.example"}`, LineError{Line: 4, Fault: Invalid}},
	} {
		text := "\ufeff{\n \"version\": 3, \"rules\": [\n" + c.rules + "\n]}\n"
		var line LineError
		if _, err := Parse(text, true); !errors.As(err, &line) || line != c.want {
			t.Errorf("%s: %v, want %v", c.name, err, c.want)
		}
	}
}

func TestAListWithNoEntryIsRefusedEitherWay(t *testing.T) {
	for _, text := range []string{"", "\n \n", "# only\n// comments\n  # and more"} {
		for _, strict := range []bool{true, false} {
			if _, err := Parse(text, strict); !errors.Is(err, ErrNoEntries) {
				t.Errorf("%q, strict %v: %v", text, strict, err)
			}
		}
	}
	if _, err := Parse("10.0.0.1\n::1\n<html>\n", false); !errors.Is(err, ErrNoEntries) {
		t.Errorf("a remote list of nothing usable: %v", err)
	}
}

func TestAByteOrderMarkIsNoPartOfTheFirstLine(t *testing.T) {
	if p, err := Parse("\xef\xbb\xbfexample.com\n", true); err != nil || !slices.Equal(p.Domains, []string{"domain:example.com"}) {
		t.Errorf("%+v, %v", p, err)
	}
}

// A digest names what a list matches: the order, the repeats, the comments and the spelling of an entry
// change nothing, and any entry does.
func TestTheDigestIsOfTheCanonicalEntries(t *testing.T) {
	parse := func(text string) Parsed {
		t.Helper()
		p, err := Parse(text, true)
		if err != nil {
			t.Fatal(err)
		}
		return p
	}
	a := parse("b.example\na.example\n1.1.1.1\n")
	same := parse("# list\n1.1.1.1/32\n*.a.example\n.b.example\na.example # again\ndomain:b.example\n")
	if a.Digest != same.Digest || !slices.Equal(a.Domains, same.Domains) || !slices.Equal(a.IPs, same.IPs) {
		t.Errorf("%+v and %+v", a, same)
	}
	if !slices.Equal(a.Domains, []string{"domain:a.example", "domain:b.example"}) {
		t.Errorf("domains %v", a.Domains)
	}
	if len(a.Digest) != 64 || strings.Trim(a.Digest, "0123456789abcdef") != "" {
		t.Errorf("digest %q", a.Digest)
	}
	seen := map[string]string{a.Digest: "the list"}
	for _, text := range []string{"b.example\na.example\n", "a.example\n1.1.1.1\nfull:b.example\n", "b.example\na.example\n1.1.1.0/24\n"} {
		if was, ok := seen[parse(text).Digest]; ok {
			t.Errorf("%q digests as %q", text, was)
		}
		seen[parse(text).Digest] = text
	}
	remote, err := Parse("b.example\na.example\n::1\n1.1.1.1\n", false)
	if err != nil || remote.Digest != a.Digest || remote.Skipped != skips(1, 0, 0) {
		t.Errorf("a skipped line changed the digest: %+v, %v", remote, err)
	}
}

func TestParseReadsCommunityFormats(t *testing.T) {
	t.Run("clash yaml and surge and adguard and hosts", func(t *testing.T) {
		text := strings.Join([]string{
			"! AdGuard header",
			"; semicolon comment",
			"payload:",
			"  - '+.clash.example'",
			"  - \"exact.clash.example\"",
			"  - 'DOMAIN-SUFFIX,surge.example'",
			"  - 'DOMAIN,exact.surge.example,DIRECT'",
			"  - 'HOST-SUFFIX,host-suffix.example'",
			"  - 'HOST,exact.host.example'",
			"  - 'IP-CIDR,1.1.1.0/24,no-resolve'",
			"||adguard.example^",
			"0.0.0.0 ads1.example ads2.example",
			"127.0.0.1 localhost local tracked.example",
		}, "\n")
		for _, strict := range []bool{true, false} {
			p, err := Parse(text, strict)
			if err != nil {
				t.Fatalf("strict %v: %v", strict, err)
			}
			wantDomains := []string{
				"domain:adguard.example",
				"domain:clash.example",
				"domain:exact.clash.example",
				"domain:host-suffix.example",
				"domain:surge.example",
				"full:ads1.example",
				"full:ads2.example",
				"full:exact.host.example",
				"full:exact.surge.example",
				"full:tracked.example",
			}
			if !slices.Equal(p.Domains, wantDomains) || !slices.Equal(p.IPs, []string{"1.1.1.0/24"}) || p.Skipped != skips(0, 0, 0) {
				t.Errorf("strict %v: got %+v", strict, p)
			}
		}
	})

	t.Run("surge ipv6 and unsupported comma rules", func(t *testing.T) {
		text := "DOMAIN-SUFFIX,ok.example\nIP-CIDR6,2001:db8::/32,no-resolve\nDOMAIN-KEYWORD,google\nPROCESS-NAME,curl\n||bad.example^$third-party\n"
		var line LineError
		if _, err := Parse(text, true); !errors.As(err, &line) || line != (LineError{Line: 3, Fault: Pattern}) {
			t.Errorf("strict: %v", err)
		}
		if p, err := Parse("DOMAIN-SUFFIX,ok.example\nIP-CIDR6,2001:db8::/32,no-resolve\n", true); err != nil || p.Skipped != skips(1, 0, 0) || len(p.Domains) != 1 {
			t.Errorf("strict, an IPv6 rule alone: %+v, %v", p, err)
		}
		p, err := Parse(text, false)
		if err != nil || !slices.Equal(p.Domains, []string{"domain:ok.example"}) || p.Skipped != skips(1, 1, 2) {
			t.Errorf("remote: %+v, %v", p, err)
		}
	})

	t.Run("sing-box json rule-set", func(t *testing.T) {
		clean := `{"version":2,"rules":[{"domain":"one.example","domain_suffix":[".two.example","three.example"],"ip_cidr":["1.1.1.1/32","8.8.8.0/24"]}]}`
		for _, strict := range []bool{true, false} {
			p, err := Parse(clean, strict)
			if err != nil {
				t.Fatalf("strict %v: %v", strict, err)
			}
			if !slices.Equal(p.Domains, []string{"domain:three.example", "domain:two.example", "full:one.example"}) || !slices.Equal(p.IPs, []string{"1.1.1.1/32", "8.8.8.0/24"}) || p.Skipped != skips(0, 0, 0) {
				t.Errorf("strict %v: %+v", strict, p)
			}
		}
		mixed := `{"version":2,"rules":[{"domain_suffix":"ok.example","domain_keyword":["kw"],"ip_cidr":["2001:db8::/32","10.0.0.0/8","1.1.1.0/24"]},{"invert":true,"domain":["skip.example"]}]}`
		if _, err := Parse(mixed, true); err == nil {
			t.Error("strict accepted sing-box JSON with unsupported fields")
		}
		p, err := Parse(mixed, false)
		if err != nil || !slices.Equal(p.Domains, []string{"domain:ok.example"}) || !slices.Equal(p.IPs, []string{"1.1.1.0/24"}) || p.Skipped != skips(1, 1, 2) {
			t.Errorf("remote mixed json: %+v, %v", p, err)
		}
	})

	t.Run("sing-box conditional rules are never broadened", func(t *testing.T) {
		for name, rule := range map[string]string{
			"port":           `{"domain":"cond.example","port":443}`,
			"port_range":     `{"domain":"cond.example","port_range":["1000:2000"]}`,
			"protocol":       `{"domain":"cond.example","protocol":"quic"}`,
			"network":        `{"ip_cidr":"9.9.9.0/24","network":["udp"]}`,
			"process_name":   `{"domain":"cond.example","process_name":["curl"]}`,
			"source_ip_cidr": `{"domain_suffix":"cond.example","source_ip_cidr":["1.2.3.0/24"]}`,
			"invert":         `{"domain":"cond.example","invert":true}`,
			"clash_mode":     `{"domain":"cond.example","clash_mode":"direct"}`,
			"rule_set":       `{"domain":"cond.example","rule_set":"geosite-x"}`,
			"logical":        `{"type":"logical","mode":"and","rules":[{"domain":"cond.example"},{"port":443}]}`,
			"unknown field":  `{"domain":"cond.example","future_condition":{"x":1}}`,
			"blank string":   `{"domain":"a.example","wifi_ssid":" "}`,
		} {
			text := `{"version":2,"rules":[{"domain":"ok.example"},` + rule + `]}`
			var line LineError
			if _, err := Parse(text, true); !errors.As(err, &line) || line.Fault != Conditional {
				t.Errorf("%s strict: %v, want a conditional refusal", name, err)
			}
			p, err := Parse(text, false)
			if err != nil || !slices.Equal(p.Domains, []string{"full:ok.example"}) || len(p.IPs) != 0 || p.Skipped != skips(0, 0, 1) {
				t.Errorf("%s remote: %+v, %v; want only full:ok.example with one rule skipped", name, p, err)
			}
		}
		neutral := `{"version":2,"rules":[{"type":"default","domain":"ok.example","invert":false,"port":[],"process_name":null,"network":"","rules":{}}]}`
		for _, strict := range []bool{true, false} {
			if p, err := Parse(neutral, strict); err != nil || !slices.Equal(p.Domains, []string{"full:ok.example"}) || p.Skipped != skips(0, 0, 0) {
				t.Errorf("strict %v: empty conditions refused: %+v, %v", strict, p, err)
			}
		}
	})

	t.Run("binary rule-sets refused", func(t *testing.T) {
		for name, raw := range map[string]string{
			"srs":  "SRS\x02\x00binary",
			"mrs":  "\x28\xb5\x2f\xfdpayload",
			"null": "example.com\x00tail",
		} {
			for _, strict := range []bool{true, false} {
				if _, err := Parse(raw, strict); !errors.Is(err, ErrBinaryFormat) {
					t.Errorf("%s (strict %v): %v, want ErrBinaryFormat", name, strict, err)
				}
			}
		}
	})
}

func TestTheCaps(t *testing.T) {
	entries := func(n int) string {
		var b strings.Builder
		for i := range n {
			fmt.Fprintf(&b, "h%d.example\n", i)
		}
		return b.String()
	}
	if p, err := Parse(entries(MaxEntries), false); err != nil || len(p.Domains) != MaxEntries {
		t.Errorf("remote, at the entry cap: %d, %v", len(p.Domains), err)
	}
	if _, err := Parse(entries(MaxEntries+1), false); !errors.Is(err, ErrTooManyEntries) {
		t.Errorf("remote, past the entry cap: %v", err)
	}
	if _, err := Parse(entries(MaxEntries)+"h0.example\n", false); err != nil {
		t.Errorf("remote, a repeat at the entry cap: %v", err)
	}
	padded := func(n int) string { return "example.com\n#" + strings.Repeat("x", n-len("example.com\n#")) }
	for _, c := range []struct {
		n      int
		strict bool
		ok     bool
	}{
		{MaxManualBytes, true, true}, {MaxManualBytes + 1, true, false},
		{MaxManualBytes + 1, false, true}, {MaxRemoteBytes, false, true}, {MaxRemoteBytes + 1, false, false},
	} {
		if _, err := Parse(padded(c.n), c.strict); (err == nil) != c.ok || !c.ok && !errors.Is(err, ErrTooLarge) {
			t.Errorf("%d bytes, strict %v: %v", c.n, c.strict, err)
		}
	}
}

// A union of one set is the set, digest and all, so a rule of one list routes on the list's own pair.
// A union of several is each entry once, sorted, with the digest a list of them alone has.
func TestAUnionKeepsTheDigestOfOneList(t *testing.T) {
	a, err := Parse("a.example\n203.0.113.0/24", false)
	if err != nil {
		t.Fatal(err)
	}
	if got := Union(a); !reflect.DeepEqual(got, a) {
		t.Errorf("union of one = %+v", got)
	}
	b, err := Parse("b.example\na.example", false)
	if err != nil {
		t.Fatal(err)
	}
	both, err := Parse("a.example\nb.example\n203.0.113.0/24", false)
	if err != nil {
		t.Fatal(err)
	}
	if got := Union(a, b); got.Digest != both.Digest || !slices.Equal(got.Domains, both.Domains) || !slices.Equal(got.IPs, both.IPs) {
		t.Errorf("union = %+v, want %+v", got, both)
	}
	if got := Union(a, Entries([]string{"full:c.example", "198.51.100.0/24"})); len(got.Domains) != 2 || len(got.IPs) != 2 {
		t.Errorf("with entries of a rule's own: %+v", got)
	}
}

func TestAnEntryReadsAsAPastedLine(t *testing.T) {
	for raw, want := range map[string]string{"Example.COM": "domain:example.com", " full:a.example ": "full:a.example", "DOMAIN-SUFFIX,b.example": "domain:b.example",
		"203.0.113.7": "203.0.113.7/32", "||ads.example^": "domain:ads.example"} {
		if got, fault := ParseEntry(raw); fault != 0 || got != want || !Canonical(got) {
			t.Errorf("%q = %q, %v", raw, got, fault)
		}
	}
	for raw, want := range map[string]Fault{"": Invalid, "10.0.0.1": Private, "2001:db8::1": IPv6, "a\nb.example": Invalid, "nodot": Invalid} {
		if _, fault := ParseEntry(raw); fault != want {
			t.Errorf("%q faults %v, want %v", raw, fault, want)
		}
	}
	if Canonical("example.com") {
		t.Error("a bare name is no canonical entry")
	}
}

// Pasted text skips and counts IPv6 entries in every format, as a remote list does; text of nothing
// else holds no entry. A single entry, a rule's own or a match's, is still refused for one.
func TestPastedTextSkipsIPv6(t *testing.T) {
	for name, text := range map[string]string{
		"plain":    "full:example.com\n2001:db8::/32\n",
		"surge":    "DOMAIN,example.com\nIP-CIDR6,2001:db8::/32\n",
		"sing-box": `{"version":2,"rules":[{"domain":["example.com"],"ip_cidr":["2001:db8::/32"]}]}`,
	} {
		p, err := Parse(text, true)
		if err != nil || p.Skipped != skips(1, 0, 0) || !slices.Equal(p.Domains, []string{"full:example.com"}) {
			t.Errorf("%s: %+v, %v", name, p, err)
		}
	}
	if _, err := Parse("2001:db8::/32\n::1\n", true); !errors.Is(err, ErrNoEntries) {
		t.Errorf("IPv6 alone: %v, want %v", err, ErrNoEntries)
	}
	if _, fault := ParseEntry("2001:db8::/32"); fault != IPv6 {
		t.Errorf("a single IPv6 entry: fault %v, want %v", fault, IPv6)
	}
}

// Public keeps what this release admits as it is, and of a wider prefix the parts it admits.
func TestPublicKeepsWhatIsStillAdmitted(t *testing.T) {
	for entry, want := range map[string][]string{
		"domain:example.com": {"domain:example.com"},
		"203.0.113.0/24":     {"203.0.113.0/24"},
		"198.18.0.0/15":      nil,
		"198.19.7.7/32":      nil,
		"198.16.0.0/14":      {"198.16.0.0/15"},
		"198.18.0.0/14":      {"198.16.0.0/15"},
		"2001:db8::/32":      nil,
		"example.com":        nil,
	} {
		got := Public(entry)
		if !slices.Equal(got, want) {
			t.Errorf("Public(%q) = %v, want %v", entry, got, want)
		}
	}
	whole := Public("0.0.0.0/0")
	for _, part := range whole {
		if !Canonical(part) {
			t.Errorf("a part of the whole space, %s, is not admitted", part)
		}
	}
	if len(whole) == 0 {
		t.Error("nothing of the whole space is admitted")
	}
}
