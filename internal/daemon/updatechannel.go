package daemon

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"time"
)

// storedChannel is the owner's channel as Settings stored it, for update over SSH: whether they take release
// candidates. It reads the one settings row read-only, beside a daemon that runs or none, and neither
// migrates nor copies state.db. One that can't be read is the stable releases, and it says so on out.
func storedChannel(ctx context.Context, dataDir string, out io.Writer) bool {
	candidates, err := storedCandidates(ctx, dataDir)
	switch {
	case err != nil:
		fmt.Fprintf(out, "The settings can't be read (%v), so this checks the stable releases alone.\n", err)
	case candidates:
		fmt.Fprintln(out, "Release candidates are on in Settings: this checks the release candidates and the stable releases.")
	}
	return candidates
}

// storedCandidates reads Settings' release candidates from state.db. A row that doesn't say is off, as
// Settings' default is.
func storedCandidates(ctx context.Context, dataDir string) (bool, error) {
	path := StatePath(dataDir)
	if _, err := os.Stat(path); err != nil {
		return false, err
	}
	db, err := openState(path, "mode=ro&_pragma=busy_timeout(2000)&_pragma=query_only(1)")
	if err != nil {
		return false, err
	}
	defer db.Close()
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	var body []byte
	switch err := db.QueryRowContext(ctx, `SELECT body FROM settings WHERE id=1`).Scan(&body); {
	case errors.Is(err, sql.ErrNoRows):
		return false, errors.New("state.db holds no settings")
	case err != nil:
		return false, fmt.Errorf("state.db: %w", err)
	}
	var stored storedSettings
	if err := json.Unmarshal(body, &stored); err != nil {
		return false, fmt.Errorf("state.db's settings: %w", err)
	}
	return stored.ReleaseCandidates, nil
}
