package ingress

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/textproto"
	"strconv"
	"strings"
	"sync/atomic"
)

const headLimit = 64 << 10

// serveProxy tells SOCKS5 from HTTP by the first byte.
func (l *Listener) serveProxy(c net.Conn) {
	r := &clientReader{c: c}
	r.head(headLimit, l.h.lim.handshake)
	br := bufio.NewReaderSize(r, 4<<10)
	first, err := br.Peek(1)
	if err != nil {
		return
	}
	if first[0] == socksVersion {
		l.serveSOCKS(c, br, r)
		return
	}
	l.serveHTTP(c, br, r)
}

func (l *Listener) serveHTTP(c net.Conn, br *bufio.Reader, r *clientReader) {
	for {
		r.head(headLimit, l.h.lim.handshake)
		req, err := http.ReadRequest(br)
		if err != nil {
			switch {
			case r.n <= 0:
				writeStatus(c, http.StatusRequestHeaderFieldsTooLarge, "")
			case errors.Is(err, io.EOF) || isTimeout(err):
			default:
				writeStatus(c, http.StatusBadRequest, "")
			}
			return
		}
		if !l.authorizedHTTP(req.Header) {
			writeStatus(c, http.StatusProxyAuthRequired, "Proxy-Authenticate: Basic realm=\"sidegate\"\r\n")
			return
		}
		// The credential is for this hop only; nothing upstream sees it.
		req.Header.Del("Proxy-Authorization")
		if req.Method == http.MethodConnect {
			l.connectHTTP(c, br, r, req)
			return
		}
		if !l.forwardHTTP(c, r, req) {
			return
		}
	}
}

func (l *Listener) authorizedHTTP(h http.Header) bool {
	if l.user == nil {
		return true
	}
	auth := h.Get("Proxy-Authorization")
	if auth == "" {
		return false
	}
	user, pass, ok := (&http.Request{Header: http.Header{"Authorization": {auth}}}).BasicAuth()
	return ok && l.credentials([]byte(user), []byte(pass))
}

func (l *Listener) connectHTTP(c net.Conn, br *bufio.Reader, r *clientReader, req *http.Request) {
	address, ok := hostPort(req.Host, "")
	if !ok {
		writeStatus(c, http.StatusBadRequest, "")
		return
	}
	r.stream(0)
	up, err := l.dialTCP(address, c)
	if err != nil {
		writeStatus(c, dialStatus(err), "")
		return
	}
	defer l.release(up)
	if _, err := io.WriteString(c, "HTTP/1.1 200 Connection established\r\n\r\n"); err != nil {
		return
	}
	pipe(c, br, up, l.h.lim.tcpIdle)
}

// forwardHTTP relays one absolute-form request on a fresh upstream connection.
// It is true when the client connection can carry another request.
func (l *Listener) forwardHTTP(c net.Conn, r *clientReader, req *http.Request) bool {
	if !req.URL.IsAbs() || req.URL.Scheme != "http" || req.URL.Host == "" || req.URL.User != nil {
		writeStatus(c, http.StatusBadRequest, "")
		return false
	}
	address, ok := hostPort(req.URL.Host, "80")
	if !ok {
		writeStatus(c, http.StatusBadRequest, "")
		return false
	}
	clientClose := req.Close
	stripHop(req.Header)
	if _, ok := req.Header["User-Agent"]; !ok {
		req.Header["User-Agent"] = []string{""} // Request.Write would add Go's own.
	}
	req.Close = true
	r.stream(l.h.lim.tcpIdle)
	up, err := l.dialTCP(address, c)
	if err != nil {
		writeStatus(c, dialStatus(err), "")
		return false
	}
	defer l.release(up)
	idle := l.h.lim.tcpIdle
	upc := idleConn{up, idle}
	client := idleConn{c, idle}

	var body *bodyTracker
	if req.Body != nil && req.Body != http.NoBody {
		body = &bodyTracker{ReadCloser: req.Body, rem: req.ContentLength}
		req.Body = body
	}
	bodyFinished := func() bool { return body == nil || body.done.Load() }

	sent := make(chan error, 1)
	go func() { sent <- req.Write(upc) }() // Joined below on every path.
	join := func(keep bool) bool {
		if keep {
			// The request body was already consumed from c before the final
			// response arrived, so req.Write cannot block reading c.
			return <-sent == nil
		}
		select {
		case <-sent:
			return false
		default:
		}
		// The body may still be on its way: no reuse, and unblock the writer.
		c.Close()
		up.Close()
		<-sent
		return false
	}

	ubr := bufio.NewReader(upc)
	var resp *http.Response
	for {
		resp, err = http.ReadResponse(ubr, req)
		if err != nil {
			writeStatus(client, dialStatus(err), "")
			return join(false)
		}
		if resp.StatusCode == http.StatusSwitchingProtocols { // Upgrade was stripped, so this is a broken upstream.
			resp.Body.Close()
			writeStatus(client, http.StatusBadGateway, "")
			return join(false)
		}
		if resp.StatusCode >= 200 {
			break
		}
		// 100 Continue and other interim heads pass through as they come.
		stripHop(resp.Header)
		if err := writeInterim(client, resp); err != nil {
			return join(false)
		}
	}
	defer resp.Body.Close()
	stripHop(resp.Header)
	keep := !clientClose && req.ProtoAtLeast(1, 1) && bodyFinished()
	if bodyAllowed(req, resp) && resp.ContentLength < 0 && !chunked(resp.TransferEncoding) {
		keep = false // Close-delimited: Response.Write ends it by closing.
	}
	resp.Close = !keep
	if err := resp.Write(client); err != nil {
		return join(false)
	}
	return join(keep)
}

