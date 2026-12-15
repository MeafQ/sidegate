package daemon

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/netip"
	"slices"
	"strings"

	"sidegate/internal/domain"
)

// migrations bring a file up one schema version each: migrations[i] takes oldestSchemaVersion+i to the
// next. migrate runs every step a file owes in one transaction, so a step that fails leaves the file as
// it was.
var migrations = [...]func(context.Context, *sql.Tx) error{
	migrateRemote,       // 21, v0.3.0's, to 22.
	migrateIngresses,    // 22, the v0.4 dev builds', to 23.
	migrateRetireRemote, // 23, the v0.4 dev builds', to 24.
	migrateSmartDNS,     // 24, v0.4.0's, to 25.
}

// Schema 21 differs from 22 only in lacking the remote_devices table, which 24 drops again, so the step
// adds nothing.
func migrateRemote(context.Context, *sql.Tx) error { return nil }

// Schema 22 differs from 23 only in how a slot's allocation is encoded. 22's has no kind: the host slot's
// is {"host":true,"scope":…}, and any other a VPN Client's, which a build older than 21 may have written
// with its binding's phase, or without unrouted. 23 tags every allocation with its ingress kind, in
// encodeAllocation's one encoding, and reads no other.

// legacyAllocation is every allocation schemas 21 and 22 hold, read as their builds read it: the host
// slot's by its host field alone, and any field they didn't know skipped.
type legacyAllocation struct {
	Host           bool             `json:"host"`
	Scope          scopeWire        `json:"scope"`
	Ordinal        uint8            `json:"ordinal"`
	Tunnel         string           `json:"tunnel"`
	PeerListenPort uint16           `json:"peerPort"`
	TPROXYPort     uint16           `json:"tproxyPort"`
	Keys           domain.SlotKeys  `json:"keys"`
	NetworkID      domain.NetworkID `json:"networkId"`
	Unrouted       bool             `json:"unrouted"`
}

// migrateIngresses brings a schema 22 file to 23, in tx: each slot's allocation, rewritten tagged.
func migrateIngresses(ctx context.Context, tx *sql.Tx) error {
	type slot struct {
		id         string
		allocation []byte
	}
	var slots []slot
	rows, err := tx.QueryContext(ctx, `SELECT id, allocation FROM slots ORDER BY id`)
	if err != nil {
		return err
	}
	for rows.Next() {
		var s slot
		if err := rows.Scan(&s.id, &s.allocation); err != nil {
			rows.Close()
			return err
		}
		slots = append(slots, s)
	}
	if err := rows.Close(); err != nil {
		return err
	}
	if err := rows.Err(); err != nil {
		return err
	}
	for _, s := range slots {
		allocation, err := retagAllocation(s.allocation)
		if err != nil {
			return fmt.Errorf("slot %s allocation: %w", s.id, err)
		}
		if _, err := tx.ExecContext(ctx, `UPDATE slots SET allocation=? WHERE id=?`, allocation, s.id); err != nil {
			return err
		}
	}
	return nil
}

// retagAllocation is a schema 22 allocation in schema 23's encoding.
func retagAllocation(data []byte) ([]byte, error) {
	var w legacyAllocation
	if err := json.Unmarshal(data, &w); err != nil {
		return nil, err
	}
	if w.Host {
		return encodeAllocation(domain.HostAllocation(), domain.HostScope(w.Scope))
	}
	tunnel, err := netip.ParsePrefix(w.Tunnel)
	if err != nil {
		return nil, err
	}
	return encodeAllocation(domain.Allocation{Ordinal: w.Ordinal, Tunnel: tunnel, PeerListenPort: w.PeerListenPort,
		TPROXYPort: w.TPROXYPort, Keys: w.Keys, NetworkID: w.NetworkID, Unrouted: w.Unrouted}, domain.HostScope{})
}

// Schema 24 differs from 23 only in lacking remote access through a relay: it has no remote_devices table,
// no remote key in the settings row, no relay secrets and no receipt of a remote write. Everything else
// stays as it is, the settings' channelRevision among it.

