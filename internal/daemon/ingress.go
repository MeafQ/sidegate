package daemon

import (
	"cmp"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"sidegate/internal/domain"
	"sidegate/internal/hostcap"
	gateway "sidegate/internal/runtime"
)

// HostView describes the gateway even when none of its own services use a slot.
type HostView struct {
	Hostname     string          `json:"hostname"`
	Available    HostScopeDTO    `json:"available"`
	OSStatus     string          `json:"osStatus"`
	Interfaces   []LANView       `json:"interfaces"`
	Capabilities CapabilitiesDTO `json:"capabilities"`
}

// FeatureCapabilityDTO reports whether one connection kind's host prerequisites are available.
type FeatureCapabilityDTO struct {
	Supported     bool     `json:"supported"`
	Indeterminate bool     `json:"indeterminate,omitempty"`
	Missing       []string `json:"missing,omitempty"`
}

// CapabilitiesDTO reports the console's probed kernel and netfilter support per connection kind.
type CapabilitiesDTO struct {
	Kernel          string               `json:"kernel,omitempty"`
	IPTablesBackend string               `json:"iptablesBackend,omitempty"`
	Base            FeatureCapabilityDTO `json:"base"`
	PolicyRouting   FeatureCapabilityDTO `json:"policyRouting"`
	Network         FeatureCapabilityDTO `json:"network"`
	VPNClient       FeatureCapabilityDTO `json:"vpnClient"`
	Gateway         FeatureCapabilityDTO `json:"gateway"`
}

func capabilitiesDTO(r hostcap.Report) CapabilitiesDTO {
	feature := func(f hostcap.Feature) FeatureCapabilityDTO {
		return FeatureCapabilityDTO{Supported: f.Supported, Indeterminate: f.Indeterminate, Missing: slices.Clone(f.Missing)}
	}
	return CapabilitiesDTO{
		Kernel:          r.Kernel,
		IPTablesBackend: r.IPTablesBackend,
		Base:            feature(r.Base),
		PolicyRouting:   feature(r.PolicyRouting),
		Network:         feature(r.Network),
		VPNClient:       feature(r.VPNClient),
		Gateway:         feature(r.Gateway),
	}
}

type LANView struct {
	Name        string `json:"name"`
	Address     string `json:"address"`
	Prefix      string `json:"prefix"`
	IPv6        bool   `json:"ipv6"`
	Network     string `json:"network,omitempty"`
	LocalDomain string `json:"localDomain,omitempty"`
	// ExternalDNS is what DHCP hands out as DNS besides the bridge's own addresses, comma-separated so views compare.
	ExternalDNS string `json:"-"`
}

// dnsmasqBridgeName extracts UniFi's fallback network label from a generated
// fragment name such as "dhcp.dhcpServers-net_Default_br10_10-0-10-0-24.conf".
func dnsmasqBridgeName(base string) (bridge, network string, ok bool) {
	rest, ok := strings.CutPrefix(base, "dhcp.dhcpServers-net_")
	if !ok {
		return "", "", false
	}
	rest = strings.TrimSuffix(rest, ".conf")
	parts := strings.Split(rest, "_")
	for i := len(parts) - 1; i >= 1; i-- {
		if domain.LANBridge(parts[i]) {
			name := strings.TrimSpace(strings.Join(parts[:i], " "))
			if name != "" {
				return parts[i], name, true
			}
			break
		}
	}
	return "", "", false
}

// UniFi's per-bridge metadata is optional. A missing or unreadable dnsmasq
// fragment must never hide an interface.
func dnsmasqMeta(dir string) (domains, networks map[string]string, servers map[string][]netip.Addr) {
	domains, networks, servers = map[string]string{}, map[string]string{}, map[string][]netip.Addr{}
	files, _ := filepath.Glob(filepath.Join(dir, "*.conf"))
	for _, path := range files {
		named, network, ok := dnsmasqBridgeName(filepath.Base(path))
		if ok {
			networks[named] = network
		}
		body, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		var served string
		var tags, options []string
		for line := range strings.Lines(string(body)) {
			line, _, _ = strings.Cut(line, "#")
			key, value, _ := strings.Cut(strings.TrimSpace(line), "=")
			switch key {
			case "domain":
				name, bridge, _ := strings.Cut(value, ",")
				name, bridge = strings.TrimSpace(name), strings.TrimSpace(bridge)
				if name != "" && domain.LANBridge(bridge) {
					domains[bridge] = name
				}
			case "interface":
				if domain.LANBridge(value) {
					served = value
				}
			case "dhcp-range":
				for word := range strings.SplitSeq(value, ",") {
					if tag, ok := strings.CutPrefix(strings.TrimSpace(word), "set:"); ok {
						tags = append(tags, tag)
					}
				}
			case "dhcp-option":
				options = append(options, value)
			}
		}
		if served = cmp.Or(served, named); served == "" {
			continue
		}
		for _, option := range options {
			servers[served] = append(servers[served], dhcpDNS(option, tags)...)
		}
	}
	return domains, networks, servers
}

