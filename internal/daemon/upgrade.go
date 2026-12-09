package daemon

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strings"
	"time"

	"sidegate/internal/catalogue"
	"sidegate/internal/domain"
	"sidegate/internal/rulelist"
)

// The earlier schemas this build upgrades: v0.1.0's (15), whose rule lists each held a URL of their own;
// the release of rule sources (16), whose groups, sources and All servers took a server picked by hand;
// and the release of split routes, rule sources and the rule lists picked of them (17).
const oldestUpgradableVersion, newestUpgradableVersion = 15, 17

// upgrade takes a file at an earlier schema, version, to stateSchemaVersion within tx, one step after
// another, and stamps the new version last, so a step that fails rolls back a file still at version.
func upgrade(ctx context.Context, tx *sql.Tx, version int, now time.Time) error {
	if version < 16 {
		if err := upgradeRuleSources(ctx, tx); err != nil {
			return err
		}
	}
	if version < 17 {
		if err := upgradeRetiredPreference(ctx, tx); err != nil {
			return err
		}
	}
	if err := upgradeToLists(ctx, tx, now); err != nil {
		return err
	}
	_, err := tx.ExecContext(ctx, fmt.Sprintf("PRAGMA user_version=%d", stateSchemaVersion))
	return err
}

// v17Source is a schema 17 rule source with its fetches, as the feed it becomes.
type v17Source struct{ listState }

// v17List is a schema 17 rule list with its snapshot and what was observed of it.
type v17List struct {
	id                string
	revision          uint64
	name, kind, text  string
	source, pick      string
	tags              []string
	bucket            domain.ProfileBucket
	slice             domain.Slice
	removed, hasState bool
}

// v17Exit is a schema 17 Exit, whose route arm was a split route's.
type v17Exit struct {
	exitWire
	Split domain.RouteID `json:"split,omitempty"`
}

func (e v17Exit) exit() domain.Exit {
	if e.Split != "" {
		w := e.exitWire
		w.Route = e.Split
		return w.exit()
	}
	return e.exitWire.exit()
}

type v17SplitRoute struct {
	Name    string  `json:"name"`
	Default v17Exit `json:"default"`
	Rules   []struct {
		ID   domain.RuleID `json:"id"`
		List string        `json:"list"`
		Exit v17Exit       `json:"exit"`
	} `json:"rules"`
}

type v17Intent struct {
	Name   string  `json:"name"`
	Exit   v17Exit `json:"exit"`
	Revert *struct {
		Exit v17Exit   `json:"exit"`
		At   time.Time `json:"at"`
	} `json:"revert"`
}

// v17Bucket is the cell each profile bucket is stored as from schema 18 on.
var v17Bucket = map[domain.ProfileBucket]string{}

func init() {
	for _, b := range domain.ProfileBuckets {
		v17Bucket[b] = b.Cell()
	}
}

