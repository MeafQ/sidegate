package catalogue

import (
	"bytes"
	"cmp"
	"maps"
	"slices"
	"strconv"
	"strings"

	"sidegate/internal/domain"
)

// unnamed labels a server no document names, as a share link with no fragment.
const unnamed = "Server"

// merge joins entries with the same provider ID and closure, optionally scoped by Reality SNI. The stored server is
// the one with the bytewise least root tag, which is stable under reordering. Which
// duplicate represents a server doesn't move its revision.
func (d *Document) merge() {
	type key struct {
		provider string
		strong   domain.Digest
		sni      string
	}
	at := map[key]int{}
	merged := make([]Entry, 0, len(d.entries))
	for _, e := range d.entries {
		k := key{provider: e.Identity.ProviderID, strong: e.Identity.Strong}
		if d.splitRealitySNI {
			k.sni = realityScope(e.Server)
		}
		j, seen := at[k]
		switch {
		case !seen:
			j = len(merged)
			at[k] = j
			merged = append(merged, e)
		default:
			sightings, raw := append(merged[j].Seen, e.Seen...), merged[j].Raw
			if representsBetter(e, merged[j]) {
				merged[j] = e
			}
			merged[j].Seen, merged[j].Raw = sightings, raw
		}
	}
	d.entries = merged
}

func representsBetter(a, b Entry) bool {
	rootA, _ := a.Server.Closure()
	rootB, _ := b.Server.Closure()
	if rootA != rootB {
		return rootA < rootB
	}
	da, db := revisionDigest(a.Identity.Strong, a.Server), revisionDigest(b.Identity.Strong, b.Server)
	return bytes.Compare(da[:], db[:]) < 0
}

// name sets every merged entry's naming, label, country and name key from the places it is seen
// in. An outbound's place in its config decides nothing.
func (d *Document) name(countries *countryResolver) {
	servers, identities := make([][]place, len(d.entries)), make([]domain.Identity, len(d.entries))
	for i, e := range d.entries {
		for _, s := range e.Seen {
			servers[i] = append(servers[i], place{config: s.Config, remarks: s.ConfigName, tag: s.Tag})
		}
		identities[i] = e.Identity
		if d.splitRealitySNI {
			// Disambiguate identical labels in a stable order even if the feed is shuffled.
			identities[i].Strong = scopedDigest(e.Identity.Strong, realityScope(e.Server))
		}
	}
	for i, n := range nameServers(servers, identities) {
		e := &d.entries[i]
		e.Label, e.Naming, e.home = n.numbered(), domain.Naming{Name: n.name, Number: n.number}, n.home
		e.Identity.NameKey = nameKey(n.name.String())
		e.Country = countries.country(n)
	}
}

// place is one config outbound a server is seen in, as naming reads it.
type place struct {
	config       int
	remarks, tag string
}

// named is what naming gives one server: its name, the config it is named from or -1, its number or
// 0, and what its country reads.
type named struct {
	name    domain.Name
	home    int
	number  int
	remarks string // The home config's remarks.
	tags    []string
}

func (n named) label() string { return cmp.Or(n.name.String(), unnamed) }

func (n named) numbered() string {
	if n.number == 0 {
		return n.label()
	}
	return n.label() + " " + strconv.Itoa(n.number)
}

// nameServers names each server from its places. A tag is a role when it sits on different servers in
// different configs. A place is a home when its tag is a role, when its config holds no other server, or
// when its config is the only one the server sits in, counting no pool where it sits in another config
// too. A server takes the home whose config holds the fewest servers, so a country's config comes before
// a catch-all, then the one whose remarks sort first by bytes, then its tag, by compareTags. It is named
// by its home's remarks and tag, or by a less secondary tag it also has in that config, and either part
// can be missing. A server with no home is named by the tag proxy alone, else by its most frequent one,
// ties by compareTags, and with no tag it is named nowhere. A part of flags alone names nothing. Servers
// left with one label are numbered in identity order.
func nameServers(servers [][]place, identities []domain.Identity) []named {
	holds := map[int]map[int]bool{}
	sittings := map[string]struct{ configs, servers map[int]bool }{}
	sits := make([]map[int]bool, len(servers))
	for i, places := range servers {
		sits[i] = map[int]bool{}
		for _, p := range places {
			if holds[p.config] == nil {
				holds[p.config] = map[int]bool{}
			}
			holds[p.config][i], sits[i][p.config] = true, true
			if p.tag == "" {
				continue
			}
			s, ok := sittings[p.tag]
			if !ok {
				s = struct{ configs, servers map[int]bool }{map[int]bool{}, map[int]bool{}}
				sittings[p.tag] = s
			}
			s.configs[p.config], s.servers[i] = true, true
		}
	}
	role := func(tag string) bool {
		s := sittings[tag]
		return len(s.configs) > 1 && len(s.servers) > 1
	}
	pool := pools(holds, sits)
	out := make([]named, len(servers))
	for i, places := range servers {
		own := maps.Clone(sits[i])
		if len(own) > 1 {
			maps.DeleteFunc(own, func(config int, _ bool) bool { return pool[config] })
		}
		counts := map[string]int{}
		n := named{home: -1}
		for _, p := range places {
			if p.tag != "" {
				counts[p.tag]++
				n.tags = append(n.tags, p.tag)
			}
		}
		var home *place
		for _, p := range places {
			if !role(p.tag) && len(holds[p.config]) > 1 && !(len(own) == 1 && own[p.config]) {
				continue
			}
			if home == nil || cmp.Or(cmp.Compare(len(holds[p.config]), len(holds[home.config])),
				strings.Compare(p.remarks, home.remarks), compareTags(p.tag, home.tag)) < 0 {
				home = &p
			}
		}
		switch {
		case home != nil:
			tag := home.tag
			for _, p := range places {
				if p.config == home.config && secondary(p.tag) < 2 && compareTags(p.tag, tag) < 0 {
					tag = p.tag
				}
			}
			n.name = newName(home.remarks, tag)
			n.home, n.remarks = home.config, home.remarks
		case len(counts) > 0:
			n.name = newName("", soleTag(counts))
		}
		out[i] = n
	}
	number(out, identities)
	return out
}

