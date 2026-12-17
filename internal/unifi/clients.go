package unifi

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"slices"
	"strings"
	"unicode"
)

// ClientInfo describes one IPv4 address for the allow list picker.
type ClientInfo struct {
	IP      netip.Addr
	Name    string
	FixedIP bool
	Online  bool
}

type clientName struct {
	IP, Name, Hostname string
}

type clientRecord struct {
	clientName
	MAC        string
	UseFixedIP *bool  `json:"use_fixedip"`
	FixedIP    string `json:"fixed_ip"`
}

func clientList[T any](ctx context.Context, c *Client, path string) ([]*T, error) {
	const op = "list clients"
	data, err := c.legacy(ctx, op, http.MethodGet, path, nil)
	if err != nil {
		// Even a UniFi error message can quote a device or its address.
		var failure *Error
		if errors.As(err, &failure) {
			return nil, &Error{Kind: failure.Kind, Op: op, Status: failure.Status}
		}
		return nil, err
	}
	var clients []*T
	if json.Unmarshal(data, &clients) != nil || clients == nil || slices.Contains(clients, nil) {
		return nil, &Error{Kind: Schema, Op: op, Reason: "clients are not a list"}
	}
	return clients, nil
}

func cleanName(name string) string {
	name = strings.TrimSpace(name)
	if len(name) > 255 || strings.IndexFunc(name, func(r rune) bool {
		return !unicode.IsPrint(r) || r == unicode.ReplacementChar
	}) >= 0 {
		return ""
	}
	if _, err := netip.ParseAddr(name); err == nil {
		return ""
	}
	return name
}

// ClientNames returns the current LAN device names. A configured name wins
// over a hostname, including when UniFi lists the same IP more than once.
func (c *Client) ClientNames(ctx context.Context) (map[netip.Addr]string, error) {
	clients, err := clientList[clientName](ctx, c, "/stat/sta")
	if err != nil {
		return nil, err
	}
	names := make(map[netip.Addr]string, len(clients))
	for _, client := range clients {
		ip, err := netip.ParseAddr(client.IP)
		if err != nil {
			continue
		}
		ip = ip.Unmap()
		name := cleanName(client.Name)
		if name == "" && names[ip] == "" {
			name = cleanName(client.Hostname)
		}
		if name != "" {
			names[ip] = name
		}
	}
	return names, nil
}

func clientIPv4(text string) netip.Addr {
	ip, _ := netip.ParseAddr(text)
	if !ip.Is4() || !ip.IsGlobalUnicast() {
		return netip.Addr{}
	}
	return ip
}

type device struct {
	mac, name, hostname string
	fixed, live         netip.Addr
	online, multiple    bool
}

// Clients joins the live station table and known devices. Only explicit,
// uncontested IPv4 reservations are suitable for picking by address.
func (c *Client) Clients(ctx context.Context) ([]ClientInfo, error) {
	active, err := clientList[clientRecord](ctx, c, "/stat/sta")
	if err != nil {
		return nil, err
	}
	known, err := clientList[clientRecord](ctx, c, "/rest/user")
	if err != nil {
		return nil, err
	}
	var devices []*device
	byMAC := make(map[string]*device)
	owners := make(map[netip.Addr]*device)
	claim := func(ip netip.Addr, d *device) {
		if owner, seen := owners[ip]; seen && owner != d {
			owners[ip] = nil // Distinct devices claim this address.
		} else {
			owners[ip] = d
		}
	}
	merge := func(row *clientRecord) *device {
		hw, _ := net.ParseMAC(strings.TrimSpace(row.MAC))
		mac := hw.String()
		d := byMAC[mac]
		if d == nil {
			d = &device{mac: mac}
			devices = append(devices, d)
			if mac != "" {
				byMAC[mac] = d
			}
		}
		d.name = cmp.Or(cleanName(row.Name), d.name)
		d.hostname = cmp.Or(d.hostname, cleanName(row.Hostname))
		// UniFi keeps fixed_ip populated after a reservation is disabled.
		if row.UseFixedIP != nil {
			d.fixed = netip.Addr{}
			if *row.UseFixedIP {
				d.fixed = clientIPv4(row.FixedIP)
			}
		}
		return d
	}
	for _, row := range active {
		d := merge(row)
		d.online = true
		ip := clientIPv4(row.IP)
		if !ip.IsValid() {
			continue
		}
		if d.live.IsValid() && d.live != ip {
			d.multiple = true
		}
		d.live = ip
		claim(ip, d)
	}
	// Known devices supply the configured name and reservation even offline.
	for _, row := range known {
		merge(row)
	}
	// Count only the final reservation after known devices override live rows.
	for _, d := range devices {
		if d.fixed.IsValid() {
			claim(d.fixed, d)
		}
	}

	byIP := make(map[netip.Addr]clientChoice)
	for _, d := range devices {
		fixedOK := owners[d.fixed] == d && !d.multiple && (!d.live.IsValid() || d.live == d.fixed)
		ip := d.fixed
		if !fixedOK && d.live.IsValid() {
			ip = d.live
		}
		if !ip.IsValid() {
			continue
		}
		info := ClientInfo{IP: ip, Name: cmp.Or(d.name, d.hostname), FixedIP: fixedOK, Online: d.online}
		choice := clientChoice{info, d.name != ""}
		if old, ok := byIP[ip]; !ok || choice.preferredTo(old) {
			byIP[ip] = choice
		}
	}
	out := make([]ClientInfo, 0, len(byIP))
	for _, choice := range byIP {
		out = append(out, choice.ClientInfo)
	}
	slices.SortFunc(out, func(a, b ClientInfo) int {
		if a.FixedIP && !b.FixedIP {
			return -1
		}
		if !a.FixedIP && b.FixedIP {
			return 1
		}
		if a.Name == "" && b.Name != "" {
			return 1
		}
		if a.Name != "" && b.Name == "" {
			return -1
		}
		return cmp.Or(strings.Compare(strings.ToLower(a.Name), strings.ToLower(b.Name)), a.IP.Compare(b.IP))
	})
	return out, nil
}

type clientChoice struct {
	ClientInfo
	configured bool
}

func (a clientChoice) preferredTo(b clientChoice) bool {
	if a.FixedIP != b.FixedIP {
		return a.FixedIP
	}
	if a.Online != b.Online {
		return a.Online
	}
	if a.configured != b.configured {
		return a.configured
	}
	return a.Name != "" && b.Name == ""
}
