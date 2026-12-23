// Package runtime owns all mutations of the gateway's own resources: the Xray core and
// Linux kernel plumbing (routing, TPROXY interception, and each slot's WireGuard link).
// It never calls the UniFi API. One actor, Worker, holds the invariant that a slot's
// WireGuard peer (pxaN) is up only while its core route and interception rules are
// verified. The controller sends desired plans, never individual iptables or core API
// commands.
package runtime

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"sidegate/internal/domain"
	"sidegate/internal/netdiag"
	"sidegate/internal/smartdns"
)

type KeyMaterial struct {
	Host, Client domain.Secret
}

// SlotTarget is where a slot takes new connections: each rule's in order, and then the default's, which
// is one server or the WAN, or why it is closed.
type SlotTarget struct {
	Slot domain.Slot
	Keys KeyMaterial
	// Password is a LAN proxy's, which its Allocation's Ingress names by reference. Nothing else has one.
	Password  domain.Secret
	Bridges   []BridgeBinding
	Selection domain.Selection
	Passage   Passage
	Operation domain.EventID
	// CloseFlows names the default route's operation whose open connections must end, once readback shows
	// Selection. The controller names it until a report's FlowsClosed shows it spent, whichever move
	// the slot is on by then, so a move that supersedes one owing a close inherits it.
	CloseFlows domain.EventID
	Rules      []RuleTarget
	// CloseOps names the operations that changed the slot's rules, whose open connections must end once
	// readback shows the whole slot: every rule's list, the listener and every route.
	CloseOps []domain.EventID
	smart    smartProjection // Immutable, computed once when NewPlan takes ownership.
}

func (t SlotTarget) routeID() domain.RouteID {
	id, _ := t.Slot.Intent.Exit().Route()
	return id
}

// Passage is how a route reaches its Selection. The zero Passage moves at once. A move lets the core
// stay on from until the deadline while the Selection loads. A move of a down route, one of a slot
// whose other routes carry on, lets its slot stay up until the deadline while the core comes to drop
// it, and its from is zero when it leaves no server. A bridge lets the core stay on the Selection's own
// server, which the Exit no longer allows, until the deadline. NewPlan rejects either without a
// deadline or on Direct or Block, a bridge of a down route, a move of one that is all its slot has, and
// a move to a server from no server or from that one.
type Passage struct {
	kind  passageKind
	from  domain.ServerRef
	until time.Time
}

// passageKind is what a Passage lets the core stay on. The zero kind is no passage.
type passageKind uint8

const (
	noPassage passageKind = iota
	movePassage
	bridgePassage
)

func MoveFrom(from domain.ServerRef, until time.Time) Passage {
	return Passage{kind: movePassage, from: from, until: until}
}
func BridgeUntil(until time.Time) Passage { return Passage{kind: bridgePassage, until: until} }

// Allows is the server a route on selection may still be served from, and until when. A passage with
// no deadline allows none.
func (p Passage) Allows(selection domain.Selection) (domain.ServerRef, time.Time, bool) {
	switch {
	case p.until.IsZero():
	case p.kind == movePassage:
		return p.from, p.until, p.from != domain.ServerRef{}
	case p.kind == bridgePassage:
		server, ok := selection.Server()
		return server, p.until, ok
	}
	return domain.ServerRef{}, time.Time{}, false
}

// Plan owns copied values, but for a rule's list, which nothing changes. Every root in servers gets a probe route. Its generation is
// new to the process that sends it. No worker can mutate it in place.
type Plan struct {
	generation uint64
	slots      []SlotTarget
	servers    map[domain.ServerRef]domain.Server
	pasted     map[domain.ServerRef]bool
	removals   []domain.Slot
	host       domain.HostScope // Whose connections the host slot takes, when the plan holds it.
}

// NewPlan refuses, as a SlotError, the first slot that can't run beside those before it. It checks that
// every selection has a server, that every passage has a deadline and somewhere to
// stay other than the selection's own server, that every rule holds a list, and that no two slots share
// an ID, ordinal, or port. Of the slots, one at most is the host's, on HostAllocation and with no keys;
// a LAN listener's holds a valid Ingress on a listener ordinal, its password when the Ingress names one,
// and nothing of a VPN Client's; every other is a VPN Client's, with its tunnel, its keys and its peer
// port. A move's server needs no server in the plan: a rotated prior's closure is no
// longer in the catalogue, and the Worker's drain map holds it for the same 30 s. An empty plan with
// removals is uninstall's teardown.
func NewPlan(generation uint64, slots []SlotTarget, servers map[domain.ServerRef]domain.Server,
	removals []domain.Slot) (Plan, error) {
	taken := planned{ids: map[domain.SlotID]bool{}, ordinals: map[uint8]bool{}, ports: map[uint16]bool{domain.SmartDNSRejectUDPPort: true}}
	admitted := make([]SlotTarget, 0, len(slots))
	for _, t := range slots {
		if err := t.admit(&taken, servers); err != nil {
			return Plan{}, &SlotError{Slot: t.Slot.ID, Err: err}
		}
		admitted = append(admitted, t)
	}
	for _, r := range removals {
		if taken.ids[r.ID] {
			return Plan{}, &SlotError{Slot: r.ID, Err: errors.New("both planned and removed")}
		}
	}
	return Plan{generation: generation, slots: admitted, servers: maps.Clone(servers), removals: slices.Clone(removals)}, nil
}

// SlotError is why NewPlan refuses one slot, whose others may still make a plan.
type SlotError struct {
	Slot domain.SlotID
	Err  error
}

func (e *SlotError) Error() string { return fmt.Sprintf("slot %q: %v", e.Slot, e.Err) }
func (e *SlotError) Unwrap() error { return e.Err }

// ErrorCodeSlotRefused marks a slot no plan could hold as it is stored.
const ErrorCodeSlotRefused = "slot_refused"

// Closed is t taking no connection, with nothing of its Exit left to refuse.
func (t SlotTarget) Closed() SlotTarget {
	return SlotTarget{Slot: t.Slot, Keys: t.Keys, Password: t.Password, Operation: t.Operation, CloseOps: t.CloseOps,
		Bridges: t.Bridges, Selection: domain.Closed(domain.PlumbingUnavailable)}
}

// planned is what the slots a plan already holds have taken.
type planned struct {
	ids      map[domain.SlotID]bool
	ordinals map[uint8]bool
	ports    map[uint16]bool
	lan      []domain.Allocation
	hosted   bool
}

// admit makes t the plan's own, taking what it needs, or refuses it.
func (t *SlotTarget) admit(taken *planned, servers map[domain.ServerRef]domain.Server) error {
	a := t.Slot.Allocation
	switch {
	case !domain.ValidID(string(t.Slot.ID)) || taken.ids[t.Slot.ID]:
		return errors.New("malformed or repeated")
	case taken.ordinals[a.Ordinal]:
		return fmt.Errorf("ordinal %d is taken", a.Ordinal)
	case a.Ingress.Validate() != nil:
		return a.Ingress.Validate()
	case !a.IsSmartDNS() && a.DNSPort != 0:
		return errors.New("only Smart DNS has a DNS port")
	case !a.IsListener() && !t.Password.IsZero():
		return errors.New("only a LAN proxy has a password")
	case a.IsSmartDNS():
		expected, err := domain.AllocateSmartDNS(taken.lan, a.Ingress, a.Ordinal)
		if err != nil {
			return err
		}
		expected.Unrouted = a.Unrouted
		if a != expected || taken.ports[a.DNSPort] || taken.ports[a.TPROXYPort] || !t.Keys.Host.IsZero() || !t.Keys.Client.IsZero() {
			return errors.New("invalid Smart DNS allocation or port in use")
		}
		if len(t.Rules) > smartdns.MaxRules {
			return domain.ErrTooManyRules
		}
	case a.IsListener() && (a.Ordinal < domain.FirstListenerOrdinal || a.Ordinal > domain.LastListenerOrdinal ||
		a.TPROXYPort != 0 || a.PeerListenPort != 0 || a.Tunnel.IsValid() || a.Keys != domain.SlotKeys{} ||
		!t.Keys.Host.IsZero() || !t.Keys.Client.IsZero()):
		return fmt.Errorf("a LAN slot is on ordinal %d to %d, with nothing of a VPN Client's",
			domain.FirstListenerOrdinal, domain.LastListenerOrdinal)
	case a.IsListener() && (a.Ingress.Password == "") != t.Password.IsZero():
		return errors.New("a LAN proxy's password comes with its reference, and only then")
	case a.IsListener():
		if _, err := domain.AllocateListener(a.Ingress, taken.lan, a.Ordinal); err != nil {
			return err
		}
	case a.IsHost() && taken.hosted:
		return errors.New("a plan holds one host slot at most")
	case a.IsHost() && (!hostAllocation(a) || !t.Keys.Host.IsZero() || !t.Keys.Client.IsZero()):
		return fmt.Errorf("a host slot is on ordinal %d and port %d alone, with nothing of a VPN Client's",
			domain.HostOrdinal, domain.HostTPROXYPort)
	case a.IsHost() && taken.ports[a.TPROXYPort]:
		return fmt.Errorf("port %d is taken", a.TPROXYPort)
	case a.IsHost():
	case a.PeerListenPort == 0 || a.TPROXYPort == 0 || a.PeerListenPort == a.TPROXYPort ||
		taken.ports[a.PeerListenPort] || taken.ports[a.TPROXYPort]:
		return fmt.Errorf("ports %d/%d are missing or taken", a.PeerListenPort, a.TPROXYPort)
	case !a.Tunnel.IsValid() || !a.Tunnel.Addr().Is4():
		return fmt.Errorf("tunnel %s is not an IPv4 prefix", a.Tunnel)
	case t.Keys.Host.IsZero() || a.Keys.ClientPublic == "":
		return errors.New("missing WireGuard keys")
	}
	rules := map[domain.RuleID]bool{}
	for _, r := range t.Rules {
		switch {
		case !domain.ValidID(string(r.ID)) || rules[r.ID]:
			return fmt.Errorf("rule %q is malformed or repeated", r.ID)
		case !validDigest(r.ListDigest) || len(r.Domains)+len(r.IPs) == 0:
			return fmt.Errorf("rule %s holds no list", r.ID)
		}
		rules[r.ID] = true
	}
	for _, r := range t.routes() {
		if err := r.admit(servers, len(t.Rules) > 0); err != nil {
			return err
		}
	}
	bridges, err := normalizeBindings(a.Ingress, t.Bridges)
	if err != nil {
		return err
	}
	if a.IsSmartDNS() {
		t.smart = t.projectSmartDNS()
	}
	t.Bridges, t.Rules, t.CloseOps = bridges, slices.Clone(t.Rules), slices.Clone(t.CloseOps)
	taken.take(a, t.Slot.ID)
	return nil
}

