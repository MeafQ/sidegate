package rulelist

import (
	"net/netip"
	"slices"
	"strings"
)

// DestinationKind is what a match test asks about: a host name or an IPv4 address.
type DestinationKind string

const (
	DestinationDomain DestinationKind = "domain"
	DestinationIPv4   DestinationKind = "ipv4"
)

// Destination is one host a match test asks the lists about, in the form their entries are stored in.
type Destination struct {
	Kind DestinationKind
	// Name is the host name in lower case with no trailing dot, or the address as netip writes it.
	Name string
	Addr netip.Addr
}

// ParseDestination reads a domain or a public IPv4 address as typed: surrounding spaces, upper case
// and a trailing dot are dropped. Its Fault is Invalid for anything else, IPv6 for an IPv6 address and
// Private for an IPv4 address no public destination has, since no list matches one.
func ParseDestination(query string) (Destination, Fault) {
	q := strings.TrimSuffix(strings.ToLower(strings.TrimSpace(query)), ".")
	if q == "" {
		return Destination{}, Invalid
	}
	if addr, err := netip.ParseAddr(strings.Trim(q, "[]")); err == nil {
		switch {
		case !addr.Is4():
			return Destination{}, IPv6
		case slices.ContainsFunc(unroutable, func(p netip.Prefix) bool { return p.Contains(addr) }):
			return Destination{}, Private
		}
		return Destination{Kind: DestinationIPv4, Name: addr.String(), Addr: addr}, 0
	}
	if q = ascii(q); !hostname(q) {
		return Destination{}, Invalid
	}
	return Destination{Kind: DestinationDomain, Name: q}, 0
}

// MatchedBy says a list's snapshot matches d: a domain by a "full:" entry of the same name or a
// "domain:" entry of it or of one of its parents, an address by a prefix that holds it.
func (d Destination) MatchedBy(snapshot []string, ips []string) bool {
	switch d.Kind {
	case DestinationDomain:
		for _, entry := range snapshot {
			if name, ok := strings.CutPrefix(entry, "full:"); ok && name == d.Name {
				return true
			}
			if suffix, ok := strings.CutPrefix(entry, "domain:"); ok && (d.Name == suffix || strings.HasSuffix(d.Name, "."+suffix)) {
				return true
			}
		}
	case DestinationIPv4:
		for _, entry := range ips {
			if p, err := netip.ParsePrefix(entry); err == nil && p.Contains(d.Addr) {
				return true
			}
		}
	}
	return false
}
