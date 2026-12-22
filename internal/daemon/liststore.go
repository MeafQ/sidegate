package daemon

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"time"

	"sidegate/internal/domain"
	"sidegate/internal/rulelist"
)

// listTables hold the routes, the lists their rules refer to, a feed's fetches, and every slice of a
// list stored: a list's whole, a bundle's tag a rule loaded, a profile's cell. Every feed's URL is a
// secret of its own.
const listTables = `
CREATE TABLE routes(id TEXT PRIMARY KEY, revision INTEGER NOT NULL, name_key TEXT NOT NULL UNIQUE, body BLOB NOT NULL) WITHOUT ROWID;
CREATE TABLE match_sources(id TEXT PRIMARY KEY, revision INTEGER NOT NULL, name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE,
	kind TEXT NOT NULL CHECK(kind IN ('manual','feed')), manual_text TEXT,
	location TEXT UNIQUE REFERENCES secrets(ref) DEFERRABLE INITIALLY DEFERRED,
	url_digest BLOB UNIQUE CHECK(url_digest IS NULL OR (typeof(url_digest)='blob' AND length(url_digest)=32)),
	refresh_seconds INTEGER, paused INTEGER, holds TEXT CHECK(holds IS NULL OR holds IN ('single','geodat','profile')),
	bundle_kind TEXT CHECK(bundle_kind IS NULL OR bundle_kind IN ('geosite','geoip')), catalog BLOB, profile_meta BLOB,
	CHECK((kind='manual') = (manual_text IS NOT NULL)),
	CHECK((kind='feed') = (location IS NOT NULL AND url_digest IS NOT NULL AND refresh_seconds IS NOT NULL AND paused IS NOT NULL AND holds IS NOT NULL)),
	CHECK((holds IS 'geodat') = (bundle_kind IS NOT NULL)), CHECK((holds IS 'profile') = (profile_meta IS NOT NULL))) WITHOUT ROWID;
CREATE TABLE match_source_fetches(source_id TEXT PRIMARY KEY REFERENCES match_sources(id) ON DELETE CASCADE, etag TEXT NOT NULL,
	last_modified TEXT NOT NULL, checked_at INTEGER, worked_at INTEGER, updated_at INTEGER, failures INTEGER NOT NULL, failure TEXT NOT NULL,
	retry_after INTEGER, outcome TEXT NOT NULL CHECK(outcome IN ('never','ok','unchanged','failed')), missing_tags BLOB) WITHOUT ROWID;
CREATE TABLE match_slices(source_id TEXT NOT NULL REFERENCES match_sources(id) ON DELETE CASCADE, slice TEXT NOT NULL, digest TEXT NOT NULL,
	domains BLOB, ips BLOB, skipped_invalid INTEGER NOT NULL, updated_at INTEGER, failure TEXT NOT NULL, skipped_ipv6 INTEGER NOT NULL DEFAULT 0,
	skipped_pattern INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(source_id, slice)) WITHOUT ROWID;
`

// profileMetaWire is a profile's last accepted metadata.
type profileMetaWire struct {
	Name    string                  `json:"name"`
	Order   [3]domain.ProfileAction `json:"order"`
	Default domain.ProfileAction    `json:"default"`
}

// catalogWire is one tag of a bundle's catalog.
type catalogWire struct {
	Name    string `json:"n"`
	Domains int    `json:"d,omitempty"`
	IPs     int    `json:"i,omitempty"`
	Invalid int    `json:"s,omitempty"` // Every skipped one, as schema 28 and older counted them.
	IPv6    int    `json:"6,omitempty"`
	Pattern int    `json:"p,omitempty"`
}

func msOrNull(t time.Time) any {
	if t.IsZero() {
		return nil
	}
	return t.UnixMilli()
}

func timeOfMs(v sql.NullInt64) time.Time {
	if !v.Valid {
		return time.Time{}
	}
	return time.UnixMilli(v.Int64).UTC()
}

// tagsColumn is a sorted tag list as stored, NULL for none.
func tagsColumn(tags []string) (any, error) {
	if len(tags) == 0 {
		return nil, nil
	}
	return json.Marshal(tags)
}