// upgradeToLists takes a schema 17 file to stateSchemaVersion's tables within tx, keeping every route ID and rule
// ID, so what slots carry, owe and landed, and their owners, stay as they were:
//
//   - A rule source is a feed of the same ID, its URL's secret where it was. Its name is freed of every
//     other list's in ID order, so names a release shared never abort the upgrade.
//   - A pasted list is a list of its own ID. A single source's list is its source's whole slice, the
//     feed at the later of their two revisions.
//   - A profile's bucket list is its cell, frozen as missing upstream when the profile dropped it.
//   - A list of one tag is that tag's slice. A list of several that a rule matches is each of its tags,
//     every one seeded with the list's union and left unloaded, so its rule matches what it did, digest
//     and all, until the bundle's next read gives each tag its own entries. One no rule matches goes.
//     Every bundle's validators and last check go, so it is read at once, and its catalog filled.
//   - A split route is a route. Each rule refers to what its list was; a ref an earlier rule of the
//     route has already is dropped, as is a rule left with none, since the earlier rule took its traffic.
//   - A slot's Exit and timed return to a split route are to the route.
//   - A pasted source keeps each server of its text as an item of its own, and that text goes. A server
//     the text lists that no present server of the source is, and text that no longer parses, keep nothing,
//     and a present server no item is goes missing from now, as a paste that drops it would make it.
//   - Retired revisions carry over to the new keys, the larger of two, and the stored answers of every
//     request go, since what they answered is no longer what a replay would.
func upgradeToLists(ctx context.Context, tx *sql.Tx, now time.Time) error {
	sources, err := readV17Sources(ctx, tx)
	if err != nil {
		return err
	}
	lists, err := readV17Lists(ctx, tx)
	if err != nil {
		return err
	}
	splits := map[string]v17SplitRoute{}
	splitRevisions := map[string]uint64{}
	if err := scanAll(ctx, tx, `SELECT id, revision, body FROM split_routes`, func(r *sql.Rows) error {
		var id string
		var revision int64
		var body []byte
		if err := r.Scan(&id, &revision, &body); err != nil {
			return err
		}
		var sr v17SplitRoute
		if err := json.Unmarshal(body, &sr); err != nil {
			return fmt.Errorf("split route %s: %w", id, err)
		}
		splits[id], splitRevisions[id] = sr, uint64(revision)
		return nil
	}); err != nil {
		return err
	}
	retired := map[string]uint64{}
	if err := scanAll(ctx, tx, `SELECT id, revision FROM retired`, func(r *sql.Rows) error {
		var id string
		var revision int64
		err := r.Scan(&id, &revision)
		retired[id] = uint64(revision)
		return err
	}); err != nil {
		return err
	}

	matched := map[string]bool{}
	for _, sr := range splits {
		for _, rule := range sr.Rules {
			matched[rule.List] = true
		}
	}
	out := map[domain.MatchSourceID]listState{}
	all := map[domain.SliceRef]domain.Slice{}
	refsOf := map[string][]domain.SliceRef{}
	gone := map[string]uint64{}
	keep := func(key string, revision uint64) { gone[key] = max(gone[key], revision) }
	for _, id := range slices.Sorted(maps.Keys(sources)) {
		out[domain.MatchSourceID(id)] = sources[id].listState
	}
	for _, id := range slices.Sorted(maps.Keys(lists)) {
		l := lists[id]
		src, from := sources[l.source]
		sid := domain.MatchSourceID(l.source)
		switch {
		case l.kind == "manual":
			mid := domain.MatchSourceID(l.id)
			if _, taken := out[mid]; taken {
				return fmt.Errorf("pasted list %s has a rule source's id", l.id)
			}
			out[mid] = listState{MatchSource: domain.ManualSource(mid, domain.MatchSourceRevision(l.revision), l.name, l.text)}
			l.slice.UpdatedAt = now
			all[domain.SliceRef{Source: mid}] = l.slice
			refsOf[l.id] = []domain.SliceRef{{Source: mid}}
			continue
		case !from:
			return fmt.Errorf("rule list %s names rule source %s, which is gone", l.id, l.source)
		}
		keep(retiredListID(domain.MatchSourceID(l.id)), l.revision)
		switch l.pick {
		case "whole":
			feed := out[sid]
			feed.Revision = max(feed.Revision, domain.MatchSourceRevision(l.revision))
			out[sid] = feed
			ref := domain.SliceRef{Source: sid}
			all[ref], refsOf[l.id] = l.slice, []domain.SliceRef{ref}
		case "bucket":
			cell, ok := v17Bucket[l.bucket]
			if !ok {
				return fmt.Errorf("rule list %s picks bucket %q", l.id, l.bucket)
			}
			ref := domain.SliceRef{Source: sid, Slice: cell}
			if l.removed {
				l.slice.Failure = string(rulelist.FailMissingUpstream)
			}
			all[ref], refsOf[l.id] = l.slice, []domain.SliceRef{ref}
		case "tags":
			if len(l.tags) > 1 && !matched[l.id] {
				continue
			}
			seeded := l.slice
			if len(l.tags) > 1 {
				seeded.UpdatedAt, seeded.Failure = time.Time{}, ""
				feed := out[sid]
				feed.Fetch.ETag, feed.Fetch.LastModified, feed.Fetch.CheckedAt = "", "", time.Time{}
				out[sid] = feed
			}
			for _, tag := range l.tags {
				ref := domain.SliceRef{Source: sid, Slice: tag}
				if was, held := all[ref]; !held || !was.Loaded() && seeded.Loaded() {
					all[ref] = seeded
				}
				refsOf[l.id] = append(refsOf[l.id], ref)
			}
		default:
			return fmt.Errorf("rule list %s picks %q of %s", l.id, l.pick, src.ID)
		}
	}
	for id, l := range out {
		if l.holds() == domain.HoldsGeoDat {
			l.Fetch.ETag, l.Fetch.LastModified, l.Fetch.CheckedAt = "", "", time.Time{}
			out[id] = l
		}
	}
	taken := map[string]bool{}
	for _, id := range slices.Sorted(maps.Keys(out)) {
		l := out[id]
		l.Name = freeName(strings.TrimSpace(l.Name), taken)
		out[id] = l
	}

	routes := map[domain.RouteID]domain.Route{}
	dropped := map[domain.RouteID][]domain.RuleID{}
	routeNames := map[string]bool{}
	for _, id := range slices.Sorted(maps.Keys(splits)) {
		sr := splits[id]
		rid := domain.RouteID(id)
		seen := map[domain.SliceRef]bool{}
		var rules []domain.RouteRule
		for _, r := range sr.Rules {
			rule := domain.RouteRule{ID: r.ID, Exit: r.Exit.exit()}
			for _, ref := range refsOf[r.List] {
				if !seen[ref] {
					seen[ref] = true
					rule.Refs = append(rule.Refs, ref)
				}
			}
			if len(rule.Refs) == 0 {
				dropped[rid] = append(dropped[rid], r.ID)
				continue
			}
			rules = append(rules, rule)
		}
		route, err := domain.NewRoute(rid, domain.RouteRevision(splitRevisions[id]), freeName(strings.TrimSpace(sr.Name), routeNames), sr.Default.exit(), rules)
		if err != nil {
			return fmt.Errorf("split route %s: %w", id, err)
		}
		routes[rid] = route
	}

	if _, err := tx.ExecContext(ctx, listTables); err != nil {
		return err
	}
	var werr error
	exec := func(query string, args ...any) {
		if werr == nil {
			_, werr = tx.ExecContext(ctx, query, args...)
		}
	}
	commit := transaction{Slices: all}
	for _, id := range slices.Sorted(maps.Keys(out)) {
		commit.Lists = append(commit.Lists, out[id])
	}
	for _, id := range slices.Sorted(maps.Keys(routes)) {
		commit.Routes = append(commit.Routes, routes[id])
	}
	if err := writeLists(commit, exec); err != nil {
		return err
	}
	if werr != nil {
		return werr
	}
	if err := upgradeSlots(ctx, tx, dropped); err != nil {
		return err
	}
	if err := upgradeManualSources(ctx, tx, now); err != nil {
		return err
	}
	for key, revision := range retired {
		next := ""
		switch kind, id, _ := strings.Cut(key, "/"); kind {
		case "rule-source", "list":
			next = retiredListID(domain.MatchSourceID(id))
		case "split":
			next = retiredRoute(domain.RouteID(id))
		default:
			continue
		}
		keep(next, revision)
		exec(`DELETE FROM retired WHERE id=?`, key)
	}
	for _, key := range slices.Sorted(maps.Keys(gone)) {
		exec(`INSERT INTO retired VALUES(?,?) ON CONFLICT(id) DO UPDATE SET revision=max(revision, excluded.revision)`, key, int64(gone[key]))
	}
	exec(`DELETE FROM request_receipts`)
	for _, table := range []string{"rule_list_states", "rule_list_snapshots", "rule_lists", "rule_source_fetches", "rule_sources", "split_routes"} {
		exec(`DROP TABLE ` + table)
	}
	return werr
}

