package hostcap

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
)

const checks = "filter4 filter6 raw_ct mangle_tproxy nat_redirect iprange ipset_hash_net xt_set wireguard owner4 owner6 multiport connmark"

type fakeHost struct {
	backend, absent, reject, skip string
	ruleErr, nsErr, dumpErr       error
}

func (h fakeHost) probe(t *testing.T) Report {
	t.Helper()
	var runs int
	r := ProbeWith(t.Context(), Env{
		LookPath: func(name string) error {
			if slices.Contains(strings.Fields(h.absent), name) {
				return exec.ErrNotFound
			}
			return nil
		},
		Run: func(_ context.Context, name string, args ...string) (string, error) {
			switch name + " " + strings.Join(args, " ") {
			case "uname -r":
				return "6.8.0-generic\n", nil
			case "iptables --version":
				return "iptables v1.8.10 (" + h.backend + ")\n", nil
			case "ip -N rule show":
				return "", h.ruleErr
			case "unshare -n sh -c " + scratchScript:
				runs++
				var out strings.Builder
				for id := range strings.FieldsSeq(checks) {
					if id == h.skip {
						continue
					}
					status := "OK"
					if slices.Contains(strings.Fields(h.reject), id) {
						status = "FAIL"
					}
					fmt.Fprintln(&out, status, id)
				}
				return out.String(), h.nsErr
			default:
				t.Fatalf("unexpected host command: %s %v", name, args)
				return "", nil
			}
		},
		DumpConntrack: func() error { return h.dumpErr },
	})
	if runs != 1 && h.absent != "unshare" {
		t.Fatalf("ran %d namespace probes", runs)
	}
	return r
}

func TestProbeFull(t *testing.T) {
	for _, backend := range []string{"legacy", "nf_tables"} {
		r := fakeHost{backend: backend}.probe(t)
		want := AllSupported()
		want.Kernel, want.IPTablesBackend = "6.8.0-generic", backend
		if !r.Equal(want) {
			t.Errorf("probe = %+v", r)
		}
	}
}

func TestProbePrerequisites(t *testing.T) {
	for _, tc := range []struct {
		name                  string
		host                  fakeHost
		network, vpn, gateway string
	}{
		{"nft without compat", fakeHost{backend: "nf_tables", reject: "mangle_tproxy xt_set"}, "xt_TPROXY xt_set", "xt_TPROXY", "xt_TPROXY"},
		{"raw", fakeHost{reject: "raw_ct"}, "xt_CT", "xt_CT", "xt_CT"},
		{"network matches", fakeHost{reject: "nat_redirect iprange"}, "xt_REDIRECT xt_iprange", "", ""},
		{"ipset", fakeHost{absent: "ipset", reject: "ipset_hash_net xt_set"}, "ipset", "", ""},
		{"hash:net", fakeHost{reject: "ipset_hash_net", skip: "xt_set"}, "ip_set_hash_net", "", ""},
		{"wireguard", fakeHost{reject: "wireguard"}, "", "wireguard", ""},
		{"wg", fakeHost{absent: "wg"}, "", "wg", ""},
		{"owner", fakeHost{reject: "owner4 owner6"}, "", "xt_owner", "xt_owner"},
		{"IPv6 owner", fakeHost{reject: "owner6"}, "", "", "xt_owner"},
		{"multiport", fakeHost{reject: "multiport"}, "", "xt_multiport", "xt_multiport"},
		{"connmark", fakeHost{reject: "connmark"}, "", "", "xt_connmark"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := tc.host.probe(t)
			feature := func(s string) Feature { return Feature{Supported: s == "", Missing: strings.Fields(s)} }
			if !r.Base.Supported || !r.PolicyRouting.Supported || !r.Network.Equal(feature(tc.network)) ||
				!r.VPNClient.Equal(feature(tc.vpn)) || !r.Gateway.Equal(feature(tc.gateway)) {
				t.Fatalf("%+v", r)
			}
		})
	}
}

func TestProbeSharedRequirements(t *testing.T) {
	for _, tool := range strings.Fields("iptables iptables-save iptables-restore ip6tables ip6tables-save ip6tables-restore ip") {
		r := fakeHost{absent: tool}.probe(t)
		shared := r.Base
		if tool == "ip" {
			shared = r.PolicyRouting
		}
		if !shared.Equal(missing(tool)) || !r.Network.Equal(shared) || !r.VPNClient.Equal(shared) || !r.Gateway.Equal(shared) {
			t.Errorf("without %s: %+v", tool, r)
		}
	}
	for id, tool := range map[string]string{"filter4": "iptables", "filter6": "ip6tables"} {
		r := fakeHost{reject: id}.probe(t)
		if !r.Base.Equal(missing(tool+" filter/mark/addrtype/REJECT")) || !r.Network.ConfirmedUnsupported() ||
			!r.VPNClient.ConfirmedUnsupported() || !r.Gateway.ConfirmedUnsupported() {
			t.Errorf("%s: %+v", id, r)
		}
	}
	r := fakeHost{ruleErr: fmt.Errorf("Operation not supported: %w", &exec.ExitError{})}.probe(t)
	if !r.Base.Supported || !r.PolicyRouting.Equal(missing("ip -N rule")) || !r.Network.Equal(r.PolicyRouting) || !r.Gateway.Equal(r.PolicyRouting) || !r.VPNClient.Equal(r.PolicyRouting) {
		t.Fatalf("policy routing: %+v", r)
	}
}