func (p *planned) take(a domain.Allocation, id domain.SlotID) {
	p.ids[id], p.ordinals[a.Ordinal], p.hosted = true, true, p.hosted || a.IsHost()
	if a.IsListener() || a.IsSmartDNS() {
		p.lan = append(p.lan, a)
	}
	if a.IsSmartDNS() {
		p.ports[a.DNSPort] = true
	}
	if !a.IsListener() {
		p.ports[a.TPROXYPort] = true
	}
	if a.IsVPNClient() {
		p.ports[a.PeerListenPort] = true
	}
}

// hostAllocation says a is HostAllocation, whatever a pass last read of its route.
func hostAllocation(a domain.Allocation) bool {
	a.Unrouted = false
	return a == domain.HostAllocation()
}

// WithGeneration numbers a validated plan as the controller sends it.
func (p Plan) WithGeneration(generation uint64) Plan {
	p.generation = generation
	return p
}

// WithHost is p with whose connections its host slot takes. A plan with no host slot takes none.
func (p Plan) WithHost(scope domain.HostScope) Plan {
	p.host = scope
	return p
}

// HostScope is whose connections the plan's host slot takes.
func (p Plan) HostScope() domain.HostScope { return p.host }

// passwdFile names each user the host slot takes, and groupFile unifi-core's group. Tests point each at a
// file of their own.
var (
	passwdFile = "/etc/passwd"
	groupFile  = "/etc/group"
)

// ErrHostOSGroup is a gateway whose /etc/group has no domain.HostOSGroup, or gives it root's gid: the
// host slot can't take unifi-core by group there.
var ErrHostOSGroup = fmt.Errorf("group %s is missing or root's", domain.HostOSGroup)

// HostOSGID is the gid group gives domain.HostOSGroup, never 0: a group that is missing, or root's, is
// ErrHostOSGroup.
func HostOSGID(group string) (uint32, error) {
	data, err := os.ReadFile(group)
	if err != nil {
		return 0, err
	}
	for _, line := range lines(data) {
		fields := strings.Split(line, ":")
		if len(fields) < 3 || fields[0] != domain.HostOSGroup {
			continue
		}
		if gid, err := strconv.ParseUint(fields[2], 10, 32); err == nil && gid != 0 {
			return uint32(gid), nil
		}
		break
	}
	return 0, ErrHostOSGroup
}

// hostOwners is whose connections the plan's host slot takes on this pass: the users passwdFile names of
// its scope, UniFi OS's and Network's always among them, and HostOSGroup's gid as groupFile names it. A
// user the gateway lacks is skipped, and root is never one. A plan with no host slot takes none. A file
// that can't be read, or a group HostOSGID refuses, takes none of what it names, and says why.
func (p Plan) hostOwners() (hostOwners, error) {
	if !slices.ContainsFunc(p.slots, func(t SlotTarget) bool { return t.Slot.Allocation.IsHost() }) {
		return hostOwners{}, nil
	}
	var o hostOwners
	var errs []error
	gid, err := HostOSGID(groupFile)
	if err != nil {
		errs = append(errs, fmt.Errorf("host slot: unifi-core is untaken: %w", err))
	}
	o.gid = gid
	passwd, err := os.ReadFile(passwdFile)
	if err != nil {
		errs = append(errs, fmt.Errorf("host slot: its users are unread: %w", err))
	}
	o.uids = passwdUIDs(passwd, p.host.Users())
	return o, errors.Join(errs...)
}

// passwdUIDs is the uid of each of users that passwd holds, in passwd's order, root's never.
func passwdUIDs(passwd []byte, users []string) []uint32 {
	var uids []uint32
	for _, line := range lines(passwd) {
		fields := strings.Split(line, ":")
		if len(fields) < 3 || !slices.Contains(users, fields[0]) {
			continue
		}
		if uid, err := strconv.ParseUint(fields[2], 10, 32); err == nil && uid != 0 {
			uids = append(uids, uint32(uid))
		}
	}
	return uids
}

// WithPasted is p with the servers the owner pasted, which may dial the LAN. Every other server is a
// feed's, which reaches public addresses alone.
func (p Plan) WithPasted(pasted map[domain.ServerRef]bool) Plan {
	p.pasted = maps.Clone(pasted)
	return p
}

// admit refuses a route a plan of servers can't hold. ruled says its slot has rules.
func (r route) admit(servers map[domain.ServerRef]domain.Server, ruled bool) error {
	server, serving := r.selection.Server()
	if _, have := servers[server]; serving && !have {
		return fmt.Errorf("selected %s has no server", refTag(server))
	}
	p := r.passage
	blocks := r.down() && ruled && p.kind == movePassage
	switch {
	case p.kind == noPassage:
	case !serving && !blocks:
		return errors.New("a passage on a selection that serves no server")
	case p.until.IsZero():
		return errors.New("a passage with no deadline")
	case serving && p.kind == movePassage && (p.from == domain.ServerRef{} || p.from == server):
		return errors.New("a move from no server or from its own selection")
	}
	return nil
}

// validDigest is a SHA-256 in hex, whose first half names a list in a rule tag.
func validDigest(digest string) bool {
	sum, err := hex.DecodeString(digest)
	return err == nil && len(sum) == sha256.Size
}

// tunnelAlive says the slot's VPN Client is connected. Only a client holding its key can
// complete a handshake, and WireGuard rekeys every two minutes while a keepalive runs, so
// one within three minutes means the client is there.
func tunnelAlive(l link, now time.Time) bool {
	return l.up && !l.handshake.IsZero() && now.Sub(l.handshake) < 3*time.Minute
}

// Generation, Slots, Removals, Servers and Pasted read a plan back.
func (p Plan) Generation() uint64 { return p.generation }
func (p Plan) Slots() []SlotTarget {
	slots := slices.Clone(p.slots)
	for i, t := range slots {
		slots[i].Bridges = slices.Clone(t.Bridges)
		for j, b := range t.Bridges {
			slots[i].Bridges[j] = b.clone()
		}
	}
	return slots
}
func (p Plan) Removals() []domain.Slot     { return slices.Clone(p.removals) }
func (p Plan) Servers() []domain.ServerRef { return p.probes() }
func (p Plan) Pasted() []domain.ServerRef {
	return slices.DeleteFunc(p.probes(), func(ref domain.ServerRef) bool { return !p.pasted[ref] })
}

// closing names the gates this plan closes as of now: every slot's that may not be up, given what
// readback last showed, and every removal's. A later pass opens only what the move asked for, since
// a prior past its deadline no longer counts as passing.
func (p Plan) closing(now time.Time, landed map[domain.SlotID]slotShown) []string {
	var gates []string
	for _, t := range p.slots {
		if !t.Slot.Allocation.IsSmartDNS() && !t.mayBeUp(now, landed[t.Slot.ID]) {
			gates = append(gates, gateName(t.Slot.Allocation))
		}
	}
	for _, r := range p.removals {
		if !r.Allocation.IsSmartDNS() {
			gates = append(gates, gateName(r.Allocation))
		}
	}
	return gates
}

// nextDeadline is when the earliest passage in this plan ends. A bridge closes then, and a move
// still on its prior needs a pass then, since only readback can say whether it landed.
func (p Plan) nextDeadline(now time.Time) (time.Time, bool) {
	var next time.Time
	for _, t := range p.slots {
		for _, r := range t.routes() {
			if r.moving(now) && (next.IsZero() || r.passage.until.Before(next)) {
				next = r.passage.until
			}
		}
	}
	return next, !next.IsZero()
}

func (p Plan) target(slot domain.SlotID) (SlotTarget, bool) {
	for _, t := range p.slots {
		if t.Slot.ID == slot {
			return t, true
		}
	}
	return SlotTarget{}, false
}

func (p Plan) probes() []domain.ServerRef {
	return slices.SortedFunc(maps.Keys(p.servers), func(a, b domain.ServerRef) int {
		return cmp.Compare(outboundTag(a), outboundTag(b))
	})
}

// Phase is what the pass's final sample of a slot's gate showed: its pxa link, or the host's rule.
type Phase uint8

const (
	Closed  Phase = iota // Absent, down, or not in our group.
	Ready                // Ours and up: the host's rule in place.
	Unknown              // The sample wasn't whole.
)

type SlotReport struct {
	ListenerBridges    []ListenerBridgeStatus
	SmartDNS           *SmartDNSStatus // Present for a Smart DNS bridge, including when only DNS is serving.
	Slot               domain.SlotID
	Intent             domain.IntentRevision
	Operation          domain.EventID
	Phase              Phase
	Applied            domain.Selection                   // The default route's.
	Rules              map[domain.RuleID]domain.Selection // Each rule's. A down one the core drops is DownBlocked.
	AppliedDigests     map[domain.RuleID]string           // The list each rule holds in the core.
	NetworkEstablished bool                               // A VPN Client's handshake is fresh, or the host's gate is open.
	CoreEpoch          domain.CoreEpoch
	ErrorCode          string
	FlowsClosed        []domain.EventID // The closes this Worker has spent, of those the plan names for the slot.
}

// RefusedServer is a plan server the core cannot be given. It costs the plan only
// that server: a slot that selects it reports ErrorCodeServerRefused, and serves
// its live prior or stays closed.
type RefusedServer struct {
	Server domain.ServerRef
	Reason string // Never quotes a credential.
}

// ErrorCodeServerRefused marks a slot whose selection holds a refused server.
const ErrorCodeServerRefused = "server_refused"

// ErrorCodeRulesetUnwritten marks a slot closed because the core couldn't be given a rule's list.
const ErrorCodeRulesetUnwritten = "ruleset_unwritten"

