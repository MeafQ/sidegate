package runtime

import (
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"sidegate/internal/domain"
)

// ruled is plan generation of the rig with slot1 on def and rules before it, and slot2 on srv.
func (r *coreRig) ruled(generation uint64, def domain.Selection, rules ...RuleTarget) *Plan {
	r.t.Helper()
	one := workerTarget(r.slots[0], def, Passage{})
	one.Rules = rules
	p, err := NewPlan(generation, []SlotTarget{one, workerTarget(r.slots[1], onSrv, Passage{})}, r.servers, nil)
	if err != nil {
		r.t.Fatal(err)
	}
	return &p
}

// adopted starts the rig with slot1's rules already in the core, each route on what p has it on.
func (r *coreRig) adopted(p *Plan) {
	r.t.Helper()
	cp := r.w.corePlan(*p, time.Now(), nil)
	var tags []string
	for _, rule := range slotRules(cp.rules()) {
		tags = append(tags, rule.RuleTag)
	}
	r.write("rules", strings.Join(tags, "\n")+"\n")
	var balancers, inbounds []string
	r.mu.Lock()
	for _, s := range cp.Slots {
		inbounds = append(inbounds, listeners(s.ID, s.mode())...)
		for _, route := range s.routes() {
			tag := balancerTag(route.key)
			balancers = append(balancers, tag)
			r.overrides[domain.SlotID(strings.TrimPrefix(tag, "b."))] = servedTag(route.selection)
		}
	}
	r.mu.Unlock()
	r.write("balancers", strings.Join(balancers, "\n")+"\n")
	r.setInbounds(append(inbounds, probeTag)...)
	r.healthy(p)
}

// rewrites is every `xray api adrules` without -append, by its arguments.
func (r *coreRig) rewrites() []string {
	b, _ := os.ReadFile(r.path("rewrites"))
	return strings.FieldsFunc(string(b), func(c rune) bool { return c == '\n' })
}

func (r *coreRig) override(route string) string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.overrides[domain.SlotID(route)]
}

func (r *coreRig) rulesNow() []string {
	b, _ := os.ReadFile(r.path("rules"))
	return strings.Fields(string(b))
}

// failRewrites makes each routing replace fail, or lets them land again.
func (r *coreRig) failRewrites(failing bool) {
	if failing {
		r.write("fail-adrules", "")
	} else {
		os.Remove(r.path("fail-adrules"))
	}
}

var onNext = domain.Serving(testRef("next"))

// A switch moves its route by its override alone, whichever route it is. No rule is written, so no other
// route's override is reset and no list is sent again, and no link moves.
func TestASwitchOwesNoRewrite(t *testing.T) {
	moves := func(prior, sel domain.Selection) RuleTarget {
		rule := ruleOn("r1", "aaaaaaaa", sel)
		if ref, serving := prior.Server(); serving && sel == onNext {
			rule.Passage = MoveFrom(ref, time.Now().Add(30*time.Second))
		}
		return rule
	}
	for _, c := range []struct {
		name         string
		from, to     domain.Selection
		overrideStep string
	}{
		{"between servers", onSrv, onNext, "core override b.slot1.r1 -> " + outboundTag(testRef("next"))},
		{"to Direct", onSrv, domain.Direct(), "core override b.slot1.r1 -> " + directTag},
		{"to Block", onSrv, domain.Blocked(), "core override b.slot1.r1 -> block"},
		{"from Block", domain.Blocked(), onNext, "core override b.slot1.r1 -> " + outboundTag(testRef("next"))},
	} {
		t.Run(c.name, func(t *testing.T) {
			r := newCoreRig(t)
			r.adopted(r.ruled(1, onSrv, moves(c.from, c.from)))
			report, err := r.pass(r.ruled(2, onSrv, moves(c.from, c.to)))
			if err != nil || !slices.Equal(report.Steps, []string{c.overrideStep}) {
				t.Fatalf("steps %q, error %v", report.Steps, err)
			}
			one := r.slot(report, "slot1")
			if one.Phase != Ready || one.Applied != onSrv || one.Rules["r1"] != c.to {
				t.Errorf("slot1 reports %v, %v, %v", one.Phase, one.Applied, one.Rules)
			}
			if got := r.rewrites(); len(got) != 0 || len(r.flagWrites()) != 0 {
				t.Errorf("rewrote %q, wrote links %v", got, r.flagWrites())
			}
		})
	}
	t.Run("the default", func(t *testing.T) {
		r := newCoreRig(t)
		r.healthy(r.plan(1, Passage{}, Passage{}))
		report, err := r.pass(r.plan(2, MoveFrom(testRef("srv"), time.Now().Add(30*time.Second)), Passage{}, onNext))
		if err != nil || !slices.Equal(report.Steps, []string{"core override b.slot1 -> " + outboundTag(testRef("next"))}) || len(r.flagWrites()) != 0 {
			t.Fatalf("steps %q, writes %v, error %v", report.Steps, r.flagWrites(), err)
		}
	})
}

