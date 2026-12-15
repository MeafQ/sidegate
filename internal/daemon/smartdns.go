package daemon

import (
	"net/http"
	"slices"
	"sync"
	"time"

	"sidegate/internal/domain"
	gateway "sidegate/internal/runtime"
	"sidegate/internal/smartdns"
)

func smartDNSChanged(old, s gateway.SlotReport) bool {
	return (old.SmartDNS == nil) != (s.SmartDNS == nil) ||
		s.SmartDNS != nil && !old.SmartDNS.Equal(*s.SmartDNS)
}

type SmartDNSProbeDTO struct {
	Nonce    string    `json:"nonce"`
	ClientIP string    `json:"clientIP"`
	At       time.Time `json:"at"`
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
	IPv4Packets      uint64              `json:"ipv4Packets"`
	IPv6Packets      uint64              `json:"ipv6Packets"`
	Bridges          []SmartDNSBridgeDTO `json:"bridges"`
}

type SmartDNSBridgeDTO struct {
	Bridge           string            `json:"bridge"`
	Addresses        []string          `json:"addresses"`
	DNSReady         bool              `json:"dnsReady"`
	ProxyReady       bool              `json:"proxyReady"`
	IPv6Bridge       bool              `json:"ipv6Bridge"`
	IPv6NAT          bool              `json:"ipv6Nat"`
	IPv6Redirect     bool              `json:"ipv6Redirect"`
	IPv6Blocked      bool              `json:"ipv6Blocked"`
	ContentFiltering bool              `json:"contentFiltering"`
	ErrorCode        string            `json:"errorCode,omitempty"`
	IPv4Packets      uint64            `json:"ipv4Packets"`
	IPv6Packets      uint64            `json:"ipv6Packets"`
	IPv4Probe        *SmartDNSProbeDTO `json:"ipv4Probe"`
	IPv6Probe        *SmartDNSProbeDTO `json:"ipv6Probe"`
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
				IPv6Bridge: b.IPv6Bridge, IPv6NAT: b.IPv6NAT, IPv6Blocked: b.IPv6Blocked,
				IPv4Packets: b.IPv4Packets, IPv6Packets: b.IPv6Packets}
			if v.DNSEnabled {
				bridge.IPv6Redirect, bridge.ContentFiltering = b.IPv6Redirect, b.ContentFiltering
				bridge.IPv4Probe, bridge.IPv6Probe = probeDTO(b.IPv4Probe), probeDTO(b.IPv6Probe)
			}
			v.Bridges = append(v.Bridges, bridge)
		}
	}
	allRedirect := true
	for _, b := range v.Bridges {
		if b.IPv6Bridge {
			v.IPv6Bridge = true
			allRedirect = allRedirect && b.IPv6Redirect
		}
		v.IPv6Blocked = v.IPv6Blocked || b.IPv6Blocked
		v.ContentFiltering = v.ContentFiltering || b.ContentFiltering
		v.IPv4Packets += b.IPv4Packets
		v.IPv6Packets += b.IPv6Packets
	}
	v.IPv6Redirect = v.DNSEnabled && v.IPv6Bridge && allRedirect
	c.app.dnsProbes.latest(v, row.Slot.ID, row.CreatedAt)
	return v
}

func probeDTO(hit smartdns.ProbeHit) *SmartDNSProbeDTO {
	if hit.At.IsZero() {
		return nil
	}
	return &SmartDNSProbeDTO{Nonce: hit.Nonce, ClientIP: hit.ClientIP.Unmap().WithZone("").String(), At: hit.At.UTC()}
}

type SmartDNSProbeStart struct {
	Nonce     string    `json:"nonce"`
	Hostname  string    `json:"hostname"`
	Bridges   []string  `json:"bridges"`
	ExpiresAt time.Time `json:"expiresAt"`
}

type SmartDNSObservation struct {
	Observed bool       `json:"observed"`
	Bridge   string     `json:"bridge,omitempty"`
	ClientIP string     `json:"clientIP"`
	At       *time.Time `json:"at"`
}

type SmartDNSProbeResult struct {
	Nonce            string              `json:"nonce"`
	Hostname         string              `json:"hostname"`
	Bridges          []string            `json:"bridges"`
	DNSReady         bool                `json:"dnsReady"`
	ContentFiltering bool                `json:"contentFiltering"`
	IPv4             SmartDNSObservation `json:"ipv4"`
	IPv6             SmartDNSObservation `json:"ipv6"`
	IPv4Packets      uint64              `json:"ipv4Packets"`
	IPv6Packets      uint64              `json:"ipv6Packets"`
}

