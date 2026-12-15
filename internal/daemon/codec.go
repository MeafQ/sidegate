package daemon

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/netip"
	"slices"
	"strings"
	"time"

	"sidegate/internal/domain"
)

// The wire types below are state.db's own encoding of domain values. Nothing else
// reads them: the page has its DTOs, and domain values have private fields.

func digestText(d domain.Digest) string { return hex.EncodeToString(d[:]) }

func parseDigest(s string) (domain.Digest, error) {
	var d domain.Digest
	if s == "" {
		return d, nil
	}
	b, err := hex.DecodeString(s)
	if err != nil || len(b) != len(d) {
		return d, fmt.Errorf("digest %q", s)
	}
	copy(d[:], b)
	return d, nil
}

type refWire struct {
	Lineage domain.LineageID `json:"l"`
	Digest  string           `json:"d"`
}

func refToWire(r domain.ServerRef) refWire { return refWire{r.Lineage, digestText(r.Digest)} }
func refFromWire(w refWire) (domain.ServerRef, error) {
	d, err := parseDigest(w.Digest)
	return domain.ServerRef{Lineage: w.Lineage, Digest: d}, err
}

type transportWire struct {
	Kind       domain.TransportKind `json:"kind"`
	Path       string               `json:"path,omitempty"`
	Host       string               `json:"host,omitempty"`
	Service    string               `json:"service,omitempty"`
	Mode       string               `json:"mode,omitempty"`
	Headers    map[string]string    `json:"headers,omitempty"`
	Extra      string               `json:"extra,omitempty"`
	TCPMasks   []maskWire           `json:"tcpMasks,omitempty"`
	UDPMasks   []maskWire           `json:"udpMasks,omitempty"`
	QuicParams *quicWire            `json:"quic,omitempty"`
}

// maskWire keeps a mask's canonical settings as text, so they read back byte for byte.
type maskWire struct {
	Type     string `json:"type"`
	Settings string `json:"settings"`
}

type quicWire struct {
	Congestion                    string `json:"congestion,omitempty"`
	BBRProfile                    string `json:"bbrProfile,omitempty"`
	BrutalUp                      string `json:"brutalUp,omitempty"`
	BrutalDown                    string `json:"brutalDown,omitempty"`
	BrutalDisableLossCompensation bool   `json:"brutalDisableLossCompensation,omitempty"`
	InitStreamReceiveWindow       uint64 `json:"initStreamReceiveWindow,omitempty"`
	MaxStreamReceiveWindow        uint64 `json:"maxStreamReceiveWindow,omitempty"`
	InitConnectionReceiveWindow   uint64 `json:"initConnectionReceiveWindow,omitempty"`
	MaxConnectionReceiveWindow    uint64 `json:"maxConnectionReceiveWindow,omitempty"`
	MaxIdleTimeout                int64  `json:"maxIdleTimeout,omitempty"`
	KeepAlivePeriod               int64  `json:"keepAlivePeriod,omitempty"`
	DisablePathMTUDiscovery       bool   `json:"disablePathMTUDiscovery,omitempty"`
	DisableChromeParrot           bool   `json:"disableChromeParrot,omitempty"`
	DisableGSO                    bool   `json:"disableGSO,omitempty"`
	DisableStatelessReset         bool   `json:"disableStatelessReset,omitempty"`
	MaxIncomingStreams            int64  `json:"maxIncomingStreams,omitempty"`
}

func transportToWire(t domain.Transport) transportWire {
	return transportWire{Kind: t.Kind, Path: t.Path, Host: t.Host, Service: t.Service, Mode: t.Mode, Headers: t.Headers,
		Extra: t.Extra.Reveal(), TCPMasks: masksToWire(t.FinalMask.TCP), UDPMasks: masksToWire(t.FinalMask.UDP), QuicParams: (*quicWire)(t.FinalMask.Quic)}
}

func masksToWire(list []domain.Mask) []maskWire {
	var out []maskWire
	for _, m := range list {
		out = append(out, maskWire{Type: m.Type, Settings: m.Settings.Reveal()})
	}
	return out
}

func (w transportWire) transport() domain.Transport {
	masks := func(list []maskWire) []domain.Mask {
		var out []domain.Mask
		for _, m := range list {
			out = append(out, domain.Mask{Type: m.Type, Settings: domain.NewCanonical(m.Settings)})
		}
		return out
	}
	return domain.Transport{Kind: w.Kind, Path: w.Path, Host: w.Host, Service: w.Service, Mode: w.Mode, Headers: w.Headers,
		Extra:     domain.NewCanonical(w.Extra),
		FinalMask: domain.FinalMask{TCP: masks(w.TCPMasks), UDP: masks(w.UDPMasks), Quic: (*domain.QuicParams)(w.QuicParams)}}
}

// tlsWire's and realityWire's older fields have always been written whole, under the domain's names.
type tlsWire struct {
	Enabled          bool
	ServerName       string
	ALPN             []string
	Fingerprint      string
	PinnedCertSHA256 []string
	VerifyNames      []string
	Reality          *realityWire
	ECHConfigList    string `json:"ECHConfigList,omitempty"`
}

type realityWire struct {
	PublicKey     string
	ShortID       string
	SpiderX       string
	MLDSA65Verify string `json:"MLDSA65Verify,omitempty"`
}