// A rule that goes down is dropped while its slot's other routes serve on, its link untouched, and it
// reads as dropped until its selection says otherwise. Then it comes back the same way.
func TestADownRuleIsDroppedWithNoBounceOfItsSlot(t *testing.T) {
	r := newCoreRig(t)
	rule := func(sel domain.Selection, p Passage) RuleTarget {
		rule := ruleOn("r1", "aaaaaaaa", sel)
		rule.Passage = p
		return rule
	}
	ahead := func() time.Time { return time.Now().Add(30 * time.Second) }
	r.adopted(r.ruled(1, domain.Direct(), rule(onSrv, Passage{})))
	for i, c := range []struct {
		name    string
		rule    RuleTarget
		applied domain.Selection
		tag     string
	}{
		{"its server dies", rule(down, MoveFrom(testRef("srv"), ahead())), dropped, blockTag},
		{"still down, its deadline spent", rule(down, MoveFrom(testRef("srv"), time.Now().Add(-time.Second))), dropped, blockTag},
		{"a server comes", rule(onNext, Passage{}), onNext, outboundTag(testRef("next"))},
		{"the owner takes it off the VPN", rule(domain.Direct(), Passage{}), domain.Direct(), directTag},
		{"and back, with nothing ready", rule(domain.Closed(domain.NoExit), Passage{}), domain.DownBlocked(domain.NoExit), blockTag},
	} {
		report, err := r.pass(r.ruled(uint64(i+2), domain.Direct(), c.rule))
		one := r.slot(report, "slot1")
		if err != nil || one.Phase != Ready || one.Rules["r1"] != c.applied || !one.Applied.IsDirect() || r.override("slot1.r1") != c.tag {
			t.Fatalf("%s: %v, %v, override %q, error %v", c.name, one.Phase, one.Rules, r.override("slot1.r1"), err)
		}
	}
	if len(r.rewrites()) != 0 || len(r.flagWrites()) != 0 {
		t.Errorf("rewrote %q, wrote links %v", r.rewrites(), r.flagWrites())
	}
}

// A rule on a server the core hasn't judged reads dropped, so its move doesn't land, and lands once the
// verdict does. Nothing else of the slot moves.
func TestAnUnjudgedRuleReadsDroppedUntilItsVerdict(t *testing.T) {
	r := newCoreRig(t)
	srv, next := testRef("srv"), testRef("next")
	p := r.ruled(1, onSrv, ruleOn("r1", "aaaaaaaa", domain.Blocked()))
	r.adopted(p)
	judged := func(refs ...domain.ServerRef) {
		of := map[domain.ServerRef]verdict{}
		for _, ref := range refs {
			of[ref] = verdict{state: verdictAccepted}
		}
		verdicts := r.w.core.current()
		verdicts.of = of
		r.w.core.judged.Store(&verdicts)
	}
	judged(srv)
	waits := r.ruled(2, onSrv, ruleOn("r1", "aaaaaaaa", onNext))
	report, err := r.pass(waits)
	one := r.slot(report, "slot1")
	if err != nil || one.Phase != Ready || one.Rules["r1"] != domain.DownBlocked(domain.Unselected) || one.Applied != onSrv {
		t.Fatalf("unjudged: %v, %v, %v, error %v", one.Phase, one.Applied, one.Rules, err)
	}
	judged(srv, next)
	report, err = r.pass(waits)
	if one = r.slot(report, "slot1"); err != nil || one.Phase != Ready || one.Rules["r1"] != onNext {
		t.Fatalf("judged: %v, %v, error %v", one.Phase, one.Rules, err)
	}
	if len(r.flagWrites()) != 0 || slices.Contains(report.Steps, routingStep) {
		t.Errorf("wrote links %v, steps %q", r.flagWrites(), report.Steps)
	}
}

// A slot closes whole once its last route goes down, at once and whatever its deadlines, and opens with
// the first that can serve.
func TestASlotClosesWithItsLastRoute(t *testing.T) {
	r := newCoreRig(t)
	rule := ruleOn("r1", "aaaaaaaa", onSrv)
	r.adopted(r.ruled(1, down, rule))
	if one := r.override("slot1"); one != blockTag {
		t.Fatalf("the down default is on %s", one)
	}
	rule.Selection, rule.Passage = down, MoveFrom(testRef("srv"), time.Now().Add(30*time.Second))
	r.w.gates.take(r.ruled(2, down, rule))
	if r.up("pxa1") {
		t.Fatal("intake left the slot up with every route down")
	}
	report, err := r.pass(r.ruled(3, down, rule))
	if one := r.slot(report, "slot1"); err != nil || one.Phase != Closed || len(one.Rules) != 0 {
		t.Fatalf("closed: %+v, error %v", one, err)
	}
	rule.Selection, rule.Passage = onNext, Passage{}
	report, err = r.pass(r.ruled(4, down, rule))
	if one := r.slot(report, "slot1"); err != nil || one.Phase != Ready || one.Rules["r1"] != onNext || one.Applied != dropped || !r.up("pxa1") {
		t.Fatalf("opened: %+v, error %v", one, err)
	}
}

