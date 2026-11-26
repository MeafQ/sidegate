package daemon

import (
	"context"
	"fmt"
	"maps"
	"net/http"
	"slices"
	"strings"
	"time"

	"sidegate/internal/catalogue"
	"sidegate/internal/domain"
	"sidegate/internal/rulelist"
)

// ImportProfile makes a list of each bucket picked of a Happ or INCY routing profile, every one read
// of the same fetch, and with SplitRoute a split route matching them in the order the profile does,
// all in one commit or none. Lists are in that order.
type ImportProfile struct {
	Request      domain.RequestID
	URL          domain.Secret
	RefreshEvery time.Duration
	Paused       bool
	Lists        []ImportedList
	SplitRoute   *ImportedSplitRoute
}

// ImportedList is one bucket's list, with what the fetch before the commit read of it.
type ImportedList struct {
	ID      domain.RuleListID
	Name    string
	Bucket  domain.ProfileBucket
	Rule    domain.RuleID // Its rule in the split route, when one is made.
	Initial RuleListInitial
}

// ImportedSplitRoute is the split route an import makes: each list's rule goes where its bucket's
// action says, a proxied one to ProxyExit, and what none matches where the profile sends it.
type ImportedSplitRoute struct {
	ID          domain.SplitRouteID
	Name        string
	ProxyExit   domain.Exit // Zero when no rule and not the default is proxied.
	DefaultExit domain.ProfileAction
}

func (cmd ImportProfile) request() domain.RequestID { return cmd.Request }

func (cmd ImportProfile) digest() string {
	text := fmt.Sprintf("importprofile %s %d %v", cmd.URL.Reveal(), cmd.RefreshEvery, cmd.Paused)
	for _, l := range cmd.Lists {
		text += fmt.Sprintf(" list %s %q %s %s %s", l.ID, l.Name, l.Bucket, l.Rule, l.Initial.Snapshot.Digest)
	}
	if sr := cmd.SplitRoute; sr != nil {
		exit, _ := encodeExit(sr.ProxyExit)
		text += fmt.Sprintf(" split %s %q %s %s", sr.ID, sr.Name, exit, sr.DefaultExit)
	}
	return text
}

// exit is where a bucket of action goes in an imported split route.
func (sr ImportedSplitRoute) exit(action domain.ProfileAction) domain.Exit {
	switch action {
	case domain.ActionBlock:
		return domain.BlockExit()
	case domain.ActionProxy:
		return sr.ProxyExit
	}
	return domain.DirectExit()
}

func (cmd ImportProfile) perform(c *controller, s *stage) error {
	switch {
	case cmd.URL.IsZero():
		return refuse(KindValidation, RefusedNoURL, "A routing profile needs a URL.")
	case len(cmd.Lists) == 0 || len(cmd.Lists) > len(domain.ProfileBuckets):
		return refuse(KindValidation, RefusedBadSelection, fmt.Sprintf("Import 1 to %d buckets of a routing profile.", len(domain.ProfileBuckets)))
	}
	buckets, names := map[domain.ProfileBucket]bool{}, map[string]bool{}
	candidates := map[domain.RuleListID]domain.RuleListSnapshot{}
	for _, l := range cmd.Lists {
		if err := validateID(string(l.ID), "rule list"); err != nil {
			return err
		}
		key := nameKey(l.Name)
		_, exists := c.state.lists[l.ID]
		switch {
		case exists || candidates[l.ID].Digest != "":
			return refuse(KindValidation, RefusedMalformed, "That rule list is there already.")
		case !l.Bucket.Valid() || buckets[l.Bucket]:
			return refuse(KindValidation, RefusedBadSelection, "Each bucket of a routing profile is imported once.")
		case key == "":
			return refuse(KindValidation, RefusedNoName, "A rule list needs a name.")
		case names[key] || c.listNameTaken("", key):
			return refuse(KindValidation, RefusedNameTaken, "That name is already in use.")
		case l.Initial.Snapshot.Empty():
			return refuse(KindValidation, RefusedNoEntries, "No domains or IPv4 addresses were found.")
		}
		buckets[l.Bucket], names[key], candidates[l.ID] = true, true, l.Initial.Snapshot
	}
	if !c.admitsAll(candidates) {
		return overBudget()
	}
	var split *domain.SplitRoute
	if sr := cmd.SplitRoute; sr != nil {
		built, err := c.importedSplitRoute(cmd, *sr)
		if err != nil {
			return err
		}
		split = &built
	}
	s.tx.Secrets = map[domain.SecretRef]domain.Secret{}
	s.tx.ListFetches = map[domain.RuleListID]ruleListFetch{}
	s.tx.ListEntries = map[domain.RuleListID]domain.RuleListSnapshot{}
	made := make([]ruleListState, 0, len(cmd.Lists))
	for _, l := range cmd.Lists {
		ref := listSecretRef(l.ID, cmd.URL)
		remote := domain.RuleListRemote{Location: ref, RefreshEvery: cmd.RefreshEvery, Paused: cmd.Paused,
			Selection: &domain.RuleListSelection{Kind: domain.SelectProfileBucket, Bucket: l.Bucket}}
		list := ruleListState{RuleList: domain.RuleList{ID: l.ID, Revision: domain.RuleListRevision(c.state.retired[retiredList(l.ID)]) + 1,
			Name: strings.TrimSpace(l.Name), Origin: domain.RemoteRuleList(remote)}, Snapshot: l.Initial.Snapshot, Fetch: l.Initial.Fetch}
		s.tx.RuleLists = append(s.tx.RuleLists, list.RuleList)
		s.tx.ListFetches[l.ID], s.tx.ListEntries[l.ID], s.tx.Secrets[ref] = list.stored(), list.Snapshot, cmd.URL
		made = append(made, list)
	}
	if split != nil {
		nextSplits := maps.Clone(c.world.splits)
		if nextSplits == nil {
			nextSplits = map[domain.SplitRouteID]domain.SplitRoute{}
		}
		nextSplits[split.ID] = *split
		s.tx.SplitRoutes = []domain.SplitRoute{*split}
		s.next = s.next.with(worldChange{splits: []domain.SplitRoute{*split}, uses: usesOf(c.state.slots, nextSplits)})
	}
	s.then(func() {
		for _, list := range made {
			c.state.lists[list.ID] = list
			c.listQueue.Set(list.ID, list.due())
		}
		maps.Copy(c.state.secrets, s.tx.Secrets)
	})
	return nil
}

