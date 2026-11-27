package catalogue

import (
	"crypto/sha256"
	"testing"
)

func TestAURLHasOneCanonicalForm(t *testing.T) {
	for _, c := range []struct{ raw, want, address string }{
		{"https://Raw.GitHubUserContent.com/Org/Repo/main/DEFAULT.JSON", "https://raw.githubusercontent.com/Org/Repo/main/DEFAULT.JSON", "raw.githubusercontent.com/Org/Repo/main/DEFAULT.JSON"},
		{"HTTPS://example.com", "https://example.com/", "example.com"},
		{"https://example.com/", "https://example.com/", "example.com"},
		{"https://example.com:443/a", "https://example.com/a", "example.com/a"},
		{"https://example.com:8443/a", "https://example.com:8443/a", "example.com:8443/a"},
		{"https://example.com:08443/a", "https://example.com:8443/a", "example.com:8443/a"},
		{"https://example.com/a//b/./../%2Fc%2f", "https://example.com/a//b/./../%2Fc%2f", "example.com/a//b/./../%2Fc%2f"},
		{"https://example.com/a?b=1&a=2&b=1&C=%7E+x", "https://example.com/a?b=1&a=2&b=1&C=%7E+x", "example.com/a"},
		{"https://example.com/a?", "https://example.com/a?", "example.com/a"},
		{"https://example.com/a#frag", "https://example.com/a", "example.com/a"},
		{"https://example.com/a?q#frag", "https://example.com/a?q", "example.com/a"},
		{"https://[2001:DB8:0::1]:8443/x", "https://[2001:db8::1]:8443/x", "[2001:db8::1]:8443/x"},
		{"https://192.0.2.1/x", "https://192.0.2.1/x", "192.0.2.1/x"},
		{"https://xn--bcher-kva.example/", "https://xn--bcher-kva.example/", "xn--bcher-kva.example"},
	} {
		u, err := ParseURL(c.raw)
		if err != nil {
			t.Errorf("%s: %v", c.raw, err)
			continue
		}
		if u.String() != c.want || u.Address() != c.address || u.Digest() != sha256.Sum256([]byte(c.want)) {
			t.Errorf("%s reads as %s, %s", c.raw, u.String(), u.Address())
		}
		again, err := ParseURL(u.String())
		if err != nil || again != u {
			t.Errorf("%s doesn't read back as itself: %+v, %v", c.raw, again, err)
		}
	}
}

func TestAURLTheGatewayWontFetchIsRefused(t *testing.T) {
	for _, raw := range []string{"", "http://example.com/", "ftp://example.com/", "https://user:pw@example.com/", "https://user@example.com/",
		"https:///a", "https://example.com:/a", "https://example.com:0/a", "https://example.com:70000/a", "https://example.com:x/a",
		"https://[fe80::1%25eth0]/a", "https://bücher.example/", "https://ex%41mple.com/", "https://example.com/a?b c", "https:example.com",
		"https://[192.0.2.1]/"} {
		if u, err := ParseURL(raw); err == nil {
			t.Errorf("%q read as %s", raw, u.String())
		}
	}
}

func TestAQueryIsHiddenAndTheHostCompares(t *testing.T) {
	plain, _ := ParseURL("https://Example.com/a")
	query, _ := ParseURL("https://example.com/a?token=1")
	empty, _ := ParseURL("https://example.com/a?")
	if plain.HasQuery() || !query.HasQuery() || !empty.HasQuery() {
		t.Errorf("queries: %v %v %v", plain.HasQuery(), query.HasQuery(), empty.HasQuery())
	}
	if plain.Digest() == empty.Digest() || plain.Host() != HostKey("EXAMPLE.COM") {
		t.Error("an explicit empty query is the same URL, or the hosts differ")
	}
	v6, _ := ParseURL("https://[2001:db8::1]/")
	if v6.Host() != HostKey("2001:DB8::1") || DisplayHost("2001:DB8::1") != "[2001:db8::1]" || DisplayHost("Sub.Example.com") != "sub.example.com" {
		t.Errorf("hosts %q %q", v6.Host(), DisplayHost("2001:DB8::1"))
	}
}
