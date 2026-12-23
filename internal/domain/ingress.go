package domain

import (
	"errors"
	"fmt"
	"net/netip"
	"regexp"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"
)

// IngressKind identifies the resources a slot owns. Only VPN clients occupy
// UniFi capacity. The gateway owns ordinal 9, and LAN slots share 10..41.
type IngressKind uint8

const (
	IngressVPNClient IngressKind = iota
	IngressGateway
	IngressProxy
	IngressForward
	IngressSmartDNS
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
	case IngressSmartDNS:
		return "smartDns"
	}
	return ""
}

// Ingress is immutable and comparable. A password change gets a fresh reference,
// so a plan can detect the change without retaining the previous password.
type Ingress struct {
	Kind       IngressKind
	Interfaces string // Sorted, unique comma-separated LAN bridges.
	Port       uint16
	Allow      string // Canonical comma-separated IPv4 networks. Empty means each bridge's connected subnets.
	// Whole is the Interfaces a Network with an Allow has everyone on, whatever their subnets come to be,
	// as Interfaces is written. Omitted from a write's digest while empty, as receipts from before it have it.
	Whole      string `json:",omitempty"`
	Username   string
	Password   SecretRef
	UDP        bool
	Target     string
	TargetPort uint16
	Network    string
}

func (a Allocation) IsHost() bool      { return a.Ingress.Kind == IngressGateway }
func (a Allocation) IsVPNClient() bool { return a.Ingress.Kind == IngressVPNClient }
func (a Allocation) IsSmartDNS() bool  { return a.Ingress.Kind == IngressSmartDNS }
func (a Allocation) IsListener() bool {
	return a.Ingress.Kind == IngressProxy || a.Ingress.Kind == IngressForward
}

var bridgeName = regexp.MustCompile(`^br[0-9]{1,13}$`)

func LANBridge(name string) bool { return bridgeName.MatchString(name) }

// NormalizeBridges returns a canonical selection without modifying names.
func NormalizeBridges(names []string) (string, error) {
	if len(names) == 0 || len(names) > 64 {
		return "", errors.New("choose 1 to 64 LAN bridges")
	}
	names = slices.Clone(names)
	slices.Sort(names)
	for i, name := range names {
		if !LANBridge(name) || i > 0 && name == names[i-1] {
			return "", errors.New("choose distinct LAN bridges")
		}
	}
	return strings.Join(names, ","), nil
}

func (in Ingress) BridgeList() []string {
	if in.Interfaces == "" {
		return nil
	}
	return strings.Split(in.Interfaces, ",")
}

func (in Ingress) HasBridge(name string) bool { return listed(in.Interfaces, name) }

func (in Ingress) WholeList() []string {
	if in.Whole == "" {
		return nil
	}
	return strings.Split(in.Whole, ",")
}

// HasWhole says in names bridge as one it has everyone on. An empty Allow has everyone without naming any.
func (in Ingress) HasWhole(bridge string) bool { return listed(in.Whole, bridge) }

func listed(names, name string) bool {
	for n := range strings.SplitSeq(names, ",") {
		if n == name && name != "" {
			return true
		}
	}
	return false
}

func (in Ingress) OverlapsBridges(other Ingress) bool { return share(in.Interfaces, other.Interfaces) }

// share says two sorted lists have a name in common.
func share(a, b string) bool {
	for a != "" && b != "" {
		left, restA, _ := strings.Cut(a, ",")
		right, restB, _ := strings.Cut(b, ",")
		switch strings.Compare(left, right) {
		case 0:
			return true
		case -1:
			a = restA
		default:
			b = restB
		}
	}
	return false
}

// MaxSmartDNSAllowPairs bounds iptables rule multiplication when a Network slot
// combines multiple bridges with an explicit IPv4 allow list. A whole bridge takes one rule, not the list's.
const MaxSmartDNSAllowPairs = 256

// AllowPrefixes checks canonical IPv4 networks. An empty list leaves client scope to the caller.
func (in Ingress) AllowPrefixes() ([]netip.Prefix, error) {
	if in.Allow == "" {
		return nil, nil
	}
	if strings.Count(in.Allow, ",") >= 64 {
		return nil, errors.New("at most 64 allowed networks")
	}
	var prefixes []netip.Prefix
	for cidr := range strings.SplitSeq(in.Allow, ",") {
		p, err := netip.ParsePrefix(cidr)
		if err != nil || !p.Addr().Is4() || p.Masked().String() != cidr {
			return nil, errors.New("allowed clients must be IPv4 network prefixes")
		}
		prefixes = append(prefixes, p)
	}
	return prefixes, nil
}