func TestProbeIndeterminate(t *testing.T) {
	for _, h := range []fakeHost{
		{absent: "unshare"},
		{nsErr: syscall.EPERM},
		{nsErr: syscall.ENOSYS},
		{nsErr: context.DeadlineExceeded},
		{ruleErr: context.DeadlineExceeded},
		{ruleErr: syscall.EPERM},
		{ruleErr: errors.New("fork/exec /sbin/ip: resource temporarily unavailable")},
	} {
		r := h.probe(t)
		shared := r.Base
		if h.ruleErr != nil {
			shared = r.PolicyRouting
		}
		if shared.Supported || !shared.Indeterminate || shared.ConfirmedUnsupported() || len(shared.Missing) == 0 ||
			!r.Network.Equal(shared) || !r.VPNClient.Equal(shared) || !r.Gateway.Equal(shared) {
			t.Errorf("%+v: %+v", h, r)
		}
	}
	r := fakeHost{nsErr: syscall.EPERM, absent: "wg"}.probe(t)
	if !r.VPNClient.Equal(missing("wg")) || !r.Network.Indeterminate {
		t.Errorf("confirmed missing tool: %+v", r)
	}
	r = fakeHost{skip: "connmark"}.probe(t)
	if !r.Gateway.Indeterminate || !r.Network.Supported || !r.VPNClient.Supported {
		t.Errorf("incomplete results: %+v", r)
	}
	copy := r.Clone()
	if !copy.Equal(r) {
		t.Fatal("clone changed report")
	}
	copy.Gateway.Indeterminate = false
	if copy.Equal(r) {
		t.Fatal("Equal omitted indeterminate")
	}
	copy.Gateway.Missing[0] = "changed"
	if r.Gateway.Missing[0] == "changed" {
		t.Fatal("clone shares reasons")
	}
}

func TestProbeConntrack(t *testing.T) {
	for _, err := range []error{syscall.EPROTONOSUPPORT, syscall.ENOENT, syscall.EAFNOSUPPORT} {
		r := fakeHost{dumpErr: fmt.Errorf("dump: %w", err)}.probe(t)
		if !r.Network.Equal(missing("nf_conntrack_netlink")) || !r.VPNClient.Supported || !r.Gateway.Supported {
			t.Errorf("%v: %+v", err, r)
		}
	}
	for _, err := range []error{syscall.EPERM, context.DeadlineExceeded, syscall.EAGAIN} {
		r := fakeHost{dumpErr: err}.probe(t)
		if !r.Network.Equal(unknown("conntrack dump: "+err.Error())) || !r.Gateway.Supported || !r.VPNClient.Supported {
			t.Errorf("%v: %+v", err, r)
		}
	}
}

// The shell sees only these stand-ins. A rejection must not suppress later tests.
func TestScratchScript(t *testing.T) {
	dir := t.TempDir()
	const restore = `
	[ "$*" = "-w 5 --noflush" ] || exit 1
	read -r table
	read -r rule
	case "$rule" in
		*"--match-set sg_probe dst"*) [ -f created ] || exit 1 ;;
		*TPROXY*) exit 1 ;;
	esac
	while read -r line; do [ "$line" = COMMIT ] && exit 0; done
	exit 1
`
	for name, script := range map[string]string{
		"ipset":            `[ "$*" = "create sg_probe hash:net family inet" ] && : > created`,
		"ip":               `[ "$*" = "link add sg_wg_probe type wireguard" ]`,
		"iptables-restore": restore, "ip6tables-restore": restore,
	} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte("#!/bin/sh\n"+script), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	cmd := exec.Command("sh", "-c", scratchScript)
	cmd.Dir = dir
	cmd.Env = []string{"PATH=" + dir}
	out, err := cmd.CombinedOutput()
	var want strings.Builder
	for id := range strings.FieldsSeq(checks) {
		if id == "mangle_tproxy" {
			fmt.Fprintln(&want, "FAIL", id)
		} else {
			fmt.Fprintln(&want, "OK", id)
		}
	}
	if err != nil || string(out) != want.String() {
		t.Fatalf("shell: %v\n%s", err, out)
	}
}
