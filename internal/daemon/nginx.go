package daemon

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"sidegate/deploy"
	"sidegate/internal/durable"
)

const (
	hookName = "shared-runnable-sidegate.conf"
	// A hook nginx refused is tried again this often, since the cause may be someone else's
	// and every try writes to flash.
	hookRetryEvery = time.Hour
	nginxKeepEvery = time.Minute
	nginxUnit      = "nginx.service"
)

var authIncludeLine = regexp.MustCompile(`(?m)^\s*(include\s+\S*auth\.conf\s*;)\s*$`)

// ReadAuthInclude reads the login from the generated network file beside the hook, so the
// page's login is whatever UniFi's own apps use. Finding none, or more than one, means the
// contract changed, and no hook is better than a guessed one.
func ReadAuthInclude(hookDir string) (string, error) {
	files, err := filepath.Glob(filepath.Join(hookDir, "shared-runnable-*network*.conf"))
	if err != nil {
		return "", err
	}
	var includes []string
	for _, file := range files {
		data, err := os.ReadFile(file)
		if err != nil {
			return "", err
		}
		for _, match := range authIncludeLine.FindAllSubmatch(data, -1) {
			includes = append(includes, string(match[1]))
		}
	}
	slices.Sort(includes)
	includes = slices.Compact(includes)
	if len(includes) != 1 {
		return "", fmt.Errorf("the network file in %s has %d auth includes, want 1", hookDir, len(includes))
	}
	return includes[0], nil
}

// HookPath is our hook in unifi-core's directory.
func HookPath(hookDir string) string { return filepath.Join(hookDir, hookName) }

// InstallHook is install's: the proof, made once, and the hook nginx validated and reloaded. It is the
// operator asking again, whenever nginx last refused it, and a hook nginx refuses is removed.
func InstallHook(ctx context.Context, dataDir, hookDir string) error {
	proof, err := ensureProof(dataDir)
	if err != nil {
		return err
	}
	if err := ForgetHookRefusal(dataDir); err != nil {
		return err
	}
	keeper := nginxKeeper{hookDir: hookDir, dataDir: dataDir, proof: proof}
	if err := keeper.ensureNginx(ctx); err != nil {
		return errors.Join(err, durable.RemoveIfPresent(HookPath(hookDir)))
	}
	return nil
}

// ForgetHookRefusal lets the next daemon try at once a hook nginx refused.
func ForgetHookRefusal(dataDir string) error { return durable.RemoveIfPresent(refusedPath(dataDir)) }

// RemoveHook is uninstall's: the hook goes, and nginx reloads only if it validates without it. What
// nginx says is reported, and fails nothing.
func RemoveHook(ctx context.Context, hookDir string, out io.Writer) error {
	if err := durable.RemoveIfPresent(HookPath(hookDir)); err != nil {
		return err
	}
	if _, err := runNginx(ctx, nil, "-t"); err != nil {
		fmt.Fprintf(out, "nginx doesn't validate without our hook, so it wasn't reloaded: %v\n", err)
		return nil
	}
	if err := loadNginx(ctx, nil); err != nil {
		fmt.Fprintf(out, "nginx wasn't reloaded, so it serves the old location until it is: %v\n", err)
	}
	return nil
}

func renderHook(authInclude string, proof []byte) []byte {
	glob := strings.TrimSpace(strings.TrimSuffix(authInclude, ";"))
	glob = strings.TrimSuffix(glob, "f") + "[f];"
	return []byte(strings.NewReplacer("@AUTH_INCLUDE@", glob, "@PROOF@", string(proof),
		"@AUTH_HEADER@", AuthHeader, "@ROLE_HEADER@", RoleHeader, "@PROOF_HEADER@", ProofHeader,
		"@SOCKET@", DefaultListenSocket, "@PAGE@", strings.TrimSuffix(DefaultBasePath, "/")).Replace(deploy.NginxHook))
}

// runNginx runs nginx with the proof kept out of whatever it prints.
func runNginx(ctx context.Context, proof []byte, args ...string) (string, error) {
	out, err := RunTool(ctx, "nginx", args...)
	if len(proof) > 0 {
		out = strings.ReplaceAll(out, string(proof), "<proof>")
		if err != nil {
			err = redacted{strings.ReplaceAll(err.Error(), string(proof), "<proof>"), errors.Unwrap(err)}
		}
	}
	return out, err
}

