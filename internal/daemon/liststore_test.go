package daemon

import (
	"context"
	"database/sql"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"sidegate/internal/domain"
	"sidegate/internal/rulelist"
	gateway "sidegate/internal/runtime"
)

func schemaVersion(t *testing.T, db *sql.DB) int {
	t.Helper()
	var version int
	if err := db.QueryRow("PRAGMA user_version").Scan(&version); err != nil {
		t.Fatal(err)
	}
	return version
}

// schemaOf is every table and index a file holds, by name, with what made it.
func schemaOf(t *testing.T, db *sql.DB) string {
	t.Helper()
	var out []string
	if err := scanAll(context.Background(), db, `SELECT name, COALESCE(sql, '') FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name`, func(r *sql.Rows) error {
		var name, text string
		err := r.Scan(&name, &text)
		out = append(out, name+": "+strings.Join(strings.Fields(text), " "))
		return err
	}); err != nil {
		t.Fatal(err)
	}
	return strings.Join(out, "\n")
}

// A new file opened again holds the same tables and indexes, at the same version.
func TestANewStoreOpensAgainUnchanged(t *testing.T) {
	ctx := context.Background()
	open := func(dir string) string {
		t.Helper()
		st, q, err := openStore(ctx, dir)
		if err != nil {
			t.Fatal(err)
		}
		defer st.close()
		defer q.close()
		if v := schemaVersion(t, st.writer); v != stateSchemaVersion {
			t.Errorf("version %d", v)
		}
		return schemaOf(t, st.writer)
	}
	fresh := t.TempDir()
	want := open(fresh)
	if again := open(fresh); again != want {
		t.Errorf("a new file opened again:\n%s\nwant\n%s", again, want)
	}
}

// Rows of rules whose slot another release deleted are nobody's, and a rule naming a list with no
// entries is a file this build didn't write.
func TestStoredRulesNeedTheirSlotAndTheirList(t *testing.T) {
	r := newTV(t)
	mustExec(t, r.c.store.writer, `INSERT INTO rule_pending VALUES('gone', 'r', 'e')`)
	r = r.reopened()
	if _, known := r.c.state.slots["gone"]; known || len(r.c.state.pending) != 0 {
		t.Errorf("slots %v, pending %v", r.c.state.slots, r.c.state.pending)
	}
	mustExec(t, r.c.store.writer, `DELETE FROM match_slices WHERE source_id='streaming'`)
	if _, _, err := r.c.store.recover(context.Background(), r.clock, r.c.timings); err == nil || !strings.Contains(err.Error(), "streaming") {
		t.Errorf("recovered a rule with no entries: %v", err)
	}
}

// A rule whose landing fails to commit has landed for this daemon, and owes its move after a restart.
func TestARulesLandingThatFailsToCommitIsOwedAfterARestart(t *testing.T) {
	r := newTV(t)
	r.failAlone("u1")
	mustExec(t, r.c.store.writer, `CREATE TRIGGER fail_commit BEFORE INSERT ON landings BEGIN SELECT RAISE(ABORT,'commit fails'); END`)
	if err := r.c.applyReport(context.Background(), gateway.Report{Slots: []gateway.SlotReport{appliedReport(r.targetOf("tv"))}}); err != nil || r.c.fault == nil {
		t.Fatalf("the commit was not aborted: %v", err)
	}
	r.wantPending()
	mustExec(t, r.c.store.writer, `DROP TRIGGER fail_commit`)
	r = r.reopened()
	r.wantPending(streaming)
	r.runtimeReport("tv")
	r.wantPending()
}

// secretsOnDisk is every byte state.db and its WAL hold.
func secretsOnDisk(t *testing.T, dir string) string {
	t.Helper()
	var all strings.Builder
	files, err := filepath.Glob(StatePath(dir) + "*")
	if err != nil {
		t.Fatal(err)
	}
	for _, file := range files {
		data, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		all.Write(data)
	}
	return all.String()
}