const (
	dnsProbeLimit = 64
	dnsProbeTTL   = 2 * time.Minute
)

type dnsProbe struct {
	SmartDNSProbeStart
	dnsBridge
}

type dnsBridge struct {
	slot    domain.SlotID
	created time.Time // An id can be reused after deletion.
	dnsHits
}

type dnsHits struct {
	v4, v6 smartdns.ProbeHit
}

func (h *dnsHits) observe(hit smartdns.ProbeHit) {
	switch hit.Family {
	case 4:
		if hit.At.After(h.v4.At) {
			h.v4 = hit
		}
	case 6:
		if hit.At.After(h.v6.At) {
			h.v6 = hit
		}
	}
}

func (b dnsBridge) matches(slot SlotView) bool {
	return b.slot == slot.ID && b.created.Equal(slot.CreatedAt)
}

// Keep only the latest observation per active bridge and family. An issued
// nonce also gets its own pair, so concurrent browser checks stay independent.
type smartDNSProbes struct {
	mu     sync.Mutex
	issued map[string]*dnsProbe
	live   map[string]dnsBridge
}

// Only a publication can add a bridge. Arbitrary DNS queries never grow
// either map. Drop the bridge's nonces when it moves or stops serving DNS.
func (d *smartDNSProbes) track(slots []SlotView) {
	d.mu.Lock()
	defer d.mu.Unlock()
	var active map[string]dnsBridge
	for _, slot := range slots {
		if dns := slot.SmartDNS; dns != nil && dns.DNSEnabled {
			if active == nil {
				active = make(map[string]dnsBridge)
			}
			for _, bridge := range dns.Bridges {
				b := d.live[bridge.Bridge]
				if !b.matches(slot) {
					b = dnsBridge{slot: slot.ID, created: slot.CreatedAt}
				}
				active[bridge.Bridge] = b
			}
		}
	}
	d.live = active
	for nonce, p := range d.issued {
		for _, name := range p.Bridges {
			if b := active[name]; b.slot != p.slot || !b.created.Equal(p.created) {
				delete(d.issued, nonce)
				break
			}
		}
	}
}

func (d *smartDNSProbes) start(slot SlotView, now time.Time) SmartDNSProbeStart {
	nonce := newID()
	start := SmartDNSProbeStart{Nonce: nonce, Hostname: nonce + ".check.sidegate.internal", ExpiresAt: now.Add(dnsProbeTTL)}
	for _, b := range slot.SmartDNS.Bridges {
		start.Bridges = append(start.Bridges, b.Bridge)
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.issued == nil {
		d.issued = make(map[string]*dnsProbe)
	}
	var oldest *dnsProbe
	for key, p := range d.issued {
		if !now.Before(p.ExpiresAt) {
			delete(d.issued, key)
		} else if oldest == nil || p.ExpiresAt.Before(oldest.ExpiresAt) {
			oldest = p
		}
	}
	if len(d.issued) >= dnsProbeLimit {
		delete(d.issued, oldest.Nonce)
	}
	d.issued[nonce] = &dnsProbe{SmartDNSProbeStart: start, dnsBridge: dnsBridge{slot: slot.ID, created: slot.CreatedAt}}
	return start
}

func (p dnsProbe) active(at time.Time) bool {
	return at.Before(p.ExpiresAt) && !at.Before(p.ExpiresAt.Add(-dnsProbeTTL))
}

func (d *smartDNSProbes) observe(hit smartdns.ProbeHit) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if live, ok := d.live[hit.Bridge]; ok {
		live.observe(hit)
		d.live[hit.Bridge] = live
	}
	p := d.issued[hit.Nonce]
	if p != nil && slices.Contains(p.Bridges, hit.Bridge) && p.active(hit.At) {
		p.observe(hit)
	}
}

