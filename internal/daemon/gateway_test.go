package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"sidegate/internal/domain"
	gateway "sidegate/internal/runtime"
	"sidegate/internal/unifi"
)

// putGateway turns the Gateway services exit on exit, taking scope.
func (r *rig) putGateway(exit domain.Exit, scope domain.HostScope) error {
	r.t.Helper()
	_, err := r.take(PutGateway{Enabled: true, Exit: &exit, Scope: &scope})
	return err
}

// gatewayOff turns the exit off at its current version.
func (r *rig) gatewayOff() {
	r.t.Helper()
	row, _ := r.c.gateway()
	if _, err := r.take(PutGateway{Expected: row.Slot.Version}); err != nil {
		r.t.Fatal(err)
	}
}

// The exit's row is in state exactly while it is on: a host allocation with its scope, which a reopened
// daemon reads back, outside View.slots, and planned with its scope. Off removes it at once, and on
// again goes on from its last version.
func TestTheGatewayIsARowWhileItIsOn(t *testing.T) {
	r := newRig(t, t.TempDir())
	r.seed(lineage(t, "a", "s", "DE", "a.example"))
	scope := domain.HostScope{Protect: true, Drive: true}
	if err := r.putGateway(domain.ServerExit("a"), scope); err != nil {
		t.Fatal(err)
	}
	r = r.reopened()
	row, on := r.c.gateway()
	if !on || !row.Slot.Allocation.IsHost() || row.Slot.Allocation != domain.HostAllocation() || row.Scope != scope || row.Slot.Version != 1 {
		t.Fatalf("the reopened row: on %t, %+v", on, row)
	}
	view := r.app.Snapshot()
	if !view.gatewayEnabled() || len(view.Slots) != 1 || view.Slots[0].Ingress.Kind != "gateway" || view.Slots[0].Ingress.Scope == nil || *view.Slots[0].Ingress.Scope != HostScopeDTO(scope) || view.Slots[0].Unifi != nil {
		t.Fatalf("gateway not represented as the host slot: %+v", view.Slots)
	}
	plan, err := r.c.desired()
	if err != nil {
		t.Fatal(err)
	}
	if plan.HostScope() != scope {
		t.Errorf("the plan takes %+v", plan.HostScope())
	}

	r.gatewayOff()
	if _, on := r.c.gateway(); on {
		t.Fatal("the row stayed off")
	}
	if g := r.app.Snapshot(); g.gatewayEnabled() || g.Host.OSStatus != osInactive {
		t.Errorf("the view's gateway off: %+v", g)
	}
	if len(r.c.state.owners) != 0 || len(r.c.state.pending) != 0 {
		t.Errorf("off left owners %v, pending %v", r.c.state.owners, r.c.state.pending)
	}
	r = r.reopened()
	if _, on := r.c.gateway(); on {
		t.Fatal("off came back on")
	}
	if err := r.putGateway(domain.DirectExit(), domain.HostScope{Protect: true}); err != nil {
		t.Fatal(err)
	}
	if row, _ := r.c.gateway(); row.Slot.Version != 2 {
		t.Errorf("on again at version %d, want 2", row.Slot.Version)
	}
}

// The exit is never Block, and turning it on names its Exit; with no scope it takes UniFi OS and Network
// alone. A route on it may block what a rule matches, and Direct, a server, a group, a source and All
// servers are its own.
func TestTheGatewaysExitAndScope(t *testing.T) {
	r := newRig(t, t.TempDir())
	r.seed(lineage(t, "a", "s", "DE", "a.example"))
	r.putPicked("g", "G", "a")
	apps := domain.HostScope{Protect: true}
	wantRefusal(t, "on Block", r.putGateway(domain.BlockExit(), apps), KindValidation, RefusedGatewayBlock)
	_, err := r.take(PutGateway{Enabled: true, Scope: &apps})
	wantRefusal(t, "on with no Exit", err, KindValidation, RefusedMalformed)
	if _, err := r.take(PutGateway{Enabled: true, Exit: ptr(domain.DirectExit())}); err != nil {
		t.Fatalf("on with no scope: %v", err)
	}
	if row, _ := r.c.gateway(); row.Scope != (domain.HostScope{}) {
		t.Errorf("on with no scope takes %+v", row.Scope)
	}
	r.gatewayOff()
	_, err = r.take(EditGateway{Expected: 2, Edit: SetSlotExit(domain.DirectExit(), 0)})
	wantRefusal(t, "an edit while off", err, KindNotFound, RefusedGatewayOff)

	r.paste("ads", "ads.example")
	if err := r.saveRoute("sr-gw", "Gateway split", domain.DirectExit(), nil, on("ads", domain.BlockExit())); err != nil {
		t.Fatal(err)
	}
	if err := r.putGateway(domain.RouteExit("sr-gw"), apps); err != nil {
		t.Fatalf("a route with a Block rule: %v", err)
	}
	for _, exit := range []domain.Exit{domain.ServerExit("a"), domain.GroupExit("g"), domain.SourceExit("s"), domain.AllExit(), domain.DirectExit()} {
		row, _ := r.c.gateway()
		if _, err := r.take(EditGateway{Expected: row.Slot.Version, Edit: SetSlotExit(exit, 0)}); err != nil {
			t.Errorf("%s: %v", exit.Kind(), err)
		}
	}
	row, _ := r.c.gateway()
	_, err = r.take(EditGateway{Expected: row.Slot.Version, Edit: SetSlotExit(domain.BlockExit(), time.Hour)})
	wantRefusal(t, "a timed Block", err, KindValidation, RefusedGatewayBlock)
	_, err = r.take(EditGateway{Expected: row.Slot.Version, Edit: RenameSlot("Mine")})
	wantRefusal(t, "a rename", err, KindValidation, RefusedMalformed)
	_, err = r.take(PutGateway{Expected: row.Slot.Version + 1, Enabled: true, Scope: &apps})
	wantRefusal(t, "a stale write", err, KindStale, RefusedStale)

	// A scope change alone moves the version and leaves the Exit and its owner as they are.
	owner, _ := r.ownerOf(hostSlotID)
	if _, err := r.take(PutGateway{Expected: row.Slot.Version, Enabled: true, Scope: &domain.HostScope{Protect: true, Talk: true}}); err != nil {
		t.Fatal(err)
	}
	after, _ := r.c.gateway()
	if now, _ := r.ownerOf(hostSlotID); after.Slot.Version != row.Slot.Version+1 || !after.Scope.Talk || after.Slot.Intent != row.Slot.Intent || now != owner {
		t.Errorf("a scope change: %+v, owner %v", after, now)
	}
}