// importedSplitRoute is the split route an import makes of its lists, refused as a write of it would
// be, and refusing a proxied rule or default whose Exit is no server: none, direct, block, or a split
// route.
func (c *controller) importedSplitRoute(cmd ImportProfile, sr ImportedSplitRoute) (domain.SplitRoute, error) {
	if err := validateID(string(sr.ID), "split route"); err != nil {
		return domain.SplitRoute{}, err
	}
	if _, exists := c.world.splits[sr.ID]; exists {
		return domain.SplitRoute{}, refuse(KindValidation, RefusedMalformed, "That split route is there already.")
	}
	switch key := nameKey(sr.Name); {
	case key == "":
		return domain.SplitRoute{}, refuse(KindValidation, RefusedNoName, "A split route needs a name.")
	case c.splitNameTaken("", key):
		return domain.SplitRoute{}, refuse(KindValidation, RefusedNameTaken, "That name is already in use.")
	}
	proxied := sr.DefaultExit == domain.ActionProxy
	rules := make([]domain.SlotRule, 0, len(cmd.Lists))
	for _, l := range cmd.Lists {
		proxied = proxied || l.Bucket.Action() == domain.ActionProxy
		rules = append(rules, domain.SlotRule{ID: l.Rule, List: l.ID, Exit: sr.exit(l.Bucket.Action())})
	}
	if proxied {
		if _, off := sr.ProxyExit.OffVPN(); off || sr.ProxyExit == (domain.Exit{}) || sr.ProxyExit.IsSplit() {
			return domain.SplitRoute{}, refuse(KindValidation, RefusedMalformed, "The profile proxies traffic, so the split route needs a server to proxy it through.")
		}
		if err := admitLeafExit(sr.ProxyExit, c.world, c.state.sources); err != nil {
			return domain.SplitRoute{}, err
		}
	}
	rev := domain.SplitRouteRevision(c.state.retired[retiredSplit(sr.ID)]) + 1
	built, err := domain.NewSplitRoute(sr.ID, rev, sr.Name, sr.exit(sr.DefaultExit), rules)
	if err != nil {
		return domain.SplitRoute{}, splitRouteRefused(err)
	}
	return built, nil
}

// ProfileImportView is schema.ts's ProfileImport: the lists an import made, in the order they match,
// and its split route, null when it made none.
type ProfileImportView struct {
	Lists      []RuleListView  `json:"lists"`
	SplitRoute *SplitRouteView `json:"splitRoute"`
}

func (cmd ImportProfile) answer(_ *controller, s *stage) (int, any) {
	out := ProfileImportView{Lists: make([]RuleListView, 0, len(s.tx.RuleLists))}
	for _, l := range s.tx.RuleLists {
		fetch := s.tx.ListFetches[l.ID]
		snapshot := s.tx.ListEntries[l.ID]
		snapshot.Skipped = fetch.Skipped
		out.Lists = append(out.Lists, ruleListView(ruleListState{RuleList: l, Snapshot: snapshot, Fetch: fetch.RuleListFetchState}, s.next))
	}
	if sr := cmd.SplitRoute; sr != nil {
		view := splitRouteView(s.next.splits[sr.ID], s.next)
		out.SplitRoute = &view
	}
	return http.StatusOK, out
}

