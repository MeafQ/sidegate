package daemon

import (
	"fmt"
	"slices"
	"testing"
	"time"

	"sidegate/internal/domain"
	"sidegate/internal/policy"
)

// wired is a lineage of source on host, dialled over kind.
func wired(t *testing.T, id, source, host string, kind domain.TransportKind) domain.Lineage {
	t.Helper()
	l := lineage(t, id, source, "DE", host)
	p, err := domain.NewProtocol(domain.VLESS, domain.NewSecret("11111111-2222-4333-8444-555555555555"), "", "", "")
	if err != nil {
		t.Fatal(err)
	}
	l.Server, err = domain.NewServer("root", []domain.Hop{{ID: "root", Endpoint: domain.Endpoint{Host: host, Port: 443}, Protocol: p,
		Transport: domain.Transport{Kind: kind}, TLS: domain.TLS{Enabled: true, ServerName: "x.example"}}})
	if err != nil {
		t.Fatal(err)
	}
	return l
}

// heard is a heartbeat of id at at.
func heard(id string, at time.Time, verdict domain.Verdict) domain.Signal {
	return domain.Signal{Stamp: domain.Stamp{At: at}, Server: domain.ServerRef{Lineage: domain.LineageID(id)}, Kind: domain.ActiveProbe,
		Verdict: verdict, Purpose: domain.Heartbeat}
}

func TestAFateIsOfItsSourceItsWireAndItsHost(t *testing.T) {
	l := wired(t, "a", "s", "198.51.100.1", domain.XHTTP)
	if got := fates(l); !slices.Equal(got, []fate{{bySource, "s"}, {byPath, "vless/xhttp/tls"}, {byHost, "198.51.100.1"}}) {
		t.Fatalf("fates %v", got)
	}
	if got := fates(lin("bare")); len(got) != 0 {
		t.Fatalf("a bare lineage of no source has fates %v", got)
	}
}

// Two servers of a fate that start failing after its last pass make it suspect, three make it down,
// and so do both of a fate of two. Any pass clears it. A server alone in a fate is its own.
func TestAFateFollowsItsServersSinceItsLastPass(t *testing.T) {
	lineages := []domain.Lineage{wired(t, "a", "s", "h1", domain.TCP), wired(t, "b", "s", "h2", domain.TCP), wired(t, "c", "s", "h3", domain.TCP),
		wired(t, "d", "s", "h4", domain.TCP), wired(t, "x", "two", "h5", domain.WebSocket), wired(t, "y", "two", "h5", domain.GRPC)}
	b := newBook(nil)
	b.fates = indexFates(lineages)
	source, wire, pair, host := fate{bySource, "s"}, fate{byPath, "vless/tcp/tls"}, fate{bySource, "two"}, fate{byHost, "h5"}
	at := t0
	step := func(id string, verdict domain.Verdict) {
		at = at.Add(time.Second)
		b.hear([]domain.Signal{heard(id, at, verdict)}, time.Time{})
	}
	state := func(f fate) fateState { return b.fates.judge(f, b, at).state }
	for _, id := range []string{"a", "b", "c", "d", "x", "y"} {
		step(id, domain.Succeeded)
	}
	step("a", domain.Failed)
	if state(source) != fateClear || state(wire) != fateClear {
		t.Fatal("one failure put its fates in doubt")
	}
	step("b", domain.Failed)
	if got := b.fates.judge(source, b, at); got.state != fateSuspect || got.failed != 2 || !got.since.Equal(at) {
		t.Fatalf("two failures: %+v, want suspect from the second", got)
	}
	step("c", domain.Failed)
	if state(source) != fateDown || state(wire) != fateDown {
		t.Fatalf("three failures: %d %d, want down", state(source), state(wire))
	}
	step("d", domain.Succeeded)
	if state(source) != fateClear || state(wire) != fateClear {
		t.Fatal("a pass of the fate's left it in doubt")
	}
	step("a", domain.Failed)
	if state(source) != fateClear {
		t.Fatal("servers failing since before the last pass count against the fate")
	}
	step("x", domain.Failed)
	if state(pair) != fateClear || state(fate{byPath, "vless/ws/tls"}) != fateClear {
		t.Fatal("one failure of a fate of two, or a fate of one, is in doubt")
	}
	step("y", domain.Failed)
	if state(pair) != fateDown || state(host) != fateDown {
		t.Fatalf("both of a fate of two failed: %d %d, want down", state(pair), state(host))
	}
	if got := b.fates.believe(b, at); len(got) != 2 || got[pair].state != fateDown || got[host].state != fateDown {
		t.Fatalf("believed %+v, want the two fates of x and y", got)
	}
}

