package rulelist

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/netip"
	"slices"
	"strings"

	"sidegate/internal/catalogue"
	"sidegate/internal/domain"
)

// A Happ or INCY routing profile: a small JSON object of six buckets, each a list of Xray routing
// entries, beside the URLs of the geosite.dat and geoip.dat bundles its "geosite:" and "geoip:"
// entries name tags of, and the order the buckets match in. Only the buckets and that order are
// applied; every other field is reported as ignored.
const (
	// MaxProfileBytes bounds a profile's JSON.
	MaxProfileBytes = 64 << 10
	// MaxNestedURLs bounds the distinct bundles one profile reads. The format names two at most.
	MaxNestedURLs = 8
)

var (
	ErrDeeplinkNotSupported = errors.New("A happ:// or incy:// link pins the lists it names, so it never refreshes. Use the routing profile's JSON URL instead")
	ErrNotProfile           = errors.New("Not a routing profile")
	// ErrNestedNotBundle is a profile whose geosite or geoip URL holds something other than a bundle,
	// another profile too: a profile reads bundles one level down and no further.
	ErrNestedNotBundle = errors.New("A routing profile's geosite and geoip URLs must hold .dat bundles")
	ErrTooManyNested   = errors.New("A routing profile names too many bundles")

	// profileLimits bound the stream of a URL known to hold a profile, so one past MaxProfileBytes
	// fails having read one byte more. A compressed one has room for gzip's framing.
	profileLimits = catalogue.Limits{CompressedBytes: MaxProfileBytes + 1<<10, DecodedBytes: MaxProfileBytes}
	// ErrSharedBundleURL is a profile whose geosite and geoip URLs are one: a .dat bundle is one kind
	// or the other, never both.
	ErrSharedBundleURL = errors.New("A routing profile's geosite and geoip URLs must name different bundles")
)

// IsDeeplink says text is a Happ or INCY deeplink, which embeds a profile whose bundle URLs are pinned.
func IsDeeplink(text string) bool {
	head := strings.ToLower(strings.TrimSpace(strings.TrimPrefix(text, "\xef\xbb\xbf")))
	return strings.HasPrefix(head, "happ://") || strings.HasPrefix(head, "incy://")
}

// DefaultRouteOrder is the order a profile's buckets match in when it names none it may.
var DefaultRouteOrder = [3]domain.ProfileAction{domain.ActionBlock, domain.ActionProxy, domain.ActionDirect}

// Profile is what a routing profile says, all of it public but its bundle URLs, which may carry a
// token and never leave the daemon.
type Profile struct {
	Name           string
	GlobalProxy    bool
	RouteOrder     [3]domain.ProfileAction
	DomainStrategy string // Read and shown, never applied.
	GeositeURL     string
	GeoIPURL       string
	Buckets        map[domain.ProfileBucket]BucketSpec // Each bucket the profile holds as an array.
	Ignored        []string                            // Fields present and never applied, sorted, once each.
	Fingerprint    string
}

// BucketSpec is what one bucket's entries say: tags of the bundle its kind reads, and entries of its
// own, each checked as a pasted one would be. Skipped counts the entries that are neither.
type BucketSpec struct {
	Tags     []string // Sorted, once each, as TagKey has them.
	suffixes []string
	exact    []string
	ranges   []netip.Prefix
	Skipped  int
}

// Empty says the bucket names nothing a list could hold.
func (b BucketSpec) Empty() bool {
	return len(b.Tags) == 0 && len(b.suffixes) == 0 && len(b.exact) == 0 && len(b.ranges) == 0
}

// DefaultExit is where the profile sends what no bucket matches.
func (p Profile) DefaultExit() domain.ProfileAction {
	if p.GlobalProxy {
		return domain.ActionProxy
	}
	return domain.ActionDirect
}

// RouteOrderText is the route order as a profile writes it.
func (p Profile) RouteOrderText() string {
	return string(p.RouteOrder[0]) + "-" + string(p.RouteOrder[1]) + "-" + string(p.RouteOrder[2])
}

