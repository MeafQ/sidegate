package domain

import (
	"errors"
	"net/netip"
	"slices"
	"strings"
	"time"
)

type SlotKeys struct {
	HostPrivate, ClientPrivate SecretRef
	HostPublic, ClientPublic   string
}

// Allocation commits before any external write. Ordinal is daemon-owned and is
// unrelated to UniFi's volatile wgcltN index. It is not reused before deletion ack.
type Allocation struct {
	Ordinal        uint8
	Tunnel         netip.Prefix
	PeerListenPort uint16
	DNSPort        uint16 // Smart DNS only, derived from Ordinal.
	TPROXYPort     uint16
	Keys           SlotKeys
	NetworkID      NetworkID // Empty until UniFi's _id is discovered and committed.
	// Unrouted is true once a pass found no route to NetworkID, or found it gone. Until then it is false,
	// which counts as routed, so a binding no pass has read can't pass a delete as free.
	Unrouted bool
	Ingress  Ingress
}

// The host slot's fixed allocation. Its ordinal is past MaxSlots, so Allocate never hands it to a VPN
// Client, and its TPROXY port follows the clients' 12340+ordinal.
const (
	HostSlotID     SlotID = "gateway"
	HostOrdinal           = MaxSlots + 1
	HostTPROXYPort        = 12340 + HostOrdinal
)

// HostAllocation is the one allocation of the host slot.
func HostAllocation() Allocation {
	return Allocation{Ordinal: HostOrdinal, TPROXYPort: HostTPROXYPort, Ingress: Ingress{Kind: IngressGateway}}
}

// HostOSGroup is the group unifi-core.service runs in while the host slot takes it: the unit's user is
// root, so no user can name it. UniFi OS ships the group, with no members and no process of its own, so
// a unit naming it always starts: systemd fails a start on a group /etc/group lacks.
const HostOSGroup = "unifi-core"

// HostScope is which of the optional UniFi apps the host slot takes besides UniFi OS and Network, which it
// always takes: their users by hostCoreUsers and unifi-core.service by HostOSGroup. Root is never among them.
type HostScope struct {
	Protect bool
	Drive   bool
	Access  bool
	Talk    bool
	Connect bool
}

// hostCoreUsers are UniFi OS's and Network's users, which the host slot always takes, and the rest each
// app's. A gateway that lacks a user skips it.
var (
	hostCoreUsers = []string{"_apt", "unifi", "ulp-go", "ucs-update", "unifi-innerspace", "unifi-homekit",
		"unifi-directory", "unifi-base", "unifi-credential-server"}
	hostProtect = []string{"unifi-protect", "unifi-protect-ai"}
	hostDrive   = []string{"unifi-drive", "unifi-drive-backup", "unifi-drive-no-samba", "unifi-drive-no-policy",
		"unifi-drive-samba-admin", "unifi-drive-nfs", "unifi-drive-ssh", "unifi-drive-rsync", "unifi-drive-admin"}
	hostAccess  = []string{"unifi-access", "unifi-user-assets"}
	hostTalk    = []string{"unifi-talk"}
	hostConnect = []string{"unifi-connect"}
)

// Users is the user names the host slot takes: the core's, then each app's the scope takes.
func (s HostScope) Users() []string {
	users := slices.Clone(hostCoreUsers)
	for _, app := range []struct {
		on    bool
		users []string
	}{{s.Protect, hostProtect}, {s.Drive, hostDrive}, {s.Access, hostAccess}, {s.Talk, hostTalk}, {s.Connect, hostConnect}} {
		if app.on {
			users = append(users, app.users...)
		}
	}
	return users
}

// Allocate reserves a VPN Client's slot: the lowest ordinal no allocation in taken holds, including
// those of slots still being deleted, and derives the pxa name and ports from it. Its
// tunnel is 10.70.<ordinal>.0/30 unless that /30 is another allocation's or overlaps
// avoid, the gateway's own addresses and networks; then it is the lowest 10.70.k.0/30
// that is neither, so the slot's DROPs never cover traffic the gateway sends from an
// address of its own. Nothing in taken changes: a slot made earlier keeps its tunnel
// whatever overlaps it now. The controller calls it inside the transaction that
// creates the slot.
func Allocate(taken []Allocation, avoid []netip.Prefix, keys SlotKeys) (Allocation, error) {
	for ordinal := uint8(1); ordinal <= MaxSlots; ordinal++ {
		if slices.ContainsFunc(taken, func(a Allocation) bool { return a.Ordinal == ordinal }) {
			continue
		}
		tunnel, ok := freeTunnel(ordinal, taken, avoid)
		if !ok {
			return Allocation{}, ErrNoAllocation
		}
		return Allocation{
			Ordinal:        ordinal,
			Tunnel:         tunnel,
			PeerListenPort: 51830 + uint16(ordinal),
			TPROXYPort:     12340 + uint16(ordinal),
			Keys:           keys,
		}, nil
	}
	return Allocation{}, ErrNoAllocation
}

