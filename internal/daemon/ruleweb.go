package daemon

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"log"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"sidegate/internal/catalogue"
	"sidegate/internal/domain"
	"sidegate/internal/rulelist"
)

// RuleSourceView is schema.ts's RuleSourceView. Its URL never appears: address is the part of it a
// page may show, and hasHidden says there is more. A URL on a host a VPN subscription is fetched from
// shows its host alone, since such a provider writes its token in the path.
type RuleSourceView struct {
	ID                  domain.RuleSourceID       `json:"id"`
	Revision            domain.RuleSourceRevision `json:"revision"`
	Name                string                    `json:"name"`
	Address             string                    `json:"address"`
	HasHidden           bool                      `json:"hasHidden"`
	Holds               RuleSourceHoldsDTO        `json:"holds"`
	RefreshEverySeconds float64                   `json:"refreshEverySeconds"`
	Paused              bool                      `json:"paused"`
	DueAt               time.Time                 `json:"dueAt"`
	Fetch               RuleSourceFetchDTO        `json:"fetch"`
	UsedBy              []UsageRef                `json:"usedBy"`
}

// RuleSourceHoldsDTO is { kind: "single" }, { kind: "bundle", bundleKind }, or { kind: "profile",
// profileName, order, defaultExit }.
type RuleSourceHoldsDTO struct {
	Kind domain.SourceShape `json:"kind"`
	*BundleHoldsDTO
	*ProfileHoldsDTO
}

type BundleHoldsDTO struct {
	BundleKind domain.BundleKind `json:"bundleKind"`
}

type ProfileHoldsDTO struct {
	ProfileName string                 `json:"profileName"`
	Order       []domain.ProfileAction `json:"order"`
	DefaultExit domain.ProfileAction   `json:"defaultExit"`
}

// RuleSourceFetchDTO is how a source's last fetch ended. missingTags names, qualified, the tags a
// profile's bundles lacked when that failed it.
type RuleSourceFetchDTO struct {
	Outcome     domain.FetchOutcome    `json:"outcome"`
	CheckedAt   *time.Time             `json:"checkedAt"`
	UpdatedAt   *time.Time             `json:"updatedAt"`
	Failures    uint32                 `json:"failures"`
	FailureCode *catalogue.FailureCode `json:"failureCode"`
	RetryAfter  *time.Time             `json:"retryAfter"`
	MissingTags []string               `json:"missingTags"`
}

func holdsDTO(h domain.RuleSourceHolds) RuleSourceHoldsDTO {
	out := RuleSourceHoldsDTO{Kind: h.Shape()}
	if kind, ok := h.Bundle(); ok {
		out.BundleHoldsDTO = &BundleHoldsDTO{BundleKind: kind}
	}
	if p, ok := h.Profile(); ok {
		out.ProfileHoldsDTO = &ProfileHoldsDTO{ProfileName: p.Name, Order: p.Order[:], DefaultExit: p.Default}
	}
	return out
}

// subscriptionHosts is the host of every VPN source fetched from a URL, as catalogue.HostKey has it.
func subscriptionHosts(sources map[domain.SourceID]domain.Source) map[string]bool {
	out := map[string]bool{}
	for _, s := range sources {
		if remote, ok := s.Origin.Remote(); ok && remote.Host != "" {
			out[catalogue.HostKey(remote.Host)] = true
		}
	}
	return out
}

// address is what a page may show of a source's URL, and whether it hides more.
func address(location domain.Secret, hosts map[string]bool) (string, bool) {
	u, err := catalogue.ParseURL(location.Reveal())
	switch {
	case err != nil:
		return "", true
	case hosts[u.Host()]:
		return u.Authority(), true
	}
	return u.Address(), u.HasQuery()
}

