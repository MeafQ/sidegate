package hostcap

import (
	"context"
	"errors"
	"os"
	"slices"
	"strings"
	"testing"
)

type fakeHost struct {
	kernel        string
	iptVersion    string
	paths         map[string]bool
	tools         map[string]bool
	modinfo       map[string]bool
	files         map[string]string
	saveTables    map[string]string
	ipRuleErr     error
	conntrackErr  error
	ran           []string
	conntrackRead int
}

func newLegacyHost() *fakeHost {
	return &fakeHost{
		kernel:     "5.4.0-216-generic\n",
		iptVersion: "iptables v1.8.4 (legacy)\n",
		paths: map[string]bool{
			"/sys/module/wireguard":            true,
			"/sys/module/ip_set_hash_net":      true,
			"/sys/module/nf_conntrack_netlink": true,
		},
		tools: map[string]bool{
			"ip": true, "wg": true, "ipset": true,
			"iptables": true, "iptables-save": true, "iptables-restore": true,
			"ip6tables": true, "ip6tables-save": true, "ip6tables-restore": true,
		},
		modinfo: map[string]bool{},
		files: map[string]string{
			"/proc/net/ip_tables_names":    "raw\nmangle\nfilter\nnat\n",
			"/proc/net/ip_tables_targets":  "REJECT\nCT\nTPROXY\nCONNMARK\nREDIRECT\nMARK\nERROR\n",
			"/proc/net/ip_tables_matches":  "owner\nmark\nconnmark\nmultiport\nconntrack\naddrtype\niprange\nset\n",
			"/proc/net/ip6_tables_names":   "mangle\nfilter\nnat\n",
			"/proc/net/ip6_tables_targets": "REJECT\nERROR\n",
			"/proc/net/ip6_tables_matches": "mark\n",
		},
		saveTables:   map[string]string{},
		conntrackErr: errors.New("not supported"),
	}
}

func newNFTablesHost() *fakeHost {
	return &fakeHost{
		kernel:     "6.8.0-142-generic\n",
		iptVersion: "iptables v1.8.10 (nf_tables)\n",
		paths: map[string]bool{
			"/sys/module/nf_tables":            true,
			"/sys/module/nft_chain_nat":        true,
			"/sys/module/nft_compat":           true,
			"/sys/module/wireguard":            true,
			"/sys/module/ip_set_hash_net":      true,
			"/sys/module/nf_conntrack_netlink": true,
		},
		tools: map[string]bool{
			"ip": true, "wg": true, "ipset": true,
			"iptables": true, "iptables-save": true, "iptables-restore": true,
			"ip6tables": true, "ip6tables-save": true, "ip6tables-restore": true,
		},
		modinfo: map[string]bool{
			"nft_reject_inet": true,
			"nft_tproxy":      true,
			"nft_redir":       true,
			"nft_ct":          true,
			"xt_CT":           true,
			"xt_connmark":     true,
			"xt_mark":         true,
			"xt_owner":        true,
			"xt_addrtype":     true,
			"xt_multiport":    true,
			"xt_iprange":      true,
			"xt_set":          true,
		},
		files: map[string]string{
			// On nf_tables kernels /proc/net/ip*_tables_names are empty.
			"/proc/net/ip_tables_names":  "",
			"/proc/net/ip6_tables_names": "",
		},
		saveTables: map[string]string{
			"iptables-save:-t:filter":  "*filter\nCOMMIT\n",
			"iptables-save:-t:raw":     "*raw\nCOMMIT\n",
			"iptables-save:-t:mangle":  "*mangle\nCOMMIT\n",
			"iptables-save:-t:nat":     "*nat\nCOMMIT\n",
			"ip6tables-save:-t:filter": "*filter\nCOMMIT\n",
			"ip6tables-save:-t:nat":    "*nat\nCOMMIT\n",
		},
		conntrackErr: errors.New("not supported"),
	}
}