// Intake closes a slot at the deadline of a rule's closure only while no read has shown the rule dropped.
func TestARulesClosureHoldsItsSlotToItsDeadline(t *testing.T) {
	for _, landed := range []bool{true, false} {
		r := newCoreRig(t)
		r.adopted(r.ruled(1, domain.Direct(), ruleOn("r1", "aaaaaaaa", onSrv)))
		until := time.Now().Add(time.Second)
		rule := ruleOn("r1", "aaaaaaaa", down)
		rule.Passage = MoveFrom(testRef("srv"), until)
		p := r.ruled(2, domain.Direct(), rule)
		if landed {
			if report, err := r.pass(p); err != nil || r.slot(report, "slot1").Rules["r1"] != dropped {
				t.Fatalf("the closure: %+v, error %v", report.Slots, err)
			}
		} else if next := r.w.gates.take(p); !next.Equal(until) || !r.up("pxa1") {
			t.Fatalf("before the deadline: next %v, up %t", next, r.up("pxa1"))
		}
		time.Sleep(time.Until(until.Add(10 * time.Millisecond)))
		r.w.gates.take(nil)
		if r.up("pxa1") != landed {
			t.Errorf("past the deadline, dropped %v: up %t", landed, r.up("pxa1"))
		}
	}
}

// The first rule of a slot and its last change how its TCP listens. The rules land first, then the old
// listener goes before the new one comes, so no connection meets the one that can't read its name. The
// link stays up.
func TestALastOrFirstRuleCutsTheTCPListenerOver(t *testing.T) {
	plain, sniffing := tcpListener("slot1", listenMode{}), tcpListener("slot1", listenMode{sniffs: true})
	rule := ruleOn("r1", "aaaaaaaa", domain.Blocked())
	for _, c := range []struct {
		name     string
		from, to []RuleTarget
		old, new string
		rules    []string
	}{
		{"the first", nil, []RuleTarget{rule}, plain, sniffing, []string{"r.slot1.r1.d.aaaaaaaa00000000000000000000000000000000000000000000000000000000", "r.slot1.r1.i.aaaaaaaa00000000000000000000000000000000000000000000000000000000", "b.slot1", "b.slot2"}},
		{"the last", []RuleTarget{rule}, nil, sniffing, plain, []string{"b.slot1", "b.slot2"}},
	} {
		t.Run(c.name, func(t *testing.T) {
			r := newCoreRig(t)
			r.adopted(r.ruled(1, onSrv, c.from...))
			p := r.ruled(2, onSrv, c.to...)
			p.slots[0].CloseOps = []domain.EventID{"rules"}
			var removals []string
			r.answering(func(m string, _ int, req []byte) ([]byte, string, bool) {
				if m == "RemoveInbound" && strings.Contains(string(req), ".tcp") {
					removals = append(removals, strings.Join(r.rulesNow(), " "))
					if slices.Contains(r.inbounds(), c.new) {
						t.Error("the new listener came beside the old one")
					}
				}
				return nil, "", false
			})
			report, err := r.pass(p)
			one := r.slot(report, "slot1")
			if err != nil || one.Phase != Ready || one.Applied != onSrv || len(one.Rules) != len(c.to) {
				t.Fatalf("slot1 reports %+v, error %v", one, err)
			}
			if !slices.Equal(removals, []string{strings.Join(c.rules, " ")}) {
				t.Errorf("the old listener went with the rules at %q, want once at %q", removals, c.rules)
			}
			if in := r.inbounds(); slices.Contains(in, c.old) || !slices.Contains(in, c.new) || !slices.Contains(in, tcpListener("slot2", listenMode{})) {
				t.Errorf("listeners %v", in)
			}
			if len(r.flagWrites()) != 0 {
				t.Errorf("wrote links %v", r.flagWrites())
			}
			if !slices.Equal(one.FlowsClosed, []domain.EventID{"rules"}) || len(r.destroyed) != 1 {
				t.Errorf("closed %v, destroyed %v", one.FlowsClosed, r.destroyed)
			}
			again, err := r.pass(p)
			if err != nil || len(again.Steps) != 0 {
				t.Errorf("the next pass: steps %q, error %v", again.Steps, err)
			}
		})
	}
}