// answeredSourceView is a source as a write's answer has it. The answer is kept as the key's receipt,
// and a VPN subscription later added on the URL's host would hide its path from the view but not from
// the receipt, so the answer shows the host alone.
func (c *controller) answeredSourceView(src ruleSourceState, location domain.Secret, w world) RuleSourceView {
	view := ruleSourceView(src, location, nil, childrenOf(c.state.lists, src.ID), w)
	view.Address, view.HasHidden = hostAddress(location)
	return view
}

// hostAddress is the host alone of a source's URL, and whether it hides a path or a query.
func hostAddress(location domain.Secret) (string, bool) {
	u, err := catalogue.ParseURL(location.Reveal())
	if err != nil {
		return "", true
	}
	return u.Authority(), u.Address() != u.Authority() || u.HasQuery()
}

func ruleSourceView(src ruleSourceState, location domain.Secret, hosts map[string]bool, children []ruleListState, w world) RuleSourceView {
	view := RuleSourceView{ID: src.ID, Revision: src.Revision, Name: src.Name, Holds: holdsDTO(src.Holds), RefreshEverySeconds: src.RefreshEvery.Seconds(),
		Paused: src.Paused, DueAt: src.due(), UsedBy: []UsageRef{}}
	view.Address, view.HasHidden = address(location, hosts)
	f := src.Fetch
	outcome := f.Outcome
	if outcome == "" {
		outcome = domain.OutcomeNever
	}
	view.Fetch = RuleSourceFetchDTO{Outcome: outcome, CheckedAt: timeDTO(f.CheckedAt), UpdatedAt: timeDTO(f.UpdatedAt), Failures: f.Failures,
		FailureCode: failureDTO(f.Failure), RetryAfter: timeDTO(f.RetryAfter), MissingTags: append([]string{}, f.MissingTags...)}
	for _, l := range children {
		view.UsedBy = append(view.UsedBy, usageRefs(w.listUsedBy(l.ID))...)
	}
	return view
}

// readSource reads a rule source as a write or an inspection needs it, outside the controller.
func (a *App) readSource(ctx context.Context, req rulelist.SourceRequest) rulelist.SourceRead {
	if a.sourceRead != nil {
		return a.sourceRead(ctx, req)
	}
	return a.lists.Read(ctx, req)
}

func (a *App) inspectSource(ctx context.Context, location domain.Secret) (rulelist.Inspection, catalogue.FailureCode) {
	if a.sourceInspect != nil {
		return a.sourceInspect(ctx, location)
	}
	return a.lists.Inspect(ctx, location)
}

// fetchSourceJob is a job's read.
func (a *App) fetchSourceJob(ctx context.Context, job sourceJob) sourceResult {
	return sourceResult{read: a.readSource(ctx, job.req), pressed: job.pressed}
}

// syncReadTimeout bounds a read made before a write or for an inspection: a bundle's or a profile's
// download and decoding, and its wait for the heavy gate. The page gives such a write longer than this.
const syncReadTimeout = rulelist.FetchTimeout

// held is a decision whose handler holds a lock until the controller has answered it.
type held struct {
	pageDecision
	release func()
}

// RuleSourceInputDTO is schema.ts's RuleSourceInput: a new source. initial says what it holds, and the
// list a bundle starts with.
type RuleSourceInputDTO struct {
	Name                string          `json:"name"`
	URL                 string          `json:"url"`
	RefreshEverySeconds float64         `json:"refreshEverySeconds"`
	Paused              bool            `json:"paused"`
	Initial             SourceInitalDTO `json:"initial"`
}

type SourceInitalDTO struct {
	Kind     domain.SourceShape `json:"kind"`
	ListName *string            `json:"listName,omitempty"`
	Tags     []string           `json:"tags,omitempty"`
}

// RuleSourceUpdateDTO is schema.ts's RuleSourceUpdate. A null url keeps the stored one.
type RuleSourceUpdateDTO struct {
	Name                string  `json:"name"`
	URL                 *string `json:"url"`
	RefreshEverySeconds float64 `json:"refreshEverySeconds"`
	Paused              bool    `json:"paused"`
}

