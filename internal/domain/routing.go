package domain

import "net/netip"

// SmartDNSRange reserves RFC 2544 space for synthetic answers.
const SmartDNSRange = "198.18.0.0/15"

// RoutingExclusions returns the IPv4 networks that stay on the gateway.
// Keep them sorted and disjoint for rulelist's compiled range subtraction.
func RoutingExclusions() []netip.Prefix {
	return []netip.Prefix{
		netip.MustParsePrefix("0.0.0.0/8"),
		netip.MustParsePrefix("10.0.0.0/8"),
		netip.MustParsePrefix("100.64.0.0/10"),
		netip.MustParsePrefix("127.0.0.0/8"),
		netip.MustParsePrefix("169.254.0.0/16"),
		netip.MustParsePrefix("172.16.0.0/12"),
		netip.MustParsePrefix("192.168.0.0/16"),
		netip.MustParsePrefix(SmartDNSRange),
		netip.MustParsePrefix("224.0.0.0/4"),
		netip.MustParsePrefix("240.0.0.0/4"),
	}
}
