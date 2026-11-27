package daemon

import (
	"context"
	"database/sql"
	"fmt"
	"maps"
	"slices"

	"sidegate/internal/domain"
)

// upgradableVersion is the one earlier schema this build upgrades: the release whose groups, sources and
// All servers took a server picked by hand.
const upgradableVersion = 16

// upgradeRetiredPreference takes a schema 16 file to stateSchemaVersion within tx. A move to a server
// picked by hand is told from then on as a change of Exit, the other move the owner asks for, in
// switch_events and in an owner's move its slots haven't shown alike, so every landing still reads its
// move. Every owner's memory is stored again, which drops the pick and its hold. Every other row stays as
// it was.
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
	_, err := tx.ExecContext(ctx, switchAppliedIndex+fmt.Sprintf("PRAGMA user_version=%d;", stateSchemaVersion))
	return err
}
