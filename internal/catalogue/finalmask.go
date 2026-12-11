package catalogue

import (
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"reflect"
	"slices"
	"strings"

	"sidegate/internal/domain"
)

// maskPolicy is what a server may carry of one mask type on one layer. Each mask's settings are read
// as Xray v26.10.31 reads them (infra/conf/transport_finalmask.go) into a copy of its type, and kept in
// canonical form. Beside what the core's build checks, which it is left to, a policy bounds what a
// server may make the core hold or do, and pasted text alone may carry raw bytes before the stream.
type maskPolicy struct {
	settings reflect.Type
	pasted   bool             // Only the owner's pasted text may carry it, never a feed.
	check    func(any) bool   // Of the settings decoded into a value of settings' type; nil passes all.
	decode   func([]byte) any // Decodes canonical settings for check.
}

func policy[T any](pasted bool, check func(*T) bool) maskPolicy {
	p := maskPolicy{settings: reflect.TypeFor[T](), pasted: pasted}
	p.decode = func(raw []byte) any {
		v := new(T)
		if json.Unmarshal(raw, v) != nil {
			return nil
		}
		return v
	}
	if check != nil {
		p.check = func(v any) bool { return check(v.(*T)) }
	}
	return p
}

// The masks a server may carry, by layer. Every other one Xray has is refused: filter drops packets by
// their source and mkcp-legacy shapes only mKCP, which no server here speaks; xdns, xicmp and realm
// carry the stream through resolvers, ICMP or a relay the feed names, with TLS settings of their own.
var (
	tcpMaskPolicies = map[string]maskPolicy{
		domain.MaskFragment:     policy[fragmentSettings](false, nil),
		domain.MaskSudoku:       policy[sudokuSettings](false, nil),
		domain.MaskXMC:          policy[xmcSettings](false, nil),
		domain.MaskHeaderCustom: policy(true, (*headerCustomTCP).bounded),
	}
	udpMaskPolicies = map[string]maskPolicy{
		domain.MaskSalamander:   policy(false, func(s *salamanderSettings) bool { return len(s.Password) >= salamanderMinPassword }),
		domain.MaskSudoku:       policy[sudokuSettings](false, nil),
		domain.MaskNoise:        policy(false, (*noiseSettings).bounded),
		domain.MaskUDPHop:       policy[udpHopSettings](false, nil),
		domain.MaskHeaderCustom: policy(true, (*headerCustomUDP).bounded),
	}
	// knownMasks are the other types Xray v26.10.31 has, named in a refusal; any other is "other".
	knownMasks = []string{"filter", "mkcp-legacy", "xdns", "xicmp", "realm"}
)

// The core takes a shorter Salamander password in its config test and fails on every dial
// (transport/internet/finalmask/salamander).
const salamanderMinPassword = 4

// What a header-custom item may make the core send.
const (
	maxCustomPacket = 4096
	maxCustomRand   = 4096
)

type fragmentSettings struct {
	Packets  string      `json:"packets"`
	Length   maskRange   `json:"length"`
	Delay    maskRange   `json:"delay"`
	Lengths  []maskRange `json:"lengths"`
	Delays   []maskRange `json:"delays"`
	MaxSplit maskRange   `json:"maxSplit"`
}

type sudokuSettings struct {
	Password          string   `json:"password"`
	ASCII             string   `json:"ascii"`
	CustomTable       string   `json:"customTable"`
	LegacyCustomTable string   `json:"custom_table"`
	CustomTables      []string `json:"customTables"`
	LegacyCustomSets  []string `json:"custom_tables"`
	PaddingMin        uint32   `json:"paddingMin"`
	LegacyPaddingMin  uint32   `json:"padding_min"`
	PaddingMax        uint32   `json:"paddingMax"`
	LegacyPaddingMax  uint32   `json:"padding_max"`
}

type xmcSettings struct {
	Hostname string       `json:"hostname"`
	Profiles []xmcProfile `json:"profiles"`
	Password string       `json:"password"`
}

