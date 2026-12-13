package catalogue

import (
	"fmt"
	"strings"
	"testing"

	"sidegate/internal/domain"
)

// A label names a country by its upper-case ISO code alone, with a number, or ahead of more of its
// name, as feeds with no flags do. A code that is no country's, a role's, or a word's ahead of words
// names none.
func TestALabelNamesItsCountryByCode(t *testing.T) {
	for label, want := range map[string]string{
		"FR": "FR", "FR-2": "FR", "FR-3": "FR", "FR2": "FR", "DE #1": "DE", "NL_01": "NL", "US-02": "US", "JP": "JP", "SG-1": "SG",
		"SE.3": "SE", " PL ": "PL", "IT-3": "IT", "NO-1": "NO", "IN": "IN",
		"DE - Frankfurt": "DE", "FR | Paris": "FR", "NL Amsterdam": "NL", "US West": "US", "US | West": "US", "NL #2": "NL",
		"IT - Milan": "IT", "AT/Vienna": "AT", "CH: Zurich": "CH", "DE · Berlin": "DE",
		"UK": "GB", "UK-1": "GB", "UK-2": "GB", "UK - London": "GB",
		"no flag": "", "MY Server": "", "IN Europe": "", "IT Crowd": "", "NO Flag": "", "EU-1": "", "EU": "", "A": "", "": "",
		"fr-2": "", "Fr": "", "FRA": "", "DEV": "", "DEV-1": "", "Frankfurt": "", "proxy": "", "XX-1": "", "FR-": "", "FR-two": "FR", "MY-1": "MY", "MY - Kuala Lumpur": "MY", "DE  ": "DE",
		"AI": "", "AI-1": "", "TV": "", "TV Box": "", "WS": "", "CF-1": "", "IO": "",
	} {
		got, ok := labelCode(label)
		if got != want || ok != (want != "") {
			t.Errorf("labelCode(%q) = %q, %v, want %q", label, got, ok, want)
		}
	}
}

func TestEveryISOCodeIsKnownOnce(t *testing.T) {
	if len(isoCodes) != 250 {
		t.Errorf("%d codes, want ISO 3166's 249 and UK", len(isoCodes))
	}
	for code := range roleCodes {
		if _, ok := isoCodes[code]; !ok {
			t.Errorf("role %s is no ISO code", code)
		}
	}
	for code := range asWords {
		if _, ok := isoCodes[code]; !ok {
			t.Errorf("word %s is no ISO code", code)
		}
	}
}

// The code comes after every flag and every rule: a tag's code, then the remarks', and two different
// codes in the tags give the remarks' instead.
func TestACountryCodeComesLast(t *testing.T) {
	resolver, err := newCountryResolver(CountryPolicy{LabelRules: []CountryRule{{Regex: "Frankfurt", Country: "DE"}}})
	if err != nil {
		t.Fatal(err)
	}
	server := func(remarks string, tags ...string) named {
		tag := ""
		if len(tags) > 0 {
			tag = tags[0]
		}
		name, _ := domain.NewName(remarks, tag)
		return named{name: name, remarks: remarks, tags: append([]string{}, tags...)}
	}
	for _, c := range []struct {
		name   string
		server named
		want   domain.Country
	}{
		{"a share link named by code", server("FR"), domain.Country{Code: "FR", Source: domain.CountryLabelCode}},
		{"a share link named by code and number", server("FR-3"), domain.Country{Code: "FR", Source: domain.CountryLabelCode}},
		{"a share link named by code and city", server("DE - Frankfurt"), domain.Country{Code: "DE", Source: domain.CountryRule}},
		{"UK is Britain's", server("UK-1"), domain.Country{Code: "GB", Source: domain.CountryLabelCode}},
		{"a tag's code beats the remarks'", server("DE", "NL-1"), domain.Country{Code: "NL", Source: domain.CountryLabelCode}},
		{"one code in two tags", server("Config", "NL-1", "NL-2"), domain.Country{Code: "NL", Source: domain.CountryLabelCode}},
		{"two codes in the tags give the remarks'", server("SE", "NL-1", "DE-1"), domain.Country{Code: "SE", Source: domain.CountryLabelCode}},
		{"a tag's flag beats a code", server("FR-2", "🇩🇪 proxy"), domain.Country{Code: "DE", Source: domain.CountryTagFlag}},
		{"the config's flag beats a tag's code", server("Sweden 🇸🇪", "FR-2"), domain.Country{Code: "SE", Source: domain.CountryConfigFlag}},
		{"a rule beats a code", server("Frankfurt", "NL-1"), domain.Country{Code: "DE", Source: domain.CountryRule}},
		{"no code", server("MY Server", "no flag"), domain.Country{}},
		{"Shadowsocks prefix is not South Sudan", server("SS-HK-01"), domain.Country{}},
		{"Telegram prefix is not Togo", server("TG: @freevpn"), domain.Country{}},
		{"no country's code", server("EU-1"), domain.Country{}},
	} {
		if got := resolver.country(c.server); got != c.want {
			t.Errorf("%s: %+v, want %+v", c.name, got, c.want)
		}
	}
}

// A feed of share links named FR, FR-2 and DE - Frankfurt gives each its country from its name.
func TestAFeedOfServersNamedByCodeHasTheirCountries(t *testing.T) {
	var links []string
	for i, name := range []string{"FR", "FR-2", "DE - Frankfurt", "NL #2", "Lab"} {
		links = append(links, fmt.Sprintf("trojan://pw@s%d.example.net:443#%s", i, strings.NewReplacer(" ", "%20", "#", "%23").Replace(name)))
	}
	doc, err := Parse([]byte(strings.Join(links, "\n")), Detect, Limits{})
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]domain.Country{}
	for _, e := range doc.Entries() {
		got[e.Label] = e.Country
	}
	code := func(c string) domain.Country { return domain.Country{Code: c, Source: domain.CountryLabelCode} }
	want := map[string]domain.Country{"FR": code("FR"), "FR-2": code("FR"), "DE - Frankfurt": code("DE"), "NL #2": code("NL"), "Lab": {}}
	for label, country := range want {
		if got[label] != country {
			t.Errorf("%q: %+v, want %+v (all: %+v)", label, got[label], country, got)
		}
	}
}
