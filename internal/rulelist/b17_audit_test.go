package rulelist

// B17: the v0.2.0 audit's rulelist probes the fix batches left uncovered (refs/audit/v0.2.0/S07),
// inverted to assert the fix. C24, C25 and W06 through Fetcher.Read live in b04_admission_test.go.

import (
	"bytes"
	"context"
	"errors"
	"strings"
	"testing"
	"time"
)

// C25: S07 found a sing-box rule-set's parse ran a whole 8 MiB unmarshal under a context already
// cancelled. It stops on the context now.
func TestB17ASingBoxRuleSetStopsOnACancelledContext(t *testing.T) {
	const item = `{"a":0},`
	payload := `{"rules":[` + strings.Repeat(item, (MaxRemoteBytes-32)/len(item)) + `{"a":0}]}`
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	start := time.Now()
	_, err := parse(ctx, payload, false)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v after %v, want %v", err, time.Since(start), context.Canceled)
	}
}

// S07's deterministic bounds: lying counts, SRS v4 and v5, geodat entry and tag caps and
// decompression bombs fail closed, as they did at the audit.
func TestB17BinaryFormatsFailClosed(t *testing.T) {
	var srsLying bytes.Buffer
	uvarint(&srsLying, 1)
	srsLying.WriteByte(0)
	srsLying.WriteByte(srsDomain)
	srsLying.WriteByte(0)
	uvarint(&srsLying, ^uint64(0)/8)
	if _, err := decodeSRS(context.Background(), "SRS\x03"+string(zlibbed(srsLying.Bytes()))); !errors.Is(err, ErrBinaryFormat) {
		t.Errorf("SRS lying word count: %v, want %v", err, ErrBinaryFormat)
	}

	mrsLying := mrsHeader(mrsIPCIDR, 1)
	u64(mrsLying, ^uint64(0))
	if _, err := decodeMRS(context.Background(), zstdded(mrsLying.Bytes())); !errors.Is(err, ErrBinaryFormat) {
		t.Errorf("MRS lying range count: %v, want %v", err, ErrBinaryFormat)
	}

	v3 := srsFile(3, srsDefault(false, func(b *bytes.Buffer) {
		b.WriteByte(srsDomain)
		srsTrie(b, "\nexample.com")
	}))
	for _, v := range []byte{4, 5} {
		s := "SRS" + string([]byte{v}) + v3[4:]
		for _, strict := range []bool{false, true} {
			if _, err := Parse(s, strict); !errors.Is(err, ErrBinaryFormat) {
				t.Errorf("SRS v%d strict=%v: %v, want %v", v, strict, err, ErrBinaryFormat)
			}
		}
	}

	if _, err := InspectGeoDat(context.Background(), padded("big", maxGeoEntry+1)); !errors.Is(err, ErrTooLarge) {
		t.Errorf("geodat entry past its cap: %v, want %v", err, ErrTooLarge)
	}
	one := geoSite("t", site{geoRootDomain, "a.example"})
	if _, err := InspectGeoDat(context.Background(), bytes.NewReader(bytes.Repeat(one, MaxGeoTags+1))); !errors.Is(err, ErrTooManyTags) {
		t.Errorf("geodat tags past their cap: %v, want %v", err, ErrTooManyTags)
	}

	bomb := make([]byte, maxDecodedBinary+1)
	if _, err := decodeSRS(context.Background(), "SRS\x03"+string(zlibbed(bomb))); !errors.Is(err, ErrTooLarge) {
		t.Errorf("SRS zlib bomb: %v, want %v", err, ErrTooLarge)
	}
	if _, err := decodeMRS(context.Background(), zstdded(bomb)); !errors.Is(err, ErrTooLarge) {
		t.Errorf("MRS zstd bomb: %v, want %v", err, ErrTooLarge)
	}
}
