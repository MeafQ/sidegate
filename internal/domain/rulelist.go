package domain

import (
	"crypto/sha256"
	"errors"
	"slices"
	"time"
)

type RuleSourceID string
type RuleSourceRevision uint64

// URLDigest is the SHA-256 of a rule source's canonical URL, which no two sources share.
type URLDigest [sha256.Size]byte

// RuleSource is one URL the gateway fetches on a schedule, and what it holds. The rule lists made of
// it are what a split route's rules match; the source is what is fetched, once for all of them.
type RuleSource struct {
	ID           RuleSourceID
	Revision     RuleSourceRevision // Moves only on an owner write. The page's If-Match.
	Name         string
	Location     SecretRef // The URL can hold a token, so it never appears in public DTOs.
	URLDigest    URLDigest
	RefreshEvery time.Duration
	Paused       bool
	Holds        RuleSourceHolds
}

// SourceShape is what a rule source's URL holds.
type SourceShape string

const (
	ShapeSingle  SourceShape = "single"  // One list, in any format a pasted one could be.
	ShapeBundle  SourceShape = "bundle"  // An Xray geosite.dat or geoip.dat of tagged lists.
	ShapeProfile SourceShape = "profile" // A Happ or INCY routing profile of six buckets.
)

// BundleKind is what a bundle's tagged lists hold.
type BundleKind string

const (
	BundleGeoSite BundleKind = "geosite"
	BundleGeoIP   BundleKind = "geoip"
)

func (k BundleKind) Valid() bool { return k == BundleGeoSite || k == BundleGeoIP }

// ProfileHolds is what a routing profile said when it was last accepted: its name, the order its
// actions match in, and where what no bucket matches goes.
type ProfileHolds struct {
	Name    string
	Order   [3]ProfileAction
	Default ProfileAction
}

// RuleSourceHolds is exactly one shape, by constructor: a single list, a bundle of one kind, or a
// routing profile with what it said.
type RuleSourceHolds struct {
	shape   SourceShape
	bundle  BundleKind
	profile ProfileHolds
}

func SingleHolds() RuleSourceHolds { return RuleSourceHolds{shape: ShapeSingle} }
func BundleHolds(kind BundleKind) RuleSourceHolds {
	return RuleSourceHolds{shape: ShapeBundle, bundle: kind}
}
func ProfileHeld(p ProfileHolds) RuleSourceHolds {
	return RuleSourceHolds{shape: ShapeProfile, profile: p}
}
func (h RuleSourceHolds) Shape() SourceShape         { return h.shape }
func (h RuleSourceHolds) Bundle() (BundleKind, bool) { return h.bundle, h.shape == ShapeBundle }
func (h RuleSourceHolds) Profile() (ProfileHolds, bool) {
	return h.profile, h.shape == ShapeProfile
}

// FetchOutcome is how a rule source's last fetch ended.
type FetchOutcome string

const (
	OutcomeNever     FetchOutcome = "never"
	OutcomeOK        FetchOutcome = "ok"        // Read, and something changed.
	OutcomeUnchanged FetchOutcome = "unchanged" // A 304, or a read that changed nothing.
	OutcomePartial   FetchOutcome = "partial"   // A bundle's read some lists took and some didn't.
	OutcomeFailed    FetchOutcome = "failed"
)

// RuleSourceFetchState is the memory of one rule source's fetches. The zero value was never fetched.
// Failure is the last one's code, empty after a success, and MissingTags the qualified tags a profile's
// bundles lacked when that failed it, sorted and once each.
type RuleSourceFetchState struct {
	ETag, LastModified   string
	CheckedAt, UpdatedAt time.Time
	Failures             uint32
	Failure              string
	RetryAfter           time.Time
	Outcome              FetchOutcome
	MissingTags          []string
}

type RuleListID string
type RuleListRevision uint64

// RuleList is owner intent for one list of domains and IPv4 ranges a split route's rule matches: text
// the owner pasted, or what is picked of a rule source. What it holds is a RuleListSnapshot.
type RuleList struct {
	ID       RuleListID
	Revision RuleListRevision // Moves only on an owner write, or as a profile adds the list. The page's If-Match.
	Name     string
	Origin   RuleListOrigin
	// AutoNamed says its source named it, as a profile names a bucket's list, so a new name of the
	// source renames it too. The owner's own name for it clears it.
	AutoNamed bool
}

// ProfileBucket is one of a Happ or INCY routing profile's six lists, by the field that holds it.
type ProfileBucket string

const (
	BlockSites  ProfileBucket = "BlockSites"
	BlockIP     ProfileBucket = "BlockIp"
	ProxySites  ProfileBucket = "ProxySites"
	ProxyIP     ProfileBucket = "ProxyIp"
	DirectSites ProfileBucket = "DirectSites"
	DirectIP    ProfileBucket = "DirectIp"
)

// ProfileBuckets is every bucket, in the order a profile's fields are read.
var ProfileBuckets = []ProfileBucket{BlockSites, BlockIP, ProxySites, ProxyIP, DirectSites, DirectIP}

// ProfileAction is what a profile does with the traffic a bucket matches.
type ProfileAction string

const (
	ActionBlock  ProfileAction = "block"
	ActionProxy  ProfileAction = "proxy"
	ActionDirect ProfileAction = "direct"
)

