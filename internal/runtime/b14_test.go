package runtime

import (
	"context"
	"errors"
	"math"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"sidegate/internal/domain"
)

// B14 repros: what a hop's QUIC and masks tell the core is bounded as it is rendered (C11), an exit
// never moves onto a list the core may not hold as planned (C14), a close that fails is tried again
// before it is spent (C41), and a stale rule's tag reaches `xray api rmrules` as a tag alone.

// C11: the windows are capped at 64 MiB with each initial one within its max, the peer's streams at 1024
// and every mask delay at 5 s. The server keeps what it was given, which its identity hashes.
func TestB14RenderBoundsQuicWindowsStreamsAndMaskDelays(t *testing.T) {
	const mib = 1 << 20
	for _, c := range []struct {
		name string
		in   domain.QuicParams
		want obj
	}{
		{"unbounded", domain.QuicParams{InitStreamReceiveWindow: 1 << 40, MaxStreamReceiveWindow: 1 << 40,
			InitConnectionReceiveWindow: math.MaxUint64, MaxConnectionReceiveWindow: 32 * mib, MaxIncomingStreams: math.MaxInt64},
			obj{"initStreamReceiveWindow": uint64(64 * mib), "maxStreamReceiveWindow": uint64(64 * mib),
				"initConnectionReceiveWindow": uint64(32 * mib), "maxConnectionReceiveWindow": uint64(32 * mib), "maxIncomingStreams": int64(1024)}},
		{"an initial window past its max", domain.QuicParams{InitStreamReceiveWindow: 8 * mib, MaxStreamReceiveWindow: 4 * mib},
			obj{"initStreamReceiveWindow": uint64(4 * mib), "maxStreamReceiveWindow": uint64(4 * mib)}},
		{"within bounds", domain.QuicParams{Congestion: "bbr", InitStreamReceiveWindow: 1 * mib, MaxConnectionReceiveWindow: 20 * mib, MaxIncomingStreams: 200},
			obj{"congestion": "bbr", "initStreamReceiveWindow": uint64(1 * mib), "maxConnectionReceiveWindow": uint64(20 * mib), "maxIncomingStreams": int64(200)}},
	} {
		t.Run(c.name, func(t *testing.T) {
			if !c.in.Valid() {
				t.Fatal("the domain refuses the params")
			}
			in := c.in
			if got := renderQuicParams(c.in); !reflect.DeepEqual(got, c.want) {
				t.Errorf("rendered %v, want %v", got, c.want)
			}
			if c.in != in {
				t.Error("rendering changed the hop's own params")
			}
		})
	}

	fragment := &domain.FragmentMask{Packets: "tlshello", Length: "100-200", Delay: "2147483647", Delays: []string{"10-2147483647", "100", "6000"}}
	custom := &domain.HeaderCustomTCP{Clients: [][]domain.CustomTCPItem{{{Delay: "2147483647"}, {Delay: "1-20", Rand: 8}, {Delay: "7000-9000"}}}}
	masks := []domain.TCPMask{{Type: domain.MaskFragment, Fragment: fragment}, {Type: domain.MaskHeaderCustom, HeaderCustom: custom}}
	for _, m := range masks {
		if !m.Valid() {
			t.Fatalf("the domain refuses %s", m.Type)
		}
	}
	got := renderTCPMasks(masks)
	frag := got[0]["settings"].(obj)
	if frag["delay"] != "5000" || !slices.Equal(frag["delays"].([]string), []string{"10-5000", "100", "5000"}) || frag["length"] != "100-200" {
		t.Errorf("fragment rendered %v", frag)
	}
	var delays []any
	for _, item := range got[1]["settings"].(obj)["clients"].([][]obj)[0] {
		delays = append(delays, item["delay"])
	}
	if !slices.Equal(delays, []any{"5000", "1-20", "5000-5000"}) {
		t.Errorf("header-custom delays rendered %v", delays)
	}
	if fragment.Delay != "2147483647" || fragment.Delays[0] != "10-2147483647" || custom.Clients[0][0].Delay != "2147483647" {
		t.Error("rendering changed the hop's own masks")
	}
}

