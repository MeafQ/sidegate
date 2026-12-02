// Package rulelist reads lists of domains and IPv4 ranges, pasted or fetched, into the one canonical
// form routing rules are rendered from.
package rulelist

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/netip"
	"slices"
	"strings"

	"sidegate/internal/domain"
)

const (
	MaxManualBytes = 512 << 10
	MaxRemoteBytes = 8 << 20
	MaxEntries     = 250_000

	maxDomain = 253
	maxLabel  = 63
)

var (
	ErrTooLarge       = errors.New("Too large")
	ErrTooManyEntries = errors.New("Too many entries")
	ErrNoEntries      = errors.New("No domains or IPs")
	ErrBinaryFormat   = errors.New("Unsupported binary rule-set")
	// ErrAmbiguousJSON is a JSON object that is both a sing-box rule-set and a routing profile, which
	// no reader takes, so a paste and a fetch of it never read it as different things.
	ErrAmbiguousJSON = errors.New("That JSON is both a sing-box rule-set and a routing profile")
)

// Fault is why a line is no entry.
type Fault uint8

const (
	Invalid Fault = iota + 1
	Private
	IPv6
	Conditional // A sing-box rule matches only under a condition no entry carries.
)

// LineError is the first line a strict parse refuses. Its words are the page's.
type LineError struct {
	Line  int // From 1.
	Fault Fault
}

func (e LineError) Error() string {
	switch e.Fault {
	case Private:
		return fmt.Sprintf("Private IP range on line %d", e.Line)
	case IPv6:
		return fmt.Sprintf("IPv6 is not supported on line %d", e.Line)
	case Conditional:
		return fmt.Sprintf("Unsupported rule condition on line %d", e.Line)
	}
	return fmt.Sprintf("Invalid entry on line %d", e.Line)
}

// Parsed is what a list's text holds.
type Parsed = domain.EntrySet

// Parse reads a list from plain text, Clash/Mihomo YAML, Surge/Shadowrocket, AdGuard, hosts, or a
// sing-box JSON rule-set, and a remote list from a compiled sing-box .srs or Mihomo .mrs too. Strict
// refuses the first line or rule that is no entry, as pasted text is read, and any binary; otherwise
// unsupported lines and rules are skipped and counted, as a remote list is. Other binaries (.dat),
// Happ and INCY deeplinks, and empty lists are always refused.
func Parse(text string, strict bool) (Parsed, error) {
	return parse(context.Background(), text, strict)
}

// parse is Parse, a compiled rule-set's decoding stopping once ctx is done.
func parse(ctx context.Context, text string, strict bool) (Parsed, error) {
	limit := MaxRemoteBytes
	if strict {
		limit = MaxManualBytes
	}
	if len(text) > limit {
		return Parsed{}, ErrTooLarge
	}
	if IsDeeplink(text) {
		return Parsed{}, ErrDeeplinkNotSupported
	}
	if isBinary(text) {
		if strict {
			return Parsed{}, ErrBinaryFormat
		}
		return parseBinary(ctx, text)
	}
	body := strings.TrimPrefix(text, "\xef\xbb\xbf")
	if strings.HasPrefix(strings.TrimSpace(body), "{") {
		if shape, ok := shapeOf(body); ok && shape.ruleSet && shape.profile {
			return Parsed{}, ErrAmbiguousJSON
		}
		return parseJSON(body, strict)
	}
	return parseLines(body, strict)
}

// isBinary catches compiled rule-sets (.srs, .mrs, .dat) and arbitrary binary files before line parsing.
func isBinary(text string) bool {
	if strings.IndexByte(text, 0) >= 0 {
		return true
	}
	if strings.HasPrefix(text, zstdMagic) { // .mrs
		return true
	}
	if IsGeoDat([]byte(text[:min(len(text), headBytes)]), len(text) <= headBytes) {
		return true
	}
	return len(text) >= 4 && text[:3] == srsMagic && text[3] >= 1 && text[3] <= 5
}

// stringList decodes a sing-box JSON field that may be a single string or an array of strings.
type stringList []string