// A feed's URL is a secret: no row but the secrets table holds it, and a replaced one and a deleted
// feed's leave nothing of it in the file.
func TestAFeedsURLIsASecretThatIsErased(t *testing.T) {
	r := newRig(t, t.TempDir())
	ctx := context.Background()
	r.single("remote", "Remote", "https://lists.example/a?token=first-token", "remote.example")
	for table, column := range map[string]string{"match_sources": "name || location", "match_source_fetches": "etag", "match_slices": "slice"} {
		if n := countRows(t, r, `SELECT count(*) FROM `+table+` WHERE CAST(`+column+` AS TEXT) LIKE '%token%'`); n != 0 {
			t.Errorf("%s holds the URL", table)
		}
	}
	if n := countRows(t, r, `SELECT count(*) FROM secrets WHERE value LIKE '%first-token%'`); n != 1 {
		t.Errorf("%d secrets hold the URL", n)
	}
	r.putList("remote", PutList{Name: "Renamed", Feed: &ListFeedInput{RefreshEvery: time.Hour}})
	if got := r.c.state.lists["remote"].Fetch.ETag; got == "" {
		t.Error("a save that kept the URL dropped its validators")
	}
	read := r.singleRead("remote.example\nmore.example")
	read.Basis = rulelist.SourceBasis{Source: "remote", Revision: r.c.state.lists["remote"].Revision}
	next := mustURL(t, "https://lists.example/a?token=second-token")
	r.putList("remote", PutList{Name: "Renamed", Feed: &ListFeedInput{URL: &next, RefreshEvery: time.Hour, Read: &read}})
	f, _ := r.c.state.lists["remote"].Feed()
	if s, _ := r.slice("remote", ""); r.c.state.lists["remote"].Fetch.ETag != "" || f.URLDigest != domain.URLDigest(next.Digest()) || len(s.Entries.Domains) != 2 {
		t.Errorf("a new URL left %+v, %+v", r.c.state.lists["remote"].Fetch, s)
	}
	r.settle()
	if disk := secretsOnDisk(t, r.dir); strings.Contains(disk, "first-token") || !strings.Contains(disk, "second-token") {
		t.Error("the file holds the replaced URL, or not the new one")
	}
	if _, err := r.c.accept(ctx, r.c.now(), DeleteList{ID: "remote", Expected: 3}); err != nil {
		t.Fatal(err)
	}
	r.settle()
	if strings.Contains(secretsOnDisk(t, r.dir), "second-token") {
		t.Error("the file holds a deleted feed's URL")
	}
	for _, table := range []string{"secrets", "match_sources", "match_source_fetches", "match_slices"} {
		if n := countRows(t, r, `SELECT count(*) FROM `+table); n != 0 {
			t.Errorf("%d rows left in %s", n, table)
		}
	}
	r.single("remote", "Remote", "https://lists.example/a?token=third-token", "remote.example")
	if got := r.c.state.lists["remote"].Revision; got != 4 {
		t.Errorf("a feed made again is at revision %d, want one past the last", got)
	}
}

// A stored rule on the WAN needs the core, though its slot's default is closed and no server is left.
func TestACoreIsNeededForARuleAlone(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	storeSlot(t, dir, domain.SourceExit("aurora"), domain.Closed(domain.NoUsableServer))
	if needed, err := CoreNeeded(ctx, dir); err != nil || needed {
		t.Fatalf("with nothing to run the core is needed: %t, %v", needed, err)
	}
	st, q, err := openStore(ctx, dir)
	if err != nil {
		t.Fatal(err)
	}
	state, _, err := st.recover(ctx, t0, defaultTimings())
	if err != nil {
		t.Fatal(err)
	}
	row := state.slots["eu"]
	route, err := domain.NewRoute("sr-eu", 1, "EU split", domain.SourceExit("aurora"), []domain.RouteRule{on("streaming", domain.DirectExit())})
	if err != nil {
		t.Fatal(err)
	}
	if row.Slot.Intent, err = domain.NewIntent("EU", domain.RouteExit(route.ID), nil); err != nil {
		t.Fatal(err)
	}
	input := pastedList(t, "streaming", "video.example")
	err = st.commit(ctx, transaction{
		Routes: []domain.Route{route},
		Slots:  []slotRow{row.withRoute(streaming.Rule, routeState{Selection: domain.Direct()})},
		Lists:  []listState{{MatchSource: domain.ManualSource("streaming", 1, "streaming", input.Manual.Text)}},
		Slices: map[domain.SliceRef]domain.Slice{{Source: "streaming"}: {Entries: *input.Manual.Parsed, UpdatedAt: t0}}})
	if err != nil {
		t.Fatal(err)
	}
	st.close()
	q.close()
	if needed, err := CoreNeeded(ctx, dir); err != nil || !needed {
		t.Errorf("with a rule on the WAN the core isn't needed: %t, %v", needed, err)
	}
}