func tagsOf(data []byte) ([]string, error) {
	if data == nil {
		return nil, nil
	}
	var tags []string
	err := json.Unmarshal(data, &tags)
	return tags, err
}

func scanList(r *sql.Rows) (listState, error) {
	var id, name, kind string
	var revision int64
	var text, location, holds, bundle, etag, lastModified, failure, outcome sql.NullString
	var refresh, checked, worked, updated, retry, failures sql.NullInt64
	var paused sql.NullBool
	var digest, catalog, meta, missing []byte
	if err := r.Scan(&id, &revision, &name, &kind, &text, &location, &digest, &refresh, &paused, &holds, &bundle, &catalog, &meta,
		&etag, &lastModified, &checked, &worked, &updated, &failures, &failure, &retry, &outcome, &missing); err != nil {
		return listState{}, err
	}
	if kind == "manual" {
		return listState{MatchSource: domain.ManualSource(domain.MatchSourceID(id), domain.MatchSourceRevision(revision), name, text.String)}, nil
	}
	f := domain.ListFeed{Location: domain.SecretRef(location.String), RefreshEvery: time.Duration(refresh.Int64) * time.Second, Paused: paused.Bool}
	if len(digest) != len(f.URLDigest) {
		return listState{}, fmt.Errorf("list %s: its URL digest is %d bytes", id, len(digest))
	}
	copy(f.URLDigest[:], digest)
	switch domain.HoldsKind(holds.String) {
	case domain.HoldsSingle:
		f.Holds = domain.SingleHolds()
	case domain.HoldsGeoDat:
		var wire []catalogWire
		if catalog != nil {
			if err := json.Unmarshal(catalog, &wire); err != nil {
				return listState{}, fmt.Errorf("list %s catalog: %w", id, err)
			}
		}
		tags := make([]domain.TagInfo, 0, len(wire))
		for _, t := range wire {
			tags = append(tags, domain.TagInfo{Name: t.Name, Domains: t.Domains, IPs: t.IPs, Skipped: domain.Skipped{IPv6: t.IPv6, Pattern: t.Pattern, Invalid: t.Invalid}})
		}
		f.Holds = domain.GeoDatHolds(domain.BundleKind(bundle.String), tags)
	case domain.HoldsProfile:
		var w profileMetaWire
		if err := json.Unmarshal(meta, &w); err != nil {
			return listState{}, fmt.Errorf("list %s profile: %w", id, err)
		}
		f.Holds = domain.ProfileHeld(domain.ProfileHolds{Name: w.Name, Order: w.Order, Default: w.Default})
	}
	l := listState{MatchSource: domain.FeedSource(domain.MatchSourceID(id), domain.MatchSourceRevision(revision), name, f), Fetch: domain.FeedFetch{Outcome: domain.OutcomeNever}}
	if outcome.Valid {
		tags, err := tagsOf(missing)
		if err != nil {
			return l, fmt.Errorf("list %s missing tags: %w", id, err)
		}
		l.Fetch = domain.FeedFetch{ETag: etag.String, LastModified: lastModified.String, CheckedAt: timeOfMs(checked), WorkedAt: timeOfMs(worked), UpdatedAt: timeOfMs(updated),
			Failures: uint32(failures.Int64), Failure: failure.String, RetryAfter: timeOfMs(retry), Outcome: domain.FetchOutcome(outcome.String), MissingTags: tags}
	}
	return l, nil
}