// freeTunnel is ordinal's own /30 when it is free, else the lowest 10.70.k.0/30 that is.
func freeTunnel(ordinal uint8, taken []Allocation, avoid []netip.Prefix) (netip.Prefix, bool) {
	free := func(k uint8) (netip.Prefix, bool) {
		p := netip.PrefixFrom(netip.AddrFrom4([4]byte{10, 70, k, 0}), 30)
		held := func(q netip.Prefix) bool { return q.Overlaps(p) }
		inUse := slices.ContainsFunc(taken, func(a Allocation) bool { return held(a.Tunnel) })
		return p, !inUse && !slices.ContainsFunc(avoid, held)
	}
	if p, ok := free(ordinal); ok {
		return p, true
	}
	for k := 1; k <= 255; k++ {
		if p, ok := free(uint8(k)); ok {
			return p, true
		}
	}
	return netip.Prefix{}, false
}

// MaxSlots is UniFi's VPN Client cap, the most this product could ever bind.
const MaxSlots = 8

var ErrNoAllocation = errors.New("every slot allocation is held")

// Slot's Version moves when the owner writes this slot, and when its timed switch returns.
type Slot struct {
	ID         SlotID
	Version    IntentRevision
	Intent     SlotIntent
	Allocation Allocation
}

// Exit is where traffic goes: one server, one group, every server a source keeps, every server any
// source keeps, a route (for a slot's Exit), the WAN, or nowhere. Exactly one is set, by constructor.
// The zero Exit is none of them, and no intent holds it.
type Exit struct {
	server  LineageID
	group   GroupID
	source  SourceID
	route   RouteID
	builtIn BuiltInID
	off     offVPN
}

// BuiltInID names an Exit the product defines, which the owner neither makes nor deletes.
type BuiltInID string

// BuiltInAll is every server any source keeps.
const BuiltInAll BuiltInID = "all"

type offVPN uint8

const (
	onVPN offVPN = iota
	toWAN
	dropped
)

func ServerExit(id LineageID) Exit { return Exit{server: id} }
func GroupExit(id GroupID) Exit    { return Exit{group: id} }
func SourceExit(id SourceID) Exit  { return Exit{source: id} }
func RouteExit(id RouteID) Exit    { return Exit{route: id} }
func AllExit() Exit                { return Exit{builtIn: BuiltInAll} }
func DirectExit() Exit             { return Exit{off: toWAN} }
func BlockExit() Exit              { return Exit{off: dropped} }

func (e Exit) Server() (LineageID, bool) { return e.server, e.server != "" }
func (e Exit) Group() (GroupID, bool)    { return e.group, e.group != "" }
func (e Exit) Source() (SourceID, bool)  { return e.source, e.source != "" }
func (e Exit) Route() (RouteID, bool)    { return e.route, e.route != "" }
func (e Exit) IsRoute() bool             { return e.route != "" }
func (e Exit) All() bool                 { return e.builtIn == BuiltInAll }
func (e Exit) Direct() bool              { return e.off == toWAN }
func (e Exit) Block() bool               { return e.off == dropped }

// Kind names the Exit's arm as the page does.
func (e Exit) Kind() string {
	switch {
	case e.server != "":
		return "server"
	case e.group != "":
		return "group"
	case e.source != "":
		return "source"
	case e.route != "":
		return "route"
	case e.builtIn != "":
		return string(e.builtIn)
	case e.off == toWAN:
		return "direct"
	}
	return "block"
}

// OffVPN is the selection an Exit that sends traffic to no server fixes: Direct for the WAN, or
// Blocked for nowhere.
func (e Exit) OffVPN() (Selection, bool) { return Selection{off: e.off}, e.off != onVPN }

func (e Exit) valid() bool {
	set := 0
	for _, on := range []bool{e.server != "", e.group != "", e.source != "", e.route != "", e.builtIn != "", e.off != onVPN} {
		if on {
			set++
		}
	}
	return set == 1
}

