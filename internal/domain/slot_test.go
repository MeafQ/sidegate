package domain

import (
	"errors"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestSlotAdmission(t *testing.T) {
	cases := []struct {
		name string
		slot string
		exit Exit
		ok   bool
	}{
		{"a group", "EU", GroupExit("g"), true},
		{"a server", "EU", ServerExit("a"), true},
		{"a source", "EU", SourceExit("s"), true},
		{"all servers", "EU", AllExit(), true},
		{"Direct", "EU", DirectExit(), true},
		{"Block", "EU", BlockExit(), true},
		{"no name", " ", GroupExit("g"), false},
		{"no Exit", "EU", Exit{}, false},
		{"an empty server is no Exit", "EU", ServerExit(""), false},
		{"both", "EU", Exit{server: "a", group: "g"}, false},
		{"a group sent to the WAN", "EU", Exit{group: "g", off: toWAN}, false},
		{"all servers and a source", "EU", Exit{builtIn: BuiltInAll, source: "s"}, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			intent, err := NewIntent(c.slot, c.exit, nil)
			if (err == nil) != c.ok {
				t.Fatalf("err = %v, want ok = %v", err, c.ok)
			}
			if err == nil && (intent.Name() != c.slot || intent.Exit() != c.exit) {
				t.Fatalf("intent = %+v", intent)
			}
		})
	}
	if _, ok := GroupExit("g").Server(); ok {
		t.Fatal("a group Exit named a server")
	}
	if _, ok := ServerExit("a").Group(); ok {
		t.Fatal("a server Exit named a group")
	}
}

// Every kind of Exit answers to its own arm and no other, and names itself as the page does.
func TestAnExitIsOneKind(t *testing.T) {
	for _, c := range []struct {
		exit Exit
		kind string
	}{
		{ServerExit("a"), "server"},
		{GroupExit("g"), "group"},
		{SourceExit("s"), "source"},
		{AllExit(), "all"},
		{DirectExit(), "direct"},
		{BlockExit(), "block"},
	} {
		_, server := c.exit.Server()
		_, group := c.exit.Group()
		_, source := c.exit.Source()
		got := map[string]bool{"server": server, "group": group, "source": source, "all": c.exit.All(), "direct": c.exit.Direct(), "block": c.exit.Block()}
		for kind, is := range got {
			if is != (kind == c.kind) {
				t.Errorf("the %s Exit reads as %s: %v", c.kind, kind, is)
			}
		}
		if c.exit.Kind() != c.kind {
			t.Errorf("the %s Exit says it is %s", c.kind, c.exit.Kind())
		}
		if _, off := c.exit.OffVPN(); off != (c.kind == "direct" || c.kind == "block") {
			t.Errorf("the %s Exit is off the VPN: %v", c.kind, off)
		}
	}
}

func TestOwnerKeysRoundTrip(t *testing.T) {
	owners := map[string]Owner{"group/g": GroupOwner("g"), "source/s": SourceOwner("s"), "builtin/all": AllOwner(),
		"slot/x": SlotOwner("x"), "rule/x/r1": RuleOwner("x", "r1")}
	for key, want := range owners {
		if got, err := ParseOwner(key); err != nil || got != want || got.String() != key {
			t.Errorf("%s came back %+v, %v", key, got, err)
		}
	}
	for _, bad := range []string{"", "slot", "slot/", "builtin/", "builtin/some", "rule/x", "rule/x/", "rule//r1", "rule/x/r1/y", "other/x"} {
		if got, err := ParseOwner(bad); err == nil {
			t.Errorf("%q came back %+v", bad, got)
		}
	}
}

