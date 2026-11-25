package catalogue

import (
	"fmt"
	"maps"
	"slices"
	"strings"
	"testing"

	"sidegate/internal/domain"
)

// outbound is a server's host under a tag.
func outbound(tag, host string) string {
	return fmt.Sprintf(`{"tag":%q,"protocol":"trojan","settings":{"address":%q,"port":443,"password":"pw"}}`, tag, host+".example.net")
}

func configOf(remarks string, outbounds ...string) string {
	return fmt.Sprintf(`{"remarks":%q,"outbounds":[%s]}`, remarks, strings.Join(outbounds, ","))
}

// positional tags hosts as a provider does by place: proxy, proxy-2 and on.
func positional(remarks string, hosts ...string) string {
	var out []string
	for i, host := range hosts {
		tag := "proxy"
		if i > 0 {
			tag = fmt.Sprintf("proxy-%d", i+1)
		}
		out = append(out, outbound(tag, host))
	}
	return configOf(remarks, out...)
}

// byHost reads each server's label, country and home config's remarks by its host.
func byHost(t *testing.T, configs ...string) map[string]string {
	t.Helper()
	r := newReconciled(t)
	r.apply([]byte("[" + strings.Join(configs, ",") + "]"))
	names := map[domain.LineageID]string{}
	for _, c := range r.keyed() {
		names[c.Key] = c.Name
	}
	out := map[string]string{}
	for _, l := range r.lineages {
		root, hops := l.Server.Closure()
		for _, h := range hops {
			if h.ID == root {
				host := strings.TrimSuffix(h.Endpoint.Host, ".example.net")
				out[host] = l.Label + " | " + l.Country.Code + " | " + names[l.Naming.Home]
			}
		}
	}
	return out
}

func hosts(prefix string, n int) []string {
	var out []string
	for i := range n {
		out = append(out, fmt.Sprintf("%s%d", prefix, i+1))
	}
	return out
}

const (
	pool    = "🇪🇺 Auto"
	uk      = "🇬🇧 UK"
	finland = "🇫🇮 Finland"
)

// A pool's remarks sort before a country's, and it lists the same servers under tags of its own.
func TestACountrysConfigNamesItsServersBeforeAPool(t *testing.T) {
	inUK, inFinland, inPool := hosts("uk", 4), hosts("fi", 3), hosts("eu", 13)
	countries := []string{positional(uk, inUK...), positional(finland, inFinland...)}
	fromCountries := map[string]string{
		"uk1": "🇬🇧 UK · proxy | GB | 🇬🇧 UK", "uk2": "🇬🇧 UK · proxy-2 | GB | 🇬🇧 UK",
		"uk3": "🇬🇧 UK · proxy-3 | GB | 🇬🇧 UK", "uk4": "🇬🇧 UK · proxy-4 | GB | 🇬🇧 UK",
		"fi1": "🇫🇮 Finland · proxy | FI | 🇫🇮 Finland", "fi2": "🇫🇮 Finland · proxy-2 | FI | 🇫🇮 Finland",
		"fi3": "🇫🇮 Finland · proxy-3 | FI | 🇫🇮 Finland",
	}
	poolFirst := slices.Concat(inPool, inFinland, inUK)
	slices.Reverse(poolFirst)
	named := configOf(uk, outbound("London", "uk1"), outbound("Leeds", "uk2"), outbound("York", "uk3"), outbound("Bath", "uk4"))
	byName := map[string]string{
		"uk1": "🇬🇧 UK · London | GB | 🇬🇧 UK", "uk2": "🇬🇧 UK · Leeds | GB | 🇬🇧 UK",
		"uk3": "🇬🇧 UK · York | GB | 🇬🇧 UK", "uk4": "🇬🇧 UK · Bath | GB | 🇬🇧 UK",
		"fi1": fromCountries["fi1"], "fi2": fromCountries["fi2"], "fi3": fromCountries["fi3"],
	}
	for _, tc := range []struct {
		name    string
		configs []string
		want    map[string]string
	}{
		{"a pool of 20 with 13 of its own", append(countries, positional(pool, slices.Concat(inUK, inFinland, inPool)...)), fromCountries},
		{"a pool listed first, in another order", append([]string{positional(pool, poolFirst...)}, countries...), fromCountries},
		{"a pool with nothing of its own", append(countries, positional(pool, slices.Concat(inUK, inFinland)...)), fromCountries},
		{"a pool of a part of each country", append(countries, positional(pool, "uk4", "uk3", "uk2", "fi3", "fi2")), fromCountries},
		{"two pools, one inside the other", append(countries, positional(pool, slices.Concat(inUK, inFinland)...),
			positional("🇪🇺 All", slices.Concat(inUK, inFinland, inPool)...)), fromCountries},
		{"a pool whose role tags sit on servers the country tags by name",
			[]string{named, countries[1], positional(pool, slices.Concat(inUK, inFinland, inPool)...)}, byName},
		{"a pool of a part of each country whose role tags sit on servers the country tags by name",
			[]string{named, countries[1], positional(pool, "uk4", "uk3", "uk2", "fi3", "fi2")}, byName},
		{"a pool that shares the country's own tags", []string{named, countries[1], configOf(pool, outbound("London", "uk1"), outbound("Leeds", "uk2"),
			outbound("York", "uk3"), outbound("Bath", "uk4"), outbound("proxy", "fi1"), outbound("proxy-2", "fi2"), outbound("proxy-3", "fi3"))}, byName},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := byHost(t, tc.configs...)
			for host, want := range tc.want {
				if got[host] != want {
					t.Errorf("%s = %q, want %q", host, got[host], want)
				}
			}
		})
	}
}

