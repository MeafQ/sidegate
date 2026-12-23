package daemon

import (
	"slices"
	"strings"

	"sidegate/internal/domain"
	gateway "sidegate/internal/runtime"
)

func smartDNSChanged(old, s gateway.SlotReport) bool {
	return (old.SmartDNS == nil) != (s.SmartDNS == nil) ||
		s.SmartDNS != nil && !old.SmartDNS.Equal(*s.SmartDNS)
}

type SmartDNSDTO struct {
	DNSEnabled       bool                `json:"dnsEnabled"`
	IPEnabled        bool                `json:"ipEnabled"`
	DNSReady         bool                `json:"dnsReady"`
	ProxyReady       bool                `json:"proxyReady"`
	IPv6Bridge       bool                `json:"ipv6Bridge"`
	IPv6NAT          bool                `json:"ipv6Nat"`
	IPv6Redirect     bool                `json:"ipv6Redirect"`
	IPv6Blocked      bool                `json:"ipv6Blocked"`
	ContentFiltering bool                `json:"contentFiltering"`
	Bridges          []SmartDNSBridgeDTO `json:"bridges"`
}

type SmartDNSBridgeDTO struct {
	Bridge           string   `json:"bridge"`
	Addresses        []string `json:"addresses"`
	DNSReady         bool     `json:"dnsReady"`
	ProxyReady       bool     `json:"proxyReady"`
	IPv6Bridge       bool     `json:"ipv6Bridge"`
	IPv6NAT          bool     `json:"ipv6Nat"`
	IPv6Redirect     bool     `json:"ipv6Redirect"`
	IPv6Blocked      bool     `json:"ipv6Blocked"`
	ContentFiltering bool     `json:"contentFiltering"`
	ExternalDNS      []string `json:"externalDns,omitempty"`
	ErrorCode        string   `json:"errorCode,omitempty"`
}

func (c *controller) smartDNSView(row slotRow, routes map[domain.RouteID]domain.Route, status *gateway.SmartDNSStatus) *SmartDNSDTO {
	v := &SmartDNSDTO{}
	// Use the configured Exit even while the last report describes an older policy.
	exit := row.Slot.Intent.Exit()
	if id, ok := exit.Route(); ok {
		v.DNSEnabled, v.IPEnabled = routes[id].SmartDNSKinds(c.state.slices)
	} else {
		v.IPEnabled = !exit.Direct()
	}
	if status == nil {
		for _, b := range bridgeBindings(c.lans, row.Slot.Allocation.Ingress.BridgeList()) {
			v.Bridges = append(v.Bridges, SmartDNSBridgeDTO{Bridge: b.Bridge, Addresses: bridgeAddresses(b.Addresses), IPv6Bridge: b.IPv6})
		}
	} else {
		v.DNSReady, v.ProxyReady, v.IPv6NAT = status.DNSReady, status.ProxyReady, status.IPv6NAT
		for _, b := range status.Bridges {
			bridge := SmartDNSBridgeDTO{Bridge: b.Bridge, Addresses: bridgeAddresses(b.Addresses),
				DNSReady: b.DNSReady, ProxyReady: b.ProxyReady, ErrorCode: b.ErrorCode,
				IPv6Bridge: b.IPv6Bridge, IPv6NAT: b.IPv6NAT, IPv6Blocked: b.IPv6Blocked}
			if v.DNSEnabled {
				bridge.IPv6Redirect, bridge.ContentFiltering = b.IPv6Redirect, b.ContentFiltering
			}
			v.Bridges = append(v.Bridges, bridge)
		}
	}
	allRedirect := true
	for i, b := range v.Bridges {
		if at := slices.IndexFunc(c.lans, func(lan LANView) bool { return lan.Name == b.Bridge }); at >= 0 && c.lans[at].ExternalDNS != "" {
			v.Bridges[i].ExternalDNS = strings.Split(c.lans[at].ExternalDNS, ",")
		}
		if b.IPv6Bridge {
			v.IPv6Bridge = true
			allRedirect = allRedirect && b.IPv6Redirect
		}
		v.IPv6Blocked = v.IPv6Blocked || b.IPv6Blocked
		v.ContentFiltering = v.ContentFiltering || b.ContentFiltering
	}
	v.IPv6Redirect = v.DNSEnabled && v.IPv6Bridge && allRedirect
	return v
}
