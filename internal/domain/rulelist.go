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

// SelectGeoTags picks tags of a geosite.dat or geoip.dat bundle, and unions them.
const SelectGeoTags RuleListSelectionKind = "geoTags"

// MaxSelectedTags bounds the tags one list picks.
const MaxSelectedTags = 64

// RuleListSelection picks lists of a bundle. For SelectGeoTags, Tags are the tag names, each in the
// lower case they are matched by, sorted and without repeats.
type RuleListSelection struct {
	Kind RuleListSelectionKind
	Tags []string
}

// Equal says a and b pick the same, nil being no selection.
func (a *RuleListSelection) Equal(b *RuleListSelection) bool {
	if a == nil || b == nil {
		return a == b
	}
	return a.Kind == b.Kind && slices.Equal(a.Tags, b.Tags)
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
