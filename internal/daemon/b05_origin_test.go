package daemon

import (
	"slices"
	"testing"

	"sidegate/internal/domain"
)

// B05 (C12, W08): the plan names the servers the owner pasted, so the core marks their sockets apart
// from a feed's and the kernel lets them reach the LAN. A feed's server is never one of them.
func TestB05PlanNamesPastedServersApartFromAFeeds(t *testing.T) {
	r := newRig(t, t.TempDir())
	feed := domain.Source{ID: "feed", Revision: 1, Name: "Feed", Origin: domain.RemoteOrigin(domain.Remote{Location: "l"})}
	r.c.state.sources[feed.ID] = feed
	fromFeed, pasted := lineage(t, "f1", "feed", "DE", "192.168.1.20"), lineage(t, "m1", "own", "DE", "192.168.1.10")
	r.storeLineages(transaction{Sources: []domain.Source{feed}, Lineages: []domain.Lineage{fromFeed}})
	r.seed(pasted)
	r.putSlot("eu", elected(t, "feed"))
	r.putSlot("us", electedAs(t, "US", "own"))
	r.frame(domain.WANUp)

	plan, _, err := r.c.desired()
	if err != nil {
		t.Fatal(err)
	}
	if servers := plan.Servers(); !slices.Contains(servers, fromFeed.Ref) || !slices.Contains(servers, pasted.Ref) {
		t.Fatalf("plan servers %v, want both", servers)
	}
	if got := plan.Pasted(); !slices.Equal(got, []domain.ServerRef{pasted.Ref}) {
		t.Errorf("plan names pasted %v, want only %v", got, pasted.Ref)
	}
}
