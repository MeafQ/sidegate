package hostcap

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"sidegate/internal/netdiag"
)

const probeCommandTimeout = 5 * time.Second

// Feature reports whether one connection kind or host prerequisite is supported.
type Feature struct {
	Supported bool     `json:"supported"`
	Missing   []string `json:"missing,omitempty"`
}

// Equal reports whether f and other carry the same verdict and missing list.
func (f Feature) Equal(other Feature) bool {
	return f.Supported == other.Supported && slices.Equal(f.Missing, other.Missing)
}

func (f Feature) clone() Feature {
	return Feature{Supported: f.Supported, Missing: slices.Clone(f.Missing)}
}

// Report is a read-only snapshot of the console's kernel, netfilter, and tool capabilities.
type Report struct {
	Kernel          string  `json:"kernel"`
	IPTablesBackend string  `json:"iptablesBackend,omitempty"`
	Base            Feature `json:"base"`
	PolicyRouting   Feature `json:"policyRouting"`
	Network         Feature `json:"network"`
	VPNClient       Feature `json:"vpnClient"`
	Gateway         Feature `json:"gateway"`
	IPv6NAT         bool    `json:"ipv6Nat"`
}

// AllSupported returns a Report with every feature available. Tests and non-Linux
// daemon runs use this as their default unless overridden.
func AllSupported() Report {
	return Report{
		Base:          Feature{Supported: true},
		PolicyRouting: Feature{Supported: true},
		Network:       Feature{Supported: true},
		VPNClient:     Feature{Supported: true},
		Gateway:       Feature{Supported: true},
		IPv6NAT:       true,
	}
}

// Clone returns a deep copy of r.
func (r Report) Clone() Report {
	return Report{
		Kernel:          r.Kernel,
		IPTablesBackend: r.IPTablesBackend,
		Base:            r.Base.clone(),
		PolicyRouting:   r.PolicyRouting.clone(),
		Network:         r.Network.clone(),
		VPNClient:       r.VPNClient.clone(),
		Gateway:         r.Gateway.clone(),
		IPv6NAT:         r.IPv6NAT,
	}
}

// Equal reports whether r and other are identical.
func (r Report) Equal(other Report) bool {
	return r.Kernel == other.Kernel &&
		r.IPTablesBackend == other.IPTablesBackend &&
		r.Base.Equal(other.Base) &&
		r.PolicyRouting.Equal(other.PolicyRouting) &&
		r.Network.Equal(other.Network) &&
		r.VPNClient.Equal(other.VPNClient) &&
		r.Gateway.Equal(other.Gateway) &&
		r.IPv6NAT == other.IPv6NAT
}

// Env abstracts the read-only host queries ProbeWith uses. Zero fields fall back to
// the live host.
type Env struct {
	Proc          string
	Sys           string
	Exists        func(path string) bool
	LookPath      func(name string) error
	Run           func(ctx context.Context, name string, args ...string) (string, error)
	Read          func(path string) ([]byte, error)
	DumpConntrack func() error
}

// Probe inspects the live host without changing kernel or filesystem state.
func Probe(ctx context.Context) Report {
	return ProbeWith(ctx, Env{})
}

// ProbeWith inspects a host through env. Any nil callback defaults to the live host.
func ProbeWith(ctx context.Context, env Env) Report {
	p := newProber(env)
	return p.probe(ctx)
}

func runTool(ctx context.Context, name string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, probeCommandTimeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, name, args...).CombinedOutput()
	if err != nil {
		return string(out), fmt.Errorf("%s %s: %w: %s", name, strings.Join(args, " "), err, strings.TrimSpace(string(out)))
	}
	return string(out), nil
}

type prober struct {
	env     Env
	proc    map[string]map[string]bool
	modules map[string]bool
	tables  map[string]bool
	backend string
}

