package domain

import (
	"crypto/sha256"
	"slices"
	"strings"
	"time"
)

type MatchSourceID string
type MatchSourceRevision uint64

// URLDigest is the SHA-256 of a feed's canonical URL, which no two feeds share.
type URLDigest [sha256.Size]byte

// EntrySet is a list's entries as last accepted, sorted and without repeats, and immutable once made.
// Digest is the SHA-256 of both slices in hex. Domains are in the core's own syntax, "domain:" or
// "full:", and IPs are IPv4 prefixes. Skipped counts a remote list's lines that held neither.
type EntrySet struct {
	Digest  string
	Domains []string
	IPs     []string
	Skipped int
}

// Empty says the set has no entries, so nothing can match it.
func (s EntrySet) Empty() bool { return len(s.Domains) == 0 && len(s.IPs) == 0 }

// Slice is one part of a list a rule can refer to, as last accepted. It is loaded once UpdatedAt is set.
// A slice whose read failed keeps its entries, frozen, and says why in Failure.
type Slice struct {
	Entries   EntrySet
	UpdatedAt time.Time
	Failure   string
}

func (s Slice) Loaded() bool { return !s.UpdatedAt.IsZero() }

// HoldsKind is what a feed's URL holds.
type HoldsKind string

const (
	HoldsSingle  HoldsKind = "single"  // One list, in any format a pasted one could be.
	HoldsGeoDat  HoldsKind = "geodat"  // An Xray geosite.dat or geoip.dat of tagged lists.
	HoldsProfile HoldsKind = "profile" // A Happ or INCY routing profile of six cells.
)

// BundleKind is what a bundle's tagged lists hold.
type BundleKind string

const (
	BundleGeoSite BundleKind = "geosite"
	BundleGeoIP   BundleKind = "geoip"
)

func (k BundleKind) Valid() bool { return k == BundleGeoSite || k == BundleGeoIP }

// MaxCatalog bounds the tags a bundle's catalog holds.
const MaxCatalog = 4096

// TagInfo is one tagged list of a bundle: the entries it would give and those it skips, counted item by
// item before repeats fold.
type TagInfo struct {
	Name                  string
	Domains, IPs, Skipped int
}

// ProfileHolds is what a routing profile said when it was last accepted: its name, the order its
// actions match in, and where what no cell matches goes.
type ProfileHolds struct {
	Name    string
	Order   [3]ProfileAction
	Default ProfileAction
}

// Holds is exactly one kind, by constructor: a single list, a bundle of one kind with its catalog of
// tags, or a routing profile with what it said.
type Holds struct {
	kind    HoldsKind
	bundle  BundleKind
	catalog []TagInfo
	profile ProfileHolds
}

func SingleHolds() Holds { return Holds{kind: HoldsSingle} }

// GeoDatHolds is a bundle of kind, its tags in order of name.
func GeoDatHolds(kind BundleKind, catalog []TagInfo) Holds {
	return Holds{kind: HoldsGeoDat, bundle: kind, catalog: slices.Clone(catalog)}
}
func ProfileHeld(p ProfileHolds) Holds { return Holds{kind: HoldsProfile, profile: p} }

func (h Holds) Kind() HoldsKind { return h.kind }
func (h Holds) GeoDat() (BundleKind, []TagInfo, bool) {
	return h.bundle, h.catalog, h.kind == HoldsGeoDat
}
func (h Holds) Profile() (ProfileHolds, bool) { return h.profile, h.kind == HoldsProfile }

// Equal says two holds say the same, catalog and all.
func (h Holds) Equal(o Holds) bool {
	return h.kind == o.kind && h.bundle == o.bundle && h.profile == o.profile && slices.Equal(h.catalog, o.catalog)
}

// ListFeed is a URL the gateway fetches on a schedule, and what it holds.
type ListFeed struct {
	Location     SecretRef // The URL can hold a token, so it never appears in public DTOs.
	URLDigest    URLDigest
	RefreshEvery time.Duration
	Paused       bool
	Holds        Holds
}

