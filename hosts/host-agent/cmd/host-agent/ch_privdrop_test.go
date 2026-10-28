package main

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"
)

// The setpriv argv a PT_CH_PRIVDROP=1 launch must carry, spelled out literally so a
// change to the capability set has to change this test too.
var wantPrivDrop = []string{"/usr/bin/setpriv", "--no-new-privs", "--inh-caps=-all", "--ambient-caps=-all", "--bounding-set=-all", "--"}

var wantPrivDropVFIO = []string{"/usr/bin/setpriv", "--no-new-privs", "--inh-caps=-all", "--ambient-caps=-all", "--bounding-set=-all,+ipc_lock", "--"}

func cat(parts ...[]string) []string {
	var out []string
	for _, p := range parts {
		out = append(out, p...)
	}
	return out
}

// scopeLaunchArgv rebuilds the exact systemd-run argv launchCH must produce,
// taking the per-launch unit name from the command itself.
func scopeLaunchArgv(t *testing.T, cmd *exec.Cmd, cpu, ramMb int, exe, chArgs []string) []string {
	t.Helper()
	unit := ""
	for _, a := range cmd.Args {
		if strings.HasPrefix(a, "--unit=") {
			unit = strings.TrimPrefix(a, "--unit=")
		}
	}
	if unit == "" {
		t.Fatalf("no --unit= in %v", cmd.Args)
	}
	return cat([]string{"systemd-run"}, vmScopeArgs(unit, cpu, ramMb), []string{"--"}, exe, chArgs)
}

func TestLaunchCHPrivDropOffIsTodaysCommandLine(t *testing.T) {
	snapshotLaunchState(t)
	chArgs := []string{"--api-socket", "/tmp/x.sock", "--seccomp", "true"}
	for _, v := range []string{"", "0", "true", "yes"} {
		t.Setenv(chPrivDropEnv, v)

		setLaunchMode(launchMode{SystemdRun: true, VMSlice: true, BuildSlice: true})
		cmd := launchCH("sbx1", 2, 1024, chArgs)
		if want := scopeLaunchArgv(t, cmd, 2, 1024, []string{chBinary}, chArgs); !reflect.DeepEqual(cmd.Args, want) {
			t.Fatalf("%s=%q: scope launch changed:\n got %q\nwant %q", chPrivDropEnv, v, cmd.Args, want)
		}

		setLaunchMode(launchMode{SystemdRun: true, Reason: "pt-vms.slice not loaded"})
		cmd = launchCH("sbx2", 2, 1024, chArgs)
		if want := cat([]string{chBinary}, chArgs); !reflect.DeepEqual(cmd.Args, want) {
			t.Fatalf("%s=%q: direct launch changed:\n got %q\nwant %q", chPrivDropEnv, v, cmd.Args, want)
		}
	}
}

func TestLaunchCHPrivDropOnWrapsCHInSetpriv(t *testing.T) {
	snapshotLaunchState(t)
	t.Setenv(chPrivDropEnv, "1")
	t.Setenv("ADMIN_TOKEN", "must-not-reach-ch")
	boot := []string{"--api-socket", "/tmp/x.sock", "--net", "tap=pt-tap-1,mac=02:42:00:00:01:02", "--seccomp", "true"}
	restore := []string{"-v", "--api-socket", "/tmp/x.sock", "--restore", "source_url=file:///j/stop-snap,resume=true,memory_restore_mode=ondemand", "--seccomp", "true"}
	gpu := append(append([]string{}, boot...), "--device", "path=/sys/bus/pci/devices/0000:01:00.0,iommu=on")

	setLaunchMode(launchMode{SystemdRun: true, VMSlice: true, BuildSlice: true})
	for _, tc := range []struct {
		name   string
		chArgs []string
		drop   []string
	}{
		{"boot", boot, wantPrivDrop},
		{"restore", restore, wantPrivDrop},
		{"vfio", gpu, wantPrivDropVFIO},
	} {
		cmd := launchCH("sbx1", 4, 2048, tc.chArgs)
		if want := scopeLaunchArgv(t, cmd, 4, 2048, cat(tc.drop, []string{chBinary}), tc.chArgs); !reflect.DeepEqual(cmd.Args, want) {
			t.Fatalf("%s: scope launch:\n got %q\nwant %q", tc.name, cmd.Args, want)
		}
		if got := scopeTarget(cmd.Args); got != chBinary {
			t.Fatalf("%s: the scope must be confirmed against CH itself, not setpriv; got %q", tc.name, got)
		}
		for _, e := range cmd.Env {
			if strings.Contains(e, "must-not-reach-ch") {
				t.Fatalf("%s: CH inherited %q", tc.name, e)
			}
		}
	}

	// Degraded (no pt-vms.slice): still dropped, still a direct launch.
	setLaunchMode(launchMode{SystemdRun: true, Reason: "pt-vms.slice not loaded"})
	cmd := launchCH("sbx2", 2, 1024, boot)
	if want := cat(wantPrivDrop, []string{chBinary}, boot); !reflect.DeepEqual(cmd.Args, want) {
		t.Fatalf("direct launch:\n got %q\nwant %q", cmd.Args, want)
	}
	if cmd.Path != setprivBinary {
		t.Fatalf("direct launch must exec setpriv, got %q", cmd.Path)
	}
	if got := scopeTarget(cmd.Args); got != "" {
		t.Fatalf("a direct launch has nothing to confirm, got %q", got)
	}
}

