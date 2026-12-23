package daemon

import (
	"net/netip"
	"strings"
	"testing"

	"sidegate/internal/domain"
)

var (
	clientAllocation = domain.Allocation{Ordinal: 2, Tunnel: netip.MustParsePrefix("10.70.2.0/30"), PeerListenPort: 51832, TPROXYPort: 12342,
		Keys: domain.SlotKeys{HostPrivate: "wg/h", ClientPrivate: "wg/c", HostPublic: "H", ClientPublic: "C"}, NetworkID: "n1", Unrouted: true}
	proxyAllocation   = domain.Allocation{Ordinal: domain.FirstListenerOrdinal, Ingress: domain.Ingress{Kind: domain.IngressProxy, Interfaces: "br0", Port: 1080, Allow: "10.0.0.0/8,192.168.1.0/24", Username: "u", Password: "listener/p/password", UDP: true}}
	forwardAllocation = domain.Allocation{Ordinal: domain.LastListenerOrdinal, Ingress: domain.Ingress{Kind: domain.IngressForward, Interfaces: "br20", Port: 8443, Target: "service.example", TargetPort: 443, Network: "tcp,udp"}}
)

// Each kind of allocation is stored tagged with its kind, in its one encoding, and reads back as it was.
func TestEachAllocationKindRoundTrips(t *testing.T) {
	keys := `"keys":{"HostPrivate":"wg/h","ClientPrivate":"wg/c","HostPublic":"H","ClientPublic":"C"}`
	for _, c := range []struct {
		a     domain.Allocation
		scope domain.HostScope
		want  string
	}{
		{clientAllocation, domain.HostScope{},
			`{"kind":"vpnClient","ordinal":2,"tunnel":"10.70.2.0/30","peerPort":51832,"tproxyPort":12342,` + keys + `,"networkId":"n1","unrouted":true}`},
		{domain.Allocation{Ordinal: 1, Tunnel: netip.MustParsePrefix("10.70.1.0/30"), PeerListenPort: 51831, TPROXYPort: 12341}, domain.HostScope{},
			`{"kind":"vpnClient","ordinal":1,"tunnel":"10.70.1.0/30","peerPort":51831,"tproxyPort":12341,"keys":{"HostPrivate":"","ClientPrivate":"","HostPublic":"","ClientPublic":""}}`},
		{domain.HostAllocation(), domain.HostScope{Protect: true, Connect: true},
			`{"kind":"gateway","scope":{"protect":true,"drive":false,"access":false,"talk":false,"connect":true}}`},
		{domain.HostAllocation(), domain.HostScope{},
			`{"kind":"gateway","scope":{"protect":false,"drive":false,"access":false,"talk":false,"connect":false}}`},
		{proxyAllocation, domain.HostScope{},
			`{"kind":"proxy","ordinal":10,"interfaces":["br0"],"port":1080,"allow":"10.0.0.0/8,192.168.1.0/24","username":"u","password":"listener/p/password","udp":true}`},
		{domain.Allocation{Ordinal: 11, Ingress: domain.Ingress{Kind: domain.IngressProxy, Interfaces: "br0,br20", Port: 1081}}, domain.HostScope{},
			`{"kind":"proxy","ordinal":11,"interfaces":["br0","br20"],"port":1081}`},
		{forwardAllocation, domain.HostScope{},
			`{"kind":"forward","ordinal":41,"interfaces":["br20"],"port":8443,"target":"service.example","targetPort":443,"network":"tcp,udp"}`},
	} {
		body, err := encodeAllocation(c.a, c.scope)
		if err != nil || string(body) != c.want {
			t.Errorf("%+v written as %s (%v)\nwant %s", c.a, body, err, c.want)
			continue
		}
		a, scope, err := decodeAllocation(body)
		if err != nil || a != c.a || scope != c.scope {
			t.Errorf("%s read back as %+v, %+v (%v)", body, a, scope, err)
		}
	}
}

