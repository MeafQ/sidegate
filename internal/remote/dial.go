package remote

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"sync"
	"time"

	"github.com/coder/websocket"

	"sidegate/internal/fetch"
)

// Exit is a server the core reaches that the relay socket may be dialled through, named so the engine sees
// when it is replaced. It never tells the exit's chooser of a failure: a relay that is down or restarting
// says nothing of the exit.
type Exit struct {
	ID   string
	Dial fetch.Dial
}

// Via is how the relay socket was reached.
const (
	ViaDirect = "direct"
	ViaExit   = "exit"
)

const (
	// dialTimeout bounds one attempt at the relay, its handshake included.
	dialTimeout = 15 * time.Second
	// directCooldown is how long the direct WAN is tried last once it failed or stalled where an exit
	// carried the socket, so a reconnect goes straight through the exit.
	directCooldown = 5 * time.Minute
)

// route is the way one socket went.
type route struct {
	via  string
	exit string // The exit's ID when via is ViaExit.
}

// dialer reaches the relay over the direct WAN, or through an exit when that fails.
type dialer struct {
	exits         func() []Exit
	allowLoopback bool
	now           func() time.Time

	mu          sync.Mutex
	directAfter time.Time // The direct WAN goes last until then.
}

// refused is an answer to an upgrade other than the upgrade.
type refused struct{ status int }

func (r refused) Error() string { return fmt.Sprintf("the relay answered HTTP %d", r.status) }

// passing is a refusal another path may not meet: a relay or its edge overloaded or failing.
func (r refused) passing() bool {
	return r.status >= 500 || r.status == http.StatusTooManyRequests
}

// cool puts the direct WAN last for directCooldown.
func (d *dialer) cool() {
	d.mu.Lock()
	d.directAfter = d.now().Add(directCooldown)
	d.mu.Unlock()
}

func (d *dialer) cooled() bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.now().Before(d.directAfter)
}

// gatewayURL is the relay's gateway socket for one gateway.
func gatewayURL(relayURL, gatewayID, version string) (string, error) {
	u, err := url.Parse(relayURL)
	if err != nil {
		return "", err
	}
	u.Path = "/ws/gateway"
	u.RawQuery = url.Values{"id": {gatewayID}, "version": {version}}.Encode()
	return u.String(), nil
}

// dial opens the gateway socket: on the direct WAN, then through each exit, the direct WAN last while it
// cools. An exit that answers after the direct WAN didn't cools it. Every failure of the direct WAN tries
// the exits, since a 401 or 403 there may be an edge's or a filter's; an exit's answer that isn't passing
// is the relay's, and ends the dial.
func (d *dialer) dial(ctx context.Context, cfg Config, version string) (*websocket.Conn, route, error) {
	target, err := gatewayURL(cfg.RelayURL, cfg.GatewayID, version)
	if err != nil {
		return nil, route{}, err
	}
	header := http.Header{"Authorization": {"Bearer " + cfg.GatewayTag}}
	type attempt struct {
		r    route
		dial fetch.Dial
	}
	direct := attempt{route{via: ViaDirect}, d.direct}
	var exits []attempt
	if d.exits != nil {
		list := d.exits()
		for _, x := range list[:min(len(list), fetch.MaxExits)] {
			exits = append(exits, attempt{route{via: ViaExit, exit: x.ID}, d.throughExit(x.Dial)})
		}
	}
	order := append([]attempt{direct}, exits...)
	if d.cooled() && len(exits) > 0 {
		order = append(exits, direct)
	}
	var first error
	directFailed := false
	for _, a := range order {
		ws, err := d.open(ctx, target, header, a.dial)
		if err == nil {
			if a.r.via == ViaExit && directFailed {
				d.cool()
			}
			return ws, a.r, nil
		}
		if first == nil {
			first = err
		}
		if ctx.Err() != nil {
			return nil, route{}, err
		}
		if a.r.via == ViaDirect {
			directFailed = true
			continue
		}
		var no refused
		if errors.As(err, &no) && !no.passing() {
			return nil, route{}, err
		}
	}
	return nil, route{}, first
}

// open is one attempt over dial, on a transport of its own that speaks HTTP/1.1.
func (d *dialer) open(ctx context.Context, target string, header http.Header, dial fetch.Dial) (*websocket.Conn, error) {
	ctx, cancel := context.WithTimeout(ctx, dialTimeout)
	defer cancel()
	t := &http.Transport{Proxy: nil, DialContext: dial, ForceAttemptHTTP2: false, TLSHandshakeTimeout: 10 * time.Second}
	defer t.CloseIdleConnections()
	ws, resp, err := websocket.Dial(ctx, target, &websocket.DialOptions{HTTPClient: &http.Client{Transport: t}, HTTPHeader: header})
	if err != nil {
		if resp != nil && resp.StatusCode != http.StatusSwitchingProtocols {
			return nil, refused{resp.StatusCode}
		}
		return nil, err
	}
	ws.SetReadLimit(1 << 17)
	return ws, nil
}

// allowed says the relay may be at a, as the direct WAN's fetches ask of every address.
func (d *dialer) allowed(a netip.Addr) bool {
	return fetch.PublicAddr(a) || d.allowLoopback && a.Unmap().IsLoopback()
}

// direct resolves once, refuses the name if any address isn't public, and connects to an address it checked.
func (d *dialer) direct(ctx context.Context, network, address string) (net.Conn, error) {
	host, portText, err := net.SplitHostPort(address)
	if err != nil {
		return nil, err
	}
	port, err := strconv.ParseUint(portText, 10, 16)
	if err != nil {
		return nil, err
	}
	var addrs []netip.Addr
	if ip, err := netip.ParseAddr(host); err == nil {
		addrs = []netip.Addr{ip}
	} else if addrs, err = net.DefaultResolver.LookupNetIP(ctx, "ip", host); err != nil {
		return nil, err
	}
	if len(addrs) == 0 {
		return nil, errBlocked
	}
	for _, a := range addrs {
		if !d.allowed(a) {
			return nil, errBlocked
		}
	}
	var dialer net.Dialer
	var last error
	for _, a := range addrs {
		conn, err := dialer.DialContext(ctx, network, netip.AddrPortFrom(a.Unmap(), uint16(port)).String())
		if err == nil {
			return conn, nil
		}
		last = err
	}
	return nil, last
}

var errBlocked = errors.New("remote: the relay's address isn't public")

// throughExit hands the exit the name unresolved, if an exit may be asked for it.
func (d *dialer) throughExit(dial fetch.Dial) fetch.Dial {
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		host, _, err := net.SplitHostPort(address)
		if err != nil {
			return nil, err
		}
		ip, err := netip.ParseAddr(host)
		if !fetch.ExitHost(host) && !(d.allowLoopback && err == nil && ip.IsLoopback()) {
			return nil, errBlocked
		}
		return dial(ctx, network, address)
	}
}