// upgradeSlots moves every slot's Exit and timed return from a split route to the route, and drops what
// each slot carried and owed of a rule the upgrade dropped from its route.
func upgradeSlots(ctx context.Context, tx *sql.Tx, dropped map[domain.RouteID][]domain.RuleID) error {
	bodies := map[string][]byte{}
	if err := scanAll(ctx, tx, `SELECT id, intent FROM slots`, func(r *sql.Rows) error {
		var id string
		var body []byte
		err := r.Scan(&id, &body)
		bodies[id] = body
		return err
	}); err != nil {
		return err
	}
	for _, id := range slices.Sorted(maps.Keys(bodies)) {
		var w v17Intent
		if err := json.Unmarshal(bodies[id], &w); err != nil {
			return fmt.Errorf("slot %s intent: %w", id, err)
		}
		if w.Exit.Split == "" && (w.Revert == nil || w.Revert.Exit.Split == "") {
			continue
		}
		var revert *domain.Revert
		if w.Revert != nil {
			revert = &domain.Revert{Exit: w.Revert.Exit.exit(), At: w.Revert.At}
		}
		intent, err := domain.NewIntent(w.Name, w.Exit.exit(), revert)
		if err != nil {
			return fmt.Errorf("slot %s intent: %w", id, err)
		}
		body, err := encodeIntent(intent)
		if err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `UPDATE slots SET intent=? WHERE id=?`, body, id); err != nil {
			return err
		}
		for _, rule := range dropped[w.Exit.Split] {
			for _, q := range []string{`DELETE FROM rule_routes WHERE slot=? AND rule=?`, `DELETE FROM rule_pending WHERE slot=? AND rule=?`} {
				if _, err := tx.ExecContext(ctx, q, id, string(rule)); err != nil {
					return err
				}
			}
			if _, err := tx.ExecContext(ctx, `DELETE FROM owners WHERE id=?`, domain.RuleOwner(domain.SlotID(id), rule).String()); err != nil {
				return err
			}
		}
	}
	return nil
}