// CoversAll says the clients are everyone on a bridge with these IPv4 subnets, whose IPv6 then goes with
// them. A list can't say so of a bridge with none.
func (in Ingress) CoversAll(subnets []netip.Prefix) bool {
	if in.Allow == "" {
		return true
	}
	allow, err := in.AllowPrefixes()
	return err == nil && len(subnets) > 0 && !slices.ContainsFunc(subnets, func(p netip.Prefix) bool { return !covered(p.Masked(), allow) })
}

// CoversBridge says the clients are everyone on bridge, whose IPv4 subnets these are now.
func (in Ingress) CoversBridge(bridge string, subnets []netip.Prefix) bool {
	return in.HasWhole(bridge) || in.CoversAll(subnets)
}

// covered says by's networks, one or several together, hold all of p.
func covered(p netip.Prefix, by []netip.Prefix) bool {
	by = slices.DeleteFunc(slices.Clone(by), func(b netip.Prefix) bool { return !b.Overlaps(p) })
	if len(by) == 0 {
		return false
	}
	if slices.ContainsFunc(by, func(b netip.Prefix) bool { return b.Bits() <= p.Bits() }) {
		return true
	}
	half := p.Bits() + 1
	upper := p.Addr().As4()
	upper[p.Bits()/8] |= 0x80 >> (p.Bits() % 8)
	return covered(netip.PrefixFrom(p.Addr(), half), by) && covered(netip.PrefixFrom(netip.AddrFrom4(upper), half), by)
}