// ProbeRoute reaches one immutable server revision through the core's single
// probe inbound. The route is a VLESS user whose ID is derived from Server, and a
// routing rule on that user selects Server's outbound. A user ID never names a
// different server, so a stale route cannot be misattributed. Dial is a pure
// client of the inbound's socket and is safe from any goroutine; the wire
// protocol stays private to this package.
type ProbeRoute struct {
	Server     domain.ServerRef
	Epoch      domain.CoreEpoch
	Generation uint64
	inbound    string // The probe inbound's socket.
	user       [16]byte
}

// Topology is what signals may measure right now. Probes holds exactly the routes
// installed and verified in Epoch. A route that leaves Topology is withdrawn first
// and its user removed only after the drain interval, so the signal loop cancels
// probes before the core can reject them.
type Topology struct {
	Epoch      domain.CoreEpoch
	Generation uint64
	CorePID    int // The core unit's MainPID; signals attribute sockets to it.
	// Marks is the server each routed server's mark names, so a socket the core holds is its server's by
	// its SO_MARK alone, whatever address it dials: a hostname, or one another server shares.
	Marks map[uint32]domain.ServerRef
	// Slots is each VPN Client or host slot the read shows the core serving as planned, by the flowMark
	// its inbound's accepted sockets carry. A LAN slot has no inbound socket, so none is here.
	Slots  map[uint32]domain.SlotID
	Probes []ProbeRoute
}

// servers lists every server the topology can attribute counters to.
func (t Topology) servers() []domain.ServerRef {
	var refs []domain.ServerRef
	listed := map[domain.ServerRef]bool{}
	for _, mark := range slices.Sorted(maps.Keys(t.Marks)) {
		if ref := t.Marks[mark]; !listed[ref] {
			listed[ref] = true
			refs = append(refs, ref)
		}
	}
	for _, p := range t.Probes {
		if !listed[p.Server] {
			listed[p.Server] = true
			refs = append(refs, p.Server)
		}
	}
	return refs
}

// Report is the control fact stream to the controller. Each pass sends one and waits
// until the controller takes it.
type Report struct {
	Generation   uint64
	At           time.Time
	Slots        []SlotReport
	Deleted      []domain.SlotID
	Topology     Topology
	Refused      []RefusedServer // Plan servers left out of the core, each alone.
	Capabilities Capabilities
	Core         CoreVersions
	Steps        []string // External changes this pass made, in order. Empty when converged.
	Dropped      []string // What went over a limit since the last report that said so.
	Error        string   // Why the pass stopped short; empty when it converged.
	Gap          bool
}

// Telemetry is the read-only sample stream to the signal loop: cumulative outbound
// counters, stamped with epoch and generation. It bypasses the controller.
// Overflow drops samples and sets Gap on the next one.
type Telemetry struct {
	Signals []domain.Signal
	Gap     bool
}

const (
	defaultPoll       = 10 * time.Second
	drainInterval     = 30 * time.Second
	telemetryInterval = 5 * time.Second
	// maxRepasses bounds immediate re-verification after a pass that changed
	// something, so a fight with another writer degrades to the poll interval.
	maxRepasses = 3
	// readBound is how long state may go unread before every gate closes, since
	// routing can then no longer be proven. A read only fails after a tool or the
	// API has stalled past its own bound: measured tools take about a second under
	// a 1% CPU cap. So it is not load. One stall costs one failed pass, up to one
	// tool bound plus one poll, about 20 s, and rides through with no reconnect. A
	// second failed pass in a row is past 30 s and is no blip. Gates close at most one
	// failed pass after the bound, about 40 s after the last good read.
	readBound = 3 * commandTimeout
)

// readClock remembers the last good read of one source.
type readClock struct{ at time.Time }

// expired records a read's outcome and reports whether the last good read is past
// readBound. A Worker's first read starts the clock even when it fails.
func (c *readClock) expired(err error, now time.Time) bool {
	if err == nil || c.at.IsZero() {
		c.at = now
		return false
	}
	return now.Sub(c.at) >= readBound
}

// drains keeps each probe root that left the plan installed, with its outbound and user but outside
// Topology, until drainInterval has passed or the plan holds it again.
type drains struct {
	last    Plan // The last plan, whose servers are its probe roots.
	leaving map[domain.ServerRef]drained
}

type drained struct {
	until  time.Time
	server domain.Server
	pasted bool // It keeps its mark while it drains.
}

// step moves the drains on to plan at now, and returns the servers still draining.
func (d *drains) step(plan Plan, now time.Time) map[domain.ServerRef]drained {
	if d.leaving == nil {
		d.leaving = map[domain.ServerRef]drained{}
	}
	for ref, server := range d.last.servers {
		if _, kept := plan.servers[ref]; !kept {
			if _, draining := d.leaving[ref]; !draining {
				d.leaving[ref] = drained{until: now.Add(drainInterval), server: server, pasted: d.last.pasted[ref]}
			}
		}
	}
	d.last = plan
	out := map[domain.ServerRef]drained{}
	for ref, l := range d.leaving {
		if _, back := plan.servers[ref]; back || now.After(l.until) {
			delete(d.leaving, ref)
			continue
		}
		out[ref] = l
	}
	return out
}

type Worker struct {
	dns                  smartRuntime
	core                 *xray
	kernel               *kernel
	lockPath             string
	poll                 time.Duration
	drain                drains
	marks                markBook
	remark               []domain.ServerRef // Servers whose outbounds the core holds with a mark marks can't keep, until added again.
	kernelRead, coreRead readClock
	gateReads            map[string]readClock // Each planned link's and the host gate's own state, by gateName.
	backoff              backoffs
	routing              string // What the last pass's plan would route; see fullKey.
	epoch                domain.CoreEpoch
	// drifted holds when a check last failed with the plan and the core unchanged,
	// which only another writer explains. The repair that follows passes the next
	// check whether or not that writer has stopped, so a closed gate waits a poll
	// for a check that proves more: a writer faster than the poll keeps it closed.
	drifted map[domain.SlotID]time.Time
	// verified is each slot as it last read back: its rules' lists, and the routes they served. A slot
	// whose core still holds those lists passes while a rewrite onto newer ones hasn't landed, and a rule
	// moves only to the exit its list was verified on.
	verified map[domain.SlotID]slotShown
	// reordering is each slot whose rules last read as another plan's, with no rewrite landed since. What it
	// matches first is then unverified, so an unread core doesn't keep its gate.
	reordering map[domain.SlotID]bool
	topology   atomic.Pointer[Topology]
	gates      *gates

	wake    chan struct{} // Capacity 1: something a pass should see has changed.
	jobs    chan job      // Capacity 1, newest only: servers awaiting a verdict.
	adopted bool          // The first read of the core has happened.

	diag          flowDiagnostics
	closeRequests chan closeRequest
	destroyFlows  func(ctx context.Context, pid int, mark uint32) (int, error)
	flowsClosed   map[domain.SlotID]map[domain.EventID]closeProgress
	// unbound is each LAN slot's code for why its last bind failed, until one lands or its gate is no
	// longer to open.
	unbound map[domain.SlotID]string
	// activity reads the core's sockets for Activity.
	activity  activityReads
	recording recordingControl
	drops     drops
}

// A retry can reset clients already reconnected on the new path. Retry only the
// protocol that failed, at most closeTries times including the first attempt.
const closeTries = 3

type closeProgress struct {
	tries            int
	tcpDone, udpDone bool
}

func (p closeProgress) spent() bool { return p.tcpDone && p.udpDone || p.tries >= closeTries }

// Several routes can name the same operation. Charge it once per pass.
func (w *Worker) dueCloses(id domain.SlotID, landed []domain.EventID) []domain.EventID {
	due := landed[:0]
	for _, op := range landed {
		if !w.flowsClosed[id][op].spent() && !slices.Contains(due, op) {
			due = append(due, op)
		}
	}
	return due
}

func (w *Worker) triedClose(id domain.SlotID, ops []domain.EventID, tcpDone, udpDone bool) {
	if w.flowsClosed[id] == nil {
		w.flowsClosed[id] = map[domain.EventID]closeProgress{}
	}
	for _, op := range ops {
		p := w.flowsClosed[id][op]
		p.tries++
		p.tcpDone = p.tcpDone || tcpDone
		p.udpDone = p.udpDone || udpDone
		w.flowsClosed[id][op] = p
	}
}

type Options struct {
	OnSmartDNSBlock func(smartdns.BlockEvent)
	Teardown        bool          // Uninstall also retires the guard protecting cached answers.
	DataDir         string        // /data/sidegate; holds the release with the pinned core.
	RunDir          string        // /run/sidegate; the rendered core config and the actor lock.
	Poll            time.Duration // Drift readback interval; zero means 10 s.
	// Diag shares the daemon's socket capabilities across activity, closes and recordings.
	Diag *netdiag.Diag
	// CloseFlows overrides TCP destruction for tests. Tools leave both fields nil.
	CloseFlows func(ctx context.Context, pid int, mark uint32) (int, error)
}

// Open builds a Worker. The controller keeps VPN Clients in step through internal/unifi,
// so to the runtime every planned slot is bound to a client someone else manages.
func Open(options Options) (*Worker, error) {
	switch {
	case options.DataDir == "" || options.RunDir == "":
		return nil, errors.New("runtime needs a data dir and a run dir")
	}
	g := &gates{write: writeLink, rule: writeHostRule}
	w := &Worker{
		core:     newXray(options),
		kernel:   &kernel{gateLock: gateLock(options.RunDir), gates: g, transitions: newDNSTransitions(options.RunDir)},
		lockPath: filepath.Join(options.RunDir, "runtime.lock"),
		poll:     cmp.Or(options.Poll, defaultPoll),
		backoff:  backoffs{},
		drifted:  map[domain.SlotID]time.Time{},
		verified: map[domain.SlotID]slotShown{},
		gates:    g,
		wake:     make(chan struct{}, 1),
		jobs:     make(chan job, 1),

		closeRequests: make(chan closeRequest),
		destroyFlows:  options.CloseFlows,
		flowsClosed:   map[domain.SlotID]map[domain.EventID]closeProgress{},
		unbound:       map[domain.SlotID]string{},
		activity:      kernelActivity,
	}
	if d := options.Diag; d != nil {
		w.diag = d
		w.activity.dump = d.DumpLiveTCP
		w.recording.lookup = d.ConntrackOriginalSource
		if w.destroyFlows == nil {
			w.destroyFlows = d.CloseFlows
		}
	}
	w.dns = newSmartRuntime(options)
	w.dns.onDrop, w.recording.lan.OnDrop = w.drops.add, w.drops.add
	g.listen = bindsListeners(coreSockets(options.RunDir), &w.recording.lan)
	w.core.learned = w.nudge
	return w, nil
}

