package ingress

import (
	"bytes"
	"encoding/binary"
	"net"
	"net/netip"
	"strconv"
	"strings"
	"time"

	"golang.org/x/crypto/cryptobyte"
)

// requestPrefix copies what a client sends first. The budget includes record
// headers and applies across all reads and writes, even one-byte fragments.
const prefixLimit = 8 << 10

type requestPrefix struct {
	buf   []byte
	next  int    // Start of the next TLS record or HTTP line.
	hello int    // Handshake bytes assembled at the front of buf.
	host  string // What the HTTP request's target or Host header has named so far.
	hosts int    // Host headers read.
}

// peek is a client's first bytes, read before its route was chosen. As a reader it
// replays them unchanged, then what ended the look, and then goes on with the client.
type peek struct {
	client         net.Conn
	raw            []byte
	err            error // Never the wait running out.
	host, protocol string
}

// peekRequest reads until the client's first request names a host or can't, for at most wait.
func peekRequest(client net.Conn, wait time.Duration) *peek {
	p := &peek{client: client}
	buf := relayBuffers.Get().(*[8 << 10]byte)
	defer relayBuffers.Put(buf)
	client.SetReadDeadline(time.Now().Add(wait))
	defer client.SetReadDeadline(time.Time{})
	var prefix requestPrefix
	for {
		n, err := client.Read(buf[:])
		p.raw = append(p.raw, buf[:n]...)
		if n > 0 {
			host, protocol, done := prefix.add(buf[:n])
			if host != "" {
				p.host, p.protocol = host, protocol
			}
			if done && err == nil {
				return p
			}
		}
		if err != nil {
			if !isTimeout(err) {
				p.err = err
			}
			return p
		}
	}
}

func (p *peek) Read(b []byte) (int, error) {
	if len(p.raw) > 0 {
		n := copy(b, p.raw)
		if p.raw = p.raw[n:]; len(p.raw) == 0 {
			p.raw = nil
		}
		return n, nil
	}
	if p.err != nil {
		return 0, p.err
	}
	return p.client.Read(b)
}

// add returns done as soon as the first request yields a name or cannot
// yield one. Never look for a second request in an opaque stream or body.
func (p *requestPrefix) add(b []byte) (host, protocol string, done bool) {
	old := len(p.buf)
	p.buf = append(p.buf, b[:min(len(b), prefixLimit-old)]...)
	if len(p.buf) == 0 {
		return "", "", false
	}
	if p.hello != 0 || p.buf[0] == 22 {
		host, done = p.tls()
		protocol = "tls"
	} else {
		host, done = p.http(old)
		protocol = "http"
	}
	return host, protocol, done || len(p.buf) == prefixLimit
}

// A handshake can span multiple records, including its four-byte header.
// Compact each complete record once, leaving incomplete wire bytes alone.
func (p *requestPrefix) tls() (string, bool) {
	for len(p.buf)-p.next >= 5 {
		rec := p.buf[p.next:]
		n := int(binary.BigEndian.Uint16(rec[3:]))
		if rec[0] != 22 || rec[1] != 3 || rec[2] > 3 || n == 0 || p.next+5+n > prefixLimit {
			return "", true
		}
		if len(rec)-5 < n {
			break
		}
		p.hello += copy(p.buf[p.hello:], rec[5:5+n])
		p.next += 5 + n
		if p.buf[0] != 1 {
			return "", true
		}
		if p.hello >= 4 {
			size := int(binary.BigEndian.Uint32(p.buf[:4]) & 0xffffff)
			if size > prefixLimit-4 {
				return "", true
			}
			if p.hello >= size+4 {
				return clientHelloName(p.buf[4 : 4+size]), true
			}
		}
	}
	return "", false
}

// encryptedClientHello is the TLS extension that moves the real server name inside its own
// encrypted ClientHello and leaves a public one, such as cloudflare-ech.com, outside. A client with nothing
// to encrypt may send a decoy no one on the way can tell from the real thing.
const encryptedClientHello = 0xfe0d

