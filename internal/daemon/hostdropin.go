package daemon

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"sidegate/internal/domain"
	"sidegate/internal/durable"
	gateway "sidegate/internal/runtime"
)

// The host slot takes unifi-core.service's connections by the group it runs in, domain.HostOSGroup. Its
// user is root, so only a drop-in of ours can give it that group: by name, UniFi OS's own group, which
// systemd always resolves, with root's group kept as a supplementary one so nothing it reads as group 0
// changes. systemd runs a unit's processes in the drop-in's group only from the unit's next start.
const (
	hostUnit       = "unifi-core.service"
	hostDropInName = "90-sidegate.conf"
	// hostInspectEvery is how often the page's view of unifi-core and the apps is read again.
	hostInspectEvery = 30 * time.Second
	// hostUndoLimit bounds taking away a drop-in whose load failed.
	hostUndoLimit = 15 * time.Second
	// hostReviveLimit bounds an uninstall's wait for a unifi-core it started, which it asks after each
	// hostReviveEvery.
	hostReviveLimit = time.Minute
	hostReviveEvery = 5 * time.Second
	// Each try to start unifi-core clears the limit systemd put on its failed starts, so tries come further
	// apart, from the first wait up to the last.
	hostReviveFirst = 30 * time.Second
	hostReviveLast  = 15 * time.Minute
)

// hostReviveBody stands in the drop-in's place, setting nothing, from the first try to start a unifi-core
// that failed for want of its group until one has. It is what a later read, or a later daemon, knows that by.
var hostReviveBody = []byte("# unifi-core failed to start in a group that is gone. sidegated removes this once it has started.\n[Service]\n")

var hostDropInBody = fmt.Appendf(nil, "[Service]\nGroup=%s\nSupplementaryGroups=root\n", domain.HostOSGroup)

// unifi-core's statuses, as GatewayView.osStatus names them.
const (
	osInactive        = "inactive"        // The exit is off, or the gateway has no unifi-core.service.
	osActive          = "active"          // unifi-core runs in HostOSGroup now.
	osRestartRequired = "restartRequired" // systemd has the drop-in, and unifi-core still runs as it started.
	osMissing         = "missing"         // The drop-in isn't on disk as written, or systemd hasn't loaded it.
)

// hostDropIn is the drop-in's files and the tools that read and load it. Tests point each somewhere harmless.
type hostDropIn struct {
	unitDir string // /etc/systemd/system.
	group   string // /etc/group.
	proc    string // /proc.
	run     func(ctx context.Context, name string, args ...string) (string, error)
	revival *hostRevival
}

// hostRevival is when a unifi-core that keeps failing is next asked to start.
type hostRevival struct {
	wait time.Duration
	next time.Time
}

// due says a try may come now, and counts it.
func (r *hostRevival) due() bool {
	now := time.Now()
	if now.Before(r.next) {
		return false
	}
	r.wait = min(max(2*r.wait, hostReviveFirst), hostReviveLast)
	r.next = now.Add(r.wait)
	return true
}

func gatewayHostDropIn() hostDropIn {
	return hostDropIn{unitDir: "/etc/systemd/system", group: "/etc/group", proc: "/proc", run: RunTool, revival: &hostRevival{}}
}

// HostDropInPath is the drop-in in unitDir.
func HostDropInPath(unitDir string) string {
	return filepath.Join(unitDir, hostUnit+".d", hostDropInName)
}

func (h hostDropIn) path() string { return HostDropInPath(h.unitDir) }

// gid is the gid /etc/group gives domain.HostOSGroup: never root's, and gateway.ErrHostOSGroup when the
// gateway has none.
func (h hostDropIn) gid() (uint32, error) { return gateway.HostOSGID(h.group) }

// groupless says the gateway has no domain.HostOSGroup, as a firmware update may leave it. systemd can't
// start unifi-core under the drop-in then.
func (h hostDropIn) groupless() bool {
	_, err := h.gid()
	return errors.Is(err, gateway.ErrHostOSGroup)
}

