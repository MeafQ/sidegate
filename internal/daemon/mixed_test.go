package daemon

import (
	"context"
	"testing"
	"time"

	"sidegate/internal/domain"
	gateway "sidegate/internal/runtime"
)

func TestMixedProxyGroupElectsAndFailsOverWithoutAVPNClient(t *testing.T) {
	r := newRig(t, t.TempDir())
	r.seed(lineage(t, "a", "good", "DE", "198.51.100.10"), lineage(t, "b", "good", "DE", "198.51.100.20"))
	r.c.evidence.epoch = "e1"
	group := sourceGroup("good")
	settings := domain.MixedProxySettings{Enabled: true, Listen: "192.168.10.1", Port: 10808, Group: group}
	if _, err := r.take(putMixedProxy{expected: r.app.Settings().Revision, settings: settings}); err != nil {
		t.Fatal(err)
	}
	if len(r.c.world.probes) != 2 || len(r.c.state.slots) != 0 {
		t.Fatalf("the group must get probes without a VPN client: %v", r.c.world.probes)
	}
	_, err := r.take(DeleteGroup{ID: group})
	wantRefusal(t, "delete a group in use by mixed proxy", err, KindReferenced, RefusedInUse)

	wantChoice := func(id string) {
		t.Helper()
		if got := r.c.mixedServer(settings); got != r.ref(id) {
			t.Fatalf("mixed proxy server is %v, want %s", got, id)
		}
	}
	ack := func(id string) {
		t.Helper()
		err := r.c.applyReport(context.Background(), gateway.Report{Generation: r.c.state.runtimeGeneration,
			Topology: gateway.Topology{Epoch: "e1"}, MixedServer: r.ref(id)})
		if err != nil {
			t.Fatal(err)
		}
		memory := r.c.state.owners[domain.GroupOwner(group)]
		if memory.Unshown != nil || memory.LastServed != r.ref(id) {
			t.Fatalf("group did not acknowledge the mixed listener: %+v", memory)
		}
	}

	r.frame(domain.WANUp, r.probe("a", domain.Succeeded, 10), r.probe("b", domain.Succeeded, 20))
	wantChoice("a")
	ack("a")
	r.clock = r.clock.Add(time.Minute)
	r.frame(domain.WANUp, r.probe("a", domain.Failed, 0), r.probe("b", domain.Succeeded, 20))
	for range 2 {
		r.answerRounds("a")
	}
	wantChoice("b")
	ack("b")

	state, w, err := r.c.store.recover(context.Background(), r.clock, r.c.timings)
	if err != nil || w.mixedGroup != group || state.owners[domain.GroupOwner(group)].LastServed != r.ref("b") {
		t.Fatalf("recover mixed proxy group %q: %v", w.mixedGroup, err)
	}
	if _, err := r.take(putMixedProxy{expected: r.app.Settings().Revision, settings: domain.MixedProxySettings{}}); err != nil {
		t.Fatal(err)
	}
	if _, exists := r.c.state.owners[domain.GroupOwner(group)]; exists || len(r.c.world.probes) != 0 {
		t.Fatal("an unused group kept its owner or probes")
	}
}