// loadLists reads each list with its fetches, and each slice.
func (s *store) loadLists(ctx context.Context, state *durableState) error {
	if err := scanAll(ctx, s.writer, `SELECT m.id, m.revision, m.name, m.kind, m.manual_text, m.location, m.url_digest, m.refresh_seconds, m.paused,
		m.holds, m.bundle_kind, m.catalog, m.profile_meta, f.etag, f.last_modified, f.checked_at, f.worked_at, f.updated_at, f.failures, f.failure, f.retry_after,
		f.outcome, f.missing_tags FROM match_sources m LEFT JOIN match_source_fetches f ON f.source_id=m.id`, func(r *sql.Rows) error {
		l, err := scanList(r)
		state.lists[l.ID] = l
		return err
	}); err != nil {
		return err
	}
	return scanAll(ctx, s.writer, `SELECT source_id, slice, digest, domains, ips, skipped_ipv6, skipped_pattern, skipped_invalid, updated_at, failure FROM match_slices`, func(r *sql.Rows) error {
		var source, slice, digest, failure string
		var domains, ips []byte
		var skipped domain.Skipped
		var updated sql.NullInt64
		if err := r.Scan(&source, &slice, &digest, &domains, &ips, &skipped.IPv6, &skipped.Pattern, &skipped.Invalid, &updated, &failure); err != nil {
			return err
		}
		state.slices[domain.SliceRef{Source: domain.MatchSourceID(source), Slice: slice}] = domain.Slice{
			Entries:   domain.EntrySet{Digest: digest, Domains: linesOf(domains), IPs: linesOf(ips), Skipped: skipped},
			UpdatedAt: timeOfMs(updated), Failure: failure}
		return nil
	})
}

// writeLists lands a commit's routes, lists and slices. A route or list deleted goes before any is
// written, so a name it frees is free for one made beside it; a list's slices go with it.
func writeLists(tx transaction, exec func(string, ...any)) error {
	for _, id := range tx.DeletedRoutes {
		exec(`DELETE FROM routes WHERE id=?`, string(id))
	}
	for _, id := range tx.DeletedLists {
		exec(`DELETE FROM match_sources WHERE id=?`, string(id))
	}
	for _, route := range tx.Routes {
		body, err := encodeRouteRow(route)
		if err != nil {
			return err
		}
		exec(`INSERT INTO routes VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision, name_key=excluded.name_key, body=excluded.body`,
			string(route.ID), int64(route.Revision), nameKey(route.Name), body)
	}
	for _, l := range tx.Lists {
		if err := writeList(l, exec); err != nil {
			return err
		}
	}
	for _, ref := range tx.DeletedSlices {
		exec(`DELETE FROM match_slices WHERE source_id=? AND slice=?`, string(ref.Source), ref.Slice)
	}
	for _, ref := range slices.SortedFunc(maps.Keys(tx.Slices), compareSliceRefs) {
		writeSlice(ref, tx.Slices[ref], exec)
	}
	return nil
}

func writeSlice(ref domain.SliceRef, s domain.Slice, exec func(string, ...any)) {
	n := s.Entries
	exec(`INSERT INTO match_slices(source_id, slice, digest, domains, ips, skipped_ipv6, skipped_pattern, skipped_invalid, updated_at, failure)
		VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(source_id, slice) DO UPDATE SET digest=excluded.digest, domains=excluded.domains, ips=excluded.ips,
		skipped_ipv6=excluded.skipped_ipv6, skipped_pattern=excluded.skipped_pattern, skipped_invalid=excluded.skipped_invalid,
		updated_at=excluded.updated_at, failure=excluded.failure`,
		string(ref.Source), ref.Slice, n.Digest, lines(n.Domains), lines(n.IPs), n.Skipped.IPv6, n.Skipped.Pattern, n.Skipped.Invalid, msOrNull(s.UpdatedAt), s.Failure)
}