// install puts the drop-in in place and has systemd load it. It refuses, writing nothing, on a gateway
// with no domain.HostOSGroup. A drop-in already in place is written again only if it differs, and loaded
// again only if systemd doesn't run the unit in the group yet. A load that fails takes the drop-in away
// again, so a refused write leaves none behind. unifi-core keeps its group until it restarts, which is
// the owner's.
func (h hostDropIn) install(ctx context.Context) error {
	if _, err := h.gid(); err != nil {
		return err
	}
	if h.reviving() {
		if err := h.remove(ctx); err != nil {
			return err
		}
		if h.reviving() {
			return errHostReviving
		}
	}
	have, err := os.ReadFile(h.path())
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if bytes.Equal(have, hostDropInBody) && h.loaded(ctx) {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(h.path()), 0o755); err != nil {
		return err
	}
	if err := durable.WriteFileAtomic(h.path(), hostDropInBody, 0o644); err != nil {
		return err
	}
	if _, err := h.run(ctx, "systemctl", "daemon-reload"); err != nil {
		// The reload may have failed on ctx's deadline, so taking the drop-in away again runs on its own.
		undoCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), hostUndoLimit)
		defer cancel()
		if undo := h.remove(undoCtx); undo != nil {
			return errors.Join(err, fmt.Errorf("taking the drop-in away again: %w", undo))
		}
		return err
	}
	return nil
}

// remove takes the drop-in away, with its directory once that is empty, and has systemd forget it. A
// drop-in already gone is reloaded away too while systemd still runs the unit in its group, as after a
// reload that failed. The claim on unifi-core's group went with the plan, so nothing takes it by that now
// and it runs on, but one the group's absence made fail is to start again, and hostReviveBody stays until a
// later remove finds it has. Its state is read first: a read that fails leaves the drop-in, for the next try
// to find.
func (h hostDropIn) remove(ctx context.Context) error {
	_, err := os.Stat(h.path())
	present := !errors.Is(err, os.ErrNotExist)
	if !present && !h.loaded(ctx) {
		return nil
	}
	if reviving := h.reviving(); reviving || h.groupless() {
		state, err := h.read(ctx, "ActiveState")
		switch {
		case err != nil:
			return err
		case state == "failed", reviving && state == "inactive":
			return h.revive(ctx)
		case reviving && state != "active":
			return nil // It is on its way up, or down to be started again.
		}
	}
	*h.revival = hostRevival{}
	if present {
		if err := os.Remove(h.path()); err != nil {
			return err
		}
		dir := filepath.Dir(h.path())
		if entries, err := os.ReadDir(dir); err == nil && len(entries) == 0 {
			if err := os.Remove(dir); err != nil {
				return err
			}
		}
		if err := durable.SyncDir(filepath.Dir(dir)); err != nil {
			return err
		}
	}
	_, err = h.run(ctx, "systemctl", "daemon-reload")
	return err
}

// revive asks systemd to start a failed unifi-core with no group of ours, once it is time for another try.
func (h hostDropIn) revive(ctx context.Context) error {
	if !h.revival.due() {
		return nil
	}
	if !h.reviving() {
		if err := os.MkdirAll(filepath.Dir(h.path()), 0o755); err != nil {
			return err
		}
		if err := durable.WriteFileAtomic(h.path(), hostReviveBody, 0o644); err != nil {
			return err
		}
	}
	if _, err := h.run(ctx, "systemctl", "daemon-reload"); err != nil {
		return err
	}
	h.run(ctx, "systemctl", "reset-failed", hostUnit) // Its failed starts may have spent systemd's limit.
	_, err := h.run(ctx, "systemctl", "start", "--no-block", hostUnit)
	return err
}

var errHostReviving = errors.New("unifi-core hasn't started since its group went")

// reviving says a failed unifi-core is still to start.
func (h hostDropIn) reviving() bool { return h.holds(hostReviveBody) }

// removeForGood is remove for a caller that won't be back, so it waits for a unifi-core it had to start,
// and says whether it had to.
func (h hostDropIn) removeForGood(ctx context.Context) (revived bool, err error) {
	ctx, cancel := context.WithTimeout(ctx, hostReviveLimit)
	defer cancel()
	for {
		err := h.remove(ctx)
		if !h.reviving() {
			return revived, err
		}
		revived = true
		select {
		case <-ctx.Done():
			return true, errors.Join(fmt.Errorf("%w; start it, or delete %s, and uninstall again", errHostReviving, h.path()), err)
		case <-time.After(hostReviveEvery):
		}
	}
}

