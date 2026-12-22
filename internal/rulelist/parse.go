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
	"io"
	"iter"
	"maps"
	"net/netip"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"golang.org/x/net/idna"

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
	Pattern     // A keyword, a regular expression or a wildcard.
)

// skip counts what fault kept from being an entry.
func skip(s *domain.Skipped, fault Fault) {
	switch fault {
	case IPv6:
		s.IPv6++
	case Pattern:
		s.Pattern++
	default:
		s.Invalid++
	}
}

// LineError is the first line a strict parse refuses. A JSON rule-set's is the one the entry or condition
// at fault is on, or the last one read of a broken one.
type LineError struct {
	Line  int // From 1.
	Fault Fault
}

func (e LineError) Error() string {
	switch e.Fault {
	case Private:
		return fmt.Sprintf("Private IP range on line %d", e.Line)
	case Conditional:
		return fmt.Sprintf("Unsupported rule condition on line %d", e.Line)
	}
	return fmt.Sprintf("Invalid entry on line %d", e.Line)
}

// Parsed is what a list's text holds.
type Parsed = domain.EntrySet

// Parse reads a list from plain text, Clash/Mihomo YAML, Surge/Shadowrocket, AdGuard, hosts, or a
// sing-box JSON rule-set, and a remote list from a compiled sing-box .srs or Mihomo .mrs too. Strict
// refuses the first line or rule that is no entry, as pasted text is read, and any binary, but skips
// and counts an IPv6 one; otherwise unsupported lines and rules are skipped and counted, as a remote
// list is. Other binaries (.dat),
// Happ and INCY deeplinks, and empty lists are always refused.
func Parse(text string, strict bool) (Parsed, error) {
	return parse(context.Background(), text, strict)
}

// parse is Parse, a compiled rule-set's decoding stopping once ctx is done.
func parse(ctx context.Context, text string, strict bool) (Parsed, error) {
	p, _, err := parseAny(ctx, text, strict, false)
	return p, err
}