// Only what encodeAllocation writes reads back: the older untagged rows, which only the migration reads, an
// unknown kind, another kind's field, an invalid socket, and any other spelling of a valid row are refused.
func TestAnAllocationOutsideItsEncodingIsRefused(t *testing.T) {
	proxy, err := encodeAllocation(proxyAllocation, domain.HostScope{})
	if err != nil {
		t.Fatal(err)
	}
	for name, body := range map[string]string{
		"untagged client":      `{"ordinal":2,"tunnel":"10.70.2.0/30","peerPort":51832,"tproxyPort":12342,"keys":{"HostPrivate":"","ClientPrivate":"","HostPublic":"","ClientPublic":""}}`,
		"untagged host":        `{"host":true,"scope":{"protect":false,"drive":false,"access":false,"talk":false,"connect":false}}`,
		"tagged old host":      `{"kind":"gateway","host":true,"scope":{"protect":false,"drive":false,"access":false,"talk":false,"connect":false}}`,
		"unknown kind":         `{"kind":"wireguard","ordinal":2}`,
		"numeric kind":         `{"kind":0,"ordinal":2}`,
		"old phase":            `{"kind":"vpnClient","ordinal":2,"tunnel":"10.70.2.0/30","peerPort":51832,"tproxyPort":12342,"phase":2,"keys":{"HostPrivate":"","ClientPrivate":"","HostPublic":"","ClientPublic":""}}`,
		"client ordinal 9":     `{"kind":"vpnClient","ordinal":9,"tunnel":"10.70.9.0/30","peerPort":51839,"tproxyPort":12349,"keys":{"HostPrivate":"","ClientPrivate":"","HostPublic":"","ClientPublic":""}}`,
		"unmasked tunnel":      `{"kind":"vpnClient","ordinal":2,"tunnel":"10.70.2.1/30","peerPort":51832,"tproxyPort":12342,"keys":{"HostPrivate":"","ClientPrivate":"","HostPublic":"","ClientPublic":""}}`,
		"proxy with a target":  strings.Replace(string(proxy), `"udp":true`, `"udp":true,"target":"x.example","targetPort":443`, 1),
		"proxy as a forward":   strings.Replace(string(proxy), `"kind":"proxy"`, `"kind":"forward"`, 1),
		"proxy on ordinal 9":   strings.Replace(string(proxy), `"ordinal":10`, `"ordinal":9`, 1),
		"proxy on ordinal 42":  strings.Replace(string(proxy), `"ordinal":10`, `"ordinal":42`, 1),
		"proxy off a bridge":   strings.Replace(string(proxy), `"br0"`, `"eth0"`, 1),
		"proxy's raw password": strings.Replace(string(proxy), `"username":"u","password":"listener/p/password"`, `"username":"u","password":"listener/p/password","secret":"hunter2"`, 1),
		"proxy with a tproxy":  strings.Replace(string(proxy), `"ordinal":10`, `"ordinal":10,"tproxyPort":12350`, 1),
		"legacy":               strings.Replace(string(proxy), `"interfaces":["br0"]`, `"interface":"br0","address":"192.168.1.1"`, 1),
		"fields reordered":     strings.Replace(string(proxy), `"ordinal":10,"interfaces":["br0"]`, `"interfaces":["br0"],"ordinal":10`, 1),
		"unsorted bridges":     strings.Replace(string(proxy), `["br0"]`, `["br2","br0"]`, 1),
		"duplicate bridge":     strings.Replace(string(proxy), `["br0"]`, `["br0","br0"]`, 1),
		"empty selection":      strings.Replace(string(proxy), `["br0"]`, `[]`, 1),
		"joined bridges":       strings.Replace(string(proxy), `["br0"]`, `["br0,br2"]`, 1),
		"spaced":               strings.Replace(string(proxy), `"port":1080`, `"port": 1080`, 1),
		"explicit default":     strings.Replace(string(proxy), `"udp":true`, `"udp":true,"network":""`, 1),
		"forward network":      `{"kind":"forward","ordinal":41,"interfaces":["br20"],"port":8443,"target":"service.example","targetPort":443,"network":"sctp"}`,
		"forward unmasked":     `{"kind":"forward","ordinal":41,"interfaces":["br20"],"port":8443,"allow":"10.0.0.1/8","target":"service.example","targetPort":443,"network":"tcp"}`,
		"not json":             `kind=proxy`,
	} {
		if a, _, err := decodeAllocation([]byte(body)); err == nil {
			t.Errorf("%s read back as %+v: %s", name, a, body)
		}
	}
}