// Run is the actor. It holds the run-dir lock for its whole life, and every tool
// it runs holds the lock too, so no second process mutates the core or the
// kernel. Run first waits for the lock, so a pass never observes while an earlier
// runtime, or a tool a killed one left running, can still change what it reads,
// and reports the wait once it outlasts any tool's bound. Startup is adoption:
// nothing changes until the first Plan, and the first pass keeps every gate it can
// prove from readback. Plans arrive through intake and verdicts through judging, so
// neither waits for a pass, and a pass waits for neither. Cancellation leaves the core and open gates serving,
// but for the LAN listeners, which are this process's and close with it; teardown is an empty Plan, not exit.
func (w *Worker) Run(ctx context.Context, goals <-chan Plan, reports chan<- Report, telemetry chan<- Telemetry) (runErr error) {
	// Cancellation can arrive while a pass or tool is still unwinding.
	stopRecording := context.AfterFunc(ctx, w.recording.shutdown)
	defer func() {
		stopRecording()
		w.recording.shutdown()
	}()
	lock, err := awaitLock(ctx, w.lockPath, commandTimeout, func() {
		select {
		case reports <- Report{At: time.Now(), Error: "waiting for " + w.lockPath + ": an earlier runtime or a tool it left running holds it"}:
		case <-ctx.Done():
		}
	})
	if err != nil {
		return err
	}
	if lock == nil {
		return nil
	}
	defer lock.Close()
	defer w.gates.closeListeners()
	w.kernel.tools, w.core.tools = newTools(lock), newTools(lock)
	ctx, cancel := context.WithCancel(ctx)
	var actors sync.WaitGroup
	defer w.core.reads.Wait()
	defer actors.Wait()
	defer func() { runErr = errors.Join(runErr, w.stopSmartDNS()) }()
	defer cancel()
	if telemetry != nil {
		actors.Go(func() { w.core.telemetry(ctx, telemetryInterval, w.currentTopology, telemetry) })
	}
	actors.Go(func() { w.intake(ctx, goals) })
	actors.Go(func() { w.judging(ctx) })
	var seen *Plan
	timer := time.NewTimer(w.poll)
	defer timer.Stop()
	repasses := 0
	for {
		select {
		case <-ctx.Done():
			return nil
		case req := <-w.closeRequests:
			report, err := w.closeRequested(req)
			req.reply <- closeResult{report, err}
			continue
		case <-w.wake:
		case <-timer.C:
		}
		target := w.gates.newest()
		if target == nil {
			timer.Reset(w.poll)
			continue
		}
		if target != seen {
			seen, repasses = target, 0
		}
		report, err := w.pass(ctx, target)
		if err != nil {
			report.Error = err.Error()
		}
		report.Dropped = w.drops.lines(time.Now())
		select {
		case reports <- report:
		case <-ctx.Done():
			return nil
		}
		next := w.poll
		if len(report.Steps) > 0 && repasses < maxRepasses {
			next, repasses = 0, repasses+1
		} else if len(report.Steps) == 0 {
			repasses = 0
		}
		timer.Reset(next)
	}
}

// intake takes every plan as it arrives, so a closure never waits for a pass. It closes what the
// plan closes with one ioctl, and at any passage's deadline it closes that slot the same way unless a
// read has shown its move landed, however long a pass is blocked. It wakes a pass then too, which is
// what opens the replacement. It closes only links in our group: a removed slot's name can belong to
// another program's link. A failed close of a link that may not exist proves nothing: the pass reads
// every link and closes it again.
func (w *Worker) intake(ctx context.Context, goals <-chan Plan) {
	deadline := time.NewTimer(time.Hour)
	deadline.Stop()
	defer deadline.Stop()
	for {
		var arrived *Plan
		select {
		case <-ctx.Done():
			return
		case p := <-goals:
			arrived = &p
		case <-deadline.C:
		}
		deadline.Stop()
		if next := w.gates.take(arrived); !next.IsZero() {
			deadline.Reset(time.Until(next))
		}
		w.nudge()
	}
}

func (w *Worker) nudge() {
	select {
	case w.wake <- struct{}{}:
	default:
	}
}

// judging owns the verdicts and runs one job at a time, so a slow or wedged `xray run -test` costs
// new servers their routes and nothing else. Only new verdicts wake the loop: a binary that can't
// run fails at once, and its job comes back with the next poll.
func (w *Worker) judging(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case j := <-w.jobs:
			for _, servers := range []map[domain.ServerRef]domain.Server{j.serving, j.rest} {
				if len(servers) == 0 {
					continue
				}
				learned, err := w.core.judge(ctx, servers)
				if learned {
					w.nudge()
				}
				if err != nil {
					break
				}
			}
		}
	}
}

// job is the servers awaiting a verdict. The ones a slot would serve on are judged and published
// first, so no slot waits on the rest. After an upgrade onto another core the rest is every other
// server, and each refusal among them costs config tests of its own.
type job struct {
	serving, rest map[domain.ServerRef]domain.Server
}

// job splits waiting into the servers a route would serve on, its selection or its live prior, and
// the rest.
func (p Plan) job(waiting map[domain.ServerRef]domain.Server, now time.Time) job {
	j := job{serving: map[domain.ServerRef]domain.Server{}, rest: maps.Clone(waiting)}
	for _, t := range p.slots {
		for _, r := range t.routes() {
			for _, ref := range r.servers(now) {
				if server, waits := j.rest[ref]; waits {
					j.serving[ref] = server
					delete(j.rest, ref)
				}
			}
		}
	}
	return j
}

// loadedBy lists the plan servers a running core of the pinned binary already loaded.
func loadedBy(obs coreObservation, plan Plan) map[domain.ServerRef]domain.Server {
	loaded := map[domain.ServerRef]domain.Server{}
	if !obs.Running || obs.Outdated {
		return loaded
	}
	outbounds := setOf(obs.outbounds)
	for ref, server := range plan.servers {
		if outbounds[outboundTag(ref)] {
			loaded[ref] = server
		}
	}
	return loaded
}

func (w *Worker) sendJob(j job) {
	select {
	case <-w.jobs:
	default:
	}
	w.jobs <- j
}

// adopt runs before the first pass that can read the core. The running core already loaded every
// plan server it holds an outbound for, so those count as judged and a daemon restart removes
// nothing, and each keeps the mark the config the last process wrote gives it, so none is added again
// for a new one. A core that isn't the pinned binary vouches for nothing: after an upgrade onto another
// core, what the old one holds waits for the pinned one like any new server. A nil result means the
// core can't be read yet, and then nothing can be called unjudged.
func (w *Worker) adopt(ctx context.Context, c *corePass, plan Plan, now time.Time) (*verdicts, error) {
	if !w.adopted {
		obs, err := c.inventory(ctx)
		if err != nil {
			return nil, err
		}
		w.adopted = true
		book := w.core.current().loaded(loadedBy(obs, plan))
		w.core.judged.Store(&book)
		if obs.Running && !obs.unfit {
			held := map[domain.ServerRef]bool{}
			for ref := range plan.servers {
				held[ref] = plan.pasted[ref]
			}
			for ref, l := range w.drain.leaving {
				if !now.After(l.until) {
					held[ref] = l.pasted
				}
			}
			w.remark = w.marks.adopt(readMarks(w.core.configPath), held, obs.outbounds, now)
		}
	}
	book := w.core.current()
	return &book, nil
}

func (w *Worker) currentTopology() Topology {
	if t := w.topology.Load(); t != nil {
		return *t
	}
	return Topology{}
}

// gate is what one slot's gate may do, from the current readback alone. No rewrite
// budget is among its inputs: rewrites repair what the check cannot see, and a gate
// follows the check whether or not one could run.
type gate struct {
	up          bool
	wanted      bool      // The plan serves this slot.
	blind       bool      // State has gone unread past readBound.
	coreRead    bool      // The core was read, so the core's fields below mean something. A refuted slot reads as read.
	kernelRead  bool      // The kernel was read, so ingress and plumbed mean something.
	unread      bool      // Its own link or rule wasn't, so plumbed says nothing.
	ingress     bool      // Its iif unreachable rule holds, so a foreign iptables flush drops traffic and the repair needs no reconnect.
	passed      bool      // Readback shows the core serving every route as planned, and no add of the slot failed.
	routine     bool      // This pass is the first to see what a rewrite would write, so nothing has had a chance to apply it.
	order       ruleOrder // Whose rules readback shows, and in whose order. A move keeps no gate up on any but the plan's.
	onInstalled bool      // Readback shows the core routing each route only to its selection or a live prior, by exact tag.
	moving      bool      // A route's passage is before its deadline.
	stays       bool      // Unread, it may stay up: on what the gates vouch for, at the gate's own clock.
	plumbed     bool      // Its kernel plumbing reads back complete.
	settled     bool      // No check has failed by drift within a poll; see Worker.drifted.
}

// keep decides before this pass repairs anything. A failed check closes the gate,
// unless the plan just moved or a move is landing: a switch or a credential rotation
// never drops the tunnel, and open below judges it once the core has been given the plan. Neither excuses
// rules in an order no read has verified.
func (g gate) keep() bool { return g.up && g.mayKeep() }

// A held LAN listener may retry its last failed socket while its core
// proof stands, even when no bridge is currently bound.
func (g gate) mayKeep() bool {
	return g.wanted && !g.blind && (g.ingress || !g.kernelRead) &&
		(g.passed || g.onInstalled && (g.moving && g.order == orderPlanned || g.routine && g.order != orderUnknown) || !g.coreRead && g.stays)
}