func TestListsRoundTripThroughTheStore(t *testing.T) {
	r := newRig(t, t.TempDir())
	r.single("one", "One", "https://lists.example/one", "a.example\n198.51.100.0/24")
	if err := r.makeFeed("bundle", "Bundle", "https://lists.example/geo.dat", r.bundleRead([]string{"netflix", "youtube"}, nil)); err != nil {
		t.Fatal(err)
	}
	if err := r.makeFeed("profile", "Roscom", "https://lists.example/p.json", r.profileRead(map[domain.ProfileBucket]string{domain.BlockSites: "ads.example", domain.DirectIP: "5.5.5.0/24"})); err != nil {
		t.Fatal(err)
	}
	r.paste("pasted", "pasted.example")
	tags := map[domain.MatchSourceID]rulelist.SourceRead{"bundle": r.bundleRead(nil, map[string]rulelist.ListRead{"netflix": r.took("netflix.example"), "youtube": r.took("youtube.example")})}
	tags["bundle"] = withBasis(tags["bundle"], "bundle", r.c.state.lists["bundle"].Revision)
	if err := r.saveRoute("home", "Home", domain.DirectExit(), tags, domain.RouteRule{ID: "r1", Inline: []string{"full:own.example"},
		Refs: []domain.SliceRef{{Source: "bundle", Slice: "netflix"}, {Source: "bundle", Slice: "youtube"}, {Source: "profile", Slice: "block:domains"}}, Exit: domain.BlockExit()}); err != nil {
		t.Fatal(err)
	}
	r.clock = r.clock.Add(time.Hour)
	r.applyRead("bundle", r.bundleRead([]string{"netflix"}, map[string]rulelist.ListRead{"netflix": r.took("netflix.example"), "youtube": lacked("youtube")}))
	r.applyRead("profile", r.failedRead("profile", rulelist.FailMissingTag, "geosite:gone"))
	lists, all, routes := r.c.state.lists, r.c.state.slices, r.c.world.routes
	again := r.reopened()
	if !reflect.DeepEqual(again.c.state.lists, lists) {
		t.Errorf("lists came back\n%+v\nwant\n%+v", again.c.state.lists, lists)
	}
	if !reflect.DeepEqual(again.c.state.slices, all) {
		t.Errorf("slices came back\n%+v\nwant\n%+v", again.c.state.slices, all)
	}
	if !reflect.DeepEqual(again.c.world.routes, routes) {
		t.Errorf("routes came back\n%+v\nwant\n%+v", again.c.world.routes, routes)
	}
}

// withBasis is read as the handler makes it of list id at revision.
func withBasis(read rulelist.SourceRead, id domain.MatchSourceID, revision domain.MatchSourceRevision) rulelist.SourceRead {
	read.Basis = rulelist.SourceBasis{Source: id, Revision: revision}
	return read
}

func TestTheStoreCodecsRoundTrip(t *testing.T) {
	for _, exit := range []domain.Exit{domain.ServerExit("a"), domain.GroupExit("g"), domain.SourceExit("s"), domain.RouteExit("r"), domain.AllExit(), domain.DirectExit(), domain.BlockExit()} {
		body, err := encodeExit(exit)
		if err != nil {
			t.Fatal(err)
		}
		if got, err := decodeExit(body); err != nil || got != exit {
			t.Errorf("%v came back %v, %v", exit, got, err)
		}
		if got, err := exitDTO(exit).admit(); err != nil || got != exit {
			t.Errorf("%v came off the wire %v, %v", exit, got, err)
		}
	}
	route := routeState{Selection: domain.Closed(domain.ConfirmedDead), LastServed: ref("a"), Owes: "o", Closed: "c"}
	body, err := encodeRoute(route)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := decodeRoute(body); err != nil || got != route {
		t.Errorf("%+v came back %+v, %v", route, got, err)
	}
	named, err := domain.NewRoute("home", 3, "Home", domain.DirectExit(), []domain.RouteRule{{ID: "r1", Inline: []string{"domain:a.example", "198.51.100.0/24"},
		Refs: []domain.SliceRef{{Source: "geo", Slice: "netflix"}, {Source: "pasted"}}, Exit: domain.GroupExit("g")}})
	if err != nil {
		t.Fatal(err)
	}
	body, err = encodeRouteRow(named)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := decodeRouteRow("home", 3, body); err != nil || !reflect.DeepEqual(got, named) {
		t.Errorf("%+v came back %+v, %v", named, got, err)
	}
	if _, err := decodeRouteRow("home", 3, []byte(`{"name":"Home","default":{"direct":true},"rules":[{"id":"r1","inline":["a.example"],"exit":{"block":true}}]}`)); err == nil {
		t.Error("an entry not in the core's syntax was read")
	}
}