func tlsToWire(t domain.TLS) tlsWire {
	return tlsWire{Enabled: t.Enabled, ServerName: t.ServerName, ALPN: t.ALPN, Fingerprint: t.Fingerprint, PinnedCertSHA256: t.PinnedCertSHA256,
		VerifyNames: t.VerifyNames, Reality: (*realityWire)(t.Reality), ECHConfigList: t.ECHConfigList}
}

func (w tlsWire) tls() domain.TLS {
	return domain.TLS{Enabled: w.Enabled, ServerName: w.ServerName, ALPN: w.ALPN, Fingerprint: w.Fingerprint, PinnedCertSHA256: w.PinnedCertSHA256,
		VerifyNames: w.VerifyNames, Reality: (*domain.Reality)(w.Reality), ECHConfigList: w.ECHConfigList}
}

type hopWire struct {
	ID         domain.HopID    `json:"id"`
	Host       string          `json:"host"`
	Port       uint16          `json:"port"`
	Protocol   domain.Protocol `json:"protocol"`
	Credential string          `json:"credential,omitempty"`
	Username   string          `json:"username,omitempty"`
	Cipher     string          `json:"cipher,omitempty"`
	Flow       string          `json:"flow,omitempty"`
	Encryption string          `json:"encryption,omitempty"`
	Transport  transportWire   `json:"transport"`
	TLS        tlsWire         `json:"tls"`
	DialVia    domain.HopID    `json:"via,omitempty"`
}

type identityWire struct {
	ProviderID string `json:"provider,omitempty"`
	Strong     string `json:"strong,omitempty"`
	Endpoint   string `json:"endpoint,omitempty"`
	HostKey    string `json:"host,omitempty"`
	RealityTie string `json:"tie,omitempty"`
	Credential string `json:"credential,omitempty"`
	Name       string `json:"name,omitempty"`
}

// namingWire is a stored domain.Naming. Remarks name a server only from its home.
type namingWire struct {
	Remarks string           `json:"remarks,omitempty"`
	Tag     string           `json:"tag,omitempty"`
	Home    domain.LineageID `json:"home,omitempty"`
	Number  int              `json:"number,omitempty"`
}

func namingToWire(n domain.Naming) namingWire {
	return namingWire{Remarks: n.Name.Remarks(), Tag: n.Name.Tag(), Home: n.Home, Number: n.Number}
}

func (w namingWire) naming() (domain.Naming, error) {
	name, _ := domain.NewName(w.Remarks, w.Tag)
	if w.Remarks != "" && w.Home == "" || w.Number == 1 || w.Number < 0 {
		return domain.Naming{}, errors.New("invalid naming")
	}
	return domain.Naming{Name: name, Home: w.Home, Number: w.Number}, nil
}

type lineageWire struct {
	Label        string                `json:"label"`
	Naming       namingWire            `json:"naming"`
	Identity     identityWire          `json:"identity"`
	Ref          refWire               `json:"ref"`
	Root         domain.HopID          `json:"root"`
	Hops         []hopWire             `json:"hops"`
	Country      domain.Country        `json:"country"`
	Presence     domain.Presence       `json:"presence"`
	MissingSince time.Time             `json:"missingSince"`
	GraceUntil   time.Time             `json:"graceUntil"`
	Reality      []domain.RealityPicks `json:"reality,omitempty"`
	Seen         []domain.Occurrence   `json:"seen,omitempty"`
	Bare         *domain.Kind          `json:"bare,omitempty"` // A bare server's, in place of its hops.
}

func encodeLineage(l domain.Lineage) ([]byte, error) {
	root, hops := l.Server.Closure()
	var bare *domain.Kind
	if len(hops) == 0 {
		kind := l.Server.Kind()
		bare = &kind
	}
	w := lineageWire{Bare: bare,
		Label: l.Label, Naming: namingToWire(l.Naming), Ref: refToWire(l.Ref), Root: root, Country: l.Country, Presence: l.Presence,
		MissingSince: l.MissingSince, GraceUntil: l.GraceUntil, Reality: l.Reality, Seen: l.Seen,
		Identity: identityWire{
			ProviderID: l.Identity.ProviderID, Strong: digestText(l.Identity.Strong), Endpoint: digestText(l.Identity.Endpoint),
			HostKey: digestText(l.Identity.HostKey), RealityTie: digestText(l.Identity.RealityTie),
			Credential: digestText(l.Identity.CredentialKey), Name: digestText(l.Identity.NameKey),
		},
	}
	for _, h := range hops {
		protocol, credential, username, cipher, flow := h.Protocol.Fields()
		w.Hops = append(w.Hops, hopWire{
			ID: h.ID, Host: h.Endpoint.Host, Port: h.Endpoint.Port, Protocol: protocol, Credential: credential.Reveal(),
			Username: username, Cipher: cipher, Flow: flow, Encryption: h.Protocol.VLESSEncryption().Reveal(),
			Transport: transportToWire(h.Transport), TLS: tlsToWire(h.TLS), DialVia: h.DialVia,
		})
	}
	return json.Marshal(w)
}

