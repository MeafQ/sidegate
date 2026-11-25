// Package rulelist reads lists of domains and IPv4 ranges, pasted or fetched, into the one canonical
// form routing rules are rendered from.
package rulelist

import (
	"crypto/sha256"
	"encoding/hex"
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
	MaxRemoteBytes = 2 << 20
	MaxEntries     = 25_000

	maxDomain = 253
	maxLabel  = 63
)

var (
	ErrTooLarge       = errors.New("Too large")
	ErrTooManyEntries = errors.New("Too many entries")
	ErrNoEntries      = errors.New("No domains or IPs")
)

// Fault is why a line is no entry.
type Fault uint8

const (
	Invalid Fault = iota + 1
	Private
	IPv6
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
	}
	return fmt.Sprintf("Invalid entry on line %d", e.Line)
}

// Parsed is what a list's text holds.
type Parsed = domain.RuleListSnapshot

// Parse reads a list, one entry a line. A blank line or one that begins # or // says nothing, and so
// does what follows a # after a blank. Strict refuses the first line that is no entry, as pasted text
// is read. Otherwise such a line is skipped and counted, as a remote list is. Either way a list with no
// entry is refused.
func Parse(text string, strict bool) (Parsed, error) {
	limit := MaxRemoteBytes
	if strict {
		limit = MaxManualBytes
	}
	if len(text) > limit {
		return Parsed{}, ErrTooLarge
	}
	domains, ips := map[string]bool{}, map[string]bool{}
	skipped, n := 0, 0
	for line := range strings.Lines(strings.TrimPrefix(text, "\xef\xbb\xbf")) {
		n++
		entry := strings.TrimSpace(uncommented(line))
		if entry == "" {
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
	if len(domains)+len(ips) == 0 {
		return Parsed{}, ErrNoEntries
	}
	p := Parsed{Domains: slices.Sorted(maps.Keys(domains)), IPs: slices.Sorted(maps.Keys(ips)), Skipped: skipped}
	p.Digest = digest(p)
	return p, nil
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
	if trimmed := strings.TrimSpace(line); strings.HasPrefix(trimmed, "#") || strings.HasPrefix(trimmed, "//") {
		return ""
	}
	for i := 1; i < len(line); i++ {
		if line[i] == '#' && (line[i-1] == ' ' || line[i-1] == '\t') {
			return line[:i]
		}
	}
	return line
}

type kind uint8

const (
	aDomain kind = iota
	anIP
)

// canonical is an entry in the form the core takes: "domain:" or "full:" and a name, or an IPv4 prefix.
// A bare name matches its subdomains too, and needs a dot, so a word isn't one. Only an explicit
// "domain:" may name a whole top-level domain.
func canonical(entry string) (string, kind, Fault) {
	entry = strings.ToLower(entry)
	if name, ok := strings.CutPrefix(entry, "domain:"); ok {
		return named("domain:", name, hostname(name))
	}
	if name, ok := strings.CutPrefix(entry, "full:"); ok {
		return named("full:", name, hostname(name) && strings.Contains(name, "."))
	}
	if p, ok := prefix(entry); ok {
		switch {
		case !p.Addr().Is4():
			return "", anIP, IPv6
		case slices.ContainsFunc(unroutable, p.Overlaps):
			return "", anIP, Private
		}
		return p.Masked().String(), anIP, 0
	}
	name, wild := strings.CutPrefix(entry, "*.")
	if !wild {
		name = strings.TrimPrefix(entry, ".")
	}
	return named("domain:", name, hostname(name) && strings.Contains(name, "."))
}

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