type xmcProfile struct {
	Username          string `json:"username"`
	UUID              string `json:"uuid"`
	TexturesValue     string `json:"texturesValue"`
	TexturesSignature string `json:"texturesSignature"`
}

type salamanderSettings struct {
	Password   string    `json:"password"`
	PacketSize maskRange `json:"packetSize"`
}

type noiseSettings struct {
	Reset  maskRange   `json:"reset"`
	Noise  []noiseItem `json:"noise"`
	Script string      `json:"script"` // A Lua program the core would run: refused.
}

type noiseItem struct {
	Rand      maskRange  `json:"rand"`
	RandRange *maskRange `json:"randRange"`
	Type      string     `json:"type"`
	Packet    packet     `json:"packet"`
	Delay     maskRange  `json:"delay"`
}

type udpHopSettings struct {
	Mode        string    `json:"mode"`
	Interval    maskRange `json:"interval"`
	RemoteIPs   []string  `json:"remoteIPs"`
	RemotePorts portList  `json:"remotePorts"`
}

type headerCustomTCP struct {
	Clients [][]customTCPItem `json:"clients"`
	Servers [][]customTCPItem `json:"servers"`
	Errors  [][]customTCPItem `json:"errors"`
}

type customTCPItem struct {
	Delay     maskRange        `json:"delay"`
	Rand      int32            `json:"rand"`
	RandRange *maskRange       `json:"randRange"`
	Capture   string           `json:"capture"`
	Type      string           `json:"type"`
	Reuse     string           `json:"reuse"`
	Transform *customTransform `json:"transform"`
	Packet    packet           `json:"packet"`
}

type headerCustomUDP struct {
	Mode   string          `json:"mode"`
	Client []customUDPItem `json:"client"`
	Server []customUDPItem `json:"server"`
}

type customUDPItem struct {
	Rand      int32            `json:"rand"`
	RandRange *maskRange       `json:"randRange"`
	Capture   string           `json:"capture"`
	Type      string           `json:"type"`
	Reuse     string           `json:"reuse"`
	Transform *customTransform `json:"transform"`
	Packet    packet           `json:"packet"`
}

// customTransform nests through its args, at most maxJSONNesting deep.
type customTransform struct {
	Op   string               `json:"op"`
	Args []customTransformArg `json:"args"`
}

type customTransformArg struct {
	Type      string           `json:"type"`
	Bytes     packet           `json:"bytes"`
	U64       *uint64          `json:"u64"`
	Reuse     string           `json:"reuse"`
	Metadata  string           `json:"metadata"`
	Transform *customTransform `json:"transform"`
}

func (c *headerCustomTCP) bounded() bool {
	for _, sequence := range slices.Concat(c.Clients, c.Servers, c.Errors) {
		for _, i := range sequence {
			if !customItem(i.Rand, i.Type, i.Packet) {
				return false
			}
		}
	}
	return true
}

func (c *headerCustomUDP) bounded() bool {
	for _, i := range slices.Concat(c.Client, c.Server) {
		if !customItem(i.Rand, i.Type, i.Packet) {
			return false
		}
	}
	return true
}

// bounded refuses a script, and an item that would make the core build over domain.MaxNoisePacket bytes
// a packet: an exp packet's segments at their largest, or any other packet once decoded.
func (s *noiseSettings) bounded() bool {
	if s.Script != "" {
		return false
	}
	for _, i := range s.Noise {
		size, ok := 0, false
		if strings.EqualFold(i.Type, "exp") {
			var exp string
			if ok = json.Unmarshal(i.Packet, &exp) == nil; ok {
				size, ok = domain.NoiseExpSize(exp)
			}
		} else {
			var b []byte
			b, ok = i.Packet.bytes(i.Type)
			size = len(b)
		}
		if !ok || size > domain.MaxNoisePacket {
			return false
		}
	}
	return true
}

