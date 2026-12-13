package daemon

import (
	"testing"

	"sidegate/internal/domain"
)

// A second subscription only helps if its server is available. Losing both
// leaves UniFi OS on WAN under the existing host policy.
func TestGatewayGroupAcrossProviders(t *testing.T) {
	for _, cause := range []string{"failed", "withdrawn", "both failed"} {
		t.Run(cause, func(t *testing.T) {
			r := newRig(t, t.TempDir())
			r.c.evidence.epoch = "e1"
			r.seed(lineage(t, "a", "one", "DE", "a.example"), lineage(t, "b", "two", "NL", "b.example"))
			r.putPicked("admin", "Admin", "a", "b")
			if err := r.putGateway(domain.GroupExit("admin"), domain.HostScope{}); err != nil {
				t.Fatal(err)
			}
			r.frame(domain.WANUp, r.probe("a", domain.Succeeded, 10), r.probe("b", domain.Succeeded, 90))
			if got := r.server(hostSlotID); got != "a" {
				t.Fatalf("first choice was %q", got)
			}
			r.reportApplied(hostSlotID)
			failing := []string{"a"}
			switch cause {
			case "withdrawn":
				r.leaves("a")
				r.frame(domain.WANUp, r.probe("b", domain.Succeeded, 90))
			case "both failed":
				failing = append(failing, "b")
				r.frame(domain.WANUp, r.probe("a", domain.Failed, 0), r.probe("b", domain.Failed, 0))
			default:
				r.frame(domain.WANUp, r.probe("a", domain.Failed, 0), r.probe("b", domain.Succeeded, 90))
			}
			for range 4 {
				r.answerRounds(failing...)
				r.answerElections(failing...)
			}
			plan, err := r.c.desired()
			if err != nil {
				t.Fatal(err)
			}
			if len(plan.Slots()) != 1 {
				t.Fatal("missing gateway")
			}
			got := plan.Slots()[0].Selection
			if cause == "both failed" {
				if !got.IsDirect() {
					t.Fatalf("expected WAN, got %s", describe(got))
				}
			} else if r.server(hostSlotID) != "b" {
				t.Fatalf("expected second provider, got %s", describe(got))
			}
		})
	}
}
