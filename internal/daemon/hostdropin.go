package daemon

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"sidegate/internal/domain"
	gateway "sidegate/internal/runtime"
)

// The OS tier takes unifi-core.service's connections by the group it runs in, domain.HostOSGroup. Its
// user is root, so only a drop-in of ours can give it that group: by name, UniFi OS's own group, which
// systemd always resolves, with root's group kept as a supplementary one so nothing it reads as group 0
// changes. systemd runs a unit's processes in the drop-in's group only from the unit's next start.
const (
	hostUnit       = "unifi-core.service"
	hostDropInName = "90-sidegate.conf"
	// hostInspectEvery is how often the page's view of unifi-core and the tiers is read again.
	hostInspectEvery = 30 * time.Second
	// hostUndoLimit bounds taking away a drop-in whose load failed.
	hostUndoLimit = 15 * time.Second
)

var hostDropInBody = fmt.Appendf(nil, "[Service]\nGroup=%s\nSupplementaryGroups=root\n", domain.HostOSGroup)

// OS tier statuses, as GatewayView.osStatus names them.
const (
	osInactive        = "inactive"        // The OS tier is off.
	osActive          = "active"          // unifi-core runs in HostOSGroup now.
	osRestartRequired = "restartRequired" // systemd has the drop-in, and unifi-core still runs as it started.
	osMissing         = "missing"         // The drop-in isn't on disk as written, or systemd hasn't loaded it.
)

// hostDropIn is the drop-in's files and the tools that read and load it. Tests point each somewhere harmless.
type hostDropIn struct {
	unitDir string // /etc/systemd/system.
	group   string // /etc/group.
	passwd  string // /etc/passwd.
	proc    string // /proc.
	run     func(ctx context.Context, name string, args ...string) (string, error)
}

func gatewayHostDropIn() hostDropIn {
	return hostDropIn{unitDir: "/etc/systemd/system", group: "/etc/group", passwd: "/etc/passwd", proc: "/proc", run: RunTool}
}

// HostDropInPath is the drop-in in unitDir.
func HostDropInPath(unitDir string) string {
	return filepath.Join(unitDir, hostUnit+".d", hostDropInName)
}

func (h hostDropIn) path() string { return HostDropInPath(h.unitDir) }

// gid is the gid /etc/group gives domain.HostOSGroup: never root's, and gateway.ErrHostOSGroup when the
// gateway has none.
func (h hostDropIn) gid() (uint32, error) { return gateway.HostOSGID(h.group) }

