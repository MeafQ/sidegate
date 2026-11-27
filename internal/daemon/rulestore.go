package daemon

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
	"time"

	"sidegate/internal/domain"
)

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
