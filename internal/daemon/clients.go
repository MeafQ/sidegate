package daemon

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"log"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"sidegate/internal/domain"
	"sidegate/internal/durable"
	"sidegate/internal/unifi"
)

const (
	clientPassEvery = time.Minute
	// clientRetryAfter is how soon a pass UniFi didn't answer runs again. UniFi can be busy for seconds
	// with a client the daemon has just made, and one such pass is not shown.
	clientRetryAfter = 5 * time.Second
	// NetworkKeyName is the API key's file beside state.db, unless bootstrap.json names another, and MaxAPIKey its most.
	NetworkKeyName = "network-key"
	MaxAPIKey      = 4 << 10
)

// OpenSyncer builds the UniFi client from bootstrap. With no credential file, none named or the one named
// gone with its key, there is none, and the page says so.
func OpenSyncer(b Bootstrap) (unifi.Syncer, error) {
	if b.NetworkCredentialFile == "" {
		return nil, nil
	}
	raw, err := os.ReadFile(b.NetworkCredentialFile)
	switch {
	case errors.Is(err, os.ErrNotExist):
		return nil, nil
	case err != nil:
		return nil, errors.New("the Network API key file can't be read")
	}
	client, err := unifi.New(unifi.Config{BaseURL: b.NetworkEndpoint, Site: b.NetworkSite, APIKey: domain.NewSecret(strings.TrimSpace(string(raw)))})
	if err != nil {
		return nil, err
	}
	return client, nil
}

// startSyncer puts the accepted key in place and opens its syncer. A start comes up whatever state the
// key's files are in: when either step fails the daemon runs with no syncer, so the page says it has no
// key and a key pasted in Settings brings UniFi back. Nothing in the way is deleted, since the daemon
// didn't put it there. The accepted key waits beside it for a start once it's gone, and a save replaces it.
func startSyncer(b *Bootstrap, accepted uint64) unifi.Syncer {
	if err := settleKey(b, accepted); err != nil {
		log.Printf("unifi key: this start runs with no key, since the accepted one can't be put in place: %v", err)
		return nil
	}
	syncer, err := OpenSyncer(*b)
	if err != nil {
		log.Printf("unifi key: this start runs with no key: %v", err)
		return nil
	}
	return syncer
}

// unifiKey is the key the controller reaches UniFi with and what UniFi last said of it: no key, a key
// no pass has answered since the start, a key whose last pass or save worked, or a key UniFi refused or
// didn't answer. Only the controller updates it. The recorder and client picker borrow the current client.
type unifiKey struct {
	mu       sync.Mutex      // Protects syncer, leased and end, which change together.
	syncer   unifi.Syncer    // Nil: no key.
	leased   context.Context // Every use of syncer, nil until one is asked for.
	end      context.CancelFunc
	trouble  UniFiTrouble // Empty once a pass, or the try before a save, worked.
	answered time.Time    // When UniFi last answered the key: zero since the start until it does.
}

func (k *unifiKey) current() unifi.Syncer {
	k.mu.Lock()
	defer k.mu.Unlock()
	return k.syncer
}

// lease is the key in use and the context everything asked with it runs under, which ends the moment the
// key changes.
func (k *unifiKey) lease() (unifi.Syncer, context.Context) {
	k.mu.Lock()
	defer k.mu.Unlock()
	if k.leased == nil {
		k.leased, k.end = context.WithCancel(context.Background())
	}
	return k.syncer, k.leased
}

// within is a key's lease, cut short by the end of ctx too.
func within(lease, ctx context.Context) (context.Context, func()) {
	both, end := context.WithCancel(lease)
	stop := context.AfterFunc(ctx, end)
	return both, func() { stop(); end() }
}

var (
	errNoUniFiKey = errors.New("no UniFi Network API key")
	errKeyChanged = errors.New("UniFi key changed")
)

