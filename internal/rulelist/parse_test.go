package rulelist

import (
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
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
			if err != nil || !slices.Equal(p.Domains, domains) || !slices.Equal(p.IPs, ips) || p.Skipped != 0 {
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
		{"*", Invalid},
		{"*.*.example.com", Invalid},
		{"example..com", Invalid},
		{"example.com.", Invalid},
		{"-a.example.com", Invalid},
		{"a-.example.com", Invalid},
		{long + ".example.com", Invalid},
		{wide, Invalid},
		{"bücher.example", Invalid},
		{"foo_bar.example.com", Invalid},
		{"example.com/path", Invalid},
		{"https://example.com", Invalid},
		{"example.com:443", Invalid},
		{"example.com other.com", Invalid},
		{"example.com#glued", Invalid},
		{"0.0.0.0 ads.example.com", Invalid},
		{"domain:", Invalid},
		{"domain:.example.com", Invalid},
		{"domain:*.example.com", Invalid},
		{"full:", Invalid},
		{"full:ru", Invalid},
		{"regexp:^ads", Invalid},
		{"keyword:ads", Invalid},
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
		if _, err := Parse(text, true); !errors.As(err, &line) || line != (LineError{Line: 4, Fault: c.fault}) {
			t.Errorf("pasted %q: %v", c.entry, err)
		}
		p, err := Parse(text, false)
		if err != nil || p.Skipped != 1 || len(p.Domains) != 1 || len(p.IPs) != 1 {
			t.Errorf("remote %q: %+v, %v", c.entry, p, err)
		}
	}
}

// The page shows these words as they are.
func TestALineErrorsWords(t *testing.T) {
	for fault, want := range map[Fault]string{Invalid: "Invalid entry on line 3", Private: "Private IP range on line 3", IPv6: "IPv6 is not supported on line 3"} {
		if got := (LineError{Line: 3, Fault: fault}).Error(); got != want {
			t.Errorf("%q, want %q", got, want)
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
	if err != nil || remote.Digest != a.Digest || remote.Skipped != 1 {
		t.Errorf("a skipped line changed the digest: %+v, %v", remote, err)
	}
}

func TestTheCaps(t *testing.T) {
	entries := func(n int) string {
		var b strings.Builder
		for i := range n {
			fmt.Fprintf(&b, "h%d.example\n", i)
		}
		return b.String()
	}
	for _, strict := range []bool{true, false} {
		if p, err := Parse(entries(MaxEntries), strict); err != nil || len(p.Domains) != MaxEntries {
			t.Errorf("strict %v, at the entry cap: %d, %v", strict, len(p.Domains), err)
		}
		if _, err := Parse(entries(MaxEntries+1), strict); !errors.Is(err, ErrTooManyEntries) {
			t.Errorf("strict %v, past the entry cap: %v", strict, err)
		}
		if _, err := Parse(entries(MaxEntries)+"h0.example\n", strict); err != nil {
			t.Errorf("strict %v, a repeat at the entry cap: %v", strict, err)
		}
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