// ProfileImportDTO is schema.ts's ProfileImportInput.
type ProfileImportDTO struct {
	URL                 string                 `json:"url"`
	RefreshEverySeconds float64                `json:"refreshEverySeconds"`
	Paused              bool                   `json:"paused"`
	Lists               []ProfileImportListDTO `json:"lists"`
	SplitRoute          *ProfileImportSplitDTO `json:"splitRoute"`
}

type ProfileImportListDTO struct {
	Name   string               `json:"name"`
	Bucket domain.ProfileBucket `json:"bucket"`
}

// ProfileImportSplitDTO names the split route an import makes. ProxyExit may be null when the profile
// proxies nothing it imports.
type ProfileImportSplitDTO struct {
	Name      string   `json:"name"`
	ProxyExit *ExitDTO `json:"proxyExit"`
}

// importProfileTimeout bounds an import's read of the profile and its bundles, the heavy gate's wait
// too. The page gives an import longer than this.
const importProfileTimeout = 60 * time.Second

// importProfile reads the profile and its bundles once, outside the controller under the request's
// idempotency key, so a profile that fails makes nothing.
func (w *web) importProfile() http.Handler {
	return w.outside("import profile", maxSourceBody, func(_ http.ResponseWriter, r *http.Request, body []byte) pageDecision {
		decision := decided(w.tryImportProfile(r, body))
		if r.Context().Err() != nil {
			return nil
		}
		return decision
	})
}

func (w *web) tryImportProfile(r *http.Request, body []byte) (Command, *Answer) {
	var dto ProfileImportDTO
	if refused := decode(body, &dto); refused != nil {
		return nil, refused
	}
	location, refused := listURL(dto.URL)
	if refused != nil {
		return nil, refused
	}
	every, refused := refreshEvery(dto.RefreshEverySeconds)
	if refused != nil {
		return nil, refused
	}
	if len(dto.Lists) == 0 || len(dto.Lists) > len(domain.ProfileBuckets) {
		return nil, invalid(RefusedBadSelection, fmt.Sprintf("Import 1 to %d buckets of a routing profile.", len(domain.ProfileBuckets)))
	}
	pub := w.app.published.Load()
	taken := map[string]bool{}
	for _, l := range pub.lists {
		taken[nameKey(l.Name)] = true
	}
	cmd := ImportProfile{URL: location, RefreshEvery: every, Paused: dto.Paused}
	req := rulelist.ProfileRequest{Location: location}
	byBucket := map[domain.ProfileBucket]ImportedList{}
	for _, l := range dto.Lists {
		key := nameKey(l.Name)
		_, repeated := byBucket[l.Bucket]
		switch {
		case !l.Bucket.Valid() || repeated:
			return nil, invalid(RefusedBadSelection, "Each bucket of a routing profile is imported once.")
		case key == "":
			return nil, invalid(RefusedNoName, "A rule list needs a name.")
		case taken[key]:
			return nil, invalid(RefusedNameTaken, "That name is already in use.")
		}
		taken[key] = true
		imported := ImportedList{ID: newRuleListID(), Name: l.Name, Bucket: l.Bucket, Rule: newRuleID()}
		byBucket[l.Bucket] = imported
		req.Members = append(req.Members, rulelist.ProfileMember{Basis: rulelist.Basis{List: imported.ID, Revision: 1}, Bucket: l.Bucket})
	}
	if sr := dto.SplitRoute; sr != nil {
		split := ImportedSplitRoute{ID: domain.SplitRouteID(newID()), Name: sr.Name}
		if strings.TrimSpace(sr.Name) == "" {
			return nil, invalid(RefusedNoName, "A split route needs a name.")
		}
		if sr.ProxyExit != nil {
			exit, err := sr.ProxyExit.admit()
			if err != nil {
				return nil, admission(err)
			}
			if exit.IsSplit() {
				return nil, invalid(RefusedMalformed, sentence(domain.ErrNestedSplitRoute))
			}
			split.ProxyExit = exit
		}
		cmd.SplitRoute = &split
	}
	ctx, cancel := context.WithTimeout(r.Context(), importProfileTimeout)
	defer cancel()
	res := w.app.fetchProfile(ctx, req)
	if r.Context().Err() != nil {
		return nil, nil
	}
	if first := res.Lists[0]; first.Outcome != catalogue.Updated || res.Profile == nil {
		return nil, fetchRefused(catalogue.FailureCode(first.Next.Failure), first.Missing)
	}
	read := map[domain.RuleListID]rulelist.Refresh{}
	for _, refresh := range res.Lists {
		read[refresh.Basis.List] = refresh
	}
	for _, b := range res.Profile.Ordered(slices.Collect(maps.Keys(byBucket))) {
		l := byBucket[b]
		l.Initial = RuleListInitial{Snapshot: read[l.ID].Snapshot, Fetch: read[l.ID].Next}
		cmd.Lists = append(cmd.Lists, l)
	}
	if cmd.SplitRoute != nil {
		cmd.SplitRoute.DefaultExit = res.Profile.DefaultExit()
	}
	return cmd, nil
}