// C14: an edit that changes a rule's list and its exit together, while the rewrite that carries the list
// can't land, never moves the old list onto the new exit: the rule goes to block, and the slot isn't
// Ready on it, for as long as the rewrite fails. Once it lands the rule moves, and the slot opens again
// a poll after its last failed check.
func TestB14AnExitNeverMovesOntoAListTheCoreMayNotHold(t *testing.T) {
	r := newCoreRig(t)
	old, now := digestOf("aaaaaaaa"), digestOf("bbbbbbbb")
	r.adopted(r.ruled(1, onSrv, ruleOn("r1", "aaaaaaaa", onNext)))
	r.failRewrites(true)
	edited := r.ruled(2, onSrv, ruleOn("r1", "bbbbbbbb", domain.Direct()))
	for pass := range 3 {
		report, err := r.pass(edited)
		one := r.slot(report, "slot1")
		if err == nil {
			t.Fatalf("pass %d: no error", pass)
		}
		if got := r.override("slot1.r1"); got != blockTag {
			t.Fatalf("pass %d: r1 on %q over list %s, want %q", pass, got, one.AppliedDigests["r1"][:8], blockTag)
		}
		if one.Phase == Ready || r.up("pxa1") {
			t.Fatalf("pass %d: slot1 open on %+v", pass, one)
		}
		if two := r.slot(report, "slot2"); two.Phase != Ready {
			t.Fatalf("pass %d: slot2 %+v", pass, two)
		}
	}

	r.failRewrites(false)
	rewrites := len(r.rewrites())
	for limit := time.Now().Add(5 * time.Second); len(r.rewrites()) == rewrites && time.Now().Before(limit); time.Sleep(50 * time.Millisecond) {
		r.pass(edited)
	}
	r.w.poll = 10 * time.Millisecond
	time.Sleep(r.w.poll)
	report, err := r.pass(edited)
	one := r.slot(report, "slot1")
	if err != nil || one.Phase != Ready || one.AppliedDigests["r1"] != now || !one.Rules["r1"].IsDirect() || r.override("slot1.r1") != directTag {
		t.Fatalf("once it lands: %+v on %q, error %v", one, r.override("slot1.r1"), err)
	}
	if one.AppliedDigests["r1"] == old {
		t.Fatal("the old list is still held")
	}
}

// C41: a close whose destroy fails isn't spent: the next pass tries it again, and only a clean try, or
// three of them, spends it and reports it.
func TestB14AFailedCloseIsTriedAgainAndThenSpent(t *testing.T) {
	for _, c := range []struct {
		name          string
		failures      int
		tries, closed int // Destroys tried and done in all.
	}{
		{"once", 1, 2, 1},
		{"every time", math.MaxInt, 3, 0},
	} {
		t.Run(c.name, func(t *testing.T) {
			r := newCoreRig(t)
			r.pass(r.plan(1, Passage{}, Passage{}))
			tries, left := 0, c.failures
			r.mu.Lock()
			r.closing = func(uint32) error {
				tries++
				if left > 0 {
					left--
					return errors.New("inet_diag: operation not supported")
				}
				return nil
			}
			r.mu.Unlock()
			for gen := uint64(2); gen < 7; gen++ {
				report, err := r.pass(forcedClose(r.plan(gen, Passage{}, Passage{}), 0))
				spent := slices.Equal(r.slot(report, "slot1").FlowsClosed, []domain.EventID{"opslot1"})
				failed := err != nil && strings.Contains(err.Error(), "close flows of slot1")
				r.mu.Lock()
				n := tries
				r.mu.Unlock()
				switch {
				case n < c.tries && (spent || !failed):
					t.Fatalf("pass %d: %d tries and spent=%v, error %v: a failed close was spent", gen, n, spent, err)
				case n == c.tries && !spent:
					t.Fatalf("pass %d: %d tries and the close isn't spent, error %v", gen, n, err)
				case n > c.tries:
					t.Fatalf("pass %d: %d tries, want %d", gen, n, c.tries)
				}
			}
			if len(r.destroyed) != c.closed {
				t.Errorf("destroyed %v", r.destroyed)
			}
		})
	}
}