// Order is the buckets that name something, in the order they are matched: every Sites bucket by the
// route order, then every Ip one by it. An IP rule never stands before a domain rule, so a name a
// later Sites bucket holds is never caught by an address an earlier Ip bucket holds.
func (p Profile) Order() []domain.ProfileBucket {
	var out []domain.ProfileBucket
	for _, b := range p.Ordered(domain.ProfileBuckets) {
		if spec, ok := p.Buckets[b]; ok && !spec.Empty() {
			out = append(out, b)
		}
	}
	return out
}

// Ordered is buckets in the order Order matches them in, whether or not each names something.
func (p Profile) Ordered(buckets []domain.ProfileBucket) []domain.ProfileBucket {
	var out []domain.ProfileBucket
	for _, kind := range []domain.BucketKind{domain.BucketDomains, domain.BucketIPs} {
		for _, action := range p.RouteOrder {
			for _, b := range buckets {
				if b.Kind() == kind && b.Action() == action && !slices.Contains(out, b) {
					out = append(out, b)
				}
			}
		}
	}
	return out
}

// applied names, lower case, every field a profile is read for.
var applied = func() map[string]bool {
	m := map[string]bool{"name": true, "globalproxy": true, "routeorder": true, "domainstrategy": true, "geositeurl": true, "geoipurl": true}
	maps.Copy(m, bucketField)
	return m
}()

// ParseProfile reads a routing profile. Text that isn't a JSON object holding at least one bucket as
// an array is ErrNotProfile, so a sing-box rule-set, which holds "version" and "rules", is never one,
// and one that holds "rules" as an array too is ErrAmbiguousJSON, as Parse has it. A profile past
// MaxProfileBytes is ErrTooLarge, known before any bucket is decoded. Field names match whatever their
// case.
func ParseProfile(text string) (Profile, error) {
	body := strings.TrimSpace(strings.TrimPrefix(text, "\xef\xbb\xbf"))
	if !strings.HasPrefix(body, "{") {
		return Profile{}, ErrNotProfile
	}
	switch shape, ok := shapeOf(body); {
	case !ok || !shape.profile:
		return Profile{}, ErrNotProfile
	case shape.ruleSet:
		return Profile{}, ErrAmbiguousJSON
	case len(text) > MaxProfileBytes:
		return Profile{}, ErrTooLarge // Before any bucket's entries are decoded.
	}
	var raw map[string]json.RawMessage
	if err := json.Unmarshal([]byte(body), &raw); err != nil {
		return Profile{}, ErrNotProfile
	}
	fields := map[string]json.RawMessage{}
	ignored := map[string]bool{}
	for _, key := range slices.Sorted(maps.Keys(raw)) {
		lower := strings.ToLower(key)
		if !applied[lower] {
			ignored[key] = true
			continue
		}
		fields[lower] = raw[key]
	}
	arrays := map[domain.ProfileBucket][]json.RawMessage{}
	for _, b := range domain.ProfileBuckets {
		var entries []json.RawMessage
		if value, ok := fields[strings.ToLower(string(b))]; ok && json.Unmarshal(value, &entries) == nil && entries != nil {
			arrays[b] = entries
		}
	}
	if len(arrays) == 0 {
		return Profile{}, ErrNotProfile
	}
	p := Profile{Name: jsonString(fields["name"]), GlobalProxy: jsonTrue(fields["globalproxy"]), RouteOrder: routeOrder(jsonString(fields["routeorder"])),
		DomainStrategy: jsonString(fields["domainstrategy"]), GeositeURL: strings.TrimSpace(jsonString(fields["geositeurl"])),
		GeoIPURL: strings.TrimSpace(jsonString(fields["geoipurl"])), Buckets: map[domain.ProfileBucket]BucketSpec{}, Ignored: slices.Sorted(maps.Keys(ignored))}
	for b, entries := range arrays {
		p.Buckets[b] = bucketSpec(b.Kind(), entries)
	}
	p.Fingerprint = fingerprint(p)
	return p, nil
}

