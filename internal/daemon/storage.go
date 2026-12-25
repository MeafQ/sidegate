package daemon

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"syscall"
	"time"

	"modernc.org/sqlite"
	sqlite3 "modernc.org/sqlite/lib"

	"sidegate/internal/domain"
	"sidegate/internal/metrics"
)

// A disk that takes no write costs the daemon its changes, never its service: it refuses each change it is
// asked for, makes none of its own but the moves its routes need, and tries the disk again until a write
// lands. Those moves are held in memory meanwhile, and the write that ends the fault lands them whole. A
// restart before that is back on the last commit.

// StorageFault is why state.db takes no write.
type StorageFault string

const (
	storageReadOnly StorageFault = "readOnly" // The filesystem is mounted read-only, as after an error on it.
	storageFull     StorageFault = "full"
	storageFailing  StorageFault = "failing" // Any other error.
)

var storageMessages = map[StorageFault]string{
	storageReadOnly: "The gateway's storage is read-only, so nothing can be saved.",
	storageFull:     "The gateway's storage is full, so nothing can be saved.",
	storageFailing:  "The gateway's storage is failing, so nothing can be saved.",
}

const (
	storageRetryEvery = 10 * time.Second
	// standbyCheckEvery is longer, since a standby ends in a restart.
	standbyCheckEvery = time.Minute
	// standbyMetricsBytes is what a standby's measurements may take of the run dir's memory.
	standbyMetricsBytes = 8 << 20
	// maxHeldHistory is how many moves a fault holds, and how many landings, past which the oldest go, so a
	// disk that stays bad for weeks costs no memory and one barely freed has room for what ends the fault.
	maxHeldHistory = 500
)

// errStorageBack ends a daemon on a standby once the disk takes writes again, for systemd to start one on it.
var errStorageBack = errors.New("the disk takes writes again, so the daemon restarts on it")

type storageFault struct {
	kind  StorageFault
	since time.Time
	next  time.Time // When the disk is next tried.
}

func (f *storageFault) refusal() error { return storageRefusal(f.kind) }

func storageRefusal(kind StorageFault) *CommandError {
	return &CommandError{Kind: KindUnavailable, Reason: RefusedStorage, Message: storageMessages[kind]}
}

func (f *storageFault) shown() *StorageFaultView {
	if f == nil {
		return nil
	}
	return &StorageFaultView{Kind: f.kind, Since: f.since}
}

func storageFaultOf(dataDir string, err error) StorageFault {
	code := sqliteCode(err)
	switch {
	case code == sqlite3.SQLITE_FULL, errors.Is(err, syscall.ENOSPC), errors.Is(err, syscall.EDQUOT):
		return storageFull
	case code == sqlite3.SQLITE_READONLY, readOnly(dataDir):
		return storageReadOnly
	}
	return storageFailing
}

// sqliteCode is the primary result code of a SQLite error, and 0 of any other.
func sqliteCode(err error) int {
	var failure *sqlite.Error
	if !errors.As(err, &failure) {
		return 0
	}
	return failure.Code() & 0xff
}

// readOnly asks the data dir itself, since SQLite reports a write its filesystem refused as an I/O error. It
// opens the lock file and not state.db, whose locks SQLite would lose with the close.
func readOnly(dataDir string) bool {
	f, err := os.OpenFile(lockPath(dataDir), os.O_RDWR, 0)
	if err == nil {
		f.Close()
	}
	return errors.Is(err, syscall.EROFS) || errors.Is(err, fs.ErrPermission)
}

// diskRefused says err is the disk's word and not the file's, whose schema or contents no copy would mend.
func diskRefused(err error) bool {
	switch sqliteCode(err) {
	case sqlite3.SQLITE_READONLY, sqlite3.SQLITE_FULL, sqlite3.SQLITE_IOERR, sqlite3.SQLITE_CANTOPEN:
		return true
	}
	for _, refusal := range []error{syscall.EROFS, syscall.ENOSPC, syscall.EDQUOT, syscall.EIO, fs.ErrPermission} {
		if errors.Is(err, refusal) {
			return true
		}
	}
	return false
}

// write runs one durable write of state.db. A failure is the storage's fault and answers as its refusal,
// unless ctx ended the write.
func (c *controller) write(ctx context.Context, do func() error) error {
	if c.fault != nil {
		return c.fault.refusal()
	}
	err := do()
	if err == nil || ctx.Err() != nil {
		return err
	}
	now := c.now()
	c.fault = &storageFault{kind: storageFaultOf(c.app.bootstrap.DataDir, err), since: now, next: now.Add(storageRetryEvery)}
	c.lastPub = time.Time{} // The turn's end publishes it.
	log.Printf("state.db takes no write (%s), so the daemon refuses changes, holds its moves in memory and tries again every %s: %v", c.fault.kind, storageRetryEvery, err)
	return c.fault.refusal()
}