// A cutover waits for its rules, and adds no listener while the old one stays. Either way the gate closes
// on a slot that isn't as planned, and the next pass that can finishes it.
func TestACutoverThatCantFinishLeavesOneListener(t *testing.T) {
	plain, sniffing := tcpListener("slot1", listenMode{}), tcpListener("slot1", listenMode{sniffs: true})
	rule := ruleOn("r1", "aaaaaaaa", domain.Blocked())
	t.Run("its rules don't land", func(t *testing.T) {
		r := newCoreRig(t)
		r.adopted(r.ruled(1, onSrv))
		r.failRewrites(true)
		p := r.ruled(2, onSrv, rule)
		report, err := r.pass(p)
		if in := r.inbounds(); err == nil || !slices.Contains(in, plain) || slices.Contains(in, sniffing) {
			t.Fatalf("listeners %v, error %v", in, err)
		}
		if one := r.slot(report, "slot1"); one.Phase != Closed || r.up("pxa1") || r.slot(report, "slot2").Phase != Ready {
			t.Errorf("reports %+v", report.Slots)
		}
		r.failRewrites(false)
		if report, err = r.pass(p); err != nil || r.slot(report, "slot1").Rules["r1"] != domain.Blocked() || slices.Contains(r.inbounds(), plain) {
			t.Errorf("once it lands: %+v, listeners %v, error %v", report.Slots, r.inbounds(), err)
		}
	})
	t.Run("the old listener doesn't go", func(t *testing.T) {
		r := newCoreRig(t)
		r.adopted(r.ruled(1, onSrv))
		p := r.ruled(2, onSrv, rule)
		r.answering(func(m string, _ int, req []byte) ([]byte, string, bool) {
			return nil, "14", m == "RemoveInbound" && strings.Contains(string(req), plain)
		})
		report, err := r.pass(p)
		if in := r.inbounds(); err == nil || !slices.Contains(in, plain) || slices.Contains(in, sniffing) || r.slot(report, "slot1").Phase != Closed {
			t.Fatalf("listeners %v, reports %+v, error %v", in, report.Slots, err)
		}
		r.answering(nil)
		report, err = r.pass(p)
		if err != nil || slices.Contains(r.inbounds(), plain) || !slices.Contains(r.inbounds(), sniffing) {
			t.Fatalf("listeners %v, error %v", r.inbounds(), err)
		}
		if one := r.slot(report, "slot1"); one.Rules["r1"] != domain.Blocked() {
			t.Errorf("slot1 reports %+v", one)
		}
	})
	t.Run("the new listener fails to bind", func(t *testing.T) {
		r := newCoreRig(t)
		r.adopted(r.ruled(1, onSrv))
		r.failAdd(sniffing)
		p := r.ruled(2, onSrv, rule)
		report, _ := r.pass(p)
		if in := r.inbounds(); slices.Contains(in, plain) || slices.Contains(in, sniffing) || r.slot(report, "slot1").Phase != Closed {
			t.Fatalf("listeners %v, reports %+v", in, report.Slots)
		}
		r.failAdd()
		r.pass(p)
		if report, err := r.pass(p); err != nil || !slices.Contains(r.inbounds(), sniffing) || r.slot(report, "slot1").Applied != onSrv {
			t.Errorf("once the port is free: %+v, listeners %v, error %v", report.Slots, r.inbounds(), err)
		}
	})
	t.Run("a daemon restarted after the rules and before the cutover", func(t *testing.T) {
		r := newCoreRig(t)
		p := r.ruled(1, onSrv, rule)
		r.write("rules", "r.slot1.r1.d.aaaaaaaa00000000000000000000000000000000000000000000000000000000\nr.slot1.r1.i.aaaaaaaa00000000000000000000000000000000000000000000000000000000\nb.slot1\nb.slot2\n")
		r.write("balancers", "b.slot1\nb.slot1.r1\nb.slot2\n")
		report, err := r.pass(p)
		if err != nil || slices.Contains(r.inbounds(), plain) || !slices.Contains(r.inbounds(), sniffing) {
			t.Fatalf("listeners %v, steps %q, error %v", r.inbounds(), report.Steps, err)
		}
	})
	t.Run("a daemon restarted before the rules", func(t *testing.T) {
		r := newCoreRig(t)
		report, err := r.pass(r.ruled(1, onSrv, rule))
		if err != nil || slices.Contains(r.inbounds(), plain) || r.slot(report, "slot1").Phase != Ready || len(r.flagWrites()) != 0 {
			t.Fatalf("listeners %v, steps %q, writes %v, error %v", r.inbounds(), report.Steps, r.flagWrites(), err)
		}
	})
}