// No commit writes an allocation the next start can't read.
func TestAnAllocationThatCantReadBackIsNotWritten(t *testing.T) {
	noTunnel := clientAllocation
	noTunnel.Tunnel = netip.Prefix{}
	hostWithKeys := domain.HostAllocation()
	hostWithKeys.Keys.ClientPublic = "C"
	proxyWithTunnel := proxyAllocation
	proxyWithTunnel.TPROXYPort = 12350
	badForward := forwardAllocation
	badForward.Ingress.Username = "u"
	clientWithIngress := clientAllocation
	clientWithIngress.Ingress.Interfaces = "br0"
	for name, c := range map[string]struct {
		a     domain.Allocation
		scope domain.HostScope
	}{
		"a client without a tunnel":     {noTunnel, domain.HostScope{}},
		"a client with a scope":         {clientAllocation, domain.HostScope{Talk: true}},
		"a client with listener fields": {clientWithIngress, domain.HostScope{}},
		"a host allocation with keys":   {hostWithKeys, domain.HostScope{}},
		"a proxy with a TPROXY port":    {proxyWithTunnel, domain.HostScope{}},
		"a proxy with a scope":          {proxyAllocation, domain.HostScope{Drive: true}},
		"a forward with proxy options":  {badForward, domain.HostScope{}},
		"an unknown kind":               {domain.Allocation{Ordinal: 12, Ingress: domain.Ingress{Kind: 9}}, domain.HostScope{}},
	} {
		if body, err := encodeAllocation(c.a, c.scope); err == nil {
			t.Errorf("%s was written as %s", name, body)
		}
	}
}

// The migration to schema 23 reads each allocation as schemas 21 and 22 did, and writes it tagged: an older
// build's phase goes, and an older row without unrouted counts as routed, as it did.
func TestTheMigrationRetagsEachOldAllocation(t *testing.T) {
	noKeys := `"keys":{"HostPrivate":"","ClientPrivate":"","HostPublic":"","ClientPublic":""}`
	for _, c := range [][2]string{
		{`{"host":true,"scope":{"protect":true,"drive":false,"access":true,"talk":false,"connect":false}}`,
			`{"kind":"gateway","scope":{"protect":true,"drive":false,"access":true,"talk":false,"connect":false}}`},
		{`{"ordinal":1,"tunnel":"10.70.1.0/30","peerPort":51831,"tproxyPort":12341,` + noKeys + `,"networkId":"n1","unrouted":true}`,
			`{"kind":"vpnClient","ordinal":1,"tunnel":"10.70.1.0/30","peerPort":51831,"tproxyPort":12341,` + noKeys + `,"networkId":"n1","unrouted":true}`},
		{`{"ordinal":1,"tunnel":"10.70.1.0/30","peerPort":51831,"tproxyPort":12341,` + noKeys + `,"networkId":"n1","phase":2}`,
			`{"kind":"vpnClient","ordinal":1,"tunnel":"10.70.1.0/30","peerPort":51831,"tproxyPort":12341,` + noKeys + `,"networkId":"n1"}`},
		{`{"ordinal":3,"tunnel":"10.70.7.0/30","peerPort":51833,"tproxyPort":12343,` + noKeys + `}`,
			`{"kind":"vpnClient","ordinal":3,"tunnel":"10.70.7.0/30","peerPort":51833,"tproxyPort":12343,` + noKeys + `}`},
	} {
		got, err := retagAllocation([]byte(c[0]))
		if err != nil || string(got) != c[1] {
			t.Errorf("%s retagged as %s (%v)\nwant %s", c[0], got, err, c[1])
		}
	}
	for _, bad := range []string{`{"ordinal":1,"tunnel":"none"}`, `{"ordinal":0,"tunnel":"10.70.1.0/30"}`, `[]`} {
		if got, err := retagAllocation([]byte(bad)); err == nil {
			t.Errorf("%s retagged as %s", bad, got)
		}
	}
}

