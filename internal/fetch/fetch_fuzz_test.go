package fetch

import (
	"bytes"
	"compress/gzip"
	"io"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"testing"
)

func FuzzParseURL(f *testing.F) {
	seeds := []string{
		"https://example.com/",
		"HTTPS://Raw.GitHubUserContent.com:443/Org/Repo/main/DEFAULT.JSON",
		"https://example.com:8443/path/to/list?token=abc&x=1#frag",
		"https://example.com/a?",
		"https://example.com/a//b/./../%2Fc%2f",
		"https://[2001:DB8:0::1]:8443/x",
		"https://[::ffff:1.2.3.4]/x",
		"https://192.0.2.1/x",
		"https://1.1.1.1:443",
		"https://xn--bcher-kva.example/",
		"http://example.com/",
		"https://user:pass@example.com/",
		"https://example.com:/a",
		"https://example.com:0/a",
		"https://example.com:70000/a",
		"https://[fe80::1%25eth0]/a",
		"https://ex%41mple.com/",
		"https://example.com/a?b c",
		"https:example.com",
		"https://[192.0.2.1]/",
		"https://[::1]extra/",
		"https://example.com/a b",
		"https://example.com/a%20b",
		"https://example.com/%ZZ",
		"https://a%3A443/",
		"https://a%2Fb/",
		"https://foo\\bar/",
		"https://example.com:0443/",
	}
	for _, s := range seeds {
		f.Add(s)
	}
	f.Fuzz(func(t *testing.T, raw string) {
		c, err := ParseURL(raw)
		if err != nil {
			return
		}
		s := c.String()
		if !strings.HasPrefix(s, "https://") {
			t.Fatalf("ParseURL(%q).String() = %q: missing https://", raw, s)
		}
		if strings.Contains(s, "#") {
			t.Fatalf("ParseURL(%q).String() = %q: contains fragment", raw, s)
		}
		for _, b := range []byte(s) {
			if b <= ' ' || b >= 0x7f {
				t.Fatalf("ParseURL(%q).String() = %q: contains control/space/non-ASCII byte 0x%02x", raw, s, b)
			}
		}
		u, err := url.Parse(s)
		if err != nil {
			t.Fatalf("url.Parse(ParseURL(%q).String()=%q) failed: %v", raw, s, err)
		}
		if !SourceURL(u) {
			t.Fatalf("SourceURL(ParseURL(%q).String()=%q) is false", raw, s)
		}
		if u.User != nil {
			t.Fatalf("ParseURL(%q).String() = %q: contains userinfo", raw, s)
		}
		again, err := ParseURL(s)
		if err != nil {
			t.Fatalf("ParseURL not idempotent: ParseURL(%q) -> %q -> err %v", raw, s, err)
		}
		if again != c {
			t.Fatalf("ParseURL not idempotent: ParseURL(%q) = %+v, re-parsed = %+v (String=%q vs %q)", raw, c, again, s, again.String())
		}
		if again.Digest() != c.Digest() {
			t.Fatalf("Digest mismatch on re-parse for %q", raw)
		}
		addr := c.Address()
		if strings.Contains(addr, "?") || strings.HasPrefix(addr, "https://") {
			t.Fatalf("Address(%q) = %q leaks query or scheme", raw, addr)
		}
	})
}