// remoteSecretRefs are the secrets only remote access held: its noise key and the relay's tags.
var remoteSecretRefs = []string{"remote/noise-key", "remote/gw-tag", "remote/cl-tag"}

// remoteReasons are the refusals only a remote write answered with.
var remoteReasons = []string{"localOnly", "secretDenied", "remoteEvents", "remoteOff", "badRelayUrl", "badRelaySecret", "deviceGone", "pairingsFull"}

// migrateRetireRemote brings a schema 23 file to 24, in tx: the paired devices, the remote settings, the
// remote secrets and the receipts of remote writes go, and the file owes the erase that wipes them from
// its free pages and WAL.
func migrateRetireRemote(ctx context.Context, tx *sql.Tx) error {
	forgot := false
	var devices int
	if err := tx.QueryRowContext(ctx, `SELECT count(*) FROM sqlite_schema WHERE type='table' AND name='remote_devices'`).Scan(&devices); err != nil {
		return err
	}
	if devices > 0 {
		if err := tx.QueryRowContext(ctx, `SELECT count(*) FROM remote_devices`).Scan(&devices); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `DROP TABLE remote_devices`); err != nil {
			return err
		}
		forgot = devices > 0
	}

	var body []byte
	switch err := tx.QueryRowContext(ctx, `SELECT body FROM settings WHERE id=1`).Scan(&body); {
	case err == nil:
		var fields map[string]json.RawMessage
		if err := json.Unmarshal(body, &fields); err != nil {
			return fmt.Errorf("settings: %w", err)
		}
		if _, ok := fields["remote"]; ok {
			delete(fields, "remote")
			if body, err = json.Marshal(fields); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, `UPDATE settings SET body=? WHERE id=1`, body); err != nil {
				return err
			}
			forgot = true
		}
	case !errors.Is(err, sql.ErrNoRows):
		return err
	}

	for _, ref := range remoteSecretRefs {
		r, err := tx.ExecContext(ctx, `DELETE FROM secrets WHERE ref=?`, ref)
		if err != nil {
			return err
		}
		if n, err := r.RowsAffected(); err != nil {
			return err
		} else if n > 0 {
			forgot = true
		}
	}

	var receipts []string
	if err := scanAll(ctx, tx, `SELECT request, body FROM request_receipts WHERE body IS NOT NULL`, func(r *sql.Rows) error {
		var request string
		var body []byte
		if err := r.Scan(&request, &body); err != nil {
			return err
		}
		if remoteAnswer(body) {
			receipts = append(receipts, request)
		}
		return nil
	}); err != nil {
		return err
	}
	for _, request := range receipts {
		if _, err := tx.ExecContext(ctx, `DELETE FROM request_receipts WHERE request=?`, request); err != nil {
			return err
		}
		forgot = true
	}

	if forgot {
		_, err := tx.ExecContext(ctx, `INSERT INTO meta VALUES(?,1) ON CONFLICT(key) DO UPDATE SET value=1`, eraseOwedKey)
		return err
	}
	return nil
}

// remoteAnswer is whether a receipt's body answered a remote write: remote access's view, a paired
// device's, the devices an unpairing took, or a refusal only a remote write gave.
func remoteAnswer(body []byte) bool {
	var fields map[string]json.RawMessage
	if json.Unmarshal(body, &fields) != nil {
		return false
	}
	has := func(key string) bool { _, ok := fields[key]; return ok }
	switch {
	case has("noisePubkey"), has("pairedBy") && has("allowSecrets"), len(fields) == 1 && has("deleted"):
		return true
	case has("reason"):
		var reason, message string
		json.Unmarshal(fields["reason"], &reason)
		json.Unmarshal(fields["message"], &message)
		return slices.Contains(remoteReasons, reason) || strings.HasPrefix(message, "A device")
	}
	return false
}

// Schema 25 admits kind "smartDns" in slots.allocation. Existing rows stay
// unchanged. The version keeps v0.4.0 from opening a file it cannot decode.
func migrateSmartDNS(context.Context, *sql.Tx) error { return nil }
