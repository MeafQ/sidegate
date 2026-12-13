package daemon

import (
	"context"
	"encoding/binary"
	"hash/fnv"
	"math/rand/v2"
	"slices"
	"sync"
	"time"

	"sidegate/internal/domain"
	gateway "sidegate/internal/runtime"
)

// udpTargets are the resolvers a check asks, from two providers, so one's outage or block can't fail a
// server. A provider never supplies one.
var udpTargets = []string{"8.8.8.8:53", "9.9.9.9:53"}

// udpState is what a server's UDP checks add up to. Only a server whose checks say udpPassed can take a
// slot off a server whose checks say udpBroken.
type udpState uint8

const (
	udpUnknown udpState = iota // Nobody has checked it, or the newest check could say nothing.
	udpPassed
	udpBroken
)

var udpNames = map[udpState]string{udpUnknown: "unknown", udpPassed: "passed", udpBroken: "failed"}

// udpEvidence folds one server's checks. A check that could say nothing neither adds to nor clears a
// streak, since the failures either side of it are still consecutive, but it does stop vouching for a
// server: during a mass failure nobody has passed lately, so nobody is a rival to move to.
type udpEvidence struct {
	state      udpState
	fails      int                       // Failures since the last pass.
	passes     [udpBrokenAfter]time.Time // Consecutive successes, newest first.
	lastFailed domain.Signal             // The newest failure, which a move for broken UDP cites.
}

func (u *udpEvidence) hear(s domain.Signal) {
	if s.Verdict != domain.Succeeded {
		clear(u.passes[:])
	}
	switch s.Verdict {
	case domain.Succeeded:
		copy(u.passes[1:], u.passes[:])
		u.state, u.fails, u.passes[0] = udpPassed, 0, s.Stamp.At
	case domain.Failed:
		u.fails++
		u.lastFailed = s
		if u.fails >= udpBrokenAfter {
			u.state = udpBroken
		}
	case domain.Unknown:
		if u.state == udpPassed {
			u.state = udpUnknown
		}
	}
}

// udpStates reads each known server's state, by lineage, for a reader off the controller's goroutine.
func (ev *evidence) udpStates() map[domain.LineageID]udpState {
	out := make(map[domain.LineageID]udpState, len(ev.servers))
	for ref, s := range ev.servers {
		out[ref.Lineage] = s.udp.state
	}
	return out
}

// heldUDP is a serving server's failed check waiting on its rivals' checks to say whose fault it is.
type heldUDP struct {
	signal domain.Signal
	rivals []domain.ServerRef

	until time.Time // Past this the rivals can't answer for it, and it says nothing.
}

// udpSchedule remembers when a check started even across a plan that no
// longer asks for it. Only a newer recheck can shorten the normal interval.
type udpSchedule struct{ last, next time.Time }

// pickUDP is the check to start now: a rival a failure waits on first, then a server a slot is on, the
// longest overdue first. It spends the attempts budget and leaves a worker free for a heartbeat. Past the
// budget a check waits, its server stays what it was, and nothing is blamed. With the WAN not known to be
// up a check could say nothing, so it costs nothing either.
func (s *signalLoop) pickUDP(now time.Time) (domain.ServerRef, bool) {
	every := s.plan.UDPEvery
	if every <= 0 || !s.wan.Up() || s.inFlight >= s.plan.Budget.Parallel-1 {
		return domain.ServerRef{}, false
	}
	var pick domain.ServerRef
	var earliest time.Time
	found := false
	for ref := range s.routes {
		if s.probing[ref] > 0 {
			continue
		}
		var due time.Time
		if !s.udpAsk[ref] {
			if !s.plan.Serving[ref] {
				continue
			}
			schedule := s.nextUDP[ref]
			if schedule.next.IsZero() {
				schedule.next = udpSlot(ref, now, every)
				s.nextUDP[ref] = schedule
			}
			due = schedule.next
			if retry := s.plan.UDPRecheck[ref]; schedule.last.Before(retry) && retry.Before(due) {
				due = retry
			}
		}
		if due.After(now) {
			continue
		}
		if !found || due.Before(earliest) || due.Equal(earliest) && compareRefs(ref, pick) < 0 {
			pick, earliest, found = ref, due, true
		}
	}
	if !found || !s.attempts.take(now, 1) {
		return domain.ServerRef{}, false
	}
	delete(s.udpAsk, pick)
	s.nextUDP[pick] = udpSchedule{last: now, next: now.Add(every)}
	return pick, true
}

// udpSlot is a server's first check after now, at a moment of the period fixed by its name. So checks
// spread over the period rather than land together, and a daemon restarting in a loop asks each server
// no more often than one running steadily, with nothing stored.
func udpSlot(ref domain.ServerRef, now time.Time, every time.Duration) time.Time {
	h := fnv.New64a()
	h.Write([]byte(ref.Lineage))
	phase := time.Duration(h.Sum64() % uint64(every))
	wait := (phase - time.Duration(now.UnixNano()%int64(every)) + every) % every
	return now.Add(wait)
}

func (s *signalLoop) startUDP(ctx context.Context, wg *sync.WaitGroup, route gateway.ProbeRoute, results chan<- domain.Signal) {
	turn := s.udpTurn
	s.udpTurn++
	stop := s.routeStops[route.Server]
	wg.Add(1)
	go func() {
		defer wg.Done()
		signal := s.checkUDP(stop.ctx, route, turn)
		select {
		case results <- signal:
		case <-ctx.Done():
		}
	}()
}

