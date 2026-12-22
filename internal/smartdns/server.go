package smartdns

import (
	"context"
	"errors"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"time"

	"golang.org/x/net/dns/dnsmessage"

	"sidegate/internal/domain"
)

// Policy is published as one snapshot after the route revision is verified.
// LocalDomain is the gateway's own DNS suffix, if configured.
type Policy struct {
	Allow       []netip.Prefix
	RouteID     domain.RouteID
	Slot        domain.SlotID
	Matcher     *Matcher
	LocalDomain string
	PassThrough func(netip.Addr) bool // A real answer the IP policy leaves native.
}

type ProbeHit struct {
	Slot          domain.SlotID
	Bridge, Nonce string
	Family        int // Client transport (4 or 6), independent of the question type.
	ClientIP      netip.Addr
	At            time.Time
}

// ProbeHits retains the newest observation per transport family. Callers own synchronization.
type ProbeHits struct {
	IPv4, IPv6 ProbeHit
}

func (h *ProbeHits) Observe(hit ProbeHit) {
	switch hit.Family {
	case 4:
		if hit.At.After(h.IPv4.At) {
			h.IPv4 = hit
		}
	case 6:
		if hit.At.After(h.IPv6.At) {
			h.IPv6 = hit
		}
	}
}

type BlockEvent struct {
	RouteID  domain.RouteID
	Slot     domain.SlotID
	Bridge   string
	ClientIP netip.Addr
	Network  string // "dns", "tcp", or "udp"
	Domain   string // DNS name for "dns", or host:port for "tcp"/"udp".
	RuleID   domain.RuleID
	At       time.Time
}

// Callbacks run synchronously on concurrent query handlers. They must return
// promptly and cannot close the listener or server from the handler.
type ServerOptions struct {
	Upstream      string // host:port, default 127.0.0.1:53
	Timeout       time.Duration
	MaxConcurrent int // Outstanding UDP queries across all bridges.
	MaxTCPConns   int // Open TCP connections across all bridges.
	OnProbe       func(ProbeHit)
	OnBlock       func(BlockEvent)
	OnDrop        func(slot domain.SlotID, what string) // Each thing a limit dropped, in the plural.
}

// Endpoint identifies one Network slot's listener on one bridge.
type Endpoint struct {
	Bridge string
	Port   uint16
}

type Server struct {
	pool     *Pool
	opts     ServerOptions
	policies sync.Map // Endpoint -> Policy
	queries  *places
	conns    *places

	mu        sync.Mutex
	listeners map[*Listener]struct{}
	closed    bool
	closeOnce sync.Once
}

// NewServer shares a pool across listeners. Its caller owns the pool's lifetime.
func NewServer(pool *Pool, opts ServerOptions) *Server {
	if opts.Upstream == "" {
		opts.Upstream = "127.0.0.1:53"
	}
	if opts.Timeout <= 0 {
		opts.Timeout = 5 * time.Second
	}
	if opts.MaxConcurrent <= 0 {
		opts.MaxConcurrent = 256
	}
	if opts.MaxTCPConns <= 0 {
		opts.MaxTCPConns = 128
	}
	return &Server{
		pool: pool, opts: opts,
		queries:   newPlaces(opts.MaxConcurrent),
		conns:     newPlaces(opts.MaxTCPConns),
		listeners: make(map[*Listener]struct{}),
	}
}

// SetPolicy affects the next query, including on existing TCP connections.
func (s *Server) SetPolicy(at Endpoint, policy Policy) {
	policy.LocalDomain = canonical(policy.LocalDomain)
	s.policies.Store(at, policy)
}

func (s *Server) ClearPolicy(at Endpoint) { s.policies.Delete(at) }

func (s *Server) dropped(slot domain.SlotID, what string) {
	if s.opts.OnDrop != nil {
		s.opts.OnDrop(slot, what)
	}
}

func (s *Server) Policy(at Endpoint) Policy {
	value, _ := s.policies.Load(at)
	policy, _ := value.(Policy)
	return policy
}

func local(name, localDomain string) bool {
	if !strings.Contains(name, ".") {
		return true
	}
	for _, suffix := range []string{"local", "internal", "home.arpa", "localdomain", "in-addr.arpa", "ip6.arpa", localDomain} {
		if suffix != "" && (name == suffix || strings.HasSuffix(name, "."+suffix)) {
			return true
		}
	}
	return false
}