// createRuleSource reads the URL once, outside the controller under the request's idempotency key and
// the URL's own lock, so a URL that fails makes nothing and two makes of one URL are one and a refusal.
func (w *web) createRuleSource() http.Handler {
	return w.outside("create rule source", maxBody, func(_ http.ResponseWriter, r *http.Request, body []byte) pageDecision {
		decision := w.tryCreateSource(r, body)
		if r.Context().Err() != nil {
			if h, ok := decision.(held); ok {
				h.release()
			}
			return nil
		}
		return decision
	})
}

func (w *web) tryCreateSource(r *http.Request, body []byte) pageDecision {
	if r.Header.Get("If-None-Match") != "*" || r.Header.Get("If-Match") != "" {
		return webRefusal(http.StatusPreconditionRequired, "validation", RefusedNoRevision, "Send If-None-Match: * to create.")
	}
	var dto RuleSourceInputDTO
	if refused := decode(body, &dto); refused != nil {
		return refused
	}
	if strings.TrimSpace(dto.Name) == "" {
		return invalid(RefusedNoName, "A rule source needs a name.")
	}
	u, refused := sourceURL(dto.URL)
	if refused != nil {
		return refused
	}
	every, refused := refreshEvery(dto.RefreshEverySeconds)
	if refused != nil {
		return refused
	}
	cmd := CreateRuleSource{ID: newRuleSourceID(), Name: dto.Name, URL: u, RefreshEvery: every, Paused: dto.Paused, Initial: SourceInitial{Shape: dto.Initial.Kind}}
	req := rulelist.SourceRequest{Basis: rulelist.SourceBasis{Source: cmd.ID}, Location: domain.NewSecret(u.String()), Shape: dto.Initial.Kind}
	listName := ""
	if dto.Initial.ListName != nil {
		listName = *dto.Initial.ListName
	}
	switch dto.Initial.Kind {
	case domain.ShapeSingle, domain.ShapeProfile:
		if dto.Initial.ListName != nil || dto.Initial.Tags != nil {
			return invalid(RefusedMalformed, "Only a bundle's first list has a name and tags of its own.")
		}
		listName = dto.Name
	case domain.ShapeBundle:
		pick, refused := pickedTags(dto.Initial.Tags)
		if refused != nil {
			return refused
		}
		if strings.TrimSpace(listName) == "" {
			return invalid(RefusedNoName, "A rule list needs a name.")
		}
		cmd.Initial.ListName, cmd.Initial.Tags = listName, pick.Tags()
		req.Picks = map[domain.RuleListID][]string{}
	default:
		return invalid(RefusedMalformed, "A rule source holds one list, a bundle, or a routing profile.")
	}
	if dto.Initial.Kind != domain.ShapeProfile {
		cmd.Initial.ListID = newRuleListID()
		if req.Picks != nil {
			req.Picks[cmd.Initial.ListID] = cmd.Initial.Tags
		}
	}
	release, err := w.urls.lock(r.Context(), domain.RequestID(hex.EncodeToString(func() []byte { d := u.Digest(); return d[:] }())))
	if err != nil {
		return nil
	}
	if existing := w.app.published.Load().sourceAt(u); existing != nil {
		release()
		return duplicateRefused(*existing)
	}
	if dto.Initial.Kind != domain.ShapeProfile {
		for _, l := range w.app.published.Load().lists {
			if nameKey(l.Name) == nameKey(listName) {
				release()
				return invalid(RefusedNameTaken, "That name is already in use.")
			}
		}
	}
	ctx, cancel := context.WithTimeout(r.Context(), syncReadTimeout)
	defer cancel()
	cmd.Read = w.app.readSource(ctx, req)
	if r.Context().Err() != nil {
		release()
		return nil
	}
	if refused := readAnswer(cmd.Read, cmd.Initial.ListID); refused != nil {
		release()
		return refused
	}
	return held{pageDecision: runs{cmd}, release: release}
}

