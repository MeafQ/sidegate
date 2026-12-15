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

func smartDNSRouteRefusal() error {
	return refuse(KindValidation, RefusedSmartDNSRoute, "Network routing requires a route with Direct as its default and at least one domain or IP rule.")
}

func smartDNSCompatible(exit domain.Exit, routes map[domain.RouteID]domain.Route, all map[domain.SliceRef]domain.Slice) bool {
	id, ok := exit.Route()
	if !ok {
		return false
	}
	route := routes[id]
	return route.SmartDNSCompatible(all) && len(route.Rules) <= smartdns.MaxRules
}

func (c *controller) smartDNSExit(exit domain.Exit) bool {
	return smartDNSCompatible(exit, c.world.routes, c.state.slices)
}

// A timed switch must be able to return even after a route edit or list refresh.
// Only slots currently compatible are guarded, so one already-broken slot cannot wedge unrelated writes.
func (c *controller) smartDNSRoutesOK(routes map[domain.RouteID]domain.Route, all map[domain.SliceRef]domain.Slice) bool {
	for _, row := range c.state.slots {
		if row.Deleting || !row.Slot.Allocation.IsSmartDNS() {
			continue
		}
		intent := row.Slot.Intent
		if c.smartDNSExit(intent.Exit()) && !smartDNSCompatible(intent.Exit(), routes, all) {
			return false
		}
		if r, armed := intent.Revert(); armed && c.smartDNSExit(r.Exit) && !smartDNSCompatible(r.Exit, routes, all) {
			return false
		}
	}
	return true
}

// A report for a previous bridge cannot land a move on the new one.
func (row slotRow) acceptsReport(s gateway.SlotReport) bool {
	a := row.Slot.Allocation
	if s.SmartDNS == nil {
		return !a.IsSmartDNS()
	}
	return a.IsSmartDNS() && s.SmartDNS.Bridge == a.Ingress.Interface
}

func (c *controller) smartDNSChanged(next gateway.Report) bool {
	for _, s := range next.Slots {
		if !c.state.slots[s.Slot].Slot.Allocation.IsSmartDNS() {
			continue
		}
		old := c.reportOf(s.Slot)
		if old.Phase != s.Phase || old.ErrorCode != s.ErrorCode || (old.SmartDNS == nil) != (s.SmartDNS == nil) ||
			s.SmartDNS != nil && *old.SmartDNS != *s.SmartDNS {
			return true
		}
	}
	for _, old := range c.last.Slots {
		if old.SmartDNS != nil && !slices.ContainsFunc(next.Slots, func(s gateway.SlotReport) bool { return s.Slot == old.Slot }) {
			return true
		}
	}
	return false
}

type SmartDNSProbeDTO struct {
	Nonce    string    `json:"nonce"`
	ClientIP string    `json:"clientIP"`
	At       time.Time `json:"at"`
}

type SmartDNSDTO struct {
	Bridge           string            `json:"bridge"`
	DNSEnabled       bool              `json:"dnsEnabled"`
	IPEnabled        bool              `json:"ipEnabled"`
	MixedPrecedence  bool              `json:"mixedPrecedence"`
	DNSReady         bool              `json:"dnsReady"`
	ProxyReady       bool              `json:"proxyReady"`
	IPv6Bridge       bool              `json:"ipv6Bridge"`
	IPv6NAT          bool              `json:"ipv6Nat"`
	IPv6Redirect     bool              `json:"ipv6Redirect"`
	ContentFiltering bool              `json:"contentFiltering"`
	IPv4Packets      uint64            `json:"ipv4Packets"`
	IPv6Packets      uint64            `json:"ipv6Packets"`
	IPv4Probe        *SmartDNSProbeDTO `json:"ipv4Probe"`
	IPv6Probe        *SmartDNSProbeDTO `json:"ipv6Probe"`
}

