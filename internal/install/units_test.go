package install

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"

	"sidegate/internal/daemon"

	gateway "sidegate/internal/runtime"
)

// carriedNames are directory names an earlier release's units could serve from, and some they couldn't.
var carriedNames = []string{"backup(1)", "a b", "$HOME", "x${HOME}y", "100%", "%n %%", "a;b&c|d<e>f", "`id`", "*?[x]{y}", "#~!@:-", "ключ"}

// unitValues are the values of every line of unit that sets key.
func unitValues(unit []byte, key string) []string {
	var values []string
	for _, line := range strings.Split(string(unit), "\n") {
		if value, found := strings.CutPrefix(line, key+"="); found {
			values = append(values, strings.TrimSpace(value))
		}
	}
	return values
}

var unitVariable = regexp.MustCompile(`\$\{\w+\}`)

// unitCommand is what systemd runs for the unit's one line that sets key, as its 245 and 257 read it: words
// end at spaces outside quotes, %% is one %, and ${NAME} is expanded unless the executable has the prefix
// ":". A lone % or a backslash would mean more, and no line here may have one.
func unitCommand(t *testing.T, unit []byte, key string) []string {
	t.Helper()
	values := unitValues(unit, key)
	if len(values) != 1 {
		t.Fatalf("the unit sets %s %d times:\n%s", key, len(values), unit)
	}
	return unitWords(t, values[0])
}