// RemoveHostDropIn is uninstall's: the drop-in goes and systemd reloads. unifi-core keeps HostOSGroup
// until it next restarts, which nothing of ours claims any more.
func RemoveHostDropIn(ctx context.Context, unitDir string, out io.Writer) error {
	h := gatewayHostDropIn()
	h.unitDir = unitDir
	placed := h.placed()
	revived, err := h.removeForGood(ctx)
	if err != nil {
		return err
	}
	if placed && !revived {
		fmt.Fprintf(out, "unifi-core.service runs in group %s until it next restarts, and nothing takes its traffic by it now.\n", domain.HostOSGroup)
	}
	return nil
}

// restartOS restarts unifi-core onto the drop-in's group. It doesn't wait for the restart, so the page's
// answer leaves before unifi-core, which serves the page's login, goes down.
func (h hostDropIn) restartOS(ctx context.Context) error {
	_, err := h.run(ctx, "systemctl", "restart", "--no-block", hostUnit)
	return err
}

// placed says the drop-in is on disk exactly as install writes it.
func (h hostDropIn) placed() bool { return h.holds(hostDropInBody) }

func (h hostDropIn) holds(body []byte) bool {
	have, err := os.ReadFile(h.path())
	return err == nil && bytes.Equal(have, body)
}

// read is one property of unifi-core.service as systemd holds it now.
func (h hostDropIn) read(ctx context.Context, property string) (string, error) {
	out, err := h.run(ctx, "systemctl", "show", "-p", property, "--value", hostUnit)
	return strings.TrimSpace(out), err
}

// show is read, "" when it fails.
func (h hostDropIn) show(ctx context.Context, property string) string {
	value, err := h.read(ctx, property)
	if err != nil {
		return ""
	}
	return value
}

// loaded says systemd runs unifi-core.service in HostOSGroup: the drop-in was loaded. systemd names the
// group as the unit file does, or by its gid.
func (h hostDropIn) loaded(ctx context.Context) bool {
	switch group := h.show(ctx, "Group"); group {
	case domain.HostOSGroup:
		return true
	case "", "0":
		return false
	default:
		gid, err := h.gid()
		return err == nil && group == strconv.FormatUint(uint64(gid), 10)
	}
}

// live says unifi-core's main process runs in HostOSGroup, by its real and effective gid.
func (h hostDropIn) live(ctx context.Context) bool {
	gid, err := h.gid()
	if err != nil {
		return false
	}
	pid, err := strconv.Atoi(h.show(ctx, "MainPID"))
	if err != nil || pid <= 0 {
		return false
	}
	data, err := os.ReadFile(filepath.Join(h.proc, strconv.Itoa(pid), "status"))
	if err != nil {
		return false
	}
	for line := range strings.Lines(string(data)) {
		if gids, ok := strings.CutPrefix(line, "Gid:"); ok {
			fields := strings.Fields(gids)
			want := strconv.FormatUint(uint64(gid), 10)
			return len(fields) >= 2 && fields[0] == want && fields[1] == want
		}
	}
	return false
}

// inForce says the drop-in is on disk as written and systemd has loaded it, so a restart puts unifi-core
// in its group.
func (h hostDropIn) inForce(ctx context.Context) bool { return h.placed() && h.loaded(ctx) }

// The optional apps' units, whose LoadState says the app is installed: UniFi OS keeps every app's user
// in /etc/passwd whether the app is installed or not.
const (
	protectUnit = "unifi-protect.service"
	driveUnit   = "unifi-drive.service"
	accessUnit  = "unifi-access.service"
	talkUnit    = "unifi-talk.service"
	connectUnit = "unifi-connect.service"
)

// hostUnits is which of unifi-core and the apps systemd has loaded.
type hostUnits struct {
	available domain.HostScope // The apps installed.
	core      bool             // unifi-core.service is loaded.
}