// dhcpDNS reads the IPv4 DNS servers a dhcp-option hands to a whole network, whose ranges set tags. An option with any
// other tag is for some hosts only. dnsmasq sends its own address for 0.0.0.0.
func dhcpDNS(option string, tags []string) []netip.Addr {
	words := strings.Split(option, ",")
	for i, word := range words {
		words[i] = strings.TrimSpace(word)
	}
	for strings.HasPrefix(words[0], "tag:") {
		if len(words) == 1 || !slices.Contains(tags, words[0][len("tag:"):]) {
			return nil
		}
		words = words[1:]
	}
	if words[0] != "option:dns-server" && words[0] != "6" {
		return nil
	}
	var out []netip.Addr
	for _, word := range words[1:] {
		if ip, err := netip.ParseAddr(word); err == nil && ip.Is4() && !ip.IsUnspecified() {
			out = append(out, ip)
		}
	}
	return out
}

// externalDNS drops a bridge's own addresses from the DNS servers its DHCP hands out.
func externalDNS(servers []netip.Addr, bridge []LANView) string {
	var out []string
	for _, ip := range servers {
		address := ip.String()
		if !slices.Contains(out, address) && !slices.ContainsFunc(bridge, func(lan LANView) bool { return lan.Address == address }) {
			out = append(out, address)
		}
	}
	return strings.Join(out, ",")
}

func bridgeLAN(name, suffix string, addresses []net.Addr) []LANView {
	var out []LANView
	var ipv6 bool
	for _, address := range addresses {
		p, err := netip.ParsePrefix(address.String())
		if err != nil || !p.Addr().IsGlobalUnicast() {
			continue
		}
		if p.Addr().Is6() && !p.Addr().Is4In6() {
			ipv6 = true
		}
		if p.Addr().Is4() {
			out = append(out, LANView{Name: name, Address: p.Addr().String(), Prefix: p.Masked().String(), LocalDomain: suffix})
		}
	}
	for i := range out {
		out[i].IPv6 = ipv6
	}
	return out
}

// Preserve the whole selection, including a binding with no addresses for
// each missing bridge. Several IPv4 addresses can share a network prefix.
func bridgeBindings(lans []LANView, bridges []string) []gateway.BridgeBinding {
	names := slices.Clone(bridges)
	slices.Sort(names)
	names = slices.Compact(names)
	out := make([]gateway.BridgeBinding, len(names))
	for i, name := range names {
		b := &out[i]
		b.Bridge = name
		for _, lan := range lans {
			if lan.Name != name {
				continue
			}
			ip, err := netip.ParseAddr(lan.Address)
			if err != nil || !ip.Is4() || !ip.IsGlobalUnicast() {
				continue
			}
			b.Addresses = append(b.Addresses, ip)
			if prefix, err := netip.ParsePrefix(lan.Prefix); err == nil && prefix.Addr().Is4() {
				b.Prefixes = append(b.Prefixes, prefix)
			}
			b.IPv6 = b.IPv6 || lan.IPv6
			if lan.LocalDomain != "" {
				b.LocalDomain = lan.LocalDomain
			}
		}
		b.Normalize()
	}
	return out
}

func (c *controller) updateLAN(lans []LANView) {
	if slices.Equal(c.lans, lans) {
		return
	}
	for _, row := range c.state.slots {
		a := row.Slot.Allocation
		if !a.IsListener() && !a.IsSmartDNS() {
			continue
		}
		names := a.Ingress.BridgeList()
		if !slices.EqualFunc(bridgeBindings(c.lans, names), bridgeBindings(lans, names), gateway.BridgeBinding.Equal) {
			c.asked = gateway.Identity{}
			break
		}
	}
	c.lans = lans
	c.publish(c.now())
}

