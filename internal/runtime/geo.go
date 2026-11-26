package runtime

import (
	"net/netip"
	"os"
	"path/filepath"
	"strings"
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

// syncGeo writes any missing .dat files that want references into x.geoDir. Existing files for the
// same content digest are untouched, since a digest uniquely names its canonical entries.
func (x *xray) syncGeo(want corePlan) error {
	if x.geoDir == "" {
		return nil
	}
	seen := map[string]bool{}
	for _, s := range want.Slots {
		for _, r := range s.Rules {
			if len(r.Domains) > 0 {
				name := siteDat(r.Digest)
				if !seen[name] {
					seen[name] = true
					path := filepath.Join(x.geoDir, name)
					if _, err := os.Stat(path); os.IsNotExist(err) {
						if err := writeAtomic(path, encodeGeoSite(geoTag, r.Domains)); err != nil {
							return err
						}
					}
				}
			}
			if len(r.IPs) > 0 {
				name := ipDat(r.Digest)
				if !seen[name] {
					seen[name] = true
					path := filepath.Join(x.geoDir, name)
					if _, err := os.Stat(path); os.IsNotExist(err) {
						if err := writeAtomic(path, encodeGeoIP(geoTag, r.IPs)); err != nil {
							return err
						}
					}
				}
			}
		}
	}
	return nil
}

// pruneGeo removes .dat files in x.geoDir that want no longer references. Called only after the
// core has applied want and xray.json has been persisted, so a restart or rollback never misses a file.
func (x *xray) pruneGeo(want corePlan) {
	if x.geoDir == "" {
		return
	}
	keep := map[string]bool{}
	for _, s := range want.Slots {
		for _, r := range s.Rules {
			if len(r.Domains) > 0 {
				keep[siteDat(r.Digest)] = true
			}
			if len(r.IPs) > 0 {
				keep[ipDat(r.Digest)] = true
			}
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
