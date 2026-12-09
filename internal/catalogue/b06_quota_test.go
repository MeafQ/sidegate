package catalogue

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"sidegate/internal/domain"
	"sidegate/internal/fetch"
)

// maxSafeInteger is JavaScript's Number.MAX_SAFE_INTEGER, the largest count the page's schema reads.
const maxSafeInteger uint64 = 1<<53 - 1

func safeQuota(t *testing.T, q domain.Quota) {
	t.Helper()
	for name, v := range map[string]*uint64{"upload": q.Upload, "download": q.Download, "limit": q.Limit} {
		if v == nil {
			t.Errorf("%s = nil, want it clamped to %d", name, maxSafeInteger)
		} else if *v != maxSafeInteger {
			t.Errorf("%s = %d, want it clamped to %d", name, *v, maxSafeInteger)
		}
	}
}

// A panel's "unlimited" quota past 2^53-1 reaches the page as the largest count it can read.
func TestB06UserinfoPastSafeIntegerClamps(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Subscription-Userinfo", "upload=9007199254740992; download=18446744073709551615; total=9223372036854775807")
		_, _ = w.Write([]byte("vless://11111111-1111-1111-1111-111111111111@198.51.100.1:443?security=tls&sni=example.com#DE-1\n"))
	}))
	defer srv.Close()
	res := fetchSource(t, testFetcher(t, Limits{}), srv.URL+"/sub", "hwid-1", FetchState{})
	if res.Outcome != fetch.Updated {
		t.Fatalf("outcome %q (failure %q), want Updated", res.Outcome, res.Next.Status().FailureCode)
	}
	safeQuota(t, res.Next.Provider().Quota)
}

// A quota a v0.1.0 daemon stored past 2^53-1 reads back clamped, and a safe one as it was.
func TestB06StoredQuotaPastSafeIntegerClamps(t *testing.T) {
	var fs FetchState
	if err := fs.UnmarshalBinary([]byte(`{"checked_at":"2026-01-01T00:00:00Z","updated_at":"2026-01-01T00:00:00Z",
		"metadata":{"Quota":{"Upload":9223372036854775807,"Download":18446744073709551615,"Limit":9223372036854775807,"ObservedAt":"2026-01-01T00:00:00Z"}}}`)); err != nil {
		t.Fatal(err)
	}
	safeQuota(t, fs.Provider().Quota)

	if err := fs.UnmarshalBinary([]byte(`{"metadata":{"Quota":{"Upload":1,"Download":2,"Limit":9007199254740991}}}`)); err != nil {
		t.Fatal(err)
	}
	if q := fs.Provider().Quota; *q.Upload != 1 || *q.Download != 2 || *q.Limit != maxSafeInteger {
		t.Errorf("quota = %d/%d/%d, want 1/2/%d unchanged", *q.Upload, *q.Download, *q.Limit, maxSafeInteger)
	}
}

// b06Moving lists servers that keep their names while every address moves, so a reconcile records
// each as Replaced. Their names run past 256 bytes and split a rune there.
func b06Moving(t *testing.T, servers, nonce int) Document {
	t.Helper()
	pad := strings.Repeat("я", 300)
	var lines []string
	for i := range servers {
		lines = append(lines, fmt.Sprintf("trojan://secret%d-%d@h%d-%d.example.net:443?sni=h.example.net#S%d-%s", i, nonce, i, nonce, i, pad))
	}
	doc, err := Parse([]byte(strings.Join(lines, "\n")), Detect, Limits{})
	if err != nil {
		t.Fatal(err)
	}
	return doc
}

// A reconcile names each replaced server by labels cut to 256 bytes on a rune boundary.
func TestB06ReplacedLabelsTruncateOnARuneBoundary(t *testing.T) {
	first := Reconcile(nil, b06Moving(t, 3, 0), "acme", 1, 1, t0, time.Hour)
	var lineages []domain.Lineage
	for _, c := range first.Changes {
		lineages = append(lineages, c.Lineage)
	}
	r := Reconcile(lineages, b06Moving(t, 3, 1), "acme", 1, 2, t0.Add(time.Hour), time.Hour)
	if len(r.Replaced) != 3 {
		t.Fatalf("replaced %d, want all 3 moved servers", len(r.Replaced))
	}
	for _, e := range r.Replaced {
		for _, label := range []string{e.Label, e.Previous} {
			if len(label) > 256 || !utf8.ValidString(label) || !strings.HasPrefix(label, "S") {
				t.Errorf("label %d bytes (valid UTF-8 %t), want a prefix of at most 256 bytes cut on a rune boundary", len(label), utf8.ValidString(label))
			}
		}
	}
}
