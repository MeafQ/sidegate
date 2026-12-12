package relay

import (
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

const (
	// maxAsset bounds one release file the proxy streams or caches.
	maxAsset     = 32 << 20
	assetTimeout = 2 * time.Minute
	immutable    = "public, max-age=31536000, immutable"
	// assetCSP keeps a release file opened on its own, an SVG above all, from running anything.
	assetCSP = "default-src 'none'; sandbox"
)

// assetTypes is every extension /app/v/ serves, with the only Content-Type it serves it as.
var assetTypes = map[string]string{
	".json":        "application/json",
	".js":          "text/javascript; charset=utf-8",
	".css":         "text/css; charset=utf-8",
	".woff2":       "font/woff2",
	".svg":         "image/svg+xml",
	".png":         "image/png",
	".webmanifest": "application/manifest+json",
}

var assetName = regexp.MustCompile(`^remote[.-][a-zA-Z0-9._-]+$`)

// assetType checks a release file name and returns its Content-Type.
func assetType(file string) (string, bool) {
	if !assetName.MatchString(file) || strings.Contains(file, "..") {
		return "", false
	}
	ctype, ok := assetTypes[filepath.Ext(file)]
	return ctype, ok
}

func (s *Server) app(w http.ResponseWriter, r *http.Request) {
	version, file := r.PathValue("version"), r.PathValue("file")
	ctype, ok := assetType(file)
	dev := version == "dev" && s.cfg.Assets != ""
	if r.URL.RawPath != "" || !ok || !(dev || atLeast(version, s.cfg.MinVersion)) {
		fail(w, http.StatusNotFound)
		return
	}
	if s.cfg.Assets != "" {
		// A dev directory changes under the relay, so it is never cached as immutable.
		s.serveFile(w, filepath.Join(s.cfg.Assets, file), ctype, "no-cache")
		return
	}
	cached := ""
	if s.cfg.CacheDir != "" {
		cached = filepath.Join(s.cfg.CacheDir, version, file)
		if s.serveFile(w, cached, ctype, immutable) {
			return
		}
	}
	s.proxy(w, r, version, file, ctype, cached)
}

func assetHeaders(w http.ResponseWriter, ctype, cache string, size int64) {
	h := w.Header()
	h.Set("Content-Type", ctype)
	h.Set("Cache-Control", cache)
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Content-Security-Policy", assetCSP)
	if size >= 0 {
		h.Set("Content-Length", strconv.FormatInt(size, 10))
	}
}

// serveFile answers with a local file; false, and nothing written, when it is missing and a cache miss
// should fall through. A missing assets file is a 404.
func (s *Server) serveFile(w http.ResponseWriter, name, ctype, cache string) bool {
	f, err := os.Open(name)
	if err == nil {
		defer f.Close()
		var info os.FileInfo
		if info, err = f.Stat(); err == nil && info.Mode().IsRegular() {
			assetHeaders(w, ctype, cache, info.Size())
			io.Copy(w, f)
			return true
		}
	}
	if cache != immutable {
		fail(w, http.StatusNotFound)
		return true
	}
	return false
}

// proxy streams <releases>/<version>/<file> with only the relay's own headers, and keeps a 200 in the cache.
func (s *Server) proxy(w http.ResponseWriter, r *http.Request, version, file, ctype, cached string) {
	req, err := http.NewRequestWithContext(r.Context(), http.MethodGet, s.cfg.ReleasesURL+"/"+version+"/"+file, nil)
	if err != nil {
		fail(w, http.StatusBadGateway)
		return
	}
	resp, err := s.client.Do(req)
	if err != nil {
		fail(w, http.StatusBadGateway)
		return
	}
	defer resp.Body.Close()
	switch {
	case resp.StatusCode == http.StatusNotFound:
		fail(w, http.StatusNotFound)
		return
	case resp.StatusCode != http.StatusOK || resp.ContentLength > maxAsset:
		fail(w, http.StatusBadGateway)
		return
	}
	cache := &cacheFile{}
	if cached != "" {
		cache.open(cached)
	}
	assetHeaders(w, ctype, immutable, resp.ContentLength)
	n, err := copyAsset(w, cache, resp.Body)
	if err == nil && (resp.ContentLength < 0 || n == resp.ContentLength) {
		cache.commit(cached)
	} else {
		cache.abandon()
	}
	if err == nil {
		return
	}
	if n == 0 {
		w.Header().Del("Content-Length")
		fail(w, http.StatusBadGateway)
		return
	}
	// The 200 and part of the file are out: abort the connection, so a cut file never ends like a whole one.
	panic(http.ErrAbortHandler)
}

var errTooLarge = errors.New("relay: release file over the size limit")

// createCacheFile makes the temp file a fetch is cached into.
var createCacheFile = func(dir string) (*os.File, error) { return os.CreateTemp(dir, ".fetch-*") }

// cacheFile is a release file on its way into the cache. A failed write abandons it, never the response.
type cacheFile struct{ f *os.File }

func (c *cacheFile) open(name string) {
	dir := filepath.Dir(name)
	if os.MkdirAll(dir, 0o755) == nil {
		c.f, _ = createCacheFile(dir)
	}
}

func (c *cacheFile) write(b []byte) {
	if c.f == nil {
		return
	}
	if _, err := c.f.Write(b); err != nil {
		c.abandon()
	}
}

func (c *cacheFile) abandon() {
	if c.f == nil {
		return
	}
	c.f.Close()
	os.Remove(c.f.Name())
	c.f = nil
}

// commit moves a whole file into place as name.
func (c *cacheFile) commit(name string) {
	if c.f == nil {
		return
	}
	f := c.f
	c.f = nil
	if f.Close() != nil || os.Rename(f.Name(), name) != nil {
		os.Remove(f.Name())
	}
}

// copyAsset streams body to w and to the cache; an error is upstream's or w's, never the cache's.
func copyAsset(w io.Writer, cache *cacheFile, body io.Reader) (int64, error) {
	buf := make([]byte, 32<<10)
	var n int64
	for {
		k, rerr := body.Read(buf)
		if k > 0 {
			n += int64(k)
			if n > maxAsset {
				return n, errTooLarge
			}
			if _, err := w.Write(buf[:k]); err != nil {
				return n, err
			}
			cache.write(buf[:k])
		}
		if rerr == io.EOF {
			return n, nil
		}
		if rerr != nil {
			return n, rerr
		}
	}
}