func decodeLineage(id domain.LineageID, source domain.SourceID, data []byte) (domain.Lineage, error) {
	var w lineageWire
	if err := json.Unmarshal(data, &w); err != nil {
		return domain.Lineage{}, err
	}
	ref, err := refFromWire(w.Ref)
	if err != nil {
		return domain.Lineage{}, err
	}
	identity := domain.Identity{ProviderID: w.Identity.ProviderID}
	for _, d := range []struct {
		text string
		out  *domain.Digest
	}{{w.Identity.Strong, &identity.Strong}, {w.Identity.Endpoint, &identity.Endpoint}, {w.Identity.HostKey, &identity.HostKey}, {w.Identity.RealityTie, &identity.RealityTie},
		{w.Identity.Credential, &identity.CredentialKey}, {w.Identity.Name, &identity.NameKey}} {
		if *d.out, err = parseDigest(d.text); err != nil {
			return domain.Lineage{}, err
		}
	}
	hops := make([]domain.Hop, 0, len(w.Hops))
	for _, h := range w.Hops {
		spec, err := domain.NewProtocol(h.Protocol, domain.NewSecret(h.Credential), h.Username, h.Cipher, h.Flow)
		if err == nil {
			spec, err = spec.WithVLESSEncryption(h.Encryption)
		}
		if err != nil {
			return domain.Lineage{}, fmt.Errorf("lineage %s hop %s: %w", id, h.ID, err)
		}
		hops = append(hops, domain.Hop{
			ID: h.ID, Endpoint: domain.Endpoint{Host: h.Host, Port: h.Port}, Protocol: spec, Transport: h.Transport.transport(), TLS: h.TLS.tls(), DialVia: h.DialVia,
		})
	}
	var server domain.Server
	if w.Bare != nil && len(hops) == 0 && w.Presence == domain.Tombstone {
		server = domain.BareServer(*w.Bare)
	} else if server, err = domain.NewServer(w.Root, hops); err != nil {
		return domain.Lineage{}, fmt.Errorf("lineage %s: %w", id, err)
	}
	naming, err := w.Naming.naming()
	if err != nil {
		return domain.Lineage{}, fmt.Errorf("lineage %s: %w", id, err)
	}
	return domain.Lineage{
		ID: id, Source: source, Label: w.Label, Naming: naming, Identity: identity, Ref: ref, Server: server, Country: w.Country,
		Presence: w.Presence, MissingSince: w.MissingSince, GraceUntil: w.GraceUntil, Reality: w.Reality, Seen: w.Seen,
	}, nil
}

type amongWire[T comparable] struct {
	Not    bool `json:"not,omitempty"`
	Values []T  `json:"values,omitempty"`
}

func toAmong[T comparable](a domain.Among[T]) amongWire[T] { return amongWire[T]{a.Not, a.Values} }
func (w amongWire[T]) among() domain.Among[T]              { return domain.Among[T]{Not: w.Not, Values: w.Values} }

// sourceWire holds exactly one of Remote or Manual, as Origin does.
type sourceWire struct {
	Revision domain.SourceRevision `json:"revision"`
	Name     string                `json:"name"`
	Remote   *domain.Remote        `json:"remote,omitempty"`
	Manual   *domain.Manual        `json:"manual,omitempty"`
	Feed     *domain.Feed          `json:"feed,omitempty"`
	Added    time.Time             `json:"added,omitzero"` // Absent from a source stored before it was kept.
}

func encodeSource(s domain.Source) ([]byte, error) {
	w := sourceWire{Revision: s.Revision, Name: s.Name, Feed: s.Feed, Added: s.Added}
	if r, ok := s.Origin.Remote(); ok {
		w.Remote = &r
	}
	if m, ok := s.Origin.Manual(); ok {
		w.Manual = &m
	}
	return json.Marshal(w)
}

func decodeSource(id domain.SourceID, data []byte) (domain.Source, error) {
	var w sourceWire
	if err := json.Unmarshal(data, &w); err != nil {
		return domain.Source{}, err
	}
	s := domain.Source{ID: id, Revision: w.Revision, Name: w.Name, Feed: w.Feed, Added: w.Added}
	switch {
	case w.Remote != nil && w.Manual == nil:
		s.Origin = domain.RemoteOrigin(*w.Remote)
	case w.Manual != nil && w.Remote == nil:
		s.Origin = domain.ManualOrigin(*w.Manual)
	default:
		return domain.Source{}, errors.New("a source is exactly one of remote or manual")
	}
	return s, nil
}

// exitWire holds exactly one of a server, a group, a source, a route, all servers, Direct or Block, as Exit does.
type exitWire struct {
	Server domain.LineageID `json:"server,omitempty"`
	Group  domain.GroupID   `json:"group,omitempty"`
	Source domain.SourceID  `json:"source,omitempty"`
	Route  domain.RouteID   `json:"route,omitempty"`
	All    bool             `json:"all,omitempty"`
	Direct bool             `json:"direct,omitempty"`
	Block  bool             `json:"block,omitempty"`
}

func exitToWire(e domain.Exit) exitWire {
	w := exitWire{All: e.All(), Direct: e.Direct(), Block: e.Block()}
	w.Server, _ = e.Server()
	w.Group, _ = e.Group()
	w.Source, _ = e.Source()
	w.Route, _ = e.Route()
	return w
}