// The published view is immutable. Copy its bridge rows only on the
// first hit newer than the runtime report.
func (d *smartDNSProbes) latest(dns *SmartDNSDTO, id domain.SlotID, created time.Time) bool {
	if !dns.DNSEnabled {
		return false
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	changed := false
	for i, b := range dns.Bridges {
		h := d.live[b.Bridge]
		if h.slot != id || !h.created.Equal(created) {
			continue
		}
		v4 := !h.v4.At.IsZero() && (b.IPv4Probe == nil || h.v4.At.After(b.IPv4Probe.At))
		v6 := !h.v6.At.IsZero() && (b.IPv6Probe == nil || h.v6.At.After(b.IPv6Probe.At))
		if !v4 && !v6 {
			continue
		}
		if !changed {
			dns.Bridges = slices.Clone(dns.Bridges)
			changed = true
		}
		if v4 {
			dns.Bridges[i].IPv4Probe = probeDTO(h.v4)
		}
		if v6 {
			dns.Bridges[i].IPv6Probe = probeDTO(h.v6)
		}
	}
	return changed
}

// A state read can beat the next runtime report. Copy only changed slots.
func (d *smartDNSProbes) merge(v *View) {
	cloned := false
	for i, slot := range v.Slots {
		if slot.SmartDNS == nil {
			continue
		}
		dns := *slot.SmartDNS
		if d.latest(&dns, slot.ID, slot.CreatedAt) {
			if !cloned {
				v.Slots = slices.Clone(v.Slots)
				cloned = true
			}
			v.Slots[i].SmartDNS = &dns
		}
	}
}

func (d *smartDNSProbes) lookup(slot SlotView, nonce string, now time.Time) (dnsProbe, bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	p := d.issued[nonce]
	if p == nil || !p.matches(slot) || !now.Before(p.ExpiresAt) || slot.SmartDNS == nil || !slot.SmartDNS.DNSEnabled {
		return dnsProbe{}, false
	}
	for _, name := range p.Bridges {
		if !slices.ContainsFunc(slot.SmartDNS.Bridges, func(b SmartDNSBridgeDTO) bool { return b.Bridge == name }) {
			return dnsProbe{}, false
		}
	}
	return *p, true
}

func (w *web) dnsProbeSlot(r *http.Request) (SlotView, *Answer) {
	id := domain.SlotID(r.PathValue("id"))
	for _, slot := range w.app.view.Load().Slots {
		if slot.ID == id {
			if slot.SmartDNS == nil {
				return SlotView{}, badQuery("Choose a Network routing slot.")
			}
			if !slot.SmartDNS.DNSEnabled {
				return SlotView{}, badQuery("DNS checks require a route with domain rules.")
			}
			return slot, nil
		}
	}
	return SlotView{}, webRefusal(http.StatusNotFound, string(KindNotFound), RefusedSlotGone, "That slot is gone.")
}

func (w *web) startDNSProbe(r *http.Request, body []byte) (any, *Answer) {
	var empty *struct{}
	if len(body) != 0 && (decode(body, &empty) != nil || empty == nil) {
		return nil, malformed()
	}
	slot, refused := w.dnsProbeSlot(r)
	if refused != nil {
		return nil, refused
	}
	return w.app.dnsProbes.start(slot, time.Now().UTC()), nil
}

func (w *web) dnsProbeResult(r *http.Request) (any, *Answer) {
	slot, refused := w.dnsProbeSlot(r)
	if refused != nil {
		return nil, refused
	}
	p, ok := w.app.dnsProbes.lookup(slot, r.PathValue("nonce"), time.Now().UTC())
	if !ok {
		return nil, webRefusal(http.StatusNotFound, string(KindNotFound), RefusedNoRoute, "That DNS probe is unknown or expired.")
	}
	return p.result(slot.SmartDNS), nil
}

func (p dnsProbe) result(dns *SmartDNSDTO) SmartDNSProbeResult {
	observe := func(o *SmartDNSObservation, bridge string, hit *SmartDNSProbeDTO) {
		if hit == nil || hit.Nonce != p.Nonce || !p.active(hit.At) || o.At != nil && !hit.At.After(*o.At) {
			return
		}
		*o = SmartDNSObservation{Observed: true, Bridge: bridge, ClientIP: hit.ClientIP, At: &hit.At}
	}
	result := SmartDNSProbeResult{Nonce: p.Nonce, Hostname: p.Hostname, Bridges: p.Bridges,
		DNSReady: dns.DNSReady, ContentFiltering: dns.ContentFiltering, IPv4Packets: dns.IPv4Packets, IPv6Packets: dns.IPv6Packets}
	observe(&result.IPv4, p.v4.Bridge, probeDTO(p.v4))
	observe(&result.IPv6, p.v6.Bridge, probeDTO(p.v6))
	for _, b := range dns.Bridges {
		if slices.Contains(p.Bridges, b.Bridge) {
			observe(&result.IPv4, b.Bridge, b.IPv4Probe)
			observe(&result.IPv6, b.Bridge, b.IPv6Probe)
		}
	}
	return result
}