// open decides after this pass has repaired what it can. What could not be read
// within the bound changes nothing while the gate may stay: an open gate stays, and a
// closed one waits. A move that hasn't landed by its deadline closes the gate, unless
// the gates still vouch for it on its Selection.
func (g gate) open() bool {
	switch {
	case !g.wanted || g.blind:
		return false
	case !g.coreRead:
		return g.up && g.stays
	case !g.passed:
		return g.up && g.moving && g.onInstalled && g.order == orderPlanned
	case !g.kernelRead || g.unread:
		return g.up
	}
	return g.plumbed && (g.up || g.settled)
}

// pass is one level-triggered reconcile: read back the kernel and the core, close
// every gate whose check fails, converge the closed plumbing, repair the core, then
// check again and set every gate from that check. Readback cannot prove the core
// routes as planned (see routed), and its routing is ours alone, so routing is
// rewritten from the plan before a closed gate opens and after any failed check, as
// each slot's backoff allows. A gate does not wait for that rewrite.
func (w *Worker) pass(ctx context.Context, planned *Plan) (Report, error) {
	plan := *planned
	now := time.Now()
	report := Report{Generation: plan.generation, At: now}
	// Only Smart DNS needs the kernel ahead of the first core inventory.
	base := plan.kernel(func(SlotTarget) bool { return false }, true)
	base.linksLater = true
	spec := w.kernel.render(base)
	dnsPass := len(spec.bridges) > 0 || len(w.dns.bound) > 0 || w.dns.options.Teardown ||
		slices.ContainsFunc(plan.removals, func(s domain.Slot) bool { return s.Allocation.IsSmartDNS() })
	var have kernelObs
	var dnsErr error
	if dnsPass {
		have, dnsErr = w.prepareSmartDNS(ctx, planned, &report, base, spec)
	}
	c := w.corePass()
	book, adoptErr := w.adopt(ctx, c, plan, now)
	cp, listErr := w.core.provide(w.corePlan(plan, now, book), w.verified)
	full := fullKey(cp)
	routine := full != w.routing
	w.routing = full
	w.forgetClosed(plan)
	var judgeErr error
	refused := map[domain.ServerRef]bool{}
	if book != nil {
		judgeErr = book.err
		for _, ref := range slices.SortedFunc(maps.Keys(plan.servers), func(a, b domain.ServerRef) int { return cmp.Compare(outboundTag(a), outboundTag(b)) }) {
			if v := book.of[ref]; v.state == verdictRefused {
				refused[ref] = true
				report.Refused = append(report.Refused, RefusedServer{Server: ref, Reason: v.reason})
			}
		}
		if len(cp.Waiting) > 0 {
			w.sendJob(plan.job(cp.Waiting, now))
		}
	}

	owners, ownersErr := plan.hostOwners()
	if !dnsPass {
		have = w.kernel.observe(ctx, spec)
	}
	w.kernel.readLinks(ctx, spec, &have)
	core := coreObservation{readErr: adoptErr}
	if adoptErr == nil {
		core = c.read(ctx, cp)
	}
	read := time.Now()
	kernelBlind, coreBlind := w.kernelRead.expired(have.readErr, read), w.coreRead.expired(core.readErr, read)
	blind := w.blindGates(plan, have, read)
	if w.dns.guardUntil.IsZero() && slices.Contains(have.rules, smartDNSGuardRule()) {
		w.dns.guardUntil = now.Add(smartdns.DefaultTTL + smartdns.DefaultGrace)
	}
	problems := append([]error{judgeErr, listErr, ownersErr}, have.failures()...)
	problems = append(problems, core.readErr, dnsErr, w.kernel.transitions.observe(have))
	if len(w.dns.bound) != 0 {
		base.local, base.owners = have.local, owners
		guards := guarded(w.shape(base, have, false), have)
		problems = append(problems, w.syncSmartDNS(planned, cp, c.view, core.readErr, false, guards))
	}
	if kernelBlind || coreBlind {
		problems = append(problems, fmt.Errorf("core-dependent gates closed: state unread for over %s", readBound))
	} else {
		for _, name := range slices.Sorted(maps.Keys(blind)) {
			problems = append(problems, fmt.Errorf("gate %s closed: its state unread for over %s", name, readBound))
		}
	}
	wanted := func(t SlotTarget) bool {
		return slices.ContainsFunc(cp.Slots, func(s coreSlot) bool { return s.ID == t.Slot.ID })
	}
	gateOf := func(t SlotTarget) gate {
		a := t.Slot.Allocation
		up, _ := have.gate(a)
		kernelRead := have.readErr == nil
		// A slot an add failed on is read, whatever its tags say: nothing may be bound behind them.
		refuted := c.view.claim(t.Slot.ID) == claimRefuted
		coreRead := core.readErr == nil && !refuted
		// A pass can outlast a deadline, so the deadline is read when the gate is.
		at := time.Now()
		g := gate{
			up: up, wanted: wanted(t), blind: kernelBlind || coreBlind || blind[gateName(a)], coreRead: coreRead || refuted,
			kernelRead: kernelRead, unread: have.unread[gateName(a)] != nil,
			ingress: kernelRead && (a.IsHost() || slices.Contains(have.rules, ingressRule(linkName(a)))), passed: coreRead && passedNow(t, core, at), routine: routine,
			onInstalled: coreRead && onInstalled(t, core, at, routine), moving: t.moving(at), order: core.order[t.Slot.ID],
			stays:   !w.reordering[t.Slot.ID] && t.mayBeUp(at, w.gates.vouches(t.Slot.ID)),
			plumbed: kernelRead && ready(spec, have, t.Slot.ID), settled: now.Sub(w.drifted[t.Slot.ID]) >= w.poll,
		}
		if a.IsListener() {
			// A LAN slot's gate is its listener, which has no plumbing of its own: it waits only for the
			// core's guards, the one part of the kernel it stands on.
			g.up, g.kernelRead, g.ingress = w.gates.listening(gateName(a)), have.chainsRead, true
			g.plumbed = have.chainsRead && guarded(spec, have)
		}
		return g
	}
	if core.readErr == nil {
		w.observeChecks(plan, wanted, rulesKey(cp), routine, core, now)
		w.observeOrder(core)
	}
	w.gated(plan, have)

	// The core's listeners stay guarded while it may run, until teardown has stopped it. A slot's DROPs
	// spare the gateway's own addresses as the newest kernel read names them.
	specOf := func(open func(SlotTarget) bool) kernelSpec {
		want := plan.kernel(func(t SlotTarget) bool { return !t.Slot.Allocation.IsSmartDNS() && open(t) }, !cp.empty() || core.Running || core.readErr != nil)
		want.local, want.addrs, want.owners, want.blind = have.local, have.addrs, owners, kernelBlind || coreBlind || blind[hostGate]
		spec := w.shape(want, have, false)
		spec.deferSmartNotrack(have)
		return spec
	}
	steps, keepErrs := w.keepListeners(plan, func(t SlotTarget) bool { return gateOf(t).mayKeep() })
	report.Steps = append(report.Steps, steps...)
	problems = append(problems, keepErrs...)
	spec = specOf(func(t SlotTarget) bool { return gateOf(t).keep() })
	have, steps, err := w.kernel.converge(ctx, spec, have, nil)
	w.gated(plan, have)
	report.Steps = append(report.Steps, steps...)
	problems = append(problems, err, w.kernel.transitions.observe(have))

	// The core runs only while its guards read back first in OUTPUT.
	if (!cp.empty() || core.Running) && !guarded(spec, have) {
		problems = append(problems, w.holdCore(ctx, c, cp, &core, &report))
	} else if core.readErr == nil {
		problems = append(problems, w.repairCore(ctx, c, plan, cp, &core, &report, wanted, now)...)
	}
	if core.readErr == nil {
		w.gates.publish(c.view.claims())
	}

	spec = specOf(func(t SlotTarget) bool { return gateOf(t).open() })
	have, steps, err = w.kernel.converge(ctx, spec, have, w.opening(c, planned, cp, core))
	w.gated(plan, have)
	report.Steps = append(report.Steps, steps...)
	problems = append(append(problems, err), have.failures()...)
	keepErr := keepWANGuard(w.dns.options.DataDir, spec, have)
	have.wanLeft = keepErr != nil || wanGuardLeft(w.dns.options.DataDir, spec, have)
	problems = append(problems, keepErr)
	problems = append(problems, core.readErr, w.kernel.transitions.observe(have), w.dns.flushIPs(have), w.syncSmartDNS(planned, cp, c.view, core.readErr, true, guarded(spec, have)))
	// Flows close only once the core and the kernel both read after repair. A LAN slot's sessions are
	// this process's, so they wait for the core's read alone.
	if core.readErr == nil {
		steps, closeErrs := w.closeFlows(ctx, c, plan, cp, have)
		report.Steps = append(report.Steps, steps...)
		problems = append(problems, closeErrs...)
	}
	// One read once the closes have run, when anything since the newest good read keeps a claim from
	// standing: a relisten, a failed add, another start named, or an answer against a shown slot.
	rechecked := core.readErr == nil && have.readErr == nil && c.view.stale()
	if rechecked {
		core = c.read(ctx, cp)
		problems = append(problems, core.readErr)
	}
	// A slot an add failed on closes in this pass, whatever its last read showed.
	for _, t := range plan.slots {
		if !t.Slot.Allocation.IsSmartDNS() && c.view.claim(t.Slot.ID) == claimRefuted {
			_, err := w.gates.close(gateName(t.Slot.Allocation))
			problems = append(problems, err)
		}
	}
	// LAN listeners open last, after their closes: one a close just ended comes back in this pass, with
	// no session left on the path the close was for.
	steps, listenErrs := w.openListeners(ctx, planned, func(t SlotTarget) bool { return gateOf(t).open() }, w.confirm(c, planned, cp, core))
	report.Steps = append(report.Steps, steps...)
	problems = append(problems, listenErrs...)
	problems = append(problems, w.syncSmartDNS(planned, cp, c.view, core.readErr, rechecked, guarded(spec, have)))
	links, err := w.kernel.sample()
	w.sampled(plan, links)
	w.verify(plan, c.view)
	problems = append(problems, err)
	report = w.finish(report, plan, cp, refused, core, have, c.view, links, coreBlind)
	w.recording.reconciled(cp, core, report.Steps)
	return report, joinOnce(problems)
}