func writeList(l listState, exec func(string, ...any)) error {
	text, manual := l.Text()
	if manual {
		exec(`INSERT INTO match_sources(id, revision, name, name_key, kind, manual_text) VALUES(?,?,?,?,'manual',?) ON CONFLICT(id) DO UPDATE SET
			revision=excluded.revision, name=excluded.name, name_key=excluded.name_key, manual_text=excluded.manual_text`,
			string(l.ID), int64(l.Revision), l.Name, nameKey(l.Name), text)
		return nil
	}
	f, _ := l.Feed()
	var bundle, catalog, meta any
	if kind, tags, ok := f.Holds.GeoDat(); ok {
		wire := make([]catalogWire, 0, len(tags))
		for _, t := range tags {
			wire = append(wire, catalogWire{Name: t.Name, Domains: t.Domains, IPs: t.IPs, IPv6: t.Skipped.IPv6, Pattern: t.Skipped.Pattern, Invalid: t.Skipped.Invalid})
		}
		body, err := json.Marshal(wire)
		if err != nil {
			return err
		}
		bundle, catalog = string(kind), body
	}
	if p, ok := f.Holds.Profile(); ok {
		body, err := json.Marshal(profileMetaWire{Name: p.Name, Order: p.Order, Default: p.Default})
		if err != nil {
			return err
		}
		meta = body
	}
	exec(`INSERT INTO match_sources VALUES(?,?,?,?,'feed',NULL,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,
		name=excluded.name, name_key=excluded.name_key, location=excluded.location, url_digest=excluded.url_digest, refresh_seconds=excluded.refresh_seconds,
		paused=excluded.paused, holds=excluded.holds, bundle_kind=excluded.bundle_kind, catalog=excluded.catalog, profile_meta=excluded.profile_meta`,
		string(l.ID), int64(l.Revision), l.Name, nameKey(l.Name), string(f.Location), f.URLDigest[:], int64(f.RefreshEvery/time.Second), boolInt(f.Paused),
		string(f.Holds.Kind()), bundle, catalog, meta)
	ft := l.Fetch
	missing, err := tagsColumn(ft.MissingTags)
	if err != nil {
		return err
	}
	outcome := ft.Outcome
	if outcome == "" {
		outcome = domain.OutcomeNever
	}
	exec(`INSERT INTO match_source_fetches VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(source_id) DO UPDATE SET etag=excluded.etag,
		last_modified=excluded.last_modified, checked_at=excluded.checked_at, worked_at=excluded.worked_at, updated_at=excluded.updated_at, failures=excluded.failures,
		failure=excluded.failure, retry_after=excluded.retry_after, outcome=excluded.outcome, missing_tags=excluded.missing_tags`,
		string(l.ID), ft.ETag, ft.LastModified, msOrNull(ft.CheckedAt), msOrNull(ft.WorkedAt), msOrNull(ft.UpdatedAt), int64(ft.Failures), ft.Failure, msOrNull(ft.RetryAfter), string(outcome), missing)
	return nil
}

// routeWire is a route's body. ID and revision are columns.
type routeWire struct {
	Name    string          `json:"name"`
	Default exitWire        `json:"default"`
	Rules   []routeRuleWire `json:"rules,omitempty"`
}

type routeRuleWire struct {
	ID     domain.RuleID  `json:"id"`
	Inline []string       `json:"inline,omitempty"`
	Refs   []sliceRefWire `json:"refs,omitempty"`
	Exit   exitWire       `json:"exit"`
}

type sliceRefWire struct {
	Source domain.MatchSourceID `json:"source"`
	Slice  string               `json:"slice,omitempty"`
}

func encodeRouteRow(route domain.Route) ([]byte, error) {
	w := routeWire{Name: route.Name, Default: exitToWire(route.Default)}
	for _, r := range route.Rules {
		rule := routeRuleWire{ID: r.ID, Inline: r.Inline, Exit: exitToWire(r.Exit)}
		for _, ref := range r.Refs {
			rule.Refs = append(rule.Refs, sliceRefWire{Source: ref.Source, Slice: ref.Slice})
		}
		w.Rules = append(w.Rules, rule)
	}
	return json.Marshal(w)
}

// decodeRouteRow reads a route's body, whose entries are each in the core's syntax.
func decodeRouteRow(id domain.RouteID, revision domain.RouteRevision, data []byte) (domain.Route, error) {
	var w routeWire
	if err := json.Unmarshal(data, &w); err != nil {
		return domain.Route{}, err
	}
	rules := make([]domain.RouteRule, 0, len(w.Rules))
	for _, r := range w.Rules {
		rule := domain.RouteRule{ID: r.ID, Inline: r.Inline, Exit: r.Exit.exit()}
		for _, e := range r.Inline {
			if !rulelist.Canonical(e) {
				return domain.Route{}, fmt.Errorf("rule %s holds %q, which is no entry", r.ID, e)
			}
		}
		for _, ref := range r.Refs {
			rule.Refs = append(rule.Refs, domain.SliceRef{Source: ref.Source, Slice: ref.Slice})
		}
		rules = append(rules, rule)
	}
	return domain.NewRoute(id, revision, w.Name, w.Default.exit(), rules)
}