func jsonString(value json.RawMessage) string {
	var s string
	if json.Unmarshal(value, &s) != nil {
		return ""
	}
	return s
}

// jsonTrue reads a flag as Happ writes it, a string, or as JSON does, a bool.
func jsonTrue(value json.RawMessage) bool {
	var b bool
	if json.Unmarshal(value, &b) == nil {
		return b
	}
	return strings.EqualFold(strings.TrimSpace(jsonString(value)), "true")
}

// routeOrder reads "block-proxy-direct" or any other order of the three, and DefaultRouteOrder
// otherwise.
func routeOrder(text string) [3]domain.ProfileAction {
	parts := strings.Split(strings.ToLower(strings.TrimSpace(text)), "-")
	if len(parts) != 3 {
		return DefaultRouteOrder
	}
	var out [3]domain.ProfileAction
	for i, part := range parts {
		action := domain.ProfileAction(strings.TrimSpace(part))
		if !slices.Contains(DefaultRouteOrder[:], action) || slices.Contains(out[:i], action) {
			return DefaultRouteOrder
		}
		out[i] = action
	}
	return out
}

// bucketSpec reads a bucket's entries as its kind takes them. A Sites bucket takes "geosite:" tags
// and names, an Ip bucket "geoip:" tags and IPv4 ranges; anything else, a keyword, a pattern, an
// attribute, an inverted tag, IPv6, or an entry of the other kind, is skipped and counted.
func bucketSpec(kind domain.BucketKind, entries []json.RawMessage) BucketSpec {
	var spec BucketSpec
	tags := map[string]bool{}
	ref := "geosite:"
	if kind == domain.BucketIPs {
		ref = "geoip:"
	}
	for _, value := range entries {
		var entry string
		if json.Unmarshal(value, &entry) != nil {
			spec.Skipped++
			continue
		}
		entry = strings.ToLower(strings.TrimSpace(entry))
		if tag, ok := strings.CutPrefix(entry, ref); ok {
			if key := TagKey(tag); ValidTag(key) && !strings.HasPrefix(key, "!") {
				tags[key] = true
			} else {
				spec.Skipped++
			}
			continue
		}
		if !literal(kind, entry, &spec) {
			spec.Skipped++
		}
	}
	spec.Tags = slices.Sorted(maps.Keys(tags))
	return spec
}

// literal adds an entry of a bucket's own to spec, and says whether it was one.
func literal(kind domain.BucketKind, entry string, spec *BucketSpec) bool {
	for _, unsupported := range []string{"regexp:", "keyword:", "geosite:", "geoip:", "ext:", "ext-domain:", "ext-ip:", "dotless:"} {
		if strings.HasPrefix(entry, unsupported) {
			return false
		}
	}
	if kind == domain.BucketIPs {
		p, ok := prefix(entry)
		if !ok || !p.Addr().Is4() {
			return false
		}
		spec.ranges = append(spec.ranges, p.Masked())
		return true
	}
	at, into, fault := canonical(entry)
	switch {
	case fault != 0 || into != aDomain:
		return false
	case strings.HasPrefix(at, "full:"):
		spec.exact = append(spec.exact, strings.TrimPrefix(at, "full:"))
	default:
		spec.suffixes = append(spec.suffixes, strings.TrimPrefix(at, "domain:"))
	}
	return true
}

// fingerprint is the SHA-256 of what the profile's routing is made of: its order, where the rest
// goes, and which buckets name something. A change of any of them changes it.
func fingerprint(p Profile) string {
	var names []string
	for _, b := range p.Order() {
		names = append(names, string(b))
	}
	sum := sha256.Sum256(fmt.Appendf(nil, "order=%s\nglobalProxy=%t\nbuckets=%s\n", p.RouteOrderText(), p.GlobalProxy, strings.Join(names, ",")))
	return hex.EncodeToString(sum[:])
}