func readV17Sources(ctx context.Context, tx *sql.Tx) (map[string]v17Source, error) {
	out := map[string]v17Source{}
	err := scanAll(ctx, tx, `SELECT r.id, r.revision, r.name, r.location, r.url_digest, r.refresh_seconds, r.paused, r.shape,
		r.bundle_kind, r.profile_meta, f.etag, f.last_modified, f.checked_at, f.updated_at, f.failures, f.failure, f.retry_after, f.outcome, f.missing_tags
		FROM rule_sources r LEFT JOIN rule_source_fetches f ON f.source_id=r.id`, func(r *sql.Rows) error {
		var id, name, location, shape string
		var revision, refresh int64
		var paused bool
		var digest, meta, missing []byte
		var kind, etag, lastModified, failure, outcome sql.NullString
		var checked, updated, retry, failures sql.NullInt64
		if err := r.Scan(&id, &revision, &name, &location, &digest, &refresh, &paused, &shape, &kind, &meta,
			&etag, &lastModified, &checked, &updated, &failures, &failure, &retry, &outcome, &missing); err != nil {
			return err
		}
		f := domain.ListFeed{Location: domain.SecretRef(location), RefreshEvery: time.Duration(refresh) * time.Second, Paused: paused}
		if len(digest) != len(f.URLDigest) {
			return fmt.Errorf("rule source %s: its URL digest is %d bytes", id, len(digest))
		}
		copy(f.URLDigest[:], digest)
		switch shape {
		case "single":
			f.Holds = domain.SingleHolds()
		case "bundle":
			f.Holds = domain.GeoDatHolds(domain.BundleKind(kind.String), nil)
		case "profile":
			var w profileMetaWire
			if err := json.Unmarshal(meta, &w); err != nil {
				return fmt.Errorf("rule source %s profile: %w", id, err)
			}
			f.Holds = domain.ProfileHeld(domain.ProfileHolds{Name: w.Name, Order: w.Order, Default: w.Default})
		default:
			return fmt.Errorf("rule source %s holds %q", id, shape)
		}
		l := listState{MatchSource: domain.FeedSource(domain.MatchSourceID(id), domain.MatchSourceRevision(revision), name, f), Fetch: domain.FeedFetch{Outcome: domain.OutcomeNever}}
		if outcome.Valid {
			tags, err := tagsOf(missing)
			if err != nil {
				return fmt.Errorf("rule source %s missing tags: %w", id, err)
			}
			outOutcome := domain.FetchOutcome(outcome.String)
			if outOutcome == "partial" {
				outOutcome = domain.OutcomeOK
			}
			worked := timeOfMs(updated)
			if outOutcome == domain.OutcomeOK || outOutcome == domain.OutcomeUnchanged {
				if c := timeOfMs(checked); !c.IsZero() {
					worked = c
				}
			}
			l.Fetch = domain.FeedFetch{ETag: etag.String, LastModified: lastModified.String, CheckedAt: timeOfMs(checked), WorkedAt: worked, UpdatedAt: timeOfMs(updated),
				Failures: uint32(failures.Int64), Failure: failure.String, RetryAfter: timeOfMs(retry), Outcome: outOutcome, MissingTags: tags}
		}
		out[id] = v17Source{listState: l}
		return nil
	})
	return out, err
}

