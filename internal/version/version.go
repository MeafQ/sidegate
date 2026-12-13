// Package version defines the release tags the updater accepts: a stable vX.Y.Z, or a candidate
// vX.Y.Z-rc.N that comes before it. Each number is canonical (no leading zero) and at most nine digits.
// web/shared/version.ts parses the same tags; testdata holds the tables both are tested against.
package version

import (
	"cmp"
	"regexp"
	"slices"
	"strconv"
)

// Release is a release tag's numbers.
type Release struct {
	core      [3]uint64
	rc        uint64
	candidate bool
}

var tag = regexp.MustCompile(`^v(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})(?:-rc\.(0|[1-9][0-9]{0,8}))?$`)

// Parse rejects leading zeros and limits each number to nine digits, as the release scripts do.
func Parse(text string) (Release, bool) {
	var v Release
	match := tag.FindStringSubmatch(text)
	if match == nil {
		return v, false
	}
	for i := range v.core {
		v.core[i], _ = strconv.ParseUint(match[i+1], 10, 64)
	}
	if v.candidate = match[4] != ""; v.candidate {
		v.rc, _ = strconv.ParseUint(match[4], 10, 64)
	}
	return v, true
}

// Candidate reports whether v is a release candidate, vX.Y.Z-rc.N.
func (v Release) Candidate() bool { return v.candidate }

// Compare orders releases by major, minor, then patch; of one vX.Y.Z, rc.0 < rc.1 < … < the stable release.
func (v Release) Compare(other Release) int {
	if c := slices.Compare(v.core[:], other.core[:]); c != 0 {
		return c
	}
	if v.candidate != other.candidate {
		if v.candidate {
			return -1
		}
		return 1
	}
	return cmp.Compare(v.rc, other.rc)
}