// B05 follow-up: a stale rule's tag, which another writer chose, goes to `xray api rmrules` after `--`, so
// one that begins with a dash is read as a tag and never as a flag.
func TestB14AStaleRuleTagIsNeverAFlag(t *testing.T) {
	core := newProbeRuleCore(t)
	cp := probeRulePlan(t, "a")
	obs := readbackOf(cp)
	obs.rules = append(obs.rules, routeRule{RuleTag: "-server=unix:///tmp/elsewhere"}, routeRule{RuleTag: "foreign"})
	if _, err := passOn(core.x).hotApply(context.Background(), cp, obs, false); err != nil {
		t.Fatal(err)
	}
	var removals []string
	for _, cmd := range core.commands(t) {
		if strings.Contains(cmd, " rmrules ") {
			removals = append(removals, cmd)
		}
	}
	want := "api rmrules " + core.x.apiServer() + " -- -server=unix:///tmp/elsewhere foreign"
	if len(removals) != 1 || strings.TrimSpace(removals[0]) != want {
		t.Fatalf("removals %q, want %q", removals, want)
	}
}

// C14, an exit to block: an edit that moves a rule to Blocked or DownBlocked with a new list, while the
// rewrite can't land, leaves the old list on block, which the readback of a planned block can't tell
// from the new one. The slot still isn't Applied on the old list: its gate closes, what it last verified
// stays, and the rule's close waits until the new list lands.
func TestB14AListVerifiedOnAnotherExitIsNotHeldOnBlock(t *testing.T) {
	for name, exit := range map[string]domain.Selection{"Blocked": domain.Blocked(), "DownBlocked": domain.DownBlocked(domain.ConfirmedDead)} {
		t.Run(name, func(t *testing.T) {
			r := newCoreRig(t)
			r.adopted(r.ruled(1, onSrv, ruleOn("r1", "aaaaaaaa", onNext)))
			before := r.w.verified["slot1"]
			r.failRewrites(true)
			rule := ruleOn("r1", "bbbbbbbb", exit)
			rule.CloseFlows = "op1"
			edited := r.ruled(2, onSrv, rule)
			for pass := range 2 {
				report, err := r.pass(edited)
				one := r.slot(report, "slot1")
				if err == nil || one.Phase == Ready || r.up("pxa1") || len(one.FlowsClosed) != 0 || len(r.destroyed) != 0 {
					t.Fatalf("pass %d: %+v, destroyed %v, error %v", pass, one, r.destroyed, err)
				}
				if got := r.override("slot1.r1"); got != blockTag {
					t.Fatalf("pass %d: r1 on %q", pass, got)
				}
				if !r.w.verified["slot1"].equal(before) {
					t.Fatalf("pass %d: verified %+v, want what it was %+v", pass, r.w.verified["slot1"], before)
				}
			}

			r.failRewrites(false)
			rewrites := len(r.rewrites())
			for limit := time.Now().Add(5 * time.Second); len(r.rewrites()) == rewrites && time.Now().Before(limit); time.Sleep(50 * time.Millisecond) {
				r.pass(edited)
			}
			r.w.poll = 10 * time.Millisecond
			time.Sleep(r.w.poll)
			report, err := r.pass(edited)
			one := r.slot(report, "slot1")
			if err != nil || one.Phase != Ready || one.AppliedDigests["r1"] != digestOf("bbbbbbbb") || !slices.Equal(one.FlowsClosed, []domain.EventID{"op1"}) {
				t.Fatalf("once it lands: %+v, error %v", one, err)
			}
		})
	}
}