func newProber(env Env) *prober {
	if env.Proc == "" {
		env.Proc = "/proc"
	}
	if env.Sys == "" {
		env.Sys = "/sys"
	}
	if env.Exists == nil {
		env.Exists = func(path string) bool { _, err := os.Stat(path); return err == nil }
	}
	if env.LookPath == nil {
		env.LookPath = func(name string) error { _, err := exec.LookPath(name); return err }
	}
	if env.Run == nil {
		env.Run = runTool
	}
	if env.Read == nil {
		env.Read = os.ReadFile
	}
	if env.DumpConntrack == nil {
		env.DumpConntrack = func() error {
			_, err := netdiag.DumpConntrack(netdiag.AFInet)
			return err
		}
	}
	return &prober{
		env:     env,
		proc:    map[string]map[string]bool{},
		modules: map[string]bool{},
		tables:  map[string]bool{},
	}
}

var iptablesTools = []string{
	"iptables", "iptables-save", "iptables-restore",
	"ip6tables", "ip6tables-save", "ip6tables-restore",
}

type tableSpec struct {
	tool      string // "iptables" or "ip6tables"
	table     string // "filter", "raw", "mangle", "nat"
	legacyMod string // e.g. "iptable_raw", "ip6table_nat"
}

type extSpec struct {
	procFile  string   // under /proc/net
	procName  string   // name as printed in /proc/net/<procFile>
	canonical string   // reported in Missing if unavailable
	mods      []string // legacy / x_tables module names
	nftMods   []string // native nf_tables module equivalents (accepted only on nf_tables)
}

var (
	tblFilter4 = tableSpec{"iptables", "filter", "iptable_filter"}
	tblFilter6 = tableSpec{"ip6tables", "filter", "ip6table_filter"}
	tblRaw4    = tableSpec{"iptables", "raw", "iptable_raw"}
	tblMangle4 = tableSpec{"iptables", "mangle", "iptable_mangle"}
	tblNat4    = tableSpec{"iptables", "nat", "iptable_nat"}
	tblNat6    = tableSpec{"ip6tables", "nat", "ip6table_nat"}

	extReject4   = extSpec{"ip_tables_targets", "REJECT", "ipt_REJECT", []string{"ipt_REJECT"}, []string{"nft_reject_inet", "nft_reject_ipv4"}}
	extReject6   = extSpec{"ip6_tables_targets", "REJECT", "ip6t_REJECT", []string{"ip6t_REJECT"}, []string{"nft_reject_inet", "nft_reject_ipv6"}}
	extMark      = extSpec{"ip_tables_matches", "mark", "xt_mark", []string{"xt_mark"}, nil}
	extAddrtype  = extSpec{"ip_tables_matches", "addrtype", "xt_addrtype", []string{"xt_addrtype"}, nil}
	extCT        = extSpec{"ip_tables_targets", "CT", "xt_CT", []string{"xt_CT"}, nil}
	extTPROXY    = extSpec{"ip_tables_targets", "TPROXY", "xt_TPROXY", []string{"xt_TPROXY"}, []string{"nft_tproxy"}}
	extREDIRECT  = extSpec{"ip_tables_targets", "REDIRECT", "xt_REDIRECT", []string{"xt_REDIRECT", "ipt_REDIRECT"}, []string{"nft_redir"}}
	extCONNMARK  = extSpec{"ip_tables_targets", "CONNMARK", "xt_connmark", []string{"xt_connmark"}, nil}
	extConnmarkM = extSpec{"ip_tables_matches", "connmark", "xt_connmark", []string{"xt_connmark"}, nil}
	extOwner     = extSpec{"ip_tables_matches", "owner", "xt_owner", []string{"xt_owner"}, nil}
	extConntrack = extSpec{"ip_tables_matches", "conntrack", "xt_conntrack", []string{"xt_conntrack"}, []string{"nft_ct"}}
	extMultiport = extSpec{"ip_tables_matches", "multiport", "xt_multiport", []string{"xt_multiport"}, nil}
	extIPRange   = extSpec{"ip_tables_matches", "iprange", "xt_iprange", []string{"xt_iprange"}, nil}
	extSet       = extSpec{"ip_tables_matches", "set", "xt_set", []string{"xt_set"}, nil}
)