// borrow reads with the key in use. An answer that comes once the key has changed is the old key's, so it
// is dropped.
func borrow[T any](ctx context.Context, k *unifiKey, read func(context.Context, unifi.Syncer) (T, error)) (T, error) {
	var none T
	syncer, lease := k.lease()
	if syncer == nil {
		return none, errNoUniFiKey
	}
	both, end := within(lease, ctx)
	defer end()
	out, err := read(both, syncer)
	switch {
	case lease.Err() != nil && k.current() == nil:
		return none, errNoUniFiKey
	case lease.Err() != nil:
		return none, errKeyChanged
	case err != nil:
		return none, cmp.Or(ctx.Err(), err)
	}
	return out, nil
}

type clientNameReader interface {
	ClientNames(context.Context) (map[netip.Addr]string, error)
}

func (k *unifiKey) clientNames(ctx context.Context) (map[netip.Addr]string, error) {
	names, err := borrow(ctx, k, func(ctx context.Context, syncer unifi.Syncer) (map[netip.Addr]string, error) {
		if reader, ok := syncer.(clientNameReader); ok {
			return reader.ClientNames(ctx)
		}
		return nil, nil
	})
	if errors.Is(err, errNoUniFiKey) {
		return nil, nil
	}
	return names, err
}

type clientReader interface {
	Clients(context.Context) ([]unifi.ClientInfo, error)
}

func (k *unifiKey) clients(ctx context.Context) ([]unifi.ClientInfo, error) {
	return borrow(ctx, k, func(ctx context.Context, syncer unifi.Syncer) ([]unifi.ClientInfo, error) {
		if reader, ok := syncer.(clientReader); ok {
			return reader.Clients(ctx)
		}
		return nil, errors.ErrUnsupported
	})
}

// saved is a key the page's handler just found UniFi answer, or nil and no time for a removed one.
func (k *unifiKey) saved(syncer unifi.Syncer, at time.Time) {
	k.mu.Lock()
	k.syncer = syncer
	if k.leased != nil {
		k.end()
		k.leased = nil
	}
	k.mu.Unlock()
	k.trouble, k.answered = "", at
}

// passed is one pass over UniFi with the key, which failed if err is set.
func (k *unifiKey) passed(err error, at time.Time) {
	switch {
	case err == nil:
		k.trouble, k.answered = "", at
	case refused(err):
		k.trouble = unifiKeyRefused
	default:
		k.trouble = unifiNotAnswering
	}
}

// refused is a pass UniFi answered with a refusal of the key. Any other failure is UniFi's silence.
func refused(err error) bool {
	var failure *unifi.Error
	return errors.As(err, &failure) && failure.Kind == unifi.Unauthorized
}

// shown is the trouble the page names, nil while the key works or no pass has said otherwise.
func (k *unifiKey) shown() *UniFiTrouble {
	switch {
	case k.syncer == nil:
		return new(unifiNoKey)
	case k.trouble != "":
		return new(k.trouble)
	}
	return nil
}

// clientPass is the last pass published, immutable once it is. Closing next wakes every handler waiting
// for the one after it.
type clientPass struct {
	started time.Time
	from    unifi.Syncer
	err     error
	next    chan struct{}
}

// passEnded publishes pass before it wakes those waiting on the one it replaces.
func (c *controller) passEnded(pass clientPass) {
	pass.next = make(chan struct{})
	close(c.clientPass.Swap(&pass).next)
}

func (c *controller) refreshClients(ctx context.Context, key unifi.Syncer) error {
	if key == nil {
		return errNoUniFiKey
	}
	ctx, cancel := context.WithTimeout(ctx, 7*time.Second)
	defer cancel()
	requested := time.Now()
	select {
	case c.clientRefresh <- struct{}{}:
	default:
	}
	for {
		pass := c.clientPass.Load()
		if !pass.started.Before(requested) && pass.from == key {
			return pass.err
		}
		if c.key.current() != key {
			return errKeyChanged
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-pass.next:
		}
	}
}

// clientReport is one pass over UniFi. An unavailable app leaves Err set and the rest
// empty: nothing is known, so nothing that was known changes. From is the syncer that made
// it, so a pass with a key the owner has since replaced changes nothing.
type clientReport struct {
	Started time.Time
	Quiet   bool
	Report  unifi.Report
	Err     error
	From    unifi.Syncer
}

