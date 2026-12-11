package runtime

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"sidegate/internal/catalogue"
	"sidegate/internal/domain"
)

// B14 repros: what a hop's QUIC and masks tell the core is bounded as it is rendered (C11), an exit
// never moves onto a list the core may not hold as planned (C14), a close that fails is tried again
// before it is spent (C41), and a stale rule's tag reaches `xray api rmrules` as a tag alone.

// C11 and B17's S08 probe, from a feed's bytes to the core's JSON: the windows are capped at 64 MiB with
// each initial one within its max, the peer's streams at 1024, every mask delay at 5 s and a noise's
// random bytes at 4 KiB. The server keeps what it was given, which its identity hashes and its text says.
func TestB14RenderBoundsQuicWindowsStreamsAndMaskDelays(t *testing.T) {
	const mib = 1 << 20
	for _, c := range []struct {
		name, quic string
		want       obj
	}{
		{"unbounded", fmt.Sprintf(`{"initStreamReceiveWindow":%d,"maxStreamReceiveWindow":%d,"initConnectionReceiveWindow":%d,"maxConnectionReceiveWindow":%d,"maxIncomingStreams":%d}`,
			uint64(1<<40), uint64(1<<40), uint64(math.MaxUint64), 32*mib, int64(math.MaxInt64)),
			obj{"initStreamReceiveWindow": uint64(64 * mib), "maxStreamReceiveWindow": uint64(64 * mib),
				"initConnectionReceiveWindow": uint64(32 * mib), "maxConnectionReceiveWindow": uint64(32 * mib), "maxIncomingStreams": int64(1024)}},
		{"an initial window past its max", fmt.Sprintf(`{"initStreamReceiveWindow":%d,"maxStreamReceiveWindow":%d}`, 8*mib, 4*mib),
			obj{"initStreamReceiveWindow": uint64(4 * mib), "maxStreamReceiveWindow": uint64(4 * mib)}},
		{"within bounds", fmt.Sprintf(`{"congestion":"bbr","initStreamReceiveWindow":%d,"maxConnectionReceiveWindow":%d,"maxIncomingStreams":200}`, 1*mib, 20*mib),
			obj{"congestion": "bbr", "initStreamReceiveWindow": uint64(1 * mib), "maxConnectionReceiveWindow": uint64(20 * mib), "maxIncomingStreams": int64(200)}},
	} {
		t.Run(c.name, func(t *testing.T) {
			hop := feedHop(t, `{"outbounds":[{"tag":"hy","protocol":"hysteria","settings":{"version":2,"address":"1.2.3.4","port":443},
				"streamSettings":{"network":"hysteria","security":"tls","tlsSettings":{"serverName":"example.com","alpn":["h3"]},
				"hysteriaSettings":{"version":2,"auth":"secret"},"finalmask":{"quicParams":`+c.quic+`}}}]}`)
			given := *hop.Transport.FinalMask.Quic
			if got := renderQuicParams(given, true); !reflect.DeepEqual(got, c.want) {
				t.Errorf("rendered %v, want %v", got, c.want)
			}
			if *hop.Transport.FinalMask.Quic != given || !reflect.DeepEqual(renderQuicParams(given, false), nonZero(renderQuicParams(given, false))) {
				t.Error("rendering changed the hop's own params")
			}
		})
	}

	hop := feedHop(t, `{"outbounds":[{"tag":"p","protocol":"trojan","settings":{"servers":[{"address":"1.2.3.4","port":443,"password":"pw"}]},
		"streamSettings":{"network":"xhttp","security":"tls","tlsSettings":{"serverName":"example.com"},"finalmask":{
		"tcp":[{"type":"fragment","settings":{"packets":"tlshello","length":"100-200","delay":"2147483647","delays":["10-2147483647",100,6000]}}],
		"udp":[{"type":"noise","settings":{"noise":[{"rand":"10-100000","delay":"7000-9000"},{"rand":5,"delay":1}]}}]}}}]}`)
	core, err := renderHop("p", hop)
	if err != nil {
		t.Fatal(err)
	}
	b, _ := json.Marshal(core["streamSettings"].(obj)["finalmask"])
	want := `{"tcp":[{"settings":{"delay":5000,"delays":["10-5000",100,5000],"length":"100-200","packets":"tlshello"},"type":"fragment"}],` +
		`"udp":[{"settings":{"noise":[{"delay":"5000-5000","rand":"10-4096"},{"delay":1,"rand":5}]},"type":"noise"}]}`
	if string(b) != want {
		t.Errorf("the core's finalmask\n%s\nwant\n%s", b, want)
	}
	text, err := renderOutbound("p", hop)
	if err != nil {
		t.Fatal(err)
	}
	if b, _ := json.Marshal(text["streamSettings"].(obj)["finalmask"]); !strings.Contains(string(b), "2147483647") || !strings.Contains(string(b), "10-100000") {
		t.Errorf("the server's text lost what it was given: %s", b)
	}
	custom := pastedHop(t, `{"outbounds":[{"tag":"p","protocol":"trojan","settings":{"servers":[{"address":"1.2.3.4","port":443,"password":"pw"}]},
		"streamSettings":{"network":"raw","security":"tls","tlsSettings":{"serverName":"example.com"},"finalmask":{
		"tcp":[{"type":"header-custom","settings":{"clients":[[{"delay":"2147483647","rand":1},{"delay":"1-20","rand":8},{"delay":"7000-9000","rand":1}]]}}]}}}]}`)
	core, err = renderHop("p", custom)
	if err != nil {
		t.Fatal(err)
	}
	var delays []any
	for _, item := range core["streamSettings"].(obj)["finalmask"].(obj)["tcp"].([]obj)[0]["settings"].(obj)["clients"].([]any)[0].([]any) {
		delays = append(delays, item.(obj)["delay"])
	}
	if fmt.Sprint(delays) != "[5000 1-20 5000-5000]" {
		t.Errorf("header-custom delays rendered %v", delays)
	}
}

// feedHop is the one hop of the one server a feed lists.
func feedHop(t *testing.T, feed string) domain.Hop {
	t.Helper()
	doc, err := catalogue.Parse([]byte(feed), catalogue.Detect, catalogue.DefaultLimits())
	if err != nil || len(doc.Entries()) != 1 {
		t.Fatalf("parse: %v, %d entries", err, len(doc.Entries()))
	}
	_, hops := doc.Entries()[0].Server.Closure()
	return hops[0]
}

// pastedHop is the one hop of the one server of pasted text, which may carry what a feed may not.
func pastedHop(t *testing.T, text string) domain.Hop {
	t.Helper()
	doc, err := catalogue.ParsePasted(text, catalogue.DefaultLimits())
	if err != nil || len(doc.Entries()) != 1 {
		t.Fatalf("parse: %v, %d entries", err, len(doc.Entries()))
	}
	_, hops := doc.Entries()[0].Server.Closure()
	return hops[0]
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
