package daemon

import (
	"context"
	"database/sql"
)

// Schema 21, v0.3.0's, differs from 22 only in lacking remoteDevicesTable: remote access is new, so the
// migration adds its table and touches nothing else. The remote settings and secrets go in tables 21
// already has, once the owner turns remote access on.

// migrateRemote brings a schema 21 file to 22, in tx.
func migrateRemote(ctx context.Context, tx *sql.Tx) error {
	_, err := tx.ExecContext(ctx, remoteDevicesTable)
	return err
}
