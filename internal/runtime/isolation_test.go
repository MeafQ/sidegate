package runtime

import (
	"fmt"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"sidegate/internal/domain"
)

// besideNetwork gives r's gateway a Block-default Network on br20 beside slot1, its interception in place,
// and returns the plan of both. A restore changes nothing and is recorded.
func (r *passRig) besideNetwork(generation uint64) *Plan {
	r.t.Helper()
	network := smartTarget(r.t, "")
	network.Selection, network.Rules = domain.Blocked(), nil
	plan, err := NewPlan(generation, []SlotTarget{workerTarget(workerSlot("slot1", 1), domain.Serving(testRef("srv")), Passage{}), network}, r.servers, nil)
	if err != nil {
		r.t.Fatal(err)
	}
	m, err := r.w.dns.compileIPs(network, nil)
	if err != nil {
		r.t.Fatal(err)
	}
	r.w.dns.bound[smartBridgeKey{"dns", "br20"}] = &smartBinding{bridge: network.Bridges[0], a: network.Slot.Allocation, relay: &testSmartRelay{},
		ipMatcher: m, selection: network.Selection, flushed: ipSetName(m)}
	want := plan.kernel(func(SlotTarget) bool { return false }, true)
	for i := range want.slots {
		if want.slots[i].Allocation.IsSmartDNS() {
			want.slots[i].ipMatcher, want.slots[i].guarded = m, true
		}
	}
	spec := r.w.kernel.render(want)
	for _, tool := range []string{"iptables", "ip6tables"} {
		r.write("kernel/"+tool, saveOf(spec, tool))
		r.write("bin/"+tool+"-restore", "#!/bin/sh\ncat >>"+r.dir+"/restored\n")
	}
	r.write("kernel/rules", strings.Join(append(spec.rules, spec.wan[0].rules...), "\n")+"\n")
	r.write("kernel/rules6", strings.Join(spec.wan[1].rules, "\n")+"\n")
	r.write("kernel/guard", wanGuardDump(spec.wan[0]))
	r.write("kernel/guard6", wanGuardDump(spec.wan[1]))
	r.write("sys/"+wanSink+"/netdev_group", fmt.Sprintf("%d\n", linkGroup))
	r.write("sys/"+wanSink+"/flags", "0x91\n")
	r.write("bin/ipset", fmt.Sprintf("#!/bin/sh\nprintf 'Name: %s\\nReferences: 9\\nNumber of entries: %d\\n'\n", ipSetName(m), len(m.CandidateCIDRs())))
	return &plan
}

// A fault of one VPN Client's link closes that client's gate at most. The Network beside it stays as it
// was: nothing of it is fenced or written, and it reads as ready.
func TestAVPNClientsFaultFencesNoNetwork(t *testing.T) {
	for _, c := range []struct {
		name       string
		fault      func(r *passRig)
		says       string
		rides      bool // slot1's own gate stays up until its link is unread past readBound.
		leftAsItIs bool // The link is no longer ours to close.
	}{
		{name: "wg can't read its link", fault: func(r *passRig) { r.write("bin/wg", "#!/bin/sh\necho wedged >&2\nexit 1\n") },
			says: "wg show pxa1 dump: exit status 1: wedged", rides: true},
		{name: "all.rp_filter is set", fault: func(r *passRig) { r.write("proc/all/rp_filter", "1\n") },
			says: "kernel conflicts: net.ipv4.conf.all.rp_filter is 1, pxa links need 0"},
		{name: "its link is another program's", fault: func(r *passRig) { r.write("sys/pxa1/netdev_group", "4242\n") },
			says: "kernel conflicts: link pxa1 exists and is not ours", leftAsItIs: true},
	} {
		t.Run(c.name, func(t *testing.T) {
			r := newPassRig(t, true)
			plan := r.besideNetwork(1)
			check := func(up bool, says string) {
				t.Helper()
				report, err := r.pass(plan)
				network := report.Slots[1]
				if network.Phase != Ready || network.ErrorCode != "" || !network.SmartDNS.ProxyReady {
					t.Errorf("the Network reads %v %q %+v", network.Phase, network.ErrorCode, network.SmartDNS)
				}
				if written, _ := os.ReadFile(r.dir + "/restored"); len(written) != 0 {
					t.Errorf("iptables written:\n%s", written)
				}
				if says == "" && err != nil || says != "" && (err == nil || !strings.Contains(err.Error(), says)) {
					t.Errorf("error %v, want %q", err, says)
				}
				if r.up() != up {
					t.Errorf("pxa1 up %t, want %t: steps %q", r.up(), up, report.Steps)
				}
			}
			check(true, "")
			c.fault(r)
			check(c.rides || c.leftAsItIs, c.says)
			if c.rides {
				r.w.gateReads["pxa1"] = readClock{time.Now().Add(-readBound - time.Second)}
				check(false, "gate pxa1 closed: its state unread for over 30s")
			}
		})
	}
}

// Another program holds pxa1. Its traffic is not the slot's, so nothing new of ours names it, and the
// rest of the kernel still converges. What a link of ours that left the group had stays, which keeps its
// traffic off the WAN.
func TestALinkSomeoneElseHoldsGetsNothingNew(t *testing.T) {
	for _, standing := range []bool{false, true} {
		k := &kernel{}
		want := k.render(kernelWant{slots: []plumbing{labPlumbing(1, true), labPlumbing(2, true)}, core: true})
		have := observed(k.render(kernelWant{slots: []plumbing{labPlumbing(2, false)}, core: true}))
		if standing {
			have = observed(want)
			delete(have.links, "pxa1")
		}
		have.foreign, have.chainsRead = []string{"pxa1"}, true
		want.withhold(have)
		for ref, lines := range want.chains {
			for _, line := range lines {
				if slices.Contains(want.slotLines["slot1"][ref], line) != standing && strings.Contains(line, "pxa1") {
					t.Errorf("standing %t: %s holds %q", standing, ref.chain, line)
				}
			}
			if !containsRun(lines, want.slotLines["slot2"][ref]) {
				t.Errorf("standing %t: %s lost slot2's lines: %q", standing, ref.chain, lines)
			}
		}
		if slices.Contains(want.rules, ingressRule("pxa1")) != standing || !slices.Contains(want.rules, ingressRule("pxa2")) {
			t.Errorf("standing %t: rules %q", standing, want.rules)
		}
		for _, c := range diff(want, have) {
			if strings.Contains(c.String(), "pxa1") {
				t.Errorf("standing %t: %s", standing, c)
			}
		}
	}
}
