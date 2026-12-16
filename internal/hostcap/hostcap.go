// Package hostcap checks the tools and kernel operations Sidegate uses.
package hostcap

import (
	"context"
	"errors"
	"fmt"
	"os/exec"
	"slices"
	"strings"
	"syscall"
	"time"

	"sidegate/internal/netdiag"
)

// Feature separates a rejected prerequisite from a probe that could not run.
// Missing lists confirmed gaps, or the reasons an indeterminate probe failed.
type Feature struct {
	Supported     bool     `json:"supported"`
	Indeterminate bool     `json:"indeterminate,omitempty"`
	Missing       []string `json:"missing,omitempty"`
}

func (f Feature) ConfirmedUnsupported() bool { return !f.Supported && !f.Indeterminate }

func (f Feature) Equal(other Feature) bool {
	return f.Supported == other.Supported && f.Indeterminate == other.Indeterminate && slices.Equal(f.Missing, other.Missing)
}

func (f Feature) clone() Feature {
	f.Missing = slices.Clone(f.Missing)
	return f
}

// Report describes the console's shared prerequisites and each optional connection kind.
type Report struct {
	Kernel          string  `json:"kernel"`
	IPTablesBackend string  `json:"iptablesBackend,omitempty"`
	Base            Feature `json:"base"`
	PolicyRouting   Feature `json:"policyRouting"`
	Network         Feature `json:"network"`
	VPNClient       Feature `json:"vpnClient"`
	Gateway         Feature `json:"gateway"`
}

func AllSupported() Report {
	return uniform(Feature{Supported: true})
}

func Pending() Report {
	return uniform(Feature{Indeterminate: true})
}

func uniform(f Feature) Report {
	return Report{Base: f, PolicyRouting: f, Network: f, VPNClient: f, Gateway: f}
}

func (r Report) Clone() Report {
	r.Base, r.PolicyRouting = r.Base.clone(), r.PolicyRouting.clone()
	r.Network, r.VPNClient, r.Gateway = r.Network.clone(), r.VPNClient.clone(), r.Gateway.clone()
	return r
}

func (r Report) Equal(other Report) bool {
	return r.Kernel == other.Kernel && r.IPTablesBackend == other.IPTablesBackend &&
		r.Base.Equal(other.Base) && r.PolicyRouting.Equal(other.PolicyRouting) &&
		r.Network.Equal(other.Network) && r.VPNClient.Equal(other.VPNClient) && r.Gateway.Equal(other.Gateway)
}

// Env supplies all host interaction. Only unshare runs mutating commands.
type Env struct {
	LookPath      func(name string) error
	Run           func(ctx context.Context, name string, args ...string) (string, error)
	DumpConntrack func() error
}

func Probe(ctx context.Context) Report {
	return ProbeWith(ctx, Env{
		LookPath: func(name string) error { _, err := exec.LookPath(name); return err },
		Run:      runTool,
		DumpConntrack: func() error {
			_, err := netdiag.DumpConntrack(netdiag.AFInet)
			return err
		},
	})
}