// blindGates is each planned gate, a link or the host's rule, whose own state has gone unread past
// readBound. The others stay on theirs.
func (w *Worker) blindGates(plan Plan, have kernelObs, now time.Time) map[string]bool {
	reads, blind := map[string]readClock{}, map[string]bool{}
	for _, t := range plan.slots {
		if a := t.Slot.Allocation; a.IsVPNClient() || a.IsHost() {
			name := gateName(a)
			clock := w.gateReads[name]
			if clock.expired(cmp.Or(have.readErr, have.unread[name]), now) {
				blind[name] = true
			}
			reads[name] = clock
		}
	}
	w.gateReads = reads
	return blind
}

// spentCloses is the operations of slot whose close is spent, in order.
func (w *Worker) spentCloses(slot domain.SlotID) []domain.EventID {
	var spent []domain.EventID
	for op, progress := range w.flowsClosed[slot] {
		if progress.spent() {
			spent = append(spent, op)
		}
	}
	slices.Sort(spent)
	return spent
}

// removedFlows is the operation a removal closes under. A removal has no event of its own.
const removedFlows domain.EventID = "removed"

// forgetClosed drops the closes the plan no longer names. A controller names one until a report shows it
// spent, so one that is gone comes back under another operation.
func (w *Worker) forgetClosed(plan Plan) {
	named := map[domain.SlotID][]domain.EventID{}
	for _, t := range plan.slots {
		named[t.Slot.ID] = t.operations()
	}
	for _, r := range plan.removals {
		named[r.ID] = []domain.EventID{removedFlows}
	}
	for id, closed := range w.flowsClosed {
		maps.DeleteFunc(closed, func(op domain.EventID, _ closeProgress) bool { return !slices.Contains(named[id], op) })
		if len(closed) == 0 {
			delete(w.flowsClosed, id)
		}
	}
}

// verify keeps each slot as it reads back, as the pass can still claim it.
func (w *Worker) verify(plan Plan, v *view) {
	planned := map[domain.SlotID]bool{}
	for _, t := range plan.slots {
		planned[t.Slot.ID] = true
		if v.claim(t.Slot.ID) == claimShown {
			w.verified[t.Slot.ID] = v.read.Applied[t.Slot.ID]
		}
	}
	maps.DeleteFunc(w.verified, func(id domain.SlotID, _ slotShown) bool { return !planned[id] })
}

// closeFlows ends the open connections of each slot its plan asks about, once per operation and only
// once readback shows what the operation owes, so a client reconnecting at once takes the new path. The
// operations of one slot that land together are one close. Each slot is judged at its own turn against
// the view as it stands then. A slot the core serves lands while the view claims it and the kernel read
// shows its link up: a route's operation on its Selection, or on the core's drop when it is down, and
// the rules' own once the core holds every list. A closed slot and a removal land while the link reads
// down and no other start was named. A served slot that lands reads the core's start first, and is
// judged again on what that read leaves, so a close is spent only on the start its claim stands on. Its
// UDP sessions end with their inbound, and its TCP connections by their mark, on the process the view
// read. A crash before this leaves flows draining or, while the move is still pending, closes them on
// restart. A later pass retries only the failed part when the operation is still landed. An unsupported
// TCP reset is final. A LAN slot's sessions are this process's, every one of them through its
// listener, so its close is the listener's, which ends them all, and the pass that made it opens the
// listener again. One the listener doesn't hold has no session to end: its operation lands on the claim
// alone, or on the slot's being closed, and is spent with nothing to do. Every other slot's close waits
// for have to be a whole read after repair.
func (w *Worker) closeFlows(ctx context.Context, c *corePass, plan Plan, cp corePlan, have kernelObs) ([]string, []error) {
	v := c.view
	var steps []string
	var errs []error
	closeOne := func(id domain.SlotID, a domain.Allocation, landed func(up, ended bool) []domain.EventID) {
		if a.IsSmartDNS() {
			bindings := w.dns.forSlot(id)
			shown := len(bindings) > 0
			for _, b := range bindings {
				shown = shown && b.verified != nil && (!b.verified.needsCore() || v.claim(id) == claimShown)
			}
			if t, ok := plan.target(id); ok && t.inert() {
				status, _ := w.smartStatus(t, have)
				shown = status.DNSReady
			}
			if t, ok := plan.target(id); ok && t.Selection.IsDirect() {
				shown = shown && !slices.ContainsFunc(t.Bridges, func(b BridgeBinding) bool { return have.heldOffWAN(b.Bridge, a.Ingress) })
			}
			ops := w.dueCloses(id, landed(shown, len(bindings) == 0))
			if len(ops) > 0 {
				if len(bindings) > 0 {
					for _, b := range bindings {
						b.relay.CloseSessions()
					}
					steps = append(steps, fmt.Sprintf("closed Smart DNS sessions slot=%s", id))
				}
				w.triedClose(id, ops, true, true)
			}
			return
		}
		if a.IsListener() {
			steps, errs = w.closeSessions(id, gateName(a), v.claim(id) == claimShown, landed, steps, errs)
			return
		}
		if have.readErr != nil || have.unread[gateName(a)] != nil {
			return
		}
		due := func() []domain.EventID {
			up, _ := have.gate(a)
			ops := landed(up && v.claim(id) == claimShown, !up && v.since == nil && v.read != nil)
			return w.dueCloses(id, ops)
		}
		ops := due()
		if len(ops) == 0 {
			return
		}
		i := slices.IndexFunc(cp.Slots, func(s coreSlot) bool { return s.ID == id })
		var before *domain.CoreEpoch
		if i >= 0 {
			epoch, err := c.start(ctx)
			before = known(epoch, err)
			if ops = due(); len(ops) == 0 {
				return
			}
		}
		var names []string
		var needTCP, needUDP bool
		for _, op := range ops {
			names = append(names, string(op))
			p := w.flowsClosed[id][op]
			needTCP = needTCP || !p.tcpDone
			needUDP = needUDP || !p.udpDone
		}
		named := strings.Join(names, ",")
		resetUDP := needUDP && i >= 0
		resetTCP := needTCP && v.read.Running && w.destroyFlows != nil
		tcp, udp := "skipped", "skipped"
		tcpDone, udpDone := true, true
		if resetUDP {
			udp = "true"
			if err := c.relisten(ctx, cp.Slots[i], before); err != nil {
				udp, udpDone = "failed", false
				errs = append(errs, fmt.Errorf("relisten %s for %s: %w", id, named, err))
			}
		}
		if resetTCP {
			n, err := w.destroyFlows(ctx, v.read.PID, flowMark(a))
			switch {
			case errors.Is(err, netdiag.ErrUnsupported):
				tcp = "unsupported"
			case err != nil:
				tcp, tcpDone = fmt.Sprintf("failed closed=%d", n), false
				errs = append(errs, fmt.Errorf("close flows of %s for %s: %w", id, named, err))
			default:
				tcp = strconv.Itoa(n)
			}
		}
		if resetTCP || resetUDP {
			steps = append(steps, fmt.Sprintf("closed flows slot=%s op=%s tcp=%s udp=%s", id, named, tcp, udp))
		}
		w.triedClose(id, ops, tcpDone, udpDone)
	}
	for _, t := range plan.slots {
		closeOne(t.Slot.ID, t.Slot.Allocation, func(shown, ended bool) []domain.EventID {
			var applied slotShown
			if shown {
				if v.read != nil {
					applied = v.read.Applied[t.Slot.ID]
				}
				if t.Slot.Allocation.IsSmartDNS() {
					applied = t.smartApplied(applied)
				}
			}
			return t.landed(shown, applied, ended)
		})
	}
	for _, r := range plan.removals {
		closeOne(r.ID, r.Allocation, func(_, ended bool) []domain.EventID {
			if !ended {
				return nil
			}
			return []domain.EventID{removedFlows}
		})
	}
	return steps, errs
}

// landed is the operations of t that land: on applied while shown says a claim stands on it, and where
// the slot is closed once its link has ended.
func (t SlotTarget) landed(shown bool, applied slotShown, ended bool) []domain.EventID {
	var ops []domain.EventID
	ended = ended && t.closed()
	for _, r := range t.routes() {
		if r.closes != "" && (shown && r.landed(applied.routes[r.rule]) || ended && r.down()) {
			ops = append(ops, r.closes)
		}
	}
	if shown && applied.holds(t) || ended {
		ops = append(ops, t.CloseOps...)
	}
	return ops
}

// opening opens a slot's gate for planned. The core can die or change between the pass's readback,
// verified, and a link up, so the opening re-reads it under the gate lock and opens only on the same
// running core, still applied. A plan or a deadline can close the slot while it reads, so gates judges
// what it read against the newest plan and the clock as it writes the link up. One already closed reads
// nothing, so a stalled core holds up no pass behind it. The backoff records each up it lands, because
// the link can close again before any read shows it up.
func (w *Worker) opening(c *corePass, planned *Plan, cp corePlan, verified coreObservation) openFunc {
	confirm := w.confirm(c, planned, cp, verified)
	return func(ctx context.Context, slot domain.SlotID) error {
		shown, err := confirm(ctx, slot)
		if err != nil {
			return err
		}
		if err := w.gates.open(planned, slot, shown); err != nil {
			return err
		}
		w.backoff.gated(slot, true)
		return nil
	}
}

// confirmFunc is an opening's confirmation: what a fresh read shows slot applied on, once it has shown
// the core verified still running and serving it as planned.
type confirmFunc func(ctx context.Context, slot domain.SlotID) (slotShown, error)

// confirm re-reads the core for an opening of planned: no read when a newer plan or a deadline already
// holds the slot closed, and else what the same running core as verified shows it applied on.
func (w *Worker) confirm(c *corePass, planned *Plan, cp corePlan, verified coreObservation) confirmFunc {
	return func(ctx context.Context, slot domain.SlotID) (slotShown, error) {
		if err := w.gates.stale(planned, slot); err != nil {
			return unclaimed, err
		}
		now, err := c.observe(ctx, cp)
		target, _ := planned.target(slot)
		switch {
		case err != nil:
			return unclaimed, err
		case !now.Running || now.Epoch != verified.Epoch || now.PID != verified.PID:
			return unclaimed, fmt.Errorf("core changed before %s opened: epoch %q pid %d, verified %q pid %d",
				slot, now.Epoch, now.PID, verified.Epoch, verified.PID)
		case !passedNow(target, now, time.Now()):
			return unclaimed, fmt.Errorf("slot %s no longer reads back as applied", slot)
		}
		return now.Applied[slot], nil
	}
}