// A server failing since a restart counts by its record: on the failure that put it on its ladder, from
// that failure; further along, from before anything the record says.
func TestARecordFailingAcrossARestartCountsFromWhatItSays(t *testing.T) {
	lineages := []domain.Lineage{wired(t, "a", "s", "h1", domain.TCP), wired(t, "b", "s", "h2", domain.TCP), wired(t, "c", "s", "h3", domain.TCP)}
	b := newBook(nil)
	b.fates = indexFates(lineages)
	b.records["a"] = record{Last: t0, Failures: 1, SteppedAt: t0}
	b.records["b"] = record{Last: t0, Failures: 1, SteppedAt: t0}
	b.records["c"] = record{Last: t0.Add(time.Hour), Failures: 7, Retries: 3, SteppedAt: t0.Add(time.Hour)}
	if got := b.fates.judge(fate{bySource, "s"}, b, t0.Add(time.Hour)); got.state != fateSuspect || got.failed != 2 {
		t.Fatalf("%+v, want a and b alone", got)
	}
}

// A provider whose account expired makes its source suspect before anything fails, until a server of
// it passes after the expiry, so a stale header never holds back a source that works.
func TestAnExpiredAccountPutsItsSourceInDoubtUntilAPassAfterIt(t *testing.T) {
	lineages := []domain.Lineage{wired(t, "a", "s", "h1", domain.TCP), wired(t, "b", "s", "h2", domain.TCP)}
	b := newBook(nil)
	b.fates = indexFates(lineages)
	b.hear([]domain.Signal{heard("a", t0, domain.Succeeded)}, time.Time{})
	source := fate{bySource, "s"}
	exp := t0.Add(time.Hour)
	b.fates.quotas = map[domain.SourceID]domain.Quota{"s": {Expires: &exp}}
	if got := b.fates.judge(source, b, t0.Add(time.Minute)); got.state != fateClear {
		t.Fatalf("an account that expires later: %+v", got)
	}
	if got := b.fates.judge(source, b, t0.Add(2*time.Hour)); got.state != fateSuspect || !got.since.Equal(t0.Add(time.Hour)) {
		t.Fatalf("an expired account: %+v, want suspect from its expiry", got)
	}
	b.hear([]domain.Signal{heard("b", t0.Add(90*time.Minute), domain.Succeeded)}, time.Time{})
	if got := b.fates.judge(source, b, t0.Add(2*time.Hour)); got.state != fateClear {
		t.Fatalf("a pass after the expiry: %+v, want clear", got)
	}
	alone := indexFates(lineages[:1])
	alone.quotas = b.fates.quotas
	b.records = map[domain.LineageID]record{}
	if got := alone.judge(source, b, t0.Add(2*time.Hour)); got.state != fateSuspect {
		t.Fatalf("an expired source of one server: %+v, want suspect", got)
	}
}

// A source of one server whose account expired clears once that server passes after the expiry, as a
// source of many does.
func TestAnExpiredSourceOfOneServerClearsOnItsPass(t *testing.T) {
	b := newBook(nil)
	b.fates = indexFates([]domain.Lineage{wired(t, "a", "s", "h1", domain.TCP)})
	exp := t0.Add(time.Hour)
	b.fates.quotas = map[domain.SourceID]domain.Quota{"s": {Expires: &exp}}
	source := fate{bySource, "s"}
	b.hear([]domain.Signal{heard("a", t0, domain.Succeeded)}, time.Time{})
	if got := b.fates.judge(source, b, t0.Add(2*time.Hour)); got.state != fateSuspect {
		t.Fatalf("before a pass after the expiry: %+v, want suspect", got)
	}
	b.hear([]domain.Signal{heard("a", t0.Add(90*time.Minute), domain.Succeeded)}, time.Time{})
	if got := b.fates.judge(source, b, t0.Add(2*time.Hour)); got.state != fateClear || !got.lastPass.Equal(t0.Add(90*time.Minute)) {
		t.Fatalf("after its one server passed: %+v, want clear", got)
	}
}