// clientGoal is what the UniFi actor makes UniFi hold, and the key it does that with. Both come in one value,
// so a pass never brings new wants to UniFi with a key the owner has replaced or removed.
type clientGoal struct {
	syncer unifi.Syncer    // Nil: no key.
	key    context.Context // Ends once the key does, and with it every request made with it.
	wants  []unifi.Want
	gone   []domain.SlotID // The slots state.db knows have no client any more.
}

// live says the goal has a key, and it is still the owner's.
func (g clientGoal) live() bool { return g.syncer != nil && g.key.Err() == nil }

// runClients reconciles VPN Clients with UniFi. Its requests take seconds and the
// controller must not wait on them. A new goal starts a pass at once. A pass also runs a minute
// after the last, to notice a route or a client the owner changed. Without a live goal it waits
// for one. A pass UniFi didn't answer, after one it did or a refusal, is quiet:
// it is logged and runs again within seconds, so the controller hears of UniFi's silence
// from its second pass in a row. after is the clock it waits on.
func runClients(ctx context.Context, goals <-chan clientGoal, refresh <-chan struct{}, out chan<- clientReport, after func(time.Duration) <-chan time.Time) error {
	var goal clientGoal
	var started time.Time
	silent := 0 // Passes in a row with this key that UniFi didn't answer.
	next := func(g clientGoal) {
		if g.syncer != goal.syncer {
			silent = 0
		}
		goal = g
	}
	select {
	case <-ctx.Done():
		return nil
	case g := <-goals:
		next(g)
	}
	for {
		wait := clientPassEvery
		if goal.live() {
			// A pass for a new goal satisfies queued checks too.
			select {
			case <-refresh:
			default:
			}
			started = time.Now()
			if report := goal.pass(ctx, started); goal.live() { // Else it is of no key in use.
				if report.Err == nil || refused(report.Err) {
					silent = 0
				} else {
					silent++
				}
				if silent == 1 {
					log.Printf("unifi: %v; trying again in %s", report.Err, clientRetryAfter)
					wait = clientRetryAfter
					report.Quiet = true
				}
				select {
				case out <- report:
				case <-ctx.Done():
					return nil
				}
			}
		}
		select {
		case <-refresh:
			// Only a page request is paced. A new goal still runs immediately.
			if delay := time.Until(started.Add(2 * time.Second)); delay > 0 {
				select {
				case <-ctx.Done():
					return nil
				case g := <-goals:
					next(g)
				case <-after(delay):
				}
			}
		case <-ctx.Done():
			return nil
		case g := <-goals:
			next(g)
		case <-after(wait):
		}
	}
}

// pass is one reconciliation of the goal, cut short by the end of its key or of ctx.
func (g clientGoal) pass(ctx context.Context, started time.Time) clientReport {
	key, end := within(g.key, ctx)
	defer end()
	report, err := g.syncer.Reconcile(key, g.wants, g.gone)
	return clientReport{Started: started, From: g.syncer, Report: report, Err: err}
}

// keyPath is the key's file: the one bootstrap.json names, or else network-key beside state.db.
func keyPath(b Bootstrap) string {
	if b.NetworkCredentialFile != "" {
		return b.NetworkCredentialFile
	}
	return filepath.Join(b.DataDir, NetworkKeyName)
}

// enablingMeta starts the meta row of each slot whose client the owner asked to turn back on, so a
// restart before the pass that does it still asks.
const enablingMeta = "enable_client:"

// acceptedKeyMeta is the meta row holding the revision of the last commit that accepted or removed a key.
const acceptedKeyMeta = "unifi_key_revision"

// waitingKey is where a key UniFi accepted waits, beside the key's file, for the commit at revision. An
// empty one is the key's removal. The key's file changes only once that commit has landed, so a write that
// answers 5xx changed nothing.
func waitingKey(path string, revision uint64) string {
	return path + "." + strconv.FormatUint(revision, 10)
}

// writeWaiting needs no temporary name: a waiting key is read only once its commit has landed, which
// is after this returns.
func writeWaiting(path string, key domain.Secret) error {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	err = f.Chmod(0o600)
	if err == nil {
		_, err = f.WriteString(key.Reveal())
	}
	if err == nil {
		err = f.Sync()
	}
	if closed := f.Close(); err == nil {
		err = closed
	}
	if err == nil {
		err = durable.SyncDir(filepath.Dir(path))
	}
	return err
}