func (s *stringList) UnmarshalJSON(data []byte) error {
	var one string
	if err := json.Unmarshal(data, &one); err == nil {
		*s = []string{one}
		return nil
	}
	var many []string
	if err := json.Unmarshal(data, &many); err != nil {
		return err
	}
	*s = many
	return nil
}

// jsonShape is what a JSON object's top-level fields say it is: a sing-box rule-set, which holds
// "rules" as an array, or a routing profile, which holds a bucket as one. Field names match whatever
// their case, as both readers match them.
type jsonShape struct{ ruleSet, profile bool }

// jsonValue is one top-level field's value, scanned and never kept: whether it is an array.
type jsonValue struct{ array bool }

func (v *jsonValue) UnmarshalJSON(b []byte) error {
	b = bytes.TrimLeft(b, " \t\r\n")
	v.array = len(b) > 0 && b[0] == '['
	return nil
}

// shapeOf is the one test of which JSON format body is, which Parse and ParseProfile share. It scans
// the object once and holds only its top-level field names, so a body of any size is told apart before
// any of its values is decoded. ok is false when body is no JSON object.
func shapeOf(body string) (shape jsonShape, ok bool) {
	var fields map[string]jsonValue
	if json.Unmarshal([]byte(body), &fields) != nil || fields == nil {
		return jsonShape{}, false
	}
	for key, value := range fields {
		if !value.array {
			continue
		}
		lower := strings.ToLower(key)
		shape.ruleSet = shape.ruleSet || lower == "rules"
		shape.profile = shape.profile || bucketField[lower]
	}
	return shape, true
}

// bucketField names, lower case, every bucket field of a routing profile.
var bucketField = func() map[string]bool {
	m := map[string]bool{}
	for _, b := range domain.ProfileBuckets {
		m[strings.ToLower(string(b))] = true
	}
	return m
}()

type singBoxRuleSet struct {
	Version int                          `json:"version"`
	Rules   []map[string]json.RawMessage `json:"rules"`
}

// singBoxRule is the part of a sing-box headless rule an entry can stand for. Its match fields are
// alternatives, so dropping one narrows the rule; every other field is a condition joined to them, so
// dropping one would broaden it.
type singBoxRule struct {
	Domain, DomainSuffix, IPCIDR stringList
	unsupported                  int // Alternatives no entry stands for: domain_keyword, domain_regex.
}

// errConditional says a rule matches only under a condition no entry carries.
var errConditional = errors.New("conditional rule")

func decodeSingBoxRule(raw map[string]json.RawMessage) (singBoxRule, error) {
	var r singBoxRule
	for key, value := range raw {
		var into *stringList
		switch key {
		case "domain":
			into = &r.Domain
		case "domain_suffix":
			into = &r.DomainSuffix
		case "ip_cidr":
			into = &r.IPCIDR
		case "domain_keyword", "domain_regex":
			var alt stringList
			if err := json.Unmarshal(value, &alt); err != nil {
				return singBoxRule{}, err
			}
			r.unsupported += len(alt)
			continue
		case "type":
			var t string
			if err := json.Unmarshal(value, &t); err != nil || (t != "" && t != "default") {
				return singBoxRule{}, errConditional
			}
			continue
		default:
			if !emptyJSON(value) {
				return singBoxRule{}, errConditional
			}
			continue
		}
		if err := json.Unmarshal(value, into); err != nil {
			return singBoxRule{}, err
		}
	}
	return r, nil
}

// emptyJSON says a field holds no condition: null, false, "", [] or {}. A string of spaces is one.
func emptyJSON(value json.RawMessage) bool {
	var v any
	if err := json.Unmarshal(value, &v); err != nil {
		return false
	}
	switch v := v.(type) {
	case nil:
		return true
	case bool:
		return !v
	case string:
		return v == ""
	case []any:
		return len(v) == 0
	case map[string]any:
		return len(v) == 0
	}
	return false
}

