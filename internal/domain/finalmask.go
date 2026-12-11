package domain

import (
	"encoding/hex"
	"encoding/json"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

// A finalmask reshapes a hop's bytes below its transport and TLS. Its masks are the ones Xray
// v26.10.31 builds (infra/conf/transport_finalmask.go) that a server may carry, each kept as the
// canonical JSON of its settings: the catalogue reads every field the core knows in its own
// spelling and drops the rest, as the core does. What the core's build checks it is left to check.
// What is held here is what the core needs to load the hop at all, and what makes it a hop: the
// layers each mask sits on and how many there are.

const (
	// MaxMasks bounds each of a hop's TCP and UDP mask lists, in the order the core applies them:
	// the last one is closest to the wire.
	MaxMasks = 8
	// MaxMaskSettings bounds one mask's canonical settings, and an XHTTP hop's extra.
	MaxMaskSettings = 64 << 10
)

// The masks a server may carry.
const (
	MaskFragment     = "fragment"
	MaskHeaderCustom = "header-custom" // Pasted text only.
	MaskSudoku       = "sudoku"
	MaskXMC          = "xmc" // One a hop.
	MaskSalamander   = "salamander"
	MaskNoise        = "noise"
	MaskUDPHop       = "udphop"
)

// What a mask may make the core hold or send, which its config test leaves unbounded.
const (
	// MaxHopPorts bounds the ports a udphop mask's remotePorts holds: the core keeps each port of
	// each range in a list of its own (common/net PortList.Ports).
	MaxHopPorts = 65535
	// MaxNoisePacket bounds the bytes one noise item makes the core build for each packet.
	MaxNoisePacket = 4096
)

// HopPorts counts the ports of a udphop mask's remotePorts as Xray's PortList reads it: a number, or
// a string of ports and ranges split by commas (infra/conf/common.go). v is a canonical value, a
// json.Number or a string. ok is false for a port outside 1-65535, a range that runs backwards, a port
// read from the core's environment, or over MaxHopPorts in all, a port counted once for each time a
// range holds it.
func HopPorts(v any) (ports int, ok bool) {
	port := func(s string, json bool) (uint64, bool) {
		if json && strings.HasPrefix(s, "0") { // Zero, or a leading zero no JSON number has.
			return 0, false
		}
		n, err := strconv.ParseUint(s, 10, 32)
		return n, err == nil && n >= 1 && n <= 65535
	}
	switch v := v.(type) {
	case json.Number:
		_, ok := port(string(v), true)
		return 1, ok
	case string:
		for _, part := range strings.Split(v, ",") {
			part = strings.TrimSpace(part)
			if part == "" {
				continue
			}
			if strings.Contains(strings.ToLower(part), "env:") {
				return 0, false
			}
			from, to, ranged := strings.Cut(part, "-")
			first, ok1 := port(from, !ranged)
			last := first
			ok2 := true
			if ranged {
				last, ok2 = port(to, false)
			}
			if !ok1 || !ok2 || first > last {
				return 0, false
			}
			if ports += int(last - first + 1); ports > MaxHopPorts {
				return 0, false
			}
		}
		return ports, true
	}
	return 0, false
}

var noiseExp = regexp.MustCompile(`<\s*([a-z]+)(?:\s+([^>]*?))?\s*>`)

// NoiseExpSize is the most bytes a noise item of type exp builds for a packet, its packet read as Xray
// reads it (infra/conf/transport_finalmask.go parseNoiseExp): segments in angle brackets, <b hex>
// bytes, <r n>, <rc n> and <rd n> random bytes of a size or a range of them, each at most 65535, <t>
// and <c> four bytes and <n> eight. ok is false for one the core refuses.
func NoiseExpSize(exp string) (size int, ok bool) {
	last, segments := 0, 0
	for _, m := range noiseExp.FindAllStringSubmatchIndex(exp, -1) {
		if strings.TrimSpace(exp[last:m[0]]) != "" {
			return 0, false
		}
		last = m[1]
		key, arg := exp[m[2]:m[3]], ""
		if m[4] >= 0 {
			arg = exp[m[4]:m[5]]
		}
		n, ok := noiseSegment(key, arg)
		if !ok {
			return 0, false
		}
		size += n
		segments++
	}
	return size, segments > 0 && strings.TrimSpace(exp[last:]) == ""
}

// noiseSegment is the most bytes one segment of an exp packet builds, as buildNoiseSegment reads it.
func noiseSegment(key, arg string) (int, bool) {
	switch key {
	case "b":
		digits := strings.Join(strings.Fields(arg), "")
		digits = strings.TrimPrefix(strings.TrimPrefix(digits, "0x"), "0X")
		b, err := hex.DecodeString(digits)
		return len(b), err == nil && len(b) > 0
	case "r", "rc", "rd":
		// ParseRangeString: a number, or two split by the first dash; one led by a dash is negative.
		lo, hi, ranged := strings.Cut(arg, "-")
		if !ranged {
			hi = lo
		}
		l, err1 := strconv.Atoi(lo)
		h, err2 := strconv.Atoi(hi)
		return h, arg != "" && err1 == nil && err2 == nil && l >= 0 && l <= h && h <= 65535
	case "t", "c":
		return 4, arg == ""
	case "n":
		return 8, arg == ""
	}
	return 0, false
}

var (
	tcpMasks = []string{MaskFragment, MaskHeaderCustom, MaskSudoku, MaskXMC}
	udpMasks = []string{MaskSalamander, MaskSudoku, MaskNoise, MaskUDPHop, MaskHeaderCustom}
)

// FinalMask is a hop's finalmask. TCP masks shape every hop with a TCP stream, UDP masks and the QUIC
// parameters a Hysteria hop and an XHTTP one, which may run over HTTP/3.
type FinalMask struct {
	TCP, UDP []Mask
	Quic     *QuicParams
}

func (f FinalMask) IsZero() bool { return len(f.TCP) == 0 && len(f.UDP) == 0 && f.Quic == nil }

// Mask is one layer of a finalmask: its type, lowercase as the core reads it, and its settings.
type Mask struct {
	Type     string
	Settings Canonical
}

// String names the mask's type alone: its settings may hold a password.
func (m Mask) String() string { return m.Type + " [redacted]" }

// Password is the password a salamander, sudoku or xmc mask keys its bytes with, the way a protocol's
// credential is a secret. Every other mask has none.
func (m Mask) Password() Secret {
	if !slices.Contains(passwordMasks, m.Type) {
		return Secret{}
	}
	var s struct {
		Password string `json:"password"`
	}
	_ = json.Unmarshal([]byte(m.Settings.json), &s)
	return NewSecret(s.Password)
}

var passwordMasks = []string{MaskSalamander, MaskSudoku, MaskXMC}

// Canonical is a JSON object in canonical form: the fields the core reads, in its spelling, with
// sorted keys. It may hold a password, so like Secret it has no exported field, and encoding/json
// writes {} and fmt the redaction. Only storage, identity and the renderer call Reveal.
type Canonical struct{ json string }

func NewCanonical(object string) Canonical { return Canonical{json: object} }
func (c Canonical) Reveal() string         { return c.json }
func (c Canonical) String() string         { return "[redacted]" }
func (c Canonical) IsZero() bool           { return c.json == "" }

// QuicParams tune a hop's QUIC connection. Zero is the core's default. Xray's debug switch has no
// field: it sets environment variables for the whole core, and no feed may.
type QuicParams struct {
	Congestion                    string
	BBRProfile                    string
	BrutalUp, BrutalDown          string // In bits per second, as Xray's Bandwidth reads it.
	BrutalDisableLossCompensation bool
	InitStreamReceiveWindow       uint64
	MaxStreamReceiveWindow        uint64
	InitConnectionReceiveWindow   uint64
	MaxConnectionReceiveWindow    uint64
	MaxIdleTimeout                int64 // Seconds, as KeepAlivePeriod.
	KeepAlivePeriod               int64
	DisablePathMTUDiscovery       bool
	DisableChromeParrot           bool
	DisableGSO                    bool
	DisableStatelessReset         bool
	MaxIncomingStreams            int64
}

// Fits reports whether a hop of kind has every layer f shapes: Hysteria has no TCP, and only Hysteria
// and XHTTP, over HTTP/3, run over QUIC.
func (f FinalMask) Fits(kind TransportKind) bool {
	quic := kind == Hysteria || kind == XHTTP
	return !(kind == Hysteria && len(f.TCP) > 0 || !quic && (len(f.UDP) > 0 || f.Quic != nil))
}

// valid reports whether f fits a hop of kind, each mask a known type with an object of settings,
// within MaxMasks a layer and one xmc.
func (f FinalMask) valid(kind TransportKind) bool {
	if !f.Fits(kind) {
		return false
	}
	xmc := 0
	for _, layer := range []struct {
		masks []Mask
		types []string
	}{{f.TCP, tcpMasks}, {f.UDP, udpMasks}} {
		if len(layer.masks) > MaxMasks {
			return false
		}
		for _, m := range layer.masks {
			if !slices.Contains(layer.types, m.Type) || !m.Settings.object() {
				return false
			}
			if m.Type == MaskXMC {
				xmc++
			}
		}
	}
	return xmc <= 1
}

// object reports whether c is a JSON object within MaxMaskSettings.
func (c Canonical) object() bool {
	return len(c.json) >= 2 && len(c.json) <= MaxMaskSettings && c.json[0] == '{' && json.Valid([]byte(c.json))
}

func (f FinalMask) clone() FinalMask {
	f.TCP, f.UDP = slices.Clone(f.TCP), slices.Clone(f.UDP)
	if f.Quic != nil {
		q := *f.Quic
		f.Quic = &q
	}
	return f
}

var (
	bandwidth      = regexp.MustCompile(`^([0-9.]{1,24}) *([kmgt]?)(?:b|bps)?$`)
	bandwidthUnits = map[string]float64{"": 1, "k": 1 << 10, "m": 1 << 20, "g": 1 << 30, "t": 1 << 40}
)

// Bandwidth reads a lowercase rate in bits, such as "100 mbps", as bytes per second. A thousand
// is 1024, as the core counts it (infra/conf/transport_method.go).
func Bandwidth(s string) (bytesPerSecond uint64, ok bool) {
	m := bandwidth.FindStringSubmatch(s)
	if m == nil {
		return 0, false
	}
	n, err := strconv.ParseFloat(m[1], 64)
	if err != nil {
		return 0, false
	}
	bits := n * bandwidthUnits[m[2]]
	if bits >= 1<<63 {
		return 0, false
	}
	return uint64(bits) / 8, true
}