// readAnswer refuses a read that failed, and one that gave the list it was made for nothing.
func readAnswer(read rulelist.SourceRead, list domain.RuleListID) *Answer {
	if read.Outcome != catalogue.Updated {
		return fetchRefused(catalogue.FailureCode(read.Next.Failure), read.Next.MissingTags)
	}
	if got, ok := read.Lists[list]; ok && got.Failure != "" {
		return fetchRefused(got.Failure, got.Missing)
	}
	return nil
}

func duplicateRefused(existing ExistingSource) *Answer {
	return (&CommandError{Kind: KindConflict, Reason: RefusedDuplicateURL, Message: existing.Name + " already reads that URL.", ExistingSource: &existing}).answer()
}

// sourceAt is the source that reads u, if one does.
func (p *published) sourceAt(u catalogue.CanonicalURL) *ExistingSource {
	digest := domain.URLDigest(u.Digest())
	for _, id := range slices.Sorted(mapKeys(p.ruleSources)) {
		if src := p.ruleSources[id]; src.URLDigest == digest {
			return &ExistingSource{ID: id, Name: src.Name}
		}
	}
	return nil
}

// putRuleSource changes a source, reading a new URL first for the source's lists as they are.
func (w *web) putRuleSource() http.Handler {
	return w.outside("put rule source", maxBody, func(_ http.ResponseWriter, r *http.Request, body []byte) pageDecision {
		decision := w.tryPutSource(r, body)
		if r.Context().Err() != nil {
			if h, ok := decision.(held); ok {
				h.release()
			}
			return nil
		}
		return decision
	})
}

func (w *web) tryPutSource(r *http.Request, body []byte) pageDecision {
	expected, refused := precondition(r)
	switch {
	case refused != nil:
		return refused
	case r.Header.Get("If-None-Match") != "":
		return webRefusal(http.StatusPreconditionRequired, "validation", RefusedNoRevision, "Send If-Match to change a rule source.")
	}
	var dto RuleSourceUpdateDTO
	if refused := decode(body, &dto); refused != nil {
		return refused
	}
	every, refused := refreshEvery(dto.RefreshEverySeconds)
	if refused != nil {
		return refused
	}
	cmd := PutRuleSource{Expected: replaceable(r, expected), ID: domain.RuleSourceID(r.PathValue("id")), Name: dto.Name, RefreshEvery: every, Paused: dto.Paused}
	if strings.TrimSpace(dto.Name) == "" {
		return invalid(RefusedNoName, "A rule source needs a name.")
	}
	if dto.URL == nil {
		return runs{cmd}
	}
	u, refused := sourceURL(*dto.URL)
	if refused != nil {
		return refused
	}
	cmd.URL = &u
	pub := w.app.published.Load()
	src, ok := pub.ruleSources[cmd.ID]
	if !ok || domain.IntentRevision(src.Revision) != cmd.Expected || src.URLDigest == domain.URLDigest(u.Digest()) {
		return runs{cmd} // The controller refuses it, or it keeps the URL.
	}
	digest := u.Digest()
	release, err := w.urls.lock(r.Context(), domain.RequestID(hex.EncodeToString(digest[:])))
	if err != nil {
		return nil
	}
	if existing := w.app.published.Load().sourceAt(u); existing != nil && existing.ID != cmd.ID {
		release()
		return duplicateRefused(*existing)
	}
	ctx, cancel := context.WithTimeout(r.Context(), syncReadTimeout)
	defer cancel()
	req := sourceRequest(src, pub.fetchGens[cmd.ID], domain.NewSecret(u.String()), childrenOf(pub.lists, cmd.ID), true)
	read := w.app.readSource(ctx, req)
	if r.Context().Err() != nil {
		release()
		return nil
	}
	if read.Outcome != catalogue.Updated {
		release()
		return fetchRefused(catalogue.FailureCode(read.Next.Failure), read.Next.MissingTags)
	}
	for _, id := range slices.Sorted(mapKeys(read.Lists)) {
		if got := read.Lists[id]; got.Failure != "" {
			release()
			return fetchRefused(got.Failure, got.Missing)
		}
	}
	cmd.Read = &read
	return held{pageDecision: runs{cmd}, release: release}
}