// ProfileMember is one list that picks a bucket of a profile, as its fetch began.
type ProfileMember struct {
	Basis  Basis
	Bucket domain.ProfileBucket
	State  domain.RuleListFetchState
}

// ProfileRequest is one fetch of a profile, and of the bundles it names, for every list that picks a
// bucket of it.
type ProfileRequest struct {
	Location domain.Secret
	Members  []ProfileMember
}

// ProfileRefresh is what one fetch of a profile gave: a Refresh for each member in order, every one
// Updated or every one failed alike, and the profile itself whenever it was read.
type ProfileRefresh struct {
	Profile *Profile
	Lists   []Refresh
}

// FetchProfileBuckets reads the profile at req.Location and, once each, the bundles its members'
// buckets name tags of, picking every member's tags in that one pass through each. It never sends a
// validator, the profile's or a bundle's: a bundle URL may be a mutable one the profile never
// changes, so each is read again whenever the profile is. A picked tag a bundle lacks fails every
// member as a MissingTagError, and so does a member's bucket that holds no entry, so lists made of
// one profile change together or not at all. It never returns a location, a header, or body text.
func (f *Fetcher) FetchProfileBuckets(ctx context.Context, req ProfileRequest) ProfileRefresh {
	now := f.now()
	buckets := make([]domain.ProfileBucket, 0, len(req.Members))
	for _, m := range req.Members {
		buckets = append(buckets, m.Bucket)
	}
	ctx, cancel := context.WithTimeout(ctx, FetchTimeout)
	defer cancel()
	p, lists, resp, err := f.profileLists(ctx, req.Location, buckets, true)
	out := ProfileRefresh{Profile: p, Lists: make([]Refresh, len(req.Members))}
	for i, m := range req.Members {
		if err != nil {
			out.Lists[i] = Refresh{Basis: m.Basis, Outcome: catalogue.FetchFailed, Next: failed(m.State, resp, err.code, now), Missing: err.missing}
			continue
		}
		next := domain.RuleListFetchState{CheckedAt: now, UpdatedAt: now, RetryAfter: catalogue.Floor(m.State.RetryAfter, now)}
		out.Lists[i] = Refresh{Basis: m.Basis, Outcome: catalogue.Updated, Snapshot: lists[m.Bucket].list, Next: next}
	}
	return out
}

// fetchFailure is why a profile's fetch failed, with the picked tags a bundle lacked when that did.
type fetchFailure struct {
	code    catalogue.FailureCode
	missing []string
}

func failure(err error) *fetchFailure {
	out := &fetchFailure{code: readFailure(err)}
	if missing, ok := errors.AsType[MissingTagError](err); ok {
		out.missing = missing.Tags
	}
	return out
}

// bucketList is one bucket as a list: what it holds, and the tags of it a bundle lacked, which only
// an inspection keeps.
type bucketList struct {
	list    Parsed
	missing []string
}

// profileLists reads the profile at location and the buckets asked of it. strict fails a lacking tag
// or an empty bucket; otherwise each is said of its bucket, as an inspection shows it. resp is the
// answer that failed it, when one did.
func (f *Fetcher) profileLists(ctx context.Context, location domain.Secret, buckets []domain.ProfileBucket, strict bool) (*Profile, map[domain.ProfileBucket]bucketList, *http.Response, *fetchFailure) {
	resp, code := f.get(ctx, location, domain.RuleListFetchState{})
	if code != "" {
		return nil, nil, resp, &fetchFailure{code: code}
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, nil, resp, &fetchFailure{code: catalogue.FailUnexpected304}
	}
	body, bundle, code := open(resp, profileLimits)
	switch {
	case code != "":
		return nil, nil, resp, &fetchFailure{code: code}
	case bundle:
		return nil, nil, resp, &fetchFailure{code: catalogue.FailSelectionNotSupported}
	}
	p, err := readProfile(body)
	switch {
	case errors.Is(err, ErrNotProfile):
		return nil, nil, resp, &fetchFailure{code: catalogue.FailSelectionNotSupported}
	case err != nil:
		return nil, nil, resp, failure(err)
	}
	lists, resp, err := f.resolve(ctx, p, buckets, strict)
	if err != nil {
		return &p, nil, resp, failure(err)
	}
	return &p, lists, nil, nil
}