// exit is the zero Exit, which no intent holds, when w holds none of the arms or more than one.
func (w exitWire) exit() domain.Exit {
	var exit domain.Exit
	held := 0
	for _, arm := range []struct {
		set  bool
		exit domain.Exit
	}{
		{w.Server != "", domain.ServerExit(w.Server)}, {w.Group != "", domain.GroupExit(w.Group)}, {w.Source != "", domain.SourceExit(w.Source)},
		{w.Route != "", domain.RouteExit(w.Route)}, {w.All, domain.AllExit()}, {w.Direct, domain.DirectExit()}, {w.Block, domain.BlockExit()},
	} {
		if arm.set {
			exit, held = arm.exit, held+1
		}
	}
	if held != 1 {
		return domain.Exit{}
	}
	return exit
}

func encodeExit(e domain.Exit) ([]byte, error) { return json.Marshal(exitToWire(e)) }

func decodeExit(data []byte) (domain.Exit, error) {
	var w exitWire
	err := json.Unmarshal(data, &w)
	return w.exit(), err
}

// intentWire is a slot's name and Exit, with a timed switch's way back. A row a release before timed
// switches wrote has none, and loads as a switch for good.
type intentWire struct {
	Name   string      `json:"name"`
	Exit   exitWire    `json:"exit"`
	Revert *revertWire `json:"revert,omitempty"`
}

type revertWire struct {
	Exit  exitWire  `json:"exit"`
	At    time.Time `json:"at"`
	Trial bool      `json:"trial,omitempty"`
}

func encodeIntent(i domain.SlotIntent) ([]byte, error) {
	w := intentWire{Name: i.Name(), Exit: exitToWire(i.Exit())}
	if r, armed := i.Revert(); armed {
		w.Revert = &revertWire{Exit: exitToWire(r.Exit), At: r.At.UTC(), Trial: r.Trial}
	}
	return json.Marshal(w)
}

func decodeIntent(data []byte) (domain.SlotIntent, error) {
	var w intentWire
	if err := json.Unmarshal(data, &w); err != nil {
		return domain.SlotIntent{}, err
	}
	var revert *domain.Revert
	if w.Revert != nil {
		revert = &domain.Revert{Exit: w.Revert.Exit.exit(), At: w.Revert.At, Trial: w.Revert.Trial}
	}
	return domain.NewIntent(w.Name, w.Exit.exit(), revert)
}

// lines stores a list's entries one a line, since no entry holds a line break.
func lines(entries []string) []byte { return []byte(strings.Join(entries, "\n")) }

func linesOf(data []byte) []string {
	if len(data) == 0 {
		return nil
	}
	return strings.Split(string(data), "\n")
}

type membersWire struct {
	Sources   amongWire[domain.SourceID] `json:"sources"`
	Countries amongWire[string]          `json:"countries"`
	Protocols amongWire[domain.Protocol] `json:"protocols"`
	Include   string                     `json:"include,omitempty"`
	Exclude   string                     `json:"exclude,omitempty"`
	Box       string                     `json:"box,omitempty"`
}

// groupWire is a group's body. ID and revision are columns. A body an earlier build wrote may hold
// "added" and "removed" in its members: they are read as nothing and go at the group's next write.
type groupWire struct {
	Name    string             `json:"name,omitempty"`
	Members membersWire        `json:"members"`
	Ticked  []domain.LineageID `json:"ticked,omitempty"`
}

// boxNames is how the store and the API name a box condition. Unset has no name.
var boxNames = map[domain.Box]string{domain.BoxTicked: "ticked", domain.BoxUnticked: "unticked"}

func boxOf(name string) (domain.Box, error) {
	if name == "" {
		return domain.BoxUnset, nil
	}
	for b, n := range boxNames {
		if n == name {
			return b, nil
		}
	}
	return 0, fmt.Errorf("%q is not a box condition", name)
}

func encodeGroup(g domain.Group) ([]byte, error) {
	m := g.Members
	include, exclude := m.Names.Patterns()
	return json.Marshal(groupWire{Name: g.Name, Members: membersWire{Sources: toAmong(m.Sources), Countries: toAmong(m.Countries),
		Protocols: toAmong(m.Protocols), Include: include, Exclude: exclude, Box: boxNames[m.Box]}, Ticked: g.Ticked})
}

func decodeGroup(id domain.GroupID, revision domain.GroupRevision, data []byte) (domain.Group, error) {
	var w groupWire
	if err := json.Unmarshal(data, &w); err != nil {
		return domain.Group{}, err
	}
	names, err := domain.NewFilter(w.Members.Include, w.Members.Exclude)
	if err != nil {
		return domain.Group{}, err
	}
	box, err := boxOf(w.Members.Box)
	if err != nil {
		return domain.Group{}, err
	}
	members, err := domain.AdmitMembers(domain.Members{Sources: w.Members.Sources.among(), Countries: w.Members.Countries.among(),
		Protocols: w.Members.Protocols.among(), Names: names, Box: box})
	if err != nil {
		return domain.Group{}, err
	}
	ticked, err := domain.AdmitTicked(w.Ticked)
	return domain.Group{ID: id, Revision: revision, Name: w.Name, Members: members, Ticked: ticked}, err
}

type selectionWire struct {
	Server *refWire          `json:"server,omitempty"`
	Down   domain.DownReason `json:"down"`
	Off    string            `json:"off,omitempty"`
}

func selectionToWire(s domain.Selection) selectionWire {
	switch server, ok := s.Server(); {
	case ok:
		ref := refToWire(server)
		return selectionWire{Server: &ref}
	case s.IsDirect():
		return selectionWire{Off: "direct"}
	case s.IsBlocked():
		return selectionWire{Off: "block"}
	}
	reason, _ := s.Down()
	return selectionWire{Down: reason}
}

