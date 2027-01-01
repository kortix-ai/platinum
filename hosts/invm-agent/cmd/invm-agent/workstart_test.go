package main

import (
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/creack/pty"
	"golang.org/x/sys/unix"
)

// testWorkCgroup points ptWorkDir at a fresh cgroup of its own, or skips: it
// takes root and a writable cgroup v2 root.
func testWorkCgroup(t *testing.T) string {
	t.Helper()
	if os.Geteuid() != 0 {
		t.Skip("needs root: the test makes a cgroup")
	}
	if _, err := os.Stat("/sys/fs/cgroup/cgroup.controllers"); err != nil {
		t.Skip("no cgroup v2 here")
	}
	name := fmt.Sprintf("invm-agent-test-%d", os.Getpid())
	dir := filepath.Join("/sys/fs/cgroup", name)
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Skipf("cannot make a cgroup: %v", err)
	}
	prev := ptWorkDir
	ptWorkDir = dir
	t.Cleanup(func() {
		ptWorkDir = prev
		for i := 0; i < 50; i++ {
			if os.Remove(dir) == nil {
				return
			}
			time.Sleep(20 * time.Millisecond)
		}
		t.Errorf("test cgroup %s left behind", dir)
	})
	return "0::/" + name
}

// onOneCPU runs f on a thread pinned to one CPU, which every child it starts
// inherits: the agent's 1-vCPU guest, where a child runs, and forks, before
// the agent's next line (29 of 30 grandchildren on Dev, 2026-12-11).
func onOneCPU(t *testing.T, f func()) {
	t.Helper()
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	var was, one unix.CPUSet
	if err := unix.SchedGetaffinity(0, &was); err != nil {
		t.Skipf("affinity: %v", err)
	}
	for c := 0; c < 1024; c++ {
		if was.IsSet(c) {
			one.Set(c)
			break
		}
	}
	if err := unix.SchedSetaffinity(0, &one); err != nil {
		t.Skipf("affinity: %v", err)
	}
	defer func() { _ = unix.SchedSetaffinity(0, &was) }()
	f()
}

// What a command forks at once runs in pt-work, not in the agent's group: a
// join's `cat` charged its page cache to pt-control, under the control path's
// memory.min, and the guest ran out of memory (Dev 2026-12-11).
func TestExecGrandchildrenRunInTheWorkCgroup(t *testing.T) {
	want := testWorkCgroup(t)
	onOneCPU(t, func() {
		for i := 0; i < 20; i++ {
			fell := workStartFallbacks.Load()
			r := doExec([]string{"sh", "-c", "cat /proc/self/cgroup"}, 10000)
			if !r.OK || r.ExitCode != 0 {
				t.Fatalf("exec: %+v", r)
			}
			if workStartFallbacks.Load() != fell {
				// A cgroup root with controllers on and processes in it (a
				// privileged container) refuses the start with EBUSY.
				t.Skip("this host's kernel refused a start into the test cgroup")
			}
			if got := strings.TrimSpace(r.Stdout); got != want {
				t.Fatalf("run %d: the command's child ran in %q, want %q", i, got, want)
			}
		}
	})
}

