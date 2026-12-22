//go:build linux && lab

package runtime

import (
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"slices"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"

	"sidegate/internal/domain"
)

func labWGKey(t *testing.T) (private, public string) {
	t.Helper()
	key, err := ecdh.X25519().GenerateKey(rand.Reader)
	labCheck(t, err)
	raw := key.Bytes()
	raw[0], raw[31] = raw[0]&248, raw[31]&127|64 // As the kernel stores and reads it back.
	return base64.StdEncoding.EncodeToString(raw), base64.StdEncoding.EncodeToString(key.PublicKey().Bytes())
}

// labClient is a VPN Client as UniFi makes one, with dst routed to it.
func labClient(t *testing.T, name, addr, private, peer, endpoint, dst string) {
	t.Helper()
	file := filepath.Join(t.TempDir(), "key")
	labCheck(t, os.WriteFile(file, []byte(private), 0o600))
	labCommand(t, "ip", "link", "add", name, "type", "wireguard")
	labCommand(t, "wg", "set", name, "private-key", file, "peer", peer, "allowed-ips", "0.0.0.0/0", "endpoint", endpoint)
	labCommand(t, "ip", "addr", "add", addr, "dev", name)
	labCommand(t, "ip", "link", "set", name, "up")
	labCommand(t, "sysctl", "-qw", "net.ipv4.conf."+name+".rp_filter=2")
	labCommand(t, "ip", "route", "add", dst+"/32", "dev", name)
	labCommand(t, "iptables", "-t", "nat", "-A", "POSTROUTING", "-o", name, "-j", "MASQUERADE")
}

// A VPN Client refuses the QUIC and pings its exit can't carry and takes the rest. With the refusals gone
// its link still holds both off the WAN. The owner's own client is left as UniFi made it.
func TestVPNClientRefusalLive(t *testing.T) {
	l := newSmartLab(t, "")
	const routed, own, inTunnel = "203.0.113.81", "203.0.113.83", "10.70.1.2"
	labCommand(t, "sysctl", "-qw", "net.ipv4.conf.all.rp_filter=0")
	hostKey, hostPublic := labWGKey(t)
	clientKey, clientPublic := labWGKey(t)
	ownKey, _ := labWGKey(t)
	_, stranger := labWGKey(t)

	// UniFi numbers its links itself, so the slot's client isn't wgclt1.
	labClient(t, "wgclt5", inTunnel+"/32", clientKey, hostPublic, "127.0.0.1:51831", routed)
	labClient(t, "wgclt1", "10.99.0.2/32", ownKey, stranger, "127.0.0.1:9", own)
	p := labPlumbing(1, true)
	p.HostKey, p.Allocation.Keys.ClientPublic = domain.NewSecret(hostKey), clientPublic

	k := l.w.kernel
	pass := func(slots ...plumbing) kernelObs {
		t.Helper()
		want := kernelWant{slots: slots}
		have := k.observe(t.Context(), k.render(want))
		labCheck(t, have.readErr)
		want.local, want.addrs = have.local, have.addrs
		spec := k.render(want)
		k.readLinks(t.Context(), spec, &have)
		after, _, err := k.converge(t.Context(), spec, have, func(context.Context, domain.SlotID) error {
			labCommand(t, "ip", "link", "set", "pxa1", "up")
			return nil
		})
		labCheck(t, errors.Join(err, after.readErr))
		if c := diff(spec, after); len(c) != 0 {
			t.Fatalf("the pass left %q to do", kinds(c))
		}
		return after
	}
	udp := func(dst, port string) string {
		t.Helper()
		c := l.peer.dial(t, "udp", net.JoinHostPort(dst, port))
		sendLab(t, c, []byte("datagram"))
		labCheck(t, c.SetReadDeadline(time.Now().Add(500*time.Millisecond)))
		switch _, err := c.Read(make([]byte, 1)); {
		case errors.Is(err, syscall.ECONNREFUSED):
			return "refused"
		case errors.Is(err, os.ErrDeadlineExceeded):
			return "silence"
		default:
			return fmt.Sprint(err)
		}
	}
	check := func(stage, dst, quic, ping string) {
		t.Helper()
		if got := udp(dst, "443"); got != quic {
			t.Errorf("%s: UDP/443 to %s: %s, want %s", stage, dst, got, quic)
		}
		if got := l.peer.ping(t, exitClient, dst); got != ping {
			t.Errorf("%s: a ping to %s: %s, want %s", stage, dst, got, ping)
		}
	}
	wan := l.watchWAN(t)

	have := pass(p)
	if got := have.chains[filterForward]; !slices.Equal(got, refuseUncarried("wgclt5")) {
		t.Fatalf("forward chain %q", got)
	}
	link := smartNet("/proc/self/ns/net").watch(t, "pxa1")
	arrived := func(stage string, protos ...int) {
		t.Helper()
		var want []string
		for _, proto := range protos {
			want = append(want, fmt.Sprintf("%s > %s proto %d", inTunnel, routed, proto))
		}
		if got := slices.Compact(link(inTunnel)); !slices.Equal(got, want) {
			t.Errorf("%s: the slot's link got %q, want %q", stage, got, want)
		}
	}
	const refused = "3/13 from 192.168.20.1"
	check("managed", routed, "refused", refused)
	check("managed", own, "silence", "silence")
	arrived("managed")

	if got := udp(routed, "5353"); got != "silence" {
		t.Errorf("other UDP: %s, want it carried", got)
	}
	l.peer.enter(t, func() {
		c, err := net.DialTimeout("tcp", net.JoinHostPort(routed, "443"), 300*time.Millisecond)
		if err == nil {
			c.Close()
		}
		if timeout, ok := errors.AsType[net.Error](err); !ok || !timeout.Timeout() {
			t.Errorf("TCP/443: %v, want it carried to a core that isn't there", err)
		}
	})
	arrived("carried", unix.IPPROTO_UDP, unix.IPPROTO_TCP)

	wipe(t, "iptables", "filter")
	check("reloaded", routed, "silence", "silence")
	arrived("reloaded", unix.IPPROTO_UDP, unix.IPPROTO_ICMP)
	pass(p)
	check("repaired", routed, "refused", refused)
	arrived("repaired")

	if have = pass(); len(have.chains) != 0 || len(have.jumps) != 0 {
		t.Errorf("teardown left %v, jumps %v", have.chains, have.jumps)
	}
	if got := wan(exitClient, inTunnel, "10.99.0.2"); len(got) != 0 {
		t.Errorf("the WAN saw %q", got)
	}
}
