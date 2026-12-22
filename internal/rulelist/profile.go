package rulelist

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/netip"
	"os"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"sidegate/internal/domain"
	"sidegate/internal/fetch"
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
	// ErrMalformedProfile is a profile whose bucket is neither a list of entries nor null.
	ErrMalformedProfile = errors.New("A routing profile's bucket must be a list of entries")

	// profileLimits bound the stream of a URL known to hold a profile, so one past MaxProfileBytes
	// fails having read one byte more. A compressed one has room for gzip's framing.
	profileLimits = bodyLimits{compressed: MaxProfileBytes + 1<<10, decoded: MaxProfileBytes}
	// ErrSharedBundleURL is a profile whose geosite and geoip URLs are one: a .dat bundle is one kind
	// or the other, never both.
	ErrSharedBundleURL = errors.New("A routing profile's geosite and geoip URLs must name different bundles")
)

// IsDeeplink says text is a Happ or INCY deeplink. One pasted, or given where a URL belongs, has no URL
// to read again, so it never refreshes; only one a URL serves is read, as servedProfile has it.
func IsDeeplink(text string) bool {
	head := strings.TrimLeftFunc(strings.TrimPrefix(text, "\xef\xbb\xbf"), unicode.IsSpace)
	return len(head) >= 7 && (strings.EqualFold(head[:7], "happ://") || strings.EqualFold(head[:7], "incy://"))
}

// routingDeeplinks are the heads of a Happ or INCY deeplink that adds a routing profile, its JSON
// following in base64.
var routingDeeplinks = []string{"happ://routing/onadd/", "incy://routing/onadd/"}