func selectionFromWire(w selectionWire) (domain.Selection, error) {
	switch {
	case w.Off == "direct":
		return domain.Direct(), nil
	case w.Off == "block":
		return domain.Blocked(), nil
	case w.Off != "":
		return domain.Selection{}, fmt.Errorf("selection off %q is neither direct nor block", w.Off)
	case w.Server == nil:
		return domain.Closed(w.Down), nil
	}
	ref, err := refFromWire(*w.Server)
	if err != nil {
		return domain.Selection{}, err
	}
	return domain.Serving(ref), nil
}

type memoryWire struct {
	Selection  selectionWire                  `json:"selection"`
	LastServed refWire                        `json:"lastServed"`
	LeaveBy    time.Time                      `json:"leaveBy"`
	KeepOut    map[domain.LineageID]time.Time `json:"keepOut,omitempty"`
	Unshown    *moveWire                      `json:"unshown,omitempty"`
	Closures   int                            `json:"closures,omitempty"`
	Serving    time.Time                      `json:"servingSince,omitzero"`
	ReopenAt   time.Time                      `json:"reopenNotBefore,omitzero"`
	Proven     time.Time                      `json:"provenFailing,omitzero"`
	Refilled   time.Time                      `json:"refilledAt,omitzero"`
}

type moveWire struct {
	From   selectionWire `json:"from"`
	Reason domain.Reason `json:"reason"`
}

func encodeMemory(m policyMemory) ([]byte, error) {
	w := memoryWire{Selection: selectionToWire(m.Selection), LastServed: refToWire(m.LastServed), LeaveBy: m.LeaveBy, KeepOut: m.KeepOut,
		Closures: m.Backoff.Closures, Serving: m.Backoff.ServingSince, ReopenAt: m.Backoff.NotBefore, Proven: m.Backoff.ProvenFailing, Refilled: m.RefilledAt}
	if u := m.Unshown; u != nil {
		w.Unshown = &moveWire{selectionToWire(u.From), u.Reason}
	}
	return json.Marshal(w)
}

func decodeMemory(data []byte) (policyMemory, error) {
	var w memoryWire
	if err := json.Unmarshal(data, &w); err != nil {
		return policyMemory{}, err
	}
	selection, err := selectionFromWire(w.Selection)
	if err != nil {
		return policyMemory{}, err
	}
	last, err := refFromWire(w.LastServed)
	if err != nil {
		return policyMemory{}, err
	}
	m := policyMemory{Selection: selection, LastServed: last, LeaveBy: w.LeaveBy, KeepOut: w.KeepOut, RefilledAt: w.Refilled,
		Backoff: reopenBackoff{Closures: w.Closures, ServingSince: w.Serving, NotBefore: w.ReopenAt, ProvenFailing: w.Proven}}
	if u := w.Unshown; u != nil {
		from, err := selectionFromWire(u.From)
		if err != nil {
			return policyMemory{}, err
		}
		m.Unshown = &ownerMove{From: from, Reason: u.Reason}
	}
	return m, nil
}

// carriesWire is what one route carries. The routing fields are a slot's, beside its default route's.
type carriesWire struct {
	Selection     selectionWire  `json:"selection"`
	LastServed    refWire        `json:"lastServed"`
	Owes          domain.EventID `json:"owes,omitempty"`
	Closed        domain.EventID `json:"closed,omitempty"`
	RoutingOp     domain.EventID `json:"routingOp,omitempty"`
	RoutingClosed domain.EventID `json:"routingClosed,omitempty"`
}

func routeToWire(r routeState) carriesWire {
	return carriesWire{Selection: selectionToWire(r.Selection), LastServed: refToWire(r.LastServed), Owes: r.Owes, Closed: r.Closed}
}

func (w carriesWire) route() (routeState, error) {
	r := routeState{Owes: w.Owes, Closed: w.Closed}
	var err error
	if r.Selection, err = selectionFromWire(w.Selection); err != nil {
		return r, err
	}
	r.LastServed, err = refFromWire(w.LastServed)
	return r, err
}

func encodeRoute(r routeState) ([]byte, error) { return json.Marshal(routeToWire(r)) }

func decodeRoute(data []byte) (routeState, error) {
	var w carriesWire
	if err := json.Unmarshal(data, &w); err != nil {
		return routeState{}, err
	}
	return w.route()
}

func encodeCarries(row slotRow) ([]byte, error) {
	w := routeToWire(row.routeState)
	w.RoutingOp, w.RoutingClosed = row.RoutingOp, row.RoutingClosed
	return json.Marshal(w)
}

func decodeCarries(data []byte, row *slotRow) error {
	var w carriesWire
	if err := json.Unmarshal(data, &w); err != nil {
		return err
	}
	row.RoutingOp, row.RoutingClosed = w.RoutingOp, w.RoutingClosed
	var err error
	row.routeState, err = w.route()
	return err
}

// An allocation is stored tagged by its ingress kind, in one canonical encoding: each kind writes its own
// fields, in a fixed order, and decodeAllocation reads only what encodeAllocation writes, byte for byte.