// redacted is a tool's error with the proof cut out of its text. It unwraps to the process's own
// error, whose text holds none of the output.
type redacted struct {
	text  string
	cause error
}

func (e redacted) Error() string { return e.text }
func (e redacted) Unwrap() error { return e.cause }

// refusedBy says nginx ran and exited with an error, as it does for a config it refuses. A test
// cancelled, killed or never started says nothing of the hook.
func refusedBy(err error) bool {
	var exit *exec.ExitError
	return errors.As(err, &exit) && exit.ExitCode() > 0
}

// nginxDown says systemd couldn't start nginx or keep it up. One somebody stopped, or a boot hasn't come
// to, isn't down, and is left to them.
func nginxDown(ctx context.Context) bool {
	out, err := RunTool(ctx, "systemctl", "show", nginxUnit, "-p", "SubState")
	state := strings.TrimPrefix(strings.TrimSpace(out), "SubState=")
	return err == nil && (state == "failed" || strings.HasPrefix(state, "auto-restart"))
}

// loadNginx has nginx take the config that just passed its test: one that runs reloads, and one that is
// down starts, since it has no process to reload.
func loadNginx(ctx context.Context, proof []byte) error {
	if !nginxDown(ctx) {
		_, err := runNginx(ctx, proof, "-s", "reload")
		return err
	}
	// The starts that failed may have used up systemd's limit.
	RunTool(ctx, "systemctl", "reset-failed", nginxUnit)
	_, err := RunTool(ctx, "systemctl", "start", nginxUnit)
	return err
}

// nginxKeeper keeps our hook in unifi-core's directory, which unifi-core may rewrite.
type nginxKeeper struct {
	hookDir string
	dataDir string
	proof   []byte
}

// owedPath marks a hook nginx hasn't yet validated and loaded, and holds the hook's dir. It is
// written before the hook changes and removed once nginx reloaded it or a refused hook is gone. A
// file, not a field, so a write a kill cut short is still tested by the next install, uninstall or
// daemon start, where nginx would otherwise be left holding a hook that fails UniFi's own next
// reload. The dir is in it because a first install killed there never wrote bootstrap.json's. A
// boot can also put the hook back before nginx is up to reload it.
func (k *nginxKeeper) owedPath() string { return owedPath(k.dataDir) }

func owedPath(dataDir string) string { return filepath.Join(dataDir, "nginx-owed") }

func (k *nginxKeeper) owe() error {
	return durable.WriteFileAtomic(k.owedPath(), []byte(k.hookDir), 0o600)
}

func (k *nginxKeeper) owed() bool {
	_, err := os.Stat(k.owedPath())
	return err == nil
}

// refusedPath holds the digest of the hook nginx last refused, and its time is when. A file, not a
// field, so a daemon that crash-loops every 10 s doesn't write a refused hook to flash at each start.
func refusedPath(dataDir string) string { return filepath.Join(dataDir, "nginx-refused") }

func hookDigest(hook []byte) []byte {
	sum := sha256.Sum256(hook)
	return []byte(hex.EncodeToString(sum[:]))
}

// refusedAgo says how long ago nginx refused hook, if it did within hookRetryEvery.
func (k *nginxKeeper) refusedAgo(hook []byte) (time.Duration, bool) {
	path := refusedPath(k.dataDir)
	info, err := os.Stat(path)
	if err != nil {
		return 0, false
	}
	digest, err := os.ReadFile(path)
	ago := time.Since(info.ModTime())
	return ago, err == nil && bytes.Equal(digest, hookDigest(hook)) && ago >= 0 && ago < hookRetryEvery
}

