package main

import (
	"bytes"
	"log"
	"os"
	"os/exec"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

// A hypervisor deadlocked in its own exit (exit_mm vs userfaultfd_release vs
// KVM async-PF, prod 2026-10-16: 8 such VMs, 24-82 h old) is SIGKILLed and never
// reaped. D state cannot be made in a unit test, so these tests inject at the
// smallest seam, the reap itself (chProcessWait), around a real process group.

// startProcessGroup runs `sleep 300` as its own process group leader, the way
// the agent launches a hypervisor, so killCHAndWait's -pid signals land.
func startProcessGroup(t *testing.T) *exec.Cmd {
	t.Helper()
	cmd := exec.Command("sleep", "300")
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		t.Skipf("cannot start sleep: %v", err)
	}
	return cmd
}

func withReapTimings(t *testing.T, grace, reap time.Duration, wait func(*os.Process)) {
	t.Helper()
	oldGrace, oldReap, oldWait := chTermGrace, chReapTimeout, chProcessWait
	chTermGrace, chReapTimeout, chProcessWait = grace, reap, wait
	t.Cleanup(func() { chTermGrace, chReapTimeout, chProcessWait = oldGrace, oldReap, oldWait })
}

// runBounded fails the test instead of hanging it when f never returns: the old
// code's `<-done` would park here forever, which is the bug.
func runBounded(t *testing.T, limit time.Duration, f func() ([]int, error)) []int {
	t.Helper()
	out := make(chan []int, 1)
	go func() {
		survivors, err := f()
		if err != nil {
			t.Errorf("the VM may still run: %v", err)
		}
		out <- survivors
	}()
	select {
	case s := <-out:
		return s
	case <-time.After(limit):
		t.Fatalf("killCHAndWait did not return within %s: a reap that never comes parks the caller (and the lifecycle fence it holds) forever", limit)
		return nil
	}
}

func TestKillCHAndWaitGivesUpOnAReapThatNeverComesAndReportsASurvivor(t *testing.T) {
	cmd := startProcessGroup(t)
	release := make(chan struct{})
	// The process does die from the SIGKILL; it is the REAP that never returns,
	// exactly as for a task stuck in exit_mm.
	withReapTimings(t, 50*time.Millisecond, 200*time.Millisecond, func(*os.Process) { <-release })
	t.Cleanup(func() { close(release); _, _ = cmd.Process.Wait() })

	start := time.Now()
	survivors := runBounded(t, 5*time.Second, func() ([]int, error) { return killCHAndWait(cmd, t.TempDir()) })
	if len(survivors) != 1 || survivors[0] != cmd.Process.Pid {
		t.Fatalf("survivors = %v, want [%d]: a hypervisor that was never reaped still holds its TAP, address and disk", survivors, cmd.Process.Pid)
	}
	if took := time.Since(start); took < 250*time.Millisecond {
		t.Fatalf("returned after %s, before the grace (50 ms) plus the reap timeout (200 ms) elapsed", took)
	}
}

func TestKillCHAndWaitReportsNoSurvivorWhenTheReapLands(t *testing.T) {
	cmd := startProcessGroup(t)
	withReapTimings(t, 2*time.Second, 5*time.Second, func(p *os.Process) { _, _ = p.Wait() })

	survivors := runBounded(t, 5*time.Second, func() ([]int, error) { return killCHAndWait(cmd, t.TempDir()) })
	if len(survivors) != 0 {
		t.Fatalf("survivors = %v for a process that exited on SIGTERM and was reaped", survivors)
	}
}

// captureLog swaps the standard logger's output for the test's duration.
type lockedBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (l *lockedBuffer) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}
func (l *lockedBuffer) String() string { l.mu.Lock(); defer l.mu.Unlock(); return l.b.String() }

func captureReapLog(t *testing.T) *lockedBuffer {
	t.Helper()
	buf := &lockedBuffer{}
	prev := log.Writer()
	log.SetOutput(buf)
	t.Cleanup(func() { log.SetOutput(prev) })
	return buf
}

func TestStartWaitingForTheLifecycleFenceIsNeverSilent(t *testing.T) {
	const id = "sbx_fence_wait_test"
	buf := captureReapLog(t)
	old := snapLifecycleWaitLogEvery
	snapLifecycleWaitLogEvery = 40 * time.Millisecond
	t.Cleanup(func() { snapLifecycleWaitLogEvery = old })

	holder := getSnapStagingLock(id)
	holder.Lock() // a stop that holds the fence
	got := make(chan func(), 1)
	go func() { got <- lockSnapLifecycleLogged(id, "start") }()

	time.Sleep(150 * time.Millisecond)
	select {
	case <-got:
		t.Fatal("the start took a fence another holder still has")
	default:
	}
	out := buf.String()
	if !strings.Contains(out, id+": start waits for the snapshot lifecycle fence") {
		t.Fatalf("no log line when the start began waiting; log was:\n%s", out)
	}
	if !strings.Contains(out, "start STILL waiting for the snapshot lifecycle fence") {
		t.Fatalf("no periodic line while the start kept waiting; log was:\n%s", out)
	}

	holder.Unlock()
	select {
	case unlock := <-got:
		unlock()
	case <-time.After(2 * time.Second):
		t.Fatal("the start never took the fence after it was released")
	}
	if !strings.Contains(buf.String(), id+": start got the snapshot lifecycle fence after") {
		t.Fatalf("no line naming how long the start waited; log was:\n%s", buf.String())
	}
}

func TestStartTakesAFreeLifecycleFenceWithoutALogLine(t *testing.T) {
	const id = "sbx_fence_free_test"
	buf := captureReapLog(t)
	unlock := lockSnapLifecycleLogged(id, "start")
	unlock()
	if strings.Contains(buf.String(), id) {
		t.Fatalf("an uncontended fence logged: %s", buf.String())
	}
}
