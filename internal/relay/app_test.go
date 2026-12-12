package relay

import (
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
)

// releases is a fake release host: each file answers octet-stream as a download, as GitHub's do.
type releases struct {
	hits   atomic.Int32
	status map[string]int
}

func (f *releases) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.hits.Add(1)
	if code, ok := f.status[r.URL.Path]; ok {
		http.Error(w, "upstream", code)
		return
	}
	if strings.HasSuffix(r.URL.Path, "/remote.cut.js") {
		// Chunked, then the connection drops mid-file.
		io.WriteString(w, "part of the file")
		w.(http.Flusher).Flush()
		panic(http.ErrAbortHandler)
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Disposition", "attachment; filename=x")
	w.Header().Set("Set-Cookie", "upstream=1")
	if strings.HasSuffix(r.URL.Path, "/remote.big.js") {
		w.Header().Set("Content-Length", strconv.Itoa(len(bigBody)))
		io.WriteString(w, bigBody)
		return
	}
	io.WriteString(w, "body of "+r.URL.Path)
}

// bigBody spans several of the proxy's reads.
var bigBody = strings.Repeat("big file ", 30000)

func get(t *testing.T, u string) (*http.Response, string) {
	t.Helper()
	resp, err := http.Get(u)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	return resp, string(body)
}

func newReleases(t *testing.T) (*releases, *httptest.Server) {
	f := &releases{status: map[string]int{"/v0.4.0/remote.missing.js": 404, "/v0.4.0/remote.broken.js": 500}}
	up := httptest.NewServer(f)
	t.Cleanup(up.Close)
	return f, up
}

func TestAppProxyHeaders(t *testing.T) {
	f, up := newReleases(t)
	_, ts := newRelay(t, Config{ReleasesURL: up.URL + "/"})
	for file, ctype := range map[string]string{
		"remote.js": "text/javascript; charset=utf-8", "remote-abc123.css": "text/css; charset=utf-8",
		"remote.json": "application/json", "remote.woff2": "font/woff2", "remote.icon.svg": "image/svg+xml",
		"remote-192.png": "image/png", "remote.webmanifest": "application/manifest+json",
	} {
		resp, body := get(t, ts.URL+"/app/v/v0.4.0/"+file)
		if resp.StatusCode != 200 || body != "body of /v0.4.0/"+file {
			t.Fatalf("%s: %d %q", file, resp.StatusCode, body)
		}
		h := resp.Header
		if h.Get("Content-Type") != ctype || h.Get("Content-Disposition") != "" || h.Get("Set-Cookie") != "" ||
			h.Get("Cache-Control") != "public, max-age=31536000, immutable" || h.Get("X-Content-Type-Options") != "nosniff" ||
			h.Get("Content-Security-Policy") != "default-src 'none'; sandbox" {
			t.Errorf("%s headers: %v", file, h)
		}
	}
	before := f.hits.Load()
	for _, path := range []string{
		"/app/v/v0.3.9/remote.js", "/app/v/v0.4/remote.js", "/app/v/0.4.0/remote.js", "/app/v/dev/remote.js",
		"/app/v/v0.4.0/index.js", "/app/v/v0.4.0/remote.exe", "/app/v/v0.4.0/remote.JS", "/app/v/v0.4.0/remote.html",
		"/app/v/v0.4.0/remote", "/app/v/v0.4.0/remote..js", "/app/v/v0.4.0/remote.%2e%2e%2fx.js",
		"/app/v/v0.4.0/remote%2fx.js", "/app/v/v0.4.0/..%2Fremote.js", "/app/v/v0.4.0/remote%00.js",
		"/app/v/v0.4.0/sub/remote.js", "/app/v/v0.4.0/.remote.js",
	} {
		resp, _ := get(t, ts.URL+path)
		if resp.StatusCode != 404 {
			t.Errorf("%s: %d, want 404", path, resp.StatusCode)
		}
	}
	if f.hits.Load() != before {
		t.Fatal("a refused path reached the release host")
	}
	if resp, _ := get(t, ts.URL+"/app/v/v0.4.0/remote.missing.js"); resp.StatusCode != 404 {
		t.Errorf("upstream 404: %d", resp.StatusCode)
	}
	if resp, _ := get(t, ts.URL+"/app/v/v0.4.0/remote.broken.js"); resp.StatusCode != 502 || resp.Header.Get("Cache-Control") != "no-store" {
		t.Errorf("upstream 500: %d %q", resp.StatusCode, resp.Header.Get("Cache-Control"))
	}
	if resp, _ := get(t, ts.URL+"/app/v/v10.0.0/remote.js"); resp.StatusCode != 200 {
		t.Errorf("a newer release: %d", resp.StatusCode)
	}
}

// An upstream file cut short after the 200 went out must not reach the browser as a whole, immutable file.
func TestAppProxyCutShort(t *testing.T) {
	_, up := newReleases(t)
	dir := t.TempDir()
	_, ts := newRelay(t, Config{ReleasesURL: up.URL, CacheDir: dir})
	// The part may still sit in the relay's buffer when it aborts: then even the headers never arrive.
	resp, err := http.Get(ts.URL + "/app/v/v0.4.0/remote.cut.js")
	if err == nil {
		defer resp.Body.Close()
		body, rerr := io.ReadAll(resp.Body)
		if rerr == nil {
			t.Fatalf("cut file ended cleanly: %d %q", resp.StatusCode, body)
		}
	}
	if entries, _ := os.ReadDir(filepath.Join(dir, "v0.4.0")); len(entries) != 0 {
		t.Fatalf("a cut file was cached: %v", entries)
	}
}