func (in Ingress) Validate() error {
	switch in.Kind {
	case IngressVPNClient, IngressGateway:
		if in != (Ingress{Kind: in.Kind}) {
			return errors.New("only a LAN slot has listener settings")
		}
		return nil
	case IngressProxy, IngressForward, IngressSmartDNS:
	default:
		return errors.New("unknown ingress")
	}
	if strings.Count(in.Interfaces, ",") >= 64 {
		return errors.New("at most 64 LAN bridges")
	}
	bridges, err := NormalizeBridges(in.BridgeList())
	if err != nil {
		return err
	}
	if bridges != in.Interfaces {
		return errors.New("LAN bridges must be sorted")
	}
	allow, err := in.AllowPrefixes()
	if err != nil {
		return err
	}
	if in.Kind == IngressSmartDNS {
		if err := in.validateWhole(); err != nil {
			return err
		}
		if (len(in.BridgeList())-len(in.WholeList()))*len(allow) > MaxSmartDNSAllowPairs {
			return fmt.Errorf("at most %d network and allowed-client combinations", MaxSmartDNSAllowPairs)
		}
		if in != (Ingress{Kind: IngressSmartDNS, Interfaces: in.Interfaces, Allow: in.Allow, Whole: in.Whole}) {
			return errors.New("Network routing takes only LAN bridges and allowed clients")
		}
		return nil
	}
	if in.Whole != "" {
		return errors.New("only Network routing has whole networks beside allowed clients")
	}
	if in.Port < 1024 {
		return errors.New("choose a port from 1024 to 65535")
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

func (in Ingress) validateWhole() error {
	if in.Whole == "" {
		return nil
	}
	if in.Allow == "" {
		return errors.New("with no allowed clients every network is whole")
	}
	whole, err := NormalizeBridges(in.WholeList())
	if err != nil {
		return err
	}
	if whole != in.Whole || slices.ContainsFunc(in.WholeList(), func(name string) bool { return !in.HasBridge(name) }) {
		return errors.New("whole networks must be sorted and among the LAN bridges")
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

var (
	ErrListenerBusy = errors.New("that LAN socket is already assigned to a slot")
	ErrBridgeBusy   = errors.New("a whole-network connection needs an exclusive LAN bridge")
	ErrAllowOverlap = errors.New("allowed clients overlap another connection on this network")
)

// SmartDNSRejectUDPPort stays closed on every bridge for redirected FakeIP UDP.
const SmartDNSRejectUDPPort uint16 = 53299

func SmartDNSPort(ordinal uint8) uint16       { return 53100 + uint16(ordinal) }
func SmartDNSTPROXYPort(ordinal uint8) uint16 { return 53200 + uint16(ordinal) }

func (a Allocation) conflictsWithListener(in Ingress) bool {
	return a.Ingress.OverlapsBridges(in) &&
		(in.Port == SmartDNSPort(a.Ordinal) || in.Port == SmartDNSTPROXYPort(a.Ordinal))
}

// AllocateSmartDNS keeps the client scope and both derived sockets through deletion
// acknowledgement. An edit keeps its ordinal and omits itself from taken. Whether a list has clients of a
// bridge another has whole depends on that bridge's subnets, so ClaimsWhole says it.
func AllocateSmartDNS(taken []Allocation, in Ingress, ordinal uint8) (Allocation, error) {
	if in.Kind != IngressSmartDNS {
		return Allocation{}, errors.New("expected Smart DNS")
	}
	if err := in.Validate(); err != nil {
		return Allocation{}, err
	}
	allow, _ := in.AllowPrefixes() // Validated above.
	var overlap bool
	for _, other := range taken {
		if other.IsSmartDNS() && other.Ingress.OverlapsBridges(in) {
			if len(allow) == 0 || other.Ingress.Allow == "" || share(in.Whole, other.Ingress.Whole) {
				return Allocation{}, ErrBridgeBusy
			}
			held, err := other.Ingress.AllowPrefixes()
			if err != nil {
				return Allocation{}, err
			}
			for _, p := range allow {
				overlap = overlap || slices.ContainsFunc(held, p.Overlaps)
			}
			// 0.0.0.0/0 is everyone, on any subnet.
			everyone := func(p netip.Prefix) bool { return p.Bits() == 0 }
			overlap = overlap || share(in.Whole, other.Ingress.Interfaces) && slices.ContainsFunc(held, everyone) ||
				share(in.Interfaces, other.Ingress.Whole) && slices.ContainsFunc(allow, everyone)
		}
		if other.IsListener() && other.Ingress.Port == SmartDNSRejectUDPPort {
			return Allocation{}, ErrListenerBusy
		}
	}
	// A whole-network conflict takes precedence regardless of map order.
	if overlap {
		return Allocation{}, ErrAllowOverlap
	}
	return allocateLAN(in, taken, ordinal)
}

// ClaimsWhole says one of in and other lists clients of subnets, those of a bridge the other has whole.
func (in Ingress) ClaimsWhole(other Ingress, bridge string, subnets []netip.Prefix) bool {
	claims := func(list, whole Ingress) bool {
		if !whole.HasWhole(bridge) || !list.HasBridge(bridge) {
			return false
		}
		allow, err := list.AllowPrefixes()
		return err != nil || slices.ContainsFunc(allow, func(p netip.Prefix) bool { return slices.ContainsFunc(subnets, p.Overlaps) })
	}
	return claims(in, other) || claims(other, in)
}

// reservedListenerPort reports ports owned by Sidegate's loopback core inbounds,
// WireGuard tunnels, or Smart DNS UDP reject target. Checking in AllocateListener
// rather than Validate keeps any pre-existing migrated allocation decodable.
func reservedListenerPort(in Ingress) bool {
	if in.Port == SmartDNSRejectUDPPort {
		return true
	}
	if in.Port >= 12341 && in.Port <= HostTPROXYPort {
		return true
	}
	if (in.Kind == IngressProxy || in.Network != "tcp") && in.Port >= 51831 && in.Port <= 51830+MaxSlots {
		return true
	}
	return false
}

// AllocateListener reserves the socket through the deletion acknowledgement.
// An edit passes every allocation except its own and keeps its ordinal.
func AllocateListener(in Ingress, taken []Allocation, ordinal uint8) (Allocation, error) {
	a := Allocation{Ingress: in}
	if !a.IsListener() {
		return Allocation{}, errors.New("expected a LAN listener")
	}
	if err := in.Validate(); err != nil {
		return Allocation{}, err
	}
	if reservedListenerPort(in) {
		return Allocation{}, ErrListenerBusy
	}
	for _, other := range taken {
		if other.IsSmartDNS() && other.conflictsWithListener(in) {
			return Allocation{}, ErrListenerBusy
		}
		if !other.IsListener() {
			continue
		}
		b := other.Ingress
		if b.OverlapsBridges(in) && b.Port == in.Port && (in.Kind == IngressProxy || b.Kind == IngressProxy || in.Network == b.Network || in.Network == "tcp,udp" || b.Network == "tcp,udp") {
			return Allocation{}, ErrListenerBusy
		}
	}
	return allocateLAN(in, taken, ordinal)
}

func allocateLAN(in Ingress, taken []Allocation, ordinal uint8) (Allocation, error) {
	for i := uint8(FirstListenerOrdinal); i <= LastListenerOrdinal; i++ {
		if (ordinal != 0 && ordinal != i) || slices.ContainsFunc(taken, func(b Allocation) bool { return b.Ordinal == i }) {
			continue
		}
		a := Allocation{Ordinal: i, Ingress: in}
		if !a.IsSmartDNS() {
			return a, nil
		}
		if slices.ContainsFunc(taken, func(b Allocation) bool {
			return b.IsListener() && a.conflictsWithListener(b.Ingress)
		}) {
			if ordinal != 0 {
				return Allocation{}, ErrListenerBusy
			}
			continue
		}
		a.DNSPort = SmartDNSPort(i)
		a.TPROXYPort = SmartDNSTPROXYPort(i)
		return a, nil
	}
	return Allocation{}, ErrNoAllocation
}
