package daemon

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"sidegate/internal/domain"
)

// The OS tier takes unifi-core.service's connections by the group it runs in, domain.HostGID. Its user is
// root, so only a drop-in of ours can give it that group: numeric, since no group of that name exists,
// with root's group kept as a supplementary one so nothing it reads as group 0 changes. systemd runs a
// unit's processes in the drop-in's group only from the unit's next start.
const (
	hostUnit       = "unifi-core.service"
	hostDropInName = "90-sidegate.conf"
	// hostInspectEvery is how often the page's view of unifi-core and the tiers is read again.
	hostInspectEvery = 30 * time.Second
)

var hostDropInBody = fmt.Appendf(nil, "[Service]\nGroup=%d\nSupplementaryGroups=0\n", domain.HostGID)

// OS tier statuses, as GatewayView.osStatus names them.
const (
	osInactive        = "inactive"        // The OS tier is off.
	osActive          = "active"          // unifi-core runs in HostGID now.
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

// gidTaken is a gateway where HostGID is already some group's, whose processes the OS tier would take.
type gidTaken struct{ group string }

func (e gidTaken) Error() string {
	return fmt.Sprintf("gid %d is group %s's on this gateway, so UniFi OS can't be taken by it", domain.HostGID, e.group)
}

// gidOwner is the group /etc/group gives gid, or "" for none.
func gidOwner(groupFile string, gid int) (string, error) {
	data, err := os.ReadFile(groupFile)
	if err != nil {
		return "", err
	}
	for line := range strings.Lines(string(data)) {
		fields := strings.Split(strings.TrimSpace(line), ":")
		if len(fields) >= 3 && fields[2] == strconv.Itoa(gid) {
			return fields[0], nil
		}
	}
	return "", nil
}

// install puts the drop-in in place and has systemd load it. It refuses while HostGID is another group's.
// A drop-in already in place is written again only if it differs, and loaded again only if systemd
// doesn't run the unit in HostGID yet. unifi-core keeps its group until it restarts, which is the owner's.
func (h hostDropIn) install(ctx context.Context) error {
	owner, err := gidOwner(h.group, domain.HostGID)
	switch {
	case err != nil:
		return err
	case owner != "":
		return gidTaken{owner}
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
	_, err = h.run(ctx, "systemctl", "daemon-reload")
	return err
}

// remove takes the drop-in away, with its directory once that is empty, and has systemd forget it. It
// restarts nothing: the OS tier's claim went with the plan, so unifi-core's group takes nothing now.
func (h hostDropIn) remove(ctx context.Context) error {
	err := os.Remove(h.path())
	switch {
	case errors.Is(err, os.ErrNotExist):
		return nil
	case err != nil:
		return err
	}
	dir := filepath.Dir(h.path())
	if entries, err := os.ReadDir(dir); err == nil && len(entries) == 0 {
		if err := os.Remove(dir); err != nil {
			return err
		}
	}
	if err := SyncDir(filepath.Dir(dir)); err != nil {
		return err
	}
	_, err = h.run(ctx, "systemctl", "daemon-reload")
	return err
}

// RemoveHostDropIn is uninstall's: the drop-in goes and systemd reloads. unifi-core keeps HostGID until
// it next restarts, which nothing of ours claims any more.
func RemoveHostDropIn(ctx context.Context, unitDir string, out io.Writer) error {
	h := gatewayHostDropIn()
	h.unitDir = unitDir
	_, present := os.Stat(h.path())
	if err := h.remove(ctx); err != nil {
		return err
	}
	if present == nil {
		fmt.Fprintf(out, "unifi-core keeps group %d until it next restarts, and nothing takes its traffic by it now.\n", domain.HostGID)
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

// loaded says systemd runs unifi-core.service in HostGID: the drop-in was loaded.
func (h hostDropIn) loaded(ctx context.Context) bool {
	return h.show(ctx, "Group") == strconv.Itoa(domain.HostGID)
}

// live says unifi-core's main process runs in HostGID, by its real and effective gid.
func (h hostDropIn) live(ctx context.Context) bool {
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
			want := strconv.Itoa(domain.HostGID)
			return len(fields) >= 2 && fields[0] == want && fields[1] == want
		}
	}
	return false
}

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
	available domain.HostScope // The tiers this gateway has: a user of each, or unifi-core's unit.
	placed    bool             // The drop-in is on disk as written.
	loaded    bool             // systemd runs the unit in HostGID.
	live      bool             // unifi-core's main process runs in HostGID.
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
// nudged, and hands each read to the controller.
func (a *App) watchHost(ctx context.Context, reads chan hostInspection) error {
	tick := time.NewTicker(hostInspectEvery)
	defer tick.Stop()
	for {
		g := a.Snapshot().Gateway
		replace(reads, a.dropIn.inspect(ctx, g.Enabled && g.Scope.OS))
		select {
		case <-ctx.Done():
			return nil
		case <-tick.C:
		case <-a.hostNudge:
		}
	}
}

// nudgeHost asks watchHost to read again now.
func (a *App) nudgeHost() {
	select {
	case a.hostNudge <- struct{}{}:
	default:
	}
}
