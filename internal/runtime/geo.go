package runtime

import (
	"encoding/binary"
	"errors"
	"fmt"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"

	"sidegate/internal/domain"
)

// geoTag is the single entry code inside every Sidegate-written GeoSiteList / GeoIPList file.
// Each snapshot file is content-addressed by its digest, so Xray's geodata cache shares one
// compiled matcher across slots and can never return stale data after a list update.
const geoTag = "L"

func siteDat(digest string) string { return digest + ".site.dat" }
func ipDat(digest string) string   { return digest + ".ip.dat" }
func siteRef(digest string) string { return "ext:" + siteDat(digest) + ":" + geoTag }
func ipRef(digest string) string   { return "ext:" + ipDat(digest) + ":" + geoTag }

// encodeGeoSite writes a single-entry xray.common.geodata.GeoSiteList protobuf message.
// Domain.Type: Domain = 2, Full = 3.
func encodeGeoSite(code string, domains []string) []byte {
	var site []byte
	site = pbString(site, 1, code)
	var dom []byte
	for _, d := range domains {
		dom = dom[:0]
		if v, ok := strings.CutPrefix(d, "full:"); ok {
			dom = pbVarint(pbVarint(dom, 1<<3), 3)
			dom = pbString(dom, 2, v)
		} else {
			v = strings.TrimPrefix(d, "domain:")
			dom = pbVarint(pbVarint(dom, 1<<3), 2)
			dom = pbString(dom, 2, v)
		}
		site = pbBytes(site, 2, dom)
	}
	return pbBytes(nil, 1, site)
}

// encodeGeoIP writes a single-entry xray.common.geodata.GeoIPList protobuf message.
// CIDR { bytes ip = 1; uint32 prefix = 2; }.
func encodeGeoIP(code string, cidrs []string) []byte {
	var geo []byte
	geo = pbString(geo, 1, code)
	var cbuf []byte
	for _, s := range cidrs {
		p, err := netip.ParsePrefix(s)
		if err != nil {
			continue
		}
		a := p.Addr().As4()
		cbuf = cbuf[:0]
		cbuf = pbBytes(cbuf, 1, a[:])
		if bits := uint64(p.Bits()); bits != 0 {
			cbuf = pbVarint(pbVarint(cbuf, 2<<3), bits)
		}
		geo = pbBytes(geo, 2, cbuf)
	}
	return pbBytes(nil, 1, geo)
}

// geoHeadroom is what the geo directory's filesystem, a tmpfs in RAM, keeps free after a sync writes.
const geoHeadroom = 8 << 20

// defaultBlock is the allocation unit assumed where a filesystem reports none: a page, as tmpfs has.
const defaultBlock = 4096

// diskSpace is what an unprivileged writer may still write on a filesystem: blocks free of its
// allocation unit, each file taking whole blocks.
type diskSpace struct{ blocks, blockSize uint64 }

// fits says files of sizes, each taking whole blocks, leave geoHeadroom free. It counts in blocks, so
// no product of a filesystem's figures can overflow.
func (d diskSpace) fits(sizes []uint64) (need uint64, ok bool) {
	unit := d.blockSize
	if unit == 0 {
		unit = defaultBlock
	}
	blocks := func(n uint64) uint64 { return n/unit + min(n%unit, 1) }
	reserve := blocks(geoHeadroom)
	for _, n := range sizes {
		need += blocks(n)
	}
	return need, d.blocks >= reserve && d.blocks-reserve >= need
}

// ErrGeoSpace says the rule assets would leave the geo directory's filesystem with less than
// geoHeadroom free.
var ErrGeoSpace = errors.New("no room for the rule assets")

// geoFile is one .dat file a plan references, before it is encoded.
type geoFile struct {
	name    string
	domains []string // A site file's.
	ips     []string // An IP file's.
}

func (f geoFile) size() int {
	if f.domains != nil {
		return geoSiteSize(geoTag, f.domains)
	}
	return geoIPSize(geoTag, f.ips)
}

func (f geoFile) encode() []byte {
	if f.domains != nil {
		return encodeGeoSite(geoTag, f.domains)
	}
	return encodeGeoIP(geoTag, f.ips)
}

// files are those that hold r's list.
func (r coreRule) files() []geoFile {
	var files []geoFile
	if len(r.Domains) > 0 {
		files = append(files, geoFile{name: siteDat(r.Digest), domains: r.Domains})
	}
	if len(r.IPs) > 0 {
		files = append(files, geoFile{name: ipDat(r.Digest), ips: r.IPs})
	}
	return files
}

// files are those the core loads for s. Smart DNS classifies in the daemon, and must not take a tmpfs for
// a second copy of its lists.
func (s coreSlot) files() []geoFile {
	if s.SmartDNS {
		return nil
	}
	var files []geoFile
	for _, r := range s.Rules {
		files = append(files, r.files()...)
	}
	return files
}

// provide is want with each rule's list on disk for the core to load. A slot with one that can't be
// written stays on the policy verified shows it serving, and without that it is left out, so a full tmpfs
// costs no other slot anything.
func (x *xray) provide(want corePlan, verified map[domain.SlotID]slotShown) (corePlan, error) {
	if x.geoDir == "" {
		return want, nil
	}
	var slots []coreSlot
	var errs []error
	for _, s := range want.Slots {
		if err := x.syncGeo(s); err != nil {
			errs = append(errs, fmt.Errorf("slot %s: %w", s.ID, err))
			held, ok := x.onHeldLists(s, verified[s.ID])
			if !ok {
				want.Unlisted = append(want.Unlisted, s.ID)
				continue
			}
			s = held
		}
		slots = append(slots, s)
	}
	want.Slots = slots
	return want, errors.Join(errs...)
}