// A list that changes while the rewrite can't land leaves its slot open on the list it last verified, and
// says which that is. The rewrite is tried again under the backoff, and the rules' own close waits for it.
func TestANewerListThatCantLandKeepsTheSlotOnItsLastOne(t *testing.T) {
	r := newCoreRig(t)
	was, now := digestOf("aaaaaaaa"), digestOf("bbbbbbbb")
	r.adopted(r.ruled(1, onSrv, ruleOn("r1", "aaaaaaaa", onNext)))
	r.failRewrites(true)
	p := r.ruled(2, onSrv, ruleOn("r1", "bbbbbbbb", onNext))
	p.slots[0].CloseOps = []domain.EventID{"edit"}
	for i := range 3 {
		report, err := r.pass(p)
		one := r.slot(report, "slot1")
		if err == nil || one.Phase != Ready || one.Applied != onSrv || one.Rules["r1"] != onNext || one.AppliedDigests["r1"] != was || len(one.FlowsClosed) != 0 {
			t.Fatalf("pass %d: %+v, error %v", i, one, err)
		}
		if r.slot(report, "slot2").Phase != Ready {
			t.Fatalf("pass %d: slot2 %+v", i, r.slot(report, "slot2"))
		}
	}
	if got := r.rewrites(); len(got) != 1 {
		t.Errorf("%d rewrites tried in three passes at once, want one and a hold", len(got))
	}
	if len(r.flagWrites()) != 0 {
		t.Fatalf("wrote links %v", r.flagWrites())
	}

	// A switch meanwhile never takes the old list to the new exit: the rule goes to block until the list
	// lands (C14).
	p = r.ruled(3, onSrv, ruleOn("r1", "bbbbbbbb", domain.Direct()))
	p.slots[0].CloseOps = []domain.EventID{"edit"}
	report, _ := r.pass(p)
	if one := r.slot(report, "slot1"); one.Phase == Ready || r.override("slot1.r1") != blockTag {
		t.Fatalf("a switch while the list lags: %+v on %q", one, r.override("slot1.r1"))
	}

	r.failRewrites(false)
	rewrites := len(r.rewrites())
	for limit := time.Now().Add(5 * time.Second); len(r.rewrites()) == rewrites && time.Now().Before(limit); time.Sleep(50 * time.Millisecond) {
		r.pass(p)
	}
	r.w.poll = 10 * time.Millisecond // The slot opens a poll after its last failed check.
	time.Sleep(r.w.poll)
	report, err := r.pass(p)
	one := r.slot(report, "slot1")
	if err != nil || one.Phase != Ready || one.AppliedDigests["r1"] != now || !slices.Equal(one.FlowsClosed, []domain.EventID{"edit"}) || len(r.destroyed) != 1 {
		t.Fatalf("once it lands: %+v, destroyed %v, error %v", one, r.destroyed, err)
	}
	if got := r.flagWrites(); !slices.Equal(got, []string{"pxa1 down", "pxa1 up"}) {
		t.Errorf("wrote links %v, want slot1 closed while blocked and opened once its list landed", got)
	}
	if !slices.Contains(r.rulesNow(), "r.slot1.r1.d.bbbbbbbb00000000000000000000000000000000000000000000000000000000") {
		t.Errorf("rules %v", r.rulesNow())
	}
}

// Rules the owner changed are no newer list: a slot whose core can't take them isn't as planned.
func TestChangedRulesThatCantLandCloseTheSlot(t *testing.T) {
	a, b := ruleOn("r1", "aaaaaaaa", onNext), ruleOn("r2", "bbbbbbbb", domain.Blocked())
	for name, rules := range map[string][]RuleTarget{"a rule more": {a, b, ruleOn("r3", "cccccccc", domain.Direct())}, "a rule less": {a}, "another order": {b, a}} {
		t.Run(name, func(t *testing.T) {
			r := newCoreRig(t)
			r.adopted(r.ruled(1, onSrv, a, b))
			r.failRewrites(true)
			report, err := r.pass(r.ruled(2, onSrv, rules...))
			if err == nil || r.slot(report, "slot1").Phase != Closed || r.slot(report, "slot2").Phase != Ready {
				t.Errorf("reports %+v, error %v", report.Slots, err)
			}
		})
	}
}

// What went down is dropped before a rewrite, which can take seconds, and every route is on its own after
// it, though the rewrite reset them all.
func TestARewriteComesAfterWhatItDropsAndBeforeEveryOverride(t *testing.T) {
	r := newCoreRig(t)
	live, dying := ruleOn("r1", "aaaaaaaa", onNext), ruleOn("r2", "bbbbbbbb", onSrv)
	r.adopted(r.ruled(1, onSrv, live, dying))
	dying.Selection, dying.Passage = down, MoveFrom(testRef("srv"), time.Now().Add(30*time.Second))
	start := r.logged()
	var order []string
	r.answering(func(m string, _ int, req []byte) ([]byte, string, bool) {
		if m == "OverrideBalancerTarget" {
			at := "before"
			if len(r.rewrites()) > 0 {
				at = "after"
			}
			var balancer string
			pbFields(req, func(num int, v []byte) error {
				if num == 1 {
					balancer = string(v)
				}
				return nil
			})
			order = append(order, at+" "+balancer)
		}
		return nil, "", false
	})
	report, err := r.pass(r.ruled(2, onSrv, live, dying, ruleOn("r3", "cccccccc", domain.Direct())))
	one := r.slot(report, "slot1")
	if err != nil || one.Phase != Ready || one.Rules["r1"] != onNext || one.Rules["r2"] != dropped || !one.Rules["r3"].IsDirect() || len(r.flagWrites()) != 0 {
		t.Fatalf("slot1 reports %+v, writes %v, error %v", one, r.flagWrites(), err)
	}
	want := []string{"before b.slot1.r2", "after b.slot1", "after b.slot1.r1", "after b.slot1.r2", "after b.slot1.r3", "after b.slot2"}
	if !slices.Equal(order, want) {
		t.Errorf("overrides %q, want %q", order, want)
	}
	if calls := r.since(start); calls[len(calls)-1] == "OverrideBalancerTarget" {
		t.Error("the overrides weren't read back")
	}
	if got := r.rewrites(); len(got) != 1 || !strings.Contains(got[0], " -timeout=8 ") {
		t.Errorf("rewrites %q", got)
	}
}