func (c *controller) commit(ctx context.Context, tx transaction) error {
	err := c.write(ctx, func() error { return c.store.commit(ctx, tx) })
	if err == nil {
		c.stored(tx.Switches)
	}
	return err
}

// land commits what the daemon writes of its own accord, and says whether it landed. One the disk refuses
// changes nothing: a later turn makes it again.
func (c *controller) land(ctx context.Context, tx transaction) (bool, error) {
	err := c.commit(ctx, tx)
	if c.fault != nil {
		return false, nil
	}
	return err == nil, err
}

// landOrHold lands a move, or the readback of one, and unless ctx ended it the caller goes on as if it had
// landed, since a route on a failed server can't wait for the disk. A fault holds the history the disk
// refused, and owed adds the routes as they stand when it ends.
func (c *controller) landOrHold(ctx context.Context, tx transaction) error {
	landed, err := c.land(ctx, tx)
	switch {
	case landed:
		c.evidence.book.written(tx.Records)
	case err == nil:
		c.trimHeld()
		c.held.Switches = append(c.held.Switches, tx.Switches...)
		c.held.Landings = append(c.held.Landings, tx.Landings...)
		c.held.DeletedSlots = append(c.held.DeletedSlots, tx.DeletedSlots...)
		c.held.DeletedSecrets = append(c.held.DeletedSecrets, tx.DeletedSecrets...)
	}
	return err
}

// trimHeld keeps the newest maxHeldHistory moves and landings held, and whatever older state.db can't do
// without: each route's newest landing, which says where it is and settles the move its row may still owe,
// and each move a landing or a route names. A route's landings that go leave an end where they began, so
// what it was on before them isn't credited with the time they covered. A slot and its secrets are deleted
// once, so those need no bound.
func (c *controller) trimHeld() {
	named := map[domain.EventID]bool{}
	for _, p := range c.state.pending {
		named[p.ID] = true
	}
	newest := map[domain.RouteKey]int{}
	for i, l := range c.held.Landings {
		newest[l.route()] = i
	}
	cut, ended := len(c.held.Landings)-maxHeldHistory, map[domain.RouteKey]bool{}
	var landings []landing
	for i, l := range c.held.Landings {
		if route := l.route(); i < cut && i != newest[route] {
			if ended[route] {
				continue
			}
			l, ended[route] = endOf(route, l.At), true
		}
		if landings = append(landings, l); l.Move != nil {
			named[l.Move.ID] = true
		}
	}
	last := map[domain.EventID]int{} // A move is held as made and again as applied.
	for i, s := range c.held.Switches {
		last[s.ID] = i
	}
	cut = len(last) - maxHeldHistory
	var switches []domain.Switch
	for i, s := range c.held.Switches {
		if i != last[s.ID] {
			continue
		}
		if cut--; cut < 0 || named[s.ID] {
			switches = append(switches, s)
		}
	}
	c.held.Landings, c.held.Switches = landings, switches
}

// owed is the history held and the routes as they stand, which is all a fault can have kept from state.db.
func (c *controller) owed() transaction {
	c.trimHeld()
	tx := c.held
	tx.Slots = slices.Collect(maps.Values(c.state.slots))
	tx.Owners, tx.Retired, tx.Records = c.state.owners, c.state.retired, c.evidence.book.due(false)
	tx.Pending = make(map[domain.RouteKey]domain.EventID, len(c.state.pending))
	for route, p := range c.state.pending {
		tx.Pending[route] = p.ID
	}
	return tx
}

// retryStorage tries the disk once a fault's next try is due. The fault ends with what it held landed.
func (c *controller) retryStorage(ctx context.Context, now time.Time) error {
	f := c.fault
	if f == nil || now.Before(f.next) {
		return nil
	}
	owed := c.owed()
	if c.app.standby {
		if err := leaveStandby(ctx, c.app.bootstrap, owed); err != nil {
			f.next = c.now().Add(standbyCheckEvery)
			return nil
		}
		return errStorageBack
	}
	if err := c.store.catchUp(ctx, owed); err != nil {
		f.next = c.now().Add(storageRetryEvery)
		return nil
	}
	log.Printf("state.db takes writes again after %s", now.Sub(f.since).Round(time.Second))
	c.evidence.book.written(owed.Records)
	if len(owed.Switches)+len(owed.Landings) > 0 {
		c.change("switch", "", "") // The page can read them only now.
	}
	c.fault, c.held, c.lastPub, c.servedAt = nil, transaction{}, time.Time{}, time.Time{}
	return nil
}

