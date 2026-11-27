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

	"sidegate/internal/domain"
)

// upgradableVersion is the one earlier schema this build upgrades: the release whose rule lists each
// held a URL of their own. Its rule lists are retired, not carried over, so the upgrade refuses a file
// whose split routes still match one.
const upgradableVersion = 15

// v15RuleTables are the rule tables a schema 15 file holds, or a file of the release before rules
// lacks, so the upgrade reads both alike.
const v15RuleTables = `
CREATE TABLE IF NOT EXISTS rule_lists(id TEXT PRIMARY KEY, revision INTEGER NOT NULL, body BLOB NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS rule_list_fetch(list TEXT PRIMARY KEY, body BLOB NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS rule_list_entries(list TEXT PRIMARY KEY, digest TEXT NOT NULL, domains BLOB NOT NULL, ips BLOB NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS split_routes(id TEXT PRIMARY KEY, revision INTEGER NOT NULL, body BLOB NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS slot_rules(slot TEXT NOT NULL, pos INTEGER NOT NULL, id TEXT NOT NULL, list TEXT NOT NULL, exit BLOB NOT NULL,
	PRIMARY KEY(slot, id)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS rule_routes(slot TEXT NOT NULL, rule TEXT NOT NULL, carries BLOB NOT NULL, PRIMARY KEY(slot, rule)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS rule_pending(slot TEXT NOT NULL, rule TEXT NOT NULL, event TEXT NOT NULL, PRIMARY KEY(slot, rule)) WITHOUT ROWID;
`