// Every VM the agent runs is launched by launchCH; another exec of the hypervisor
// would bypass the privilege drop. Only the --version/--help probes may exec it.
func TestEveryCHLaunchGoesThroughLaunchCH(t *testing.T) {
	execCH := regexp.MustCompile(`exec\.Command(Context)?\((ctx, )?(chBinary|"cloud-hypervisor"|"/usr/local/bin/cloud-hypervisor")([^)]*)\)`)
	ents, err := os.ReadDir(".")
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range ents {
		n := e.Name()
		if !strings.HasSuffix(n, ".go") || strings.HasSuffix(n, "_test.go") {
			continue
		}
		for _, m := range execCH.FindAllStringSubmatch(readSrc(t, n), -1) {
			if a := strings.TrimSpace(m[4]); a != `, "--version"` && a != `, "--help"` {
				t.Fatalf("%s execs cloud-hypervisor outside launchCH: %s", n, m[0])
			}
		}
	}
	if src := readSrc(t, "cgroup.go"); strings.Count(src, "exe := chExecArgv(chArgs)") != 1 {
		t.Fatal("launchCH must build both its scope and its direct launch from chExecArgv")
	}
}

func TestRewriteSnapConfigForRestoreHostMAC(t *testing.T) {
	cfg := map[string]any{
		"memory": map[string]any{"size": 1 << 30, "mergeable": true},
		"net":    []any{map[string]any{"tap": "pt-tap-7", "mac": "02:42:00:00:01:07", "host_mac": "32:0c:d3:1e:a8:11", "num_queues": 2}},
	}
	write := func(t *testing.T) string {
		t.Helper()
		p := filepath.Join(t.TempDir(), "config.json")
		b, _ := json.Marshal(cfg)
		if err := os.WriteFile(p, b, 0o600); err != nil {
			t.Fatal(err)
		}
		return p
	}
	readNet := func(t *testing.T, p string) map[string]any {
		t.Helper()
		var c map[string]any
		b, err := os.ReadFile(p)
		if err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(b, &c); err != nil {
			t.Fatal(err)
		}
		return c["net"].([]any)[0].(map[string]any)
	}

	t.Setenv(chPrivDropEnv, "")
	p := write(t)
	if err := rewriteSnapConfigForRestore(p); err != nil {
		t.Fatal(err)
	}
	if n := readNet(t, p); n["host_mac"] != "32:0c:d3:1e:a8:11" {
		t.Fatalf("drop off: host_mac must be kept as today, got %v", n)
	}

	t.Setenv(chPrivDropEnv, "1")
	p = write(t)
	if err := rewriteSnapConfigForRestore(p); err != nil {
		t.Fatal(err)
	}
	n := readNet(t, p)
	if _, ok := n["host_mac"]; ok {
		t.Fatalf("drop on: host_mac must go (setting it needs CAP_NET_ADMIN), got %v", n)
	}
	if n["tap"] != "pt-tap-7" || n["mac"] != "02:42:00:00:01:07" {
		t.Fatalf("drop on: tap and guest mac must stay, got %v", n)
	}
}

// fakeSetpriv stands in for setpriv: it exits 1 when fail is set, else execs
// whatever follows its own "--", as setpriv does.
func fakeSetpriv(t *testing.T, fail bool) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "setpriv")
	body := "#!/bin/sh\nwhile [ \"$1\" != \"--\" ]; do shift; done; shift\nexec \"$@\"\n"
	if fail {
		body = "#!/bin/sh\necho 'setpriv: unknown capability \"bogus\"' >&2\nexit 1\n"
	}
	if err := os.WriteFile(p, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
	prev := setprivBinary
	setprivBinary = p
	t.Cleanup(func() { setprivBinary = prev })
	return p
}

