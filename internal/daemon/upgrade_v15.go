package daemon

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"

	"sidegate/internal/domain"
)

// v15RuleTables are the rule tables a schema 15 file of a build with rules holds, and v0.1.0's lacks,
// so the step from schema 15 reads both alike.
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

// v16RuleSourceTables are the rule sources and the rule lists picked of them, as schemas 16 and 17 hold
// them, which the step to lists reads and drops.
const v16RuleSourceTables = `
CREATE TABLE rule_sources(id TEXT PRIMARY KEY, revision INTEGER NOT NULL, name TEXT NOT NULL,
	location TEXT NOT NULL UNIQUE REFERENCES secrets(ref) DEFERRABLE INITIALLY DEFERRED,
	url_digest BLOB NOT NULL UNIQUE CHECK(typeof(url_digest)='blob' AND length(url_digest)=32),
	refresh_seconds INTEGER NOT NULL, paused INTEGER NOT NULL, shape TEXT NOT NULL CHECK(shape IN ('single','bundle','profile')),
	bundle_kind TEXT CHECK(bundle_kind IS NULL OR bundle_kind IN ('geosite','geoip')), profile_meta BLOB,
	CHECK((shape='bundle') = (bundle_kind IS NOT NULL)), CHECK((shape='profile') = (profile_meta IS NOT NULL))) WITHOUT ROWID;
CREATE TABLE rule_source_fetches(source_id TEXT PRIMARY KEY REFERENCES rule_sources(id) ON DELETE CASCADE, etag TEXT NOT NULL,
	last_modified TEXT NOT NULL, checked_at INTEGER, updated_at INTEGER, failures INTEGER NOT NULL, failure TEXT NOT NULL,
	retry_after INTEGER, outcome TEXT NOT NULL CHECK(outcome IN ('never','ok','unchanged','partial','failed')), missing_tags BLOB) WITHOUT ROWID;
CREATE TABLE rule_lists(id TEXT PRIMARY KEY, revision INTEGER NOT NULL, name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE, auto_named INTEGER NOT NULL,
	kind TEXT NOT NULL CHECK(kind IN ('manual','from')), manual_text TEXT, source_id TEXT REFERENCES rule_sources(id) ON DELETE CASCADE,
	pick TEXT CHECK(pick IS NULL OR pick IN ('whole','tags','bucket')), tags BLOB, bucket TEXT,
	CHECK(kind<>'manual' OR (manual_text IS NOT NULL AND source_id IS NULL AND pick IS NULL AND tags IS NULL AND bucket IS NULL)),
	CHECK(kind<>'from' OR (manual_text IS NULL AND source_id IS NOT NULL AND pick IS NOT NULL)),
	CHECK(pick IS NOT 'whole' OR (tags IS NULL AND bucket IS NULL)),
	CHECK(pick IS NOT 'tags' OR (tags IS NOT NULL AND bucket IS NULL)),
	CHECK(pick IS NOT 'bucket' OR (tags IS NULL AND bucket IS NOT NULL))) WITHOUT ROWID;
CREATE INDEX rule_lists_source ON rule_lists(source_id);
CREATE UNIQUE INDEX rule_lists_whole ON rule_lists(source_id) WHERE pick='whole';
CREATE UNIQUE INDEX rule_lists_bucket ON rule_lists(source_id, bucket) WHERE pick='bucket';
CREATE TABLE rule_list_snapshots(list_id TEXT PRIMARY KEY REFERENCES rule_lists(id) ON DELETE CASCADE, digest TEXT NOT NULL,
	domains BLOB, ips BLOB, skipped INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE rule_list_states(list_id TEXT PRIMARY KEY REFERENCES rule_lists(id) ON DELETE CASCADE, updated_at INTEGER,
	added_at INTEGER, failure TEXT NOT NULL, missing_tags BLOB, removed_upstream INTEGER NOT NULL) WITHOUT ROWID;
`

// retiredList is the key a schema 15 rule list is retired under, which the step to lists carries over to
// its match source's.
func retiredList(id string) string { return "list/" + id }

// decodeSplitRoute reads a schema 15 split route's body, whose rules each match a rule list of its own.
func decodeSplitRoute(data []byte) (v17SplitRoute, error) {
	var sr v17SplitRoute
	err := json.Unmarshal(data, &sr)
	return sr, err
}

// upgradeRuleSources takes a schema 15 file to schema 16 within tx. Every row but the old rule lists'
// stays as it was. A split route or a legacy slot rule that still matches an old list, or a split route
// that doesn't decode, refuses the upgrade, naming each, and the file is left as it was. Otherwise each
// old list's ID is retired at its last revision, the URLs only the old lists held are forgotten and their
// erase is owed, and the rule tables are made anew.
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
	if err := scanAll(ctx, tx, `SELECT id, body FROM split_routes ORDER BY id`, func(r *sql.Rows) error {
		var id string
		var body []byte
		if err := r.Scan(&id, &body); err != nil {
			return err
		}
		route, err := decodeSplitRoute(body)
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
		retired[retiredList(id)] = revision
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
	_, err := tx.ExecContext(ctx, landingsRuleIndex+v16RuleSourceTables)
	return err
}

// upgradeRetiredPreference takes a schema 16 file to schema 17 within tx. A move to a server picked by
// hand is told from then on as a change of Exit, the other move the owner asks for, in switch_events and
// in an owner's move its slots haven't shown alike, so every landing still reads its move. Every owner's
// memory is stored again, which drops the pick and its hold. Every other row stays as it was.
func upgradeRetiredPreference(ctx context.Context, tx *sql.Tx) error {
	const retiredPreferredReason = 11
	if _, err := tx.ExecContext(ctx, `UPDATE switch_events SET reason=? WHERE reason=?`, int(domain.ExitChanged), retiredPreferredReason); err != nil {
		return err
	}
	owners := map[string]policyMemory{}
	if err := scanAll(ctx, tx, `SELECT id, memory FROM owners`, func(r *sql.Rows) error {
		var id string
		var body []byte
		if err := r.Scan(&id, &body); err != nil {
			return err
		}
		m, err := decodeMemory(body)
		if err != nil {
			return fmt.Errorf("owner %s: %w", id, err)
		}
		if m.Unshown != nil && m.Unshown.Reason == retiredPreferredReason {
			m.Unshown = &ownerMove{From: m.Unshown.From, Reason: domain.ExitChanged}
		}
		owners[id] = m
		return nil
	}); err != nil {
		return err
	}
	for _, id := range slices.Sorted(maps.Keys(owners)) {
		body, err := encodeMemory(owners[id])
		if err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `UPDATE owners SET memory=? WHERE id=?`, body, id); err != nil {
			return err
		}
	}
	_, err := tx.ExecContext(ctx, switchAppliedIndex)
	return err
}