// ruleSourceURL gives the owner back a source's URL, which can carry a token, so an editor can show it,
// with the revision it is of.
func (w *web) ruleSourceURL(r *http.Request) (any, *Answer) {
	src, ok := w.app.published.Load().ruleSources[domain.RuleSourceID(r.PathValue("id"))]
	if !ok {
		return nil, webRefusal(http.StatusNotFound, "validation", RefusedRuleSourceGone, "That rule source is gone.")
	}
	url, err := w.app.Queries.state.secret(r.Context(), src.Location)
	if err != nil {
		log.Printf("%s: %v", r.URL.Path, err)
		return nil, unavailable()
	}
	return struct {
		URL      string                    `json:"url"`
		Revision domain.RuleSourceRevision `json:"revision"`
	}{url, src.Revision}, nil
}

// RuleSourceInspection is schema.ts's RuleSourceInspection: a source that already reads the URL, made
// of nothing fetched, or what the URL holds. Entries is set for one list, Tags for a bundle, and
// Profile for a routing profile.
type RuleSourceInspection struct {
	Kind             string                `json:"kind"`
	ExistingSourceID *domain.RuleSourceID  `json:"existingSourceId,omitempty"`
	Name             string                `json:"name,omitempty"`
	Holds            *RuleSourceHoldsDTO   `json:"holds,omitempty"`
	Format           rulelist.Format       `json:"format,omitempty"`
	Entries          *RuleListCountsDTO    `json:"entries,omitempty"`
	Tags             []RuleListTagCountDTO `json:"tags,omitempty"`
	Profile          *ProfileInspectionDTO `json:"profile,omitempty"`
}

// ProfileInspectionDTO is schema.ts's ProfileInspection: what a routing profile says, its bundles'
// URLs left out, and each bucket it holds, in the order they match.
type ProfileInspectionDTO struct {
	Name           string                 `json:"name"`
	DefaultExit    domain.ProfileAction   `json:"defaultExit"`
	Order          []domain.ProfileAction `json:"order"`
	RouteOrder     string                 `json:"routeOrder"`
	DomainStrategy string                 `json:"domainStrategy"`
	Fingerprint    string                 `json:"fingerprint"`
	Ignored        []string               `json:"ignored"`
	Buckets        []ProfileBucketDTO     `json:"buckets"`
}

// ProfileBucketDTO is one bucket as a list would hold it. Missing names the tags of it its bundle
// lacks, which a source of the profile can't be made with.
type ProfileBucketDTO struct {
	Bucket  domain.ProfileBucket `json:"bucket"`
	Action  domain.ProfileAction `json:"action"`
	Kind    domain.BucketKind    `json:"kind"`
	Domains int                  `json:"domains"`
	IPs     int                  `json:"ips"`
	Skipped int                  `json:"skipped"`
	Missing []string             `json:"missing"`
}

type RuleListCountsDTO struct {
	Domains int `json:"domains"`
	IPs     int `json:"ips"`
	Skipped int `json:"skipped"`
}

type RuleListTagCountDTO struct {
	Name    string `json:"name"`
	Domains int    `json:"domains"`
	IPs     int    `json:"ips"`
	Skipped int    `json:"skipped"`
}

