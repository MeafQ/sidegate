package unifi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/netip"
	"strings"
	"unicode"
)

// ClientNames returns the current LAN device names. A configured name wins
// over a hostname, including when UniFi lists the same IP more than once.
func (c *Client) ClientNames(ctx context.Context) (map[netip.Addr]string, error) {
	const op = "list active clients"
	data, err := c.legacy(ctx, op, http.MethodGet, "/stat/sta", nil)
	if err != nil {
		return nil, err
	}
	var clients []struct {
		IP, Name, Hostname string
	}
	if json.Unmarshal(data, &clients) != nil || clients == nil {
		return nil, &Error{Kind: Schema, Op: op, Reason: "clients are not a list"}
	}
	names := make(map[netip.Addr]string, len(clients))
	for _, client := range clients {
		ip, err := netip.ParseAddr(client.IP)
		if err != nil {
			continue
		}
		ip = ip.Unmap()
		name := strings.TrimSpace(client.Name)
		if name == "" {
			if names[ip] != "" {
				continue
			}
			name = strings.TrimSpace(client.Hostname)
		}
		if name == "" || len(name) > 255 || strings.IndexFunc(name, func(r rune) bool {
			return !unicode.IsPrint(r) || r == unicode.ReplacementChar
		}) >= 0 {
			continue
		}
		if addr, err := netip.ParseAddr(name); err == nil && addr.Unmap() == ip {
			continue
		}
		names[ip] = name
	}
	return names, nil
}
