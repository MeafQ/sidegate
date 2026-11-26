package domain

import (
	"slices"
	"time"
)

type RuleListID string
type RuleListRevision uint64

// RuleList is owner intent for one list of domains and IPv4 ranges a slot's rule matches. What it
// holds is a RuleListSnapshot, and a remote one's fetch progress a RuleListFetchState.
type RuleList struct {
	ID       RuleListID
	Revision RuleListRevision // Moves only on an owner write. The page's If-Match.
	Name     string
	Origin   RuleListOrigin
}

// RuleListRemote is a list fetched from a URL on a schedule. Selection is what is picked of a URL that
// holds many lists, and nil for one that holds one.
type RuleListRemote struct {
	Location     SecretRef // The URL can hold a token, so it never appears in public DTOs.
	RefreshEvery time.Duration
	Paused       bool
	Selection    *RuleListSelection
}

// RuleListSelectionKind is how a selection picks.
type RuleListSelectionKind string

const (
	// SelectGeoTags picks tags of a geosite.dat or geoip.dat bundle, and unions them.
	SelectGeoTags RuleListSelectionKind = "geoTags"
	// SelectProfileBucket picks one bucket of a Happ or INCY routing profile.
	SelectProfileBucket RuleListSelectionKind = "profileBucket"
)

// MaxSelectedTags bounds the tags one list picks.
const MaxSelectedTags = 64

// RuleListSelection picks lists of a URL that holds many. For SelectGeoTags, Tags are the tag names,
// each in the lower case they are matched by, sorted and without repeats, and Bucket is empty. For
// SelectProfileBucket, Bucket is one of ProfileBuckets and Tags is empty.
type RuleListSelection struct {
	Kind   RuleListSelectionKind
	Tags   []string
	Bucket ProfileBucket `json:",omitempty"`
}

// Equal says a and b pick the same, nil being no selection.
func (a *RuleListSelection) Equal(b *RuleListSelection) bool {
	if a == nil || b == nil {
		return a == b
	}
	return a.Kind == b.Kind && slices.Equal(a.Tags, b.Tags) && a.Bucket == b.Bucket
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

// RuleListManual is a list the owner pasted. The text holds no credential, so the page reads it back.
type RuleListManual struct{ Text string }

// RuleListOrigin is exactly one of RuleListRemote or RuleListManual, by constructor.
type RuleListOrigin struct {
	remote *RuleListRemote
	manual *RuleListManual
}

func RemoteRuleList(r RuleListRemote) RuleListOrigin { return RuleListOrigin{remote: &r} }
func ManualRuleList(m RuleListManual) RuleListOrigin { return RuleListOrigin{manual: &m} }

func (o RuleListOrigin) Remote() (RuleListRemote, bool) {
	if o.remote == nil {
		return RuleListRemote{}, false
	}
	return *o.remote, true
}

func (o RuleListOrigin) Manual() (RuleListManual, bool) {
	if o.manual == nil {
		return RuleListManual{}, false
	}
	return *o.manual, true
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

// RuleListFetchState is the memory of one remote list's fetches. The zero value was never fetched.
// Failure is the last one's code, empty after a success.
type RuleListFetchState struct {
	ETag, LastModified   string
	CheckedAt, UpdatedAt time.Time
	Failures             uint32
	Failure              string
	RetryAfter           time.Time
}