// A rule's owner is never its slot's default, which is what SlotOwner alone stands for.
func TestAnOwnerAnswersToItsOwnArmAlone(t *testing.T) {
	for kind, o := range map[string]Owner{"group": GroupOwner("g"), "source": SourceOwner("s"), "all": AllOwner(), "slot": SlotOwner("x"), "rule": RuleOwner("x", "r1")} {
		_, group := o.Group()
		_, source := o.Source()
		_, slot := o.Slot()
		_, rule := o.Rule()
		for arm, is := range map[string]bool{"group": group, "source": source, "all": o.All(), "slot": slot, "rule": rule} {
			if is != (arm == kind) {
				t.Errorf("the %s owner reads as %s: %v", kind, arm, is)
			}
		}
	}
	if key, _ := RuleOwner("x", "r1").Rule(); key != (RouteKey{Slot: "x", Rule: "r1"}) {
		t.Errorf("rule owner's route = %+v", key)
	}
}

func TestValidID(t *testing.T) {
	for id, want := range map[string]bool{"a": true, "A-z_09": true, strings.Repeat("a", 32): true, strings.Repeat("a", 33): false,
		"": false, "a.b": false, "a/b": false, "a b": false, "é": false} {
		if got := ValidID(id); got != want {
			t.Errorf("ValidID(%q) = %v", id, got)
		}
	}
}

// A down route the core drops is down, and it is neither the owner's Block nor an undecided slot, so
// no comparison of selections takes one for another.
func TestADownRouteTheCoreDropsIsItsOwnSelection(t *testing.T) {
	held := DownBlocked(ConfirmedDead)
	if reason, down := held.Down(); !down || reason != ConfirmedDead || !held.IsDownBlocked() {
		t.Errorf("down = %v, %v", reason, down)
	}
	if held.IsBlocked() || held.IsDirect() || held.OffVPN() {
		t.Error("reads as an Exit the owner chose")
	}
	if _, serving := held.Server(); serving {
		t.Error("serves")
	}
	others := []Selection{{}, Closed(Unselected), Closed(ConfirmedDead), Blocked(), Direct(), DownBlocked(Unselected), DownBlocked(NoUsableServer),
		Serving(ServerRef{Lineage: "a"})}
	for _, s := range others {
		if s == held {
			t.Errorf("%+v equals it", s)
		}
		if reason, down := s.Down(); s.IsDownBlocked() != (down && s != Closed(reason)) {
			t.Errorf("%+v reads as dropped by the core: %v", s, s.IsDownBlocked())
		}
	}
	if DownBlocked(Unselected) == Closed(Unselected) {
		t.Error("a held route is an unclaimed one")
	}
}

func TestAllocateTakesTheLowestFreeOrdinal(t *testing.T) {
	var taken []Allocation
	for want := uint8(1); want <= MaxSlots; want++ {
		a, err := Allocate(taken, nil, SlotKeys{})
		if err != nil {
			t.Fatal(err)
		}
		if a.Ordinal != want || a.PeerListenPort != 51830+uint16(want) || a.TPROXYPort != 12340+uint16(want) {
			t.Fatalf("allocation %d = %+v", want, a)
		}
		taken = append(taken, a)
	}
	if _, err := Allocate(taken, nil, SlotKeys{}); !errors.Is(err, ErrNoAllocation) {
		t.Fatalf("ninth allocation: %v", err)
	}
	a, err := Allocate(taken[1:], nil, SlotKeys{})
	if err != nil || a.Ordinal != 1 || a.Tunnel.String() != "10.70.1.0/30" {
		t.Fatalf("freed ordinal: %+v, %v", a, err)
	}
}