func readV17Lists(ctx context.Context, tx *sql.Tx) (map[string]v17List, error) {
	out := map[string]v17List{}
	err := scanAll(ctx, tx, `SELECT l.id, l.revision, l.name, l.kind, l.manual_text, l.source_id, l.pick, l.tags, l.bucket,
		n.digest, n.domains, n.ips, n.skipped, st.updated_at, st.failure, st.removed_upstream
		FROM rule_lists l LEFT JOIN rule_list_snapshots n ON n.list_id=l.id LEFT JOIN rule_list_states st ON st.list_id=l.id`, func(r *sql.Rows) error {
		var l v17List
		var revision int64
		var text, source, pick, bucket, digest, failure sql.NullString
		var tags, domains, ips []byte
		var skipped, updated sql.NullInt64
		var removed sql.NullBool
		if err := r.Scan(&l.id, &revision, &l.name, &l.kind, &text, &source, &pick, &tags, &bucket, &digest, &domains, &ips, &skipped,
			&updated, &failure, &removed); err != nil {
			return err
		}
		picked, err := tagsOf(tags)
		if err != nil {
			return fmt.Errorf("rule list %s tags: %w", l.id, err)
		}
		l.revision, l.text, l.source, l.pick, l.tags, l.bucket = uint64(revision), text.String, source.String, pick.String, picked, domain.ProfileBucket(bucket.String)
		l.slice = domain.Slice{Entries: domain.EntrySet{Digest: digest.String, Domains: linesOf(domains), IPs: linesOf(ips), Skipped: int(skipped.Int64)},
			UpdatedAt: timeOfMs(updated), Failure: failure.String}
		l.removed = removed.Bool
		if l.slice.Entries.Digest == "" {
			return fmt.Errorf("rule list %s has no entries", l.id)
		}
		out[l.id] = l
		return nil
	})
	return out, err
}

// v17Manual is a schema 17 pasted source's origin: the whole text as one secret.
type v17Manual struct {
	Manual *struct{ Text domain.SecretRef } `json:"manual"`
}