// parseAny is parse, or with profiles a routing profile too when text is one, as a URL serves it: its JSON,
// or a deeplink that embeds it. A JSON body's shape is found once, whichever it turns out to be.
func parseAny(ctx context.Context, text string, strict, profiles bool) (Parsed, *Profile, error) {
	limit := MaxRemoteBytes
	if strict {
		limit = MaxManualBytes
	}
	if len(text) > limit {
		return Parsed{}, nil, ErrTooLarge
	}
	if IsDeeplink(text) {
		if !profiles {
			return Parsed{}, nil, ErrDeeplinkNotSupported
		}
		profile, err := servedProfile(text)
		if err != nil {
			return Parsed{}, nil, err
		}
		return Parsed{}, &profile, nil
	}
	if isBinary(text) {
		if strict {
			return Parsed{}, nil, ErrBinaryFormat
		}
		p, err := parseBinary(ctx, text)
		return p, nil, err
	}
	body := strings.TrimPrefix(text, "\xef\xbb\xbf")
	if strings.HasPrefix(strings.TrimSpace(body), "{") {
		shape, ok := shapeOf(body)
		switch {
		case ok && shape.ruleSet && shape.profile:
			return Parsed{}, nil, ErrAmbiguousJSON
		case ok && shape.profile && profiles:
			profile, err := shapedProfile(text, strings.TrimSpace(body), shape)
			if err == nil {
				return Parsed{}, &profile, nil
			}
			if !errors.Is(err, ErrNotProfile) {
				return Parsed{}, nil, err
			}
		}
		p, err := parseJSON(ctx, body, strict)
		return p, nil, err
	}
	p, err := parseLines(body, strict)
	return p, nil, err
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

// singBoxRule is the part of a sing-box headless rule an entry can stand for, each field as written.
// Its match fields are alternatives, so dropping one narrows the rule; every other field is a condition
// joined to them, so dropping one would broaden it. A field written twice is read as written last, but
// a condition, which makes the rule conditional wherever it stands.
type singBoxRule struct {
	domain, domainSuffix, ipCIDR jsonField
	keyword, regex               jsonField // Alternatives no entry stands for.
	kind                         jsonField // "type".
	condition                    int64     // Where the first is in the text, 0 for none.
}

// jsonField is a field's value as written, nil for one left out, and where in the text it begins.
type jsonField struct {
	raw json.RawMessage
	at  int64
}

// readSingBoxRule reads one rule's fields, the decoder at its start: null is a rule of none. Only JSON
// that is neither, or broken, fails it.
func readSingBoxRule(dec *json.Decoder) (singBoxRule, error) {
	var r singBoxRule
	switch token, err := dec.Token(); {
	case err != nil:
		return r, err
	case token == nil:
		return r, nil
	case token != json.Delim('{'):
		return r, errJSON
	}
	for dec.More() {
		token, err := dec.Token()
		if err != nil {
			return r, err
		}
		at := dec.InputOffset()
		var into *jsonField
		switch token.(string) {
		case "domain":
			into = &r.domain
		case "domain_suffix":
			into = &r.domainSuffix
		case "ip_cidr":
			into = &r.ipCIDR
		case "domain_keyword":
			into = &r.keyword
		case "domain_regex":
			into = &r.regex
		case "type":
			into = &r.kind
		default:
			var v emptyJSON
			if err := dec.Decode(&v); err != nil {
				return r, err
			}
			if !bool(v) && r.condition == 0 {
				r.condition = at
			}
			continue
		}
		if err := dec.Decode(&into.raw); err != nil {
			return r, err
		}
		into.at = dec.InputOffset() - int64(len(into.raw))
	}
	_, err := dec.Token()
	return r, err
}

// check is why the rule can't stand as its alternatives, 0 when it can: a condition, or a field written as
// no strings.
func (l *jsonList) check(r singBoxRule) Fault {
	if r.kind.raw != nil {
		l.at = r.kind.at
		var t string
		if json.Unmarshal(r.kind.raw, &t) != nil || (t != "" && t != "default") {
			return Conditional
		}
	}
	if r.condition != 0 {
		l.at = r.condition
		return Conditional
	}
	for _, field := range []jsonField{r.domain, r.domainSuffix, r.ipCIDR, r.keyword, r.regex} {
		if l.each(field, func(string) error { return nil }) != nil {
			return Invalid
		}
	}
	return 0
}

// each calls f with a field's one string, or each string of its array, as sing-box reads it. A field left
// out holds none; null holds one empty string, as does null in the array.
func (l *jsonList) each(field jsonField, f func(string) error) error {
	if field.raw == nil {
		return nil
	}
	l.at = field.at
	dec := json.NewDecoder(bytes.NewReader(field.raw))
	token, err := dec.Token()
	switch token := token.(type) {
	case nil:
		if err != nil {
			return err
		}
		return f("")
	case string:
		return f(token)
	case json.Delim:
		if token != '[' {
			return errNotStrings
		}
	default:
		return errNotStrings
	}
	for dec.More() {
		var s string
		err := dec.Decode(&s)
		l.at = field.at + dec.InputOffset()
		if err != nil {
			return err
		}
		if err := f(s); err != nil {
			return err
		}
	}
	return nil
}

// errNotStrings is a field written as neither a string nor an array of them.
var errNotStrings = errors.New("not a string or strings")

// emptyJSON says a field holds no condition: null, false, "", [] or {}. A string of spaces is one. It
// looks at the field as written, keeping none of it.
type emptyJSON bool

func (e *emptyJSON) UnmarshalJSON(b []byte) error {
	b = bytes.Trim(b, " \t\r\n")
	switch string(b) {
	case "null", "false", `""`:
		*e = true
		return nil
	}
	*e = len(b) >= 2 && (b[0] == '[' && b[len(b)-1] == ']' || b[0] == '{' && b[len(b)-1] == '}') &&
		len(bytes.Trim(b[1:len(b)-1], " \t\r\n")) == 0
	return nil
}

// jsonList is a sing-box rule-set's entries as its rules are read, one at a time, within MaxEntries.
type jsonList struct {
	text    string
	at      int64 // Where in text the reading is.
	strict  bool
	domains map[string]bool
	ips     map[string]bool
	skipped domain.Skipped
}

// refused is a strict parse's refusal of what is being read.
func (l *jsonList) refused(fault Fault) error {
	return LineError{Line: 1 + strings.Count(l.text[:l.at], "\n"), Fault: fault}
}

// add takes an entry, failing strict on its fault but an IPv6 one, which any list skips.
func (l *jsonList) add(at string, into kind, fault Fault) error {
	switch {
	case refuses(fault, l.strict):
		return l.refused(fault)
	case fault != 0:
		skip(&l.skipped, fault)
		return nil
	case into == anIP:
		l.ips[at] = true
	default:
		l.domains[at] = true
	}
	if len(l.domains)+len(l.ips) > MaxEntries {
		return ErrTooManyEntries
	}
	return nil
}

// rule adds what one rule stands for, or skips it whole when it can't stand.
func (l *jsonList) rule(r singBoxRule) error {
	if fault := l.check(r); fault != 0 {
		if l.strict {
			return l.refused(fault)
		}
		skip(&l.skipped, fault)
		return nil
	}
	for _, field := range []jsonField{r.keyword, r.regex} {
		if err := l.each(field, func(string) error { return l.add("", aDomain, Pattern) }); err != nil {
			return err
		}
	}
	if err := l.each(r.domain, func(d string) error {
		name := lowerASCII(strings.TrimSpace(d))
		return l.add(named("full:", name, dottedHost))
	}); err != nil {
		return err
	}
	if err := l.each(r.domainSuffix, func(d string) error {
		name := strings.TrimPrefix(lowerASCII(strings.TrimSpace(d)), ".")
		return l.add(named("domain:", name, hostname))
	}); err != nil {
		return err
	}
	return l.each(r.ipCIDR, func(c string) error { return l.add(parseIP(lowerASCII(strings.TrimSpace(c)))) })
}

// errJSON is a rule-set that is no JSON object, or holds a field of the wrong type.
var errJSON = errors.New("malformed rule-set")

// parseJSON reads a sing-box rule-set, streaming its rules one at a time so that only the entries they
// take are held, until ctx is done. Its fields match whatever their case; "rules" written twice is read
// as written last.
func parseJSON(ctx context.Context, body string, strict bool) (Parsed, error) {
	l := &jsonList{text: body, strict: strict}
	dec := json.NewDecoder(strings.NewReader(body))
	err := l.read(ctx, dec)
	switch {
	case errors.Is(err, errJSON) && strict:
		l.at = dec.InputOffset()
		return Parsed{}, l.refused(Invalid)
	case errors.Is(err, errJSON):
		return Parsed{}, ErrNoEntries
	case err != nil:
		return Parsed{}, err
	}
	return finish(l.domains, l.ips, l.skipped)
}

// read reads the rule-set's fields. Its own failures, and any of the JSON, are errJSON.
func (l *jsonList) read(ctx context.Context, dec *json.Decoder) error {
	if token, err := dec.Token(); err != nil || token != json.Delim('{') {
		return errJSON
	}
	for dec.More() {
		token, err := dec.Token()
		if err != nil {
			return errJSON
		}
		switch key := token.(string); {
		case strings.EqualFold(key, "rules"):
			err = l.rules(ctx, dec)
		case strings.EqualFold(key, "version"):
			var version int
			if dec.Decode(&version) != nil {
				err = errJSON
			}
		default:
			if dec.Decode(new(emptyJSON)) != nil {
				err = errJSON
			}
		}
		if err != nil {
			return err
		}
	}
	if _, err := dec.Token(); err != nil {
		return errJSON
	}
	if _, err := dec.Token(); err != io.EOF { // Anything after the object.
		return errJSON
	}
	return nil
}

// rules reads the rules array, after what any earlier one took is dropped.
func (l *jsonList) rules(ctx context.Context, dec *json.Decoder) error {
	l.domains, l.ips, l.skipped = map[string]bool{}, map[string]bool{}, domain.Skipped{}
	switch token, err := dec.Token(); {
	case err != nil || token != nil && token != json.Delim('['):
		return errJSON
	case token == nil:
		return nil
	}
	for n := 0; dec.More(); n++ {
		if n%(1<<8) == 0 {
			if err := ctx.Err(); err != nil {
				return err
			}
		}
		r, err := readSingBoxRule(dec)
		if err != nil {
			return errJSON
		}
		if err := l.rule(r); err != nil {
			return err
		}
	}
	if _, err := dec.Token(); err != nil {
		return errJSON
	}
	return nil
}

func parseLines(body string, strict bool) (Parsed, error) {
	domains, ips := map[string]bool{}, map[string]bool{}
	var skipped domain.Skipped
	n := 0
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
			for h := range hosts {
				if isLoopbackHost(h) {
					continue
				}
				at, _, fault := named("full:", h, dottedHost)
				if fault != 0 {
					if strict {
						return Parsed{}, LineError{Line: n, Fault: fault}
					}
					skip(&skipped, fault)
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
		case refuses(fault, strict):
			return Parsed{}, LineError{Line: n, Fault: fault}
		case fault != 0:
			skip(&skipped, fault)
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

// refuses says whether a parse fails on a line of fault: a strict one on any but IPv6, which the core
// routes no more than a remote list's, so pasted text skips and counts it the same.
func refuses(fault Fault, strict bool) bool {
	return fault != 0 && fault != IPv6 && strict
}

func finish(domains, ips map[string]bool, skipped domain.Skipped) (Parsed, error) {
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
	domains, ips, skipped := map[string]bool{}, map[string]bool{}, domain.Skipped{}
	for _, s := range sets {
		for _, d := range s.Domains {
			domains[d] = true
		}
		for _, ip := range s.IPs {
			ips[ip] = true
		}
		skipped = skipped.Plus(s.Skipped)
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

// Public is what this release still admits of entry, one an earlier release did: all of it, or the parts
// of an IPv4 prefix outside every range that stays on the gateway.
func Public(entry string) []string {
	if Canonical(entry) {
		return []string{entry}
	}
	p, err := netip.ParsePrefix(entry)
	if err != nil || !p.Addr().Is4() {
		return nil
	}
	lo := uint64(ipv4(p.Masked().Addr()))
	parts, _ := publicCover(lo, lo+1<<(32-p.Bits())-1)
	out := make([]string, 0, len(parts))
	for _, part := range parts {
		out = append(out, part.String())
	}
	return out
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

// hostsEntries recognizes hosts-file lines ("0.0.0.0 example.com" or "127.0.0.1 a.com b.com"), and
// is each name after the address, its ASCII lower case, one at a time, so a line of any length holds one at most.
func hostsEntries(entry string) (iter.Seq[string], bool) {
	entry = strings.TrimLeftFunc(entry, unicode.IsSpace)
	rest, ok := strings.CutPrefix(entry, "0.0.0.0")
	if !ok {
		rest, ok = strings.CutPrefix(entry, "127.0.0.1")
	}
	if first, _ := utf8.DecodeRuneInString(rest); !ok || !unicode.IsSpace(first) || strings.TrimSpace(rest) == "" {
		return nil, false
	}
	return func(yield func(string) bool) {
		for name := range strings.FieldsSeq(rest) {
			if !yield(lowerASCII(name)) {
				return
			}
		}
	}, true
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
	entry = lowerASCII(entry)
	if strings.Contains(entry, ",") {
		return canonicalComma(entry)
	}
	if name, ok := strings.CutPrefix(entry, "||"); ok {
		return canonicalAdGuard(name)
	}
	for _, pattern := range []string{"regexp:", "keyword:", "dotless:"} {
		if strings.HasPrefix(entry, pattern) {
			return "", aDomain, Pattern
		}
	}
	if len(entry) > 2 && entry[0] == '/' && entry[len(entry)-1] == '/' {
		return "", aDomain, Pattern // AdGuard's regular expression.
	}
	if name, ok := strings.CutPrefix(entry, "domain:"); ok {
		return named("domain:", name, hostname)
	}
	if name, ok := strings.CutPrefix(entry, "full:"); ok {
		return named("full:", name, dottedHost)
	}
	if p, ok := prefix(entry); ok {
		return checkIP(p)
	}
	if name, ok := strings.CutPrefix(entry, "+."); ok {
		return named("domain:", name, hostname) // A suffix by its syntax, so a single label is one.
	}
	name := entry
	switch {
	case strings.HasPrefix(entry, "*."):
		name = entry[2:]
	case strings.HasPrefix(entry, "."):
		name = entry[1:]
	}
	return named("domain:", name, dottedHost)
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
		return named("domain:", name, hostname)
	case "domain", "host":
		return named("full:", val, dottedHost)
	case "ip-cidr":
		return parseIP(val)
	case "ip-cidr6":
		return "", anIP, IPv6
	case "domain-keyword", "host-keyword", "domain-regex", "url-regex", "domain-wildcard", "host-wildcard":
		return "", aDomain, Pattern
	}
	return "", aDomain, Invalid
}

func canonicalAdGuard(rest string) (string, kind, Fault) {
	if strings.ContainsAny(rest, "$/") {
		return "", aDomain, Invalid
	}
	name := strings.TrimSuffix(rest, "^")
	if strings.Contains(name, "^") {
		return "", aDomain, Invalid
	}
	return named("domain:", name, dottedHost)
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

func named(prefix, name string, valid func(string) bool) (string, kind, Fault) {
	switch name = ascii(name); {
	case valid(name):
		return prefix + name, aDomain, 0
	case strings.Contains(name, "*"):
		return "", aDomain, Pattern
	}
	return "", aDomain, Invalid
}

// lowerASCII is s with its ASCII letters in lower case, which is all a keyword needs. The other letters of a
// name are browserNames' to fold: strings.ToLower makes a plain i of İ, and so another name.
func lowerASCII(s string) string {
	upper := func(c byte) bool { return 'A' <= c && c <= 'Z' }
	for i := range len(s) {
		if !upper(s[i]) {
			continue
		}
		b := []byte(s)
		for ; i < len(b); i++ {
			if upper(b[i]) {
				b[i] += 'a' - 'A'
			}
		}
		return string(b)
	}
	return s
}

// browserNames maps an internationalized name as a browser does. Real hosts have hyphens where IDNA has
// none, so ascii refuses only those no label may have.
var browserNames = idna.New(idna.MapForLookup(), idna.BidiRule(), idna.CheckHyphens(false))

// ascii is name as DNS, a TLS handshake and the core have it: lower case, and Punycode for each label past
// ASCII. A name that maps to none comes back as it is, which hostname refuses, as does one too long to be
// any, whose mapping would take time squared in its length.
func ascii(name string) string {
	name = lowerASCII(name)
	if len(name) > maxDomain*utf8.UTFMax || !strings.ContainsFunc(name, func(r rune) bool { return r >= utf8.RuneSelf }) {
		return name
	}
	if dashed := "." + name + "."; strings.Contains(dashed, ".-") || strings.Contains(dashed, "-.") {
		return name
	}
	if mapped, err := browserNames.ToASCII(name); err == nil {
		return mapped
	}
	return name
}

func prefix(entry string) (netip.Prefix, bool) {
	if addr, err := netip.ParseAddr(entry); err == nil {
		return netip.PrefixFrom(addr, addr.BitLen()), true
	}
	p, err := netip.ParsePrefix(entry)
	return p, err == nil
}

var unroutable = domain.RoutingExclusions()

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