// vpnClientWire is a UniFi VPN Client's allocation.
type vpnClientWire struct {
	Kind           string           `json:"kind"`
	Ordinal        uint8            `json:"ordinal"`
	Tunnel         string           `json:"tunnel"`
	PeerListenPort uint16           `json:"peerPort"`
	TPROXYPort     uint16           `json:"tproxyPort"`
	Keys           domain.SlotKeys  `json:"keys"`
	NetworkID      domain.NetworkID `json:"networkId,omitempty"`
	Unrouted       bool             `json:"unrouted,omitempty"`
}

// gatewayWire is the host slot's allocation: only the scope it takes. Its ordinal and port are
// domain.HostAllocation's, so neither is stored.
type gatewayWire struct {
	Kind  string    `json:"kind"`
	Scope scopeWire `json:"scope"`
}

type scopeWire struct {
	Protect bool `json:"protect"`
	Drive   bool `json:"drive"`
	Access  bool `json:"access"`
	Talk    bool `json:"talk"`
	Connect bool `json:"connect"`
}

type smartDNSWire struct {
	Kind       string `json:"kind"`
	Ordinal    uint8  `json:"ordinal"`
	Interface  string `json:"interface"`
	Address    string `json:"address"`
	DNSPort    uint16 `json:"dnsPort"`
	TPROXYPort uint16 `json:"tproxyPort"`
	Allow      string `json:"allow,omitempty"`
}

// listenerWire is a LAN listener's allocation: its ordinal and its socket. A proxy leaves the forward's
// fields out and a forward the proxy's, as domain.Ingress.Validate requires. Password is the secret's
// reference, never the password.
type listenerWire struct {
	Kind       string           `json:"kind"`
	Ordinal    uint8            `json:"ordinal"`
	Interface  string           `json:"interface"`
	Address    string           `json:"address"`
	Port       uint16           `json:"port"`
	Allow      string           `json:"allow,omitempty"`
	Username   string           `json:"username,omitempty"`
	Password   domain.SecretRef `json:"password,omitempty"`
	UDP        bool             `json:"udp,omitempty"`
	Target     string           `json:"target,omitempty"`
	TargetPort uint16           `json:"targetPort,omitempty"`
	Network    string           `json:"network,omitempty"`
}

// encodeAllocation is a slot's allocation, and with the host slot's the scope it takes, which no other
// kind has. It refuses one decodeAllocation would refuse, so no commit writes a row the next start can't
// load.
func encodeAllocation(a domain.Allocation, scope domain.HostScope) ([]byte, error) {
	in := a.Ingress
	if err := in.Validate(); err != nil {
		return nil, fmt.Errorf("allocation %s: %w", in.Kind, err)
	}
	if !a.IsHost() && scope != (domain.HostScope{}) {
		return nil, fmt.Errorf("a %s allocation takes no host scope", in.Kind)
	}
	if !a.IsSmartDNS() && a.DNSPort != 0 {
		return nil, fmt.Errorf("a %s allocation takes no DNS port", in.Kind)
	}
	switch {
	case a.IsVPNClient():
		if a.Ordinal < 1 || a.Ordinal > domain.MaxSlots || !a.Tunnel.IsValid() || a.Tunnel.Masked() != a.Tunnel {
			return nil, fmt.Errorf("a VPN Client's allocation has ordinal 1 to %d and a tunnel network: %d %s", domain.MaxSlots, a.Ordinal, a.Tunnel)
		}
		return json.Marshal(vpnClientWire{in.Kind.String(), a.Ordinal, a.Tunnel.String(), a.PeerListenPort, a.TPROXYPort, a.Keys, a.NetworkID, a.Unrouted})
	case a.IsSmartDNS():
		expected, err := domain.AllocateSmartDNS(nil, in, a.Ordinal)
		if err != nil || a != expected {
			return nil, fmt.Errorf("invalid Smart DNS allocation on ordinal %d", a.Ordinal)
		}
		return json.Marshal(smartDNSWire{in.Kind.String(), a.Ordinal, in.Interface, in.Address.String(), a.DNSPort, a.TPROXYPort, in.Allow})
	case a.IsHost():
		if a != domain.HostAllocation() {
			return nil, fmt.Errorf("the host slot's allocation is fixed, not %+v", a)
		}
		return json.Marshal(gatewayWire{in.Kind.String(), scopeWire(scope)})
	}
	if a != (domain.Allocation{Ordinal: a.Ordinal, Ingress: in}) || a.Ordinal < domain.FirstListenerOrdinal || a.Ordinal > domain.LastListenerOrdinal {
		return nil, fmt.Errorf("a LAN listener's allocation is its ordinal, %d to %d, and its socket, not %+v", domain.FirstListenerOrdinal, domain.LastListenerOrdinal, a)
	}
	return json.Marshal(listenerWire{in.Kind.String(), a.Ordinal, in.Interface, in.Address.String(), in.Port, in.Allow,
		in.Username, in.Password, in.UDP, in.Target, in.TargetPort, in.Network})
}

// ingressKind is the kind whose wire name is name.
func ingressKind(name string) (domain.IngressKind, bool) {
	for _, k := range []domain.IngressKind{domain.IngressVPNClient, domain.IngressGateway, domain.IngressProxy, domain.IngressForward, domain.IngressSmartDNS} {
		if k.String() == name {
			return k, true
		}
	}
	return 0, false
}