// A start the kernel refuses with the cgroup (here a directory that is not
// one) is made again without it, a pty's included: its stdio, filled in by
// the first try, is put back first.
func TestStartWorkFallsBackWhenTheCgroupIsRefused(t *testing.T) {
	prev := ptWorkDir
	ptWorkDir = t.TempDir()
	t.Cleanup(func() { ptWorkDir = prev })

	// The first try names the cgroup; the kernel refuses it (not a cgroup);
	// the second, a fresh command, does not.
	var tries []bool
	c, err := startWork(exec.Command("true"), func(c *exec.Cmd) error {
		tries = append(tries, c.SysProcAttr != nil && c.SysProcAttr.UseCgroupFD)
		return c.Start()
	})
	if err != nil {
		t.Fatalf("start: %v", err)
	}
	if err := c.Wait(); err != nil || fmt.Sprint(tries) != "[true false]" {
		t.Fatalf("tries with the cgroup %v (want [true false]), wait %v", tries, err)
	}
	if r := doExec([]string{"sh", "-c", "echo hi"}, 10000); !r.OK || r.ExitCode != 0 || r.Stdout != "hi\n" {
		t.Fatalf("exec: %+v", r)
	}
	if r := doExec([]string{"/nonexistent/x"}, 10000); r.OK || r.ExitCode != 127 {
		t.Fatalf("a missing command: %+v, want ok false and 127", r)
	}

	var ptmx *os.File
	cmd, err := startWork(exec.Command("sh", "-c", "echo tty"), func(c *exec.Cmd) (err error) { ptmx, err = pty.Start(c); return err })
	if err != nil {
		t.Fatalf("pty start: %v", err)
	}
	defer ptmx.Close()
	done := make(chan string, 1)
	go func() { b, _ := io.ReadAll(ptmx); done <- string(b) }()
	if err := cmd.Wait(); err != nil {
		t.Fatalf("pty command: %v", err)
	}
	select {
	case out := <-done:
		if !strings.Contains(out, "tty") {
			t.Fatalf("pty output %q", out)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no pty output")
	}
}

// The agent is at agentOOMScoreAdj except while a start of user work is in
// flight, when it is at 0 (so the child forked then is); overlapping starts
// keep it at 0 until the last ends; before an execve it is put back at 0 for
// good, and a failed execve protects it again.
func TestAgentOOMProtectionIsDroppedOnlyForStarts(t *testing.T) {
	f := filepath.Join(t.TempDir(), "oom_score_adj")
	prev := oomScoreAdjPath
	oomScoreAdjPath = f
	t.Cleanup(func() {
		oomScoreAdjPath = prev
		agentOOM.mu.Lock()
		agentOOM.on, agentOOM.starting = false, 0
		agentOOM.mu.Unlock()
	})
	adj := func() string { b, _ := os.ReadFile(f); return string(b) }

	release := oomStartBegin()
	if _, err := os.Stat(f); err == nil {
		t.Fatalf("an unprotected agent wrote %q for a start", adj())
	}
	release()
	protectAgentFromOOM()
	if adj() != "-999" {
		t.Fatalf("protected: %q", adj())
	}
	r1 := oomStartBegin()
	if adj() != "0" {
		t.Fatalf("during a start: %q", adj())
	}
	r2 := oomStartBegin()
	r1()
	r1() // idempotent
	if adj() != "0" {
		t.Fatalf("one of two starts ended: %q", adj())
	}
	r2()
	if adj() != "-999" {
		t.Fatalf("after the starts: %q", adj())
	}
	failed := oomBeforeExecve()
	if adj() != "0" {
		t.Fatalf("before an execve: %q", adj())
	}
	oomStartBegin()()
	if adj() != "0" {
		t.Fatalf("a start after the execve began: %q", adj())
	}
	failed()
	if adj() != "-999" {
		t.Fatalf("after a failed execve: %q", adj())
	}
}

// A protected agent's commands, and what they fork, start at 0: a command
// that takes too much memory is the OOM killer's pick, not the agent.
func TestCommandsOfAProtectedAgentStartAtZero(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("needs root: lowering oom_score_adj takes CAP_SYS_RESOURCE")
	}
	was, err := os.ReadFile("/proc/self/oom_score_adj")
	if err != nil {
		t.Skip(err)
	}
	t.Cleanup(func() {
		agentOOM.mu.Lock()
		agentOOM.on, agentOOM.starting = false, 0
		agentOOM.mu.Unlock()
		_ = os.WriteFile("/proc/self/oom_score_adj", was, 0)
	})
	protectAgentFromOOM()
	self, _ := os.ReadFile("/proc/self/oom_score_adj")
	if strings.TrimSpace(string(self)) != "-999" {
		t.Fatalf("the agent is at %q", self)
	}
	onOneCPU(t, func() {
		r := doExec([]string{"sh", "-c", "cat /proc/self/oom_score_adj; sh -c 'cat /proc/self/oom_score_adj'"}, 10000)
		if !r.OK || r.Stdout != "0\n0\n" {
			t.Fatalf("the command and its child at %q, want 0 and 0 (%+v)", r.Stdout, r)
		}
	})
	self, _ = os.ReadFile("/proc/self/oom_score_adj")
	if strings.TrimSpace(string(self)) != "-999" {
		t.Fatalf("after the exec the agent is at %q", self)
	}
}