// A rewrite whose answer is lost may have landed, and then it reset every slot's overrides. They are set
// again in the same pass, on the slots that passed before it too.
func TestARewriteWithNoAnswerLeavesNoOverrideReset(t *testing.T) {
	r := newCoreRig(t)
	r.adopted(r.ruled(1, onSrv, ruleOn("r1", "aaaaaaaa", onNext)))
	r.write("land-and-fail", "")
	report, err := r.pass(r.ruled(2, onSrv, ruleOn("r1", "bbbbbbbb", onNext)))
	one, two := r.slot(report, "slot1"), r.slot(report, "slot2")
	if err == nil || one.Phase != Ready || one.AppliedDigests["r1"] != digestOf("bbbbbbbb") || one.Rules["r1"] != onNext || two.Phase != Ready {
		t.Errorf("reports %+v, error %v", report.Slots, err)
	}
	if len(r.flagWrites()) != 0 {
		t.Errorf("wrote links %v", r.flagWrites())
	}
}

// A cutover waits while a hold keeps the rules from a slot that reads back without them.
func TestACutoverWaitsForRulesThatAreHeld(t *testing.T) {
	r := newCoreRig(t)
	cp := r.w.corePlan(*r.ruled(1, onSrv, ruleOn("r1", "aaaaaaaa", domain.Blocked())), time.Now(), nil)
	c := r.w.corePass()
	obs := c.read(t.Context(), cp)
	if _, err := c.cutOver(t.Context(), cp, obs, false); err != nil || !slices.Contains(r.inbounds(), tcpListener("slot1", listenMode{})) {
		t.Errorf("listeners %v, error %v", r.inbounds(), err)
	}
	if _, err := c.cutOver(t.Context(), cp, obs, true); err != nil || slices.Contains(r.inbounds(), tcpListener("slot1", listenMode{})) {
		t.Errorf("once they landed: listeners %v, error %v", r.inbounds(), err)
	}
}

// A rule that goes down is dropped even where the rewrite beside it can't land. Its new list hasn't
// landed and its old one was verified on another exit, so the slot isn't Ready on it (C14); the move
// keeps its gate.
func TestADownRuleIsDroppedThoughTheRewriteFails(t *testing.T) {
	r := newCoreRig(t)
	dying := ruleOn("r1", "aaaaaaaa", onSrv)
	r.adopted(r.ruled(1, onSrv, dying))
	r.failRewrites(true)
	dying = ruleOn("r1", "bbbbbbbb", down)
	dying.Passage = MoveFrom(testRef("srv"), time.Now().Add(30*time.Second))
	report, err := r.pass(r.ruled(2, onSrv, dying))
	if one := r.slot(report, "slot1"); err == nil || one.Phase == Ready || r.override("slot1.r1") != blockTag || len(r.flagWrites()) != 0 {
		t.Errorf("slot1 reports %+v, override %q, writes %v, error %v", one, r.override("slot1.r1"), r.flagWrites(), err)
	}
}

// While a rewrite can't land, the core's older lists send what the new ones take from the default by the
// default. So a default that moved with them is dropped until they land, and one that didn't serves on.
func TestADefaultThatMovesWithItsListsWaitsForTheRewrite(t *testing.T) {
	for name, c := range map[string]struct {
		def  domain.Selection
		want string
	}{"moved": {domain.Direct(), blockTag}, "kept": {onSrv, servedTag(onSrv)}} {
		t.Run(name, func(t *testing.T) {
			r := newCoreRig(t)
			r.adopted(r.ruled(1, onSrv, ruleOn("r1", "aaaaaaaa", domain.Blocked())))
			r.failRewrites(true)
			report, err := r.pass(r.ruled(2, c.def, ruleOn("r1", "bbbbbbbb", domain.Blocked())))
			if one := r.slot(report, "slot1"); err == nil || r.override("slot1") != c.want || (one.Phase == Ready) != (name == "kept") {
				t.Errorf("slot1 reports %+v, its default on %q, error %v", one, r.override("slot1"), err)
			}
		})
	}
}

