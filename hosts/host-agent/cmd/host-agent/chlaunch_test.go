package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"
)

// fakeScopeLauncher writes a stand-in for systemd-run that refuses the scope the
// first `fails` times (printing systemd's message from the 2026-10-28 re-exec) and
// then, like systemd-run, execs everything after "--". It counts its runs.
func fakeScopeLauncher(t *testing.T, fails int) (launcher, count string) {
	t.Helper()
	if runtime.GOOS != "linux" {
		t.Skip("scope confirmation reads /proc")
	}
	dir := t.TempDir()
	launcher, count = filepath.Join(dir, "systemd-run"), filepath.Join(dir, "runs")
	script := `#!/bin/sh
n=$(cat "` + count + `" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "` + count + `"
if [ "$n" -le ` + strconv.Itoa(fails) + ` ]; then
  echo "Failed to start transient scope unit: Message recipient disconnected from message bus without replying" >&2
  exit 1
fi
while [ "$1" != "--" ]; do shift; done; shift
exec "$@"
`
	if err := os.WriteFile(launcher, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	return launcher, count
}

func runs(t *testing.T, count string) int {
	t.Helper()
	b, err := os.ReadFile(count)
	if err != nil {
		t.Fatal(err)
	}
	n, _ := strconv.Atoi(strings.TrimSpace(string(b)))
	return n
}

func fastScopeBackoff(t *testing.T) {
	t.Helper()
	prev := scopeLaunchBackoff
	scopeLaunchBackoff = []time.Duration{time.Millisecond, time.Millisecond, time.Millisecond}
	t.Cleanup(func() { scopeLaunchBackoff = prev })
}

func testCHLog(t *testing.T) *os.File {
	t.Helper()
	f, err := os.OpenFile(filepath.Join(t.TempDir(), chLogName), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { f.Close() })
	return f
}

func lookTarget(t *testing.T, name string) string {
	t.Helper()
	path, err := exec.LookPath(name)
	if err != nil {
		t.Skip(name + " not on PATH")
	}
	return path
}

func TestStartScopedRelaunchesWhenSystemdRefusesTheScope(t *testing.T) {
	launcher, count := fakeScopeLauncher(t, 2)
	fastScopeBackoff(t)
	sleep := lookTarget(t, "sleep")
	chLog := testCHLog(t)

	cmd, err := startScoped("sbx_test", func() *exec.Cmd {
		return exec.Command(launcher, "--scope", "--quiet", "--", sleep, "30")
	}, chLog)
	if err != nil {
		t.Fatalf("a refused scope must be relaunched, got %v", err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })
	if n := runs(t, count); n != 3 {
		t.Fatalf("want 2 refusals then one launch (3 runs), got %d", n)
	}
	got, err1 := os.Stat("/proc/" + strconv.Itoa(cmd.Process.Pid) + "/exe")
	want, err2 := os.Stat(sleep)
	if err1 != nil || err2 != nil || !os.SameFile(got, want) {
		t.Fatalf("the returned process must already be the target (exe %v, %v)", err1, err2)
	}
	if tail := chLogTail(filepath.Dir(chLog.Name()), 4096); !strings.Contains(tail, "Message recipient disconnected") {
		t.Fatalf("systemd's refusal must stay in ch.log for forensics, got %q", tail)
	}
}

func TestStartScopedGivesUpAfterBoundedRelaunches(t *testing.T) {
	launcher, count := fakeScopeLauncher(t, 100)
	fastScopeBackoff(t)
	sleep := lookTarget(t, "sleep")

	_, err := startScoped("sbx_test", func() *exec.Cmd {
		return exec.Command(launcher, "--scope", "--", sleep, "30")
	}, testCHLog(t))
	if err == nil || !strings.Contains(err.Error(), "systemd could not create the VM scope in 4 attempts") ||
		!strings.Contains(err.Error(), "Message recipient disconnected") {
		t.Fatalf("want a bounded failure naming systemd's reason, got %v", err)
	}
	if n := runs(t, count); n != len(scopeLaunchBackoff)+1 {
		t.Fatalf("want %d launches, got %d", len(scopeLaunchBackoff)+1, n)
	}
}

// CH that dies on its own after the exec (a bad snapshot, a busy socket) is not
// a scope refusal: relaunching it would repeat a real failure, so it goes back to
// the caller's readiness wait, as before this change.
func TestStartScopedLeavesCHsOwnExitToTheCaller(t *testing.T) {
	launcher, count := fakeScopeLauncher(t, 0)
	fastScopeBackoff(t)
	falseBin := lookTarget(t, "false")

	cmd, err := startScoped("sbx_test", func() *exec.Cmd {
		return exec.Command(launcher, "--scope", "--", falseBin)
	}, testCHLog(t))
	if err != nil {
		t.Fatalf("CH's own exit must not be reported as a scope failure, got %v", err)
	}
	if werr := cmd.Wait(); werr == nil {
		t.Fatal("the caller must still see CH's own non-zero exit")
	}
	if n := runs(t, count); n != 1 {
		t.Fatalf("CH's own exit must not relaunch, got %d launches", n)
	}
}

func TestStartScopedDirectLaunchIsNotConfirmed(t *testing.T) {
	sleep := lookTarget(t, "sleep")
	start := time.Now()
	cmd, err := startScoped("sbx_test", func() *exec.Cmd { return exec.Command(sleep, "30") }, testCHLog(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })
	if time.Since(start) > time.Second {
		t.Fatal("a launch without a scope has nothing to confirm and must return at once")
	}
}

func TestScopeTarget(t *testing.T) {
	if got := scopeTarget([]string{"systemd-run", "--scope", "--unit=x", "--", chBinary, "--api-socket", "a"}); got != chBinary {
		t.Fatalf("want %s, got %q", chBinary, got)
	}
	if got := scopeTarget([]string{chBinary, "--api-socket", "a"}); got != "" {
		t.Fatalf("a direct launch has no scope target, got %q", got)
	}
}

func TestProcStatComm(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("reads /proc")
	}
	state, comm, ok := procStatComm(os.Getpid())
	if !ok || state == 0 || comm == "" {
		t.Fatalf("own /proc/<pid>/stat must parse, got %q %q %v", state, comm, ok)
	}
	if _, _, ok := procStatComm(1 << 30); ok {
		t.Fatal("a missing pid must not parse")
	}
}