// BucketKind is what a bucket's entries are: names, or IPv4 ranges.
type BucketKind string

const (
	BucketDomains BucketKind = "domains"
	BucketIPs     BucketKind = "ips"
)

func (b ProfileBucket) Valid() bool { return slices.Contains(ProfileBuckets, b) }

// Action is the bucket's action, and empty for an invalid bucket.
func (b ProfileBucket) Action() ProfileAction {
	switch b {
	case BlockSites, BlockIP:
		return ActionBlock
	case ProxySites, ProxyIP:
		return ActionProxy
	case DirectSites, DirectIP:
		return ActionDirect
	}
	return ""
}

// Kind is what the bucket's entries are, and empty for an invalid bucket.
func (b ProfileBucket) Kind() BucketKind {
	switch b {
	case BlockSites, ProxySites, DirectSites:
		return BucketDomains
	case BlockIP, ProxyIP, DirectIP:
		return BucketIPs
	}
	return ""
}

// Label is the bucket as a list made of it is named after it.
func (b ProfileBucket) Label() string {
	return map[ProfileBucket]string{BlockSites: "Block sites", BlockIP: "Block IPs", ProxySites: "Proxy sites",
		ProxyIP: "Proxy IPs", DirectSites: "Direct sites", DirectIP: "Direct IPs"}[b]
}

// MaxSelectedTags bounds the tags one list picks of a bundle.
const MaxSelectedTags = 64

// PickKind is how a list picks what its rule source holds.
type PickKind string

const (
	PickWhole  PickKind = "whole"  // The one list a single source holds.
	PickTags   PickKind = "tags"   // The union of tags of a bundle.
	PickBucket PickKind = "bucket" // One bucket of a routing profile.
)

var ErrBadTags = errors.New("a list picks 1 to 64 tags, sorted and once each")

// RuleListPick is exactly one kind, by constructor. Tags are as a bundle matches them, sorted and once
// each.
type RuleListPick struct {
	kind   PickKind
	tags   []string
	bucket ProfileBucket
}

func WholePick() RuleListPick                 { return RuleListPick{kind: PickWhole} }
func BucketPick(b ProfileBucket) RuleListPick { return RuleListPick{kind: PickBucket, bucket: b} }

// TagsPick picks tags already normalized: 1 to MaxSelectedTags, sorted and once each.
func TagsPick(tags []string) (RuleListPick, error) {
	if len(tags) == 0 || len(tags) > MaxSelectedTags || !slices.IsSorted(tags) || slices.Contains(tags, "") || len(slices.Compact(slices.Clone(tags))) != len(tags) {
		return RuleListPick{}, ErrBadTags
	}
	return RuleListPick{kind: PickTags, tags: slices.Clone(tags)}, nil
}

func (p RuleListPick) Kind() PickKind        { return p.kind }
func (p RuleListPick) Tags() []string        { return p.tags }
func (p RuleListPick) Bucket() ProfileBucket { return p.bucket }
func (p RuleListPick) Equal(o RuleListPick) bool {
	return p.kind == o.kind && p.bucket == o.bucket && slices.Equal(p.tags, o.tags)
}

// RuleListManual is a list the owner pasted. The text holds no credential, so the page reads it back.
type RuleListManual struct{ Text string }

// FromRuleSource is a list picked of a rule source.
type FromRuleSource struct {
	SourceID RuleSourceID
	Pick     RuleListPick
}

// RuleListOrigin is exactly one of RuleListManual or FromRuleSource, by constructor.
type RuleListOrigin struct {
	manual *RuleListManual
	from   *FromRuleSource
}

func ManualRuleList(m RuleListManual) RuleListOrigin { return RuleListOrigin{manual: &m} }
func FromSource(f FromRuleSource) RuleListOrigin     { return RuleListOrigin{from: &f} }

func (o RuleListOrigin) Manual() (RuleListManual, bool) {
	if o.manual == nil {
		return RuleListManual{}, false
	}
	return *o.manual, true
}

func (o RuleListOrigin) From() (FromRuleSource, bool) {
	if o.from == nil {
		return FromRuleSource{}, false
	}
	return *o.from, true
}

// RuleListSnapshot is the last accepted content of a list, sorted and without repeats, and immutable
// once made. Digest is the SHA-256 of both slices in hex. Domains are in the core's own syntax,
// "domain:" or "full:", and IPs are IPv4 prefixes. Skipped counts a remote list's lines that held
// neither.
type RuleListSnapshot struct {
	Digest  string
	Domains []string
	IPs     []string
	Skipped int
}

// Empty says the list has no entries, so nothing can match it.
func (s RuleListSnapshot) Empty() bool { return len(s.Domains) == 0 && len(s.IPs) == 0 }

// RuleListState is what was last observed of a list picked of a rule source, beside its snapshot.
// UpdatedAt is when its snapshot last changed. AddedAt is when a profile added it after the source was
// made, and zero once a split route used it. Failure and MissingTags say why a bundle's last read kept
// its snapshot, and RemovedUpstream that its profile no longer holds its bucket while a rule matches it.
type RuleListState struct {
	UpdatedAt       time.Time
	AddedAt         time.Time
	Failure         string
	MissingTags     []string
	RemovedUpstream bool
}
