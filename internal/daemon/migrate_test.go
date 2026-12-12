package daemon

import (
	"context"
	"fmt"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"

	"sidegate/internal/domain"
)

// v030State writes testdata/state-v0.3.0.sql, a state.db at schema 21 as v0.3.0 keeps one, into a data
// dir, and returns the dir.
func v030State(t *testing.T) string {
	t.Helper()
	dump, err := os.ReadFile("testdata/state-v0.3.0.sql")
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	db, err := openState(StatePath(dir), "")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	mustExec(t, db, string(dump))
	if v := schemaVersion(t, db); v != previousSchemaVersion {
		t.Fatalf("the fixture is at schema %d", v)
	}
	return dir
}

// rows is every row of each named table of a state.db, as text, by table.
func rows(t *testing.T, dir string, tables ...string) map[string][]string {
	t.Helper()
	db, err := openState(StatePath(dir), "")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	out := map[string][]string{}
	for _, table := range tables {
		r, err := db.Query(`SELECT * FROM ` + table)
		if err != nil {
			t.Fatal(err)
		}
		columns, _ := r.Columns()
		for r.Next() {
			values := make([]any, len(columns))
			ptrs := make([]any, len(columns))
			for i := range values {
				ptrs[i] = &values[i]
			}
			if err := r.Scan(ptrs...); err != nil {
				t.Fatal(err)
			}
			var line []string
			for _, v := range values {
				if b, ok := v.([]byte); ok {
					v = string(b)
				}
				line = append(line, fmt.Sprint(v))
			}
			out[table] = append(out[table], strings.Join(line, "|"))
		}
		r.Close()
	}
	return out
}

// A gateway on v0.3.0 updates in place: its state.db, at schema 21, opens at 22 with every row it held
// as it was, the owner's settings among them, and a remote_devices table, with remote access off.
func TestStoreMigratesV030(t *testing.T) {
	dir := v030State(t)
	tables := []string{"meta", "settings", "secrets", "sources", "lineages", "groups", "slots", "owners", "switch_events", "landings", "records"}
	before := rows(t, dir, tables...)
	r := newRigAt(t, dir, t0.Add(10*time.Minute))
	if v := schemaVersion(t, r.c.store.writer); v != stateSchemaVersion {
		t.Fatalf("schema %d after the migration", v)
	}
	if got := r.app.Settings().Settings; got.AnalyticsRetentionDays != 45 || got.CheckForUpdates {
		t.Errorf("settings after the migration: %+v", got)
	}
	if got := r.c.state.remote; got != (RemoteConfig{}) || len(r.c.state.devices) != 0 {
		t.Errorf("remote access after the migration: %+v, %d devices", got, len(r.c.state.devices))
	}
	if len(r.c.world.catalogue.All()) == 0 || len(r.c.state.slots) != 2 {
		t.Fatalf("%d servers and %d slots after the migration", len(r.c.world.catalogue.All()), len(r.c.state.slots))
	}
	if after := rows(t, dir, tables...); !reflect.DeepEqual(before, after) {
		for _, table := range tables {
			if !reflect.DeepEqual(before[table], after[table]) {
				t.Errorf("%s changed in the migration:\n%v\n%v", table, before[table], after[table])
			}
		}
	}

	// The migrated file holds what a new one does.
	fresh := t.TempDir()
	st, q, err := openStore(context.Background(), fresh)
	if err != nil {
		t.Fatal(err)
	}
	defer st.close()
	defer q.close()
	if got, want := schemaOf(t, r.c.store.writer), schemaOf(t, st.writer); got != want {
		t.Errorf("the migrated schema:\n%s\na new file's:\n%s", got, want)
	}

	// It is at schema 22 for good: a restart opens it as it is.
	r.close()
	again := newRigAt(t, dir, t0.Add(20*time.Minute))
	if v := schemaVersion(t, again.c.store.writer); v != stateSchemaVersion {
		t.Errorf("schema %d after a restart", v)
	}
}

// Unpairing a device unpairs every device it paired, and theirs, in the file as in memory.
func TestDeletingADeviceCascadesToTheDevicesItPaired(t *testing.T) {
	r := newRig(t, t.TempDir())
	ctx := context.Background()
	at := r.clock
	device := func(id, by string, key byte) remoteDevice {
		return remoteDevice{ID: id, Pubkey: [32]byte{key}, Name: id, PairedBy: by, PairedAt: at, SeenAt: at}
	}
	all := []remoteDevice{device("a", "", 1), device("b", "a", 2), device("c", "b", 3), device("d", "", 4)}
	if err := r.c.store.commit(ctx, transaction{Devices: all}); err != nil {
		t.Fatal(err)
	}
	for _, d := range all {
		r.c.state.devices[d.ID] = d
	}
	if _, err := r.take(PutRemote{Enabled: true, RelayURL: "https://relay.example", RelaySecret: secret32()}); err != nil {
		t.Fatal(err)
	}
	if _, err := r.take(DeleteDevice{ID: "a"}); err != nil {
		t.Fatal(err)
	}
	stored, err := readDevices(ctx, r.c.store.writer)
	if err != nil {
		t.Fatal(err)
	}
	if len(stored) != 1 || !hasDevice(stored, "d") || len(r.c.state.devices) != 1 || !hasDevice(r.c.state.devices, "d") {
		t.Errorf("after unpairing a: %v stored, %v held", stored, r.c.state.devices)
	}

	// The file's own key cascades as well, whatever deletes the row.
	if err := r.c.store.commit(ctx, transaction{Devices: []remoteDevice{device("e", "d", 5)}}); err != nil {
		t.Fatal(err)
	}
	mustExec(t, r.c.store.writer, `DELETE FROM remote_devices WHERE id='d'`)
	if n := countRows(t, r, `SELECT count(*) FROM remote_devices`); n != 0 {
		t.Errorf("%d devices left after deleting their parent", n)
	}
}

func secret32() domain.Secret { return domain.NewSecret(strings.Repeat("s", 32)) }