func lockPath(dataDir string) string { return filepath.Join(dataDir, "daemon.lock") }

// lockData takes the lock one daemon holds on a data dir. A disk that takes no write still lends it.
func lockData(dataDir string) (*os.File, error) {
	lock, err := os.OpenFile(lockPath(dataDir), os.O_CREATE|os.O_RDWR, 0o600)
	if diskRefused(err) {
		if held, readErr := os.Open(lockPath(dataDir)); readErr == nil {
			lock, err = held, nil
		}
	}
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		lock.Close()
		return nil, fmt.Errorf("another daemon holds %s: %w", dataDir, err)
	}
	return lock, nil
}

// databases is state.db and metrics.db open in one directory, and what state.db holds.
type databases struct {
	store   *store
	queries *queries
	state   durableState
	world   world
	writer  *metrics.Writer
	reader  *metrics.Reader
}

func openDatabases(ctx context.Context, dir string, b Bootstrap, options metrics.Options) (_ databases, err error) {
	var d databases
	defer func() {
		if err != nil {
			d.close()
		}
	}()
	if d.store, d.queries, err = openStore(ctx, dir); err != nil {
		return databases{}, err
	}
	if d.state, d.world, err = d.store.recover(ctx, time.Now(), b.Timings.apply()); err != nil {
		return databases{}, fmt.Errorf("state.db: %w", err)
	}
	// Before metrics.db, so a start that fails there still pays the erase.
	if d.store.owes != nothingOwed {
		if err := d.store.erase(ctx); err != nil {
			log.Printf("state.db still holds what a delete forgot and owes %s, tried again once the daemon runs: %v", d.store.owes, err)
		}
	}
	options.Rollup = time.Duration(d.state.settings.AnalyticsRetentionDays) * 24 * time.Hour
	if d.writer, err = metrics.OpenWriter(metricsPath(dir), options); err != nil {
		return databases{}, err
	}
	if d.reader, err = metrics.OpenReader(metricsPath(dir), options); err != nil {
		return databases{}, err
	}
	return d, nil
}

func (d databases) close() error {
	var errs []error
	if d.store != nil {
		errs = append(errs, d.store.close(), d.queries.close())
	}
	if d.writer != nil {
		errs = append(errs, d.writer.Close())
	}
	if d.reader != nil {
		errs = append(errs, d.reader.Close())
	}
	return errors.Join(errs...)
}

// leaveStandby lands what a standby owes on the data dir's own state.db, for the next start to go on from.
// It fails while a start there would find a disk that takes no write.
func leaveStandby(ctx context.Context, b Bootstrap, owed transaction) error {
	if readOnly(b.DataDir) {
		return syscall.EROFS
	}
	d, err := openDatabases(ctx, b.DataDir, b, metrics.DefaultOptions())
	if err != nil {
		return err
	}
	return errors.Join(d.store.catchUp(ctx, owed), d.close())
}

// standbyDir is where a daemon runs that can't open its databases for want of a disk that takes writes, as
// SQLite needs even to read them. It is in the run dir, which is memory only root reads.
func standbyDir(runDir string) string { return filepath.Join(runDir, "standby") }

// openStandby opens a copy of state.db as of its last commit, beside an empty metrics.db. The WAL comes
// along, since it can hold commits the file doesn't, and opening the copy folds them in. The caller holds
// the data dir's lock, so neither changes meanwhile.
func openStandby(ctx context.Context, b Bootstrap) (databases, error) {
	dir := standbyDir(b.RunDir)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return databases{}, err
	}
	if err := copyFile(StatePath(b.DataDir), StatePath(dir)); err != nil {
		return databases{}, err
	}
	if err := copyFile(StatePath(b.DataDir)+"-wal", StatePath(dir)+"-wal"); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return databases{}, err
	}
	options := metrics.DefaultOptions()
	options.MaxBytes = standbyMetricsBytes
	return openDatabases(ctx, dir, b, options)
}

func copyFile(from, to string) error {
	in, err := os.Open(from)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(to, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	_, err = io.Copy(out, in)
	return errors.Join(err, out.Close())
}