func (p *prober) probe(ctx context.Context) Report {
	var r Report
	if out, err := p.env.Run(ctx, "uname", "-r"); err == nil {
		r.Kernel = strings.TrimSpace(out)
	}

	// Policy routing (ip + CONFIG_IP_MULTIPLE_TABLES).
	var policyMissing []string
	if p.env.LookPath("ip") != nil {
		addMissing(&policyMissing, "ip")
	} else if _, err := p.env.Run(ctx, "ip", "rule", "list"); err != nil {
		addMissing(&policyMissing, "ip rule")
	}
	r.PolicyRouting = makeFeature(policyMissing)

	// Check iptables / ip6tables tool presence first.
	var missingTools []string
	for _, tool := range iptablesTools {
		if p.env.LookPath(tool) != nil {
			addMissing(&missingTools, tool)
		}
	}
	if len(missingTools) > 0 {
		r.Base = makeFeature(missingTools)
		r.Network = makeFeature(p.missingWithTools(missingTools, policyMissing, "ipset"))
		r.VPNClient = makeFeature(p.missingWithTools(missingTools, policyMissing, "wg"))
		r.Gateway = makeFeature(p.missingWithTools(missingTools, policyMissing))
		return r
	}

	p.backend = p.detectBackend(ctx)
	r.IPTablesBackend = p.backend
	p.loadProc()

	// Base netfilter: required for Xray's markGuard (Proxy, Port forward, and every other kind).
	var baseMissing []string
	for _, tbl := range []tableSpec{tblFilter4, tblFilter6} {
		if !p.hasTable(ctx, tbl) {
			addMissing(&baseMissing, tbl.legacyMod)
		}
	}
	for _, ext := range []extSpec{extReject4, extReject6, extMark, extAddrtype} {
		if !p.hasExt(ctx, ext) {
			addMissing(&baseMissing, ext.canonical)
		}
	}
	r.Base = makeFeature(baseMissing)

	// Network routing: FakeIP DNS + ipset + transparent TCP/UDP relay + scoped conntrack cleanup.
	netMissing := inheritMissing(baseMissing, policyMissing)
	if p.env.LookPath("ipset") != nil {
		addMissing(&netMissing, "ipset")
	}
	for _, tbl := range []tableSpec{tblRaw4, tblMangle4, tblNat4} {
		if !p.hasTable(ctx, tbl) {
			addMissing(&netMissing, tbl.legacyMod)
		}
	}
	for _, ext := range []extSpec{extCT, extTPROXY, extREDIRECT, extConntrack, extIPRange, extSet} {
		if !p.hasExt(ctx, ext) {
			addMissing(&netMissing, ext.canonical)
		}
	}
	if !p.hasModule(ctx, "ip_set_hash_net") {
		addMissing(&netMissing, "ip_set_hash_net")
	}
	if !p.hasConntrackNetlink(ctx) {
		addMissing(&netMissing, "nf_conntrack_netlink")
	}
	r.Network = makeFeature(netMissing)
	r.IPv6NAT = p.hasTable(ctx, tblNat6)

	// VPN Client: kernel WireGuard links + TPROXY + coreGuard owner/multiport.
	vpnMissing := inheritMissing(baseMissing, policyMissing)
	if p.env.LookPath("wg") != nil {
		addMissing(&vpnMissing, "wg")
	}
	if !p.hasModule(ctx, "wireguard") {
		addMissing(&vpnMissing, "wireguard")
	}
	for _, tbl := range []tableSpec{tblRaw4, tblMangle4} {
		if !p.hasTable(ctx, tbl) {
			addMissing(&vpnMissing, tbl.legacyMod)
		}
	}
	for _, ext := range []extSpec{extCT, extTPROXY, extOwner, extMultiport} {
		if !p.hasExt(ctx, ext) {
			addMissing(&vpnMissing, ext.canonical)
		}
	}
	r.VPNClient = makeFeature(vpnMissing)

	// UniFi OS (Gateway services exit): TPROXY + owner/connmark/conntrack/multiport.
	gwMissing := inheritMissing(baseMissing, policyMissing)
	for _, tbl := range []tableSpec{tblRaw4, tblMangle4} {
		if !p.hasTable(ctx, tbl) {
			addMissing(&gwMissing, tbl.legacyMod)
		}
	}
	for _, ext := range []extSpec{extCT, extTPROXY, extCONNMARK, extConnmarkM, extOwner, extConntrack, extMultiport} {
		if !p.hasExt(ctx, ext) {
			addMissing(&gwMissing, ext.canonical)
		}
	}
	r.Gateway = makeFeature(gwMissing)

	return r
}