// readProfile reads a body known to be a routing profile, never more than MaxProfileBytes and one byte
// of it, so one past its cap fails ErrTooLarge before more of it is held or any of it is decoded.
// A compiled rule-set, or any other body that holds no profile, is ErrNotProfile, and a deeplink is
// ErrDeeplinkNotSupported.
func readProfile(body *bufio.Reader) (Profile, error) {
	if head, _ := body.Peek(len(zstdMagic)); compiledHead(head) {
		return Profile{}, ErrNotProfile
	}
	raw, err := io.ReadAll(io.LimitReader(body, MaxProfileBytes+1))
	switch {
	case err != nil:
		return Profile{}, err
	case len(raw) > MaxProfileBytes:
		return Profile{}, ErrTooLarge
	case IsDeeplink(string(raw)):
		return Profile{}, ErrDeeplinkNotSupported
	}
	return ParseProfile(string(raw))
}

// nested is one bundle a profile names, and the tags each bucket picks of it.
type nested struct {
	url    string
	format Format
	picks  map[domain.ProfileBucket][]string
}

// resolve makes each bucket a list: its own entries, and the tags it picks of each bundle, every
// bundle read once for all of them.
func (f *Fetcher) resolve(ctx context.Context, p Profile, buckets []domain.ProfileBucket, strict bool) (map[domain.ProfileBucket]bucketList, *http.Response, error) {
	collectors := map[domain.ProfileBucket]*collector{}
	sites := nested{url: p.GeositeURL, format: FormatGeoSite, picks: map[domain.ProfileBucket][]string{}}
	addresses := nested{url: p.GeoIPURL, format: FormatGeoIP, picks: map[domain.ProfileBucket][]string{}}
	for _, b := range buckets {
		if _, seen := collectors[b]; seen {
			continue
		}
		spec := p.Buckets[b]
		c := newCollector(ctx)
		if err := spec.into(c); err != nil {
			return nil, nil, err
		}
		collectors[b] = c
		if len(spec.Tags) == 0 {
			continue
		}
		if b.Kind() == domain.BucketIPs {
			addresses.picks[b] = spec.Tags
		} else {
			sites.picks[b] = spec.Tags
		}
	}
	if len(sites.picks) > 0 && len(addresses.picks) > 0 && sites.url != "" && sites.url == addresses.url {
		return nil, nil, ErrSharedBundleURL // Known before either is read.
	}
	// One permit of the heavy gate holds through every bundle's read and every bucket's finishing, so
	// no other decoding stands beside one bundle's collected entries while the next downloads.
	done, err := f.decoding(ctx)
	if err != nil {
		return nil, nil, err
	}
	defer done()
	missing := map[domain.ProfileBucket][]string{}
	urls := map[string]bool{}
	for _, n := range []nested{sites, addresses} {
		if len(n.picks) == 0 {
			continue // No bucket asked picks a tag of it, so it isn't read.
		}
		prefix := "geosite:"
		if n.format == FormatGeoIP {
			prefix = "geoip:"
		}
		if n.url == "" {
			for b, tags := range n.picks {
				for _, tag := range tags {
					missing[b] = append(missing[b], prefix+tag)
				}
			}
			continue
		}
		if urls[n.url] = true; len(urls) > MaxNestedURLs {
			return nil, nil, ErrTooManyNested
		}
		lacked, resp, err := f.bundle(ctx, n, collectors)
		if err != nil {
			return nil, resp, err
		}
		for b, tags := range n.picks {
			for _, tag := range tags {
				if slices.Contains(lacked, tag) {
					missing[b] = append(missing[b], prefix+tag)
				}
			}
		}
	}
	if strict {
		var all []string
		for _, tags := range missing {
			all = append(all, tags...)
		}
		if len(all) > 0 {
			slices.Sort(all)
			return nil, nil, MissingTagError{Tags: slices.Compact(all)}
		}
	}
	out := map[domain.ProfileBucket]bucketList{}
	for b, c := range collectors {
		list, err := c.finish()
		if err != nil && (strict || !errors.Is(err, ErrNoEntries)) {
			return nil, nil, err
		}
		if err != nil {
			list = Parsed{Skipped: c.skipped}
		}
		slices.Sort(missing[b])
		out[b] = bucketList{list: list, missing: missing[b]}
	}
	if err := ctx.Err(); err != nil {
		return nil, nil, err
	}
	return out, nil, nil
}