func FuzzPublicAddr(f *testing.F) {
	seedAddrs := []string{
		"127.0.0.1",
		"10.0.0.1",
		"172.16.0.1",
		"192.168.1.1",
		"169.254.169.254",
		"100.64.0.1",
		"0.0.0.0",
		"224.0.0.1",
		"240.0.0.1",
		"255.255.255.255",
		"1.1.1.1",
		"8.8.8.8",
		"::1",
		"::",
		"fe80::1",
		"fc00::1",
		"fd00::1",
		"ff02::1",
		"2001:db8::1",
		"2606:4700::1111",
		"::ffff:127.0.0.1",
		"::ffff:10.0.0.1",
		"::ffff:1.1.1.1",
		"64:ff9b::7f00:1",
		"64:ff9b::101:101",
		"64:ff9b:1::101:101",
		"2002:7f00:1::1",
		"2002:101:101::1",
		"2001:0:4136:e378:8000:63bf:80ff:fffe",
		"2001:0:4136:e378:8000:63bf:fefe:fefe",
		"100::1",
	}
	for _, s := range seedAddrs {
		b := netip.MustParseAddr(s).As16()
		f.Add(b[:])
	}
	f.Fuzz(func(t *testing.T, raw []byte) {
		if len(raw) < 16 {
			return
		}
		var b [16]byte
		copy(b[:], raw[:16])

		// Check both the unmapped address (as dial passes to publicAddr) and pure IPv4 from last 4 bytes.
		a6 := netip.AddrFrom16(b).Unmap()
		if publicAddr(a6) {
			if !a6.IsValid() || a6.IsLoopback() || a6.IsPrivate() || a6.IsUnspecified() ||
				a6.IsLinkLocalUnicast() || a6.IsLinkLocalMulticast() || a6.IsInterfaceLocalMulticast() || a6.IsMulticast() {
				t.Fatalf("publicAddr(%s) = true for non-public address", a6)
			}
			for _, p := range nonPublic {
				if p.Contains(a6) {
					t.Fatalf("publicAddr(%s) = true inside nonPublic %s", a6, p)
				}
			}
			// Check embedded IPv4 transitions.
			if a6.Is6() {
				b16 := a6.As16()
				switch {
				case nat64.Contains(a6):
					v4 := netip.AddrFrom4([4]byte(b16[12:16]))
					if !publicAddr(v4) {
						t.Fatalf("publicAddr(%s) = true but NAT64 embedded %s is non-public", a6, v4)
					}
				case sixToFour.Contains(a6):
					v4 := netip.AddrFrom4([4]byte(b16[2:6]))
					if !publicAddr(v4) {
						t.Fatalf("publicAddr(%s) = true but 6to4 embedded %s is non-public", a6, v4)
					}
				case teredo.Contains(a6):
					v4 := netip.AddrFrom4([4]byte{^b16[12], ^b16[13], ^b16[14], ^b16[15]})
					if !publicAddr(v4) {
						t.Fatalf("publicAddr(%s) = true but Teredo client %s is non-public", a6, v4)
					}
				}
			}
		}

		// Also check raw IPv4 directly.
		a4 := netip.AddrFrom4([4]byte(b[12:16]))
		if publicAddr(a4) {
			if a4.IsLoopback() || a4.IsPrivate() || a4.IsUnspecified() || a4.IsLinkLocalUnicast() || a4.IsMulticast() {
				t.Fatalf("publicAddr(%s) = true for non-public IPv4", a4)
			}
		}
	})
}

func FuzzOpenBody(f *testing.F) {
	var validGZ bytes.Buffer
	zw := gzip.NewWriter(&validGZ)
	_, _ = zw.Write([]byte("example.com\n1.1.1.1\n"))
	_ = zw.Close()

	var bigGZ bytes.Buffer
	zw2 := gzip.NewWriter(&bigGZ)
	_, _ = zw2.Write(bytes.Repeat([]byte("a"), 8192))
	_ = zw2.Close()

	f.Add(validGZ.Bytes(), true, uint16(1024), uint16(1024))
	f.Add(bigGZ.Bytes(), true, uint16(512), uint16(1024))
	f.Add([]byte("example.com\n"), false, uint16(64), uint16(64))
	f.Add([]byte("example.com\n"), false, uint16(4), uint16(64))
	f.Add([]byte{}, true, uint16(64), uint16(64))
	f.Add([]byte{0x1f, 0x8b, 0x08, 0x00}, true, uint16(64), uint16(64))

	f.Fuzz(func(t *testing.T, data []byte, useGzip bool, compCap, decCap uint16) {
		if len(data) > 64<<10 {
			return
		}
		enc := ""
		if useGzip {
			enc = "gzip"
		}
		compressed := int64(compCap)
		decoded := int64(decCap)

		resp := &http.Response{
			ContentLength: -1,
			Header:        http.Header{"Content-Encoding": {enc}},
			Body:          io.NopCloser(bytes.NewReader(data)),
		}
		body, code := ReadBody(resp, compressed, decoded)
		if code == "" {
			if int64(len(body)) > decoded {
				t.Fatalf("ReadBody returned %d bytes > decoded cap %d", len(body), decoded)
			}
			if !useGzip {
				if int64(len(data)) > compressed {
					t.Fatalf("identity ReadBody succeeded with %d > compressed cap %d", len(data), compressed)
				}
				if !bytes.Equal(body, data) {
					t.Fatalf("identity ReadBody altered data")
				}
			}
		} else {
			// Verify OpenBody returns consistent error codes when read in small chunks too.
			resp2 := &http.Response{
				ContentLength: -1,
				Header:        http.Header{"Content-Encoding": {enc}},
				Body:          io.NopCloser(bytes.NewReader(data)),
			}
			r, openCode := OpenBody(resp2, compressed, decoded)
			if openCode == "" {
				var total int64
				buf := make([]byte, 13)
				var readErr error
				for {
					n, err := r.Read(buf)
					total += int64(n)
					if err != nil {
						readErr = err
						break
					}
					if total > decoded+1 {
						t.Fatalf("chunked OpenBody read %d bytes > decoded+1 (%d)", total, decoded+1)
					}
				}
				if readErr == io.EOF {
					t.Fatalf("ReadBody failed (%s) but chunked OpenBody reached EOF", code)
				}
			}
		}
	})
}