// settleKey takes the key waiting for the commit at revision accepted, deletes every key waiting for a
// commit that never landed, and names a key the page saved in bootstrap.json when nothing names one. It
// runs after the commit that accepts or removes a key and at each start, so a crash between that commit
// and the taking leaves it to the next start.
func settleKey(b *Bootstrap, accepted uint64) error {
	path := keyPath(*b)
	dir := filepath.Dir(path)
	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	for _, e := range entries {
		at, waits := strings.CutPrefix(e.Name(), filepath.Base(path)+".")
		revision, err := strconv.ParseUint(at, 10, 64)
		if !waits || err != nil {
			continue
		}
		waiting := filepath.Join(dir, e.Name())
		if revision == accepted {
			err = takeKey(waiting, path)
		} else {
			err = os.Remove(waiting)
		}
		if err != nil {
			return err
		}
	}
	if b.NetworkCredentialFile != "" || accepted == 0 {
		return nil
	}
	if _, err := os.Stat(path); errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err := UpdateBootstrap(b.DataDir, map[string]string{"networkCredentialFile": path}); err != nil {
		return err
	}
	b.NetworkCredentialFile = path
	return nil
}

// takeKey moves a waiting key into the key's file, or deletes that file for an empty one, which goes last
// so that a crash leaves it to be taken again.
func takeKey(waiting, path string) error {
	info, err := os.Stat(waiting)
	if err != nil {
		return err
	}
	if info.Size() > 0 {
		return os.Rename(waiting, path)
	}
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return os.Remove(waiting)
}

// sendWants tells the UniFi actor when its goal changes: the key, or what the slots need of their clients. The
// host slot has none. A client of a slot state.db knows has none is to go. One it doesn't know of may be a
// lost state.db's, for a restored one to take back.
func (c *controller) sendWants() {
	var goal clientGoal
	goal.syncer, goal.key = c.key.lease()
	for _, id := range slices.Sorted(mapKeys(c.state.slots)) {
		switch row := c.state.slots[id]; {
		case id == hostSlotID:
		case row.Deleting || !row.Slot.Allocation.IsVPNClient():
			goal.gone = append(goal.gone, id)
		default:
			goal.wants = append(goal.wants, c.wantOf(row))
		}
	}
	for key := range c.state.retired {
		id, ok := strings.CutPrefix(key, retiredSlot(""))
		if _, live := c.state.slots[domain.SlotID(id)]; ok && !live && id != string(hostSlotID) {
			goal.gone = append(goal.gone, domain.SlotID(id))
		}
	}
	slices.Sort(goal.gone)
	key := goalKey(goal)
	if key == c.goalKey {
		return
	}
	c.goalKey = key
	replace(c.clientGoals, goal)
}

// goalKey is what tells one goal of the key in use from the next, never empty.
func goalKey(g clientGoal) string {
	b := new(strings.Builder)
	for _, w := range g.wants {
		fmt.Fprintf(b, "%s|%s|%s|%s|%s|%s|%t\n", w.Slot, w.Name, w.Bound, w.Endpoint, w.Address, w.DNS, w.Enable)
	}
	fmt.Fprintf(b, "gone %v", g.gone)
	return b.String()
}

func (c *controller) wantOf(row slotRow) unifi.Want {
	a := row.Slot.Allocation
	address := a.ClientAddr()
	return unifi.Want{
		Slot: row.Slot.ID, Name: row.Slot.Intent.Name(), Bound: a.NetworkID,
		Endpoint: netip.AddrPortFrom(netip.AddrFrom4([4]byte{127, 0, 0, 1}), a.PeerListenPort),
		Address:  netip.PrefixFrom(address, a.Tunnel.Bits()), DNS: c.app.bootstrap.ClientDNS,
		PeerPublicKey: a.Keys.HostPublic, PublicKey: a.Keys.ClientPublic, PrivateKey: c.state.secrets[a.Keys.ClientPrivate],
		Enable: c.state.enabling[row.Slot.ID],
	}
}