func discoverLAN() ([]LANView, error) {
	interfaces, err := net.Interfaces()
	if err != nil {
		return nil, err
	}
	domains, networks, servers := dnsmasqMeta("/run/dnsmasq.dhcp.conf.d")
	out := []LANView{}
	for _, nic := range interfaces {
		if !domain.LANBridge(nic.Name) || nic.Flags&net.FlagUp == 0 {
			continue
		}
		addresses, err := nic.Addrs()
		if err != nil {
			return nil, err
		}
		rows := bridgeLAN(nic.Name, domains[nic.Name], addresses)
		external := externalDNS(servers[nic.Name], rows)
		for i := range rows {
			rows[i].Network, rows[i].ExternalDNS = networks[nic.Name], external
		}
		out = append(out, rows...)
	}
	slices.SortFunc(out, func(a, b LANView) int {
		if a.Name != b.Name {
			return strings.Compare(a.Name, b.Name)
		}
		return strings.Compare(a.Address, b.Address)
	})
	return slices.Compact(out), nil
}

const lanInspectEvery = 5 * time.Second

// Interface discovery does not depend on systemd or the UniFi API.
func watchLAN(ctx context.Context, reads chan []LANView, discover func() ([]LANView, error)) error {
	tick := time.NewTicker(lanInspectEvery)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-tick.C:
			if lans, err := discover(); err == nil {
				replace(reads, lans)
			}
		}
	}
}

func (v View) gatewayEnabled() bool {
	return slices.ContainsFunc(v.Slots, func(s SlotView) bool { return s.ID == hostSlotID })
}

// IngressDTO is the public configuration. The credential is accepted only in
// the write DTO below and never returned in a view or an idempotency receipt.
type IngressDTO struct {
	Kind       string        `json:"kind"`
	Scope      *HostScopeDTO `json:"scope,omitempty"`
	Interfaces []string      `json:"interfaces,omitempty"`
	Port       uint16        `json:"port,omitempty"`
	Allow      *[]string     `json:"allow,omitempty"`
	Whole      []string      `json:"whole,omitempty"`
	Username   *string       `json:"username,omitempty"`
	UDP        *bool         `json:"udp,omitempty"`
	Target     string        `json:"target,omitempty"`
	TargetPort uint16        `json:"targetPort,omitempty"`
	Network    string        `json:"network,omitempty"`
}

func ingressView(row slotRow) IngressDTO {
	a := row.Slot.Allocation
	in := a.Ingress
	view := IngressDTO{Kind: in.Kind.String()}
	if a.IsHost() {
		view.Scope = ptrTo(HostScopeDTO(row.Scope))
	}
	if !a.IsListener() && !a.IsSmartDNS() {
		return view
	}
	allow := []string{}
	if in.Allow != "" {
		allow = strings.Split(in.Allow, ",")
	}
	view.Interfaces, view.Allow = in.BridgeList(), &allow
	if a.IsSmartDNS() {
		view.Whole = in.WholeList()
		return view
	}
	view.Port = in.Port
	if in.Kind == domain.IngressProxy {
		view.Username, view.UDP = &in.Username, &in.UDP
	} else {
		view.Target, view.TargetPort, view.Network = in.Target, in.TargetPort, in.Network
	}
	return view
}

type ingressInput struct {
	IngressDTO
	Password *string `json:"password,omitempty"`
}

type ingressChange struct {
	config   domain.Ingress
	password domain.Secret
}

func (ch ingressChange) digest() string {
	data, _ := json.Marshal(ch.config)
	return fmt.Sprintf("%s:%x", data, sha256.Sum256([]byte(ch.password.Reveal())))
}