// A provider whose bytes are spent makes its source suspect from when that was seen, until a server of
// it passes after that, and not once the quota refilled after the sighting.
func TestSpentBytesPutTheirSourceInDoubtUntilAPassOrARefill(t *testing.T) {
	b := newBook(nil)
	b.fates = indexFates([]domain.Lineage{wired(t, "a", "s", "h1", domain.TCP), wired(t, "b", "s", "h2", domain.TCP)})
	source := fate{bySource, "s"}
	n := func(v uint64) *uint64 { return &v }
	seen := t0.Add(time.Hour)
	b.hear([]domain.Signal{heard("a", t0, domain.Succeeded)}, time.Time{})
	judge := func(q domain.Quota, now time.Time) belief {
		b.fates.quotas = map[domain.SourceID]domain.Quota{"s": q}
		return b.fates.judge(source, b, now)
	}
	if got := judge(domain.Quota{Upload: n(40), Download: n(59), Limit: n(100), ObservedAt: seen}, seen); got.state != fateClear {
		t.Fatalf("bytes left: %+v", got)
	}
	spent := domain.Quota{Upload: n(40), Download: n(60), Limit: n(100), ObservedAt: seen}
	if got := judge(spent, seen); got.state != fateSuspect || !got.since.Equal(seen) {
		t.Fatalf("bytes spent: %+v, want suspect from the sighting", got)
	}
	if got := judge(domain.Quota{Upload: n(1), Download: n(^uint64(0)), Limit: n(100), ObservedAt: seen}, seen); got.state != fateSuspect {
		t.Fatalf("a download near overflow: %+v, want suspect", got)
	}
	if got := judge(domain.Quota{Upload: n(500), Download: n(500), Limit: n(0), ObservedAt: seen}, seen); got.state != fateClear {
		t.Fatalf("no limit: %+v", got)
	}
	refill := seen.Add(time.Hour)
	refilling := spent
	refilling.Refills = &refill
	if got := judge(refilling, refill.Add(-time.Minute)); got.state != fateSuspect {
		t.Fatalf("before the refill: %+v, want suspect", got)
	}
	if got := judge(refilling, refill.Add(time.Minute)); got.state != fateClear {
		t.Fatalf("after the refill: %+v, want clear", got)
	}
	b.hear([]domain.Signal{heard("b", seen.Add(time.Minute), domain.Succeeded)}, time.Time{})
	if got := judge(spent, seen.Add(2*time.Minute)); got.state != fateClear {
		t.Fatalf("a pass after the sighting: %+v, want clear", got)
	}
}

// A round whose incumbent and another server of its source fail beside a third that passes proves the
// source's outage in that frame, so neither is charged, whichever the round listed first.
func TestAFrameThatProvesASharedFateChargesNoneOfItInAnyOrder(t *testing.T) {
	lineages := []domain.Lineage{wired(t, "a", "s", "h1", domain.TCP), wired(t, "b", "s", "h2", domain.TCP),
		wired(t, "z", "other", "h9", domain.WebSocket)}
	for _, order := range [][]string{{"a", "b", "z"}, {"b", "a", "z"}, {"z", "a", "b"}} {
		b := newBook(nil)
		b.fates = indexFates(lineages)
		at := t0
		for _, id := range []string{"a", "b", "z"} {
			b.hear([]domain.Signal{heard(id, at, domain.Succeeded)}, time.Time{})
		}
		for range 2 {
			at = at.Add(time.Second)
			var frame []domain.Signal
			for _, id := range order {
				verdict := domain.Failed
				if id == "z" {
					verdict = domain.Succeeded
				}
				frame = append(frame, heard(id, at, verdict))
			}
			b.hear(frame, time.Time{})
		}
		for _, id := range []domain.LineageID{"a", "b"} {
			if r := b.records[id]; len(r.Incidents) != 0 || r.outage() {
				t.Fatalf("order %v: %s charged %v", order, id, r.Incidents)
			}
		}
	}
}