// decodeAllocation reads what encodeAllocation wrote, and refuses anything else: an untagged row, an
// unknown kind, a field another kind has, or an encoding that isn't the canonical one.
func decodeAllocation(data []byte) (domain.Allocation, domain.HostScope, error) {
	var tag struct {
		Kind string `json:"kind"`
	}
	if err := json.Unmarshal(data, &tag); err != nil {
		return domain.Allocation{}, domain.HostScope{}, err
	}
	kind, known := ingressKind(tag.Kind)
	if !known {
		return domain.Allocation{}, domain.HostScope{}, fmt.Errorf("allocation kind %q is unknown", tag.Kind)
	}
	var a domain.Allocation
	var scope domain.HostScope
	switch kind {
	case domain.IngressVPNClient:
		var w vpnClientWire
		if err := json.Unmarshal(data, &w); err != nil {
			return domain.Allocation{}, domain.HostScope{}, err
		}
		tunnel, err := netip.ParsePrefix(w.Tunnel)
		if err != nil {
			return domain.Allocation{}, domain.HostScope{}, err
		}
		a = domain.Allocation{Ordinal: w.Ordinal, Tunnel: tunnel, PeerListenPort: w.PeerListenPort, TPROXYPort: w.TPROXYPort,
			Keys: w.Keys, NetworkID: w.NetworkID, Unrouted: w.Unrouted}
	case domain.IngressGateway:
		var w gatewayWire
		if err := json.Unmarshal(data, &w); err != nil {
			return domain.Allocation{}, domain.HostScope{}, err
		}
		a, scope = domain.HostAllocation(), domain.HostScope(w.Scope)
	case domain.IngressSmartDNS:
		var w smartDNSWire
		if err := json.Unmarshal(data, &w); err != nil {
			return domain.Allocation{}, domain.HostScope{}, err
		}
		address, err := netip.ParseAddr(w.Address)
		if err != nil {
			return domain.Allocation{}, domain.HostScope{}, err
		}
		a = domain.Allocation{Ordinal: w.Ordinal, DNSPort: w.DNSPort, TPROXYPort: w.TPROXYPort,
			Ingress: domain.Ingress{Kind: kind, Interface: w.Interface, Address: address, Allow: w.Allow}}
	default:
		var w listenerWire
		if err := json.Unmarshal(data, &w); err != nil {
			return domain.Allocation{}, domain.HostScope{}, err
		}
		address, err := netip.ParseAddr(w.Address)
		if err != nil {
			return domain.Allocation{}, domain.HostScope{}, err
		}
		a = domain.Allocation{Ordinal: w.Ordinal, Ingress: domain.Ingress{Kind: kind, Interface: w.Interface, Address: address,
			Port: w.Port, Allow: w.Allow, Username: w.Username, Password: w.Password, UDP: w.UDP, Target: w.Target,
			TargetPort: w.TargetPort, Network: w.Network}}
	}
	canonical, err := encodeAllocation(a, scope)
	if err != nil {
		return domain.Allocation{}, domain.HostScope{}, err
	}
	if !bytes.Equal(canonical, data) {
		return domain.Allocation{}, domain.HostScope{}, fmt.Errorf("a %s allocation not in its canonical encoding", kind)
	}
	return a, scope, nil
}

type evidenceWire struct {
	Server  refWire           `json:"server"`
	Kind    domain.SignalKind `json:"kind"`
	Verdict domain.Verdict    `json:"verdict"`
	Target  domain.TargetID   `json:"target,omitempty"`
	Round   uint8             `json:"round,omitempty"`
	At      time.Time         `json:"at"`
	NewConn *time.Duration    `json:"newConn,omitempty"`
	Ping    *time.Duration    `json:"ping,omitempty"`
}

type switchWire struct {
	Slots      []domain.SlotID `json:"slots"`
	From       selectionWire   `json:"from"`
	To         selectionWire   `json:"to"`
	Evidence   []evidenceWire  `json:"evidence,omitempty"`
	AllowUntil time.Time       `json:"allowUntil"`
}

func encodeSwitch(s domain.Switch) ([]byte, error) {
	w := switchWire{Slots: s.Slots, From: selectionToWire(s.From), To: selectionToWire(s.To), AllowUntil: s.AllowUntil}
	for _, e := range s.Evidence {
		w.Evidence = append(w.Evidence, evidenceWire{refToWire(e.Server), e.Kind, e.Verdict, e.Target, e.Round, e.At, e.NewConn, e.Ping})
	}
	return json.Marshal(w)
}

func decodeSwitch(data []byte, s *domain.Switch) error {
	var w switchWire
	if err := json.Unmarshal(data, &w); err != nil {
		return err
	}
	s.Slots, s.AllowUntil = w.Slots, w.AllowUntil
	var err error
	if s.From, err = selectionFromWire(w.From); err != nil {
		return err
	}
	if s.To, err = selectionFromWire(w.To); err != nil {
		return err
	}
	for _, e := range w.Evidence {
		ref, err := refFromWire(e.Server)
		if err != nil {
			return err
		}
		s.Evidence = append(s.Evidence, domain.EvidenceSummary{Server: ref, Kind: e.Kind, Verdict: e.Verdict, Target: e.Target, Round: e.Round, At: e.At, NewConn: e.NewConn, Ping: e.Ping})
	}
	return nil
}