// A down route of the host slot fails open: the plan sends it out the WAN while policy still calls it
// down, and the report of it on the WAN lands the move. A Block rule the owner chose stays a drop, and
// the plan never closes the slot.
func TestADownGatewayRouteGoesOutTheWAN(t *testing.T) {
	r := newRig(t, t.TempDir())
	r.c.evidence.epoch = "e1"
	r.seed(lineage(t, "a", "s", "DE", "a.example"), lineage(t, "d", "s", "DE", "d.example"))
	r.paste("ads", "ads.example")
	r.paste("video", "video.example")
	if err := r.saveRoute("sr-gw", "Gateway split", domain.ServerExit("d"), nil, on("ads", domain.BlockExit()), on("video", domain.ServerExit("d"))); err != nil {
		t.Fatal(err)
	}
	if err := r.putGateway(domain.RouteExit("sr-gw"), domain.HostScope{Protect: true}); err != nil {
		t.Fatal(err)
	}
	r.frame(domain.WANUp, r.probe("a", domain.Succeeded, 10), r.probe("d", domain.Failed, 0))
	row, _ := r.c.gateway()
	if _, down := row.Selection.Down(); !down {
		t.Fatalf("d's route is %s", describe(row.Selection))
	}
	if !row.Rules["r-ads"].Selection.IsBlocked() {
		t.Fatalf("the Block rule is %s", describe(row.Rules["r-ads"].Selection))
	}
	if r.c.closes(row) {
		t.Error("the plan closes the host slot")
	}
	plan, err := r.c.desired()
	if err != nil {
		t.Fatal(err)
	}
	var target gateway.SlotTarget
	for _, s := range plan.Slots() {
		if s.Slot.ID == hostSlotID {
			target = s
		}
	}
	rules := map[domain.RuleID]domain.Selection{}
	for _, rule := range target.Rules {
		rules[rule.ID] = rule.Selection
	}
	if !target.Selection.IsDirect() || !rules["r-video"].IsDirect() || !rules["r-ads"].IsBlocked() {
		t.Fatalf("the plan has the default %s, video %s, ads %s", describe(target.Selection), describe(rules["r-video"]), describe(rules["r-ads"]))
	}
	if len(r.c.state.pending) == 0 {
		t.Fatal("no move is pending")
	}
	report := gateway.SlotReport{Slot: hostSlotID, Phase: gateway.Ready, Applied: domain.Direct(), Operation: r.operation(hostSlotID),
		Rules: map[domain.RuleID]domain.Selection{"r-ads": domain.Blocked(), "r-video": domain.Direct()}}
	if err := r.c.applyReport(context.Background(), gateway.Report{Generation: r.c.state.runtimeGeneration, Slots: []gateway.SlotReport{report},
		Topology: gateway.Topology{Epoch: "e1", CorePID: 1, Generation: r.c.state.runtimeGeneration}}); err != nil {
		t.Fatal(err)
	}
	if len(r.c.state.pending) != 0 {
		t.Errorf("the moves the WAN carries stay pending: %v", r.c.state.pending)
	}
}

// A down target lands on the host slot only as an open gate on the WAN, and on a VPN Client's only as a
// closed gate or the core's drop.
func TestADownTargetLandsOnTheHostSlotOnTheWAN(t *testing.T) {
	down := domain.Switch{To: domain.Closed(domain.ConfirmedDead)}
	for _, c := range []struct {
		phase        gateway.Phase
		applied      domain.Selection
		closed, host bool
		lands        bool
	}{
		{gateway.Ready, domain.Direct(), false, true, true},
		{gateway.Closed, domain.Closed(domain.ConfirmedDead), true, true, false},
		{gateway.Ready, domain.DownBlocked(domain.ConfirmedDead), false, true, false},
		{gateway.Ready, domain.Direct(), false, false, false},
		{gateway.Closed, domain.Closed(domain.ConfirmedDead), true, false, true},
	} {
		if got := reportsApplied(down, c.phase, c.applied, c.closed, c.host); got != c.lands {
			t.Errorf("%+v lands %t", c, got)
		}
	}
}

// The host slot holds no VPN Client: no want goes to UniFi for it, eight VPN Clients' slots still fit
// beside it, and no write to a slot reaches it.
func TestTheHostSlotHoldsNoVPNClient(t *testing.T) {
	r := newRig(t, t.TempDir())
	r.c.clientsKnown = true
	r.c.key.syncer = &recordingSyncer{routes: map[domain.SlotID][]unifi.Route{}}
	if err := r.putGateway(domain.DirectExit(), domain.HostScope{Protect: true}); err != nil {
		t.Fatal(err)
	}
	for i := 1; i <= domain.MaxSlots; i++ {
		r.putSlot(domain.SlotID(fmt.Sprintf("s%d", i)), exitIntent(t, fmt.Sprintf("S%d", i), domain.DirectExit()))
	}
	_, err := r.take(PutSlot{ID: "s9", Intent: exitIntent(t, "S9", domain.DirectExit())})
	wantRefusal(t, "a ninth VPN Client", err, KindCapacity, RefusedClientsFull)
	if goal := <-r.c.clientGoals; len(goal.wants) != domain.MaxSlots || len(goal.gone) != 0 || slices.ContainsFunc(goal.wants, func(w unifi.Want) bool { return w.Slot == hostSlotID }) {
		t.Errorf("wants %d, the host's among them: %v, and gone %v", len(goal.wants), goal.wants, goal.gone)
	}
	if row, _ := r.c.gateway(); r.c.unplumbed(row) {
		t.Error("the host slot waits on a VPN Client")
	}
	if _, listed := (*r.c.clients.Load())[hostSlotID]; listed {
		t.Error("the host slot has a client config")
	}
	_, err = r.take(PutSlot{ID: hostSlotID, Intent: exitIntent(t, "Mine", domain.DirectExit())})
	wantRefusal(t, "a VPN Client's slot at gateway", err, KindValidation, RefusedReservedID)
	_, err = r.take(DeleteSlot{ID: hostSlotID})
	wantRefusal(t, "a slot delete of gateway", err, KindValidation, RefusedReservedID)
	_, err = r.take(EditSlot{ID: hostSlotID, Expected: 1, Edit: SetSlotExit(domain.BlockExit(), 0)})
	wantRefusal(t, "a slot edit of gateway", err, KindValidation, RefusedReservedID)
	if _, on := r.c.gateway(); !on {
		t.Error("a slot write took the gateway away")
	}
}

