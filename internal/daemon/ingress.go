package daemon

import (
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
	gateway "sidegate/internal/runtime"
)

// HostView describes the gateway even when none of its own services use a slot.
type HostView struct {
	Hostname   string       `json:"hostname"`
	Available  HostScopeDTO `json:"available"`
	OSStatus   string       `json:"osStatus"`
	Interfaces []LANView    `json:"interfaces"`
}

type LANView struct {
	Name        string `json:"name"`
	Address     string `json:"address"`
	Prefix      string `json:"prefix"`
	IPv6        bool   `json:"ipv6"`
	Network     string `json:"network,omitempty"`
	LocalDomain string `json:"localDomain,omitempty"`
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
func dnsmasqMeta(dir string) (domains, networks map[string]string) {
	domains, networks = map[string]string{}, map[string]string{}
	files, _ := filepath.Glob(filepath.Join(dir, "*.conf"))
	for _, path := range files {
		if bridge, network, ok := dnsmasqBridgeName(filepath.Base(path)); ok {
			networks[bridge] = network
		}
		body, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		for line := range strings.Lines(string(body)) {
			value, ok := strings.CutPrefix(strings.TrimSpace(line), "domain=")
			if !ok {
				continue
			}
			name, bridge, _ := strings.Cut(value, ",")
			if name != "" && domain.LANBridge(bridge) {
				domains[bridge] = name
			}
		}
	}
	return domains, networks
}

func localDomains(dir string) map[string]string {
	domains, _ := dnsmasqMeta(dir)
	return domains
}

func bridgeLAN(name, suffix string, addresses []net.Addr) []LANView {
	var out []LANView
	var ipv6 bool
	for _, address := range addresses {
		p, err := netip.ParsePrefix(address.String())
		if err != nil || !p.Addr().IsGlobalUnicast() {
			continue
		}
		if p.Addr().Is6() && !p.Addr().IsLinkLocalUnicast() {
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

func bridgeLANView(lans []LANView, name string) LANView {
	for _, lan := range lans {
		if lan.Name == name {
			return lan
		}
	}
	return LANView{}
}

func (c *controller) updateLAN(lans []LANView) {
	if slices.Equal(c.lans, lans) {
		return
	}
	// Plan.Identity compares allocations and routes, but the local suffix
	// comes from dnsmasq and can change independently of both.
	for _, row := range c.state.slots {
		a := row.Slot.Allocation
		if a.IsSmartDNS() && bridgeLANView(c.lans, a.Ingress.Interface).LocalDomain != bridgeLANView(lans, a.Ingress.Interface).LocalDomain {
			c.asked = gateway.Identity{}
			break
		}
	}
	c.lans = lans
	c.publish(c.now())
}

func discoverLAN() []LANView {
	domains, networks := dnsmasqMeta("/run/dnsmasq.dhcp.conf.d")
	out := []LANView{}
	interfaces, _ := net.Interfaces()
	for _, nic := range interfaces {
		if !domain.LANBridge(nic.Name) || nic.Flags&net.FlagUp == 0 {
			continue
		}
		addresses, _ := nic.Addrs()
		rows := bridgeLAN(nic.Name, domains[nic.Name], addresses)
		for i := range rows {
			rows[i].Network = networks[nic.Name]
		}
		out = append(out, rows...)
	}
	slices.SortFunc(out, func(a, b LANView) int {
		if a.Name != b.Name {
			return strings.Compare(a.Name, b.Name)
		}
		return strings.Compare(a.Address, b.Address)
	})
	return slices.Compact(out)
}

// Interface discovery does not depend on systemd or the UniFi API.
func watchLAN(ctx context.Context, reads chan []LANView) error {
	tick := time.NewTicker(hostInspectEvery)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-tick.C:
			replace(reads, discoverLAN())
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
	Interface  string        `json:"interface,omitempty"`
	Address    string        `json:"address,omitempty"`
	Port       uint16        `json:"port,omitempty"`
	Allow      *[]string     `json:"allow,omitempty"`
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
	view.Interface, view.Address, view.Allow = in.Interface, in.Address.String(), &allow
	if a.IsSmartDNS() {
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
	if dto.Scope != nil {
		return ch, malformed()
	}
	switch dto.Kind {
	case "vpnClient":
		if editing || dto != (ingressInput{IngressDTO: IngressDTO{Kind: "vpnClient"}}) {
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
	if dto.Allow == nil {
		return ch, malformed()
	}
	allow := slices.Clone(*dto.Allow)
	for _, item := range allow {
		if item == "" || strings.Contains(item, ",") {
			return ch, invalid(RefusedMalformed, "Each allowed network must be an IPv4 prefix.")
		}
	}
	slices.Sort(allow)
	in.Interface, in.Port, in.Allow = dto.Interface, dto.Port, strings.Join(slices.Compact(allow), ",")
	in.Address, _ = netip.ParseAddr(dto.Address)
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
	a, err := domain.AllocateSmartDNS(c.takenLAN(id), ch.config, previous.Ordinal)
	return a, c.checkLAN(previous.Ingress, ch.config, err)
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
	case errors.Is(err, domain.ErrBridgeBusy):
		return refuse(KindConflict, RefusedBridgeBusy, "That LAN bridge already has a Network routing slot.")
	case errors.Is(err, domain.ErrListenerBusy):
		return refuse(KindConflict, RefusedPortBusy, "That LAN port is already assigned or reserved.")
	case errors.Is(err, domain.ErrNoAllocation):
		return refuse(KindCapacity, RefusedSlotsFull, "All LAN listener slots are taken.")
	case err != nil:
		return refuse(KindValidation, RefusedMalformed, err.Error())
	}
	if (old.Interface != in.Interface || old.Address != in.Address) && !slices.ContainsFunc(c.lans, func(l LANView) bool { return l.Name == in.Interface && l.Address == in.Address.String() }) {
		return refuse(KindConflict, RefusedInterfaceDown, "That LAN address is no longer available.")
	}
	return nil
}
