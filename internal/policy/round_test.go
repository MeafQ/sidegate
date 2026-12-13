package policy

import (
	"slices"
	"testing"
	"time"

	"sidegate/internal/domain"
)

func ms(n int) *time.Duration {
	d := time.Duration(n) * time.Millisecond
	return &d
}

func TestJudgeRound(t *testing.T) {
	group, server := CompareLatency, LivenessOnly
	sig := func(v domain.Verdict, ping, newConn *time.Duration) domain.Signal {
		return domain.Signal{Verdict: v, Ping: ping, NewConn: newConn}
	}
	spreadOf := func(s domain.Signal, spread int) domain.Signal {
		s.PingSpread = ms(spread)
		return s
	}
	up, down, unknown := domain.Succeeded, domain.Failed, domain.Unknown
	fast := sig(up, ms(67), ms(300))
	cases := []struct {
		name      string
		mode      RoundMode
		incumbent domain.Signal
		rivals    []domain.Signal
		want      RoundResult
	}{
		{"an unknown incumbent blames no one", group, sig(unknown, nil, nil), []domain.Signal{fast}, RoundResult{Inconclusive: true}},
		{"a failed incumbent loses to a rival that passed", group, sig(down, nil, nil), []domain.Signal{fast}, RoundResult{Failed: true, Beat: []bool{true}}},
		{"a rival with no Ping still wins against a failure", group, sig(down, nil, nil), []domain.Signal{sig(up, nil, nil)}, RoundResult{Failed: true, Beat: []bool{true}}},
		{"everything failing is a failure with no winner", group, sig(down, nil, nil), []domain.Signal{sig(down, nil, nil)}, RoundResult{Failed: true, Beat: []bool{false}}},
		{"a failed incumbent alone is a failure", server, sig(down, nil, nil), nil, RoundResult{Failed: true}},
		{"failed, with only unknown rivals, blames no one", group, sig(down, nil, nil), []domain.Signal{sig(unknown, nil, nil), sig(down, nil, nil)}, RoundResult{Inconclusive: true}},
		{"failed, with one rival passing, doesn't wait for an unknown one", group, sig(down, nil, nil), []domain.Signal{sig(unknown, nil, nil), fast}, RoundResult{Failed: true, Beat: []bool{false, true}}},

		{"300 ms added crosses the severe line", group, sig(up, ms(367), ms(1530)), []domain.Signal{fast}, RoundResult{Slow: true, Beat: []bool{true}}},
		{"USA stays against a 67 ms rival, 151 ms apart", group, sig(up, ms(218), ms(894)), []domain.Signal{sig(up, ms(67), ms(333))}, RoundResult{Beat: []bool{false}}},
		{"USA stays with its requests steady", group, spreadOf(sig(up, ms(218), ms(894)), 5), []domain.Signal{spreadOf(sig(up, ms(67), ms(333)), 3)}, RoundResult{Beat: []bool{false}}},
		{"a lost packet shows as spread under a median Ping that looks fine", group, spreadOf(sig(up, ms(104), ms(15)), 207), []domain.Signal{spreadOf(sig(up, ms(1), ms(15)), 1)}, RoundResult{Slow: true, Beat: []bool{true}}},
		{"spread the rival shares says nothing", group, spreadOf(sig(up, ms(104), ms(15)), 207), []domain.Signal{spreadOf(sig(up, ms(104), ms(15)), 207)}, RoundResult{Beat: []bool{false}}},
		{"Ping must clear the rival's whole Ping too", group, sig(up, ms(700), ms(700)), []domain.Signal{sig(up, ms(400), ms(600))}, RoundResult{Beat: []bool{false}}},
		{"loss: a normal Ping over a slow new connection", group, sig(up, ms(70), ms(2000)), []domain.Signal{fast}, RoundResult{Slow: true, Beat: []bool{true}}},
		{"new connection needs its ratio", group, sig(up, ms(70), ms(2000)), []domain.Signal{sig(up, ms(67), ms(900))}, RoundResult{Beat: []bool{false}}},
		{"new connection needs its floor", group, sig(up, ms(70), ms(900)), []domain.Signal{sig(up, ms(67), ms(100))}, RoundResult{Beat: []bool{false}}},
		{"no Ping, but the new-connection arm still reads", group, sig(up, nil, ms(2000)), []domain.Signal{sig(up, nil, ms(300))}, RoundResult{Slow: true, Beat: []bool{true}}},
		{"nothing to compare is inconclusive", group, sig(up, nil, nil), []domain.Signal{sig(up, nil, nil)}, RoundResult{Inconclusive: true, Beat: []bool{false}}},
		{"a passing incumbent over failed rivals is simply alive", group, sig(up, ms(70), ms(300)), []domain.Signal{sig(down, nil, nil)}, RoundResult{Beat: []bool{false}}},
		{"a passing incumbent alone is simply alive", group, sig(up, ms(70), ms(300)), nil, RoundResult{}},
		{"a server Exit counts only failures: slow stays", server, sig(up, ms(900), ms(5000)), []domain.Signal{fast}, RoundResult{Beat: []bool{false}}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := c.mode.Judge(c.incumbent, c.rivals)
			if got.Inconclusive != c.want.Inconclusive || got.Failed != c.want.Failed || got.Slow != c.want.Slow || got.Lost != c.want.Lost {
				t.Fatalf("got %+v, want %+v", got, c.want)
			}
			if !c.want.Inconclusive && len(c.rivals) > 0 && !slices.Equal(got.Beat, c.want.Beat) {
				t.Fatalf("beat %v, want %v", got.Beat, c.want.Beat)
			}
		})
	}
}

// A rival wins at four fifths of the current server's Ping times its factor and 20 ms below it, both
// at once and each exactly.
func TestTheComparisonMarginIsAFifthAndTwentyMilliseconds(t *testing.T) {
	for _, c := range []struct {
		mine, theirs time.Duration
		want         bool
	}{
		{250 * time.Millisecond, 200 * time.Millisecond, true},
		{250 * time.Millisecond, 200*time.Millisecond + time.Microsecond, false},
		{100 * time.Millisecond, 80 * time.Millisecond, true},
		{100 * time.Millisecond, 80*time.Millisecond + time.Microsecond, false},
		{50 * time.Millisecond, 30 * time.Millisecond, true},
		{50 * time.Millisecond, 30*time.Millisecond + time.Microsecond, false},
		{250 * time.Millisecond, 205 * time.Millisecond, false},
	} {
		if got := beatsByGain(c.mine, c.theirs); got != c.want {
			t.Errorf("%s against %s: %v, want %v", c.mine, c.theirs, got, c.want)
		}
	}
}

// The measured table: Germany 65 to 68 ms, Bulgaria 67, Netherlands 74 to 75, Sweden 100, USA 218.
func TestGainMarginsOnTheMeasuredTable(t *testing.T) {
	cases := []struct {
		mine, theirs int
		want         bool
	}{
		{68, 65, false}, {75, 65, false}, {74, 67, false}, {100, 67, true}, {218, 67, true},
		{1000, 900, false}, {40, 25, false},
	}
	for _, c := range cases {
		if got := beatsByGain(time.Duration(c.mine)*time.Millisecond, time.Duration(c.theirs)*time.Millisecond); got != c.want {
			t.Errorf("%d ms against %d ms: %v, want %v", c.mine, c.theirs, got, c.want)
		}
	}
}
