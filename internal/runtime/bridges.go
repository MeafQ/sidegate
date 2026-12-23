package runtime

import (
	"fmt"
	"net/netip"
	"slices"

	"sidegate/internal/domain"
	"sidegate/internal/ingress"
)

// BridgeBinding is discovery state, independent of the slot's allocation.
// Missing or down networks have no addresses.
type BridgeBinding struct {
	Bridge      string
	Addresses   []netip.Addr
	Prefixes    []netip.Prefix
	IPv6        bool
	LocalDomain string
}

// Equal compares canonical discovery snapshots.
func (b BridgeBinding) Equal(c BridgeBinding) bool {
	return b.Bridge == c.Bridge && b.IPv6 == c.IPv6 && b.LocalDomain == c.LocalDomain &&
		slices.Equal(b.Addresses, c.Addresses) && slices.Equal(b.Prefixes, c.Prefixes)
}

// Normalize masks subnets and sorts and deduplicates both lists in place.
func (b *BridgeBinding) Normalize() {
	for i, p := range b.Prefixes {
		b.Prefixes[i] = p.Masked()
	}
	slices.SortFunc(b.Addresses, netip.Addr.Compare)
	slices.SortFunc(b.Prefixes, netip.Prefix.Compare)
	b.Addresses = slices.Compact(b.Addresses)
	b.Prefixes = slices.Compact(b.Prefixes)
}

func (b BridgeBinding) clone() BridgeBinding {
	b.Addresses = slices.Clone(b.Addresses)
	b.Prefixes = slices.Clone(b.Prefixes)
	return b
}

// Walk the canonical selection so a missing bridge still has a report and
// a non-Direct policy can fence it before it returns.
func normalizeBindings(in domain.Ingress, bindings []BridgeBinding) ([]BridgeBinding, error) {
	names := in.BridgeList()
	if len(names) == 0 && len(bindings) == 0 {
		return nil, nil
	}
	out := make([]BridgeBinding, len(names))
	for _, b := range bindings {
		i, found := slices.BinarySearch(names, b.Bridge)
		if !found || out[i].Bridge != "" {
			return nil, fmt.Errorf("unexpected or repeated bridge %q", b.Bridge)
		}
		b = b.clone()
		for _, ip := range b.Addresses {
			if !ip.Is4() || !ip.IsGlobalUnicast() {
				return nil, fmt.Errorf("invalid IPv4 gateway on %s", b.Bridge)
			}
		}
		for _, p := range b.Prefixes {
			if !p.IsValid() || !p.Addr().Is4() {
				return nil, fmt.Errorf("invalid IPv4 subnet on %s", b.Bridge)
			}
		}
		b.Normalize()
		out[i] = b
	}
	for i, name := range names {
		out[i].Bridge = name
	}
	return out, nil
}

// whole says in takes everyone on the bridge, so its IPv6 too.
func (b BridgeBinding) whole(in domain.Ingress) bool { return in.CoversBridge(b.Bridge, b.Prefixes) }

func (b BridgeBinding) config() ingress.BridgeConfig {
	return ingress.BridgeConfig{Name: b.Bridge, Addresses: b.Addresses, Prefixes: b.Prefixes}
}

func bridgeConfigs(bindings []BridgeBinding) []ingress.BridgeConfig {
	out := make([]ingress.BridgeConfig, len(bindings))
	for i, b := range bindings {
		out[i] = b.config()
	}
	return out
}

func (t SlotTarget) binding(name string) BridgeBinding {
	for _, b := range t.Bridges {
		if b.Bridge == name {
			return b
		}
	}
	return BridgeBinding{}
}