// customItem bounds the bytes an item sends: its random ones, and its packet once decoded.
func customItem(rand int32, kind string, p packet) bool {
	if rand > maxCustomRand {
		return false
	}
	b, ok := p.bytes(kind)
	return ok && len(b) <= maxCustomPacket
}

// bytes decodes p as Xray's PraseByteSlice does by the item's type.
func (p packet) bytes(kind string) ([]byte, bool) {
	if len(p) == 0 || string(p) == "null" {
		return nil, true
	}
	var b []byte
	var text string
	var err error
	switch strings.ToLower(kind) {
	case "", "array":
		err = json.Unmarshal(p, &b)
		return b, err == nil
	case "str", "hex", "base64":
		if json.Unmarshal(p, &text) != nil {
			return nil, false
		}
	default:
		return nil, false
	}
	switch strings.ToLower(kind) {
	case "hex":
		b, err = hex.DecodeString(text)
	case "base64":
		b, err = base64.StdEncoding.DecodeString(text)
	default:
		b = []byte(text)
	}
	return b, err == nil
}

// xrayQuicParams is Xray's QuicParamsConfig without its debug switch, which sets the core's own
// environment and is dropped.
type xrayQuicParams struct {
	Congestion                    string `json:"congestion"`
	BBRProfile                    string `json:"bbrProfile"`
	BrutalUp                      string `json:"brutalUp"`
	BrutalDown                    string `json:"brutalDown"`
	BrutalDisableLossCompensation bool   `json:"brutalDisableLossCompensation"`
	InitStreamReceiveWindow       uint64 `json:"initStreamReceiveWindow"`
	MaxStreamReceiveWindow        uint64 `json:"maxStreamReceiveWindow"`
	InitConnectionReceiveWindow   uint64 `json:"initConnectionReceiveWindow"`
	MaxConnectionReceiveWindow    uint64 `json:"maxConnectionReceiveWindow"`
	MaxIdleTimeout                int64  `json:"maxIdleTimeout"`
	KeepAlivePeriod               int64  `json:"keepAlivePeriod"`
	DisablePathMTUDiscovery       bool   `json:"disablePathMTUDiscovery"`
	DisableChromeParrot           bool   `json:"disableChromeParrot"`
	DisableGSO                    bool   `json:"disableGSO"`
	DisableStatelessReset         bool   `json:"disableStatelessReset"`
	MaxIncomingStreams            int64  `json:"maxIncomingStreams"`
}

func (q xrayQuicParams) params() domain.QuicParams {
	return domain.QuicParams{
		Congestion: strings.ToLower(q.Congestion), BBRProfile: strings.ToLower(q.BBRProfile),
		BrutalUp: bandwidth(q.BrutalUp), BrutalDown: bandwidth(q.BrutalDown),
		BrutalDisableLossCompensation: q.BrutalDisableLossCompensation,
		InitStreamReceiveWindow:       q.InitStreamReceiveWindow,
		MaxStreamReceiveWindow:        q.MaxStreamReceiveWindow,
		InitConnectionReceiveWindow:   q.InitConnectionReceiveWindow,
		MaxConnectionReceiveWindow:    q.MaxConnectionReceiveWindow,
		MaxIdleTimeout:                q.MaxIdleTimeout,
		KeepAlivePeriod:               q.KeepAlivePeriod,
		DisablePathMTUDiscovery:       q.DisablePathMTUDiscovery,
		DisableChromeParrot:           q.DisableChromeParrot,
		DisableGSO:                    q.DisableGSO,
		DisableStatelessReset:         q.DisableStatelessReset,
		MaxIncomingStreams:            q.MaxIncomingStreams,
	}
}

// bandwidth is a rate the way Xray reads it: case and the space around it carry nothing, and zero
// is the same as none.
func bandwidth(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	if rate, ok := domain.Bandwidth(s); ok && rate == 0 {
		return ""
	}
	return s
}

// finalMaskField names a finalmask in a refusal: the type of the mask refused, or the whole document.
const finalMaskField = "finalmask"

