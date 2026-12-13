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
	"slices"
	"strings"
	"time"

	"sidegate/internal/domain"
)

// HostView describes the gateway even when none of its own services use a slot.
type HostView struct {
	Hostname   string       `json:"hostname"`
	Available  HostScopeDTO `json:"available"`
	OSStatus   string       `json:"osStatus"`
	Interfaces []LANView    `json:"interfaces"`
}

type LANView struct {
	Name    string `json:"name"`
	Address string `json:"address"`
	Prefix  string `json:"prefix"`
}

func discoverLAN() []LANView {
	out := []LANView{}
	interfaces, _ := net.Interfaces()
	for _, nic := range interfaces {
		if !domain.LANBridge(nic.Name) || nic.Flags&net.FlagUp == 0 {
			continue
		}
		addresses, _ := nic.Addrs()
		for _, address := range addresses {
			p, err := netip.ParsePrefix(address.String())
			if err != nil || !p.Addr().Is4() || !p.Addr().IsGlobalUnicast() {
				continue
			}
			out = append(out, LANView{nic.Name, p.Addr().String(), p.Masked().String()})
		}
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
	if !a.IsListener() {
		return view
	}
	allow := []string{}
	if in.Allow != "" {
		allow = strings.Split(in.Allow, ",")
	}
	view.Interface, view.Address, view.Port, view.Allow = in.Interface, in.Address.String(), in.Port, &allow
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

// prepareListener holds a port through removal and changes its password in
// the same transaction as the allocation that refers to it.
func (c *controller) prepareListener(s *stage, id domain.SlotID, previous domain.Allocation, ch ingressChange) (domain.Allocation, error) {
	in := ch.config
	old := previous.Ingress
	if !ch.password.IsZero() {
		in.Password = domain.SecretRef("proxy/" + rand.Text())
	} else if in.Username != "" && in.Username == old.Username {
		in.Password = old.Password
	}
	taken := make([]domain.Allocation, 0, len(c.state.slots))
	for other, row := range c.state.slots {
		if other != id {
			taken = append(taken, row.Slot.Allocation)
		}
	}
	a, err := domain.AllocateListener(in, taken, previous.Ordinal)
	switch {
	case errors.Is(err, domain.ErrListenerBusy):
		return a, refuse(KindConflict, RefusedPortBusy, "Another slot already uses that LAN port.")
	case errors.Is(err, domain.ErrNoAllocation):
		return a, refuse(KindCapacity, RefusedSlotsFull, "All LAN listener slots are taken.")
	case err != nil:
		return a, refuse(KindValidation, RefusedMalformed, err.Error())
	}
	if (old.Interface != in.Interface || old.Address != in.Address) && !slices.ContainsFunc(c.lans, func(l LANView) bool { return l.Name == in.Interface && l.Address == in.Address.String() }) {
		return a, refuse(KindConflict, RefusedInterfaceDown, "That LAN address is no longer available.")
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