// recordWire keeps stamps as Unix milliseconds and durations as microseconds, and groups samples by
// site, since the hourly flush rewrites every record that changed.
type recordWire struct {
	FirstSeen   int64               `json:"first,omitempty"`
	Samples     map[site][][3]int64 `json:"samples,omitempty"`
	Incidents   []int64             `json:"incidents,omitempty"`
	Outages     [][2]int64          `json:"outages,omitempty"`
	Past        float64             `json:"past,omitempty"`
	PastAt      int64               `json:"pastAt,omitempty"`
	Last        int64               `json:"last,omitempty"`
	Failures    int                 `json:"failures,omitempty"`
	Retries     int                 `json:"retries,omitempty"`
	SteppedAt   int64               `json:"steppedAt,omitempty"`
	Blamed      int                 `json:"blamed,omitempty"`
	BlamedSince int64               `json:"blamedSince,omitempty"`
	Streak      int                 `json:"streak,omitempty"`
	StreakAt    int64               `json:"streakAt,omitempty"`
	Seen        float64             `json:"seen,omitempty"`
	SeenAt      int64               `json:"seenAt,omitempty"`
	Revision    string              `json:"rev,omitempty"`
	Checked     int64               `json:"checked,omitempty"`
	Worked      [][2]int64          `json:"worked,omitempty"`
	WorkedFrom  int64               `json:"workedFrom,omitempty"`
}

func millisOf(t time.Time) int64 {
	if t.IsZero() {
		return 0
	}
	return t.UnixMilli()
}

func timeOf(ms int64) time.Time {
	if ms == 0 {
		return time.Time{}
	}
	return time.UnixMilli(ms).UTC()
}

func encodeRecord(r record) ([]byte, error) {
	w := recordWire{FirstSeen: millisOf(r.FirstSeen), Past: r.Past.Value, PastAt: millisOf(r.Past.At), Last: millisOf(r.Last), Failures: r.Failures, Retries: r.Retries,
		SteppedAt: millisOf(r.SteppedAt), Blamed: r.Blamed, BlamedSince: millisOf(r.BlamedSince), Streak: r.Streak, StreakAt: millisOf(r.StreakAt), Seen: r.Seen.Value, SeenAt: millisOf(r.Seen.At),
		Checked: millisOf(r.Checked), WorkedFrom: millisOf(r.WorkedFrom)}
	if r.Revision != (domain.Digest{}) {
		w.Revision = digestText(r.Revision)
	}
	for _, s := range r.Samples {
		if w.Samples == nil {
			w.Samples = map[site][][3]int64{}
		}
		w.Samples[s.Site] = append(w.Samples[s.Site], [3]int64{s.At.UnixMilli(), s.Ping.Microseconds(), s.NewConn.Microseconds()})
	}
	for _, at := range r.Incidents {
		w.Incidents = append(w.Incidents, millisOf(at))
	}
	for _, e := range r.Outages {
		w.Outages = append(w.Outages, [2]int64{millisOf(e.Start), millisOf(e.End)})
	}
	for _, i := range r.Worked {
		w.Worked = append(w.Worked, [2]int64{millisOf(i.from), millisOf(i.to)})
	}
	return json.Marshal(w)
}

type rankingWire struct {
	Site     site  `json:"site,omitempty"`
	Previous site  `json:"previous,omitempty"`
	Since    int64 `json:"since,omitempty"`
}

func encodeRanking(r rankedSite) ([]byte, error) {
	return json.Marshal(rankingWire{Site: r.Site, Previous: r.Previous, Since: millisOf(r.Since)})
}

func decodeRanking(data []byte) (rankedSite, error) {
	var w rankingWire
	err := json.Unmarshal(data, &w)
	return rankedSite{Site: w.Site, Previous: w.Previous, Since: timeOf(w.Since)}, err
}

func decodeRecord(data []byte) (record, error) {
	var w recordWire
	if err := json.Unmarshal(data, &w); err != nil {
		return record{}, err
	}
	r := record{FirstSeen: timeOf(w.FirstSeen), Past: decayed{w.Past, timeOf(w.PastAt)}, Last: timeOf(w.Last), Failures: w.Failures, Retries: w.Retries,
		SteppedAt: timeOf(w.SteppedAt), Blamed: w.Blamed, BlamedSince: timeOf(w.BlamedSince), Streak: w.Streak, StreakAt: timeOf(w.StreakAt), Seen: decayed{w.Seen, timeOf(w.SeenAt)},
		Checked: timeOf(w.Checked), WorkedFrom: timeOf(w.WorkedFrom)}
	var err error
	if r.Revision, err = parseDigest(w.Revision); err != nil {
		return record{}, err
	}
	for at, samples := range w.Samples {
		for _, s := range samples {
			r.Samples = append(r.Samples, sample{At: timeOf(s[0]), Site: at, Ping: time.Duration(s[1]) * time.Microsecond, NewConn: time.Duration(s[2]) * time.Microsecond})
		}
	}
	slices.SortStableFunc(r.Samples, func(a, b sample) int { return a.At.Compare(b.At) })
	for _, at := range w.Incidents {
		r.Incidents = append(r.Incidents, timeOf(at))
	}
	for _, e := range w.Outages {
		r.Outages = append(r.Outages, episode{timeOf(e[0]), timeOf(e[1])})
	}
	for _, i := range w.Worked {
		r.Worked = append(r.Worked, interval{timeOf(i[0]), timeOf(i[1])})
	}
	return r, nil
}