func TestVerifyLaunchScopeChecksSetpriv(t *testing.T) {
	snapshotLaunchState(t)
	_, statErr := os.Stat("/bin/true")
	hasTrue := statErr == nil // the hosts have it; macOS does not

	// Direct launches (no pt-vms.slice): setpriv runs on its own.
	setLaunchMode(launchMode{SystemdRun: true, Reason: "pt-vms.slice not loaded"})
	t.Setenv(chPrivDropEnv, "")
	fakeSetpriv(t, true)
	if err := verifyLaunchScopeAccepted(); err != nil {
		t.Fatalf("direct, drop off: nothing to check, got %v", err)
	}
	t.Setenv(chPrivDropEnv, "1")
	if err := verifyLaunchScopeAccepted(); err == nil || !strings.Contains(err.Error(), "unknown capability") {
		t.Fatalf("direct, drop on: a setpriv that refuses the flags must fail readiness, got %v", err)
	}
	if hasTrue {
		fakeSetpriv(t, false)
		if err := verifyLaunchScopeAccepted(); err != nil {
			t.Fatalf("direct, drop on: a working setpriv must pass, got %v", err)
		}
	}

	// Scope launches: setpriv runs inside the same systemd-run scope as CH. A
	// stand-in systemd-run on PATH execs what follows its "--".
	bin := t.TempDir()
	if err := os.WriteFile(filepath.Join(bin, "systemd-run"), []byte("#!/bin/sh\nwhile [ \"$1\" != \"--\" ]; do shift; done; shift\nexec \"$@\"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	setLaunchMode(launchMode{SystemdRun: true, VMSlice: true, BuildSlice: true})
	fakeSetpriv(t, true)
	if err := verifyLaunchScopeAccepted(); err == nil || !strings.Contains(err.Error(), "unknown capability") {
		t.Fatalf("scope, drop on: setpriv must run inside the checked scope, got %v", err)
	}
	if hasTrue {
		t.Setenv(chPrivDropEnv, "")
		if err := verifyLaunchScopeAccepted(); err != nil {
			t.Fatalf("scope, drop off: setpriv must not be in the scope, got %v", err)
		}
	}
}

// Under systemd-run the launcher becomes setpriv and then CH within a
// millisecond. Confirmation must watch for CH: watching for setpriv would miss it
// and stall every launch for scopeConfirmMax.
func TestStartScopedThroughSetprivConfirmsCH(t *testing.T) {
	launcher, count := fakeScopeLauncher(t, 0)
	fastScopeBackoff(t)
	sleep := lookTarget(t, "sleep")
	sp := fakeSetpriv(t, false)

	start := time.Now()
	cmd, err := startScoped("sbx_test", func() *exec.Cmd {
		return exec.Command(launcher, "--scope", "--", sp, "--no-new-privs", "--", sleep, "30")
	}, testCHLog(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })
	if d := time.Since(start); d > scopeConfirmMax/2 {
		t.Fatalf("launch through setpriv took %s: confirmation waited for the wrong program", d)
	}
	got, err1 := os.Stat("/proc/" + strconv.Itoa(cmd.Process.Pid) + "/exe")
	want, err2 := os.Stat(sleep)
	if err1 != nil || err2 != nil || !os.SameFile(got, want) {
		t.Fatalf("the returned process must already be the target (exe %v, %v)", err1, err2)
	}
	if n := runs(t, count); n != 1 {
		t.Fatalf("want one launch, got %d", n)
	}
}

// A setpriv that refuses to run is not a scope refusal: relaunching would repeat
// it, so it goes back to the caller like CH's own early exit.
func TestStartScopedSetprivFailureIsNotRelaunched(t *testing.T) {
	launcher, count := fakeScopeLauncher(t, 0)
	fastScopeBackoff(t)
	sleep := lookTarget(t, "sleep")
	sp := fakeSetpriv(t, true)

	cmd, err := startScoped("sbx_test", func() *exec.Cmd {
		return exec.Command(launcher, "--scope", "--", sp, "--no-new-privs", "--", sleep, "30")
	}, testCHLog(t))
	if err != nil {
		t.Fatalf("a setpriv failure must not be reported as a scope failure, got %v", err)
	}
	if werr := cmd.Wait(); werr == nil {
		t.Fatal("the caller must still see the non-zero exit")
	}
	if n := runs(t, count); n != 1 {
		t.Fatalf("a setpriv failure must not relaunch, got %d launches", n)
	}
}

func TestScopeTargetSkipsSetpriv(t *testing.T) {
	for _, tc := range []struct {
		args []string
		want string
	}{
		{cat([]string{"systemd-run", "--scope", "--unit=x", "--"}, wantPrivDrop, []string{chBinary, "--api-socket", "a"}), chBinary},
		{cat([]string{"systemd-run", "--scope", "--"}, []string{setprivBinary, "--no-new-privs"}), ""},
		{cat(wantPrivDrop, []string{chBinary, "--api-socket", "a"}), ""},
		{[]string{"systemd-run", "--scope", "--", chBinary, "--api-socket", "a"}, chBinary},
	} {
		if got := scopeTarget(tc.args); got != tc.want {
			t.Fatalf("scopeTarget(%q) = %q, want %q", tc.args, got, tc.want)
		}
	}
}