func parseJSON(body string, strict bool) (Parsed, error) {
	var rs singBoxRuleSet
	if err := json.Unmarshal([]byte(body), &rs); err != nil {
		if strict {
			return Parsed{}, LineError{Line: 1, Fault: Invalid}
		}
		return Parsed{}, ErrNoEntries
	}
	domains, ips := map[string]bool{}, map[string]bool{}
	skipped := 0
	add := func(at string, into kind, fault Fault) error {
		switch {
		case fault != 0 && strict:
			return LineError{Line: 1, Fault: fault}
		case fault != 0:
			skipped++
			return nil
		case into == anIP:
			ips[at] = true
		default:
			domains[at] = true
		}
		if len(domains)+len(ips) > MaxEntries {
			return ErrTooManyEntries
		}
		return nil
	}
	for _, raw := range rs.Rules {
		r, err := decodeSingBoxRule(raw)
		if err != nil {
			if strict {
				fault := Invalid
				if errors.Is(err, errConditional) {
					fault = Conditional
				}
				return Parsed{}, LineError{Line: 1, Fault: fault}
			}
			skipped++
			continue
		}
		if r.unsupported > 0 {
			if strict {
				return Parsed{}, LineError{Line: 1, Fault: Invalid}
			}
			skipped += r.unsupported
		}
		for _, d := range r.Domain {
			at, into, fault := named("full:", strings.ToLower(strings.TrimSpace(d)), dottedHost(strings.ToLower(strings.TrimSpace(d))))
			if err := add(at, into, fault); err != nil {
				return Parsed{}, err
			}
		}
		for _, d := range r.DomainSuffix {
			name := strings.TrimPrefix(strings.ToLower(strings.TrimSpace(d)), ".")
			at, into, fault := named("domain:", name, hostname(name))
			if err := add(at, into, fault); err != nil {
				return Parsed{}, err
			}
		}
		for _, c := range r.IPCIDR {
			at, into, fault := parseIP(strings.ToLower(strings.TrimSpace(c)))
			if err := add(at, into, fault); err != nil {
				return Parsed{}, err
			}
		}
	}
	return finish(domains, ips, skipped)
}

func parseLines(body string, strict bool) (Parsed, error) {
	domains, ips := map[string]bool{}, map[string]bool{}
	skipped, n := 0, 0
	for line := range strings.Lines(body) {
		n++
		entry := strings.TrimSpace(uncommented(line))
		if entry == "" || strings.EqualFold(entry, "payload:") {
			continue
		}
		entry = unwrapYAML(entry)
		if entry == "" {
			continue
		}
		if hosts, ok := hostsEntries(entry); ok {
			for _, h := range hosts {
				if isLoopbackHost(h) {
					continue
				}
				at, _, fault := named("full:", h, dottedHost(h))
				if fault != 0 {
					if strict {
						return Parsed{}, LineError{Line: n, Fault: fault}
					}
					skipped++
					continue
				}
				domains[at] = true
				if len(domains)+len(ips) > MaxEntries {
					return Parsed{}, ErrTooManyEntries
				}
			}
			continue
		}
		at, into, fault := canonical(entry)
		switch {
		case fault != 0 && strict:
			return Parsed{}, LineError{Line: n, Fault: fault}
		case fault != 0:
			skipped++
			continue
		case into == anIP:
			ips[at] = true
		default:
			domains[at] = true
		}
		if len(domains)+len(ips) > MaxEntries {
			return Parsed{}, ErrTooManyEntries
		}
	}
	return finish(domains, ips, skipped)
}

func finish(domains, ips map[string]bool, skipped int) (Parsed, error) {
	if len(domains)+len(ips) == 0 {
		return Parsed{}, ErrNoEntries
	}
	p := Parsed{Domains: slices.Sorted(maps.Keys(domains)), IPs: slices.Sorted(maps.Keys(ips)), Skipped: skipped}
	p.Digest = digest(p)
	return p, nil
}