type bodyTracker struct {
	io.ReadCloser
	rem  int64
	done atomic.Bool
}

func (b *bodyTracker) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p)
	if b.rem > 0 {
		b.rem -= int64(n)
		if b.rem <= 0 {
			b.done.Store(true)
		}
	}
	if err == io.EOF {
		b.done.Store(true)
	}
	return n, err
}

func writeInterim(w io.Writer, resp *http.Response) error {
	bw := bufio.NewWriter(w)
	fmt.Fprintf(bw, "HTTP/%d.%d %s\r\n", resp.ProtoMajor, resp.ProtoMinor, resp.Status)
	resp.Header.Write(bw)
	bw.WriteString("\r\n")
	return bw.Flush()
}

func bodyAllowed(req *http.Request, resp *http.Response) bool {
	return req.Method != http.MethodHead && resp.StatusCode != http.StatusNoContent && resp.StatusCode != http.StatusNotModified
}

func chunked(te []string) bool { return len(te) > 0 && te[0] == "chunked" }

// stripHop removes the hop-by-hop headers, those Connection names included.
func stripHop(h http.Header) {
	for _, v := range h["Connection"] {
		for f := range strings.SplitSeq(v, ",") {
			if f = textproto.TrimString(f); f != "" {
				h.Del(f)
			}
		}
	}
	for _, k := range []string{"Connection", "Proxy-Connection", "Keep-Alive", "Proxy-Authenticate", "Proxy-Authorization", "Te", "Trailer", "Transfer-Encoding", "Upgrade"} {
		h.Del(k)
	}
}

// hostPort is authority as host:port, with port def when it has none.
func hostPort(authority, def string) (string, bool) {
	host, port, err := net.SplitHostPort(authority)
	if err != nil {
		if def == "" {
			return "", false
		}
		host, port = strings.TrimSuffix(strings.TrimPrefix(authority, "["), "]"), def
	}
	if n, err := strconv.ParseUint(port, 10, 16); err != nil || n == 0 || !validHost(host) {
		return "", false
	}
	return net.JoinHostPort(host, port), true
}

func dialStatus(err error) int {
	if isTimeout(err) {
		return http.StatusGatewayTimeout
	}
	return http.StatusBadGateway
}

func isTimeout(err error) bool {
	var ne net.Error
	return errors.As(err, &ne) && ne.Timeout()
}

// writeStatus answers with an empty body and closes the exchange. extra is
// preformatted header lines; nothing from the request is echoed.
func writeStatus(w io.Writer, code int, extra string) {
	fmt.Fprintf(w, "HTTP/1.1 %d %s\r\n%sContent-Length: 0\r\nConnection: close\r\n\r\n", code, http.StatusText(code), extra)
}