func (f *fakeHost) env() Env {
	return Env{
		Proc:   "/proc",
		Sys:    "/sys",
		Exists: func(path string) bool { return f.paths[path] },
		LookPath: func(name string) error {
			if f.tools[name] {
				return nil
			}
			return errors.New("not found")
		},
		Run: func(_ context.Context, name string, args ...string) (string, error) {
			f.ran = append(f.ran, strings.Join(append([]string{name}, args...), " "))
			switch name {
			case "uname":
				return f.kernel, nil
			case "ip":
				return "0: from all lookup local\n", f.ipRuleErr
			case "iptables":
				if len(args) == 1 && args[0] == "--version" {
					return f.iptVersion, nil
				}
			case "iptables-save", "ip6tables-save":
				key := name + ":" + strings.Join(args, ":")
				if out, ok := f.saveTables[key]; ok {
					return out, nil
				}
				return "", errors.New("table does not exist")
			case "modinfo":
				if len(args) == 1 && f.modinfo[args[0]] {
					return "filename: " + args[0] + ".ko\n", nil
				}
				return "", errors.New("modinfo: not found")
			}
			return "", errors.New("unexpected command: " + name)
		},
		Read: func(path string) ([]byte, error) {
			if body, ok := f.files[path]; ok {
				return []byte(body), nil
			}
			return nil, os.ErrNotExist
		},
		DumpConntrack: func() error {
			f.conntrackRead++
			return f.conntrackErr
		},
	}
}

func TestProbeFullLegacy54(t *testing.T) {
	h := newLegacyHost()
	r := ProbeWith(t.Context(), h.env())
	if r.Kernel != "5.4.0-216-generic" || r.IPTablesBackend != "legacy" {
		t.Fatalf("metadata = %+v", r)
	}
	if !r.Base.Supported || !r.PolicyRouting.Supported || !r.Network.Supported || !r.VPNClient.Supported || !r.Gateway.Supported || !r.IPv6NAT {
		t.Fatalf("expected full support, got %+v", r)
	}
	if h.conntrackRead != 0 {
		t.Errorf("expected no DumpConntrack fallback when /sys/module/nf_conntrack_netlink exists")
	}
	// Fast path: everything was in /proc/net or /sys/module so modinfo never ran.
	for _, cmd := range h.ran {
		if strings.HasPrefix(cmd, "modinfo ") {
			t.Errorf("unexpected modinfo call on loaded host: %q", cmd)
		}
	}
}

func TestProbeFullNFTables68(t *testing.T) {
	h := newNFTablesHost()
	r := ProbeWith(t.Context(), h.env())
	if r.Kernel != "6.8.0-142-generic" || r.IPTablesBackend != "nf_tables" {
		t.Fatalf("metadata = %+v", r)
	}
	if !r.Base.Supported || !r.PolicyRouting.Supported || !r.Network.Supported || !r.VPNClient.Supported || !r.Gateway.Supported || !r.IPv6NAT {
		t.Fatalf("expected full support on nf_tables 6.8, got %+v", r)
	}
}

func TestProbeUDMPro419ProxyForwardOnly(t *testing.T) {
	h := newLegacyHost()
	h.kernel = "4.19.152-al-linux-v10.2.0\n"
	h.files["/proc/net/ip_tables_targets"] = "REJECT\nCT\nCONNMARK\nREDIRECT\nMARK\n"
	h.files["/proc/net/ip_tables_matches"] = "mark\nconnmark\nmultiport\nconntrack\naddrtype\niprange\nset\n"
	h.files["/proc/net/ip6_tables_names"] = "filter\n"
	r := ProbeWith(t.Context(), h.env())

	if !r.Base.Supported || !r.PolicyRouting.Supported {
		t.Fatalf("base/policy should remain supported on 4.19: %+v", r)
	}
	if r.Network.Supported || !slices.Equal(r.Network.Missing, []string{"xt_TPROXY"}) {
		t.Errorf("network = %+v, want missing [xt_TPROXY]", r.Network)
	}
	if r.VPNClient.Supported || !slices.Equal(r.VPNClient.Missing, []string{"xt_TPROXY", "xt_owner"}) {
		t.Errorf("vpnClient = %+v, want missing [xt_TPROXY xt_owner]", r.VPNClient)
	}
	if r.Gateway.Supported || !slices.Equal(r.Gateway.Missing, []string{"xt_TPROXY", "xt_owner"}) {
		t.Errorf("gateway = %+v, want missing [xt_TPROXY xt_owner]", r.Gateway)
	}
	if r.IPv6NAT {
		t.Errorf("ipv6Nat should be false without ip6table_nat")
	}
}