// What the exit is on names it as the gateway, in usedBy and in a delete's refusal.
func TestTheGatewayIsNamedWhereItsExitIsUsed(t *testing.T) {
	r := newRig(t, t.TempDir())
	r.seed(lineage(t, "a", "s", "DE", "a.example"))
	r.putPicked("g", "G", "a")
	if err := r.putGateway(domain.GroupExit("g"), domain.HostScope{Protect: true}); err != nil {
		t.Fatal(err)
	}
	row, _ := r.c.gateway()
	if _, err := r.take(EditGateway{Expected: row.Slot.Version, Edit: SetSlotExit(domain.DirectExit(), time.Hour)}); err != nil {
		t.Fatal(err)
	}
	var group GroupView
	for _, g := range r.app.Snapshot().Groups {
		if g.ID == "g" {
			group = g
		}
	}
	encoded, _ := json.Marshal(group.UsedBy)
	if string(encoded) != `[{"kind":"gatewayRevert"}]` {
		t.Errorf("the group's usedBy: %s", encoded)
	}
	_, err := r.take(DeleteGroup{ID: "g", Expected: domain.IntentRevision(r.c.world.groups["g"].Revision)})
	var refusal *CommandError
	if !errors.As(err, &refusal) || refusal.Reason != RefusedInUse || !strings.Contains(refusal.Message, hostSlotName) ||
		len(refusal.UsedBy) != 1 || refusal.UsedBy[0].Kind != "gatewayRevert" {
		t.Errorf("the group's delete: %v", err)
	}
}

func TestTheHostAllocationRoundTrips(t *testing.T) {
	scope := domain.HostScope{Protect: true, Access: true}
	body, err := encodeAllocation(domain.HostAllocation(), scope)
	if err != nil {
		t.Fatal(err)
	}
	if string(body) != `{"kind":"gateway","scope":{"protect":true,"drive":false,"access":true,"talk":false,"connect":false}}` {
		t.Errorf("encoded %s", body)
	}
	a, back, err := decodeAllocation(body)
	if err != nil || a != domain.HostAllocation() || back != scope {
		t.Errorf("came back %+v %+v, %v", a, back, err)
	}
	// An explicit VPN Client allocation retains the original ordinal.
	a, back, err = decodeAllocation([]byte(`{"kind":"vpnClient","ordinal":2,"tunnel":"10.70.2.0/30","peerPort":51832,"tproxyPort":12342,"keys":{"HostPrivate":"","ClientPrivate":"","HostPublic":"","ClientPublic":""}}`))
	if err != nil || a.IsHost() || a.Ordinal != 2 || back != (domain.HostScope{}) {
		t.Errorf("a client row: %+v %+v, %v", a, back, err)
	}
}

// fakeSystemctl plays systemctl for a hostDropIn: show answers what it holds of unifi-core, and of a list
// of units the LoadState units holds, or not-found; every call is kept. fails fails every call,
// failReload daemon-reload alone, failUnits the read of the units' LoadState alone, failState the read
// of unifi-core's ActiveState alone, and failStart unifi-core's start.
type fakeSystemctl struct {
	calls      []string
	show       map[string]string
	units      map[string]string
	fails      bool
	failReload bool
	failUnits  bool
	failState  bool
	failStart  bool
}

func (f *fakeSystemctl) run(_ context.Context, name string, args ...string) (string, error) {
	call := name + " " + strings.Join(args, " ")
	f.calls = append(f.calls, call)
	if f.fails || f.failReload && call == reload || f.failUnits && call == showUnits || f.failState && call == showState || f.failStart && call == startCore {
		return "", errors.New("systemctl: wedged")
	}
	if len(args) >= 5 && args[0] == "show" && args[2] == "Id" {
		var blocks []string
		for _, unit := range args[5:] {
			state := f.units[unit]
			if state == "" {
				state = "not-found"
			}
			blocks = append(blocks, fmt.Sprintf("Id=%s\nLoadState=%s\n", unit, state))
		}
		return strings.Join(blocks, "\n"), nil
	}
	if len(args) >= 3 && args[0] == "show" {
		return f.show[args[2]] + "\n", nil
	}
	return "", nil
}

const (
	reload    = "systemctl daemon-reload"
	resetCore = "systemctl reset-failed unifi-core.service"
	startCore = "systemctl start --no-block unifi-core.service"
	showState = "systemctl show -p ActiveState --value unifi-core.service"
	showGroup = "systemctl show -p Group --value unifi-core.service"
	showUnits = "systemctl show -p Id -p LoadState unifi-core.service unifi-protect.service unifi-drive.service unifi-access.service unifi-talk.service unifi-connect.service"
	// osGID is unifi-core's gid in these tests, as UniFi OS ships it.
	osGID = 998
)

// newDropIn is a hostDropIn in dir with UniFi OS's unifi-core group and fake's systemctl.
func newDropIn(t *testing.T, fake *fakeSystemctl) hostDropIn {
	t.Helper()
	dir := t.TempDir()
	h := hostDropIn{unitDir: filepath.Join(dir, "units"), group: filepath.Join(dir, "group"), proc: filepath.Join(dir, "proc"), run: fake.run, revival: &hostRevival{}}
	if err := os.WriteFile(h.group, fmt.Appendf(nil, "root:x:0:\nunifi-core:x:%d:\n", osGID), 0o644); err != nil {
		t.Fatal(err)
	}
	return h
}

func setProcGID(t *testing.T, h hostDropIn, pid string, gid int) {
	t.Helper()
	dir := filepath.Join(h.proc, pid)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	status := fmt.Sprintf("Name:\tnode\nUid:\t0\t0\t0\t0\nGid:\t%d\t%d\t%d\t%d\nGroups:\t0\n", gid, gid, gid, gid)
	if err := os.WriteFile(filepath.Join(dir, "status"), []byte(status), 0o644); err != nil {
		t.Fatal(err)
	}
}

// placeDropIn puts the drop-in on disk as install writes it, without systemd.
func placeDropIn(t *testing.T, h hostDropIn) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(h.path()), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(h.path(), hostDropInBody, 0o644); err != nil {
		t.Fatal(err)
	}
}

func onDisk(h hostDropIn) bool {
	_, err := os.Stat(h.path())
	return err == nil
}