// inspectRuleSource reads what a URL holds: one the owner typed, unless a source reads it already,
// which the answer names without a fetch, or a stored source's, whose URL never reaches the page this
// way. It writes nothing.
func (w *web) inspectRuleSource(r *http.Request, body []byte) (any, *Answer) {
	var dto struct {
		URL      *string              `json:"url"`
		SourceID *domain.RuleSourceID `json:"sourceId"`
	}
	if refused := decode(body, &dto); refused != nil {
		return nil, refused
	}
	pub := w.app.published.Load()
	var location domain.Secret
	out := RuleSourceInspection{Kind: "inspection"}
	switch {
	case (dto.URL == nil) == (dto.SourceID == nil):
		return nil, invalid(RefusedMalformed, "Inspect a URL or a rule source.")
	case dto.URL != nil:
		u, refused := sourceURL(*dto.URL)
		if refused != nil {
			return nil, refused
		}
		if existing := pub.sourceAt(u); existing != nil {
			holds := holdsDTO(pub.ruleSources[existing.ID].Holds)
			return RuleSourceInspection{Kind: "existing", ExistingSourceID: &existing.ID, Name: existing.Name, Holds: &holds}, nil
		}
		location = domain.NewSecret(u.String())
	default:
		src, ok := pub.ruleSources[*dto.SourceID]
		if !ok {
			return nil, webRefusal(http.StatusNotFound, "validation", RefusedRuleSourceGone, "That rule source is gone.")
		}
		stored, err := w.app.Queries.state.secret(r.Context(), src.Location)
		if err != nil {
			log.Printf("inspect rule source: %v", err)
			return nil, unavailable()
		}
		location, out.ExistingSourceID = domain.NewSecret(stored), dto.SourceID
	}
	ctx, cancel := context.WithTimeout(r.Context(), syncReadTimeout)
	defer cancel()
	found, code := w.app.inspectSource(ctx, location)
	if code != "" {
		return nil, fetchRefused(code, nil)
	}
	inspected(&out, found)
	return out, nil
}

func inspected(out *RuleSourceInspection, found rulelist.Inspection) {
	out.Format = found.Format
	if found.Format == rulelist.FormatSingle {
		out.Entries = &RuleListCountsDTO{Domains: found.Entries.Domains, IPs: found.Entries.IPs, Skipped: found.Entries.Skipped}
	}
	for _, t := range found.Tags {
		out.Tags = append(out.Tags, RuleListTagCountDTO{Name: t.Name, Domains: t.Domains, IPs: t.IPs, Skipped: t.Skipped})
	}
	if p := found.Profile; p != nil {
		dto := &ProfileInspectionDTO{Name: p.Name, DefaultExit: p.DefaultExit, Order: actionsOf(p.RouteOrder), RouteOrder: p.RouteOrder, DomainStrategy: p.DomainStrategy,
			Fingerprint: p.Fingerprint, Ignored: append([]string{}, p.Ignored...), Buckets: make([]ProfileBucketDTO, 0, len(p.Buckets))}
		for _, b := range p.Buckets {
			dto.Buckets = append(dto.Buckets, ProfileBucketDTO{Bucket: b.Bucket, Action: b.Bucket.Action(), Kind: b.Bucket.Kind(),
				Domains: b.Entries.Domains, IPs: b.Entries.IPs, Skipped: b.Entries.Skipped, Missing: append([]string{}, b.Missing...)})
		}
		out.Profile = dto
	}
}

// actionsOf is a route order as "block-proxy-direct" writes it, one action each.
func actionsOf(order string) []domain.ProfileAction {
	out := []domain.ProfileAction{}
	for _, part := range strings.Split(order, "-") {
		out = append(out, domain.ProfileAction(part))
	}
	return out
}

// RuleListInputDTO is schema.ts's RuleListInput: { name, origin }, origin { kind: "manual", text } or
// { kind: "from", sourceId, pick }. A null text keeps the stored one.
type RuleListInputDTO struct {
	Name   string                 `json:"name"`
	Origin RuleListOriginInputDTO `json:"origin"`
}