func maskField(kind string) string {
	if _, tcp := tcpMaskPolicies[kind]; tcp || udpMaskPolicies[kind].settings != nil || slices.Contains(knownMasks, kind) {
		return finalMaskField + "." + kind
	}
	return finalMaskField + ".other"
}

// parseFinalMask reads Xray's finalmask object (FinalMask: tcp, udp and quicParams). Each mask changes
// what reaches the server, so a mask that can't be carried whole refuses the server. Whether its hop has
// the layers it shapes is the transport's to say, and whether a feed may carry it feedRefusal's.
func parseFinalMask(raw []byte) (domain.FinalMask, error) {
	if len(strings.TrimSpace(string(raw))) == 0 {
		return domain.FinalMask{}, nil
	}
	doc, ok := readJSON(raw)
	if !ok || doc.kind != '{' && doc.kind != 'n' || doc.holds("sockopt") {
		return domain.FinalMask{}, reject(CodeUnsupportedOption, finalMaskField)
	}
	var f domain.FinalMask
	for _, layer := range []struct {
		key      string
		policies map[string]maskPolicy
		to       *[]domain.Mask
	}{{"tcp", tcpMaskPolicies, &f.TCP}, {"udp", udpMaskPolicies, &f.UDP}} {
		list, _ := doc.member(layer.key)
		if list.kind == 0 || list.kind == 'n' {
			continue
		}
		if list.kind != '[' || len(list.items) > domain.MaxMasks {
			return domain.FinalMask{}, reject(CodeUnsupportedOption, finalMaskField)
		}
		for _, item := range list.items {
			m, err := parseMask(item, layer.policies)
			if err != nil {
				return domain.FinalMask{}, err
			}
			*layer.to = append(*layer.to, m)
		}
	}
	if q, ok := doc.member("quicParams"); ok && q.kind != 'n' {
		canonical, ok := canonicalJSON(reflect.TypeFor[xrayQuicParams](), q)
		var params xrayQuicParams
		if !ok || json.Unmarshal([]byte(canonical), &params) != nil {
			return domain.FinalMask{}, reject(CodeUnsupportedOption, finalMaskField+".quicParams")
		}
		if p := params.params(); p != (domain.QuicParams{}) {
			f.Quic = &p
		}
	}
	if xmc := slices.DeleteFunc(slices.Clone(f.TCP), func(m domain.Mask) bool { return m.Type != domain.MaskXMC }); len(xmc) > 1 {
		return domain.FinalMask{}, reject(CodeUnsupportedOption, maskField(domain.MaskXMC)) // Each derives an RSA key.
	}
	return f, nil
}

// parseMask reads one {type, settings} mask under its layer's policies.
func parseMask(n jsonNode, policies map[string]maskPolicy) (domain.Mask, error) {
	t := n.stringMember("type")
	if n.kind != '{' || t.kind != '"' {
		return domain.Mask{}, reject(CodeUnsupportedOption, finalMaskField)
	}
	kind := strings.ToLower(t.text)
	p, ok := policies[kind]
	if !ok {
		return domain.Mask{}, reject(CodeUnsupportedOption, maskField(kind))
	}
	settings, ok := n.member("settings")
	if !ok || settings.kind == 'n' {
		settings = jsonNode{kind: '{'} // The core reads none as {}.
	}
	canonical, ok := canonicalJSON(p.settings, settings)
	if ok && p.check != nil {
		v := p.decode([]byte(canonical))
		ok = v != nil && p.check(v)
	}
	if !ok {
		return domain.Mask{}, reject(CodeUnsupportedOption, maskField(kind))
	}
	return domain.Mask{Type: kind, Settings: domain.NewCanonical(canonical)}, nil
}