// MatchSource is a list a route's rules refer to: text the owner pasted, or a feed. Exactly one is set,
// by constructor. Its name is unique among them all.
type MatchSource struct {
	ID       MatchSourceID
	Revision MatchSourceRevision // Moves only on an owner write. The page's If-Match.
	Name     string
	manual   *string
	feed     *ListFeed
}

// ManualSource is pasted text, which holds no credential, so the page reads it back.
func ManualSource(id MatchSourceID, revision MatchSourceRevision, name, text string) MatchSource {
	return MatchSource{ID: id, Revision: revision, Name: name, manual: &text}
}

func FeedSource(id MatchSourceID, revision MatchSourceRevision, name string, f ListFeed) MatchSource {
	return MatchSource{ID: id, Revision: revision, Name: name, feed: &f}
}

func (s MatchSource) Text() (string, bool) {
	if s.manual == nil {
		return "", false
	}
	return *s.manual, true
}

func (s MatchSource) Feed() (ListFeed, bool) {
	if s.feed == nil {
		return ListFeed{}, false
	}
	return *s.feed, true
}

// WithFeed is s with f, for a feed.
func (s MatchSource) WithFeed(f ListFeed) MatchSource {
	s.feed = &f
	return s
}

// WithText is s with text, for a pasted list.
func (s MatchSource) WithText(text string) MatchSource {
	s.manual = &text
	return s
}

// ValidSlice says slice names something s can hold, whatever it holds now: "" of a pasted list or a
// single feed, a tag of a bundle (validTag says which are), a profile's action or one of its cells.
func (s MatchSource) ValidSlice(slice string, validTag func(string) bool) bool {
	f, isFeed := s.Feed()
	switch {
	case !isFeed || f.Holds.Kind() == HoldsSingle:
		return slice == ""
	case f.Holds.Kind() == HoldsGeoDat:
		return validTag(slice)
	}
	_, isCell := BucketOfCell(slice)
	return isCell || slices.Contains(ProfileActions, ProfileAction(slice))
}

// FetchOutcome is how a feed's last fetch ended.
type FetchOutcome string

const (
	OutcomeNever     FetchOutcome = "never"
	OutcomeOK        FetchOutcome = "ok"        // Read, and something changed.
	OutcomeUnchanged FetchOutcome = "unchanged" // A 304, or a read that changed nothing.
	OutcomePartial   FetchOutcome = "partial"   // A bundle's read some tags took and some didn't.
	OutcomeFailed    FetchOutcome = "failed"
)

// FeedFetch is the memory of one feed's fetches. The zero value was never fetched. Failure is the last
// one's code, empty after a success, and MissingTags the qualified tags a profile's bundles lacked when
// that failed it, sorted and once each.
type FeedFetch struct {
	ETag, LastModified   string
	CheckedAt, UpdatedAt time.Time
	Failures             uint32
	Failure              string
	RetryAfter           time.Time
	Outcome              FetchOutcome
	MissingTags          []string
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

// ProfileActions is every action, as a ref names it.
var ProfileActions = []ProfileAction{ActionBlock, ActionProxy, ActionDirect}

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

// Cell is the slice a profile's bucket is stored and referred to as: "block:domains" for BlockSites.
func (b ProfileBucket) Cell() string { return string(b.Action()) + ":" + string(b.Kind()) }

// BucketOfCell is the bucket a cell names, and false for anything else.
func BucketOfCell(cell string) (ProfileBucket, bool) {
	for _, b := range ProfileBuckets {
		if b.Cell() == cell {
			return b, true
		}
	}
	return "", false
}

// CellsOf is the cells of a profile's action ref, its domains and then its IPs, and the cell alone for a
// cell ref.
func CellsOf(slice string) []string {
	if strings.Contains(slice, ":") {
		return []string{slice}
	}
	return []string{slice + ":" + string(BucketDomains), slice + ":" + string(BucketIPs)}
}