func (s *Server) answer(ctx context.Context, at Endpoint, client netip.Addr, network string, wire []byte) []byte {
	policy := s.Policy(at)
	// Recheck persistent TCP clients after an allow-list edit.
	if len(policy.Allow) != 0 && !slices.ContainsFunc(policy.Allow, func(p netip.Prefix) bool { return p.Contains(client) }) {
		return nil
	}
	q, ok := parseQuery(wire)
	if !ok {
		return nil
	}
	if q.question.Class == dnsmessage.ClassINET && q.header.OpCode == 0 {
		if reply := s.synthesize(ctx, policy, at.Bridge, client, q, network, wire); reply != nil {
			return reply
		}
	}
	reply, err := s.exchange(ctx, network, wire)
	if err != nil || !capTTLs(reply, q.header.ID) {
		return q.failure()
	}
	return reply
}

func (s *Server) synthesize(ctx context.Context, policy Policy, bridge string, client netip.Addr, q query, network string, wire []byte) []byte {
	name := canonical(q.question.Name.String())
	switch name {
	// Firefox's DoH and Apple's iCloud Private Relay each resolve names out of sight of the domain
	// rules, and each stays off on a network that denies the name it asks for first.
	case "use-application-dns.net", "mask.icloud.com", "mask-h2.icloud.com":
		return q.negative(dnsmessage.RCodeNameError)
	case "_dns.resolver.arpa":
		return q.negative(dnsmessage.RCodeSuccess)
	}
	if nonce, ok := strings.CutSuffix(name, ".check.sidegate.internal"); ok && !strings.Contains(nonce, ".") && validName(nonce) {
		if s.opts.OnProbe != nil {
			family := 4
			if client.Is6() {
				family = 6
			}
			s.opts.OnProbe(ProbeHit{Slot: policy.Slot, Bridge: bridge, Nonce: nonce, Family: family, ClientIP: client, At: time.Now()})
		}
		switch q.question.Type {
		case dnsmessage.TypeA:
			return q.address(netip.AddrFrom4([4]byte{127, 0, 0, 1}), 0)
		case dnsmessage.TypeAAAA:
			return q.address(netip.IPv6Loopback(), 0)
		default:
			return q.negative(dnsmessage.RCodeSuccess)
		}
	}
	if local(name, policy.LocalDomain) {
		return nil
	}
	match, ok := policy.Matcher.Match(name)
	if !ok || match.Action == ActionDirect && !match.Mirror {
		return nil
	}
	switch match.Action {
	case ActionBlock:
		if s.opts.OnBlock != nil {
			s.opts.OnBlock(BlockEvent{Slot: policy.Slot, RouteID: policy.RouteID, Bridge: bridge, ClientIP: client, Network: "dns", Domain: name, RuleID: match.RuleID, At: time.Now()})
		}
		return q.negative(dnsmessage.RCodeNameError)
	case ActionProxy, ActionDirect:
		switch q.question.Type {
		case dnsmessage.TypeA:
			if match.Action == ActionDirect {
				reply, err := s.exchange(ctx, network, wire)
				if err == nil && capTTLs(reply, q.header.ID) && policy.nativeAnswer(reply, q.question, network) {
					return reply
				}
			}
			if s.pool == nil {
				return q.failure()
			}
			addr, err := s.pool.Allocate(name, Holder{bridge, client})
			if err != nil {
				if errors.Is(err, ErrPoolExhausted) {
					s.dropped(policy.Slot, "lookups of new names")
				}
				return q.failure()
			}
			return q.address(addr, uint32(s.pool.ttl/time.Second))
		case dnsmessage.TypeAAAA, dnsmessage.TypeHTTPS, dnsmessage.TypeSVCB, dnsmessage.TypeALL:
			return q.negative(dnsmessage.RCodeSuccess)
		}
	}
	return nil
}

// A complete answer must not steer the client into an IP rule. A truncated
// UDP response asks the client to repeat the lookup over TCP.
func (p Policy) nativeAnswer(wire []byte, question dnsmessage.Question, network string) bool {
	var m dnsmessage.Message
	if m.Unpack(wire) != nil || len(m.Questions) != 1 || m.Questions[0] != question {
		return false
	}
	if m.Truncated {
		return network == "udp"
	}
	if m.RCode == dnsmessage.RCodeNameError {
		return true
	}
	if p.PassThrough == nil || m.RCode != dnsmessage.RCodeSuccess {
		return false
	}
	found := false
	for _, answer := range m.Answers {
		if a, ok := answer.Body.(*dnsmessage.AResource); ok {
			if !p.PassThrough(netip.AddrFrom4(a.A)) {
				return false
			}
			found = true
		}
	}
	return found
}