// withSalamander is f with the mask a Hysteria2 obfs password says, the shorthand for a trailing Salamander
// mask. One finalmask already holding a Salamander mask keeps it, and a different password beside it
// is refused: one server can't have two.
func withSalamander(f domain.FinalMask, password string) (domain.FinalMask, error) {
	if password == "" {
		return f, nil
	}
	for _, m := range f.UDP {
		if m.Type != domain.MaskSalamander {
			continue
		}
		var s salamanderSettings
		if json.Unmarshal([]byte(m.Settings.Reveal()), &s) != nil || s.Password != password {
			return domain.FinalMask{}, reject(CodeUnsupportedOption, maskField(domain.MaskSalamander))
		}
		return f, nil
	}
	if len(password) < salamanderMinPassword || len(f.UDP) >= domain.MaxMasks {
		return domain.FinalMask{}, reject(CodeUnsupportedOption, maskField(domain.MaskSalamander))
	}
	f.UDP = append(slices.Clone(f.UDP), SalamanderMask(password))
	return f, nil
}

// SalamanderMask is the canonical Salamander mask of a password and nothing else, as a parse of one
// makes it. Only withSalamander bounds the password.
func SalamanderMask(password string) domain.Mask {
	canonical, _ := encodeCanonical(map[string]any{"password": password})
	return domain.Mask{Type: domain.MaskSalamander, Settings: domain.NewCanonical(canonical)}
}

// TCPMasks reads a list of Xray's TCP masks, each {type, settings}, as a stream's finalmask holds them,
// into the canonical masks a parse of that finalmask makes.
func TCPMasks(list []byte) ([]domain.Mask, error) {
	f, err := parseFinalMask([]byte(`{"tcp":` + string(list) + `}`))
	return f.TCP, err
}

// decodeStrict decodes the one JSON value raw holds into v, with no field v lacks.
func decodeStrict(raw []byte, v any) bool {
	if len(raw) > maxJSONBytes {
		return false
	}
	dec := json.NewDecoder(strings.NewReader(string(raw)))
	dec.DisallowUnknownFields()
	if dec.Decode(v) != nil {
		return false
	}
	_, err := dec.Token()
	return err == io.EOF
}

// fragmentDialer reads a freedom outbound that only fragments the TCP connections dialled through it,
// which is what panels made before Xray had the fragment mask, as the trailing fragment mask it is. One
// that does more, or dials through another outbound, is no mask. Its own domain strategy and sockopt say
// how the client resolves and opens a socket, which is no part of the server.
func fragmentDialer(o xrayOutbound) (domain.Mask, bool) {
	var s struct {
		Fragment *struct {
			Packets                    string
			Length, Interval, MaxSplit maskRange
		}
		DomainStrategy, TargetStrategy string
		UserLevel                      json.RawMessage
		Redirect                       string
		ProxyProtocol                  uint32
		Noises, FinalRules             []json.RawMessage
	}
	stream := o.StreamSettings
	mask, err := parseFinalMask(stream.FinalMask)
	plain := strings.EqualFold(stream.Security, "none") || stream.Security == ""
	switch strings.ToLower(stream.Network) {
	case "", "tcp", "raw":
	default:
		plain = false
	}
	if err != nil || !mask.IsZero() || !plain || o.dialVia() != "" {
		return domain.Mask{}, false
	}
	if !strings.EqualFold(o.Protocol, "freedom") || !decodeStrict(o.Settings, &s) || s.Fragment == nil ||
		s.Redirect != "" || s.ProxyProtocol != 0 || len(s.Noises) > 0 || len(s.FinalRules) > 0 {
		return domain.Mask{}, false
	}
	f := s.Fragment
	settings := map[string]any{"packets": f.Packets, "length": xrayRange(f.Length).value(),
		"delay": xrayRange(f.Interval).value(), "maxSplit": xrayRange(f.MaxSplit).value()}
	for k, v := range settings {
		if zero(v) {
			delete(settings, k)
		}
	}
	canonical, ok := encodeCanonical(settings)
	return domain.Mask{Type: domain.MaskFragment, Settings: domain.NewCanonical(canonical)}, ok && f.Length.low > 0
}