// errUnguarded is why a core whose guards don't read back neither runs nor starts.
var errUnguarded = errors.New("the core's guards don't read back first in OUTPUT, so the core stays stopped")

// holdCore keeps the core stopped while its guards don't read back: one that may run is stopped, and
// one stopped isn't started. It leaves the core as last read in core.
func (w *Worker) holdCore(ctx context.Context, c *corePass, cp corePlan, core *coreObservation, report *Report) error {
	if core.readErr == nil && core.state.stopped() {
		return errUnguarded
	}
	if err := c.systemctl(ctx, "stop"); err != nil {
		return errors.Join(errUnguarded, err)
	}
	report.Steps = append(report.Steps, "core stop")
	*core = c.read(ctx, cp)
	return errUnguarded
}

// repairCore asks the core for the rewrites each slot's backoff allows and converges
// it on cp, leaving the core as last read in core. A rewrite is of every slot's rules,
// so one that lands answers each slot that owes one, whichever asked.
func (w *Worker) repairCore(ctx context.Context, c *corePass, plan Plan, cp corePlan, core *coreObservation, report *Report, wanted func(SlotTarget) bool, now time.Time) []error {
	var owing, passing []domain.SlotID
	var held []error
	asked := false
	for _, t := range plan.slots {
		id := t.Slot.ID
		owed, due := w.backoff.due(id, now)
		if !wanted(t) || !owed {
			continue
		}
		owing = append(owing, id)
		if !due {
			held = append(held, w.backoff.held(id))
			continue
		}
		asked = true
		if _, passes := core.Applied[id]; passes {
			passing = append(passing, id)
		}
	}
	epoch := core.Epoch
	after, steps, err := c.reconcile(ctx, cp, *core, asked || w.recording.rewrite(cp, epoch))
	*core = after
	report.Steps = append(report.Steps, steps...)
	if slices.Contains(steps, routingStep) {
		clear(w.reordering)
	}
	if after.readErr == nil {
		w.observeOrder(after)
	}
	// A core that just started read its routing from the plan, which answers a rewrite.
	started := slices.Contains(steps, coreStartStep) || slices.Contains(steps, coreRestartStep)
	w.remark = slices.DeleteFunc(w.remark, func(ref domain.ServerRef) bool { return started || slices.Contains(c.remarked, ref) })
	if started {
		epoch = after.Epoch
	}
	if started || slices.Contains(steps, routingStep) {
		for _, id := range owing {
			w.backoff.rewritten(id, epoch)
		}
		return []error{err}
	}
	for _, id := range passing {
		w.backoff.missed(id, now)
	}
	return append(held, err)
}

// joinOnce joins errs, each distinct message once: one failed read shows in every
// list that met it.
func joinOnce(errs []error) error {
	seen := map[string]bool{}
	var out []error
	for _, err := range errs {
		if err != nil && !seen[err.Error()] {
			seen[err.Error()] = true
			out = append(out, err)
		}
	}
	return errors.Join(out...)
}

// passedNow says readback shows the core serving what the plan allows at this moment. A core plan
// made before a deadline can put a slot on its prior while the Selection awaits a verdict, and that
// stops counting at the deadline, whenever the pass that made it ends.
func passedNow(t SlotTarget, core coreObservation, now time.Time) bool {
	applied, ok := core.Applied[t.Slot.ID]
	return ok && t.mayBeUp(now, applied)
}

// onInstalled reports whether readback shows slot t routing each route only to live outbounds of its
// selection or, until its deadline, its prior. It compares exact tags, because every server with a
// probe route is in the plan, so a check against the plan would permit anything. A flip between a server
// and the WAN changes the routing, so this counts only for the pass that first sees it. Either end of a
// flip is somewhere the owner just asked for, so the flip never drops the tunnel. A slot with rules
// drops a route that is down, and leaves the drop the same way. A rule the core doesn't have yet routes
// nothing, which only the pass that first plans it takes for installed.
func onInstalled(t SlotTarget, core coreObservation, now time.Time, routine bool) bool {
	for _, r := range t.routes() {
		serving, read := core.Serving[domain.RouteKey{Slot: t.Slot.ID, Rule: r.rule}]
		if r.rule != "" && !read && routine {
			continue
		}
		if len(serving) == 0 {
			return false
		}
		if r.selection.OffVPN() {
			continue
		}
		want := []string{directTag}
		if len(t.Rules) > 0 {
			want = append(want, blockTag)
		}
		if server, ok := r.selection.Server(); ok {
			want = append(want, outboundTag(server))
		}
		if prior, held := r.held(now); held {
			want = append(want, outboundTag(prior))
		}
		if slices.ContainsFunc(serving, func(tag string) bool { return !slices.Contains(want, tag) }) {
			return false
		}
	}
	return true
}

// observeChecks records each planned slot's check in its backoff, and any drift.
func (w *Worker) observeChecks(plan Plan, wanted func(SlotTarget) bool, routing string, routine bool, core coreObservation, now time.Time) {
	planned := map[domain.SlotID]bool{}
	for _, t := range plan.slots {
		if !wanted(t) {
			continue
		}
		_, passed := core.Applied[t.Slot.ID]
		planned[t.Slot.ID] = true
		c, made := core.checks[t.Slot.ID]
		if !made {
			c = checkUnmade // No core runs.
		}
		w.backoff.observe(t.Slot.ID, routing, core.Epoch, c, now)
		if !passed && !routine && core.Running && core.Epoch == w.epoch {
			w.drifted[t.Slot.ID] = now
		}
	}
	w.backoff.retain(planned)
	maps.DeleteFunc(w.drifted, func(id domain.SlotID, _ time.Time) bool { return !planned[id] })
	w.epoch = core.Epoch
}

// observeOrder keeps which slots a good read shows on rules other than the plan's.
func (w *Worker) observeOrder(core coreObservation) {
	w.reordering = map[domain.SlotID]bool{}
	for id, order := range core.order {
		w.reordering[id] = order != orderPlanned
	}
}

// sampled records each planned slot's gate in its backoff as the final sample shows it: the links it
// shows ours. A sample that wasn't whole records nothing. A LAN slot's gate is its listener, which the
// gates always know.
func (w *Worker) sampled(plan Plan, links map[string]linkSample) {
	for _, t := range plan.slots {
		if a := t.Slot.Allocation; a.IsSmartDNS() {
			continue // A daemon DNS gate's state says nothing about the core.
		} else if a.IsListener() {
			w.backoff.gated(t.Slot.ID, w.gates.listening(gateName(a)))
		} else if l := links[gateName(a)]; l.ours {
			w.backoff.gated(t.Slot.ID, l.up)
		}
	}
}

// gated records each planned slot's gate in its backoff as a kernel read shows it. A link the read
// stopped short of is unknown, and records nothing. A LAN slot's listener is recorded as it stands.
func (w *Worker) gated(plan Plan, have kernelObs) {
	for _, t := range plan.slots {
		if a := t.Slot.Allocation; a.IsSmartDNS() {
			continue // A daemon DNS gate's state says nothing about the core.
		} else if a.IsListener() {
			w.backoff.gated(t.Slot.ID, w.gates.listening(gateName(a)))
		} else if up, read := have.gate(a); read {
			w.backoff.gated(t.Slot.ID, up)
		}
	}
}

// kernel is the kernel's target. A LAN slot, planned or removed, has nothing in it: its gate is a
// listener of this process, and the core's guards cover what its sessions dial.
func (p Plan) kernel(open func(SlotTarget) bool, core bool) kernelWant {
	want := kernelWant{core: core}
	for _, t := range p.slots {
		if t.Slot.Allocation.IsListener() {
			continue
		}
		reason, down := t.Selection.Down()
		slot := plumbing{Slot: t.Slot.ID, Allocation: t.Slot.Allocation, HostKey: t.Keys.Host, Open: open(t),
			Refused: down && reason == domain.PlumbingUnavailable}
		if slot.Allocation.IsSmartDNS() {
			slot.domains, slot.ips = t.hasDomains(), t.ipEnabled()
			slot.nonDirect = !t.Selection.IsDirect()
			for _, bridge := range t.Bridges {
				slot.bridge = bridge
				want.slots = append(want.slots, slot)
			}
			continue
		}
		want.slots = append(want.slots, slot)
	}
	for _, r := range p.removals {
		if !r.Allocation.IsSmartDNS() && !r.Allocation.IsListener() {
			want.retired = append(want.retired, linkName(r.Allocation))
		}
	}
	return want
}

// NeedsCore says the plan gives a core that starts afresh something to run: the core's target it
// derives, with nothing draining and no verdict read yet, isn't empty. It is the test the Worker's
// pass makes of whether the core runs.
func (p Plan) NeedsCore(now time.Time) bool {
	return !p.core(now, nil, nil).empty()
}

// corePlan derives the core's target, with the probe roots still draining, and every server's mark:
// each server the plan holds or that drains keeps the one it has.
func (w *Worker) corePlan(plan Plan, now time.Time, book *verdicts) corePlan {
	draining := w.drain.step(plan, now)
	cp := plan.core(now, draining, book)
	cp.Recording = w.recording.desired.Load()
	held := map[domain.ServerRef]bool{}
	for ref := range plan.servers {
		held[ref] = plan.pasted[ref]
	}
	for ref, l := range draining {
		held[ref] = l.pasted
	}
	marks, promoted := w.marks.assign(held, now)
	cp.Marks = marks
	for _, ref := range promoted {
		if !slices.Contains(w.remark, ref) {
			w.remark = append(w.remark, ref)
		}
	}
	w.remark = slices.DeleteFunc(w.remark, func(ref domain.ServerRef) bool { _, kept := held[ref]; return !kept })
	cp.Remark = slices.Clone(w.remark)
	return cp
}

