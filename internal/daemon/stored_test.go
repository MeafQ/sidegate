package daemon

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"sidegate/internal/domain"
	gateway "sidegate/internal/runtime"
)

// storeSlot stores one slot in state.db, with the selection its daemon last gave it.
func storeSlot(t *testing.T, dataDir string, exit domain.Exit, selection domain.Selection) {
	t.Helper()
	ctx := context.Background()
	st, q, err := openStore(ctx, dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer st.close()
	defer q.close()
	intent, err := domain.NewIntent("EU", exit, nil)
	if err != nil {
		t.Fatal(err)
	}
	slot, secrets := keyedSlot(t, intent, "")
	row := slotRow{Slot: slot, routeState: routeState{Selection: selection}}
	tx := transaction{Slots: []slotRow{row}, Secrets: secrets}
	if id, ok := exit.Server(); ok {
		tx.Lineages = []domain.Lineage{lineage(t, string(id), "aurora", "NL", "a.example")}
		url := domain.SecretRef("source/aurora/url")
		tx.Sources = []domain.Source{{ID: "aurora", Revision: 1, Name: "Aurora", Origin: domain.RemoteOrigin(domain.Remote{Location: url, UserAgent: "x", RefreshEvery: time.Hour})}}
		tx.Secrets[url] = domain.NewSecret("https://aurora.example/source")
	}
	if err := st.commit(ctx, tx); err != nil {
		t.Fatal(err)
	}
}

// keyedSlot is slot eu of intent with the keys a plan takes, and the secrets that hold them. network is
// its VPN Client's _id, empty until UniFi makes it.
func keyedSlot(t *testing.T, intent domain.SlotIntent, network domain.NetworkID) (domain.Slot, map[domain.SecretRef]domain.Secret) {
	t.Helper()
	keys, secrets, err := generateKeys()
	if err != nil {
		t.Fatal(err)
	}
	allocation, err := domain.Allocate(nil, nil, keys)
	if err != nil {
		t.Fatal(err)
	}
	allocation.NetworkID = network
	return domain.Slot{ID: "eu", Version: 1, Intent: intent, Allocation: allocation}, secrets
}

// The stored slots say whether the core has anything to run, which an upgrade reads before it touches
// anything: a slot off the VPN, or a probe route of a closed slot's Exit, needs it, and a source Exit with
// no servers asks for none. A data dir with no state.db needs none, and a slot the owner deleted no more.
func TestTheCoreIsNeededByWhatTheSlotsAsk(t *testing.T) {
	ctx := context.Background()
	closed := domain.Closed(domain.NoUsableServer)
	if needed, err := CoreNeeded(ctx, t.TempDir()); err != nil || needed {
		t.Errorf("with no state.db: %t, %v", needed, err)
	}
	for name, c := range map[string]struct {
		exit      domain.Exit
		selection domain.Selection
		needed    bool
	}{
		"a slot off the VPN":             {domain.BlockExit(), domain.Blocked(), true},
		"a slot on the WAN":              {domain.DirectExit(), domain.Direct(), true},
		"a probe route of a closed slot": {domain.ServerExit("a"), closed, true},
		"a source Exit with no servers":  {domain.SourceExit("aurora"), closed, false},
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			storeSlot(t, dir, c.exit, c.selection)
			if needed, err := CoreNeeded(ctx, dir); err != nil || needed != c.needed {
				t.Errorf("needed %t, %v, want %t", needed, err, c.needed)
			}
			st, q, err := openStore(ctx, dir)
			if err != nil {
				t.Fatal(err)
			}
			if err := st.commit(ctx, transaction{DeletedSlots: []domain.SlotID{"eu"}}); err != nil {
				t.Fatal(err)
			}
			st.close()
			q.close()
			if needed, err := CoreNeeded(ctx, dir); err != nil || needed {
				t.Errorf("after the slot went: %t, %v", needed, err)
			}
		})
	}
}

// What an upgrade's plan reads of state.db is a copy, beside it and gone after, so the file stays as the
// release it replaces left it, and the switch keeps it to put back.
func TestCoreNeededLeavesTheStateAsItWas(t *testing.T) {
	dir := t.TempDir()
	storeSlot(t, dir, domain.BlockExit(), domain.Blocked())
	before, err := os.ReadFile(StatePath(dir))
	if err != nil {
		t.Fatal(err)
	}
	if needed, err := CoreNeeded(context.Background(), dir); err != nil || !needed {
		t.Fatalf("needed %t, %v", needed, err)
	}
	if after, err := os.ReadFile(StatePath(dir)); err != nil || !bytes.Equal(before, after) {
		t.Errorf("reading it changed state.db: %v", err)
	}
	wantNoCopies(t, dir)
}