func unitWords(t *testing.T, value string) []string {
	t.Helper()
	var words []string
	var word strings.Builder
	quote, began := rune(0), false
	for _, r := range value + " " {
		switch {
		case r == quote:
			quote = 0
		case quote == 0 && (r == '"' || r == '\''):
			quote, began = r, true
		case quote == 0 && r == ' ':
			if began {
				words = append(words, word.String())
			}
			word.Reset()
			began = false
		default:
			word.WriteRune(r)
			began = true
		}
	}
	if quote != 0 || len(words) == 0 {
		t.Fatalf("%s has an unbalanced quote or no word", value)
	}
	executable := strings.TrimLeft(words[0], "-:")
	literal := strings.Contains(words[0][:len(words[0])-len(executable)], ":")
	words[0] = executable
	for i, w := range words {
		plain := strings.ReplaceAll(w, "%%", "")
		if strings.ContainsAny(plain, `%\`) {
			t.Fatalf("%s has %q, which systemd reads as something else", value, w)
		}
		if i > 0 && !literal {
			w = unitVariable.ReplaceAllString(w, "")
		}
		words[i] = strings.ReplaceAll(w, "%%", "%")
	}
	return words
}

// The core unit names each path whole, whatever characters it has.
func TestTheCoreUnitCarriesItsPaths(t *testing.T) {
	for _, name := range append([]string{"data"}, carriedNames...) {
		data, run := "/data/"+name+"/sidegate", "/run/"+name+"/sidegate"
		unit := gateway.CoreUnit(gateway.Options{DataDir: data, RunDir: run})
		if got, want := unitCommand(t, unit, "ExecStart"), []string{data + "/current/xray", "run", "-c", run + "/xray.json"}; !slices.Equal(got, want) {
			t.Errorf("%s: the core starts as %q, want %q", name, got, want)
		}
		if got, want := unitCommand(t, unit, "ExecStopPost"), []string{data + "/current/sidegated", "close-gates", "--run-dir", run}; !slices.Equal(got, want) {
			t.Errorf("%s: the core stops with %q, want %q", name, got, want)
		}
		if got, want := unitValues(unit, "StandardOutput"), []string{"append:" + strings.ReplaceAll(gateway.CoreLogPath(run), "%", "%%")}; !slices.Equal(got, want) {
			t.Errorf("%s: the core logs to %q, want %q", name, got, want)
		}
		if got, want := unitCommand(t, unit, "Environment"), []string{"XRAY_LOCATION_ASSET=" + run + "/geo"}; !slices.Equal(got, want) {
			t.Errorf("%s: the core asset env is %q, want %q", name, got, want)
		}
	}
}

// The WAN guard is up before anything of the network, wherever the data dir is. The boot waits for it at
// most 10 seconds, whatever fails, and it runs only before the daemon that takes it over, if there is one.
func TestTheWANGuardUnitRunsBeforeTheNetwork(t *testing.T) {
	for _, name := range append([]string{"data"}, carriedNames...) {
		data, run := "/data/"+name+"/sidegate", "/run/"+name+"/sidegate"
		unit := wanGuardUnit(data, run)
		var ran [][]string
		for _, value := range unitValues(unit, "ExecStart") {
			if !strings.HasPrefix(value, "-:") {
				t.Errorf("%s: a failure of %q counts, or its $ expands", name, value)
			}
			ran = append(ran, unitWords(t, value))
		}
		if want := [][]string{{"ip", "-force", "-batch", data + "/wan-guard"}, {"ip", "-6", "-force", "-batch", data + "/wan-guard6"}}; !slices.EqualFunc(ran, want, slices.Equal) {
			t.Errorf("%s: the guard's unit runs %q, want %q", name, ran, want)
		}
		conditions := unitValues(unit, "ConditionPathExists")
		for i, c := range conditions {
			conditions[i] = strings.ReplaceAll(c, "%%", "%")
		}
		if want := []string{"|" + data + "/wan-guard", "|" + data + "/wan-guard6", data + "/current/sidegated", "!" + run}; !slices.Equal(conditions, want) {
			t.Errorf("%s: the guard's unit runs when %q, want %q", name, conditions, want)
		}
		for key, want := range map[string]string{"DefaultDependencies": "no", "After": "local-fs.target", "Before": "sysinit.target network-pre.target shutdown.target",
			"Wants": "network-pre.target", "Conflicts": "shutdown.target", "Type": "oneshot", "TimeoutStartSec": "10s"} {
			if got := unitValues(unit, key); !slices.Equal(got, []string{want}) {
				t.Errorf("%s: the guard's unit sets %s to %q, want %q", name, key, got, want)
			}
		}
	}
	unit := daemonUnit("/data/sidegate", "/run/sidegate")
	if wants, after := unitValues(unit, "Wants"), unitValues(unit, "After"); !slices.Equal(wants, []string{wanGuardUnitName}) || !slices.Equal(after, []string{"network.target " + wanGuardUnitName}) {
		t.Errorf("the daemon's unit wants %q and starts after %q", wants, after)
	}
}

// The core is held under a memory ceiling, and the kernel kills it before the gateway's own services.
func TestTheCoreUnitBoundsItsMemory(t *testing.T) {
	unit := gateway.CoreUnit(gateway.Options{DataDir: "/data/sidegate", RunDir: "/run/sidegate"})
	for key, want := range map[string]string{"MemoryHigh": "20%", "MemoryMax": "25%", "OOMScoreAdjust": "500", "LimitNOFILE": "65536"} {
		if got := unitValues(unit, key); !slices.Equal(got, []string{want}) {
			t.Errorf("the core unit sets %s to %q, want %q", key, got, want)
		}
	}
}

// The daemon's garbage is held to a limit, and the kernel kills it before the gateway's own services.
func TestTheDaemonUnitBoundsItsMemory(t *testing.T) {
	unit := daemonUnit("/data/sidegate", "/run/sidegate")
	for key, want := range map[string]string{"Environment": "GOMEMLIMIT=256MiB", "OOMScoreAdjust": "500"} {
		if got := unitValues(unit, key); !slices.Equal(got, []string{want}) {
			t.Errorf("the daemon unit sets %s to %q, want %q", key, got, want)
		}
	}
}

// A path no unit can carry is refused before anything is written, by an install and an upgrade, as the
// data dir and as the run dir bootstrap.json names.
func TestAPathNoUnitCarriesIsRefused(t *testing.T) {
	r := newInstallRig(t)
	refused := func(request LifecycleRequest, why string) {
		t.Helper()
		before := r.tree()
		r.clearCalls()
		if err := RunLifecycle(context.Background(), request); err == nil || outcomeOf(err) != outcomeRefused || !strings.Contains(err.Error(), "can't be in a systemd unit") {
			t.Errorf("%s with %s: %v", request.Action, why, err)
		}
		if change := r.changed(before); change != "" {
			t.Errorf("the refused %s with %s changed the host: %s", request.Action, why, change)
		}
	}
	names := []string{"it's", `a"b`, `a\b`, "a\nb", "a\tb", "a\x7fb", "a\xffb", "a￾b", "a﷐b"}
	for _, name := range names {
		install := r.request(Install, r.release("one"))
		install.DataDir = filepath.Join(r.root, name, "sidegate")
		refused(install, fmt.Sprintf("the data dir %q", install.DataDir))
		if _, err := os.Lstat(filepath.Join(r.root, name)); err == nil {
			t.Errorf("the refused install made %q", name)
		}
	}
	r.mustRun(r.request(Install, r.release("one")))
	bootstrap, _ := os.ReadFile(daemon.BootstrapPath(r.data))
	for _, name := range names {
		fields := map[string]any{}
		json.Unmarshal(bootstrap, &fields)
		fields["runDir"] = filepath.Join(r.root, name, "sidegate")
		raw, _ := json.Marshal(fields)
		os.WriteFile(daemon.BootstrapPath(r.data), raw, 0o600)
		if b, _ := daemon.LoadBootstrap(r.data); b.RunDir != fields["runDir"] {
			continue // JSON can't hold it either.
		}
		refused(r.request(Install, r.release("one")), fmt.Sprintf("the run dir %q", fields["runDir"]))
		refused(r.request(Upgrade, r.release("two")), fmt.Sprintf("the run dir %q", fields["runDir"]))
	}
}

func TestDaemonDNSFailOpen(t *testing.T) {
	for _, name := range carriedNames {
		data := "/data/" + name + "/sidegate"
		run := "/run/" + name + "/sidegate"
		unit := daemonUnit(data, run)
		if got, want := unitCommand(t, unit, "ExecStopPost"), []string{data + "/current/sidegated", "dns-failopen", "--run-dir", run}; !slices.Equal(got, want) ||
			!strings.HasPrefix(unitValues(unit, "ExecStopPost")[0], "-:") {
			t.Errorf("daemon stops with %q, want %q as a best effort literal command", got, want)
		}
		if got := unitValues(unit, "LimitNOFILE"); !slices.Equal(got, []string{"65536:524288"}) {
			t.Errorf("LimitNOFILE = %q", got)
		}
	}
}