func TestHomes(t *testing.T) {
	for _, tc := range []struct {
		name    string
		configs []string
		want    map[string]string
	}{
		{"a server only the pool holds keeps the pool", []string{positional(uk, "uk1", "uk2"), positional(finland, "fi1"), positional(pool, "uk1", "uk2", "fi1", "eu1")},
			map[string]string{"uk1": "🇬🇧 UK · proxy | GB | 🇬🇧 UK", "uk2": "🇬🇧 UK · proxy-2 | GB | 🇬🇧 UK",
				"fi1": "🇫🇮 Finland · proxy | FI | 🇫🇮 Finland", "eu1": "🇪🇺 Auto · proxy-4 | EU | 🇪🇺 Auto"}},
		{"a server's own config comes before its country's, and that before the pool", []string{positional(pool, "uk1", "uk2", "uk3", "fi1"),
			positional(uk, "uk1", "uk2", "uk3"), positional("🇬🇧 UK streaming", "uk2"), positional(finland, "fi1")},
			map[string]string{"uk1": "🇬🇧 UK · proxy | GB | 🇬🇧 UK", "uk2": "🇬🇧 UK streaming · proxy | GB | 🇬🇧 UK streaming",
				"uk3": "🇬🇧 UK · proxy-3 | GB | 🇬🇧 UK", "fi1": "🇫🇮 Finland · proxy | FI | 🇫🇮 Finland"}},
		{"configs of one size go by remarks", []string{positional("Z", "a", "b"), positional("Y", "b", "a")},
			map[string]string{"a": "Y · proxy-2 |  | Y", "b": "Y · proxy |  | Y"}},
		{"configs of one size go by remarks in any order", []string{positional("Y", "b", "a"), positional("Z", "a", "b")},
			map[string]string{"a": "Y · proxy-2 |  | Y", "b": "Y · proxy |  | Y"}},
		{"a server listed twice counts once in its config", []string{positional("A", "a", "b", "c"),
			configOf("Z", outbound("proxy", "b"), outbound("proxy-2", "b"), outbound("proxy-3", "a"), outbound("proxy-4", "a"))},
			map[string]string{"a": "Z · proxy-3 |  | Z", "b": "Z · proxy |  | Z", "c": "A · proxy-3 |  | A"}},
		{"an unnamed config is home before a pool", []string{positional(pool, "a", "b", "c"), positional("", "a", "b")},
			map[string]string{"a": "proxy |  | ", "b": "proxy-2 |  | ", "c": "🇪🇺 Auto · proxy-3 | EU | 🇪🇺 Auto"}},
		{"a relay countries share is of neither", []string{configOf(uk, outbound("proxy", "uk1"), outbound("proxy-2", "uk2"), outbound("relay", "r")),
			configOf(finland, outbound("proxy", "fi1"), outbound("relay", "r")), positional(pool, "uk1", "uk2", "fi1", "r")},
			map[string]string{"uk1": "🇬🇧 UK · proxy | GB | 🇬🇧 UK", "uk2": "🇬🇧 UK · proxy-2 | GB | 🇬🇧 UK", "fi1": "🇫🇮 Finland · proxy | FI | 🇫🇮 Finland", "r": "relay |  | "}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := byHost(t, tc.configs...); !maps.Equal(got, tc.want) {
				t.Errorf("servers = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestAPrimaryTagNamesAServer(t *testing.T) {
	for _, tc := range []struct {
		name    string
		configs []string
		want    string // Of host a.
	}{
		{"over a bridge and a reserve in its only config", []string{configOf(uk, outbound("bridge", "a"), outbound("Reserve-5", "a"), outbound("proxy", "a"))},
			"🇬🇧 UK · proxy | GB | 🇬🇧 UK"},
		{"over a bridge that is a role", []string{configOf(uk, outbound("bridge", "a"), outbound("proxy", "a"), outbound("other", "b")),
			configOf(finland, outbound("bridge", "c"), outbound("other", "b"))},
			"🇬🇧 UK · proxy | GB | 🇬🇧 UK"},
		{"over a pool's reserve", []string{positional(uk, "a", "b"), positional(finland, "c"), configOf(pool, outbound("reserve-1", "c"), outbound("reserve-5", "a"), outbound("reserve-6", "b"))},
			"🇬🇧 UK · proxy | GB | 🇬🇧 UK"},
		{"when numbered", []string{configOf(uk, outbound("bridge", "a"), outbound("proxy-2", "a"), outbound("proxy-3", "a"))},
			"🇬🇧 UK · proxy-2 | GB | 🇬🇧 UK"},
		{"under a flag", []string{configOf("", outbound("bridge", "a"), outbound("🇬🇧 Proxy", "a"))},
			"🇬🇧 Proxy | GB | "},
		{"over a more frequent tag when it has no home", []string{configOf("A", outbound("bridge", "a"), outbound("b", "b")),
			configOf("B", outbound("bridge", "a"), outbound("c", "c")), configOf("C", outbound("proxy", "a"), outbound("d", "d"))},
			"proxy |  | "},
		{"with no say in the config that is home", []string{configOf("A", outbound("node", "a"), outbound("x", "x")), configOf("B", outbound("node", "b"), outbound("proxy", "a"), outbound("y", "y"))},
			"A · node |  | A"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := byHost(t, tc.configs...)["a"]; got != tc.want {
				t.Errorf("a = %q, want %q", got, tc.want)
			}
		})
	}
}