// upgradeManualSources gives every pasted source an item of each present server its stored text lists,
// in the text's order, each with its own text as a secret, and erases the whole text. Every present
// server of the source that no item is goes missing at now, so each present one has its text.
func upgradeManualSources(ctx context.Context, tx *sql.Tx, now time.Time) error {
	bodies := map[string][]byte{}
	if err := scanAll(ctx, tx, `SELECT id, body FROM sources`, func(r *sql.Rows) error {
		var id string
		var body []byte
		err := r.Scan(&id, &body)
		bodies[id] = body
		return err
	}); err != nil {
		return err
	}
	erased := false
	for _, id := range slices.Sorted(maps.Keys(bodies)) {
		var old v17Manual
		if err := json.Unmarshal(bodies[id], &old); err != nil {
			return fmt.Errorf("source %s: %w", id, err)
		}
		if old.Manual == nil {
			continue
		}
		source, err := decodeSource(domain.SourceID(id), bodies[id])
		if err != nil {
			return fmt.Errorf("source %s: %w", id, err)
		}
		var text string
		if ref := old.Manual.Text; ref != "" {
			if err := tx.QueryRowContext(ctx, `SELECT value FROM secrets WHERE ref=?`, string(ref)).Scan(&text); err != nil && !errors.Is(err, sql.ErrNoRows) {
				return err
			}
			if _, err := tx.ExecContext(ctx, `DELETE FROM secrets WHERE ref=?`, string(ref)); err != nil {
				return err
			}
			erased = true
		}
		items, secrets, unlisted, err := v17Items(ctx, tx, source.ID, text, now)
		if err != nil {
			return err
		}
		source.Origin = domain.ManualOrigin(domain.Manual{Items: items})
		for _, ref := range slices.Sorted(maps.Keys(secrets)) {
			if _, err := tx.ExecContext(ctx, `INSERT INTO secrets VALUES(?,?) ON CONFLICT(ref) DO UPDATE SET value=excluded.value`, string(ref), secrets[ref].Reveal()); err != nil {
				return err
			}
		}
		for _, l := range unlisted {
			body, err := encodeLineage(l)
			if err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, `UPDATE lineages SET presence=?, body=? WHERE id=?`, int(l.Presence), body, string(l.ID)); err != nil {
				return err
			}
		}
		body, err := encodeSource(source)
		if err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `UPDATE sources SET body=? WHERE id=?`, body, id); err != nil {
			return err
		}
	}
	if erased {
		_, err := tx.ExecContext(ctx, `INSERT INTO meta VALUES(?,1) ON CONFLICT(key) DO UPDATE SET value=1`, eraseOwedKey)
		return err
	}
	return nil
}

// v17Items are the items of a pasted source's text: each server it lists that reconciles to a present
// server of the source, and the texts they keep. Unlisted are the source's present servers no item is,
// missing from now.
func v17Items(ctx context.Context, tx *sql.Tx, source domain.SourceID, text string, now time.Time) (
	items []domain.ManualItem, secrets map[domain.SecretRef]domain.Secret, unlisted []domain.Lineage, err error) {
	secrets = map[domain.SecretRef]domain.Secret{}
	var lineages []domain.Lineage
	if err := scanAll(ctx, tx, `SELECT id, body FROM lineages WHERE source=? ORDER BY id`, func(r *sql.Rows) error {
		var id string
		var body []byte
		if err := r.Scan(&id, &body); err != nil {
			return err
		}
		l, err := decodeLineage(domain.LineageID(id), source, body)
		lineages = append(lineages, l)
		return err
	}, source); err != nil {
		return nil, nil, nil, err
	}
	itemed := map[domain.LineageID]bool{}
	if doc, err := catalogue.ParsePasted(text, catalogue.Limits{}); err == nil {
		present := map[domain.LineageID]bool{}
		for _, l := range lineages {
			present[l.ID] = l.Presence == domain.Present
		}
		rec := catalogue.Reconcile(lineages, doc, source, 0, 0, now, lineageGrace)
		for j, e := range doc.Entries() {
			if id := rec.Entries[j]; present[id] {
				items, itemed[id] = append(items, manualItem(source, id, e.Raw, secrets)), true
			}
		}
	}
	for _, l := range lineages {
		if missed, ok := l.Unlisted(now, lineageGrace); ok && !itemed[l.ID] {
			unlisted = append(unlisted, missed)
		}
	}
	return items, secrets, unlisted, nil
}