// Owner holds a selection and the policy memory behind it: a group, a source or a built-in Exit, which
// every route on it follows, or one slot's default route or one of its rules on its own. Exactly one is
// set, by constructor. A rule's owner names its slot too.
type Owner struct {
	group   GroupID
	source  SourceID
	builtIn BuiltInID
	slot    SlotID
	rule    RuleID
}

func GroupOwner(id GroupID) Owner   { return Owner{group: id} }
func SourceOwner(id SourceID) Owner { return Owner{source: id} }
func AllOwner() Owner               { return Owner{builtIn: BuiltInAll} }

// SlotOwner is a slot's default route, and RuleOwner one of its rules.
func SlotOwner(id SlotID) Owner                { return Owner{slot: id} }
func RuleOwner(slot SlotID, rule RuleID) Owner { return Owner{slot: slot, rule: rule} }

func (o Owner) Group() (GroupID, bool)   { return o.group, o.group != "" }
func (o Owner) Source() (SourceID, bool) { return o.source, o.source != "" }
func (o Owner) All() bool                { return o.builtIn == BuiltInAll }

// Slot is the slot whose default route this is. A rule's owner answers Rule instead.
func (o Owner) Slot() (SlotID, bool) {
	if o.rule != "" {
		return "", false
	}
	return o.slot, o.slot != ""
}

func (o Owner) Rule() (RouteKey, bool) {
	if o.rule == "" {
		return RouteKey{}, false
	}
	return RouteKey{Slot: o.slot, Rule: o.rule}, true
}

// String is the owner's key in state.db. IDs hold no slash, so the kind prefix can't be ambiguous.
func (o Owner) String() string {
	switch {
	case o.group != "":
		return "group/" + string(o.group)
	case o.source != "":
		return "source/" + string(o.source)
	case o.builtIn != "":
		return "builtin/" + string(o.builtIn)
	case o.rule != "":
		return "rule/" + string(o.slot) + "/" + string(o.rule)
	}
	return "slot/" + string(o.slot)
}

func ParseOwner(key string) (Owner, error) {
	kind, id, _ := strings.Cut(key, "/")
	switch {
	case id == "":
	case kind == "group":
		return GroupOwner(GroupID(id)), nil
	case kind == "source":
		return SourceOwner(SourceID(id)), nil
	case kind == "builtin" && BuiltInID(id) == BuiltInAll:
		return AllOwner(), nil
	case kind == "slot":
		return SlotOwner(SlotID(id)), nil
	case kind == "rule":
		slot, rule, _ := strings.Cut(id, "/")
		if slot != "" && rule != "" && !strings.Contains(rule, "/") {
			return RuleOwner(SlotID(slot), RuleID(rule)), nil
		}
	}
	return Owner{}, errors.New("an owner is group/<id>, source/<id>, builtin/all, slot/<id> or rule/<slot>/<rule>")
}

// ErrNoName refuses a slot named only by blanks.
var ErrNoName = errors.New("a slot needs a name")

// RuleID is unique in its slot alone.
type RuleID string

// RouteKey names one route of a slot: one of its rules, or with no rule its default.
type RouteKey struct {
	Slot SlotID
	Rule RuleID
}

// ValidID says id can be a part of a core tag or an owner key: 1 to 32 letters, digits, dashes and
// underscores.
func ValidID(id string) bool {
	if len(id) == 0 || len(id) > 32 {
		return false
	}
	for _, r := range id {
		if !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '-' || r == '_') {
			return false
		}
	}
	return true
}

// SlotIntent is what the owner chose for one slot: its name, its Exit (which may be a Route), and
// with a timed switch the Exit it returns to. Only NewIntent builds one, and the codec calls it.
type SlotIntent struct {
	name   string
	exit   Exit
	revert Revert // The zero Revert while the switch is for good.
}

// Revert is a timed switch's way back: the Exit the slot returns to at At, in UTC. Nothing routes on it
// before then. A Trial is the Gateway services exit's short try of an Exit: the daemon that started it
// times it on its own monotonic clock, At is for the page, and a daemon that starts on one returns it.
type Revert struct {
	Exit  Exit
	At    time.Time
	Trial bool
}

// NewIntent takes a past revert.At too, so a daemon that was down when one fell due loads it and returns.
func NewIntent(name string, exit Exit, revert *Revert) (SlotIntent, error) {
	switch {
	case strings.TrimSpace(name) == "":
		return SlotIntent{}, ErrNoName
	case !exit.valid():
		return SlotIntent{}, errExit
	case revert == nil:
		return SlotIntent{name: name, exit: exit}, nil
	case !revert.Exit.valid():
		return SlotIntent{}, errExit
	case revert.At.IsZero():
		return SlotIntent{}, ErrRevertAt
	case revert.Exit == exit:
		return SlotIntent{}, ErrRevertSame
	}
	return SlotIntent{name: name, exit: exit, revert: Revert{Exit: revert.Exit, At: revert.At.UTC(), Trial: revert.Trial}}, nil
}

