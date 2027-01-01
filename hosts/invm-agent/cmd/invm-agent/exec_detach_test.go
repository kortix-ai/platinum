package main

// THE DOCUMENTED DETACH SURVIVES THE CALL (2026-11-16).
//
// docs/exec.md and docs/networking.md start a server for a preview URL with
//
//	setsid nohup cmd >/dev/null 2>&1 &
//
// inside one exec. The shell exits right after forking, and finish() killed
// the command's process group at once, before the forked child had exec'd
// setsid and left the group: on prod only 4-6 of 20 such servers survived
// (docs verification run). The other exec tests sleep after `setsid` to stay
// clear of that race; these do not, because callers do not.

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func readPid(t *testing.T, path string) int {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if b, err := os.ReadFile(path); err == nil {
			if pid, err := strconv.Atoi(strings.TrimSpace(string(b))); err == nil && pid > 1 {
				return pid
			}
		}
		time.Sleep(10 * time.Millisecond)
	}
	return 0
}

func alive(pid int) bool {
	if pid <= 1 {
		return false
	}
	b, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
	if err != nil {
		return false
	}
	i := strings.LastIndexByte(string(b), ')')
	return i > 0 && len(b) > i+2 && b[i+2] != 'Z' && b[i+2] != 'X'
}

func TestExec_DocumentedSetsidDetachSurvivesEveryTime(t *testing.T) {
	dir := t.TempDir()
	const n = 20
	pids := make([]int, 0, n)
	defer func() {
		for _, p := range pids {
			_ = syscall.Kill(p, syscall.SIGKILL) // only the PIDs this test wrote down
		}
	}()
	for i := 0; i < n; i++ {
		pidFile := filepath.Join(dir, "pid"+strconv.Itoa(i))
		// The docs' form, no sleep after it. The detached shell records its own
		// pid, then becomes the long-running server.
		r := doExec([]string{"sh", "-c",
			"setsid nohup sh -c 'echo $$ > " + pidFile + "; exec sleep 300' >/dev/null 2>&1 </dev/null &"}, 30000)
		if !r.OK || r.ExitCode != 0 {
			t.Fatalf("run %d: exec failed: %+v", i, r)
		}
		pid := readPid(t, pidFile)
		if pid == 0 {
			t.Fatalf("run %d: the detached process never started (killed before it wrote its pid)", i)
		}
		pids = append(pids, pid)
	}
	time.Sleep(200 * time.Millisecond)
	dead := 0
	for _, p := range pids {
		if !alive(p) {
			dead++
		}
	}
	if dead > 0 {
		t.Fatalf("%d of %d documented `setsid nohup … &` servers died with the call", dead, n)
	}
}

func TestExec_PlainBackgroundJobStillEndsWithTheCall(t *testing.T) {
	dir := t.TempDir()
	pidFile := filepath.Join(dir, "pid")
	t0 := time.Now()
	r := doExec([]string{"sh", "-c", "sleep 300 & echo $! > " + pidFile}, 30000)
	took := time.Since(t0)
	pid := readPid(t, pidFile)
	if pid == 0 {
		t.Fatal("the background job never wrote its pid")
	}
	defer func() { _ = syscall.Kill(pid, syscall.SIGKILL) }()
	if !r.OK {
		t.Fatalf("exec failed: %+v", r)
	}
	deadline := time.Now().Add(2 * time.Second)
	for alive(pid) && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if alive(pid) {
		t.Fatal("a plain `cmd &` outlived the call; the docs say it ends with it")
	}
	if took > detachGrace+outputDrainGrace+500*time.Millisecond {
		t.Fatalf("exec took %v with a plain background job", took)
	}
}

func TestWaitGroupDrain_EmptyGroupDoesNotWait(t *testing.T) {
	t0 := time.Now()
	// A group nobody is in (this test's own pid as pgid has no other members
	// besides possibly this process, which is the leader and excluded).
	waitGroupDrain(os.Getpid()+1_000_000, detachGrace)
	if d := time.Since(t0); d > 50*time.Millisecond {
		t.Fatalf("waitGroupDrain waited %v on an empty group", d)
	}
}
