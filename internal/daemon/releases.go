package daemon

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"sidegate/internal/fetch"
)

// Build is what a sidegated was linked as: its version, and the releases address it trusts for updates,
// which only a release has.
type Build struct{ Version, Releases string }

// releaseVersion is a release's three numbers, which order releases. scripts/release-version.sh, which says what
// is published as one, keeps the same rule: testdata/release-tags.json is both's table.
type releaseVersion [3]uint64

var releaseVersionText = regexp.MustCompile(`^v(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$`)

func parseReleaseVersion(text string) (releaseVersion, bool) {
	var v releaseVersion
	match := releaseVersionText.FindStringSubmatch(text)
	if match == nil {
		return v, false
	}
	for i := range v {
		v[i], _ = strconv.ParseUint(match[i+1], 10, 64)
	}
	return v, true
}

func (v releaseVersion) above(other releaseVersion) bool { return slices.Compare(v[:], other[:]) > 0 }

// release is the build's version if it is a release: a release's version, with an https address to update from.
func (b Build) release() (releaseVersion, bool) {
	v, ok := parseReleaseVersion(b.Version)
	address, err := url.Parse(b.Releases)
	return v, ok && err == nil && address.Scheme == "https" && address.Host != ""
}

// Supersedes says b is a release newer than installed, which is one that takes updates.
func (b Build) Supersedes(installed Build) bool {
	now, updates := installed.release()
	next, released := b.release()
	return updates && released && next.above(now)
}

// guide is a release's own copy of docs/operate.md, in the repository whose releases address it was linked with.
func (b Build) guide() string {
	return strings.TrimSuffix(b.Releases, "/releases") + "/blob/" + b.Version + "/docs/operate.md"
}

// VersionOf asks a sidegated what it was linked as.
func VersionOf(ctx context.Context, binary string) (Build, error) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, binary, "version").Output()
	if err != nil {
		return Build{}, fmt.Errorf("%s version: %w", binary, err)
	}
	lines := strings.Split(strings.TrimSuffix(string(out), "\n"), "\n")
	if lines[0] == "" || len(lines) > 2 {
		return Build{}, fmt.Errorf("%s version said %q", binary, out)
	}
	return Build{Version: lines[0], Releases: strings.Join(lines[1:], "")}, nil
}

const (
	manifestName  = "sidegate.json"
	manifestLimit = 64 << 10
	manifestTime  = 15 * time.Second
	manifestExits = 30 * time.Second // Room for the direct WAN and then an exit.
	bundleTime    = 5 * time.Minute
	maxRedirects  = 5
)

// CheckFailure is why the last check learned nothing.
type CheckFailure string

const (
	CheckUnreachable      CheckFailure = "unreachable"
	CheckClockWrong       CheckFailure = "clockWrong"
	CheckFilesUnavailable CheckFailure = "filesUnavailable" // 404: no release, or one without its files.
	CheckMalformed        CheckFailure = "malformed"
)

// checkError is a manifest whose failure isn't the connection's.
type checkError struct {
	failure CheckFailure
	err     error
}

func (e checkError) Error() string { return e.err.Error() }
func (e checkError) Unwrap() error { return e.err }

func checkFailureOf(err error) CheckFailure {
	var known checkError
	var certificate x509.CertificateInvalidError
	switch {
	case errors.As(err, &known):
		return known.failure
	case errors.As(err, &certificate) && certificate.Reason == x509.Expired:
		return CheckClockWrong
	}
	return CheckUnreachable
}

// manifest is a release's sidegate.json.
type manifest struct {
	Version string `json:"version"`
	Bundle  string `json:"bundle"`
	Size    int64  `json:"size"`
	SHA256  string `json:"sha256"`
	Core    string `json:"core"`
}

func bundleName(version string) string { return "sidegate-" + version + "-arm64.tar.gz" }

var sha256Text = regexp.MustCompile(`^[0-9a-f]{64}$`)