// While a rewrite can't land the core matches the rules in the order it was last given, so an exit planned
// for another order, or for fewer rules, waits on the core's drop, and no failover beside it keeps the slot's
// gate up, though every list is the one planned. Once the order lands each route is on its own exit.
func TestAnExitPlannedForAnotherOrderWaitsForTheRewrite(t *testing.T) {
	next := outboundTag(testRef("next"))
	a, b, c := ruleOn("a", "aaaaaaaa", domain.Blocked()), ruleOn("b", "bbbbbbbb", domain.Blocked()), ruleOn("c", "cccccccc", onSrv)
	direct := ruleOn("a", "aaaaaaaa", domain.Direct())
	for name, rules := range map[string][]RuleTarget{"another order": {b, direct, c}, "a rule less": {direct, c}, "both": {c, direct}} {
		t.Run(name, func(t *testing.T) {
			r := newCoreRig(t)
			r.adopted(r.ruled(1, onSrv, a, b, c))
			r.failRewrites(true)
			plan := func(generation uint64) *Plan {
				p := r.ruled(generation, onNext, rules...)
				p.slots[0].Passage = MoveFrom(testRef("srv"), time.Now().Add(30*time.Second))
				return p
			}
			var sent []string
			r.answering(func(m string, _ int, req []byte) ([]byte, string, bool) {
				if m == "OverrideBalancerTarget" && strings.Contains(string(req), "b.slot1") && !strings.Contains(string(req), blockTag) {
					sent = append(sent, string(req))
				}
				return nil, "", false
			})
			for i := range 2 { // The second pass holds its rewrite back.
				report, err := r.pass(plan(uint64(i + 2)))
				if err == nil || r.up("pxa1") || r.slot(report, "slot1").Phase == Ready {
					t.Fatalf("pass %d: up %t, %+v, error %v", i, r.up("pxa1"), r.slot(report, "slot1"), err)
				}
				if r.override("slot1.a") != blockTag || r.override("slot1") != blockTag || r.override("slot1.b") != blockTag || r.override("slot1.c") != outboundTag(testRef("srv")) || len(sent) != 0 {
					t.Fatalf("pass %d: a on %s, b on %s, c on %s, the default on %s, sent %q", i, r.override("slot1.a"), r.override("slot1.b"), r.override("slot1.c"), r.override("slot1"), sent)
				}
			}
			r.failRewrites(false)
			rewrites := len(r.rewrites())
			for limit := time.Now().Add(5 * time.Second); len(r.rewrites()) == rewrites && time.Now().Before(limit); time.Sleep(50 * time.Millisecond) {
				r.pass(plan(4))
			}
			r.w.poll = 10 * time.Millisecond // The slot opens a poll after its last failed check.
			time.Sleep(r.w.poll)
			report, err := r.pass(plan(5))
			if one := r.slot(report, "slot1"); err != nil || one.Phase != Ready || r.override("slot1.a") != directTag || r.override("slot1") != next {
				t.Errorf("once it lands: %+v, a on %s, the default on %s, error %v", one, r.override("slot1.a"), r.override("slot1"), err)
			}
		})
	}
}

// One edit's rewrite can land with its answer lost, and the next edit's not at all. The core then matches
// the rules in an order no read verified, and going back to the exits last verified must not let out what
// every plan blocked: here 1.1.1.1 is on both lists, B blocks it first in the outer plans, and A blocks it
// first in the one that landed.
func TestAnExitIsNotRestoredOverRulesInAnotherOrder(t *testing.T) {
	on := func(id domain.RuleID, head string, sel domain.Selection) RuleTarget {
		r := ruleOn(id, head, sel)
		r.IPs = []string{"1.1.1.1/32"}
		return r
	}
	a := func(sel domain.Selection) RuleTarget { return on("a", "aaaaaaaa", sel) }
	b := on("b", "bbbbbbbb", domain.Blocked())
	r := newCoreRig(t)
	failover := func(generation uint64, rules ...RuleTarget) *Plan {
		p := r.ruled(generation, onNext, rules...)
		p.slots[0].Passage = MoveFrom(testRef("srv"), time.Now().Add(30*time.Second))
		return p
	}
	r.adopted(r.ruled(1, onSrv, b, a(domain.Direct())))

	r.write("land-and-fail", "")
	if _, err := r.pass(failover(2, a(domain.Blocked()), b)); err == nil {
		t.Fatal("the first rewrite answered")
	}
	order := r.rulesNow()
	if !strings.HasPrefix(order[0], "r.slot1.a.") {
		t.Fatalf("the first rewrite didn't land: %q", order)
	}

	os.Remove(r.path("land-and-fail"))
	r.failRewrites(true)
	direct := false
	r.answering(func(m string, _ int, req []byte) ([]byte, string, bool) {
		direct = direct || m == "OverrideBalancerTarget" && strings.Contains(string(req), "b.slot1.a") && strings.Contains(string(req), directTag)
		return nil, "", false
	})
	back := func(generation uint64) *Plan { return failover(generation, b, a(domain.Direct())) }
	for i := range 3 {
		report, _ := r.pass(back(uint64(i + 3)))
		if !slices.Equal(r.rulesNow(), order) {
			t.Fatalf("pass %d: rules %q", i, r.rulesNow())
		}
		if direct || r.override("slot1.a") != blockTag || r.up("pxa1") || r.slot(report, "slot1").Phase == Ready {
			t.Fatalf("pass %d: A was sent Direct %t and is on %s, up %t, %+v", i, direct, r.override("slot1.a"), r.up("pxa1"), r.slot(report, "slot1"))
		}
	}

	r.failRewrites(false)
	r.w.poll = 10 * time.Millisecond
	report, _ := r.pass(back(9))
	for limit := time.Now().Add(5 * time.Second); r.slot(report, "slot1").Phase != Ready && time.Now().Before(limit); time.Sleep(50 * time.Millisecond) {
		report, _ = r.pass(back(9))
	}
	if rules := r.rulesNow(); !strings.HasPrefix(rules[0], "r.slot1.b.") || r.override("slot1.a") != directTag || !r.up("pxa1") {
		t.Errorf("once it lands: rules %q, A on %s, up %t, %+v", rules, r.override("slot1.a"), r.up("pxa1"), r.slot(report, "slot1"))
	}
}