var (
	errExit       = errors.New("an Exit is one server, group, source or route, all servers, Direct or Block")
	ErrRevertAt   = errors.New("a timed switch returns at a set time")
	ErrRevertSame = errors.New("a timed switch returns to another Exit than its own")
)

func (i SlotIntent) Name() string { return i.name }
func (i SlotIntent) Exit() Exit   { return i.exit }

// Revert is where and when a timed switch returns, or false for a switch for good.
func (i SlotIntent) Revert() (Revert, bool) { return i.revert, i.revert.Exit.valid() }

// Trial says the timed switch is a trial.
func (i SlotIntent) Trial() bool { return i.revert.Trial }

// Base is the Exit the slot is on for good: the one a timed switch returns to, or else its Exit.
func (i SlotIntent) Base() Exit {
	if r, armed := i.Revert(); armed {
		return r.Exit
	}
	return i.exit
}

type DownReason uint8

const (
	Unselected DownReason = iota // No decision yet; the zero Selection.
	Deleting
	NoUsableServer // Nothing the group allows is ready, or it allows nothing.
	ServerMissing  // A server Exit that isn't present.
	ServerRefused  // A server Exit the core can't run.
	ConfirmedDead
	PlumbingUnavailable
	NoExit // The slot just left Direct or Block and no server is ready yet, so nothing is wrong.
)

// Selection is one server, a down reason, the WAN or the drop. The zero value is Closed(Unselected).
// Policy chooses Direct or Blocked for a Direct or Block Exit, so every comparison of selections
// tells the two apart.
type Selection struct {
	server ServerRef
	down   DownReason
	off    offVPN
	held   bool // Down, with the core dropping the route's traffic.
}

func Serving(ref ServerRef) Selection    { return Selection{server: ref} }
func Closed(reason DownReason) Selection { return Selection{down: reason} }
func Direct() Selection                  { return Selection{off: toWAN} }
func Blocked() Selection                 { return Selection{off: dropped} }

// DownBlocked is a down route of a slot that stays open for its other routes: the core drops the
// route's traffic, so it never falls through to one of them. It is Down, and it is not Blocked, which
// the owner chose.
func DownBlocked(reason DownReason) Selection { return Selection{down: reason, held: true} }

func (s Selection) Server() (ServerRef, bool) { return s.server, s.server != ServerRef{} }

// Down reports why the route carries no traffic, or false when it is serving.
func (s Selection) Down() (DownReason, bool) {
	return s.down, s.server == ServerRef{} && s.off == onVPN
}

func (s Selection) IsDirect() bool      { return s.off == toWAN }
func (s Selection) IsBlocked() bool     { return s.off == dropped }
func (s Selection) IsDownBlocked() bool { return s.held }
func (s Selection) OffVPN() bool        { return s.off != onVPN }

type Reason uint8

const (
	InitialSelection Reason = iota + 1
	FailureMove
	SlownessMove
	ImprovementMove
	ExitChanged
	ServerLeftFeed
	RefusedByCore // The core refused the server. ServerRefused names the DownReason.
	RevisionChanged
	Recovery
	UDPMove       // The server's UDP broke and a rival's works. Its TCP may be fine, so this isn't a FailureMove.
	PreferredMove // The owner picked the server from its group or source by hand, and its check passed.
)

// Switch is one selection change of one owner, moving Slots together: every slot with a route on a
// group at once, or a single slot that joined or left one. Intent and outcome share an ID, so retrying an
// apply never duplicates the event. Proposed is not displayed as applied before
// runtime readback. Evidence is copied in, so the event stays explainable after
// metrics.db retention drops the raw samples it cites. AllowUntil is how long the core
// may stay on the server it last reported, fixed when a move from a server is proposed.
type Switch struct {
	ID          EventID
	Owner       Owner
	Slots       []SlotID
	Intent      IntentRevision // The owner's revision: a slot's version, or a group's revision.
	From        Selection
	To          Selection
	Reason      Reason
	Evidence    []EvidenceSummary
	RequestedAt time.Time
	AppliedAt   *time.Time
	AllowUntil  time.Time
}