// Union is every entry of sets, sorted and once each, with the digest a list of them alone has: one set
// is itself. Skipped is the sum of theirs.
func Union(sets ...Parsed) Parsed {
	switch len(sets) {
	case 0:
		return Parsed{}
	case 1:
		return sets[0]
	}
	domains, ips, skipped := map[string]bool{}, map[string]bool{}, 0
	for _, s := range sets {
		for _, d := range s.Domains {
			domains[d] = true
		}
		for _, ip := range s.IPs {
			ips[ip] = true
		}
		skipped += s.Skipped
	}
	p := Parsed{Domains: slices.Sorted(maps.Keys(domains)), IPs: slices.Sorted(maps.Keys(ips)), Skipped: skipped}
	if !p.Empty() {
		p.Digest = digest(p)
	}
	return p
}

// Entries is the set canonical entries make, as ParseEntry gives them.
func Entries(entries []string) Parsed {
	var p Parsed
	for _, e := range entries {
		if strings.HasPrefix(e, "domain:") || strings.HasPrefix(e, "full:") {
			p.Domains = append(p.Domains, e)
		} else {
			p.IPs = append(p.IPs, e)
		}
	}
	return Union(p, Parsed{})
}

// ParseEntry reads one entry a rule holds of its own, as a pasted line is read, into the core's syntax.
func ParseEntry(raw string) (string, Fault) {
	entry := strings.TrimSpace(raw)
	if entry == "" || strings.ContainsAny(entry, "\r\n") {
		return "", Invalid
	}
	at, _, fault := canonical(entry)
	return at, fault
}

// Canonical says entry is in the core's syntax, as ParseEntry writes one.
func Canonical(entry string) bool {
	at, fault := ParseEntry(entry)
	return fault == 0 && at == entry
}

// digest needs no mark between the two kinds, since every domain begins "domain:" or "full:".
func digest(p Parsed) string {
	h := sha256.New()
	for _, entry := range slices.Concat(p.Domains, p.IPs) {
		h.Write([]byte(entry))
		h.Write([]byte{'\n'})
	}
	return hex.EncodeToString(h.Sum(nil))
}

func uncommented(line string) string {
	trimmed := strings.TrimSpace(line)
	if strings.HasPrefix(trimmed, "#") || strings.HasPrefix(trimmed, "//") || strings.HasPrefix(trimmed, ";") || strings.HasPrefix(trimmed, "!") {
		return ""
	}
	for i := 1; i < len(line); i++ {
		if line[i] == '#' && (line[i-1] == ' ' || line[i-1] == '\t') {
			return line[:i]
		}
	}
	return line
}

// unwrapYAML strips a Clash/Mihomo YAML list prefix ("- ") and matching surrounding quotes.
func unwrapYAML(entry string) string {
	if strings.HasPrefix(entry, "- ") || strings.HasPrefix(entry, "-\t") {
		entry = strings.TrimSpace(entry[1:])
	}
	if len(entry) >= 2 && ((entry[0] == '\'' && entry[len(entry)-1] == '\'') || (entry[0] == '"' && entry[len(entry)-1] == '"')) {
		entry = strings.TrimSpace(entry[1 : len(entry)-1])
	}
	return entry
}

// hostsEntries recognizes hosts-file lines ("0.0.0.0 example.com" or "127.0.0.1 a.com b.com").
func hostsEntries(entry string) ([]string, bool) {
	fields := strings.Fields(entry)
	if len(fields) < 2 || (fields[0] != "0.0.0.0" && fields[0] != "127.0.0.1") {
		return nil, false
	}
	out := make([]string, len(fields)-1)
	for i, f := range fields[1:] {
		out[i] = strings.ToLower(f)
	}
	return out, true
}

func isLoopbackHost(h string) bool {
	switch h {
	case "localhost", "localhost.localdomain", "broadcasthost", "local", "ip6-localhost", "ip6-loopback", "0.0.0.0":
		return true
	}
	return false
}

type kind uint8

const (
	aDomain kind = iota
	anIP
)

