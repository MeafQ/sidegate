package catalogue

import (
	"encoding/base64"
	"encoding/json"
	"net/netip"
	"slices"
	"strings"
	"unicode"

	"sidegate/internal/domain"
)

// feedRefusal is why a feed's server may not run, checked on every hop it dials through. The root core
// dials and probes a feed's servers unasked, so a feed may not point it at the gateway, its LAN or a
// local socket, write raw bytes before the stream, or have it query a resolver for an ECH config. Pasted
// text is the owner's own and keeps all of these.
func (b *builder) feedRefusal(hops []domain.Hop) (rejection, bool) {
	for _, h := range hops {
		if !publicHost(h.Endpoint.Host) {
			return rejection{code: CodeUnsupportedOption, field: "address"}, true
		}
		if r, refused := b.maskRefusal(h.Transport.FinalMask); refused {
			return r, true
		}
		if ech := h.TLS.ECHConfigList; ech != "" && !staticECH(ech) {
			return rejection{code: CodeUnsupportedOption, field: "echConfigList"}, true
		}
	}
	return rejection{}, false
}

// maskRefusal is why a feed may not carry a finalmask: a mask only pasted text may carry, or a UDP hop
// that dials anything but the internet.
func (b *builder) maskRefusal(f domain.FinalMask) (rejection, bool) {
	for _, layer := range []struct {
		masks    []domain.Mask
		policies map[string]maskPolicy
	}{{f.TCP, tcpMaskPolicies}, {f.UDP, udpMaskPolicies}} {
		for _, m := range layer.masks {
			refused := layer.policies[m.Type].pasted
			if m.Type == domain.MaskUDPHop {
				refused = !b.hopsPublicly(m)
			}
			if refused {
				return rejection{code: CodeUnsupportedOption, field: maskField(m.Type)}, true
			}
		}
	}
	return rejection{}, false
}

// hopsPublicly says a UDP hop dials the internet alone. Each is read once, however many servers dial
// through the outbound that has it.
func (b *builder) hopsPublicly(m domain.Mask) bool {
	public, read := b.udpHops[m]
	if !read {
		var hop struct{ RemoteIPs []string }
		public = json.Unmarshal([]byte(m.Settings.Reveal()), &hop) == nil &&
			!slices.ContainsFunc(hop.RemoteIPs, func(ip string) bool { return !publicPrefix(ip) })
		if b.udpHops == nil {
			b.udpHops = map[domain.Mask]bool{}
		}
		b.udpHops[m] = public
	}
	return public
}

// publicPrefix reports whether s, an address or a prefix as udphop reads it, holds only public addresses.
func publicPrefix(s string) bool {
	prefix, err := netip.ParsePrefix(s)
	if err != nil {
		ip, err := netip.ParseAddr(s)
		if err != nil {
			return false
		}
		prefix = netip.PrefixFrom(ip, ip.BitLen())
	}
	addr := prefix.Addr()
	switch {
	case addr.Zone() != "":
		return false
	case prefix.IsSingleIP():
		return publicIP(addr.Unmap())
	case addr.Is4():
		return !slices.ContainsFunc(reservedV4, prefix.Overlaps)
	}
	return !addr.Is4In6() && prefix.Bits() >= globalV6.Bits() && globalV6.Contains(addr) && !prefix.Overlaps(sixToFour)
}

// publicHost reports whether the core would dial host on the internet. Xray strips one pair of brackets
// and outer spaces from an address and reads a literal IP, else a name; a name starting with / or @ is a
// Unix socket, and one starting with env: is read from its environment. An empty name dials the gateway
// itself, and a name holding brackets, a zone or a space can reach the dialer as a literal, so none of
// them is a public host. localhost names are loopback by definition, and a name whose last label is a
// number is an IPv4 address to a resolver that reads one the way inet_aton does.
func publicHost(host string) bool {
	host = strings.TrimSpace(host)
	if len(host) >= 2 && host[0] == '[' && host[len(host)-1] == ']' {
		host = host[1 : len(host)-1]
	}
	if host == "" || strings.IndexFunc(host, func(r rune) bool {
		return r == '[' || r == ']' || r == '%' || unicode.IsSpace(r) || unicode.IsControl(r)
	}) >= 0 {
		return false
	}
	name := strings.ToLower(strings.TrimSuffix(host, "."))
	switch {
	case strings.HasPrefix(host, "/"), strings.HasPrefix(host, "@"), strings.HasPrefix(name, "env:"),
		name == "localhost", strings.HasSuffix(name, ".localhost"):
		return false
	}
	ip, err := netip.ParseAddr(host)
	if err != nil {
		return !numericLabel(name[strings.LastIndexByte(name, '.')+1:])
	}
	return ip.Zone() == "" && publicIP(ip.Unmap())
}

// publicIP holds IPv6 to global unicast space, which leaves out loopback, unique local, link-local,
// multicast, NAT64 and the deprecated IPv4-compatible form, and checks the IPv4 address 6to4 carries.
func publicIP(ip netip.Addr) bool {
	if ip.Is4() {
		return !inAny(ip, reservedV4)
	}
	if !globalV6.Contains(ip) {
		return false
	}
	if sixToFour.Contains(ip) {
		b := ip.As16()
		return publicIP(netip.AddrFrom4([4]byte{b[2], b[3], b[4], b[5]}))
	}
	return true
}

// numericLabel reports a label inet_aton reads as a number: decimal, octal, or hex after 0x.
func numericLabel(label string) bool {
	digits := strings.TrimPrefix(label, "0x")
	hex := len(digits) < len(label)
	return (hex || digits != "") && strings.IndexFunc(digits, func(r rune) bool {
		return !('0' <= r && r <= '9' || hex && 'a' <= r && r <= 'f')
	}) < 0
}

func inAny(ip netip.Addr, prefixes []netip.Prefix) bool {
	for _, p := range prefixes {
		if p.Contains(ip) {
			return true
		}
	}
	return false
}

func prefixes(s ...string) []netip.Prefix {
	out := make([]netip.Prefix, len(s))
	for i, p := range s {
		out[i] = netip.MustParsePrefix(p)
	}
	return out
}

var (
	// reservedV4 is the IANA special-purpose space the gateway reaches on itself or its LAN, or never
	// dials as one host: this network, private, shared (CGNAT), loopback, link-local, protocol
	// assignments, benchmarking, multicast, and reserved with broadcast. Documentation space routes
	// out the WAN like any other address.
	reservedV4 = prefixes("0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16",
		"172.16.0.0/12", "192.0.0.0/24", "192.168.0.0/16", "198.18.0.0/15", "224.0.0.0/4", "240.0.0.0/4")
	globalV6  = netip.MustParsePrefix("2000::/3")
	sixToFour = netip.MustParsePrefix("2002::/16")
)

// staticECH reports whether ech is an ECHConfigList itself, which Xray decodes as standard base64, and
// not a resolver to query for one, which it takes from any value holding "://".
func staticECH(ech string) bool {
	if strings.Contains(ech, "://") {
		return false
	}
	list, err := base64.StdEncoding.DecodeString(ech)
	return err == nil && len(list) > 0
}