// units reads unifi-core's and the apps' LoadState in one systemctl call, which prints a block of Id and
// LoadState for each unit.
func (h hostDropIn) units(ctx context.Context) (hostUnits, error) {
	out, err := h.run(ctx, "systemctl", "show", "-p", "Id", "-p", "LoadState", hostUnit, protectUnit, driveUnit, accessUnit, talkUnit, connectUnit)
	if err != nil {
		return hostUnits{}, fmt.Errorf("reading the units systemd has loaded: %w", err)
	}
	loaded := map[string]bool{}
	for block := range strings.SplitSeq(out, "\n\n") {
		var id, state string
		for line := range strings.Lines(block) {
			switch key, value, _ := strings.Cut(strings.TrimSpace(line), "="); key {
			case "Id":
				id = value
			case "LoadState":
				state = value
			}
		}
		loaded[id] = state == "loaded"
	}
	return hostUnits{core: loaded[hostUnit], available: domain.HostScope{
		Protect: loaded[protectUnit], Drive: loaded[driveUnit], Access: loaded[accessUnit], Talk: loaded[talkUnit], Connect: loaded[connectUnit],
	}}, nil
}

// hostInspection is what the gateway shows of its apps and of unifi-core's group, read with no write.
type hostInspection struct {
	hostUnits
	placed bool // The drop-in is on disk as written.
	loaded bool // systemd runs the unit in HostOSGroup.
	live   bool // unifi-core's main process runs in HostOSGroup.
}

// inspect reads it all. unifi-core's group is read only while the exit is on, since nothing else asks.
func (h hostDropIn) inspect(ctx context.Context, on bool) (hostInspection, error) {
	units, err := h.units(ctx)
	if err != nil {
		return hostInspection{}, err
	}
	return h.inspectUnits(ctx, on, units), nil
}

// inspectUnits is inspect on units already read.
func (h hostDropIn) inspectUnits(ctx context.Context, on bool, units hostUnits) hostInspection {
	i := hostInspection{hostUnits: units}
	if on && units.core {
		i.placed = h.placed()
		i.loaded = i.placed && h.loaded(ctx)
		i.live = i.loaded && h.live(ctx)
	}
	return i
}

// osStatus is unifi-core's status while the exit is on, or off. A gateway with no unifi-core.service
// has none to take.
func (i hostInspection) osStatus(on bool) string {
	switch {
	case !on || !i.core:
		return osInactive
	case !i.placed || !i.loaded:
		return osMissing
	case !i.live:
		return osRestartRequired
	}
	return osActive
}

// watchHost reads at startup and on each nudge. Only an enabled exit, or a drop-in that is still to go,
// needs periodic inspection of unifi-core and the apps. Each read first takes
// away a drop-in the exit as published doesn't take, whatever left it: a load whose undo failed too, or a
// daemon that stopped mid-write. A read that fails hands nothing over, so the view keeps the last one.
func (a *App) watchHost(ctx context.Context, reads chan hostInspection) error {
	for {
		seen, err := a.readHost(ctx)
		if err != nil {
			log.Printf("gateway: reading the gateway's apps: %v", err)
		} else {
			replace(reads, seen)
		}
		var next <-chan time.Time
		if err != nil || a.Snapshot().gatewayEnabled() || a.dropIn.placed() || a.dropIn.reviving() {
			next = time.After(hostInspectEvery)
		}
		select {
		case <-ctx.Done():
			return nil
		case <-next:
		case <-a.hostNudge:
		}
	}
}

// readHost settles the drop-in on the exit as published and the group it names, and reads how it all stands. It holds the
// drop-in's lock, so it never reads the exit between a write's install and its commit.
func (a *App) readHost(ctx context.Context) (hostInspection, error) {
	a.hostWrite.Lock()
	defer a.hostWrite.Unlock()
	on, groupless := a.Snapshot().gatewayEnabled(), a.dropIn.groupless()
	if groupless && a.dropIn.placed() {
		log.Printf("gateway: there is no group %s any more, so unifi-core's drop-in goes", domain.HostOSGroup)
	}
	if !on || groupless || a.dropIn.reviving() {
		if err := a.dropIn.remove(ctx); err != nil {
			log.Printf("gateway: removing unifi-core's drop-in: %v", err)
		}
	}
	return a.dropIn.inspect(ctx, on)
}

// nudgeHost asks watchHost to read again now.
func (a *App) nudgeHost() {
	select {
	case a.hostNudge <- struct{}{}:
	default:
	}
}