// install puts the drop-in in place and has systemd load it. It refuses, writing nothing, on a gateway
// with no domain.HostOSGroup. A drop-in already in place is written again only if it differs, and loaded
// again only if systemd doesn't run the unit in the group yet. A load that fails takes the drop-in away
// again, so a refused write leaves none behind. unifi-core keeps its group until it restarts, which is
// the owner's.
func (h hostDropIn) install(ctx context.Context) error {
	if _, err := h.gid(); err != nil {
		return err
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
	if err := WriteFileAtomic(h.path(), hostDropInBody, 0o644); err != nil {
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
// reload that failed. It restarts nothing: the OS tier's claim went with the plan, so unifi-core's group
// takes nothing now.
func (h hostDropIn) remove(ctx context.Context) error {
	err := os.Remove(h.path())
	switch {
	case errors.Is(err, os.ErrNotExist):
		if !h.loaded(ctx) {
			return nil
		}
	case err != nil:
		return err
	default:
		dir := filepath.Dir(h.path())
		if entries, err := os.ReadDir(dir); err == nil && len(entries) == 0 {
			if err := os.Remove(dir); err != nil {
				return err
			}
		}
		if err := SyncDir(filepath.Dir(dir)); err != nil {
			return err
		}
	}
	_, err = h.run(ctx, "systemctl", "daemon-reload")
	return err
}

// RemoveHostDropIn is uninstall's: the drop-in goes and systemd reloads. unifi-core keeps HostOSGroup
// until it next restarts, which nothing of ours claims any more.
func RemoveHostDropIn(ctx context.Context, unitDir string, out io.Writer) error {
	h := gatewayHostDropIn()
	h.unitDir = unitDir
	_, present := os.Stat(h.path())
	if err := h.remove(ctx); err != nil {
		return err
	}
	if present == nil {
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
func (h hostDropIn) placed() bool {
	have, err := os.ReadFile(h.path())
	return err == nil && bytes.Equal(have, hostDropInBody)
}

// show is one property of unifi-core.service as systemd holds it now.
func (h hostDropIn) show(ctx context.Context, property string) string {
	out, err := h.run(ctx, "systemctl", "show", "-p", property, "--value", hostUnit)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(out)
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

// users is every user name /etc/passwd holds.
func (h hostDropIn) users() map[string]bool {
	f, err := os.Open(h.passwd)
	if err != nil {
		return nil
	}
	defer f.Close()
	users := map[string]bool{}
	lines := bufio.NewScanner(f)
	for lines.Scan() {
		if name, _, ok := strings.Cut(lines.Text(), ":"); ok && name != "" {
			users[name] = true
		}
	}
	return users
}

// hostInspection is what the gateway shows of the host slot's tiers and of unifi-core's group, read
// with no write. A read that fails shows nothing there.
type hostInspection struct {
	available domain.HostScope // The tiers this gateway has: a user of each, or unifi-core's unit and group.
	placed    bool             // The drop-in is on disk as written.
	loaded    bool             // systemd runs the unit in HostOSGroup.
	live      bool             // unifi-core's main process runs in HostOSGroup.
}

// inspect reads it all. unifi-core's group is read only while the OS tier is on, since nothing else asks.
func (h hostDropIn) inspect(ctx context.Context, osOn bool) hostInspection {
	users := h.users()
	has := func(scope domain.HostScope) bool {
		return slices.ContainsFunc(scope.Users(), func(user string) bool { return users[user] })
	}
	i := hostInspection{available: domain.HostScope{
		Apps: has(domain.HostScope{Apps: true}), Protect: has(domain.HostScope{Protect: true}),
		OS: h.show(ctx, "LoadState") == "loaded",
	}}
	if _, err := h.gid(); err != nil {
		i.available.OS = false
	}
	if osOn {
		i.placed = h.placed()
		i.loaded = i.placed && h.loaded(ctx)
		i.live = i.loaded && h.live(ctx)
	}
	return i
}

// osStatus is the OS tier's status while it is on, or off.
func (i hostInspection) osStatus(on bool) string {
	switch {
	case !on:
		return osInactive
	case !i.placed || !i.loaded:
		return osMissing
	case !i.live:
		return osRestartRequired
	}
	return osActive
}

// watchHost reads the gateway's tiers and unifi-core's group every hostInspectEvery, and at once when
// nudged, and hands each read to the controller, the first as the daemon starts. Each read first takes
// away a drop-in the exit as published doesn't take, whatever left it: a load whose undo failed too, or a
// daemon that stopped mid-write.
func (a *App) watchHost(ctx context.Context, reads chan hostInspection) error {
	tick := time.NewTicker(hostInspectEvery)
	defer tick.Stop()
	for {
		replace(reads, a.readHost(ctx))
		select {
		case <-ctx.Done():
			return nil
		case <-tick.C:
		case <-a.hostNudge:
		}
	}
}

// readHost settles the drop-in on the exit as published, and reads how it all stands. It holds the
// drop-in's lock, so it never reads the exit between a write's install and its commit.
func (a *App) readHost(ctx context.Context) hostInspection {
	a.hostWrite.Lock()
	defer a.hostWrite.Unlock()
	g := a.Snapshot().Gateway
	osOn := g.Enabled && g.Scope.OS
	if !osOn {
		if err := a.dropIn.remove(ctx); err != nil {
			log.Printf("gateway: removing unifi-core's drop-in: %v", err)
		}
	}
	return a.dropIn.inspect(ctx, osOn)
}

// nudgeHost asks watchHost to read again now.
func (a *App) nudgeHost() {
	select {
	case a.hostNudge <- struct{}{}:
	default:
	}
}
