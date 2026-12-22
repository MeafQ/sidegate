package rulelist

import "testing"

func TestParseDestinationNormalisesAndRefuses(t *testing.T) {
	for _, c := range []struct {
		query string
		kind  DestinationKind
		name  string
		fault Fault
	}{
		{"  WWW.YouTube.com. ", DestinationDomain, "www.youtube.com", 0},
		{"localhost", DestinationDomain, "localhost", 0},
		{"Пример.РФ.", DestinationDomain, "xn--e1afmkfd.xn--p1ai", 0},
		{"WWW.İ.Example", DestinationDomain, "www.xn--i-9bb.example", 0},
		{"例え。jp。", DestinationDomain, "xn--r8jz45g.jp", 0},
		{"example.com..", "", "", Invalid},
		{"203.0.113.7", DestinationIPv4, "203.0.113.7", 0},
		{"", "", "", Invalid},
		{"   ", "", "", Invalid},
		{"exa mple.com", "", "", Invalid},
		{"https://example.com", "", "", Invalid},
		{"1.2.3", "", "", Invalid},
		{"2001:db8::1", "", "", IPv6},
		{"[2001:db8::1]", "", "", IPv6},
		{"192.168.1.10", "", "", Private},
		{"10.0.0.1", "", "", Private},
		{"198.18.0.1", "", "", Private},
		{"198.19.255.254", "", "", Private},
	} {
		got, fault := ParseDestination(c.query)
		if fault != c.fault || got.Kind != c.kind || got.Name != c.name {
			t.Errorf("%q: %+v %v, want %s %q %v", c.query, got, fault, c.kind, c.name, c.fault)
		}
	}
}

func TestDestinationMatchesTheEntriesTheCoreDoes(t *testing.T) {
	domains := []string{"domain:youtube.com", "full:exact.example.org"}
	ips := []string{"203.0.113.0/24", "198.51.100.7/32"}
	for _, c := range []struct {
		query string
		want  bool
	}{
		{"youtube.com", true},
		{"www.youtube.com", true},
		{"notyoutube.com", false},
		{"exact.example.org", true},
		{"sub.exact.example.org", false},
		{"example.org", false},
		{"203.0.113.200", true},
		{"198.51.100.7", true},
		{"198.51.100.8", false},
	} {
		d, fault := ParseDestination(c.query)
		if fault != 0 {
			t.Fatalf("%q refused: %v", c.query, fault)
		}
		if got := d.MatchedBy(domains, ips); got != c.want {
			t.Errorf("%q matched %v, want %v", c.query, got, c.want)
		}
	}
	if d, _ := ParseDestination("youtube.com"); d.MatchedBy(nil, []string{"203.0.113.0/24"}) {
		t.Error("a domain matched an IP entry")
	}
}
