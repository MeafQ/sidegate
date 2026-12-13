package domain

import (
	"errors"
	"net/netip"
	"regexp"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"
)

// IngressKind identifies the resources a slot owns. Only VPN clients occupy
// UniFi capacity. The gateway owns ordinal 9, and LAN listeners own 10..41.
type IngressKind uint8

const (
	IngressVPNClient IngressKind = iota
	IngressGateway
	IngressProxy
	IngressForward
	MaxListeners         = 32
	FirstListenerOrdinal = HostOrdinal + 1
	LastListenerOrdinal  = HostOrdinal + MaxListeners
)

func (k IngressKind) String() string {
	switch k {
	case IngressVPNClient:
		return "vpnClient"
	case IngressGateway:
		return "gateway"
	case IngressProxy:
		return "proxy"
	case IngressForward:
		return "forward"
	}
	return ""
}

// Ingress is immutable and comparable. A password change gets a fresh reference,
// so a plan can detect the change without retaining the previous password.
type Ingress struct {
	Kind       IngressKind
	Interface  string
	Address    netip.Addr
	Port       uint16
	Allow      string // Canonical comma-separated IPv4 networks. Empty means the interface subnet.
	Username   string
	Password   SecretRef
	UDP        bool
	Target     string
	TargetPort uint16
	Network    string
}

func (a Allocation) IsHost() bool      { return a.Ingress.Kind == IngressGateway }
func (a Allocation) IsVPNClient() bool { return a.Ingress.Kind == IngressVPNClient }
func (a Allocation) IsListener() bool {
	return a.Ingress.Kind == IngressProxy || a.Ingress.Kind == IngressForward
}

var bridgeName = regexp.MustCompile(`^br[0-9]{1,13}$`)

func LANBridge(name string) bool { return bridgeName.MatchString(name) }

func (in Ingress) Validate() error {
	switch in.Kind {
	case IngressVPNClient, IngressGateway:
		if in != (Ingress{Kind: in.Kind}) {
			return errors.New("only a LAN slot has listener settings")
		}
		return nil
	case IngressProxy, IngressForward:
	default:
		return errors.New("unknown ingress")
	}
	if !LANBridge(in.Interface) || !in.Address.Is4() || !in.Address.IsGlobalUnicast() || in.Port < 1024 {
		return errors.New("choose a LAN bridge, its IPv4 address and a port from 1024 to 65535")
	}
	if in.Allow != "" {
		if strings.Count(in.Allow, ",") >= 64 {
			return errors.New("at most 64 allowed networks")
		}
		for cidr := range strings.SplitSeq(in.Allow, ",") {
			p, err := netip.ParsePrefix(cidr)
			if err != nil || !p.Addr().Is4() || p.Masked().String() != cidr {
				return errors.New("allowed clients must be IPv4 network prefixes")
			}
		}
	}
	if in.Kind == IngressProxy {
		if in.Target != "" || in.TargetPort != 0 || in.Network != "" {
			return errors.New("a proxy has no fixed destination")
		}
		if (in.Username == "") != (in.Password == "") || len(in.Username) > 255 || !utf8.ValidString(in.Username) || strings.Contains(in.Username, ":") || strings.IndexFunc(in.Username, unicode.IsControl) >= 0 || strings.TrimSpace(in.Username) != in.Username {
			return errors.New("use a proxy username and password together, without a colon in the username")
		}
		return nil
	}
	if in.Username != "" || in.Password != "" || in.UDP {
		return errors.New("a port forward has no proxy options")
	}
	if in.Network != "tcp" && in.Network != "udp" && in.Network != "tcp,udp" {
		return errors.New("choose TCP, UDP or both")
	}
	if in.TargetPort == 0 || !validForwardTarget(in.Target) {
		return errors.New("a forward needs a hostname or IPv4 address and destination port")
	}
	return nil
}

var hostLabel = regexp.MustCompile(`^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$`)

func validForwardTarget(name string) bool {
	if addr, err := netip.ParseAddr(name); err == nil {
		return addr.Is4() && addr.IsGlobalUnicast()
	}
	if len(name) > 253 || strings.Trim(name, "0123456789.") == "" {
		return false
	}
	for label := range strings.SplitSeq(name, ".") {
		if !hostLabel.MatchString(label) {
			return false
		}
	}
	return true
}

var ErrListenerBusy = errors.New("that LAN socket is already assigned to a slot")

// AllocateListener reserves the socket through the deletion acknowledgement.
// An edit passes every allocation except its own and keeps its ordinal.
func AllocateListener(in Ingress, taken []Allocation, ordinal uint8) (Allocation, error) {
	a := Allocation{Ingress: in, Ordinal: ordinal}
	if !a.IsListener() {
		return Allocation{}, errors.New("expected a LAN listener")
	}
	if err := in.Validate(); err != nil {
		return Allocation{}, err
	}
	for _, other := range taken {
		if !other.IsListener() {
			continue
		}
		b := other.Ingress
		if b.Address == in.Address && b.Port == in.Port && (in.Kind == IngressProxy || b.Kind == IngressProxy || in.Network == b.Network || in.Network == "tcp,udp" || b.Network == "tcp,udp") {
			return Allocation{}, ErrListenerBusy
		}
	}
	for i := uint8(FirstListenerOrdinal); i <= LastListenerOrdinal; i++ {
		if (ordinal == 0 || ordinal == i) && !slices.ContainsFunc(taken, func(b Allocation) bool { return b.Ordinal == i }) {
			a.Ordinal = i
			return a, nil
		}
	}
	return Allocation{}, ErrNoAllocation
}