func runTool(ctx context.Context, name string, args ...string) (string, error) {
	timeout := 5 * time.Second
	if name == "unshare" {
		timeout = 20 * time.Second
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.WaitDelay = time.Second
	out, err := cmd.Output()
	if ctx.Err() != nil {
		return "", ctx.Err()
	}
	if exit, ok := errors.AsType[*exec.ExitError](err); ok && len(exit.Stderr) > 0 {
		return "", fmt.Errorf("%s: %w", strings.TrimSpace(string(exit.Stderr)), err)
	}
	return string(out), err
}

func missing(name string) Feature { return Feature{Missing: []string{name}} }

func unknown(reason string) Feature {
	return Feature{Indeterminate: true, Missing: []string{reason}}
}

// One confirmed gap is decisive even if another check couldn't run. Keep
// probe diagnostics out of the list of missing prerequisites in that case.
func requires(parts ...Feature) Feature {
	var gaps, failures []string
	confirmed, uncertain := false, false
	for _, p := range parts {
		if p.Supported {
			continue
		}
		list := &gaps
		if p.Indeterminate {
			list = &failures
			uncertain = true
		} else {
			confirmed = true
		}
		for _, name := range p.Missing {
			if !slices.Contains(*list, name) {
				*list = append(*list, name)
			}
		}
	}
	if confirmed {
		return Feature{Missing: gaps}
	}
	return Feature{Supported: !uncertain, Indeterminate: uncertain, Missing: failures}
}

func ProbeWith(ctx context.Context, env Env) Report {
	var r Report
	if out, err := env.Run(ctx, "uname", "-r"); err == nil {
		r.Kernel = strings.TrimSpace(out)
	}
	if out, err := env.Run(ctx, "iptables", "--version"); err == nil {
		switch {
		case strings.Contains(out, "(nf_tables)"):
			r.IPTablesBackend = "nf_tables"
		case strings.Contains(out, "(legacy)"):
			r.IPTablesBackend = "legacy"
		}
	}
	r.PolicyRouting = env.policyRouting(ctx)
	check := env.scratch(ctx)
	tool := func(name string) Feature {
		if env.LookPath(name) != nil {
			return missing(name)
		}
		return Feature{Supported: true}
	}
	r.Base = requires(tool("iptables"), tool("iptables-save"), tool("iptables-restore"),
		tool("ip6tables"), tool("ip6tables-save"), tool("ip6tables-restore"))
	if r.Base.Supported {
		r.Base = requires(check("filter4", "iptables filter/mark/addrtype/REJECT"),
			check("filter6", "ip6tables filter/mark/addrtype/REJECT"))
	}
	// A missing restore binary would make every rule look rejected.
	if r.Base.ConfirmedUnsupported() || r.PolicyRouting.ConfirmedUnsupported() {
		shared := requires(r.Base, r.PolicyRouting)
		r.Network = requires(shared, tool("ipset"))
		r.VPNClient = requires(shared, tool("wg"))
		r.Gateway = shared
		return r
	}

	shared := requires(r.Base, r.PolicyRouting, check("raw_ct", "xt_CT"), check("mangle_tproxy", "xt_TPROXY"))
	set := tool("ipset")
	if set.Supported {
		set = check("ipset_hash_net", "ip_set_hash_net")
		if set.Supported {
			set = check("xt_set", "xt_set")
		}
	}
	r.Network = requires(shared, check("nat_redirect", "xt_REDIRECT"), check("iprange", "xt_iprange"),
		set, conntrack(env.DumpConntrack()))
	control := requires(shared, check("owner4", "xt_owner"), check("multiport", "xt_multiport"))
	r.VPNClient = requires(control, tool("wg"), check("wireguard", "wireguard"))
	r.Gateway = requires(control, check("owner6", "xt_owner"), check("connmark", "xt_connmark"))
	return r
}

func (env Env) policyRouting(ctx context.Context) Feature {
	if env.LookPath("ip") != nil {
		return missing("ip")
	}
	_, err := env.Run(ctx, "ip", "-N", "rule", "show")
	if err == nil {
		return Feature{Supported: true}
	}
	if _, ok := errors.AsType[*exec.ExitError](err); ok {
		return missing("ip -N rule")
	}
	return unknown("ip -N rule show: " + err.Error())
}

func conntrack(err error) Feature {
	switch {
	case err == nil:
		return Feature{Supported: true}
	case errors.Is(err, syscall.EPROTONOSUPPORT), errors.Is(err, syscall.ENOENT),
		errors.Is(err, syscall.EAFNOSUPPORT), errors.Is(err, syscall.EOPNOTSUPP), errors.Is(err, netdiag.ErrUnsupported):
		return missing("nf_conntrack_netlink")
	default:
		return unknown("conntrack dump: " + err.Error())
	}
}

// A failed namespace launch, timeout or missing result says nothing about
// whether the kernel would accept the operation.
func (env Env) scratch(ctx context.Context) func(id, name string) Feature {
	if env.LookPath("unshare") != nil {
		return func(string, string) Feature { return unknown("unshare not found") }
	}
	out, err := env.Run(ctx, "unshare", "-n", "sh", "-c", scratchScript)
	results := make(map[string]string)
	for line := range strings.Lines(out) {
		status, id, _ := strings.Cut(strings.TrimSpace(line), " ")
		results[id] = status
	}
	return func(id, name string) Feature {
		if err != nil {
			return unknown("unshare -n: " + err.Error())
		}
		switch results[id] {
		case "OK":
			return Feature{Supported: true}
		case "FAIL":
			return missing(name)
		default:
			return unknown("unshare -n: no result for " + id)
		}
	}
}

// Commit each payload on its actual hook in one disposable network namespace.
// No packet crosses the chains. Only xt_set depends on a preceding operation.
const scratchScript = `
check() {
	id=$1
	shift
	if "$@" >/dev/null 2>&1; then
		echo "OK $id"
	else
		echo "FAIL $id"
		return 1
	fi
}
check filter4 iptables-restore -w 5 --noflush <<'RULES'
*filter
-A OUTPUT -m mark --mark 0x2000/0x2000 -m addrtype --dst-type LOCAL -j REJECT --reject-with icmp-port-unreachable
COMMIT
RULES
check filter6 ip6tables-restore -w 5 --noflush <<'RULES'
*filter
-A OUTPUT -m mark --mark 0x2000/0x2000 -m addrtype --dst-type LOCAL -j REJECT --reject-with icmp6-port-unreachable
COMMIT
RULES
check raw_ct iptables-restore -w 5 --noflush <<'RULES'
*raw
-A PREROUTING -j CT --notrack
COMMIT
RULES
check mangle_tproxy iptables-restore -w 5 --noflush <<'RULES'
*mangle
-A PREROUTING -p tcp -j TPROXY --on-port 12345 --on-ip 127.0.0.1 --tproxy-mark 0x169
COMMIT
RULES
check nat_redirect iptables-restore -w 5 --noflush <<'RULES'
*nat
-A PREROUTING -p udp -m udp --dport 53 -m conntrack --ctdir ORIGINAL -j REDIRECT --to-ports 53101
COMMIT
RULES
check iprange iptables-restore -w 5 --noflush <<'RULES'
*mangle
-A PREROUTING -m iprange --src-range 192.0.2.1-192.0.2.10 -j RETURN
COMMIT
RULES
if check ipset_hash_net ipset create sg_probe hash:net family inet; then
	check xt_set iptables-restore -w 5 --noflush <<'RULES'
*mangle
-A PREROUTING -m set --match-set sg_probe dst -j RETURN
COMMIT
RULES
fi
check wireguard ip link add sg_wg_probe type wireguard
check owner4 iptables-restore -w 5 --noflush <<'RULES'
*filter
-A OUTPUT -m owner --uid-owner 0 -j RETURN
COMMIT
RULES
check owner6 ip6tables-restore -w 5 --noflush <<'RULES'
*filter
-A OUTPUT -m owner --gid-owner 0 -j REJECT
COMMIT
RULES
check multiport iptables-restore -w 5 --noflush <<'RULES'
*filter
-A OUTPUT -p udp -m multiport --dports 51831:51838 -j RETURN
COMMIT
RULES
check connmark iptables-restore -w 5 --noflush <<'RULES'
*mangle
-A OUTPUT -m conntrack --ctstate NEW -j CONNMARK --set-xmark 0x1/0x1
-A OUTPUT -m connmark --mark 0x1/0x1 -j MARK --set-xmark 0x169/0x169
COMMIT
RULES
exit 0
`