// upgradeRuleSources takes a schema 15 file to stateSchemaVersion within tx. Every row but the old rule
// lists' stays as it was. A split route or a legacy slot rule that still matches an old list, or a
// split route that doesn't decode, refuses the upgrade, naming each, and the file is left as it was.
// Otherwise each old list's ID is retired at its last revision, the URLs only the old lists held are
// forgotten and their erase is owed, and the rule tables are made anew.
func upgradeRuleSources(ctx context.Context, tx *sql.Tx) error {
	if _, err := tx.ExecContext(ctx, v15RuleTables); err != nil {
		return err
	}
	var ruled bool
	if err := tx.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM pragma_table_info('landings') WHERE name='rule')`).Scan(&ruled); err != nil {
		return err
	}
	if !ruled {
		if _, err := tx.ExecContext(ctx, `ALTER TABLE landings ADD COLUMN rule TEXT NOT NULL DEFAULT ''`); err != nil {
			return err
		}
	}
	var blockers []string
	if err := scanAll(ctx, tx, `SELECT id, revision, body FROM split_routes ORDER BY id`, func(r *sql.Rows) error {
		var id string
		var revision int64
		var body []byte
		if err := r.Scan(&id, &revision, &body); err != nil {
			return err
		}
		route, err := decodeSplitRoute(domain.SplitRouteID(id), domain.SplitRouteRevision(revision), body)
		if err != nil {
			blockers = append(blockers, fmt.Sprintf("split route %s doesn't decode (%v)", id, err))
			return nil
		}
		for _, rule := range route.Rules {
			blockers = append(blockers, fmt.Sprintf("split route %s rule %s matches rule list %s", id, rule.ID, rule.List))
		}
		return nil
	}); err != nil {
		return err
	}
	if err := scanAll(ctx, tx, `SELECT slot, id, list FROM slot_rules ORDER BY slot, pos`, func(r *sql.Rows) error {
		var slot, id, list string
		if err := r.Scan(&slot, &id, &list); err != nil {
			return err
		}
		blockers = append(blockers, fmt.Sprintf("slot %s rule %s matches rule list %s", slot, id, list))
		return nil
	}); err != nil {
		return err
	}
	if len(blockers) > 0 {
		return fmt.Errorf("upgrading to schema %d: rule lists are now picked of rule sources, and the old lists aren't carried over, but %s. "+
			"Remove those rules with the release that made them, then start this one again", stateSchemaVersion, strings.Join(blockers, "; "))
	}
	retired, owned := map[string]int64{}, []string{}
	if err := scanAll(ctx, tx, `SELECT id, revision, body FROM rule_lists`, func(r *sql.Rows) error {
		var id string
		var revision int64
		var body []byte
		if err := r.Scan(&id, &revision, &body); err != nil {
			return err
		}
		retired[retiredList(domain.RuleListID(id))] = revision
		var w struct {
			Remote *struct{ Location string } `json:"remote"`
		}
		if json.Unmarshal(body, &w) == nil && w.Remote != nil && strings.HasPrefix(w.Remote.Location, "list/"+id+"/") {
			owned = append(owned, w.Remote.Location)
		}
		return nil
	}); err != nil {
		return err
	}
	for _, key := range slices.Sorted(maps.Keys(retired)) {
		if _, err := tx.ExecContext(ctx, `INSERT INTO retired VALUES(?,?) ON CONFLICT(id) DO UPDATE SET revision=max(revision, excluded.revision)`, key, retired[key]); err != nil {
			return err
		}
	}
	for _, ref := range owned {
		if _, err := tx.ExecContext(ctx, `DELETE FROM secrets WHERE ref=?`, ref); err != nil {
			return err
		}
	}
	if len(owned) > 0 {
		if _, err := tx.ExecContext(ctx, `INSERT INTO meta VALUES(?,1) ON CONFLICT(key) DO UPDATE SET value=1`, eraseOwedKey); err != nil {
			return err
		}
	}
	for _, table := range []string{"rule_list_fetch", "rule_list_entries", "rule_lists", "slot_rules"} {
		if _, err := tx.ExecContext(ctx, `DROP TABLE `+table); err != nil {
			return err
		}
	}
	_, err := tx.ExecContext(ctx, landingsRuleIndex+ruleSourceTables+fmt.Sprintf("PRAGMA user_version=%d;", stateSchemaVersion))
	return err
}

// profileMetaWire is a profile source's last accepted metadata.
type profileMetaWire struct {
	Name    string                  `json:"name"`
	Order   [3]domain.ProfileAction `json:"order"`
	Default domain.ProfileAction    `json:"default"`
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

func scanRuleSource(r *sql.Rows) (ruleSourceState, error) {
	var id, name, location, shape string
	var revision, refresh int64
	var paused bool
	var digest, meta, missing []byte
	var kind, etag, lastModified, failure, outcome sql.NullString
	var checked, updated, retry, failures sql.NullInt64
	if err := r.Scan(&id, &revision, &name, &location, &digest, &refresh, &paused, &shape, &kind, &meta,
		&etag, &lastModified, &checked, &updated, &failures, &failure, &retry, &outcome, &missing); err != nil {
		return ruleSourceState{}, err
	}
	src := ruleSourceState{RuleSource: domain.RuleSource{ID: domain.RuleSourceID(id), Revision: domain.RuleSourceRevision(revision), Name: name,
		Location: domain.SecretRef(location), RefreshEvery: time.Duration(refresh) * time.Second, Paused: paused}}
	if len(digest) != len(src.URLDigest) {
		return src, fmt.Errorf("rule source %s: its URL digest is %d bytes", id, len(digest))
	}
	copy(src.URLDigest[:], digest)
	switch domain.SourceShape(shape) {
	case domain.ShapeSingle:
		src.Holds = domain.SingleHolds()
	case domain.ShapeBundle:
		src.Holds = domain.BundleHolds(domain.BundleKind(kind.String))
	case domain.ShapeProfile:
		var w profileMetaWire
		if err := json.Unmarshal(meta, &w); err != nil {
			return src, fmt.Errorf("rule source %s profile: %w", id, err)
		}
		src.Holds = domain.ProfileHeld(domain.ProfileHolds{Name: w.Name, Order: w.Order, Default: w.Default})
	}
	src.Fetch = domain.RuleSourceFetchState{Outcome: domain.OutcomeNever}
	if outcome.Valid {
		tags, err := tagsOf(missing)
		if err != nil {
			return src, fmt.Errorf("rule source %s missing tags: %w", id, err)
		}
		src.Fetch = domain.RuleSourceFetchState{ETag: etag.String, LastModified: lastModified.String, CheckedAt: timeOfMs(checked), UpdatedAt: timeOfMs(updated),
			Failures: uint32(failures.Int64), Failure: failure.String, RetryAfter: timeOfMs(retry), Outcome: domain.FetchOutcome(outcome.String), MissingTags: tags}
	}
	return src, nil
}

func scanRuleList(r *sql.Rows) (ruleListState, error) {
	var id, name, kind string
	var revision int64
	var autoNamed bool
	var text, sourceID, pick, bucket, digest, stateID, failure sql.NullString
	var tags, domains, ips, missing []byte
	var skipped, updated, added sql.NullInt64
	var removed sql.NullBool
	if err := r.Scan(&id, &revision, &name, &autoNamed, &kind, &text, &sourceID, &pick, &tags, &bucket, &digest, &domains, &ips, &skipped,
		&stateID, &updated, &added, &failure, &missing, &removed); err != nil {
		return ruleListState{}, err
	}
	l := ruleListState{RuleList: domain.RuleList{ID: domain.RuleListID(id), Revision: domain.RuleListRevision(revision), Name: name, AutoNamed: autoNamed},
		Snapshot: domain.RuleListSnapshot{Digest: digest.String, Domains: linesOf(domains), IPs: linesOf(ips), Skipped: int(skipped.Int64)}}
	switch kind {
	case "manual":
		l.Origin = domain.ManualRuleList(domain.RuleListManual{Text: text.String})
	case "from":
		var p domain.RuleListPick
		switch domain.PickKind(pick.String) {
		case domain.PickWhole:
			p = domain.WholePick()
		case domain.PickBucket:
			p = domain.BucketPick(domain.ProfileBucket(bucket.String))
		case domain.PickTags:
			picked, err := tagsOf(tags)
			if err != nil {
				return l, fmt.Errorf("rule list %s tags: %w", id, err)
			}
			if p, err = domain.TagsPick(picked); err != nil {
				return l, fmt.Errorf("rule list %s: %w", id, err)
			}
		}
		l.Origin = domain.FromSource(domain.FromRuleSource{SourceID: domain.RuleSourceID(sourceID.String), Pick: p})
		if !stateID.Valid {
			return l, fmt.Errorf("rule list %s has no state", id)
		}
		tags, err := tagsOf(missing)
		if err != nil {
			return l, fmt.Errorf("rule list %s missing tags: %w", id, err)
		}
		l.State = &domain.RuleListState{UpdatedAt: timeOfMs(updated), AddedAt: timeOfMs(added), Failure: failure.String, MissingTags: tags, RemovedUpstream: removed.Bool}
	default:
		return l, errors.New("rule list " + id + " is of no kind")
	}
	return l, nil
}

// writeRuleSources lands a commit's rule sources and lists. A list deleted goes before any is written,
// so a name it frees is free for one made beside it; a source deleted goes last, its lists with it.
func writeRuleSources(tx transaction, exec func(string, ...any)) error {
	for _, src := range tx.RuleSources {
		var kind, meta any
		if k, ok := src.Holds.Bundle(); ok {
			kind = string(k)
		}
		if p, ok := src.Holds.Profile(); ok {
			body, err := json.Marshal(profileMetaWire{Name: p.Name, Order: p.Order, Default: p.Default})
			if err != nil {
				return err
			}
			meta = body
		}
		exec(`INSERT INTO rule_sources VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision, name=excluded.name,
			location=excluded.location, url_digest=excluded.url_digest, refresh_seconds=excluded.refresh_seconds, paused=excluded.paused,
			shape=excluded.shape, bundle_kind=excluded.bundle_kind, profile_meta=excluded.profile_meta`,
			string(src.ID), int64(src.Revision), src.Name, string(src.Location), src.URLDigest[:], int64(src.RefreshEvery/time.Second), boolInt(src.Paused),
			string(src.Holds.Shape()), kind, meta)
		f := src.Fetch
		missing, err := tagsColumn(f.MissingTags)
		if err != nil {
			return err
		}
		outcome := f.Outcome
		if outcome == "" {
			outcome = domain.OutcomeNever
		}
		exec(`INSERT INTO rule_source_fetches VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(source_id) DO UPDATE SET etag=excluded.etag,
			last_modified=excluded.last_modified, checked_at=excluded.checked_at, updated_at=excluded.updated_at, failures=excluded.failures,
			failure=excluded.failure, retry_after=excluded.retry_after, outcome=excluded.outcome, missing_tags=excluded.missing_tags`,
			string(src.ID), f.ETag, f.LastModified, msOrNull(f.CheckedAt), msOrNull(f.UpdatedAt), int64(f.Failures), f.Failure, msOrNull(f.RetryAfter), string(outcome), missing)
	}
	for _, id := range tx.DeletedLists {
		exec(`DELETE FROM rule_lists WHERE id=?`, string(id))
	}
	for _, l := range tx.RuleLists {
		var text, source, pick, tags, bucket any
		if m, ok := l.Origin.Manual(); ok {
			text = m.Text
		}
		if f, ok := l.Origin.From(); ok {
			source, pick = string(f.SourceID), string(f.Pick.Kind())
			switch f.Pick.Kind() {
			case domain.PickTags:
				body, err := tagsColumn(f.Pick.Tags())
				if err != nil {
					return err
				}
				tags = body
			case domain.PickBucket:
				bucket = string(f.Pick.Bucket())
			}
		}
		kind := "manual"
		if source != nil {
			kind = "from"
		}
		exec(`INSERT INTO rule_lists VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision, name=excluded.name,
			name_key=excluded.name_key, auto_named=excluded.auto_named, kind=excluded.kind, manual_text=excluded.manual_text, source_id=excluded.source_id,
			pick=excluded.pick, tags=excluded.tags, bucket=excluded.bucket`,
			string(l.ID), int64(l.Revision), l.Name, nameKey(l.Name), boolInt(l.AutoNamed), kind, text, source, pick, tags, bucket)
	}
	for _, id := range slices.Sorted(maps.Keys(tx.ListSnapshots)) {
		n := tx.ListSnapshots[id]
		exec(`INSERT INTO rule_list_snapshots VALUES(?,?,?,?,?) ON CONFLICT(list_id) DO UPDATE SET digest=excluded.digest, domains=excluded.domains,
			ips=excluded.ips, skipped=excluded.skipped`, string(id), n.Digest, lines(n.Domains), lines(n.IPs), n.Skipped)
	}
	for _, id := range slices.Sorted(maps.Keys(tx.ListStates)) {
		st := tx.ListStates[id]
		missing, err := tagsColumn(st.MissingTags)
		if err != nil {
			return err
		}
		exec(`INSERT INTO rule_list_states VALUES(?,?,?,?,?,?) ON CONFLICT(list_id) DO UPDATE SET updated_at=excluded.updated_at, added_at=excluded.added_at,
			failure=excluded.failure, missing_tags=excluded.missing_tags, removed_upstream=excluded.removed_upstream`,
			string(id), msOrNull(st.UpdatedAt), msOrNull(st.AddedAt), st.Failure, missing, boolInt(st.RemovedUpstream))
	}
	for _, id := range tx.DeletedRules {
		exec(`DELETE FROM rule_sources WHERE id=?`, string(id))
	}
	return nil
}
