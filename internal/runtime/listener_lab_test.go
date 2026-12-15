//go:build linux && lab

package runtime

import (
	"encoding/json"
	"os"
	"os/exec"
	"strings"
	"testing"

	"sidegate/internal/domain"
	"sidegate/internal/ingress"
)

// Only lab/verify-listeners.sh supplies the isolated gateway and its peer.
func TestLANListenersLive(t *testing.T) {
	peer := os.Getenv("SIDEGATE_LAB_PEER")
	if peer == "" {
		t.Skip("run lab/verify-listeners.sh")
	}
	xrayBin(t)
	if sameNamespace("/proc/self/ns/net", "/proc/1/ns/net") {
		t.Fatal("expected an isolated gateway")
	}
	restore := exec.Command("iptables-restore", "--noflush")
	restore.Stdin = strings.NewReader(restorePayload(filterOutput, markGuard("iptables", nil), true, false, 0))
	if out, err := restore.CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	dir := shortDir(t)
	want := corePlan{Slots: []coreSlot{
		{ID: "desk", Listener: true, Selection: domain.Direct()},
		{ID: "forward", Listener: true, Selection: domain.Direct()},
	}}
	var config obj
	if err := json.Unmarshal(must(render(want, dir)), &config); err != nil {
		t.Fatal(err)
	}
	startXray(t, config)
	bind := bindsListeners(dir, new(ingress.FlowEvents))
	bridges := []ingress.BridgeConfig{testBinding("br0", "192.168.51.1/24").config()}
	proxy, err := bind(domain.Ingress{Kind: domain.IngressProxy, Interfaces: "br0", Port: 1080, Username: "desk", Password: "ref", UDP: true}, bridges, domain.NewSecret("lab"), "desk")
	if err != nil {
		t.Fatal(err)
	}
	defer proxy.Close()
	forward, err := bind(domain.Ingress{Kind: domain.IngressForward, Interfaces: "br0", Port: 8080, Target: "9.9.9.9", TargetPort: 34567, Network: "tcp,udp"}, bridges, domain.Secret{}, "forward")
	if err != nil {
		t.Fatal(err)
	}
	defer forward.Close()
	if !proxy.Alive() || !forward.Alive() {
		t.Fatal("listener unavailable")
	}
	cmd := exec.CommandContext(t.Context(), "nsenter", "-t", peer, "-n", "python3", "listeners.py")
	cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
	if err := cmd.Run(); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command("ip", "link", "set", "br0", "down").CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	if proxy.Alive() || forward.Alive() {
		t.Fatal("listener still live after bridge went down")
	}
}

func sameNamespace(a, b string) bool {
	x, err := os.Stat(a)
	y, other := os.Stat(b)
	return err != nil || other != nil || os.SameFile(x, y)
}