// A daemon that restarts mid-outage keeps when each failing server began failing, so a check that moves
// one along its ladder after the restart still counts it, the fate stays down, and nobody is charged.
func TestARestartMidOutageKeepsTheFateDown(t *testing.T) {
	lineages := []domain.Lineage{wired(t, "a", "s", "h1", domain.TCP), wired(t, "b", "s", "h2", domain.TCP), wired(t, "c", "s", "h3", domain.TCP),
		wired(t, "z", "other", "h9", domain.WebSocket)}
	b := newBook(nil)
	b.fates = indexFates(lineages)
	start := t0.Add(time.Minute)
	failing := record{FirstSeen: t0, Last: start, Failures: 1, SteppedAt: start}
	b.load(map[domain.LineageID]record{"a": failing, "b": failing, "c": failing, "z": {FirstSeen: t0, Last: t0}})
	source := fate{bySource, "s"}
	if got := b.fates.judge(source, b, start); got.state != fateDown {
		t.Fatalf("after the restart: %+v, want down", got)
	}
	at := start.Add(time.Minute)
	check := func(id string, verdict domain.Verdict) domain.Signal {
		s := heard(id, at, verdict)
		s.Purpose = domain.Check
		return s
	}
	b.hear([]domain.Signal{check("z", domain.Succeeded), check("a", domain.Failed), check("b", domain.Failed), check("c", domain.Failed)}, time.Time{})
	if r := b.records["a"]; r.Retries != 1 {
		t.Fatalf("a's check took no step: %+v", r)
	}
	if got := b.fates.judge(source, b, at); got.state != fateDown || !got.since.Equal(start) {
		t.Fatalf("after a step past the restart: %+v, want down since the outage began", got)
	}
	for _, id := range []domain.LineageID{"a", "b", "c"} {
		if r := b.records[id]; len(r.Incidents) != 0 {
			t.Fatalf("%s charged its source's outage across a restart: %v", id, r.Incidents)
		}
	}
}

// An outage of a fate in doubt charges none of its servers' records: their standing moves, their
// reliability doesn't. The same failures of a server alone are its own.
func TestAnOutageOfAFateChargesNoServer(t *testing.T) {
	lineages := []domain.Lineage{wired(t, "a", "s", "h1", domain.TCP), wired(t, "b", "s", "h2", domain.TCP), wired(t, "c", "s", "h3", domain.TCP),
		wired(t, "z", "other", "h9", domain.WebSocket)}
	play := func(failing ...string) record {
		b := newBook(nil)
		b.fates = indexFates(lineages)
		at := t0
		for _, id := range []string{"a", "b", "c", "z"} {
			b.hear([]domain.Signal{heard(id, at, domain.Succeeded)}, time.Time{})
		}
		for _, id := range append(failing, "a", "a") {
			at = at.Add(time.Second)
			b.hear([]domain.Signal{heard("z", at, domain.Succeeded), heard(id, at, domain.Failed)}, time.Time{})
		}
		return b.records["a"]
	}
	if r := play(); len(r.Incidents) != 1 || !r.outage() {
		t.Fatalf("a alone failing: %d incidents, outage %v, want its own", len(r.Incidents), r.outage())
	}
	if r := play("b", "c"); len(r.Incidents) != 0 || r.outage() || r.standing() != failing {
		t.Fatalf("a failing with its source: %d incidents, outage %v, standing %d, want failing and uncharged", len(r.Incidents), r.outage(), r.standing())
	}
	b := newBook(nil)
	b.fates = indexFates(lineages)
	b.records["a"] = record{Last: t0, Failures: 2, SteppedAt: t0}
	b.records["b"] = record{Last: t0, Failures: 2, SteppedAt: t0}
	b.charge("a", t0, t0)
	if len(b.records["a"].Incidents) != 0 {
		t.Fatal("a failure move charged a server whose source is in doubt")
	}
}