type RuleListOriginInputDTO struct {
	Kind     string               `json:"kind"`
	Text     *string              `json:"text,omitempty"`
	SourceID *domain.RuleSourceID `json:"sourceId,omitempty"`
	Pick     *RuleListPickDTO     `json:"pick,omitempty"`
}

// MarshalJSON writes a pasted list's text, null to keep it, and leaves it out of a picked one's.
func (o RuleListOriginInputDTO) MarshalJSON() ([]byte, error) {
	type plain RuleListOriginInputDTO
	if o.Kind == "manual" {
		return json.Marshal(struct {
			Kind string  `json:"kind"`
			Text *string `json:"text"`
		}{o.Kind, o.Text})
	}
	return json.Marshal(plain(o))
}

func (dto RuleListPickDTO) admit() (domain.RuleListPick, *Answer) {
	switch {
	case dto.Kind == domain.PickWhole && dto.Tags == nil && dto.Bucket == "":
		return domain.WholePick(), nil
	case dto.Kind == domain.PickBucket && dto.Tags == nil && dto.Bucket.Valid():
		return domain.BucketPick(dto.Bucket), nil
	case dto.Kind == domain.PickTags && dto.Bucket == "":
		return pickedTags(dto.Tags)
	}
	return domain.RuleListPick{}, invalid(RefusedBadSelection, "A rule list picks a source whole, tags of a bundle, or a bucket of a routing profile.")
}

// createRuleList and putRuleList read a bundle outside the controller under the request's idempotency
// key when a list picks new tags of it, so a failing read never makes a list or breaks a snapshot. A
// refresh that lands while it reads outruns it, and outside reads again.
func (w *web) createRuleList() http.Handler {
	return w.outside("create rule list", maxSourceBody, func(_ http.ResponseWriter, r *http.Request, body []byte) pageDecision {
		decision := decided(w.tryRuleList(r, body, true))
		if r.Context().Err() != nil {
			return nil
		}
		return decision
	})
}

func (w *web) putRuleList() http.Handler {
	return w.outside("put rule list", maxSourceBody, func(_ http.ResponseWriter, r *http.Request, body []byte) pageDecision {
		decision := decided(w.tryRuleList(r, body, false))
		if r.Context().Err() != nil {
			return nil
		}
		return decision
	})
}