// ensureNginx converges the hook. It changes nothing while the hook is right and nginx isn't
// down. A changed hook is validated before any reload, and one nginx refuses is removed, because
// left in place it would also fail UniFi's own next reload of nginx. With no login to copy the
// hook goes too, which closes the page. An nginx that is down has the hook validated as a changed
// one is, since what UniFi put beside it may have broken it, and starts with or without it.
func (k *nginxKeeper) ensureNginx(ctx context.Context) error {
	path := filepath.Join(k.hookDir, hookName)
	include, closed := ReadAuthInclude(k.hookDir) // Why there is to be no hook.
	var want []byte
	if closed == nil {
		want = renderHook(include, k.proof)
	}
	have, err := os.ReadFile(path)
	present := err == nil
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	ago, refused := k.refusedAgo(want)
	switch {
	case closed != nil && present:
		if err := k.owe(); err != nil {
			return err
		}
		if err := os.Remove(path); err != nil {
			return err
		}
	case closed != nil:
	case !present && refused:
		closed = fmt.Errorf("nginx refused this hook %s ago", ago.Round(time.Second))
	case !present || !bytes.Equal(have, want) || !rootOnly(path):
		if err := k.owe(); err != nil {
			return err
		}
		if err := durable.WriteFileAtomic(path, want, 0o600); err != nil {
			return err
		}
	}
	if !k.owed() && !nginxDown(ctx) {
		return closed
	}
	if closed != nil {
		return errors.Join(closed, k.loadTested(ctx))
	}
	refused, err = k.settle(ctx)
	if refused {
		err = errors.Join(err, durable.WriteFileAtomic(refusedPath(k.dataDir), hookDigest(want), 0o600))
	}
	return err
}

// settle tests the hook. One whose test fails is removed and nothing is owed, and one nginx
// takes is loaded. Only a test that ran and failed is a refusal. An nginx that is down is tested
// again without the hook, which may be all that kept it from starting.
func (k *nginxKeeper) settle(ctx context.Context) (refused bool, err error) {
	if _, err := runNginx(ctx, k.proof, "-t"); err != nil {
		refused = refusedBy(err)
		failure := fmt.Errorf("nginx refused the hook, so it's removed: %w", err)
		if !refused {
			failure = fmt.Errorf("the hook's test didn't run, so it's removed: %w", err)
		}
		if err := durable.RemoveIfPresent(filepath.Join(k.hookDir, hookName)); err != nil {
			return refused, errors.Join(failure, err)
		}
		failure = errors.Join(failure, durable.RemoveIfPresent(k.owedPath()))
		if nginxDown(ctx) {
			failure = errors.Join(failure, k.loadTested(ctx))
		}
		return refused, failure
	}
	return false, k.load(ctx)
}

func (k *nginxKeeper) loadTested(ctx context.Context) error {
	if _, err := runNginx(ctx, k.proof, "-t"); err != nil {
		return err
	}
	return k.load(ctx)
}

func (k *nginxKeeper) load(ctx context.Context) error {
	if err := loadNginx(ctx, k.proof); err != nil {
		return err
	}
	return durable.RemoveIfPresent(k.owedPath())
}

func rootOnly(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.Mode().Perm()&0o077 == 0
}

// keepsNginx says whether the nginx actor runs. A daemon that doesn't keep the hook leaves nginx
// alone, but for a hook a killed install left owed, which it settles here.
func (a *App) keepsNginx(ctx context.Context) bool {
	if a.bootstrap.NginxHookDir != "" && len(a.proof) > 0 {
		return true
	}
	dir, err := os.ReadFile(owedPath(a.bootstrap.DataDir))
	if err != nil {
		return false
	}
	keeper := nginxKeeper{hookDir: string(dir), dataDir: a.bootstrap.DataDir, proof: a.proof}
	if _, err := keeper.settle(ctx); err != nil {
		log.Printf("nginx hook: %s", err)
	}
	return false
}

// keepNginx is the actor. An error is logged once until it changes, so a closed page
// doesn't fill the journal.
func (a *App) keepNginx(ctx context.Context) error {
	keeper := nginxKeeper{hookDir: a.bootstrap.NginxHookDir, dataDir: a.bootstrap.DataDir, proof: a.proof}
	tick := time.NewTicker(nginxKeepEvery)
	defer tick.Stop()
	last := ""
	for {
		text := ""
		if err := keeper.ensureNginx(ctx); err != nil {
			text = err.Error()
		}
		if text != last && text != "" {
			log.Printf("nginx hook: %s", text)
		}
		last = text
		select {
		case <-ctx.Done():
			return nil
		case <-tick.C:
		}
	}
}