// A spread takes the best, then the best of another source, then of another wire, then the rest in
// order, never seating a source or wire the incumbent is on nor one a server it can't use stands for.
func TestASpreadReachesAnotherSourceAndWire(t *testing.T) {
	a1, a2, a3 := wired(t, "a1", "A", "h1", domain.TCP), wired(t, "a2", "A", "h2", domain.TCP), wired(t, "a3", "A", "h3", domain.WebSocket)
	b1 := wired(t, "b1", "B", "h4", domain.TCP)
	ranked := []domain.Lineage{a1, a2, a3, b1}
	ids := func(ls []domain.Lineage) []domain.LineageID {
		var out []domain.LineageID
		for _, l := range ls {
			out = append(out, l.ID)
		}
		return out
	}
	every := func(domain.Lineage) bool { return true }
	incumbent := fates(wired(t, "a0", "A", "h0", domain.TCP))
	if got := ids(spread(ranked, 3, failureSpread, incumbent, every)); !slices.Equal(got, []domain.LineageID{"a1", "a3", "b1"}) {
		t.Fatalf("spread %v, want the best, another wire and another source", got)
	}
	if got := ids(spread(ranked, 2, failureSpread, incumbent, every)); !slices.Equal(got, []domain.LineageID{"a1", "b1"}) {
		t.Fatalf("spread of two %v, want the best and another source", got)
	}
	if got := ids(spread(ranked, 3, failureSpread, incumbent, func(l domain.Lineage) bool { return l.ID != "b1" })); !slices.Equal(got, []domain.LineageID{"a1", "a2", "a3"}) {
		t.Fatalf("spread %v, want b1, which can't be used, to take no seat for its source", got)
	}
	if got := ids(spread(ranked, 9, failureSpread, incumbent, every)); !slices.Equal(got, ids(ranked)) {
		t.Fatalf("spread of more than there are %v", got)
	}
}

// A failure's first round asks the best rival, one of another source and one of another wire, so an
// outage of the incumbent's provider or of its look on the wire still meets one that works. Its UDP
// rivals spread first across hosts, since broken UDP is likeliest the host's, and a comparison still
// asks the next by score.
func TestAFailuresFirstRivalsAreSpread(t *testing.T) {
	a0, a1, a2, a3 := wired(t, "a0", "A", "h0", domain.TCP), wired(t, "a1", "A", "h1", domain.TCP), wired(t, "a2", "A", "h0", domain.TCP), wired(t, "a3", "A", "h3", domain.WebSocket)
	b1 := wired(t, "b1", "B", "h4", domain.TCP)
	w := newScene(domain.WANUp)
	e := evaluation{now: t0, who: groupSlot(t), pool: poolOf(a0, a1, a2, a3, b1), memory: policyMemory{Selection: domain.Serving(a0.Ref)}, ev: w.evidence, t: defaultTimings()}
	if got := e.rivals(a0.Ref, failurePath); !slices.Equal(got, []domain.ServerRef{a1.Ref, a3.Ref, b1.Ref}) {
		t.Fatalf("failure rivals %v", got)
	}
	if got := e.rivals(a0.Ref, improvePath); !slices.Equal(got, []domain.ServerRef{a1.Ref, a2.Ref}) {
		t.Fatalf("comparison rivals %v, want the next two", got)
	}
	s := schedule{UDPRivals: map[domain.ServerRef][]domain.ServerRef{}}
	udp(&e, &s)
	if got := s.UDPRivals[a0.Ref]; !slices.Equal(got, []domain.ServerRef{a1.Ref, a3.Ref}) {
		t.Fatalf("UDP rivals %v, want the best and the best of a host the incumbent isn't on", got)
	}
	if got := seats([]evaluation{e}); !slices.Equal(got[:3], []domain.ServerRef{a1.Ref, a3.Ref, b1.Ref}) {
		t.Fatalf("seats %v, want the first round's rivals first", got)
	}
}

// A round in which everything failed widens the next: up to seven rivals, one of each source and wire
// nobody was asked on first. The pool is dead only once its rounds failed and every one of them was
// asked, so an outage of one provider never closes a slot another provider could serve.
func TestEverythingFailingWidensBeforeThePoolIsDead(t *testing.T) {
	members := []domain.Lineage{fromSource("a0", "A"), fromSource("a1", "A"), fromSource("a2", "A")}
	for _, s := range "bcdefghij" {
		members = append(members, fromSource(string(s)+"1", domain.SourceID(string(s))))
	}
	pool := poolOf(members...)
	w := newScene(domain.WANUp).probe("a0", time.Second, domain.Failed, 0)
	var asked [][]domain.LineageID
	d := runCampaign(t, groupSlot(t), pool, policyMemory{Selection: serving("a0")}, w, defaultTimings(), func(c *campaign, w *scene) {
		var round []domain.LineageID
		w.round(c, "a0", domain.Failed, 0)
		for _, r := range c.Rivals {
			round = append(round, r.Lineage)
			w.round(c, string(r.Lineage), domain.Failed, 0)
		}
		asked = append(asked, round)
	})
	wantClosed(t, d, domain.ConfirmedDead, domain.FailureMove)
	want := [][]domain.LineageID{{"a1", "a2", "b1"}, {"c1", "d1", "e1", "f1", "g1", "h1", "i1"}, {"j1"}}
	if fmt.Sprint(asked) != fmt.Sprint(want) {
		t.Fatalf("rounds asked %v, want %v", asked, want)
	}

	w = newScene(domain.WANUp).probe("a0", time.Second, domain.Failed, 0)
	d = runCampaign(t, groupSlot(t), pool, policyMemory{Selection: serving("a0")}, w, defaultTimings(), func(c *campaign, w *scene) {
		w.round(c, "a0", domain.Failed, 0)
		for _, r := range c.Rivals {
			verdict := domain.Failed
			if r.Lineage == "j1" {
				verdict = domain.Succeeded
			}
			w.round(c, string(r.Lineage), verdict, 30)
		}
	})
	wantSwitch(t, d, domain.FailureMove, "j1")
}