// servedProfile reads a routing profile as a URL serves it: its JSON, or a routing deeplink that
// embeds it, as a .DEEPLINK file published beside the JSON does. A deeplink past MaxProfileBytes is
// ErrTooLarge, and one of another kind, or whose payload is no profile, ErrDeeplinkNotSupported.
func servedProfile(text string) (Profile, error) {
	if !IsDeeplink(text) {
		return ParseProfile(text)
	}
	if len(text) > MaxProfileBytes {
		return Profile{}, ErrTooLarge // Its payload is smaller still, so it fits too.
	}
	head := strings.TrimSpace(strings.TrimPrefix(text, "\xef\xbb\xbf"))
	for _, prefix := range routingDeeplinks {
		if len(head) < len(prefix) || !strings.EqualFold(head[:len(prefix)], prefix) {
			continue
		}
		payload := head[len(prefix):]
		var encoding *base64.Encoding
		switch {
		case strings.ContainsAny(payload, "-_") && strings.HasSuffix(payload, "="):
			encoding = base64.URLEncoding
		case strings.ContainsAny(payload, "-_"):
			encoding = base64.RawURLEncoding
		case strings.HasSuffix(payload, "="):
			encoding = base64.StdEncoding
		default:
			encoding = base64.RawStdEncoding
		}
		decoded, err := encoding.DecodeString(payload)
		if err != nil || !utf8.Valid(decoded) {
			return Profile{}, ErrDeeplinkNotSupported
		}
		p, err := ParseProfile(string(decoded))
		if errors.Is(err, ErrNotProfile) {
			return Profile{}, ErrDeeplinkNotSupported
		}
		return p, err
	}
	return Profile{}, ErrDeeplinkNotSupported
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
// own, each checked as a pasted one would be. Items counts what the profile wrote, and Skipped the
// entries that are neither.
type BucketSpec struct {
	Tags     []string // Sorted, once each, as TagKey has them.
	suffixes []string
	exact    []string
	ranges   []netip.Prefix
	Items    int
	Skipped  domain.Skipped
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

// Order is the buckets the profile holds, in the order they are matched: every Sites bucket by the
// route order, then every Ip one by it. An IP rule never stands before a domain rule, so a name a
// later Sites bucket holds is never caught by an address an earlier Ip bucket holds.
func (p Profile) Order() []domain.ProfileBucket {
	var out []domain.ProfileBucket
	for _, b := range p.Ordered(domain.ProfileBuckets) {
		if _, ok := p.Buckets[b]; ok {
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
// case. A bucket null, left out, or empty is one the profile doesn't hold; one of any other type is
// ErrMalformedProfile, so a profile written wrong never reads as one that dropped a bucket.
func ParseProfile(text string) (Profile, error) {
	body := strings.TrimSpace(strings.TrimPrefix(text, "\xef\xbb\xbf"))
	if !strings.HasPrefix(body, "{") {
		return Profile{}, ErrNotProfile
	}
	shape, ok := shapeOf(body)
	if !ok {
		return Profile{}, ErrNotProfile
	}
	return shapedProfile(text, body, shape)
}

// shapedProfile is ParseProfile of text, whose JSON object body has been found to be of shape.
func shapedProfile(text, body string, shape jsonShape) (Profile, error) {
	switch {
	case !shape.profile:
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
	held := false
	for _, b := range domain.ProfileBuckets {
		value, ok := fields[strings.ToLower(string(b))]
		if !ok || strings.TrimSpace(string(value)) == "null" {
			continue
		}
		var entries []json.RawMessage
		if json.Unmarshal(value, &entries) != nil {
			return Profile{}, ErrMalformedProfile
		}
		if held = true; len(entries) > 0 {
			arrays[b] = entries
		}
	}
	if !held {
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
	spec := BucketSpec{Items: len(entries)}
	tags := map[string]bool{}
	ref := "geosite:"
	if kind == domain.BucketIPs {
		ref = "geoip:"
	}
	for _, value := range entries {
		var entry string
		if json.Unmarshal(value, &entry) != nil {
			skip(&spec.Skipped, Invalid)
			continue
		}
		entry = strings.ToLower(strings.TrimSpace(entry))
		if tag, ok := strings.CutPrefix(entry, ref); ok {
			if key := TagKey(tag); ValidTag(key) && !strings.HasPrefix(key, "!") {
				tags[key] = true
			} else {
				skip(&spec.Skipped, Invalid)
			}
			continue
		}
		if fault := literal(kind, entry, &spec); fault != 0 {
			skip(&spec.Skipped, fault)
		}
	}
	spec.Tags = slices.Sorted(maps.Keys(tags))
	return spec
}

// literal adds an entry of a bucket's own to spec, or says why it is none.
func literal(kind domain.BucketKind, entry string, spec *BucketSpec) Fault {
	for _, unsupported := range []string{"geosite:", "geoip:", "ext:", "ext-domain:", "ext-ip:"} {
		if strings.HasPrefix(entry, unsupported) {
			return Invalid
		}
	}
	at, into, fault := canonical(entry)
	if kind == domain.BucketIPs {
		p, ok := prefix(entry)
		switch {
		case ok && p.Addr().Is4():
			spec.ranges = append(spec.ranges, p.Masked()) // One private in part keeps the rest.
			return 0
		case fault != 0:
			return fault
		}
		return Invalid
	}
	switch {
	case fault != 0:
		return fault
	case into != aDomain:
		return Invalid
	case strings.HasPrefix(at, "full:"):
		spec.exact = append(spec.exact, strings.TrimPrefix(at, "full:"))
	default:
		spec.suffixes = append(spec.suffixes, strings.TrimPrefix(at, "domain:"))
	}
	return 0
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

// bucketList is one bucket as a list: what it holds, and the tags of it a bundle lacked, which only
// an inspection keeps.
type bucketList struct {
	list    Parsed
	missing []string
}

// profileRead makes each bucket the profile holds a list, failing the whole profile on a tag a bundle
// lacks, on a bucket whose entries give none, and on any list a bundle's read fails, so lists made of
// one profile change together or not at all. A failure comes with the answer of the bundle that failed
// it, if one did, whose Retry-After the source's next read waits for.
func (f *Fetcher) profileRead(ctx context.Context, client *http.Client, p Profile) (ProfileRead, *http.Response, error) {
	if len(p.Buckets) == 0 {
		return ProfileRead{}, nil, ErrNoEntries
	}
	lists, resp, err := f.resolve(ctx, client, p, p.Order(), true)
	if err != nil {
		return ProfileRead{}, resp, err
	}
	out := ProfileRead{Holds: domain.ProfileHolds{Name: p.Name, Order: p.RouteOrder, Default: p.DefaultExit()}, Buckets: map[domain.ProfileBucket]Parsed{}}
	for b, l := range lists {
		out.Buckets[b] = l.list
	}
	return out, nil, nil
}

// readProfile reads a body known to be a routing profile, never more than MaxProfileBytes and one byte
// of it, so one past its cap fails ErrTooLarge before more of it is held or any of it is decoded.
// A compiled rule-set, or any other body that holds no profile, is ErrNotProfile, and a deeplink that
// embeds none is ErrDeeplinkNotSupported.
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
	}
	return servedProfile(string(raw))
}

// nested is one bundle a profile names, and the tags each bucket picks of it. Once downloaded, resp is its
// host's answer and body what it held.
type nested struct {
	url    string
	format Format
	picks  map[domain.ProfileBucket][]string
	resp   *http.Response
	body   *os.File
}

// resolve makes each bucket a list: its own entries, and the tags it picks of each bundle, every
// bundle read once for all of them.
func (f *Fetcher) resolve(ctx context.Context, client *http.Client, p Profile, buckets []domain.ProfileBucket, strict bool) (map[domain.ProfileBucket]bucketList, *http.Response, error) {
	collectors := map[domain.ProfileBucket]*collector{}
	shared := &inflight{}
	sites := nested{url: p.GeositeURL, format: FormatGeoSite, picks: map[domain.ProfileBucket][]string{}}
	addresses := nested{url: p.GeoIPURL, format: FormatGeoIP, picks: map[domain.ProfileBucket][]string{}}
	for _, b := range buckets {
		if _, seen := collectors[b]; seen {
			continue
		}
		spec := p.Buckets[b]
		c := newCollector(ctx).sharing(shared)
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
	missing := map[domain.ProfileBucket][]string{}
	urls := map[string]bool{}
	var bundles []nested
	for _, n := range []nested{sites, addresses} {
		if len(n.picks) == 0 {
			continue // No bucket asked picks a tag of it, so it isn't read.
		}
		if n.url == "" {
			for b, tags := range n.picks {
				for _, tag := range tags {
					missing[b] = append(missing[b], n.prefix()+tag)
				}
			}
			continue
		}
		if urls[n.url] = true; len(urls) > MaxNestedURLs {
			return nil, nil, ErrTooManyNested
		}
		resp, err := f.download(ctx, client, &n)
		if err != nil {
			return nil, resp, err
		}
		defer n.body.Close()
		bundles = append(bundles, n)
	}
	// One permit of the heavy gate holds through every bundle's decoding and every bucket's finishing, so
	// no other decoding stands beside what one bundle left collected.
	done, err := f.decoding(ctx)
	if err != nil {
		return nil, nil, err
	}
	defer done()
	for _, n := range bundles {
		lacked, err := n.collect(ctx, collectors)
		if err != nil {
			return nil, n.resp, err
		}
		for b, tags := range n.picks {
			for _, tag := range tags {
				if slices.Contains(lacked, tag) {
					missing[b] = append(missing[b], n.prefix()+tag)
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
	c.skipped = c.skipped.Plus(b.Skipped)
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

// download downloads one bundle a profile names, on the profile's own client, direct or through its exit.
// It sends nothing of the profile's request.
func (f *Fetcher) download(ctx context.Context, client *http.Client, n *nested) (*http.Response, error) {
	resp, code := f.get(ctx, client, domain.NewSecret(n.url), domain.FeedFetch{})
	if code != "" {
		return resp, codeError(code)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return resp, codeError(fetch.FailUnexpected304)
	}
	body, isBundle, code := open(resp, limits)
	switch {
	case code != "":
		return resp, codeError(code)
	case !isBundle:
		return resp, ErrNestedNotBundle
	}
	file, err := f.spool(body)
	if err != nil {
		return resp, err
	}
	n.resp, n.body = resp, file
	return resp, nil
}

// prefix is what a profile writes before a tag of the bundle.
func (n nested) prefix() string {
	if n.format == FormatGeoIP {
		return "geoip:"
	}
	return "geosite:"
}

// collect decodes a downloaded bundle, and says which tags picked of it it lacks. Its caller holds the
// heavy gate.
func (n nested) collect(ctx context.Context, into map[domain.ProfileBucket]*collector) ([]string, error) {
	format, lacked, broken, err := collectGeoDat(ctx, n.body, n.picks, into, nil)
	switch {
	case err == nil && format != "" && format != n.format:
		err = ErrBinaryFormat
	case err == nil:
		err = ctx.Err()
	}
	for _, b := range slices.Sorted(maps.Keys(broken)) {
		if err == nil {
			err = broken[b]
		}
	}
	if err != nil {
		return nil, err
	}
	return lacked, nil
}

// codeError carries a fetch's own failure code through what reads a body's errors.
type codeError fetch.FailureCode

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

func (f *Fetcher) inspectProfile(ctx context.Context, client *http.Client, p Profile) (ProfileInspection, error) {
	order := p.Order()
	if len(order) == 0 {
		return ProfileInspection{}, ErrNoEntries
	}
	lists, _, err := f.resolve(ctx, client, p, order, false)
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