func (p *prober) missingWithTools(baseTools, policyMissing []string, extraTools ...string) []string {
	out := inheritMissing(baseTools, policyMissing)
	for _, tool := range extraTools {
		if p.env.LookPath(tool) != nil {
			addMissing(&out, tool)
		}
	}
	return out
}

func (p *prober) detectBackend(ctx context.Context) string {
	out, err := p.env.Run(ctx, "iptables", "--version")
	if err != nil {
		return ""
	}
	switch {
	case strings.Contains(out, "(nf_tables)"):
		return "nf_tables"
	case strings.Contains(out, "(legacy)"):
		return "legacy"
	default:
		return ""
	}
}

func (p *prober) loadProc() {
	for _, name := range []string{
		"ip_tables_names", "ip_tables_targets", "ip_tables_matches",
		"ip6_tables_names", "ip6_tables_targets", "ip6_tables_matches",
	} {
		raw, err := p.env.Read(filepath.Join(p.env.Proc, "net", name))
		if err != nil {
			continue
		}
		set := map[string]bool{}
		for f := range strings.FieldsSeq(string(raw)) {
			set[f] = true
		}
		p.proc[name] = set
	}
}

func (p *prober) hasModule(ctx context.Context, mod string) bool {
	if ok, seen := p.modules[mod]; seen {
		return ok
	}
	ok := p.env.Exists(filepath.Join(p.env.Sys, "module", mod))
	if !ok {
		_, err := p.env.Run(ctx, "modinfo", mod)
		ok = err == nil
	}
	p.modules[mod] = ok
	return ok
}

func (p *prober) hasTable(ctx context.Context, tbl tableSpec) bool {
	key := tbl.tool + ":" + tbl.table
	if ok, seen := p.tables[key]; seen {
		return ok
	}
	procFile := "ip_tables_names"
	if tbl.tool == "ip6tables" {
		procFile = "ip6_tables_names"
	}
	ok := p.proc[procFile][tbl.table] || p.hasModule(ctx, tbl.legacyMod)
	if !ok && p.backend == "nf_tables" {
		if tbl.table == "nat" {
			ok = p.hasModule(ctx, "nft_chain_nat")
		} else {
			ok = p.hasModule(ctx, "nf_tables") || p.saveHasTable(ctx, tbl.tool, tbl.table)
		}
	}
	p.tables[key] = ok
	return ok
}

func (p *prober) saveHasTable(ctx context.Context, tool, table string) bool {
	out, err := p.env.Run(ctx, tool+"-save", "-t", table)
	if err != nil {
		return false
	}
	want := "*" + table
	for line := range strings.Lines(out) {
		if strings.TrimSpace(line) == want {
			return true
		}
	}
	return false
}

func (p *prober) hasExt(ctx context.Context, ext extSpec) bool {
	if p.proc[ext.procFile][ext.procName] {
		return true
	}
	for _, mod := range ext.mods {
		if p.hasModule(ctx, mod) {
			return true
		}
	}
	if p.backend == "nf_tables" {
		for _, mod := range ext.nftMods {
			if p.hasModule(ctx, mod) {
				return true
			}
		}
	}
	return false
}

func (p *prober) hasConntrackNetlink(ctx context.Context) bool {
	if p.hasModule(ctx, "nf_conntrack_netlink") {
		return true
	}
	// Monolithic kernels with CONFIG_NF_CT_NETLINK=y may expose neither /sys/module nor modinfo.
	return p.env.DumpConntrack() == nil
}

func inheritMissing(groups ...[]string) []string {
	var out []string
	for _, g := range groups {
		for _, item := range g {
			addMissing(&out, item)
		}
	}
	return out
}

func addMissing(dst *[]string, item string) {
	if !slices.Contains(*dst, item) {
		*dst = append(*dst, item)
	}
}

func makeFeature(missing []string) Feature {
	if len(missing) == 0 {
		return Feature{Supported: true}
	}
	return Feature{Supported: false, Missing: missing}
}