func (dto ingressInput) change(editing bool) (ingressChange, *Answer) {
	var ch ingressChange
	in := &ch.config
	if dto.Scope != nil || dto.Whole != nil && dto.Kind != "smartDns" {
		return ch, malformed()
	}
	switch dto.Kind {
	case "vpnClient":
		if editing || dto.Interfaces != nil || dto.Port != 0 || dto.Allow != nil || dto.Username != nil ||
			dto.Password != nil || dto.UDP != nil || dto.Target != "" || dto.TargetPort != 0 || dto.Network != "" {
			return ch, malformed()
		}
		return ch, nil
	case "smartDns":
		if dto.Port != 0 || dto.Username != nil || dto.Password != nil || dto.UDP != nil || dto.Target != "" || dto.TargetPort != 0 || dto.Network != "" {
			return ch, malformed()
		}
		in.Kind = domain.IngressSmartDNS
	case "proxy":
		if dto.Username == nil || dto.UDP == nil || dto.Target != "" || dto.TargetPort != 0 || dto.Network != "" {
			return ch, malformed()
		}
		in.Kind, in.Username, in.UDP = domain.IngressProxy, *dto.Username, *dto.UDP
		if dto.Password != nil {
			if len(*dto.Password) == 0 || len(*dto.Password) > 255 || in.Username == "" {
				return ch, invalid(RefusedMalformed, "Use a username and a password of 1 to 255 bytes.")
			}
			ch.password = domain.NewSecret(*dto.Password)
		}
	case "forward":
		if dto.Username != nil || dto.Password != nil || dto.UDP != nil {
			return ch, malformed()
		}
		in.Kind, in.Network, in.Target, in.TargetPort = domain.IngressForward, dto.Network, dto.Target, dto.TargetPort
	default:
		return ch, malformed()
	}
	if dto.Allow == nil || dto.Interfaces == nil {
		return ch, malformed()
	}
	bridges, err := domain.NormalizeBridges(dto.Interfaces)
	if err != nil {
		return ch, invalid(RefusedMalformed, sentence(err))
	}
	allow := slices.Clone(*dto.Allow)
	for i, item := range allow {
		if item == "" || strings.Contains(item, ",") {
			return ch, invalid(RefusedMalformed, "Each allowed client must be an IPv4 address or network prefix.")
		}
		if addr, err := netip.ParseAddr(item); err == nil && addr.Is4() {
			allow[i] = netip.PrefixFrom(addr, 32).String()
		}
	}
	slices.Sort(allow)
	in.Interfaces, in.Port, in.Allow = bridges, dto.Port, strings.Join(slices.Compact(allow), ",")
	if len(dto.Whole) != 0 {
		if in.Whole, err = domain.NormalizeBridges(dto.Whole); err != nil {
			return ch, invalid(RefusedMalformed, sentence(err))
		}
		for _, name := range in.WholeList() {
			if !in.HasBridge(name) {
				return ch, invalid(RefusedMalformed, "Each whole network must be one of the connection's.")
			}
		}
		if in.Allow == "" {
			in.Whole = ""
		}
	}
	return ch, nil
}

// prepareLAN holds a socket through removal and changes its password in
// the same transaction as the allocation that refers to it.
func (c *controller) prepareLAN(s *stage, id domain.SlotID, previous domain.Allocation, ch ingressChange) (domain.Allocation, error) {
	if ch.config.Kind == domain.IngressSmartDNS {
		return c.prepareSmartDNS(id, previous, ch)
	}
	in := ch.config
	old := previous.Ingress
	if !ch.password.IsZero() {
		in.Password = domain.SecretRef("proxy/" + rand.Text())
	} else if in.Username != "" && in.Username == old.Username {
		in.Password = old.Password
	}
	a, err := domain.AllocateListener(in, c.takenLAN(id), previous.Ordinal)
	if err := c.checkLAN(old, in, err); err != nil {
		return a, err
	}
	if in.Password != old.Password {
		if old.Password != "" {
			s.tx.DeletedSecrets = append(s.tx.DeletedSecrets, old.Password)
		}
		if in.Password != "" {
			s.tx.Secrets = map[domain.SecretRef]domain.Secret{in.Password: ch.password}
		}
		s.then(func() {
			delete(c.state.secrets, old.Password)
			if in.Password != "" {
				c.state.secrets[in.Password] = ch.password
			}
		})
	}
	return a, nil
}

func (c *controller) prepareSmartDNS(id domain.SlotID, previous domain.Allocation, ch ingressChange) (domain.Allocation, error) {
	taken := c.takenLAN(id)
	a, err := domain.AllocateSmartDNS(taken, ch.config, previous.Ordinal)
	if err == nil {
		err = c.checkWhole(taken, ch.config)
	}
	return a, c.checkLAN(previous.Ingress, ch.config, err)
}

// checkWhole refuses clients of a subnet of a bridge someone else has whole. A write alone is held to it:
// UniFi can renumber a bridge under two connections already made, and then each listed client stays with
// the one that lists it.
func (c *controller) checkWhole(taken []domain.Allocation, in domain.Ingress) error {
	for _, b := range bridgeBindings(c.lans, in.BridgeList()) {
		if slices.ContainsFunc(taken, func(a domain.Allocation) bool {
			return a.IsSmartDNS() && in.ClaimsWhole(a.Ingress, b.Bridge, b.Prefixes)
		}) {
			return domain.ErrAllowOverlap
		}
	}
	return nil
}

func (c *controller) takenLAN(id domain.SlotID) []domain.Allocation {
	taken := make([]domain.Allocation, 0, len(c.state.slots))
	for other, row := range c.state.slots {
		if other != id {
			taken = append(taken, row.Slot.Allocation)
		}
	}
	return taken
}