func TestAppCache(t *testing.T) {
	f, up := newReleases(t)
	dir := t.TempDir()
	_, ts := newRelay(t, Config{ReleasesURL: up.URL, CacheDir: dir})
	for range 3 {
		resp, body := get(t, ts.URL+"/app/v/v0.4.1/remote.js")
		if resp.StatusCode != 200 || body != "body of /v0.4.1/remote.js" || resp.Header.Get("Content-Type") != "text/javascript; charset=utf-8" ||
			resp.Header.Get("Cache-Control") != "public, max-age=31536000, immutable" {
			t.Fatalf("cached fetch: %d %q %v", resp.StatusCode, body, resp.Header)
		}
	}
	if n := f.hits.Load(); n != 1 {
		t.Fatalf("release host hit %d times, want 1", n)
	}
	if b, err := os.ReadFile(filepath.Join(dir, "v0.4.1", "remote.js")); err != nil || string(b) != "body of /v0.4.1/remote.js" {
		t.Fatal("cache file:", string(b), err)
	}
	for range 2 {
		get(t, ts.URL+"/app/v/v0.4.0/remote.missing.js")
		get(t, ts.URL+"/app/v/v0.4.0/remote.broken.js")
	}
	if n := f.hits.Load(); n != 5 {
		t.Fatalf("errors are cached: %d hits, want 5", n)
	}
	entries, _ := os.ReadDir(filepath.Join(dir, "v0.4.0"))
	for _, e := range entries {
		t.Errorf("left in the cache: %s", e.Name())
	}
}

// A cache write that fails mid-file only stops the caching: the browser still gets the whole file.
func TestAppCacheWriteFails(t *testing.T) {
	create := createCacheFile
	t.Cleanup(func() { createCacheFile = create })
	createCacheFile = func(dir string) (*os.File, error) {
		f, err := create(dir)
		if err != nil {
			return nil, err
		}
		f.Close()
		return os.Open(f.Name()) // read-only, so every write fails
	}
	f, up := newReleases(t)
	dir := t.TempDir()
	_, ts := newRelay(t, Config{ReleasesURL: up.URL, CacheDir: dir})
	for range 2 {
		resp, body := get(t, ts.URL+"/app/v/v0.4.0/remote.big.js")
		if resp.StatusCode != 200 || body != bigBody {
			t.Fatalf("%d, %d of %d bytes", resp.StatusCode, len(body), len(bigBody))
		}
	}
	if n := f.hits.Load(); n != 2 {
		t.Fatalf("release host hit %d times, want 2", n)
	}
	if entries, _ := os.ReadDir(filepath.Join(dir, "v0.4.0")); len(entries) != 0 {
		t.Fatalf("left in the cache: %v", entries)
	}
}

func TestAppAssets(t *testing.T) {
	dir := t.TempDir()
	os.WriteFile(filepath.Join(dir, "remote.js"), []byte("console.log(1)"), 0o644)
	os.WriteFile(filepath.Join(dir, "secret.txt"), []byte("no"), 0o644)
	os.Mkdir(filepath.Join(dir, "remote.dir.js"), 0o755)
	_, ts := newRelay(t, Config{ReleasesURL: "http://127.0.0.1:1", Assets: dir})
	for _, version := range []string{"dev", "v0.4.0"} {
		resp, body := get(t, ts.URL+"/app/v/"+version+"/remote.js")
		if resp.StatusCode != 200 || body != "console.log(1)" || resp.Header.Get("Content-Type") != "text/javascript; charset=utf-8" ||
			resp.Header.Get("X-Content-Type-Options") != "nosniff" || resp.Header.Get("Cache-Control") != "no-cache" ||
			resp.Header.Get("Content-Security-Policy") != assetCSP {
			t.Fatalf("%s: %d %q %v", version, resp.StatusCode, body, resp.Header)
		}
	}
	for _, path := range []string{"/app/v/dev/remote.css", "/app/v/dev/secret.txt", "/app/v/dev/remote.dir.js", "/app/v/v0.3.0/remote.js"} {
		if resp, _ := get(t, ts.URL+path); resp.StatusCode != 404 {
			t.Errorf("%s: %d, want 404", path, resp.StatusCode)
		}
	}
	// --assets admits a dev gateway.
	gw := dialGateway(t, ts, gwID, "dev")
	c := dialClient(t, ts, gwID)
	expectFrame(t, c, GatewayUpFrame("dev"))
	joined(t, gw)
}

func TestAssetType(t *testing.T) {
	for file, ok := range map[string]bool{"remote.js": true, "remote-x.y_z.png": true, "remotex.js": false, "remote.": false,
		"remote.js.map": false, "Remote.js": false, strings.Repeat("remote.", 2) + "js": true} {
		if _, got := assetType(file); got != ok {
			t.Errorf("assetType(%q) = %v", file, got)
		}
	}
}