// However many corners a pool has, a campaign that keeps failing ends at its last round, dead.
func TestAWideningCampaignEndsAtItsLastRound(t *testing.T) {
	members := []domain.Lineage{fromSource("a0", "A")}
	for i := range 40 {
		members = append(members, fromSource(fmt.Sprintf("s%02d", i), domain.SourceID(fmt.Sprintf("S%02d", i))))
	}
	w := newScene(domain.WANUp).probe("a0", time.Second, domain.Failed, 0)
	rounds, tried := 0, 0
	d := runCampaign(t, groupSlot(t), poolOf(members...), policyMemory{Selection: serving("a0")}, w, defaultTimings(), func(c *campaign, w *scene) {
		rounds++
		tried += len(c.Rivals)
		w.round(c, "a0", domain.Failed, 0)
		for _, r := range c.Rivals {
			w.round(c, string(r.Lineage), domain.Failed, 0)
		}
	})
	wantClosed(t, d, domain.ConfirmedDead, domain.FailureMove)
	if rounds != campaignRounds || tried != failureRivals+(campaignRounds-1)*widenRivals {
		t.Fatalf("%d rounds asked %d rivals, want %d rounds", rounds, tried, campaignRounds)
	}
}

// A heartbeat comes sooner on a current server whose newest result, another owner's, failed, or one of
// whose fates is in doubt, though no campaign of the owner's runs.
func TestDoubtFromElsewhereBringsTheHeartbeatForward(t *testing.T) {
	pool := poolOf(fromSource("a", "s"), fromSource("b", "s"))
	beat := func(w *scene) time.Duration {
		s := planProbes([]evaluation{{now: t0, who: groupSlot(t), pool: pool, memory: policyMemory{Selection: serving("a")}, ev: w.evidence, t: defaultTimings()}})
		return s.Beats[ref("a")]
	}
	if got := beat(newScene(domain.WANUp).probe("a", time.Second, domain.Succeeded, 10)); got != policy.ServingHeartbeat {
		t.Fatalf("a quiet server beats every %s", got)
	}
	failed := newScene(domain.WANUp).probe("a", time.Second, domain.Failed, 0)
	failed.server(ref("a")).active = ring[domain.Signal]{limit: activeResults} // Another owner's round, not this owner's heartbeat.
	if got := beat(failed); got != heartbeatSuspect {
		t.Fatalf("a server whose newest result failed beats every %s", got)
	}
	doubted := newScene(domain.WANUp).probe("a", time.Second, domain.Succeeded, 10)
	doubted.fates = map[fate]belief{{bySource, "s"}: {state: fateSuspect}}
	if got := beat(doubted); got != heartbeatSuspect {
		t.Fatalf("a server of a source in doubt beats every %s", got)
	}
}