// newName names a server by the parts of a place that say more than a flag. The page draws a flag from
// the country, so a part of flags alone is no part, though its flag can still give the country.
func newName(remarks, tag string) domain.Name {
	part := func(text string) string {
		if withoutFlags(text) == "" {
			return ""
		}
		return text
	}
	n, _ := domain.NewName(part(remarks), part(tag))
	return n
}

// pools says which configs gather servers other configs are for. Such a config holds no server that
// isn't in a smaller config too, or holds the whole of two smaller configs, neither inside the other.
func pools(holds map[int]map[int]bool, sits []map[int]bool) map[int]bool {
	size := func(config int) int { return len(holds[config]) }
	out := map[int]bool{}
	for config, servers := range holds {
		shared, elsewhere := map[int]int{}, 0
		for i := range servers {
			smaller := false
			for other := range sits[i] {
				if size(other) < size(config) {
					shared[other]++
					smaller = true
				}
			}
			if smaller {
				elsewhere++
			}
		}
		maps.DeleteFunc(shared, func(other, n int) bool { return n < size(other) })
		whole := slices.SortedFunc(maps.Keys(shared), func(a, b int) int { return cmp.Compare(size(a), size(b)) })
		out[config] = elsewhere == size(config)
		for k := 1; k < len(whole) && !out[config]; k++ {
			for i := range holds[whole[k-1]] {
				out[config] = out[config] || !holds[whole[k]][i]
			}
		}
	}
	return out
}

// secondary is how far tag is from an Xray config's main outbound by convention: 0 for proxy, 1 for one
// of several, as proxy-2, and 2 for any other.
func secondary(tag string) int {
	tag = strings.ToLower(withoutFlags(tag))
	switch {
	case tag == "proxy":
		return 0
	case strings.HasPrefix(tag, "proxy"):
		return 1
	}
	return 2
}

// compareTags puts the less secondary tag first, then the bytewise least.
func compareTags(a, b string) int {
	return cmp.Or(cmp.Compare(secondary(a), secondary(b)), strings.Compare(a, b))
}

// soleTag is the tag that names a server by itself.
func soleTag(counts map[string]int) string {
	main := func(tag string) uint64 { return boolBit(secondary(tag) == 0) }
	return slices.MinFunc(slices.Collect(maps.Keys(counts)), func(a, b string) int {
		return cmp.Or(cmp.Compare(main(b), main(a)), cmp.Compare(counts[b], counts[a]), compareTags(a, b))
	})
}

// number gives the later servers of a label, in identity order, a number from 2. A number never lands
// on a label another server already asks for. A label's numbers are tried once each: one passed over
// stays taken.
func number(servers []named, identities []domain.Identity) {
	asked := map[string]bool{}
	order := make([]int, len(servers))
	for i, n := range servers {
		asked[n.label()] = true
		order[i] = i
	}
	slices.SortFunc(order, func(a, b int) int { return compareIdentities(identities[a], identities[b]) })
	used, tried := map[string]bool{}, map[string]int{}
	for _, i := range order {
		n := &servers[i]
		if label := n.label(); used[label] {
			next := max(tried[label], 1)
			for used[n.numbered()] {
				next++
				if candidate := (named{name: n.name, number: next}).numbered(); !asked[candidate] && !used[candidate] {
					n.number = next
				}
			}
			tried[label] = next
		}
		used[n.numbered()] = true
	}
}

func compareEntries(a, b Entry) int {
	if order := compareIdentities(a.Identity, b.Identity); order != 0 {
		return order
	}
	return cmp.Compare(realityScope(a.Server), realityScope(b.Server))
}

func compareIdentities(a, b domain.Identity) int {
	return cmp.Or(bytes.Compare(a.Strong[:], b.Strong[:]), cmp.Compare(a.ProviderID, b.ProviderID))
}