// install writes the drop-in whole, naming UniFi OS's unifi-core group with root's kept beside it, and
// loads it; it does nothing again while it is in place and loaded. remove takes it and its emptied
// directory, and reloads.
func TestTheDropInIsInstalledAndRemoved(t *testing.T) {
	fake := &fakeSystemctl{show: map[string]string{}}
	h := newDropIn(t, fake)
	ctx := context.Background()
	if err := h.install(ctx); err != nil {
		t.Fatal(err)
	}
	body, err := os.ReadFile(h.path())
	if err != nil || string(body) != "[Service]\nGroup=unifi-core\nSupplementaryGroups=root\n" {
		t.Fatalf("the drop-in: %q, %v", body, err)
	}
	if info, _ := os.Stat(h.path()); info.Mode().Perm() != 0o644 {
		t.Errorf("mode %v", info.Mode().Perm())
	}
	if !slices.Contains(fake.calls, reload) {
		t.Errorf("calls %v", fake.calls)
	}
	if strings.HasSuffix(h.path(), "unifi-core.service.d/90-sidegate.conf") == false {
		t.Errorf("path %s", h.path())
	}
	for _, group := range []string{"unifi-core", "998"} {
		fake.calls, fake.show["Group"] = nil, group
		if err := h.install(ctx); err != nil || slices.Contains(fake.calls, reload) {
			t.Errorf("a second install with systemd's Group %s: calls %v, %v", group, fake.calls, err)
		}
	}

	fake.calls = nil
	if err := h.remove(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Dir(h.path())); !errors.Is(err, os.ErrNotExist) || !slices.Equal(fake.calls, []string{reload}) {
		t.Errorf("after remove: dir %v, calls %v", err, fake.calls)
	}
	fake.calls, fake.show["Group"] = nil, ""
	if err := h.remove(ctx); err != nil || !slices.Equal(fake.calls, []string{showGroup}) {
		t.Errorf("a remove with nothing there or loaded: calls %v, %v", fake.calls, err)
	}
	// A directory holding someone else's drop-in stays.
	if err := h.install(ctx); err != nil {
		t.Fatal(err)
	}
	other := filepath.Join(filepath.Dir(h.path()), "10-theirs.conf")
	if err := os.WriteFile(other, []byte("[Service]\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := h.remove(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(other); err != nil {
		t.Errorf("their drop-in went: %v", err)
	}
}

// On a gateway with no unifi-core group, or one at root's gid, install refuses and writes nothing, since
// systemd fails a unit's start on a group it can't resolve (216/GROUP).
func TestTheDropInNeedsUniFiOSsGroup(t *testing.T) {
	ctx := context.Background()
	for name, group := range map[string]string{"missing": "root:x:0:\nmedia:x:59900:\n", "root's": "root:x:0:\nunifi-core:x:0:\n"} {
		fake := &fakeSystemctl{show: map[string]string{}}
		h := newDropIn(t, fake)
		if err := os.WriteFile(h.group, []byte(group), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := h.install(ctx); !errors.Is(err, gateway.ErrHostOSGroup) || onDisk(h) || slices.Contains(fake.calls, reload) {
			t.Errorf("a group %s: %v, on disk %t, calls %v", name, err, onDisk(h), fake.calls)
		}
	}
}

// A firmware update can take the group away under a drop-in in place, and systemd then can't start
// unifi-core at all. The next read takes the drop-in's settings away and starts it once it has failed,
// whether or not the exit is on, and leaves it alone in any other state. What says it is to start stays
// until it has, so a start that fails is tried again. A state that can't be read is read again later.
func TestADropInWhoseGroupIsGoneIsTakenAway(t *testing.T) {
	revive := []string{showState, reload, resetCore, startCore}
	r, fake := gatewayRig(t)
	h := r.app.dropIn
	groups, err := os.ReadFile(h.group)
	if err != nil {
		t.Fatal(err)
	}
	read := func(state string) (hostInspection, []string) {
		t.Helper()
		fake.calls, fake.show["ActiveState"] = nil, state
		h.revival.next = time.Time{} // Each read comes once the last try's wait is over.
		seen := readHost(t, r)
		return seen, slices.DeleteFunc(slices.Clone(fake.calls), func(call string) bool { return call == showUnits })
	}
	for _, on := range []bool{true, false} {
		if err := os.WriteFile(h.group, groups, 0o644); err != nil {
			t.Fatal(err)
		}
		if !on {
			r.gatewayOff()
		} else if err := r.putGateway(domain.DirectExit(), domain.HostScope{}); err != nil {
			t.Fatal(err)
		}
		placeDropIn(t, h)
		if on {
			if read("active"); !onDisk(h) {
				t.Fatal("a drop-in the exit takes went with its group in place")
			}
		}
		if err := os.Remove(h.group); err != nil {
			t.Fatal(err)
		}
		if _, calls := read("failed"); on && !onDisk(h) || slices.Contains(calls, revive[3]) {
			t.Fatalf("on %t: an unread /etc/group: on disk %t, calls %v", on, onDisk(h), calls)
		}
		if err := os.WriteFile(h.group, []byte("root:x:0:\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		placeDropIn(t, h)
		fake.failState = true
		if _, calls := read("active"); !onDisk(h) || slices.Contains(calls, reload) || slices.Contains(calls, revive[3]) {
			t.Errorf("on %t: with unifi-core's state unread: on disk %t, calls %v", on, onDisk(h), calls)
		}
		fake.failState = false
		fake.failStart = true
		for _, state := range []string{"failed", "inactive", "failed"} { // reset-failed leaves it inactive.
			if _, calls := read(state); !h.reviving() || !slices.Equal(calls, revive) {
				t.Errorf("on %t: a start that fails with unifi-core %s: to start %t, calls %v", on, state, h.reviving(), calls)
			}
		}
		fake.failStart = false
		seen, calls := read("inactive")
		if !h.reviving() || !slices.Equal(calls, revive) {
			t.Errorf("on %t: to start %t, calls %v", on, h.reviving(), calls)
		}
		if _, calls := read("activating"); !h.reviving() || !slices.Equal(calls, revive[:1]) {
			t.Errorf("on %t: on its way up: to start %t, calls %v", on, h.reviving(), calls)
		}
		if on {
			if err := os.WriteFile(h.group, groups, 0o644); err != nil {
				t.Fatal(err)
			}
			if err := h.install(t.Context()); !errors.Is(err, errHostReviving) || !h.reviving() {
				t.Errorf("an install before it has started: %v, to start %t", err, h.reviving())
			}
		}
		if _, calls := read("active"); onDisk(h) || !slices.Equal(calls, revive[:2]) {
			t.Errorf("on %t: once it has started: on disk %t, calls %v", on, onDisk(h), calls)
		}
		if err := os.WriteFile(h.group, []byte("root:x:0:\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		if want := map[bool]string{true: osMissing, false: osInactive}[on]; seen.osStatus(on) != want {
			t.Errorf("on %t: status %s, want %s", on, seen.osStatus(on), want)
		}
		if _, calls := read("failed"); !slices.Equal(calls, []string{showGroup}) {
			t.Errorf("on %t: a read after it: calls %v", on, calls)
		}
		for _, state := range []string{"active", "activating", "inactive"} {
			placeDropIn(t, h)
			if _, calls := read(state); onDisk(h) || !slices.Equal(calls, revive[:2]) {
				t.Errorf("on %t: with unifi-core %s: on disk %t, calls %v", on, state, onDisk(h), calls)
			}
		}
	}
}

// An uninstall has no later read to see that unifi-core started, so it waits for that, and fails if it
// doesn't, leaving what says so for the next one.
func TestAnUninstallWaitsForAUniFiCoreItStarts(t *testing.T) {
	for _, starts := range []bool{true, false} {
		synctest.Test(t, func(t *testing.T) {
			fake := &fakeSystemctl{show: map[string]string{"ActiveState": "failed"}, failStart: true}
			h := newDropIn(t, fake)
			if err := os.WriteFile(h.group, []byte("root:x:0:\n"), 0o644); err != nil {
				t.Fatal(err)
			}
			placeDropIn(t, h)
			run := h.run
			h.run = func(ctx context.Context, name string, args ...string) (string, error) {
				out, err := run(ctx, name, args...)
				if n := len(fake.calls); starts && fake.calls[n-1] == startCore {
					fake.show["ActiveState"] = map[bool]string{true: "inactive", false: "active"}[fake.failStart]
					fake.failStart = false
				}
				return out, err
			}
			revived, err := h.removeForGood(t.Context())
			tries := len(slices.DeleteFunc(slices.Clone(fake.calls), func(call string) bool { return call != startCore }))
			if !revived || starts && (err != nil || onDisk(h) || tries != 2) || !starts && (!errors.Is(err, errHostReviving) || !h.reviving() || tries < 2) {
				t.Errorf("starts %t: %v after %d tries, on disk %t", starts, err, tries, onDisk(h))
			}
		})
	}
}

// Tries to start a unifi-core that keeps failing come further apart, and leave the drop-in that says so as
// it is. Once it has started, the next failure is met at once.
func TestTriesToStartUniFiCoreComeFurtherApart(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		fake := &fakeSystemctl{show: map[string]string{"ActiveState": "failed"}}
		h := newDropIn(t, fake)
		if err := os.WriteFile(h.group, []byte("root:x:0:\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		placeDropIn(t, h)
		start := time.Now()
		var tries []time.Duration
		var marker os.FileInfo
		for time.Since(start) <= time.Hour {
			fake.calls = nil
			if err := h.remove(t.Context()); err != nil || !h.reviving() {
				t.Fatalf("after %s: %v, to start %t", time.Since(start), err, h.reviving())
			}
			switch {
			case slices.Equal(fake.calls, []string{showState, reload, resetCore, startCore}):
				tries = append(tries, time.Since(start))
			case !slices.Equal(fake.calls, []string{showState}):
				t.Fatalf("after %s: calls %v", time.Since(start), fake.calls)
			}
			info, err := os.Stat(h.path())
			if err != nil {
				t.Fatal(err)
			}
			if marker != nil && !os.SameFile(marker, info) {
				t.Fatalf("after %s: the drop-in was written again", time.Since(start))
			}
			marker = info
			time.Sleep(hostReviveEvery)
		}
		want := []time.Duration{0, 30 * time.Second, 90 * time.Second, 210 * time.Second, 450 * time.Second, 930 * time.Second, 1830 * time.Second, 2730 * time.Second}
		if !slices.Equal(tries, want) {
			t.Errorf("tries at %v, want %v", tries, want)
		}

		fake.show["ActiveState"] = "active"
		if err := h.remove(t.Context()); err != nil || onDisk(h) {
			t.Fatalf("once it has started: %v, on disk %t", err, onDisk(h))
		}
		placeDropIn(t, h)
		fake.calls, fake.show["ActiveState"] = nil, "failed"
		if err := h.remove(t.Context()); err != nil || !slices.Contains(fake.calls, startCore) {
			t.Errorf("failing anew: %v, calls %v", err, fake.calls)
		}
	})
}

// A reload that fails takes the drop-in it wrote away again, and reloads once more, so nothing is left on
// disk for a write that answered 503.
func TestAFailedLoadLeavesNoDropIn(t *testing.T) {
	fake := &fakeSystemctl{show: map[string]string{}, failReload: true}
	h := newDropIn(t, fake)
	if err := h.install(context.Background()); err == nil {
		t.Fatal("a failed daemon-reload installed")
	}
	if onDisk(h) || !slices.Equal(fake.calls, []string{reload, reload}) {
		t.Errorf("after a failed load: on disk %t, calls %v", onDisk(h), fake.calls)
	}
	if _, err := os.Stat(filepath.Dir(h.path())); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("the emptied directory stayed: %v", err)
	}
}

// A drop-in already gone while systemd still runs the unit in its group, as after a reload that failed,
// is reloaded away.
func TestRemoveReloadsADropInSystemdStillHolds(t *testing.T) {
	for _, group := range []string{"unifi-core", "998"} {
		fake := &fakeSystemctl{show: map[string]string{"Group": group}}
		h := newDropIn(t, fake)
		if err := h.remove(context.Background()); err != nil || !slices.Equal(fake.calls, []string{showGroup, reload}) {
			t.Errorf("systemd's Group %s: calls %v, %v", group, fake.calls, err)
		}
	}
}

// unifi-core reads inactive while the exit is off or the gateway has no unifi-core.service, missing
// without the drop-in as written and loaded, restartRequired while unifi-core still runs in its old group,
// and active once it runs in unifi-core's gid. The apps available are the units systemd has loaded, read
// in one call, and a read that fails says so.
func TestUniFiOSsStatus(t *testing.T) {
	ctx := context.Background()
	inspect := func(h hostDropIn, on bool) hostInspection {
		t.Helper()
		got, err := h.inspect(ctx, on)
		if err != nil {
			t.Fatal(err)
		}
		return got
	}
	fake := &fakeSystemctl{show: map[string]string{"MainPID": "4242"},
		units: map[string]string{"unifi-core.service": "loaded", "unifi-protect.service": "loaded", "unifi-talk.service": "masked"}}
	h := newDropIn(t, fake)
	got := inspect(h, false)
	if got.osStatus(false) != osInactive || got.available != (domain.HostScope{Protect: true}) || !got.core || !slices.Equal(fake.calls, []string{showUnits}) {
		t.Errorf("off: %+v %s, calls %v", got, got.osStatus(false), fake.calls)
	}
	if got := inspect(h, true).osStatus(true); got != osMissing {
		t.Errorf("with no drop-in: %s", got)
	}
	if err := h.install(ctx); err != nil {
		t.Fatal(err)
	}
	if got := inspect(h, true).osStatus(true); got != osMissing {
		t.Errorf("with the drop-in unloaded: %s", got)
	}
	fake.show["Group"] = "unifi-core"
	setProcGID(t, h, "4242", 0)
	if got := inspect(h, true).osStatus(true); got != osRestartRequired {
		t.Errorf("loaded, before a restart: %s", got)
	}
	setProcGID(t, h, "4242", osGID)
	if got := inspect(h, true).osStatus(true); got != osActive {
		t.Errorf("after a restart: %s", got)
	}
	fake.show["Group"] = "998"
	if got := inspect(h, true).osStatus(true); got != osActive {
		t.Errorf("with systemd naming the gid: %s", got)
	}
	if err := os.WriteFile(h.path(), []byte("[Service]\nGroup=unifi\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := inspect(h, true).osStatus(true); got != osMissing {
		t.Errorf("with the drop-in changed: %s", got)
	}

	bare := newDropIn(t, &fakeSystemctl{show: map[string]string{}})
	if got := inspect(bare, true); got.available != (domain.HostScope{}) || got.core || got.osStatus(true) != osInactive {
		t.Errorf("a gateway with none of the units: %+v %s", got, got.osStatus(true))
	}
	wedged := newDropIn(t, &fakeSystemctl{fails: true})
	if got, err := wedged.inspect(ctx, true); err == nil {
		t.Errorf("a systemctl that fails read %+v", got)
	}
}

func wantAnswer(t *testing.T, what string, a pageAnswer, status int, reason Reason) {
	t.Helper()
	var body errorBody
	_ = json.Unmarshal([]byte(a.body), &body)
	if a.status != status || body.Reason != reason {
		t.Errorf("%s: %d %s, want %d %s", what, a.status, a.body, status, reason)
	}
}

func gatewayAnswered(t *testing.T, what string, a pageAnswer) GatewayView {
	t.Helper()
	var view GatewayView
	if err := json.Unmarshal([]byte(a.body), &view); err != nil || a.status != http.StatusOK {
		t.Fatalf("%s answered %d %s", what, a.status, a.body)
	}
	return view
}

const onBody = `{"enabled":true,"exit":{"kind":"server","server":"a"}}`

// gatewayRig is a rig with server a, whose drop-in is fake's, with unifi-core and Protect installed and
// unifi-core at pid 7 in group 0.
func gatewayRig(t *testing.T) (*rig, *fakeSystemctl) {
	r := newRig(t, t.TempDir())
	r.seed(lineage(t, "a", "s", "DE", "a.example"))
	fake := &fakeSystemctl{show: map[string]string{"MainPID": "7"},
		units: map[string]string{"unifi-core.service": "loaded", "unifi-protect.service": "loaded"}}
	r.app.dropIn = newDropIn(t, fake)
	setProcGID(t, r.app.dropIn, "7", 0)
	return r, fake
}

// PUT api/slots/gateway puts the drop-in in place before a write that leaves the exit on, refuses on a gateway
// with no unifi-core group, and takes it away once the exit is off. PATCH edits the Exit. restart-os runs
// only while the exit takes unifi-core and the drop-in is in place, without waiting. View.slots never
// holds the exit.
func TestTheGatewaysRoutes(t *testing.T) {
	r, fake := gatewayRig(t)
	fake.show["Group"] = "unifi-core"

	wantAnswer(t, "restart while off", r.write(http.MethodPost, "api/host/restart-os", "k0", nil, ""), http.StatusConflict, RefusedOSTierOff)
	wantAnswer(t, "Block", r.write(http.MethodPut, "api/slots/gateway", "k1", creates, `{"enabled":true,"exit":{"kind":"block"}}`),
		http.StatusUnprocessableEntity, RefusedGatewayBlock)
	if onDisk(r.app.dropIn) {
		t.Error("a refused write left the drop-in")
	}

	on := r.write(http.MethodPut, "api/slots/gateway", "k2", creates, onBody)
	view := gatewayAnswered(t, "on", on)
	if !view.Enabled || view.Scope != (HostScopeDTO{}) || view.Available != (HostScopeDTO{Protect: true}) || view.OSStatus != osRestartRequired ||
		view.GatewaySlotView == nil || view.Version != 1 || view.Exit.Server != "a" {
		t.Errorf("on answered %s", on.body)
	}
	// The view at the answer's revision shows the drop-in as the write left it, not missing.
	if g := on.view; !g.gatewayEnabled() || g.Host.OSStatus != osRestartRequired {
		t.Errorf("the view at on's answer: %+v", g)
	}
	if !r.app.dropIn.placed() || !slices.Contains(fake.calls, reload) {
		t.Errorf("on without the drop-in: calls %v", fake.calls)
	}
	state := r.app.Snapshot()
	if !state.gatewayEnabled() {
		t.Errorf("api/state: gateway %+v, slots %+v", state.Host, state.Slots)
	}
	encoded, _ := json.Marshal(state)
	var raw map[string]json.RawMessage
	_ = json.Unmarshal(encoded, &raw)
	if _, ok := raw["host"]; !ok || raw["gateway"] != nil {
		t.Error("api/state must expose host metadata and a single slot collection")
	}

	edit := r.write(http.MethodPatch, "api/slots/gateway", "k3", at(1), `{"kind":"setExit","exit":{"kind":"direct"},"duration":{"seconds":3600}}`)
	if err := json.Unmarshal([]byte(edit.body), &view); err != nil || edit.status != http.StatusOK || view.Exit.Kind != "direct" || view.Revert == nil || view.Version != 2 {
		t.Errorf("a timed switch answered %d %s", edit.status, edit.body)
	}
	wantAnswer(t, "a rename", r.write(http.MethodPatch, "api/slots/gateway", "k4", at(2), `{"kind":"rename","name":"Mine"}`), http.StatusUnprocessableEntity, RefusedMalformed)
	wantAnswer(t, "a Block edit", r.write(http.MethodPatch, "api/slots/gateway", "k5", at(2), `{"kind":"setExit","exit":{"kind":"block"},"duration":"always"}`),
		http.StatusUnprocessableEntity, RefusedGatewayBlock)

	fake.calls = nil
	restart := r.write(http.MethodPost, "api/host/restart-os", "k6", nil, "")
	if restart.status != http.StatusAccepted || !slices.Equal(fake.calls, []string{showGroup, "systemctl restart --no-block unifi-core.service"}) {
		t.Errorf("restart answered %d %s, calls %v", restart.status, restart.body, fake.calls)
	}

	protect := r.write(http.MethodPut, "api/slots/gateway", "k7", at(2), `{"enabled":true,"scope":{"protect":true,"drive":false,"access":false,"talk":false,"connect":false}}`)
	if g := gatewayAnswered(t, "Protect", protect); !g.Scope.Protect || g.Version != 3 || g.OSStatus != osRestartRequired || !r.app.dropIn.placed() {
		t.Errorf("Protect on answered %s, drop-in placed %t", protect.body, r.app.dropIn.placed())
	}

	if err := os.WriteFile(r.app.dropIn.group, []byte("root:x:0:\nmedia:x:59900:\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	wantAnswer(t, "no unifi-core group", r.write(http.MethodPut, "api/slots/gateway", "k8", at(3), `{"enabled":true,"scope":{"protect":false,"drive":false,"access":false,"talk":false,"connect":false}}`),
		http.StatusConflict, RefusedOSUnavailable)
	if row, _ := r.c.gateway(); !row.Scope.Protect || row.Slot.Version != 3 {
		t.Errorf("no unifi-core group changed the exit: %+v", row)
	}

	// A gateway with no unifi-core.service takes no drop-in, and has nothing to restart.
	delete(fake.units, "unifi-core.service")
	fake.calls = nil
	bare := r.write(http.MethodPut, "api/slots/gateway", "k9", at(3), `{"enabled":true}`)
	if g := gatewayAnswered(t, "no unifi-core", bare); g.OSStatus != osInactive || slices.Contains(fake.calls, reload) {
		t.Errorf("no unifi-core answered %s, calls %v", bare.body, fake.calls)
	}
	wantAnswer(t, "restart with no unifi-core", r.write(http.MethodPost, "api/host/restart-os", "k10", nil, ""), http.StatusConflict, RefusedOSTierOff)

	off := r.write(http.MethodPut, "api/slots/gateway", "k11", at(3), `{"enabled":false}`)
	view = GatewayView{}
	if err := json.Unmarshal([]byte(off.body), &view); err != nil || off.status != http.StatusOK || view.Enabled || view.GatewaySlotView != nil || onDisk(r.app.dropIn) {
		t.Errorf("off answered %d %s, drop-in on disk %t", off.status, off.body, onDisk(r.app.dropIn))
	}
}

// Re-apply is the same PUT again while on: it puts back a drop-in that went missing, moves no version,
// and the view at its answer shows unifi-core as the write left it.
func TestReapplyPutsTheDropInBack(t *testing.T) {
	r, fake := gatewayRig(t)
	fake.show["Group"] = "unifi-core"
	gatewayAnswered(t, "on", r.write(http.MethodPut, "api/slots/gateway", "k1", creates, onBody))
	if err := os.Remove(r.app.dropIn.path()); err != nil {
		t.Fatal(err)
	}
	r.c.sawHost(readHost(t, r))
	if g := r.app.Snapshot().Host; g.OSStatus != osMissing {
		t.Fatalf("with the drop-in gone: %s", g.OSStatus)
	}
	again := r.write(http.MethodPut, "api/slots/gateway", "k2", at(1), `{"enabled":true}`)
	if g := gatewayAnswered(t, "re-apply", again); g.OSStatus != osRestartRequired || g.Version != 1 || !r.app.dropIn.placed() {
		t.Errorf("re-apply answered %s, drop-in placed %t", again.body, r.app.dropIn.placed())
	}
	if g := again.view.Host; g.OSStatus != osRestartRequired {
		t.Errorf("the view at re-apply's answer: %s", g.OSStatus)
	}
}

// leaveMidWrite sends a gateway write from a client that leaves once the controller has it queued,
// before the controller takes it, then lets the controller run it. The handler waits for the controller
// whatever the client does, and settles the drop-in on what it committed.
func leaveMidWrite(t *testing.T, r *rig, key string, headers map[string]string, body string) pageAnswer {
	t.Helper()
	ctx, leave := context.WithCancel(context.Background())
	rec, done := r.requestIn(ctx, http.MethodPut, "api/slots/gateway", key, headers, body)
	e := <-r.app.commands
	leave()
	select {
	case <-done:
		t.Fatal("the write ended before the controller answered it")
	case <-time.After(50 * time.Millisecond):
	}
	if err := r.c.take(context.Background(), e); err != nil {
		t.Fatal(err)
	}
	<-done
	return rec.answer()
}

// A client that leaves mid-write never parts the commit from the drop-in: turning the exit on keeps the
// drop-in it committed, turning the exit off takes it away, and a resend under the key replays an answer
// the drop-in on disk agrees with.
func TestAClientLeavingMidWriteKeepsTheDropInWithTheCommit(t *testing.T) {
	r, fake := gatewayRig(t)
	fake.show["Group"] = "unifi-core"

	on := leaveMidWrite(t, r, "on", creates, onBody)
	if g := gatewayAnswered(t, "on", on); g.OSStatus != osRestartRequired {
		t.Errorf("on answered %s", on.body)
	}
	if _, on := r.c.gateway(); !on || !r.app.dropIn.placed() {
		t.Fatalf("after on: on %t, drop-in placed %t", on, r.app.dropIn.placed())
	}
	again := r.write(http.MethodPut, "api/slots/gateway", "on", creates, onBody)
	if g := gatewayAnswered(t, "on again", again); again.body != on.body || g.OSStatus != osRestartRequired || !r.app.dropIn.placed() {
		t.Errorf("the resend replayed %s with the drop-in placed %t", again.body, r.app.dropIn.placed())
	}

	off := leaveMidWrite(t, r, "off", at(1), `{"enabled":false}`)
	if g := gatewayAnswered(t, "off", off); g.Enabled {
		t.Errorf("off answered %s", off.body)
	}
	if _, on := r.c.gateway(); on || onDisk(r.app.dropIn) {
		t.Fatalf("after off: on %t, drop-in on disk %t", on, onDisk(r.app.dropIn))
	}
	again = r.write(http.MethodPut, "api/slots/gateway", "off", at(1), `{"enabled":false}`)
	if gatewayAnswered(t, "off again", again); again.body != off.body || onDisk(r.app.dropIn) {
		t.Errorf("the resend replayed %s with the drop-in on disk %t", again.body, onDisk(r.app.dropIn))
	}
}

// readHost is watchHost's read, which must succeed.
func readHost(t *testing.T, r *rig) hostInspection {
	t.Helper()
	seen, err := r.app.readHost(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	return seen
}

// A write that turns the exit on while systemd can't say which units it has loaded answers 503 retryable
// and commits nothing: it can't tell whether unifi-core needs the drop-in.
func TestPutGatewayOnAFailedUnitsReadRefuses(t *testing.T) {
	r, fake := gatewayRig(t)
	fake.failUnits = true
	wantAnswer(t, "an unread systemd", r.write(http.MethodPut, "api/slots/gateway", "k1", creates, onBody), http.StatusServiceUnavailable, RefusedUnavailable)
	if _, on := r.c.gateway(); on || onDisk(r.app.dropIn) || r.app.Snapshot().gatewayEnabled() {
		t.Errorf("after an unread systemd: on %t, drop-in on disk %t", on, onDisk(r.app.dropIn))
	}
	fake.failUnits = false
	if g := gatewayAnswered(t, "on again", r.write(http.MethodPut, "api/slots/gateway", "k2", creates, onBody)); !g.Enabled || g.OSStatus != osMissing && g.OSStatus != osRestartRequired {
		t.Errorf("on once systemd answers: %+v", g)
	}
}

func TestHostWatcherPollsOnlyWhileEnabled(t *testing.T) {
	fake := &fakeSystemctl{}
	dropIn := newDropIn(t, fake)
	placeDropIn(t, dropIn)
	synctest.Test(t, func(t *testing.T) {
		app := &App{dropIn: dropIn, hostNudge: make(chan struct{}, 1)}
		app.view.Store(&View{})
		reads := make(chan hostInspection, 1)
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		go app.watchHost(ctx, reads)
		synctest.Wait()
		if onDisk(dropIn) || !slices.Contains(fake.calls, reload) || len(reads) != 1 {
			t.Fatalf("startup cleanup: %v", fake.calls)
		}
		quiet := func() {
			t.Helper()
			fake.calls = nil
			time.Sleep(2 * hostInspectEvery)
			synctest.Wait()
			if len(fake.calls) != 0 {
				t.Fatalf("polled while off: %v", fake.calls)
			}
		}
		quiet()
		app.view.Store(&View{Slots: []SlotView{{ID: hostSlotID}}})
		app.nudgeHost()
		synctest.Wait()
		time.Sleep(hostInspectEvery)
		synctest.Wait()
		if !slices.Equal(fake.calls, []string{showUnits, showUnits}) {
			t.Fatalf("enabled: %v", fake.calls)
		}
		app.view.Store(&View{})
		app.nudgeHost()
		synctest.Wait()
		quiet()
	})
}

// A host read that fails on systemd hands watchHost's controller nothing, so the view keeps the apps and
// unifi-core's status it last saw rather than blanking them.
func TestAFailedHostReadKeepsTheLastView(t *testing.T) {
	r, fake := gatewayRig(t)
	fake.show["Group"] = "unifi-core"
	gatewayAnswered(t, "on", r.write(http.MethodPut, "api/slots/gateway", "k1", creates, onBody))
	r.c.sawHost(readHost(t, r))
	before := r.app.Snapshot().Host
	if !before.Available.Protect || before.OSStatus != osRestartRequired {
		t.Fatalf("before: %+v", before)
	}

	// watchHost reads once before it looks at ctx, so a ctx already done runs exactly one read.
	done, cancel := context.WithCancel(context.Background())
	cancel()
	reads := make(chan hostInspection, 1)
	fake.failUnits = true
	if _, err := r.app.readHost(done); err == nil {
		t.Error("a read on a failing systemd answered no error")
	}
	if err := r.app.watchHost(done, reads); err != nil || len(reads) != 0 {
		t.Fatalf("a failed read handed over %d reads, %v", len(reads), err)
	}
	if after := r.app.Snapshot().Host; after.Available != before.Available || after.OSStatus != before.OSStatus {
		t.Errorf("after a failed read: %+v, want %+v", after, before)
	}

	fake.failUnits = false
	if err := r.app.watchHost(done, reads); err != nil || len(reads) != 1 {
		t.Fatalf("a read handed over %d reads, %v", len(reads), err)
	}
}

// A write whose daemon-reload fails answers 503 and leaves no drop-in, and nothing is committed.
func TestAFailedLoadRefusesTheWriteAndLeavesNoDropIn(t *testing.T) {
	r, fake := gatewayRig(t)
	fake.failReload = true
	wantAnswer(t, "a failed load", r.write(http.MethodPut, "api/slots/gateway", "k1", creates, onBody), http.StatusServiceUnavailable, RefusedUnavailable)
	if _, on := r.c.gateway(); on || onDisk(r.app.dropIn) {
		t.Errorf("after a failed load: on %t, drop-in on disk %t", on, onDisk(r.app.dropIn))
	}
}

// watchHost's read takes away a drop-in while the exit as published is off, and one systemd still holds
// once the file is gone. A drop-in the exit takes stays.
func TestTheHostReadTakesAwayAStrayDropIn(t *testing.T) {
	r, fake := gatewayRig(t)

	placeDropIn(t, r.app.dropIn)
	if got := readHost(t, r); onDisk(r.app.dropIn) || !slices.Contains(fake.calls, reload) || got.osStatus(false) != osInactive {
		t.Errorf("with the exit off: on disk %t, calls %v", onDisk(r.app.dropIn), fake.calls)
	}

	fake.calls, fake.show["Group"] = nil, "unifi-core"
	if readHost(t, r); !slices.Equal(fake.calls[:2], []string{showGroup, reload}) {
		t.Errorf("a drop-in systemd still holds: calls %v", fake.calls)
	}

	if err := r.putGateway(domain.DirectExit(), domain.HostScope{}); err != nil {
		t.Fatal(err)
	}
	placeDropIn(t, r.app.dropIn)
	fake.calls = nil
	if got := readHost(t, r); !onDisk(r.app.dropIn) || slices.Contains(fake.calls, reload) || got.osStatus(true) != osRestartRequired {
		t.Errorf("the drop-in the exit takes: on disk %t, calls %v, status %s", onDisk(r.app.dropIn), fake.calls, got.osStatus(true))
	}
}

// restart-os needs the drop-in on disk and loaded: one systemd hasn't loaded would restart unifi-core to
// no effect.
func TestRestartOSNeedsTheDropInLoaded(t *testing.T) {
	r, fake := gatewayRig(t)
	fake.show["Group"] = "unifi-core"
	gatewayAnswered(t, "on", r.write(http.MethodPut, "api/slots/gateway", "k1", creates, onBody))
	fake.show["Group"], fake.calls = "", nil
	wantAnswer(t, "a drop-in unloaded", r.write(http.MethodPost, "api/host/restart-os", "k2", nil, ""), http.StatusConflict, RefusedDropInMissing)
	if slices.ContainsFunc(fake.calls, func(call string) bool { return strings.Contains(call, "restart") }) {
		t.Errorf("an unloaded drop-in restarted unifi-core: %v", fake.calls)
	}
	if err := os.Remove(r.app.dropIn.path()); err != nil {
		t.Fatal(err)
	}
	fake.show["Group"] = "unifi-core"
	wantAnswer(t, "a drop-in gone", r.write(http.MethodPost, "api/host/restart-os", "k3", nil, ""), http.StatusConflict, RefusedDropInMissing)
}

// A PUT naming the Exit makes it the exit's for good, ending a timed switch as PATCH's setExit always
// does; a PUT of the scope alone keeps the timed switch.
func TestAPutNamingTheExitEndsATimedSwitch(t *testing.T) {
	r, _ := gatewayRig(t)
	gatewayAnswered(t, "on", r.write(http.MethodPut, "api/slots/gateway", "k1", creates, onBody))
	timed := gatewayAnswered(t, "a timed switch", r.write(http.MethodPatch, "api/slots/gateway", "k2", at(1), `{"kind":"setExit","exit":{"kind":"direct"},"duration":{"seconds":3600}}`))
	if timed.Revert == nil {
		t.Fatalf("no timed switch: %+v", timed)
	}
	scoped := gatewayAnswered(t, "a scope", r.write(http.MethodPut, "api/slots/gateway", "k3", at(2), `{"enabled":true,"scope":{"protect":true,"drive":false,"access":false,"talk":false,"connect":false}}`))
	if scoped.Revert == nil || scoped.Exit.Kind != "direct" {
		t.Errorf("a scope alone ended the timed switch: %+v", scoped)
	}
	named := gatewayAnswered(t, "the Exit", r.write(http.MethodPut, "api/slots/gateway", "k4", at(3), `{"enabled":true,"exit":{"kind":"direct"}}`))
	if named.Revert != nil || named.Exit.Kind != "direct" || named.Version != 4 {
		t.Errorf("the timed switch's own Exit named: %+v", named)
	}
	if intent := r.c.state.slots[hostSlotID].Slot.Intent; intent.Exit() != domain.DirectExit() {
		t.Errorf("on %s", intent.Exit().Kind())
	} else if _, armed := intent.Revert(); armed {
		t.Error("the timed switch stayed armed")
	}
}
