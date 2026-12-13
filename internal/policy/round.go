// Package policy evaluates network evidence without touching the controller, runtime or store.
package policy

import (
	"hash/fnv"
	"slices"
	"time"

	"sidegate/internal/domain"
)

// These margins are fixed across the lab and production.
const (
	gainFraction, gainAbsolute       = 0.20, 20 * time.Millisecond // A rival's Ping times its factor beats the current server's by both in a comparison.
	climbRatio, climbGap             = 2, 80.0                     // A server outpaces another when its price is at most half and this many ms lower, both.
	severePing                       = 200 * time.Millisecond      // On the failure path, Ping loses by this or by the rival's whole Ping.
	severeSpread                     = 150 * time.Millisecond      // Or its reused requests differ by this much more than the rival's. A lost packet costs one of them about 200 ms, and a server that is only far away shows no spread.
	severeConnRatio, severeConnFloor = 3, time.Second              // Or new connection loses by both.
)

// RoundMode says what a successful incumbent can lose a round on.
type RoundMode uint8

const (
	LivenessOnly RoundMode = iota
	CompareLatency
	UDPFailure
)

// RoundResult is what one round says. Beat has one entry per rival, and a rival that beat the
// incumbent has won this round.
type RoundResult struct {
	Inconclusive, Failed, Slow, Lost bool
	Noisy                            bool // Most passing rivals showed loss too, so whatever slowness the round read is the line's.
	Beat                             []bool
}

// Judge evaluates one completed round. A failed incumbent needs only a rival that passed, so a rival with no Ping can
// still win it. Where the round compares a passing incumbent, a rival it can't compare can't beat
// it, and a round in which nothing could be compared is inconclusive, which blames no one. A round for
// broken UDP compares only liveness, since the checks have decided. A passing incumbent never fails a
// round, so broken UDP alone can't close a slot. A rival the round had no route to was never asked: it
// beats no one and leaves the round as conclusive as the rest make it.
func (mode RoundMode) Judge(incumbent domain.Signal, rivals []domain.Signal) RoundResult {
	r := RoundResult{Beat: make([]bool, len(rivals))}
	unknown := slices.ContainsFunc(rivals, func(s domain.Signal) bool { return s.Verdict == domain.Unknown && !s.Unasked })
	switch incumbent.Verdict {
	case domain.Unknown:
		r.Inconclusive = true
		return r
	case domain.Failed:
		r.Failed = true
		won := false
		for i, s := range rivals {
			r.Beat[i] = s.Verdict == domain.Succeeded
			won = won || r.Beat[i]
		}
		if !won && unknown {
			return RoundResult{Inconclusive: true, Beat: r.Beat}
		}
		return r
	}
	if mode == UDPFailure {
		for i, s := range rivals {
			r.Beat[i] = s.Verdict == domain.Succeeded
			r.Lost = r.Lost || r.Beat[i]
		}
		r.Inconclusive = !r.Lost && unknown
		return r
	}
	if mode != CompareLatency {
		return r
	}
	compared, won := false, false
	for i, s := range rivals {
		if s.Verdict != domain.Succeeded {
			continue
		}
		var comparable bool
		r.Beat[i], comparable = severelyBeats(incumbent, s)
		compared = compared || comparable
		won = won || r.Beat[i]
	}
	if !compared {
		r.Inconclusive = unknown || slices.ContainsFunc(rivals, func(s domain.Signal) bool { return s.Verdict == domain.Succeeded })
	}
	if commonMode(rivals) {
		// Most rivals losing packets in the same round says the line or the ISP is, not the incumbent, so
		// the round shows no slowness and nobody won it on the severe line.
		r.Noisy, won = true, false
		clear(r.Beat)
	}
	r.Slow = compared && won
	return r
}

// commonMode says a strict majority of rivals that passed the round (including a lone passing rival)
// show loss themselves: their reused requests spread by severeSpread, which a lost packet causes and
// distance never does. Then the line or the ISP is losing packets, not the incumbent. Among two or more
// passing rivals, a single far, chained, or chronically lossy rival can't veto clean ones, and a rival's
// new connection is never weighed against another's, since a far or chained one is slow to connect with
// no loss at all. It can only withhold slowness, never make it.
func commonMode(rivals []domain.Signal) bool {
	passing, noisy := 0, 0
	for _, s := range rivals {
		if s.Verdict != domain.Succeeded {
			continue
		}
		passing++
		if s.PingSpread != nil && *s.PingSpread >= severeSpread {
			noisy++
		}
	}
	return noisy > passing/2
}

// severelyBeats is the severe line: Ping apart by at least the larger of severePing and the rival's
// whole Ping, the reused requests' spread apart by severeSpread, or new connection apart by both its
// ratio and its floor. The last two catch loss, where a lucky request or two can show a normal Ping over
// a new connection of two seconds, and neither can move a slot off a server that is only far away.
func severelyBeats(incumbent, rival domain.Signal) (beat, comparable bool) {
	if incumbent.Ping != nil && rival.Ping != nil {
		comparable = true
		beat = *incumbent.Ping-*rival.Ping >= max(severePing, *rival.Ping)
	}
	if incumbent.PingSpread != nil && rival.PingSpread != nil {
		comparable = true
		beat = beat || *incumbent.PingSpread-*rival.PingSpread >= severeSpread
	}
	if incumbent.NewConn != nil && rival.NewConn != nil {
		comparable = true
		beat = beat || *incumbent.NewConn >= severeConnRatio**rival.NewConn && *incumbent.NewConn-*rival.NewConn >= severeConnFloor
	}
	return beat, comparable
}

// WinsComparison requires both a meaningful weighted gain and a raw gap larger
// than the combined jitter of the two measurements.
func WinsComparison(incumbent, rival domain.Signal, incumbentFactor, rivalFactor float64) bool {
	if rival.Verdict != domain.Succeeded || incumbent.Ping == nil || rival.Ping == nil {
		return false
	}
	if incumbent.PingSpread != nil && rival.PingSpread != nil && *incumbent.Ping-*rival.Ping <= *incumbent.PingSpread+*rival.PingSpread {
		return false
	}
	return beatsByGain(time.Duration(float64(*incumbent.Ping)*incumbentFactor), time.Duration(float64(*rival.Ping)*rivalFactor))
}

func beatsByGain(mine, theirs time.Duration) bool {
	return float64(theirs) <= float64(mine)*(1-gainFraction) && mine-theirs >= gainAbsolute
}

// Outpaces reports whether the rival's historical price justifies a faster comparison.
func Outpaces(incumbent, rival float64) bool {
	return rival*climbRatio <= incumbent && incumbent-rival >= climbGap
}

// NextComparison staggers owners deterministically over the comparison interval.
func NextComparison(o domain.Owner, now time.Time, every time.Duration) time.Time {
	h := fnv.New64a()
	h.Write([]byte(o.String()))
	phase := time.Duration(h.Sum64() % uint64(every))
	wait := (phase - time.Duration(now.UnixNano()%int64(every)) + every) % every
	if wait == 0 {
		wait = every
	}
	return now.Add(wait)
}