// into adds the bucket's own entries to c, as a bundle's are added.
func (b BucketSpec) into(c *collector) error {
	c.skipped += b.Skipped
	for _, name := range b.suffixes {
		if err := c.suffix(name); err != nil {
			return err
		}
	}
	for _, name := range b.exact {
		if err := c.full(name); err != nil {
			return err
		}
	}
	for _, p := range b.ranges {
		last := uint64(ipv4(p.Addr())) + 1<<(32-p.Bits()) - 1
		if err := c.ipRange(p.Addr(), addr4(last)); err != nil {
			return err
		}
	}
	return nil
}

// bundle reads one bundle a profile names, on the same guarded client, and says which tags picked of
// it it lacks. It sends nothing of the profile's request. Its caller holds the heavy gate.
func (f *Fetcher) bundle(ctx context.Context, n nested, into map[domain.ProfileBucket]*collector) ([]string, *http.Response, error) {
	resp, code := f.get(ctx, domain.NewSecret(n.url), domain.RuleListFetchState{})
	if code != "" {
		return nil, resp, codeError(code)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, resp, codeError(catalogue.FailUnexpected304)
	}
	body, isBundle, code := open(resp, limits)
	switch {
	case code != "":
		return nil, resp, codeError(code)
	case !isBundle:
		return nil, resp, ErrNestedNotBundle
	}
	lacked, err := collectGeoDat(ctx, body, n.format, n.picks, into)
	if err == nil {
		err = ctx.Err()
	}
	if err != nil {
		return nil, resp, err
	}
	return lacked, nil, nil
}

// codeError carries a fetch's own failure code through what reads a body's errors.
type codeError catalogue.FailureCode

func (e codeError) Error() string { return string(e) }

// ProfileInspection is what a profile holds, before any bucket of it is picked.
type ProfileInspection struct {
	Name           string
	DefaultExit    domain.ProfileAction
	RouteOrder     string
	DomainStrategy string
	Fingerprint    string
	Ignored        []string
	Buckets        []BucketInfo // In the order they are matched.
}

// BucketInfo is one bucket as a list would hold it, and the tags of it its bundle lacks.
type BucketInfo struct {
	Bucket  domain.ProfileBucket
	Entries Counts
	Missing []string
}

func (f *Fetcher) inspectProfile(ctx context.Context, p Profile) (ProfileInspection, error) {
	order := p.Order()
	lists, _, err := f.resolve(ctx, p, order, false)
	if err != nil {
		return ProfileInspection{}, err
	}
	out := ProfileInspection{Name: p.Name, DefaultExit: p.DefaultExit(), RouteOrder: p.RouteOrderText(), DomainStrategy: p.DomainStrategy,
		Fingerprint: p.Fingerprint, Ignored: p.Ignored, Buckets: make([]BucketInfo, 0, len(order))}
	for _, b := range order {
		l := lists[b]
		out.Buckets = append(out.Buckets, BucketInfo{Bucket: b, Entries: Counts{Domains: len(l.list.Domains), IPs: len(l.list.IPs), Skipped: l.list.Skipped}, Missing: l.missing})
	}
	return out, nil
}