func (m manifest) validate() error {
	switch _, ok := parseReleaseVersion(m.Version); {
	case !ok:
		return fmt.Errorf("version %q isn't a release's", m.Version)
	case m.Bundle != bundleName(m.Version):
		return fmt.Errorf("bundle %q isn't %s", m.Bundle, bundleName(m.Version))
	case m.Size <= 0 || m.Size > MaxBundleFile:
		return fmt.Errorf("size %d isn't a bundle's", m.Size)
	case !sha256Text.MatchString(m.SHA256) || !sha256Text.MatchString(m.Core):
		return errors.New("its digests aren't SHA-256")
	}
	return nil
}

// releaseSource reads the one releases address, over HTTPS alone, and through an exit when the direct
// WAN gets no answer. A request is a plain GET that says "sidegated" and nothing else of the gateway.
type releaseSource struct {
	address string
	client  *fetch.Client
}

// newReleaseSource trusts the system's roots when roots is nil, and falls back through exits, nil for
// none.
func newReleaseSource(address string, roots *x509.CertPool, exits fetch.Exits) releaseSource {
	return releaseSource{address: address, client: fetch.Over(&http.Client{
		Transport: &http.Transport{
			Proxy:               nil,
			TLSClientConfig:     &tls.Config{RootCAs: roots},
			TLSHandshakeTimeout: 10 * time.Second,
			DisableCompression:  true,
			IdleConnTimeout:     10 * time.Second,
			ForceAttemptHTTP2:   true,
		},
		CheckRedirect: func(r *http.Request, via []*http.Request) error {
			switch {
			case r.URL.Scheme != "https":
				return redirectRefused{fmt.Errorf("a redirect to %s:// is refused", r.URL.Scheme)}
			case len(via) > maxRedirects:
				return redirectRefused{fmt.Errorf("more than %d redirects", maxRedirects)}
			}
			r.Header.Del("Referer")
			return nil
		},
	}, exits)}
}

// statusError is an answer other than 200: the releases address's word, which no exit is asked again.
type statusError struct {
	url    string
	status int
}

func (e statusError) Error() string { return fmt.Sprintf("%s: HTTP %d", e.url, e.status) }

// redirectRefused is a redirect the releases address answered that the client won't follow.
type redirectRefused struct{ error }

func (e redirectRefused) Unwrap() error { return e.error }

// localError is a failure of the gateway's own disk, which no exit mends.
type localError struct{ err error }

func (e localError) Error() string { return e.err.Error() }
func (e localError) Unwrap() error { return e.err }

// localWriter is a file whose write errors are localErrors.
type localWriter struct{ *os.File }

func (w localWriter) Write(p []byte) (int, error) {
	n, err := w.File.Write(p)
	if err != nil {
		err = localError{err}
	}
	return n, err
}

// releaseCode is how an attempt that failed with err reads to a fallback: an exit is asked only when
// nothing answered.
func releaseCode(err error) fetch.FailureCode {
	var status statusError
	switch {
	case err == nil:
		return ""
	case errors.As(err, &status):
		return fetch.HTTPFailure(status.status)
	case errors.As(err, new(redirectRefused)):
		return fetch.FailRedirectRefused
	case errors.As(err, new(localError)), errors.As(err, new(checkError)), errors.As(err, new(updateFailure)):
		return fetch.FailMalformed
	}
	return fetch.TransportFailure(err)
}

// try runs attempt over the direct WAN, and through the exits while nothing answers. Its error is the
// answering attempt's, or the direct one's when none answered.
func (s releaseSource) try(ctx context.Context, attempt func(context.Context, *http.Client) error) error {
	err, _ := fetch.TryValue(ctx, s.client, func(ctx context.Context, client *http.Client) (error, fetch.FailureCode) {
		err := attempt(ctx, client)
		return err, releaseCode(err)
	})
	return err
}