// A core that stops answering once a reorder failed on it has shown nothing of which rule comes first, so
// the ride an unread core gets isn't the slot's.
func TestAnUnreadCoreKeepsNoSlotWhoseOrderIsUnverified(t *testing.T) {
	for _, lands := range []bool{true, false} {
		r := newCoreRig(t)
		a, b := ruleOn("a", "aaaaaaaa", domain.Direct()), ruleOn("b", "bbbbbbbb", domain.Blocked())
		r.adopted(r.ruled(1, onSrv, a, b))
		r.failRewrites(!lands)
		r.answering(func(m string, _ int, _ []byte) ([]byte, string, bool) {
			return nil, "14", m == "ListInbounds" && len(r.rewrites()) > 0
		})
		if _, err := r.pass(r.ruled(2, onSrv, b, a)); err == nil || r.up("pxa1") != lands || !r.up("pxa2") {
			t.Errorf("the rewrite lands %t: slot1 up %t, slot2 up %t, error %v", lands, r.up("pxa1"), r.up("pxa2"), err)
		}
	}
}

// Another writer's rule can match anything, so no slot passes beside it. One of a slot the plan doesn't
// serve matches only that slot's inbounds, so the others pass and owe the rewrite that removes it.
func TestStaleRulesAreRewrittenAndForeignOnesCloseEverySlot(t *testing.T) {
	t.Run("stale", func(t *testing.T) {
		r := newCoreRig(t)
		r.write("rules", "b.gone\nb.slot1\nb.slot2\n")
		report, err := r.pass(r.plan(1, Passage{}, Passage{}))
		if err != nil || !slices.Contains(report.Steps, routingStep) || r.slot(report, "slot1").Phase != Ready || len(r.flagWrites()) != 0 {
			t.Fatalf("steps %q, writes %v, error %v", report.Steps, r.flagWrites(), err)
		}
		if got := r.rulesNow(); !slices.Equal(got, []string{"b.slot1", "b.slot2"}) {
			t.Errorf("rules %v", got)
		}
	})
	t.Run("foreign", func(t *testing.T) {
		r := newCoreRig(t)
		p := r.plan(1, Passage{}, Passage{})
		r.healthy(p)
		r.write("rules", "theirs\nb.slot1\nb.slot2\n")
		report, _ := r.pass(p)
		if !slices.Contains(report.Steps, routingStep) || !slices.Contains(r.flagWrites(), "pxa1 down") || !slices.Contains(r.flagWrites(), "pxa2 down") {
			t.Errorf("steps %q, writes %v", report.Steps, r.flagWrites())
		}
	})
}

// A rule's override that another writer moved fails its slot's check, as the default's does.
func TestARulesLostOverrideFailsItsSlot(t *testing.T) {
	r := newCoreRig(t)
	p := r.ruled(1, onSrv, ruleOn("r1", "aaaaaaaa", domain.Blocked()))
	r.adopted(p)
	r.mu.Lock()
	r.overrides["slot1.r1"] = directTag
	r.mu.Unlock()
	report, err := r.pass(p)
	if err != nil || r.override("slot1.r1") != blockTag || !slices.Contains(r.flagWrites(), "pxa1 down") || slices.Contains(r.flagWrites(), "pxa2 down") {
		t.Errorf("override %q, writes %v, steps %q, error %v", r.override("slot1.r1"), r.flagWrites(), report.Steps, err)
	}
}

// An unread core keeps a slot with rules as it keeps any other: while its claim stands for every route.
func TestAnUnreadCoreKeepsASlotOnEveryRoutesClaim(t *testing.T) {
	r := newCoreRig(t)
	rule := ruleOn("r1", "aaaaaaaa", down)
	rule.Passage = MoveFrom(testRef("srv"), time.Now().Add(-time.Second))
	r.adopted(r.ruled(1, onSrv, ruleOn("r1", "aaaaaaaa", domain.Blocked())))
	p := r.ruled(2, onSrv, rule)
	if report, err := r.pass(p); err != nil || r.slot(report, "slot1").Rules["r1"] != dropped || !r.up("pxa1") {
		t.Fatalf("%+v, error %v", report.Slots, err)
	}
	r.answering(func(m string, _ int, _ []byte) ([]byte, string, bool) { return nil, "14", m == "ListInbounds" })
	if _, err := r.pass(p); err == nil || !r.up("pxa1") {
		t.Errorf("up %t, error %v", r.up("pxa1"), err)
	}
	if got := r.w.gates.vouches("slot1").routes["r1"]; got != dropped {
		t.Errorf("vouches for r1 on %+v", got)
	}
}