func (c *controller) smartDNSView(row slotRow, route domain.Route, status *gateway.SmartDNSStatus) *SmartDNSDTO {
	bridge := row.Slot.Allocation.Ingress.Interface
	_, dnsEnabled, ipEnabled := route.SmartDNSKinds(c.state.slices)
	v := &SmartDNSDTO{
		Bridge: bridge, IPv6Bridge: bridgeLANView(c.lans, bridge).IPv6,
		DNSEnabled: dnsEnabled, IPEnabled: ipEnabled, MixedPrecedence: route.SmartDNSMixedPrecedence(c.state.slices),
	}
	if status != nil {
		v.DNSReady, v.ProxyReady = status.DNSReady, status.ProxyReady
		v.IPv6NAT = status.IPv6NAT
		v.IPv4Packets, v.IPv6Packets = status.IPv4Packets, status.IPv6Packets
		if v.DNSEnabled {
			v.IPv6Redirect, v.ContentFiltering = status.IPv6Redirect, status.ContentFiltering
			v.IPv4Probe, v.IPv6Probe = probeDTO(status.IPv4Probe), probeDTO(status.IPv6Probe)
		}
	}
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
	Bridge    string    `json:"bridge"`
	ExpiresAt time.Time `json:"expiresAt"`
}

type SmartDNSObservation struct {
	Observed bool       `json:"observed"`
	ClientIP string     `json:"clientIP"`
	At       *time.Time `json:"at"`
}

type SmartDNSProbeResult struct {
	Nonce            string              `json:"nonce"`
	Hostname         string              `json:"hostname"`
	Bridge           string              `json:"bridge"`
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
			b := d.live[dns.Bridge]
			if !b.matches(slot) {
				b = dnsBridge{slot: slot.ID, created: slot.CreatedAt}
			}
			active[dns.Bridge] = b
		}
	}
	d.live = active
	for nonce, p := range d.issued {
		if b := active[p.Bridge]; b.slot != p.slot || !b.created.Equal(p.created) {
			delete(d.issued, nonce)
		}
	}
}

func (d *smartDNSProbes) start(slot SlotView, now time.Time) SmartDNSProbeStart {
	nonce := newID()
	start := SmartDNSProbeStart{Nonce: nonce, Hostname: nonce + ".check.sidegate.internal", Bridge: slot.SmartDNS.Bridge, ExpiresAt: now.Add(dnsProbeTTL)}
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
	if p != nil && p.Bridge == hit.Bridge && p.active(hit.At) {
		p.observe(hit)
	}
}

func (d *smartDNSProbes) latest(dns *SmartDNSDTO, id domain.SlotID, created time.Time) {
	if !dns.DNSEnabled {
		return
	}
	d.mu.Lock()
	h := d.live[dns.Bridge]
	d.mu.Unlock()
	if h.slot != id || !h.created.Equal(created) {
		return
	}
	if !h.v4.At.IsZero() && (dns.IPv4Probe == nil || h.v4.At.After(dns.IPv4Probe.At)) {
		dns.IPv4Probe = probeDTO(h.v4)
	}
	if !h.v6.At.IsZero() && (dns.IPv6Probe == nil || h.v6.At.After(dns.IPv6Probe.At)) {
		dns.IPv6Probe = probeDTO(h.v6)
	}
}

// A state read can beat the next runtime report. Copy only changed slots.
func (d *smartDNSProbes) merge(v *View) {
	cloned := false
	for i, slot := range v.Slots {
		if slot.SmartDNS == nil {
			continue
		}
		dns := *slot.SmartDNS
		d.latest(&dns, slot.ID, slot.CreatedAt)
		if dns != *slot.SmartDNS {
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
	if p == nil || p.Bridge != slot.SmartDNS.Bridge || !p.matches(slot) || !now.Before(p.ExpiresAt) {
		return dnsProbe{}, false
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
	observed := func(hit smartdns.ProbeHit, reported *SmartDNSProbeDTO) SmartDNSObservation {
		latest := probeDTO(hit)
		if reported != nil && reported.Nonce == p.Nonce && p.active(reported.At) && reported.At.After(hit.At) {
			latest = reported
		}
		if latest == nil {
			return SmartDNSObservation{}
		}
		return SmartDNSObservation{Observed: true, ClientIP: latest.ClientIP, At: &latest.At}
	}
	return SmartDNSProbeResult{Nonce: p.Nonce, Hostname: p.Hostname, Bridge: p.Bridge,
		DNSReady: dns.DNSReady, ContentFiltering: dns.ContentFiltering, IPv4: observed(p.v4, dns.IPv4Probe), IPv6: observed(p.v6, dns.IPv6Probe),
		IPv4Packets: dns.IPv4Packets, IPv6Packets: dns.IPv6Packets}
}