// retainedClient is a client of ours that serves no slot, as of the last pass that read UniFi. Its marker can
// name a live slot, whose own client is another.
type retainedClient struct {
	unifi.Owned
	trouble *ClientTrouble // Nil too once a pass fails.
}

// clientTroubleOf is the trouble the page names for p, nil for none.
func clientTroubleOf(p *unifi.Problem) *ClientTrouble {
	if p != nil {
		if t, named := clientTroubles[p.Kind]; named {
			return &t
		}
	}
	return nil
}

// clientFits says UniFi has a VPN Client for a new slot: one the next pass has it adopt, or a position
// under unifi.Limit that no client holds and no slot waits for. The client of a slot that has gone since the
// last pass holds none, since the next deletes it before it creates.
func (c *controller) clientFits(id domain.SlotID, name string) bool {
	held := map[domain.NetworkID]bool{}
	for _, f := range c.foreign {
		held[f.ID] = true
	}
	for _, r := range c.retained {
		held[r.NetworkID] = true
	}
	wanted := map[domain.SlotID]bool{id: true}
	var unbound []domain.SlotID
	for other, row := range c.state.slots {
		switch a := row.Slot.Allocation; {
		case !a.IsVPNClient():
		case a.NetworkID != "":
			held[a.NetworkID] = true
			wanted[other] = !row.Deleting
		default:
			unbound = append(unbound, other)
			wanted[other] = !row.Deleting
		}
	}
	adopts := func(id domain.SlotID, name string) bool {
		return slices.ContainsFunc(c.retained, func(r retainedClient) bool { return r.AdoptedBy(id, name, wanted) })
	}
	taken := len(held)
	for _, other := range unbound {
		if !adopts(other, c.state.slots[other].Slot.Intent.Name()) {
			taken++
		}
	}
	return adopts(id, name) || taken < unifi.Limit
}

// applyClients commits the _ids a pass found, and whether it found a route to each bound client, before
// anything can depend on them. It keeps what the page shows of UniFi: each client's trouble as a value,
// the problem and its error in the log.
func (c *controller) applyClients(ctx context.Context, r clientReport) (err error) {
	// Only the controller completes a pass, after the new inventory is readable. A
	// first timeout stays quiet on the board but still answers interactive checks.
	defer func() { c.passEnded(clientPass{started: r.Started, from: r.From, err: errors.Join(err, r.Err)}) }()
	if r.Quiet {
		return nil
	}
	c.key.passed(r.Err, c.now())
	if r.Err != nil {
		log.Printf("unifi: %v", r.Err)
		c.clientTroubles = nil
		for i := range c.retained {
			c.retained[i].trouble = nil
		}
		c.publish(c.now())
		return nil
	}
	troubles := map[domain.SlotID]ClientTrouble{}
	reported := map[domain.SlotID]domain.NetworkID{}
	for _, s := range r.Report.Slots {
		if s.Problem != nil {
			log.Printf("unifi: slot %s: %v", s.Slot, s.Problem)
			if t := clientTroubleOf(s.Problem); t != nil {
				troubles[s.Slot] = *t
			}
		}
		if s.NetworkID != "" {
			reported[s.Slot] = s.NetworkID
		}
	}
	routes := r.Report.Inventory.RoutesByClient()
	var tx transaction
	for _, id := range slices.Sorted(mapKeys(c.state.slots)) {
		row := c.state.slots[id]
		client, ok := reported[id]
		if !ok {
			client = row.Slot.Allocation.NetworkID
		}
		if client == "" || !row.Slot.Allocation.IsVPNClient() {
			continue
		}
		if next, changed := row.withClient(client, len(routes[client]) == 0); changed {
			tx.Slots = append(tx.Slots, next)
		}
	}
	kept := map[domain.NetworkID]*ClientTrouble{}
	for _, retained := range r.Report.Retained {
		if retained.Problem != nil {
			log.Printf("unifi: client %s: %v", retained.NetworkID, retained.Problem)
		}
		kept[retained.NetworkID] = clientTroubleOf(retained.Problem)
	}
	owned := map[domain.SlotID]unifi.Owned{}
	var retained []retainedClient
	for _, o := range r.Report.Inventory.Owned {
		if trouble, held := kept[o.NetworkID]; held {
			retained = append(retained, retainedClient{o, trouble})
		} else {
			owned[o.Slot] = o
		}
	}
	var enabled []domain.SlotID
	for slot := range c.state.enabling {
		if o, ok := owned[slot]; !ok || o.Enabled == nil || *o.Enabled {
			enabled = append(enabled, slot)
			tx.DeletedMeta = append(tx.DeletedMeta, enablingMeta+string(slot))
		}
	}
	if len(tx.Slots) > 0 || len(enabled) > 0 {
		landed, err := c.land(ctx, tx)
		if err != nil {
			return err
		}
		if landed { // What the disk refuses, the next pass finds again.
			for _, row := range tx.Slots {
				c.state.slots[row.Slot.ID] = row
			}
			for _, slot := range enabled {
				delete(c.state.enabling, slot)
			}
		}
	}
	taken := map[string]struct{}{}
	for _, name := range r.Report.Inventory.TakenNames {
		taken[nameKey(name)] = struct{}{}
	}
	c.clientRoutes = routes
	c.takenNames = taken
	c.lanNetworks = r.Report.Inventory.LANNetworks
	c.owned, c.retained, c.clientTroubles, c.foreign, c.clientsKnown = owned, retained, troubles, r.Report.Inventory.Foreign, true
	c.publish(c.now())
	return nil
}