// canonical is an entry in the form the core takes: "domain:" or "full:" and a name, or an IPv4 prefix.
// Accepts plain domains, Xray prefixes, Clash/Surge comma rules, AdGuard ||domain^, and IPv4/CIDR.
func canonical(entry string) (string, kind, Fault) {
	entry = strings.ToLower(entry)
	if strings.Contains(entry, ",") {
		return canonicalComma(entry)
	}
	if name, ok := strings.CutPrefix(entry, "||"); ok {
		return canonicalAdGuard(name)
	}
	if name, ok := strings.CutPrefix(entry, "domain:"); ok {
		return named("domain:", name, hostname(name))
	}
	if name, ok := strings.CutPrefix(entry, "full:"); ok {
		return named("full:", name, dottedHost(name))
	}
	if p, ok := prefix(entry); ok {
		return checkIP(p)
	}
	if name, ok := strings.CutPrefix(entry, "+."); ok {
		return named("domain:", name, hostname(name)) // A suffix by its syntax, so a single label is one.
	}
	name := entry
	switch {
	case strings.HasPrefix(entry, "*."):
		name = entry[2:]
	case strings.HasPrefix(entry, "."):
		name = entry[1:]
	}
	return named("domain:", name, dottedHost(name))
}

func canonicalComma(entry string) (string, kind, Fault) {
	ruleType, rest, ok := strings.Cut(entry, ",")
	if !ok {
		return "", aDomain, Invalid
	}
	val, _, _ := strings.Cut(rest, ",")
	val = strings.TrimSpace(val)
	switch strings.TrimSpace(ruleType) {
	case "domain-suffix", "host-suffix":
		name := strings.TrimPrefix(val, ".")
		return named("domain:", name, hostname(name))
	case "domain", "host":
		return named("full:", val, dottedHost(val))
	case "ip-cidr":
		return parseIP(val)
	case "ip-cidr6":
		return "", anIP, IPv6
	}
	return "", aDomain, Invalid
}

func canonicalAdGuard(rest string) (string, kind, Fault) {
	if strings.ContainsAny(rest, "$/*") {
		return "", aDomain, Invalid
	}
	name := strings.TrimSuffix(rest, "^")
	if strings.Contains(name, "^") {
		return "", aDomain, Invalid
	}
	return named("domain:", name, dottedHost(name))
}

func parseIP(entry string) (string, kind, Fault) {
	p, ok := prefix(entry)
	if !ok {
		return "", anIP, Invalid
	}
	return checkIP(p)
}

func checkIP(p netip.Prefix) (string, kind, Fault) {
	switch {
	case !p.Addr().Is4():
		return "", anIP, IPv6
	case slices.ContainsFunc(unroutable, p.Overlaps):
		return "", anIP, Private
	}
	return p.Masked().String(), anIP, 0
}

func dottedHost(name string) bool { return hostname(name) && strings.Contains(name, ".") }

func named(prefix, name string, ok bool) (string, kind, Fault) {
	if !ok {
		return "", aDomain, Invalid
	}
	return prefix + name, aDomain, 0
}

func prefix(entry string) (netip.Prefix, bool) {
	if addr, err := netip.ParseAddr(entry); err == nil {
		return netip.PrefixFrom(addr, addr.BitLen()), true
	}
	p, err := netip.ParsePrefix(entry)
	return p, err == nil
}

// unroutable is every IPv4 range no public destination is in.
var unroutable = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),
	netip.MustParsePrefix("10.0.0.0/8"),
	netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("127.0.0.0/8"),
	netip.MustParsePrefix("169.254.0.0/16"),
	netip.MustParsePrefix("172.16.0.0/12"),
	netip.MustParsePrefix("192.168.0.0/16"),
	netip.MustParsePrefix("224.0.0.0/4"),
	netip.MustParsePrefix("240.0.0.0/4"),
}

// hostname says name is RFC 1123 labels in lower case, as the core compares them, and not all digits at
// the end, as no top-level domain is, so a malformed address isn't one.
func hostname(name string) bool {
	if name == "" || len(name) > maxDomain {
		return false
	}
	labels := strings.Split(name, ".")
	for _, l := range labels {
		if !label(l) {
			return false
		}
	}
	return strings.Trim(labels[len(labels)-1], "0123456789") != ""
}

func label(l string) bool {
	if l == "" || len(l) > maxLabel || l[0] == '-' || l[len(l)-1] == '-' {
		return false
	}
	for _, c := range []byte(l) {
		if !(c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '-') {
			return false
		}
	}
	return true
}