func clientHelloName(msg cryptobyte.String) string {
	var version uint16
	var session, suites, compression, extensions cryptobyte.String
	if !msg.ReadUint16(&version) || version < 0x0301 || version > 0x0303 || !msg.Skip(32) ||
		!msg.ReadUint8LengthPrefixed(&session) || len(session) > 32 ||
		!msg.ReadUint16LengthPrefixed(&suites) || suites.Empty() || len(suites)%2 != 0 ||
		!msg.ReadUint8LengthPrefixed(&compression) || compression.Empty() ||
		!msg.ReadUint16LengthPrefixed(&extensions) || !msg.Empty() {
		return ""
	}
	var name string
	for !extensions.Empty() {
		var kind uint16
		var data, names cryptobyte.String
		if !extensions.ReadUint16(&kind) || !extensions.ReadUint16LengthPrefixed(&data) {
			return ""
		}
		if kind == encryptedClientHello {
			return ""
		}
		if kind != 0 { // server_name
			continue
		}
		if name != "" || !data.ReadUint16LengthPrefixed(&names) || !data.Empty() {
			return ""
		}
		for !names.Empty() {
			var typ uint8
			var value cryptobyte.String
			if !names.ReadUint8(&typ) || !names.ReadUint16LengthPrefixed(&value) || value.Empty() {
				return ""
			}
			if typ == 0 { // host_name
				if name != "" {
					return ""
				}
				name = string(value)
			}
		}
	}
	return observedName(name)
}

// An HTTP request can name its host in its target and in its Host header, and a server goes by the target
// (RFC 9112 section 3.2.2). A name counts only once the whole header section has read back with every one
// of them the same: with two that differ, or a second Host, the server may not be going by the one read.
func (p *requestPrefix) http(start int) (string, bool) {
	if strings.IndexByte("GPHDOC", p.buf[0]) < 0 {
		return "", true
	}
	for {
		i := bytes.IndexByte(p.buf[start:], '\n')
		if i < 0 {
			return "", false
		}
		end := start + i
		if end == p.next || p.buf[end-1] != '\r' {
			return "", true
		}
		line := p.buf[p.next : end-1]
		if p.next == 0 {
			method, rest, _ := bytes.Cut(line, []byte(" "))
			switch string(method) {
			case "GET", "POST", "HEAD", "PUT", "DELETE", "OPTIONS", "PATCH", "CONNECT":
			default:
				return "", true
			}
			target, version, _ := bytes.Cut(rest, []byte(" "))
			if len(target) == 0 || string(version) != "HTTP/1.1" && string(version) != "HTTP/1.0" {
				return "", true
			}
			if authority, ok := targetAuthority(string(method), string(target)); ok && !p.names(authority) {
				return "", true
			}
		} else if len(line) == 0 {
			return p.host, true
		} else if line[0] == ' ' || line[0] == '\t' {
			return "", true // An obsolete fold, which could go on with a Host.
		} else if key, value, ok := bytes.Cut(line, []byte(":")); ok && bytes.EqualFold(bytes.TrimRight(key, " \t"), []byte("Host")) {
			if p.hosts++; p.hosts > 1 || !p.names(strings.Trim(string(value), " \t")) {
				return "", true
			}
		}
		start = end + 1
		p.next = start
	}
}

// targetAuthority is what a request target names, and false for one that names nothing: a path, or "*".
func targetAuthority(method, target string) (string, bool) {
	if method == "CONNECT" {
		return target, true
	}
	if target[0] == '/' || target == "*" {
		return "", false
	}
	scheme, rest, _ := strings.Cut(target, "://")
	if !strings.EqualFold(scheme, "http") && !strings.EqualFold(scheme, "https") {
		return "", true
	}
	if i := strings.IndexAny(rest, "/?#"); i >= 0 {
		rest = rest[:i]
	}
	return rest, true
}

// names takes one authority of the request, saying whether it names a host and the same one as any before.
func (p *requestPrefix) names(authority string) bool {
	host, port, hasPort := strings.Cut(authority, ":")
	if hasPort {
		if n, err := strconv.ParseUint(port, 10, 16); err != nil || n == 0 {
			return false
		}
	}
	host = observedName(host)
	if host == "" || p.host != "" && p.host != host {
		return false
	}
	p.host = host
	return true
}

func observedName(host string) string {
	host = strings.TrimSuffix(host, ".")
	if len(host) > 253 || !validHost(host) {
		return ""
	}
	if _, err := netip.ParseAddr(host); err == nil {
		return ""
	}
	for label := range strings.SplitSeq(host, ".") {
		if len(label) == 0 || len(label) > 63 || label[0] == '-' || label[len(label)-1] == '-' {
			return ""
		}
	}
	return strings.ToLower(host)
}