func TestProbeMissingIPSetOnlyDisablesNetwork(t *testing.T) {
	h := newLegacyHost()
	delete(h.tools, "ipset")
	delete(h.paths, "/sys/module/ip_set_hash_net")
	h.files["/proc/net/ip_tables_matches"] = "owner\nmark\nconnmark\nmultiport\nconntrack\naddrtype\niprange\n"

	r := ProbeWith(t.Context(), h.env())
	if !r.Base.Supported || !r.VPNClient.Supported || !r.Gateway.Supported {
		t.Fatalf("only network should be disabled: %+v", r)
	}
	want := []string{"ipset", "xt_set", "ip_set_hash_net"}
	if r.Network.Supported || !slices.Equal(r.Network.Missing, want) {
		t.Errorf("network = %+v, want missing %v", r.Network, want)
	}
}

func TestProbeMissingWireGuardOnlyDisablesVPNClient(t *testing.T) {
	h := newLegacyHost()
	delete(h.paths, "/sys/module/wireguard")

	r := ProbeWith(t.Context(), h.env())
	if !r.Base.Supported || !r.Network.Supported || !r.Gateway.Supported {
		t.Fatalf("only vpnClient should be disabled: %+v", r)
	}
	if r.VPNClient.Supported || !slices.Equal(r.VPNClient.Missing, []string{"wireguard"}) {
		t.Errorf("vpnClient = %+v, want missing [wireguard]", r.VPNClient)
	}
}

func TestProbeMissingConnmarkOnlyDisablesGatewayAndDeduplicates(t *testing.T) {
	h := newLegacyHost()
	h.files["/proc/net/ip_tables_targets"] = "REJECT\nCT\nTPROXY\nREDIRECT\nMARK\n"
	h.files["/proc/net/ip_tables_matches"] = "owner\nmark\nmultiport\nconntrack\naddrtype\niprange\nset\n"

	r := ProbeWith(t.Context(), h.env())
	if !r.Base.Supported || !r.Network.Supported || !r.VPNClient.Supported {
		t.Fatalf("only gateway should be disabled: %+v", r)
	}
	if r.Gateway.Supported || !slices.Equal(r.Gateway.Missing, []string{"xt_connmark"}) {
		t.Errorf("gateway = %+v, want deduplicated [xt_connmark]", r.Gateway)
	}
}

func TestProbeConntrackNetlinkBuiltinFallback(t *testing.T) {
	h := newLegacyHost()
	delete(h.paths, "/sys/module/nf_conntrack_netlink")
	h.conntrackErr = nil

	r := ProbeWith(t.Context(), h.env())
	if !r.Network.Supported || h.conntrackRead != 1 {
		t.Fatalf("expected built-in conntrack netlink fallback to succeed: %+v (reads=%d)", r.Network, h.conntrackRead)
	}
}

func TestProbeMissingBasePropagatesToFeatures(t *testing.T) {
	h := newLegacyHost()
	delete(h.tools, "ip6tables")

	r := ProbeWith(t.Context(), h.env())
	if r.Base.Supported || !slices.Equal(r.Base.Missing, []string{"ip6tables"}) {
		t.Fatalf("base = %+v", r.Base)
	}
	if r.Network.Supported || r.VPNClient.Supported || r.Gateway.Supported {
		t.Fatalf("features must be unsupported when base tools are missing: %+v", r)
	}
}

func TestProbeNFTablesEquivalentsIgnoredOnLegacy(t *testing.T) {
	h := newLegacyHost()
	h.files["/proc/net/ip_tables_targets"] = "REJECT\nCT\nCONNMARK\nREDIRECT\n"
	h.modinfo["nft_tproxy"] = true

	r := ProbeWith(t.Context(), h.env())
	if r.Network.Supported || !slices.Equal(r.Network.Missing, []string{"xt_TPROXY"}) {
		t.Fatalf("legacy backend must not accept nft_tproxy: %+v", r.Network)
	}
}
