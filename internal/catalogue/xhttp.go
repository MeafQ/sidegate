package catalogue

import (
	"encoding/json"
	"reflect"
	"strings"

	"sidegate/internal/domain"
)

// xhttpSettings is Xray v26.10.31's SplitHTTPConfig as a client reads it (infra/conf/transport_method.go).
// Left out are extra, which is read first; downloadSettings, a second stream with an address and socket
// options of its own, which refuses the server; and what only a server reads, which a client ignores.
type xhttpSettings struct {
	Host                 string            `json:"host"`
	Path                 string            `json:"path"`
	Mode                 string            `json:"mode"`
	Headers              map[string]string `json:"headers"`
	XPaddingBytes        xrayRange         `json:"xPaddingBytes"`
	XPaddingObfsMode     bool              `json:"xPaddingObfsMode"`
	XPaddingKey          string            `json:"xPaddingKey"`
	XPaddingHeader       string            `json:"xPaddingHeader"`
	XPaddingPlacement    string            `json:"xPaddingPlacement"`
	XPaddingMethod       string            `json:"xPaddingMethod"`
	UplinkHTTPMethod     string            `json:"uplinkHTTPMethod"`
	SessionIDPlacement   string            `json:"sessionIDPlacement"`
	SessionIDKey         string            `json:"sessionIDKey"`
	SessionIDTable       string            `json:"sessionIDTable"`
	SessionIDLength      xrayRange         `json:"sessionIDLength"`
	SeqPlacement         string            `json:"seqPlacement"`
	SeqKey               string            `json:"seqKey"`
	UplinkDataPlacement  string            `json:"uplinkDataPlacement"`
	UplinkDataKey        string            `json:"uplinkDataKey"`
	UplinkChunkSize      xrayRange         `json:"uplinkChunkSize"`
	NoGRPCHeader         bool              `json:"noGRPCHeader"`
	NoSSEHeader          bool              `json:"noSSEHeader"`
	ScMaxEachPostBytes   xrayRange         `json:"scMaxEachPostBytes"`
	ScMinPostsIntervalMs xrayRange         `json:"scMinPostsIntervalMs"`
	ScMaxBufferedPosts   int64             `json:"scMaxBufferedPosts"`
	ScStreamUpServerSecs xrayRange         `json:"scStreamUpServerSecs"`
	Xmux                 xmuxSettings      `json:"xmux"`
}

type xmuxSettings struct {
	MaxConcurrency   xrayRange `json:"maxConcurrency"`
	MaxConnections   xrayRange `json:"maxConnections"`
	CMaxReuseTimes   xrayRange `json:"cMaxReuseTimes"`
	HMaxRequestTimes xrayRange `json:"hMaxRequestTimes"`
	HMaxReusableSecs xrayRange `json:"hMaxReusableSecs"`
	HKeepAlivePeriod int64     `json:"hKeepAlivePeriod"`
}

// xhttpExtra reads what an XHTTP stream sets beside its path, host and mode: its headers, and the rest
// in canonical form. settings is the stream's whole settings object, of kind 0 when it has none, and
// extra the JSON a share link's extra holds, nil when it has none. The core reads an extra, in its
// settings or a link, as the whole of the settings but for path, host and mode
// (SplitHTTPConfig.Build), so the settings' other fields go unread beside one.
func xhttpExtra(settings jsonNode, extra []byte) (map[string]string, domain.Canonical, error) {
	read := settings
	if inner, ok := settings.member("extra"); ok {
		read = inner
	}
	if extra != nil {
		var ok bool
		if read, ok = readJSON(extra); !ok {
			return nil, domain.Canonical{}, reject(CodeUnsupportedOption, "extra")
		}
	}
	for _, n := range []jsonNode{settings, read} {
		switch {
		case n.holds("downloadSettings"):
			return nil, domain.Canonical{}, reject(CodeUnsupportedOption, "downloadSettings")
		case n.holds("sockopt"):
			return nil, domain.Canonical{}, reject(CodeUnsupportedOption, "sockopt")
		}
	}
	if read.kind == 0 || read.kind == 'n' {
		return nil, domain.Canonical{}, nil
	}
	v, ok := canonical(reflect.TypeFor[xhttpSettings](), read)
	if !ok {
		return nil, domain.Canonical{}, reject(CodeUnsupportedOption, "extra")
	}
	fields := v.(map[string]any)
	if !postSizeDials(fields["scMaxEachPostBytes"]) {
		return nil, domain.Canonical{}, reject(CodeUnsupportedOption, "extra")
	}
	var headers map[string]string
	if h, ok := fields["headers"].(map[string]any); ok {
		headers = make(map[string]string, len(h))
		for k, value := range h {
			headers[k] = value.(string)
		}
	}
	for _, own := range []string{"host", "path", "mode", "headers"} {
		delete(fields, own)
	}
	if len(fields) == 0 {
		return headers, domain.Canonical{}, nil
	}
	canonical, ok := encodeCanonical(fields)
	if !ok || len(canonical) > domain.MaxMaskSettings {
		return nil, domain.Canonical{}, reject(CodeUnsupportedOption, "extra")
	}
	return headers, domain.NewCanonical(canonical), nil
}

// postSizeDials reports whether a canonical scMaxEachPostBytes, nil when none, is one the core dials
// with. It reads one of no high end as its default, and panics on the first dial of one whose low end
// is under 1 (transport/internet/splithttp/dialer.go), though its config test passes it.
func postSizeDials(v any) bool {
	if v == nil {
		return true
	}
	var r xrayRange
	raw, err := json.Marshal(v)
	return err == nil && r.UnmarshalJSON(raw) == nil && (r.high == 0 || r.low > 0)
}

// xhttpNetwork reports whether network names XHTTP.
func xhttpNetwork(network string) bool {
	switch strings.ToLower(network) {
	case "xhttp", "splithttp":
		return true
	}
	return false
}
