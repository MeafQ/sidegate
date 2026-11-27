package catalogue

import (
	"crypto/sha256"
	"errors"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
)

// CanonicalURL is an HTTPS URL in the one form that is its identity: the scheme and a DNS name in
// lower case, an IP literal as netip writes it, no port 443, an empty path as "/", and the escaped
// path and the raw query exactly as given. The fragment, which no server sees, is gone. What is
// stored, hashed, and fetched is String.
type CanonicalURL struct {
	host, port   string // port is empty for 443.
	path, query  string
	emptyQuery   bool // "?" with nothing after it, which the server sees.
	ipv6, ipAddr bool
}

var ErrNotCanonical = errors.New("not an https URL the gateway fetches")

// ParseURL reads raw as SourceURL takes it: https, a host, and no user info. A malformed authority,
// an empty or invalid port, a scoped IPv6 address, a host of non-ASCII or escaped bytes, and a query
// with a byte no request line carries are refused.
func ParseURL(raw string) (CanonicalURL, error) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || !SourceURL(u) || u.Opaque != "" {
		return CanonicalURL{}, ErrNotCanonical
	}
	var c CanonicalURL
	hostname, port := u.Hostname(), u.Port()
	switch {
	case hostname == "", strings.HasSuffix(u.Host, ":"), strings.ContainsAny(hostname, "%"):
		return CanonicalURL{}, ErrNotCanonical
	}
	for _, b := range []byte(hostname) {
		if b <= ' ' || b >= 0x7f {
			return CanonicalURL{}, ErrNotCanonical
		}
	}
	if strings.HasPrefix(u.Host, "[") {
		addr, err := netip.ParseAddr(hostname)
		if err != nil || !addr.Is6() || addr.Zone() != "" {
			return CanonicalURL{}, ErrNotCanonical
		}
		c.host, c.ipv6, c.ipAddr = addr.String(), true, true
	} else if addr, err := netip.ParseAddr(hostname); err == nil {
		if !addr.Is4() {
			return CanonicalURL{}, ErrNotCanonical
		}
		c.host, c.ipAddr = addr.String(), true
	} else {
		c.host = strings.ToLower(hostname)
	}
	if port != "" {
		n, err := strconv.ParseUint(port, 10, 16)
		if err != nil || n == 0 {
			return CanonicalURL{}, ErrNotCanonical
		}
		if n != 443 {
			c.port = strconv.FormatUint(n, 10)
		}
	}
	c.path = u.EscapedPath()
	if c.path == "" {
		c.path = "/"
	}
	for _, b := range []byte(u.RawQuery) {
		if b <= ' ' || b >= 0x7f {
			return CanonicalURL{}, ErrNotCanonical
		}
	}
	c.query, c.emptyQuery = u.RawQuery, u.ForceQuery && u.RawQuery == ""
	return c, nil
}

// String is the URL as it is stored, hashed and fetched.
func (c CanonicalURL) String() string {
	s := "https://" + c.Authority() + c.path
	if c.query != "" || c.emptyQuery {
		s += "?" + c.query
	}
	return s
}

// Digest is the SHA-256 of String.
func (c CanonicalURL) Digest() [sha256.Size]byte { return sha256.Sum256([]byte(c.String())) }

// Host is the host alone, as HostKey has it, which compares with another URL's.
func (c CanonicalURL) Host() string { return c.host }

// Authority is the host, bracketed when IPv6, and a port other than 443.
func (c CanonicalURL) Authority() string {
	host := c.host
	if c.ipv6 {
		host = "[" + host + "]"
	}
	if c.port != "" {
		host += ":" + c.port
	}
	return host
}

// Address is what the page may show of the URL: its authority and path, with no scheme, no query,
// and no path at all when it is "/".
func (c CanonicalURL) Address() string {
	if c.path == "/" {
		return c.Authority()
	}
	return c.Authority() + c.path
}

// HasQuery says the URL holds a query, which Address leaves out.
func (c CanonicalURL) HasQuery() bool { return c.query != "" || c.emptyQuery }

// HostKey is a hostname as CanonicalURL.Host has it: a DNS name in lower case and an IP literal as
// netip writes it, unbracketed. It is empty for no host.
func HostKey(hostname string) string {
	h := strings.TrimSuffix(strings.TrimPrefix(strings.TrimSpace(hostname), "["), "]")
	if addr, err := netip.ParseAddr(h); err == nil {
		return addr.WithZone("").String()
	}
	return strings.ToLower(h)
}

// DisplayHost is a hostname as an address shows it: HostKey's, with an IPv6 literal bracketed.
func DisplayHost(hostname string) string {
	key := HostKey(hostname)
	if strings.Contains(key, ":") {
		return "[" + key + "]"
	}
	return key
}