// PutUniFiKey stores a key UniFi has just accepted and hands its syncer to the UniFi actor, which
// passes at once. The page's handler tried the key, since UniFi can take seconds.
type PutUniFiKey struct {
	Key    domain.Secret
	Syncer unifi.Syncer
}

func (PutUniFiKey) request() domain.RequestID { return "" }

// digest never holds the key. A page write's own fingerprint is what a retry is matched on.
func (PutUniFiKey) digest() string                        { return "unifi key" }
func (PutUniFiKey) answer(*controller, *stage) (int, any) { return answered() }

func (cmd PutUniFiKey) perform(c *controller, s *stage) error {
	if err := c.stageKey(s, cmd.Key); err != nil {
		return err
	}
	s.then(func() {
		c.key.saved(cmd.Syncer, s.now)
		c.goalKey = ""
	})
	return nil
}

// DeleteUniFiKey removes the stored key, or changes nothing with none. It asks UniFi nothing, so our VPN
// Clients stay there, and the daemon goes on as one started with no key.
type DeleteUniFiKey struct{}

func (DeleteUniFiKey) request() domain.RequestID             { return "" }
func (DeleteUniFiKey) digest() string                        { return "delete unifi key" }
func (DeleteUniFiKey) answer(*controller, *stage) (int, any) { return answered() }

func (DeleteUniFiKey) perform(c *controller, s *stage) error {
	if err := c.stageKey(s, domain.Secret{}); err != nil {
		return err
	}
	s.then(func() {
		c.key.saved(nil, time.Time{})
		c.clientRoutes, c.takenNames, c.lanNetworks, c.clientTroubles, c.foreign, c.retained = nil, nil, nil, nil, nil, nil
		c.owned, c.clientsKnown = map[domain.SlotID]unifi.Owned{}, false
		c.goalKey = ""
		c.passEnded(clientPass{}) // No pass comes for a handler waiting on one with the key.
	})
	return nil
}

// stageKey stages key as the stored one, or its removal when empty.
func (c *controller) stageKey(s *stage, key domain.Secret) error {
	revision := uint64(s.receipt.Revision)
	waiting := waitingKey(keyPath(c.app.bootstrap), revision)
	if err := writeWaiting(waiting, key); err != nil {
		os.Remove(waiting)
		return err
	}
	s.tx.Meta[acceptedKeyMeta] = revision
	s.otherwise(func() { os.Remove(waiting) })
	s.then(func() {
		c.state.acceptedKey = revision
		if err := settleKey(&c.app.bootstrap, revision); err != nil {
			log.Printf("unifi key: the change waits for the next start to reach the key's file: %v", err)
		}
	})
	return nil
}