// A passing member nothing else asks about gets a calm check staleAfter after its last result, named
// once it is due within freshenStep at a time rounded down to it, so probes of a member others keep
// hearing never change the plan. One introducing, failing or recovering keeps its own schedule, and the
// one the owner serves its heartbeats.
func TestAPassingMemberUnheardForSixHoursIsChecked(t *testing.T) {
	w := newScene(domain.WANUp)
	old := introduced(t0, 50)
	old.Last = t0.Add(-7*time.Hour + 7*time.Minute)
	soon := introduced(t0, 50)
	soon.Last = t0.Add(-staleAfter + 10*time.Minute)
	recent := introduced(t0, 50)
	served := introduced(t0, 50)
	served.Last = old.Last
	w.book.records = map[domain.LineageID]record{"a": recent, "b": old, "c": {FirstSeen: t0.Add(-time.Minute), Last: t0.Add(-time.Minute), Checked: t0.Add(-time.Minute)},
		"d": {FirstSeen: t0.Add(-72 * time.Hour), Last: t0.Add(-7 * time.Hour), Failures: 1, SteppedAt: t0.Add(-7 * time.Hour)}, "e": served, "f": soon}
	s := schedule{Checks: map[domain.ServerRef]time.Time{}}
	freshen(&evaluation{now: t0, who: groupSlot(t), pool: poolOf(lin("a"), lin("b"), lin("c"), lin("d"), lin("e"), lin("f")), memory: policyMemory{Selection: serving("e")},
		ev: w.evidence, t: defaultTimings()}, &s)
	want := map[domain.ServerRef]time.Time{ref("b"): t0.Add(-time.Hour), ref("f"): t0}
	if len(s.Checks) != len(want) || !s.Checks[ref("b")].Equal(want[ref("b")]) || !s.Checks[ref("f")].Equal(want[ref("f")]) {
		t.Fatalf("checks %v, want %v", s.Checks, want)
	}
	soon.Last = soon.Last.Add(time.Minute)
	w.book.records["f"] = soon
	again := schedule{Checks: map[domain.ServerRef]time.Time{}}
	freshen(&evaluation{now: t0, who: groupSlot(t), pool: poolOf(lin("f")), ev: w.evidence, t: defaultTimings()}, &again)
	if !again.Checks[ref("f")].Equal(want[ref("f")]) {
		t.Fatalf("a newer probe moved the check to %v", again.Checks[ref("f")])
	}
}

// One provider goes down under a slot on a group of two. The failure's first round already asks the
// other provider's server, which takes the slot in two rounds, and the outage, its provider's, charges
// no server of it.
func TestAProviderOutageFailsOverToAnotherProviderAndChargesNoServer(t *testing.T) {
	r := newRig(t, t.TempDir())
	var ids []domain.LineageID
	var lineages []domain.Lineage
	for i, id := range []string{"a1", "a2", "a3", "a4", "a5", "b1"} {
		source := "A"
		if id == "b1" {
			source = "B"
		}
		lineages, ids = append(lineages, lineage(t, id, source, "DE", fmt.Sprintf("198.51.100.%d", 10+i))), append(ids, domain.LineageID(id))
	}
	r.seed(lineages...)
	r.c.evidence.epoch = "e1"
	r.putPicked("mix", "Mix", ids...)
	r.putSlot("eu", exitIntent(t, "EU", domain.GroupExit("mix")))
	var passes []domain.Signal
	for _, id := range ids {
		passes = append(passes, r.probe(string(id), domain.Succeeded, 10))
	}
	r.frame(domain.WANUp, passes...)
	if got := r.server("eu"); got != "a1" {
		t.Fatalf("elected %q", got)
	}
	r.reportApplied("eu")
	r.clock = r.clock.Add(6 * time.Minute)
	r.frame(domain.WANUp, r.probe("a1", domain.Failed, 0))
	c := r.memory("eu").Campaign
	if c == nil || !slices.Equal(c.Rivals, []domain.ServerRef{r.ref("a2"), r.ref("a3"), r.ref("b1")}) {
		t.Fatalf("campaign %+v, want a2, a3 and the other provider's b1", c)
	}
	dead := []string{"a1", "a2", "a3", "a4", "a5"}
	r.answerRounds(dead...)
	if state := r.c.evidence.fateOf(fate{bySource, "A"}).state; state != fateDown {
		t.Fatalf("provider A's fate is %d after three of its servers failed, want down", state)
	}
	r.answerRounds(dead...)
	if got := r.server("eu"); got != "b1" {
		t.Fatalf("serving %q, want b1", got)
	}
	if rec := r.record("a1"); len(rec.Incidents) != 0 || rec.outage() {
		t.Fatalf("a1 was charged its provider's outage: %+v", rec.Incidents)
	}
}