func (c *controller) checkLAN(old, in domain.Ingress, err error) error {
	switch {
	case errors.Is(err, domain.ErrAllowOverlap):
		return refuse(KindConflict, RefusedAllowOverlap, sentence(domain.ErrAllowOverlap))
	case errors.Is(err, domain.ErrBridgeBusy):
		return refuse(KindConflict, RefusedBridgeBusy, sentence(domain.ErrBridgeBusy))
	case errors.Is(err, domain.ErrListenerBusy):
		return refuse(KindConflict, RefusedPortBusy, "That LAN port is already assigned or reserved.")
	case errors.Is(err, domain.ErrNoAllocation):
		return refuse(KindCapacity, RefusedSlotsFull, "All LAN listener slots are taken.")
	case err != nil:
		return refuse(KindValidation, RefusedMalformed, err.Error())
	}
	for _, b := range bridgeBindings(c.lans, in.BridgeList()) {
		if !old.HasBridge(b.Bridge) && len(b.Addresses) == 0 {
			return refuse(KindConflict, RefusedInterfaceDown, "That LAN network is no longer available.")
		}
	}
	return nil
}

type ListenerBridgeDTO struct {
	Bridge    string   `json:"bridge"`
	Addresses []string `json:"addresses"`
	Ready     bool     `json:"ready"`
	ErrorCode string   `json:"errorCode,omitempty"`
}

func bridgeAddresses(addresses []netip.Addr) []string {
	out := make([]string, len(addresses))
	for i, ip := range addresses {
		out[i] = ip.String()
	}
	return out
}

func (c *controller) listenerView(names []string, report gateway.SlotReport) []ListenerBridgeDTO {
	out := make([]ListenerBridgeDTO, len(names))
	if len(report.ListenerBridges) == 0 {
		for i, b := range bridgeBindings(c.lans, names) {
			out[i] = ListenerBridgeDTO{Bridge: b.Bridge, Addresses: bridgeAddresses(b.Addresses), ErrorCode: report.ErrorCode}
		}
		return out
	}
	for i, b := range report.ListenerBridges {
		out[i] = ListenerBridgeDTO{Bridge: b.Bridge, Addresses: bridgeAddresses(b.Addresses), Ready: b.Ready, ErrorCode: b.ErrorCode}
	}
	return out
}

func listenerChanged(old, next gateway.SlotReport) bool {
	return !slices.EqualFunc(old.ListenerBridges, next.ListenerBridges, func(a, b gateway.ListenerBridgeStatus) bool {
		return a.Bridge == b.Bridge && slices.Equal(a.Addresses, b.Addresses) && a.Ready == b.Ready && a.ErrorCode == b.ErrorCode
	})
}

// The runtime reports bridge rows in selection order. A report for a
// previous selection cannot land a move on the new one.
func (row slotRow) acceptsReport(s gateway.SlotReport) bool {
	a := row.Slot.Allocation
	if s.Intent < row.ingressSince {
		return false
	}
	if s.SmartDNS != nil {
		return a.IsSmartDNS() && slices.EqualFunc(a.Ingress.BridgeList(), s.SmartDNS.Bridges,
			func(name string, b gateway.SmartDNSBridgeStatus) bool { return name == b.Bridge })
	}
	if len(s.ListenerBridges) != 0 {
		return a.IsListener() && slices.EqualFunc(a.Ingress.BridgeList(), s.ListenerBridges,
			func(name string, b gateway.ListenerBridgeStatus) bool { return name == b.Bridge })
	}
	return !a.IsSmartDNS() || s.Phase == gateway.Closed
}

func (row slotRow) ingressApplying(report gateway.SlotReport) bool {
	a := row.Slot.Allocation
	return (a.IsListener() || a.IsSmartDNS()) && (report.Slot == "" || !row.acceptsReport(report))
}

// Bridge readback can change without a landing or any other durable write.
func (c *controller) lanChanged(next gateway.Report) bool {
	for _, s := range next.Slots {
		a := c.state.slots[s.Slot].Slot.Allocation
		if !a.IsListener() && !a.IsSmartDNS() {
			continue
		}
		old := c.reportOf(s.Slot)
		row := c.state.slots[s.Slot]
		if row.ingressApplying(old) != row.ingressApplying(s) || old.Phase != s.Phase || old.ErrorCode != s.ErrorCode || old.NetworkEstablished != s.NetworkEstablished ||
			listenerChanged(old, s) || smartDNSChanged(old, s) {
			return true
		}
	}
	for _, old := range c.last.Slots {
		if a := c.state.slots[old.Slot].Slot.Allocation; (a.IsSmartDNS() || a.IsListener()) &&
			!slices.ContainsFunc(next.Slots, func(s gateway.SlotReport) bool { return s.Slot == old.Slot }) {
			return true
		}
	}
	return false
}
