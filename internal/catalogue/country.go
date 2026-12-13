package catalogue

import (
	"cmp"
	"errors"
	"regexp"
	"strings"
	"unicode"

	"sidegate/internal/domain"
)

// CountryRule assigns Country to every server whose name matches Regex. Rules are the owner's and
// apply in order. The first match wins, ahead of any flag.
type CountryRule struct {
	Regex, Country string
}

type CountryPolicy struct {
	LabelRules []CountryRule
}

var ErrInvalidCountryRule = errors.New("catalogue: invalid country rule")

type countryRule struct {
	pattern *regexp.Regexp
	code    string
}

type countryResolver struct {
	rules []countryRule
}

func newCountryResolver(policy CountryPolicy) (*countryResolver, error) {
	r := &countryResolver{}
	for _, rule := range policy.LabelRules {
		code := strings.ToUpper(strings.TrimSpace(rule.Country))
		pattern, err := regexp.Compile(rule.Regex)
		if err != nil || len(code) != 2 || code[0] < 'A' || code[0] > 'Z' || code[1] < 'A' || code[1] > 'Z' {
			return nil, ErrInvalidCountryRule
		}
		r.rules = append(r.rules, countryRule{pattern: pattern, code: code})
	}
	return r, nil
}

// country reads an owner's rule over the server's label, then the one flag its tags carry, then the
// one flag its home config's remarks carry, then the one country code its tags open with, then the
// one its home config's remarks open with.
func (r *countryResolver) country(n named) domain.Country {
	for _, rule := range r.rules {
		if rule.pattern.MatchString(n.label()) {
			return domain.Country{Code: rule.code, Source: domain.CountryRule}
		}
	}
	if code, ok := oneFlag(strings.Join(n.tags, " ")); ok {
		return domain.Country{Code: code, Source: domain.CountryTagFlag}
	}
	if code, ok := oneFlag(n.remarks); ok {
		return domain.Country{Code: code, Source: domain.CountryConfigFlag}
	}
	if code, ok := oneCode(n.tags); ok {
		return domain.Country{Code: code, Source: domain.CountryLabelCode}
	}
	if code, ok := labelCode(n.remarks); ok {
		return domain.Country{Code: code, Source: domain.CountryLabelCode}
	}
	return domain.Country{}
}

// isoCodes are ISO 3166-1's alpha-2 codes, with UK for GB, as feeds name Britain's servers.
var isoCodes = func() map[string]string {
	codes := map[string]string{"UK": "GB"}
	for _, code := range strings.Fields(`AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS
		BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO
		FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG
		KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY
		MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI
		SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU
		WF WS YE YT ZA ZM ZW`) {
		codes[code] = code
	}
	return codes
}()

// roleCodes are codes a feed means as a role, an AI or a TV server, a transport or a CDN, far more often
// than as a country no VPN serves from, so they name none. asWords are codes that are English words too,
// which name nothing ahead of more words with only a space between, as "IN Europe" or "MY Server".
var (
	roleCodes = map[string]bool{"AI": true, "TV": true, "IO": true, "FM": true, "WS": true, "CF": true, "SS": true, "TG": true}
	asWords   = map[string]bool{"AM": true, "AS": true, "AT": true, "BE": true, "BY": true, "DO": true, "ID": true, "IN": true,
		"IS": true, "IT": true, "ME": true, "MY": true, "NO": true, "SO": true, "TO": true}
)

// labelCode reads a label that names a country by its upper-case ISO code: alone or with a number, as
// "FR", "FR-2", "DE #1" or "NL_01", or ahead of more of its name, as "DE - Frankfurt", "FR | Paris" or
// "NL Amsterdam". The code must be ISO 3166's and no role's, and a word's names nothing ahead of more
// words with only a space between. It reads no further than it must, since a label can be megabytes.
func labelCode(label string) (string, bool) {
	label = strings.TrimSpace(label)
	if len(label) < 2 || label[0] < 'A' || label[0] > 'Z' || label[1] < 'A' || label[1] > 'Z' {
		return "", false
	}
	head, rest := label[:2], label[2:]
	code, ok := isoCodes[head]
	if !ok || roleCodes[head] {
		return "", false
	}
	if number := strings.TrimLeft(rest, "-#_. \t"); rest == "" || number != "" && strings.Trim(number, "0123456789") == "" {
		return code, true
	}
	after := strings.TrimLeftFunc(rest, unicode.IsSpace)
	named := len(after) < len(rest) && !asWords[head]
	for _, delimiter := range []string{"-", "|", "·", ":", "/"} {
		if more, cut := strings.CutPrefix(after, delimiter); cut {
			named = strings.TrimLeftFunc(more, unicode.IsSpace) != ""
			break
		}
	}
	if !named {
		return "", false
	}
	return code, true
}

// oneCode is the one country the labels name by code. Two different ones name nothing.
func oneCode(labels []string) (string, bool) {
	found := ""
	for _, label := range labels {
		code, ok := labelCode(label)
		if !ok || code == found {
			continue
		}
		if found != "" {
			return "", false
		}
		found = code
	}
	return found, found != ""
}

const regionalA, regionalZ = 0x1f1e6, 0x1f1ff

// PlainLabel is a label without its flag emoji, which the page draws from the country instead. A label
// that is nothing but flags, as a config's remarks can be, stays as it is. A server's name never is.
func PlainLabel(label string) string { return cmp.Or(withoutFlags(label), label) }

func withoutFlags(label string) string {
	return strings.Join(strings.Fields(strings.Map(func(r rune) rune {
		if r >= regionalA && r <= regionalZ {
			return -1
		}
		return r
	}, label)), " ")
}

// oneFlag reads a label's flag emoji, each a pair of regional indicator symbols. Exactly
// one distinct flag names a country. Several or none name nothing.
func oneFlag(label string) (string, bool) {
	found := ""
	var first rune
	for _, r := range label {
		switch {
		case r < regionalA || r > regionalZ:
			first = 0
		case first == 0:
			first = r
		default:
			code := string([]rune{'A' + first - regionalA, 'A' + r - regionalA})
			first = 0
			if found != "" && found != code {
				return "", false
			}
			found = code
		}
	}
	return found, found != ""
}