func wantNoCopies(t *testing.T, dir string) {
	t.Helper()
	if copies, err := filepath.Glob(filepath.Join(dir, copyPrefix+"*")); err != nil || len(copies) != 0 {
		t.Errorf("copies left behind: %v %v", copies, err)
	}
}

func TestACopyAKilledInstallerLeftIsSwept(t *testing.T) {
	dir := t.TempDir()
	storeSlot(t, dir, domain.BlockExit(), domain.Blocked())
	leave := func() {
		t.Helper()
		left := filepath.Join(dir, copyPrefix+"123")
		if err := os.Mkdir(left, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := copyFile(StatePath(dir), StatePath(left)); err != nil {
			t.Fatal(err)
		}
	}
	leave()
	if _, err := CoreNeeded(t.Context(), dir); err != nil {
		t.Fatal(err)
	}
	wantNoCopies(t, dir)

	leave()
	app, err := Open(t.Context(), Bootstrap{DataDir: dir, RunDir: t.TempDir(), ClientDNS: testClientDNS,
		ProbeTargets: []TargetSpec{{URL: "http://target.example/"}}, BaselineTargets: []TargetSpec{{URL: "http://target.example/", Status: 204}}})
	if err != nil {
		t.Fatal(err)
	}
	defer app.Close()
	wantNoCopies(t, dir)
	if slots := app.Snapshot().Slots; len(slots) != 1 {
		t.Errorf("the sweep took state.db's own slots: %v", slots)
	}
}

// commitStored commits tx to dir's state.db as a daemon there last left it.
func commitStored(t *testing.T, dir string, tx transaction) {
	t.Helper()
	ctx := context.Background()
	st, q, err := openStore(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	defer st.close()
	defer q.close()
	if err := st.commit(ctx, tx); err != nil {
		t.Fatal(err)
	}
}

// withNetworkKey gives dir's daemon a Network API key, so a slot whose VPN Client UniFi hasn't made is
// unplumbed.
func withNetworkKey(t *testing.T, dir string) {
	t.Helper()
	key := filepath.Join(dir, NetworkKeyName)
	if err := os.WriteFile(key, []byte("the-key\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	body := `{"networkCredentialFile": "` + key + `"}`
	if err := os.WriteFile(BootstrapPath(dir), []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
}

// coreNeededAsPlanned checks that CoreNeeded says want of dir, and says what the first plan of a daemon
// starting on dir asks of the runtime, which it returns.
func coreNeededAsPlanned(t *testing.T, dir string, want bool) gateway.Plan {
	t.Helper()
	needed, err := CoreNeeded(context.Background(), dir)
	if err != nil || needed != want {
		t.Errorf("CoreNeeded %t, %v, want %t", needed, err, want)
	}
	b, err := LoadBootstrap(dir)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	r := newRigAt(t, dir, now)
	if r.c.key.syncer, err = OpenSyncer(b); err != nil {
		t.Fatal(err)
	}
	plan, err := r.c.nextPlan()
	if err != nil {
		t.Fatal(err)
	}
	if planned := plan.NeedsCore(now); planned != needed {
		t.Errorf("the daemon's plan needs the core: %t, CoreNeeded says %t", planned, needed)
	}
	return plan
}

// A route moving off a server its source has since dropped still serves on the server it leaves until
// the move's deadline, so the core is needed for it, as the plan says, though the route's own server is
// gone and no Exit in use holds the one it leaves.
func TestCoreNeededForTheServerAMoveLeaves(t *testing.T) {
	a, b := lineage(t, "a", "aurora", "NL", "a.example"), lineage(t, "b", "aurora", "NL", "b.example").Orphaned(t0)
	until := time.Now().Add(time.Hour)
	for name, c := range map[string]struct {
		moving bool
		needed bool
	}{
		"while it moves":  {moving: true, needed: true},
		"with no move on": {moving: false, needed: false},
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			route, err := domain.NewRoute("sr-eu", 1, "EU split", domain.ServerExit("b"), []domain.RouteRule{on("streaming", domain.ServerExit("b"))})
			if err != nil {
				t.Fatal(err)
			}
			intent, err := domain.NewIntent("EU", domain.RouteExit(route.ID), nil)
			if err != nil {
				t.Fatal(err)
			}
			slot, secrets := keyedSlot(t, intent, "")
			row := slotRow{Slot: slot, routeState: routeState{Selection: domain.Serving(b.Ref), LastServed: a.Ref}}
			row = row.withRoute("r-streaming", routeState{Selection: domain.Closed(domain.ServerMissing)})
			input := pastedList(t, "streaming", "video.example")
			tx := transaction{
				Sources:  []domain.Source{{ID: "aurora", Revision: 1, Name: "Aurora", Origin: domain.ManualOrigin(domain.Manual{})}},
				Lineages: []domain.Lineage{a, b},
				Routes:   []domain.Route{route},
				Slots:    []slotRow{row},
				Secrets:  secrets,
				Lists:    []listState{{MatchSource: domain.ManualSource("streaming", 1, "streaming", input.Manual.Text)}},
				Slices:   map[domain.SliceRef]domain.Slice{{Source: "streaming"}: {Entries: *input.Manual.Parsed, UpdatedAt: t0}},
			}
			if c.moving {
				move := domain.Switch{ID: "move", Owner: row.uses(map[domain.RouteID]domain.Route{route.ID: route})[0].owner(), Slots: []domain.SlotID{"eu"},
					From: domain.Serving(a.Ref), To: domain.Serving(b.Ref), Reason: domain.FailureMove, RequestedAt: t0, AllowUntil: until}
				tx.Switches, tx.Pending = []domain.Switch{move}, map[domain.RouteKey]domain.EventID{defaultOf("eu"): move.ID}
			}
			commitStored(t, dir, tx)
			plan := coreNeededAsPlanned(t, dir, c.needed)
			if holds := slices.Contains(plan.Servers(), a.Ref); holds != c.moving {
				t.Errorf("the plan holds the server the move leaves: %t", holds)
			}
		})
	}
}

// Each stored slot needs the core as the daemon's plan for it does: one off the VPN does once UniFi has
// its VPN Client, or with no Network API key, and one being deleted or never given a client doesn't.
func TestCoreNeededAsTheSlotIsPlumbed(t *testing.T) {
	for name, c := range map[string]struct {
		exit      domain.Exit
		selection domain.Selection
		network   domain.NetworkID
		key       bool
		deleting  bool
		needed    bool
	}{
		"off the VPN with no key":            {exit: domain.DirectExit(), selection: domain.Direct(), needed: true},
		"off the VPN with its client":        {exit: domain.BlockExit(), selection: domain.Blocked(), network: "net-eu", key: true, needed: true},
		"off the VPN before its client":      {exit: domain.DirectExit(), selection: domain.Direct(), key: true, needed: false},
		"off the VPN while it is deleted":    {exit: domain.DirectExit(), selection: domain.Direct(), network: "net-eu", deleting: true, needed: false},
		"on a server while it is deleted":    {exit: domain.ServerExit("a"), selection: domain.Closed(domain.Deleting), deleting: true, needed: false},
		"on a server before its client":      {exit: domain.ServerExit("a"), selection: domain.Closed(domain.NoUsableServer), key: true, needed: true},
		"on a source that has none to offer": {exit: domain.SourceExit("aurora"), selection: domain.Closed(domain.NoUsableServer), needed: false},
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			if c.key {
				withNetworkKey(t, dir)
			}
			intent, err := domain.NewIntent("EU", c.exit, nil)
			if err != nil {
				t.Fatal(err)
			}
			slot, secrets := keyedSlot(t, intent, c.network)
			tx := transaction{
				Sources:  []domain.Source{{ID: "aurora", Revision: 1, Name: "Aurora", Origin: domain.ManualOrigin(domain.Manual{})}},
				Lineages: []domain.Lineage{lineage(t, "a", "aurora", "NL", "a.example").Orphaned(t0)},
				Slots:    []slotRow{{Slot: slot, Deleting: c.deleting, routeState: routeState{Selection: c.selection}}},
				Secrets:  secrets,
			}
			if _, server := c.exit.Server(); server {
				tx.Lineages = []domain.Lineage{lineage(t, "a", "aurora", "NL", "a.example")}
			}
			commitStored(t, dir, tx)
			coreNeededAsPlanned(t, dir, c.needed)
		})
	}
}

// The probe routes of an Exit in use need the core, as many as the window holds of them and when there
// are too many to hold at once, and so does no slot once its Exit is gone.
func TestCoreNeededForProbeRoutes(t *testing.T) {
	for name, servers := range map[string]int{"none": 0, "a few": 3, "more than the window holds": maxProbeRoutes + 5} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			intent, err := domain.NewIntent("EU", domain.SourceExit("aurora"), nil)
			if err != nil {
				t.Fatal(err)
			}
			slot, secrets := keyedSlot(t, intent, "")
			tx := transaction{
				Sources: []domain.Source{{ID: "aurora", Revision: 1, Name: "Aurora", Origin: domain.ManualOrigin(domain.Manual{})}},
				Slots:   []slotRow{{Slot: slot, routeState: routeState{Selection: domain.Closed(domain.NoUsableServer)}}},
				Secrets: secrets,
			}
			for i := range servers {
				id := fmt.Sprintf("s%02d", i)
				tx.Lineages = append(tx.Lineages, lineage(t, id, "aurora", "NL", id+".example"))
			}
			commitStored(t, dir, tx)
			coreNeededAsPlanned(t, dir, servers > 0)
		})
	}
	coreNeededAsPlanned(t, t.TempDir(), false)
}