// A timed switch returns to another Exit than its own at a set time, kept in UTC, and any Exit can be
// either end. A time already past still builds, so a daemon that was down loads what fell due.
func TestATimedIntentReturnsElsewhereAtASetTime(t *testing.T) {
	at := time.Date(2026, 11, 27, 13, 0, 0, 0, time.FixedZone("CET", 3600))
	exits := []Exit{ServerExit("a"), GroupExit("g"), SourceExit("s"), RouteExit("sr"), AllExit(), DirectExit(), BlockExit()}
	for _, exit := range exits {
		for _, back := range exits {
			intent, err := NewIntent("EU", exit, &Revert{Exit: back, At: at})
			if back == exit {
				if !errors.Is(err, ErrRevertSame) {
					t.Errorf("%s returning to itself: %v", exit.Kind(), err)
				}
				continue
			}
			r, armed := intent.Revert()
			if err != nil || !armed || r.Exit != back || !r.At.Equal(at) || r.At.Location() != time.UTC || intent.Base() != back || intent.Exit() != exit {
				t.Errorf("%s returning to %s: %+v %v", exit.Kind(), back.Kind(), intent, err)
			}
		}
	}
	if _, err := NewIntent("EU", DirectExit(), &Revert{Exit: BlockExit()}); !errors.Is(err, ErrRevertAt) {
		t.Errorf("a return at no time: %v", err)
	}
	if _, err := NewIntent("EU", DirectExit(), &Revert{Exit: Exit{}, At: at}); err == nil {
		t.Error("a return to no Exit built")
	}
	if _, err := NewIntent("EU", DirectExit(), &Revert{Exit: BlockExit(), At: time.Unix(0, 0)}); err != nil {
		t.Errorf("a return long past: %v", err)
	}
	permanent, _ := NewIntent("EU", DirectExit(), nil)
	if _, armed := permanent.Revert(); armed || permanent.Base() != DirectExit() {
		t.Errorf("a switch for good reads as timed: %+v", permanent)
	}
	back := Revert{Exit: BlockExit(), At: at}
	intent, _ := NewIntent("EU", DirectExit(), &back)
	back.Exit = GroupExit("g")
	if r, _ := intent.Revert(); r.Exit != BlockExit() {
		t.Error("the intent shares the Revert it was built from")
	}
}

// The host slot sits past every VPN Client's ordinal and port, so it neither takes one nor is handed one.
func TestTheHostSlotIsNoClientsAllocation(t *testing.T) {
	host := HostAllocation()
	if !host.IsHost() || host.Ordinal != 9 || host.TPROXYPort != 12349 {
		t.Fatalf("host allocation = %+v", host)
	}
	if host.Tunnel.IsValid() || host.PeerListenPort != 0 || host.Keys != (SlotKeys{}) || host.NetworkID != "" {
		t.Fatalf("the host slot holds a client's resources: %+v", host)
	}
	taken := []Allocation{host}
	for range MaxSlots {
		a, err := Allocate(taken, nil, SlotKeys{})
		if err != nil {
			t.Fatal(err)
		}
		if a.IsHost() || a.Ordinal > MaxSlots || a.TPROXYPort == HostTPROXYPort {
			t.Fatalf("Allocate handed a client %+v", a)
		}
		taken = append(taken, a)
	}
	if _, err := Allocate(taken, nil, SlotKeys{}); !errors.Is(err, ErrNoAllocation) {
		t.Fatalf("a ninth client got %v, want ErrNoAllocation", err)
	}
}

func TestAHostScopeNamesTheCoresUsersAndItsApps(t *testing.T) {
	core := (HostScope{}).Users()
	if len(core) != 9 || !slices.Contains(core, "_apt") || slices.Contains(core, "unifi-protect") || slices.Contains(core, "unifi-drive") {
		t.Fatalf("core = %v", core)
	}
	protect := (HostScope{Protect: true}).Users()
	if !slices.Equal(protect[len(core):], []string{"unifi-protect", "unifi-protect-ai"}) || !slices.Equal(protect[:len(core)], core) {
		t.Fatalf("protect = %v", protect)
	}
	if access := (HostScope{Access: true}).Users(); !slices.Equal(access[len(core):], []string{"unifi-access", "unifi-user-assets"}) {
		t.Fatalf("access = %v", access)
	}
	all := (HostScope{Protect: true, Drive: true, Access: true, Talk: true, Connect: true}).Users()
	if len(all) != 9+2+9+2+1+1 || !slices.Contains(all, "unifi-talk") || !slices.Contains(all, "unifi-connect") || !slices.Contains(all, "unifi-drive-admin") {
		t.Fatalf("all = %v", all)
	}
	for _, u := range all {
		if u == "root" {
			t.Fatal("the scope names root")
		}
	}
}