func TestSmartDNSAllocationCodec(t *testing.T) {
	in := domain.Ingress{Kind: domain.IngressSmartDNS, Interfaces: "br10"}
	const whole = `{"kind":"smartDns","ordinal":10,"interfaces":["br10"],"dnsPort":53110,"tproxyPort":53210}`
	const restricted = `{"kind":"smartDns","ordinal":41,"interfaces":["br10"],"dnsPort":53141,"tproxyPort":53241,"allow":"10.0.10.2/32"}`
	const named = `{"kind":"smartDns","ordinal":41,"interfaces":["br10"],"dnsPort":53141,"tproxyPort":53241,"allow":"10.0.10.2/32","whole":["br10"]}`
	for _, tc := range []struct {
		ordinal           uint8
		allow, name, want string
	}{{10, "", "", whole}, {41, "10.0.10.2/32", "", restricted}, {41, "10.0.10.2/32", "br10", named}} {
		in.Allow, in.Whole = tc.allow, tc.name
		a, err := domain.AllocateSmartDNS(nil, in, tc.ordinal)
		if err != nil {
			t.Fatal(err)
		}
		body, err := encodeAllocation(a, domain.HostScope{})
		if err != nil || string(body) != tc.want {
			t.Fatalf("encoded %s (%v)", body, err)
		}
		got, scope, err := decodeAllocation(body)
		if err != nil || got != a || scope != (domain.HostScope{}) {
			t.Fatalf("read back %+v %+v (%v)", got, scope, err)
		}
	}
	for _, change := range [][2]string{
		{`"ordinal":10`, `"ordinal":0`}, {`"ordinal":10`, `"ordinal":9`}, {"53110", "53111"}, {"53210", "53211"},
		{"br10", "eth0"}, {`["br10"]`, `["br10","br10"]`}, {`["br10"]`, `["br10","br0"]`}, {"}", `,"allow":"10.0.10.2/24"}`}, {"}", `,"allow":""}`},
		{"}", `,"whole":["br10"]}`}, {"}", `,"allow":"10.0.10.2/32","whole":[]}`}, {"}", `,"allow":"10.0.10.2/32","whole":["br0"]}`},
		{"}", `,"port":0}`}, {"}", `,"peerPort":1}`}, {"}", `,"udp":true}`}, {"}", `,"target":"x"}`},
	} {
		body := strings.Replace(whole, change[0], change[1], 1)
		if _, _, err := decodeAllocation([]byte(body)); err == nil {
			t.Errorf("decoded %s", body)
		}
	}
	for _, change := range []func(*domain.Allocation){
		func(a *domain.Allocation) { a.Ordinal = 42 },
		func(a *domain.Allocation) { a.DNSPort++ },
		func(a *domain.Allocation) { a.TPROXYPort++ },
		func(a *domain.Allocation) { a.Keys.ClientPublic = "C" },
		func(a *domain.Allocation) { a.NetworkID = "net" },
		func(a *domain.Allocation) { a.Unrouted = true },
		func(a *domain.Allocation) { a.Ingress.Username = "user" },
		func(a *domain.Allocation) { a.Ingress.TargetPort = 443 },
	} {
		a, _, _ := decodeAllocation([]byte(whole))
		change(&a)
		if _, err := encodeAllocation(a, domain.HostScope{}); err == nil {
			t.Errorf("encoded %+v", a)
		}
	}
}