// checkUDP asks the targets in turn, starting at this check's place in the rotation, and one answer
// passes. Each asks over its own stream under its share of the probe deadline, so a healthy server costs
// one question and a broken one two. The verdict says what this server did, and attributeUDP decides
// whose fault a failure is. A target the core's own inbound never carried a question to says nothing.
func (s *signalLoop) checkUDP(ctx context.Context, route gateway.ProbeRoute, turn int) domain.Signal {
	sig := domain.Signal{
		Stamp:  domain.Stamp{Epoch: route.Epoch, Generation: route.Generation, At: s.now()},
		Server: route.Server, Kind: domain.ActiveProbe, Purpose: domain.UDPCheck, Verdict: domain.Failed,
	}
	for i := range udpTargets {
		address := udpTargets[(turn+i)%len(udpTargets)]
		sig.Target = domain.TargetID("udp:" + address)
		attempt, cancel := context.WithTimeout(ctx, s.timeout/time.Duration(len(udpTargets)))
		answered, neverAsked := s.askDNS(attempt, route, address)
		cancel()
		switch {
		case answered:
			sig.Verdict = domain.Succeeded
			return sig
		case neverAsked || ctx.Err() != nil:
			sig.Verdict = domain.Unknown
			return sig
		}
	}
	return sig
}

// askDNS asks one question over UDP through route and waits for its answer. A datagram that isn't the
// answer to this question is ignored, and only the deadline ends the wait.
func (s *signalLoop) askDNS(ctx context.Context, route gateway.ProbeRoute, address string) (answered, neverAsked bool) {
	conn, err := s.dial(route, ctx, "udp", address)
	if err != nil {
		return false, true
	}
	defer conn.Close()
	defer context.AfterFunc(ctx, func() { conn.Close() })()
	id := uint16(rand.Uint32())
	if _, err := conn.Write(dnsQuery(id)); err != nil {
		return false, false
	}
	buf := make([]byte, 1500)
	for {
		n, err := conn.Read(buf)
		if err != nil {
			return false, false
		}
		if dnsAnswers(buf[:n], id) {
			return true, false
		}
	}
}

// dnsQuery is one recursive question for dns.google's address, which both targets hold in cache.
func dnsQuery(id uint16) []byte {
	return append(binary.BigEndian.AppendUint16(nil, id), "\x01\x00\x00\x01\x00\x00\x00\x00\x00\x00\x03dns\x06google\x00\x00\x01\x00\x01"...)
}

// dnsAnswers says p is a response to the question with this ID. Any response code counts, since even a
// refusal crossed the path both ways.
func dnsAnswers(p []byte, id uint16) bool {
	return len(p) >= 12 && binary.BigEndian.Uint16(p) == id && p[2]&0x80 != 0
}

// A recent negative result matters too. Two serving servers that are each
// other's rivals must not keep asking each other after a shared outage.
type udpObservation struct {
	at     time.Time
	passed bool
}

// A server exit or a single-member group has nobody to compare with. For a
// group, require a recent pass by one of its own rivals. Recheck stale rivals
// so a single pre-outage pass cannot vouch for three accelerated failures.
func (s *signalLoop) attributeUDP(sig domain.Signal) []domain.Signal {
	now := s.now()
	s.udpLatest[sig.Server] = udpObservation{now, sig.Verdict == domain.Succeeded}
	delete(s.udpAsk, sig.Server)
	released := s.settleUDP(sig)
	rivals, weighed := s.plan.UDPRivals[sig.Server]
	switch {
	case sig.Verdict != domain.Failed:
	case !s.wan.Up():
		sig.Verdict = domain.Unknown
	case !s.plan.Serving[sig.Server] || !weighed:
		sig.Verdict = domain.Unknown
		for ref, last := range s.udpLatest {
			if ref != sig.Server && last.passed && now.Sub(last.at) <= 2*s.plan.UDPEvery {
				sig.Verdict = domain.Failed
				break
			}
		}
	case len(rivals) > 0:
		var pending []domain.ServerRef
		for _, ref := range rivals {
			last, known := s.udpLatest[ref]
			if !known || last.passed && last.at.Before(sig.Stamp.At) || now.Sub(last.at) > min(udpConfirmEvery, 2*s.plan.UDPEvery) {
				pending = append(pending, ref)
			} else if last.passed {
				return append(released, sig)
			}
		}
		if len(pending) == 0 {
			sig.Verdict = domain.Unknown
			break
		}
		s.udpHeld[sig.Server] = heldUDP{signal: sig, rivals: pending, until: now.Add(s.plan.UDPEvery)}
		for _, ref := range pending {
			s.udpAsk[ref] = true
		}
		return released
	}
	return append(released, sig)
}

// settleUDP releases the failures that waited on this rival's check: as failed once a rival passed, and
// as unknown once every rival answered without passing. A newer check of the
// server itself supersedes a held result, as does losing its comparison group.
func (s *signalLoop) settleUDP(rival domain.Signal) []domain.Signal {
	now := s.now()
	var out []domain.Signal
	for ref, h := range s.udpHeld {
		h.rivals = slices.DeleteFunc(h.rivals, func(r domain.ServerRef) bool {
			return !slices.Contains(s.plan.UDPRivals[ref], r)
		})
		if ref == rival.Server || now.After(h.until) || !s.plan.Serving[ref] || len(h.rivals) == 0 {
			delete(s.udpHeld, ref)
			continue
		}
		i := slices.Index(h.rivals, rival.Server)
		if i < 0 {
			s.udpHeld[ref] = h
			continue
		}
		h.rivals = slices.Delete(h.rivals, i, i+1)
		switch {
		case rival.Verdict == domain.Succeeded && s.wan.Up():
		case len(h.rivals) > 0 && s.wan.Up():
			s.udpHeld[ref] = h
			continue
		default:
			h.signal.Verdict = domain.Unknown
		}
		delete(s.udpHeld, ref)
		out = append(out, h.signal)
	}
	return out
}