// core is the core's target, with draining the probe roots that left the plan and still drain. A
// server with no verdict or a refusal gets no route, and a route that selects one serves its live prior
// if the plan still holds that server, so a move onto it stays pending with its gate up. Any other such
// route is dropped in the core while its slot has one that isn't. A slot with none stays out, so it
// stays closed. Smart DNS keeps its authenticated routes even when all drop.
// A nil book means nothing could be read, and then the plan stands as it is.
func (p Plan) core(now time.Time, draining map[domain.ServerRef]drained, book *verdicts) corePlan {
	cp := corePlan{Servers: maps.Clone(p.servers), Probes: p.probes()}
	if cp.Servers == nil && len(draining) > 0 {
		cp.Servers = make(map[domain.ServerRef]domain.Server, len(draining))
	}
	for ref, l := range draining {
		cp.Draining = append(cp.Draining, ref)
		cp.Servers[ref] = l.server
	}
	slices.SortFunc(cp.Draining, func(a, b domain.ServerRef) int { return cmp.Compare(outboundTag(a), outboundTag(b)) })
	kept := func(ref domain.ServerRef) bool { _, held := cp.Servers[ref]; return held }
	refused := func(ref domain.ServerRef) bool { return book != nil && book.of[ref].state == verdictRefused }
	if book != nil {
		cp.Waiting = map[domain.ServerRef]domain.Server{}
		for ref, server := range cp.Servers {
			switch book.of[ref].state {
			case verdictPending:
				cp.Waiting[ref] = server
				delete(cp.Servers, ref)
			case verdictRefused:
				delete(cp.Servers, ref)
			}
		}
		gone := func(ref domain.ServerRef) bool { return !kept(ref) }
		cp.Probes = slices.DeleteFunc(cp.Probes, gone)
		cp.Draining = slices.DeleteFunc(cp.Draining, gone)
	}
	for _, t := range p.slots {
		a := t.Slot.Allocation
		if a.IsSmartDNS() {
			projection := t.smart
			if len(projection.core) == 0 {
				continue
			}
			s := coreSlot{ID: t.Slot.ID, Route: t.routeID(), Listener: true, SmartDNS: true}
			if def, ok := projection.core[""]; ok {
				s.DefaultUser = true
				s.Selection = def.resolve(now, kept, refused)
			}
			for _, r := range t.Rules {
				if path, ok := projection.core[r.ID]; ok {
					s.Rules = append(s.Rules, coreRule{ID: r.ID, Digest: r.ListDigest, Selection: path.resolve(now, kept, refused)})
				}
			}
			cp.Slots = append(cp.Slots, s)
			continue
		}
		if t.closed() {
			continue
		}
		resolved := map[domain.RuleID]domain.Selection{}
		carries := false
		for _, r := range t.routes() {
			resolved[r.rule] = r.resolve(now, kept, refused)
			carries = carries || !resolved[r.rule].IsDownBlocked()
		}
		if !carries {
			continue
		}
		s := coreSlot{ID: t.Slot.ID, Route: t.routeID(), Port: a.TPROXYPort, Listener: a.IsListener(), Selection: resolved[""]}
		if !s.Listener {
			s.Mark = flowMark(a)
		}
		for _, r := range t.Rules {
			s.Rules = append(s.Rules, coreRule{ID: r.ID, Digest: r.ListDigest, Domains: r.Domains, IPs: r.IPs, Selection: resolved[r.ID]})
		}
		cp.Slots = append(cp.Slots, s)
	}
	return cp
}

// finish publishes Topology and assembles the report from readback alone. A slot is Applied only on
// what the pass can still claim, and Ready only when the final sample shows its link ours and up as
// well: one up with no claim is Unknown, as is every slot of a sample that wasn't whole. A read that
// failed says nothing about the core, so until readBound what signals may measure stays as last read:
// one stall is ridden through, and it must cost no route, no evidence and no running confirmation.
// blind is the gates' own reading of that bound, so the routes go in the pass that closes the gates.
func (w *Worker) finish(report Report, plan Plan, cp corePlan, refused map[domain.ServerRef]bool, core coreObservation, have kernelObs, v *view, links map[string]linkSample, blind bool) Report {
	report.Capabilities, report.Core = core.Capabilities, core.Versions
	var epoch domain.CoreEpoch
	if on := v.current(); on != nil {
		epoch = *on
	}
	var slots map[uint32]domain.SlotID
	for _, t := range plan.slots {
		shown := v.claim(t.Slot.ID) == claimShown
		if a := t.Slot.Allocation; shown && core.Running && !a.IsListener() && !a.IsSmartDNS() {
			if slots == nil {
				slots = map[uint32]domain.SlotID{}
			}
			slots[flowMark(a)] = t.Slot.ID
		}
		var applied slotShown
		if shown {
			applied = v.read.Applied[t.Slot.ID]
		}
		a := t.Slot.Allocation
		phase := Unknown
		if l := links[gateName(a)]; links != nil && (!l.ours || !l.up) {
			phase = Closed
		} else if links != nil && shown {
			phase = Ready
		}
		code := ""
		if server, serving := t.Selection.Server(); serving && refused[server] {
			code = ErrorCodeServerRefused
		}
		if slices.Contains(cp.Unlisted, t.Slot.ID) {
			code = ErrorCodeRulesetUnwritten
		}
		var listenerBridges []ListenerBridgeStatus
		var status *SmartDNSStatus
		established := false
		switch {
		case a.IsVPNClient():
			established = tunnelAlive(have.links[linkName(a)], report.At)
		case a.IsSmartDNS():
			status, code = w.smartStatus(t, have)
			established, phase = status.DNSReady, Closed
			if established {
				phase = Ready
			}
			if (shown || !t.needsCore()) && status.ProxyReady {
				applied = t.smartApplied(applied)
			} else {
				applied = unclaimed
			}
		case a.IsHost():
			established = have.hostUp
		case a.IsListener():
			// A listener is always known: Ready on a claim, and else Unknown while it listens.
			var bindError string
			listenerBridges, established, bindError = w.listenerStatus(t)
			phase = Closed
			if established {
				phase = Unknown
				if shown {
					phase = Ready
				}
			}
			code = cmp.Or(bindError, code)
		}
		report.Slots = append(report.Slots, SlotReport{
			Slot: t.Slot.ID, Intent: t.Slot.Version, Operation: t.Operation, Phase: phase, SmartDNS: status, ListenerBridges: listenerBridges,
			Applied: applied.routes[""], Rules: applied.rulesOn(), AppliedDigests: applied.digests(),
			CoreEpoch: epoch, ErrorCode: code,
			NetworkEstablished: established,
			FlowsClosed:        w.spentCloses(t.Slot.ID),
		})
	}
	for _, r := range plan.removals {
		gone := have.readErr == nil && !have.holds(r.Allocation)
		if r.Allocation.IsSmartDNS() {
			gone = gone && !have.wanLeft && len(w.dns.forSlot(r.ID)) == 0
			for target := range w.kernel.transitions.pending {
				if target.port == r.Allocation.DNSPort {
					gone = false
					break
				}
			}
		} else if r.Allocation.IsListener() {
			gone = !w.gates.holds(gateName(r.Allocation))
		}
		if gone {
			report.Deleted = append(report.Deleted, r.ID)
		}
	}
	topology := Topology{Epoch: core.Epoch, Generation: plan.generation, CorePID: core.PID}
	if core.Running {
		topology.Slots = slots
		for _, ref := range cp.Probes {
			if mark, ok := cp.Marks[ref]; ok {
				if _, _, attributed := markID(mark); attributed {
					if topology.Marks == nil {
						topology.Marks = map[uint32]domain.ServerRef{}
					}
					topology.Marks[mark] = ref
				}
			}
		}
		for _, ref := range core.Probes {
			topology.Probes = append(topology.Probes, ProbeRoute{
				Server: ref, Epoch: core.Epoch, Generation: plan.generation, inbound: filepath.Join(w.core.sockets, probeSocket), user: probeUser(ref),
			})
		}
	}
	if last := w.topology.Load(); core.readErr != nil && last != nil && !blind {
		topology = *last
		topology.Generation = plan.generation
	}
	report.Topology = topology
	w.topology.Store(&topology)
	return report
}

// lockFile takes an flock on path, held until the returned file is closed. The
// kernel drops it once every process holding the file is gone, so a crash never
// leaves it held.
func lockFile(path string, how int) (*os.File, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(f.Fd()), how); err != nil {
		f.Close()
		return nil, err
	}
	return f, nil
}

// awaitLock takes the flock on path, waiting while anyone holds it and calling
// stalled after each stall of the wait. It returns nil and no error when ctx ends
// first.
func awaitLock(ctx context.Context, path string, stall time.Duration, stalled func()) (*os.File, error) {
	next := time.Now().Add(stall)
	for {
		lock, err := lockFile(path, syscall.LOCK_EX|syscall.LOCK_NB)
		if !errors.Is(err, syscall.EWOULDBLOCK) {
			return lock, err
		}
		if time.Now().After(next) {
			stalled()
			next = time.Now().Add(stall)
		}
		select {
		case <-ctx.Done():
			return nil, nil
		case <-time.After(50 * time.Millisecond):
		}
	}
}

// lockWithin takes the flock on path, or fails once within has passed.
func lockWithin(ctx context.Context, path string, within time.Duration) (*os.File, error) {
	ctx, cancel := context.WithTimeout(ctx, within)
	defer cancel()
	lock, err := awaitLock(ctx, path, within, func() {})
	if err == nil && lock == nil {
		return nil, fmt.Errorf("%s still held after %s", path, within)
	}
	return lock, err
}

func gateLock(runDir string) string { return filepath.Join(runDir, "gates.lock") }

// CloseGates is the core unit's stop hook. It sets every pxa link of ours down and
// deletes the host's rule, so a core that stops or crashes while the daemon is down
// never leaves a gate open with no listener behind it: the gateway's own traffic
// then leaves by the WAN, as it would with no host slot. It also takes away the
// sockets the core leaves, which would keep the next start from binding; it touches
// nothing else. It is idempotent and safe to run concurrently with a Worker, which
// re-verifies and reopens after the core is back. It closes at once, whatever anyone
// holds, then closes again under the gate lock in runDir, so a Worker that confirmed
// the core just before it died has its gate up closed too.
func CloseGates(ctx context.Context, runDir string) error {
	k := &kernel{gateLock: gateLock(runDir)}
	return errors.Join(k.closeAll(ctx), removeSockets(coreSockets(runDir)))
}