// syncGeo writes the .dat files s needs and x.geoDir lacks, or none of them. A digest names its list's
// canonical entries, so a file already there is untouched. The files the running core reads stay until
// pruneGeo, so the new ones need room beside them, and geoHeadroom with them.
func (x *xray) syncGeo(s coreSlot) error {
	seen := map[string]bool{}
	var missing []geoFile
	var sizes []uint64
	for _, f := range s.files() {
		if !seen[f.name] && !x.wrote(f) {
			missing = append(missing, f)
			sizes = append(sizes, uint64(f.size()))
		}
		seen[f.name] = true
	}
	if len(missing) == 0 {
		return nil
	}
	if err := os.MkdirAll(x.geoDir, 0o700); err != nil {
		return err
	}
	free := x.freeSpace
	if free == nil {
		free = diskFree
	}
	if space, known := free(x.geoDir); known {
		if need, ok := space.fits(sizes); !ok {
			return fmt.Errorf("%w: %d blocks to write beside the reserve, %d free", ErrGeoSpace, need, space.blocks)
		}
	}
	for _, f := range missing {
		if err := writeAtomic(filepath.Join(x.geoDir, f.name), f.encode()); err != nil {
			return err
		}
	}
	return nil
}

func (x *xray) wrote(f geoFile) bool {
	_, err := os.Stat(filepath.Join(x.geoDir, f.name))
	return err == nil
}

// written stands for the entries of a list whose file is there, which nothing reads again.
var written = []string{""}

// onHeldLists is s on the whole policy verified shows it serving: the same rules in the order they were in,
// each with the list it held. A new list beside an old one is a policy nobody chose, where what one rule no
// longer matches falls to the next or to the default. So it is false unless every route is still on the exit
// it was verified on, and every list is still on disk.
func (x *xray) onHeldLists(s coreSlot, verified slotShown) (coreSlot, bool) {
	if s.SmartDNS || verified.mode.smartDNS || len(verified.lists) != len(s.Rules) || verified.moved("", s.Selection) {
		return s, false
	}
	planned := s.Rules
	s.Rules = nil
	for _, was := range verified.lists {
		i := slices.IndexFunc(planned, func(r coreRule) bool { return r.ID == was.rule })
		if i < 0 || verified.moved(was.rule, planned[i].Selection) {
			return s, false
		}
		r := coreRule{ID: was.rule, Digest: was.digest, Selection: planned[i].Selection}
		if slices.Contains(was.tags, ruleTag(s.ID, r, "d")) {
			r.Domains = written
		}
		if slices.Contains(was.tags, ruleTag(s.ID, r, "i")) {
			r.IPs = written
		}
		if slices.ContainsFunc(r.files(), func(f geoFile) bool { return !x.wrote(f) }) {
			return s, false
		}
		s.Rules = append(s.Rules, r)
	}
	return s, true
}

// geoSiteSize is len(encodeGeoSite(code, domains)), counted without encoding.
func geoSiteSize(code string, domains []string) int {
	site := pbStringSize(code)
	for _, d := range domains {
		v, ok := strings.CutPrefix(d, "full:")
		if !ok {
			v = strings.TrimPrefix(d, "domain:")
		}
		site += pbBytesSize(2 + pbBytesSize(len(v))) // The type's tag and value, and the value.
	}
	return pbBytesSize(site)
}

// geoIPSize is len(encodeGeoIP(code, cidrs)), counted without encoding.
func geoIPSize(code string, cidrs []string) int {
	geo := pbStringSize(code)
	for _, s := range cidrs {
		p, err := netip.ParsePrefix(s)
		if err != nil {
			continue
		}
		cidr := pbBytesSize(4)
		if bits := uint64(p.Bits()); bits != 0 {
			cidr += 1 + uvarintSize(bits)
		}
		geo += pbBytesSize(cidr)
	}
	return pbBytesSize(geo)
}

// pbBytesSize is the size of a length-delimited field of n bytes with a one-byte tag.
func pbBytesSize(n int) int { return 1 + uvarintSize(uint64(n)) + n }

func pbStringSize(v string) int {
	if v == "" {
		return 0
	}
	return pbBytesSize(len(v))
}

func uvarintSize(v uint64) int { return len(binary.AppendUvarint(nil, v)) }

// pruneGeo removes .dat files in x.geoDir that want no longer references. Called only after the
// core has applied want and xray.json has been persisted, so a restart or rollback never misses a file.
func (x *xray) pruneGeo(want corePlan) {
	if x.geoDir == "" {
		return
	}
	keep := map[string]bool{}
	for _, s := range want.Slots {
		for _, f := range s.files() {
			keep[f.name] = true
		}
	}
	entries, err := os.ReadDir(x.geoDir)
	if err != nil {
		return
	}
	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(e.Name(), ".dat") && !keep[e.Name()] {
			_ = os.Remove(filepath.Join(x.geoDir, e.Name()))
		}
	}
}

// diskFree is what an unprivileged writer may still write on the filesystem that holds dir.
func diskFree(dir string) (diskSpace, bool) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(dir, &st); err != nil {
		return diskSpace{}, false
	}
	return diskSpace{blocks: uint64(st.Bavail), blockSize: uint64(st.Bsize)}, true
}