func (w *web) tryRuleList(r *http.Request, body []byte, create bool) (Command, *Answer) {
	expected, refused := precondition(r)
	if refused != nil {
		return nil, refused
	}
	var cmd PutRuleList
	switch {
	case create && r.Header.Get("If-None-Match") != "*":
		return nil, webRefusal(http.StatusPreconditionRequired, "validation", RefusedNoRevision, "Send If-None-Match: * to create.")
	case create:
		cmd = PutRuleList{ID: newRuleListID()}
	case r.Header.Get("If-None-Match") != "":
		return nil, webRefusal(http.StatusPreconditionRequired, "validation", RefusedNoRevision, "Send If-Match to change a rule list.")
	default:
		cmd = PutRuleList{Expected: replaceable(r, expected), ID: domain.RuleListID(r.PathValue("id"))}
	}
	var dto RuleListInputDTO
	if refused := decode(body, &dto); refused != nil {
		return nil, refused
	}
	cmd.Name = dto.Name
	if strings.TrimSpace(dto.Name) == "" {
		return nil, invalid(RefusedNoName, "A rule list needs a name.")
	}
	switch o := dto.Origin; o.Kind {
	case "manual":
		if o.SourceID != nil || o.Pick != nil {
			return nil, invalid(RefusedMalformed, "Pasted text has no rule source.")
		}
		cmd.Manual = &RuleListManualInput{}
		if o.Text != nil {
			parsed, err := rulelist.Parse(*o.Text, true)
			if err != nil {
				return nil, entriesRefused(err)
			}
			cmd.Manual = &RuleListManualInput{Text: *o.Text, Parsed: &parsed}
		}
		return cmd, nil
	case "from":
		if o.Text != nil || o.SourceID == nil || o.Pick == nil {
			return nil, invalid(RefusedMalformed, "A picked list names its rule source and what it picks.")
		}
		pick, refused := o.Pick.admit()
		if refused != nil {
			return nil, refused
		}
		cmd.From = &RuleListFromInput{SourceID: *o.SourceID, Pick: pick}
	default:
		return nil, invalid(RefusedMalformed, "A rule list is pasted text or picked of a rule source.")
	}
	pub := w.app.published.Load()
	src, known := pub.ruleSources[cmd.From.SourceID]
	current, exists := pub.lists[cmd.ID]
	was, _ := current.pick()
	switch {
	case !known || exists && domain.IntentRevision(current.Revision) != cmd.Expected:
		return cmd, nil // The controller refuses it.
	case cmd.From.Pick.Kind() != domain.PickTags || src.Holds.Shape() != domain.ShapeBundle:
		return cmd, nil // No read: the controller refuses it, or it keeps what the list picks.
	case exists && was.Pick.Equal(cmd.From.Pick):
		return cmd, nil
	}
	children := slices.DeleteFunc(childrenOf(pub.lists, src.ID), func(l ruleListState) bool { return l.ID == cmd.ID })
	next := current
	next.ID, next.Origin = cmd.ID, domain.FromSource(domain.FromRuleSource{SourceID: cmd.From.SourceID, Pick: cmd.From.Pick})
	children = append(children, next)
	stored, err := w.app.Queries.state.secret(r.Context(), src.Location)
	if err != nil {
		log.Printf("put rule list: %v", err)
		return nil, unavailable()
	}
	ctx, cancel := context.WithTimeout(r.Context(), syncReadTimeout)
	defer cancel()
	read := w.app.readSource(ctx, sourceRequest(src, pub.fetchGens[src.ID], domain.NewSecret(stored), children, true))
	if r.Context().Err() != nil {
		return nil, nil
	}
	cmd.From.Read = &read
	return cmd, nil
}

// ifMatch is a delete's If-Match, 0 for none, which deletes whatever revision is stored. A delete
// creates nothing, so If-None-Match refuses it.
func ifMatch(r *http.Request) (domain.IntentRevision, *Answer) {
	if r.Header.Get("If-None-Match") != "" {
		return 0, webRefusal(http.StatusPreconditionRequired, "validation", RefusedNoRevision, "A delete takes If-Match, or no precondition.")
	}
	if r.Header.Get("If-Match") == "" {
		return 0, nil
	}
	expected, refused := precondition(r)
	return replaceable(r, expected), refused
}

func parseDeleteRuleSource(r *http.Request, _ []byte) (Command, *Answer) {
	expected, refused := ifMatch(r)
	if refused != nil {
		return nil, refused
	}
	return DeleteRuleSource{Expected: expected, ID: domain.RuleSourceID(r.PathValue("id"))}, nil
}

// parseDeleteRuleList reads ?sourceRevision, which deleting a source's last list needs.
func parseDeleteRuleList(r *http.Request, _ []byte) (Command, *Answer) {
	expected, refused := ifMatch(r)
	if refused != nil {
		return nil, refused
	}
	cmd := DeleteRuleList{Expected: expected, ID: domain.RuleListID(r.PathValue("id"))}
	if raw, given := r.URL.Query()["sourceRevision"]; given {
		n, err := strconv.ParseUint(strings.Join(raw, ""), 10, 64)
		if err != nil || len(raw) != 1 {
			return nil, webRefusal(http.StatusBadRequest, "validation", RefusedBadQuery, "sourceRevision is the rule source's revision.")
		}
		revision := domain.RuleSourceRevision(n)
		cmd.SourceRevision = &revision
	}
	return cmd, nil
}