// get answers with a 200's body.
func (s releaseSource) get(ctx context.Context, client *http.Client, path string) (io.ReadCloser, error) {
	r, err := http.NewRequestWithContext(ctx, http.MethodGet, s.address+path, nil)
	if err != nil {
		return nil, err
	}
	if r.URL.Scheme != "https" {
		return nil, fmt.Errorf("%s isn't an https address", s.address)
	}
	r.Header.Set("User-Agent", "sidegated")
	resp, err := client.Do(r)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		resp.Body.Close()
		var err error = statusError{r.URL.String(), resp.StatusCode}
		if resp.StatusCode == http.StatusNotFound {
			err = checkError{CheckFilesUnavailable, err}
		}
		return nil, err
	}
	return resp.Body, nil
}

// latest is the manifest of the release marked Latest.
func (s releaseSource) latest(ctx context.Context) (manifest, error) {
	ctx, cancel := context.WithTimeout(ctx, s.manifestTime())
	defer cancel()
	var m manifest
	err := s.try(ctx, func(ctx context.Context, client *http.Client) (err error) {
		m, err = s.manifest(ctx, client)
		return err
	})
	if err != nil {
		return manifest{}, err
	}
	return m, nil
}

// manifestTime is how long a check waits for the manifest: manifestExits while an exit stands by.
func (s releaseSource) manifestTime() time.Duration {
	if s.client.HasExits() {
		return manifestExits
	}
	return manifestTime
}

func (s releaseSource) manifest(ctx context.Context, client *http.Client) (manifest, error) {
	body, err := s.get(ctx, client, "/latest/download/"+manifestName)
	if err != nil {
		return manifest{}, err
	}
	defer body.Close()
	raw, err := io.ReadAll(io.LimitReader(body, manifestLimit+1))
	if err != nil {
		return manifest{}, err
	}
	var m manifest
	if len(raw) > manifestLimit {
		err = fmt.Errorf("it is over %d bytes", manifestLimit)
	} else if err = json.Unmarshal(raw, &m); err == nil {
		err = m.validate()
	}
	if err != nil {
		return manifest{}, checkError{CheckMalformed, fmt.Errorf("%s: %w", manifestName, err)}
	}
	return m, nil
}

// download puts m's bundle at path once its size and checksum are m's, reading at most one byte past its
// size. Each attempt writes path's .part from its first byte and hashes what it wrote.
func (s releaseSource) download(ctx context.Context, m manifest, path string) error {
	ctx, cancel := context.WithTimeout(ctx, bundleTime)
	defer cancel()
	part := path + ".part"
	err := s.try(ctx, func(ctx context.Context, client *http.Client) error { return s.bundle(ctx, client, m, part) })
	if _, checked := errors.AsType[updateFailure](err); err != nil && !checked {
		return updateFailure{ReasonDownloadFailed, err}
	}
	if err != nil {
		return err
	}
	return os.Rename(part, path)
}

// bundle is one attempt of download on client.
func (s releaseSource) bundle(ctx context.Context, client *http.Client, m manifest, part string) error {
	body, err := s.get(ctx, client, "/download/"+m.Version+"/"+m.Bundle)
	if err != nil {
		return err
	}
	defer body.Close()
	file, err := os.OpenFile(part, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return localError{err}
	}
	hash := sha256.New()
	n, err := io.Copy(io.MultiWriter(localWriter{file}, hash), io.LimitReader(body, m.Size+1))
	if closed := file.Close(); closed != nil {
		err = errors.Join(err, localError{closed})
	}
	if err != nil {
		return err
	}
	switch sum := hex.EncodeToString(hash.Sum(nil)); {
	case n != m.Size:
		return updateFailure{ReasonChecksum, fmt.Errorf("%s isn't %d bytes long, as %s says", m.Bundle, m.Size, manifestName)}
	case sum != m.SHA256:
		return updateFailure{ReasonChecksum, fmt.Errorf("%s has SHA-256 %s, not %s", m.Bundle, sum, m.SHA256)}
	}
	return nil
}
