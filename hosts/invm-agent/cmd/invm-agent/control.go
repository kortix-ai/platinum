package main

// The agent's control path under a write storm (prod 2026-11-04 19:06, main2:
// a burst stalled the guest's disk and the agent's exec stalled with it).
//
//   - Its own pages stay in memory (lockAgentMemory), so the code that
//     answers the host never has to be read back from a disk that is stalled.
//     Only the mappings present at start (the binary, the runtime); later heap
//     stays unlocked so the runtime can still give memory back.
//   - What it starts for the user is not control: an exec's, a process's and
//     a terminal's child starts in the pt-work cgroup the host's guard sets up
//     (host-agent pt-guard.sh), so its I/O and memory, page cache included,
//     are accounted, and slowed, there and never in the agent's group. See
//     startWork.
//   - It is the last process the kernel's OOM killer takes, and what it
//     starts for the user is not protected with it. See agentOOMScoreAdj.

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"

	"golang.org/x/sys/unix"
)

// ptWorkDir is the guard's cgroup for the user's work. A variable so a test
// can point it at a directory of its own.
var ptWorkDir = "/sys/fs/cgroup/pt-work"

// startAgentMemoryLock overlaps startup page faults with guest preparation.
// The returned barrier must run before readiness or accepting any request; it
// keeps the control-page residency guarantee without serializing the two jobs.
// MCL_CURRENT is still used, never MCL_FUTURE: later heap remains reclaimable.
func startAgentMemoryLock(lock func()) func() {
	done := make(chan struct{})
	go func() {
		lock()
		close(done)
	}()
	return func() { <-done }
}

// lockAgentMemory locks the agent's current mappings. Best-effort.
func lockAgentMemory() {
	if err := lockMemory(unix.Mlockall, lockOwnFile); err != nil {
		log.Printf("[invm-agent] mlockall: %v (the agent's pages stay evictable)", err)
	}
}

// lockMemory reads the program's own file in and locks it, and locks each other
// page mapped now once it is used. Only the file's pages could have to be read
// back from the disk; and of the rest, the Go runtime maps 64 MB it leaves
// almost empty (its heap index, crypto's scratch space), which a plain
// mlockall fills with zeros and holds. That was half the agent's memory.
//
// MCL_ONFAULT is Linux 4.4's. Refused, or with the file not locked, everything
// is locked the plain way: more memory, never less protection.
//
// hosts/pt-ka/mlock_linux.go is this for the keepalive.
func lockMemory(mlockall func(int) error, file func() error) error {
	if mlockall(unix.MCL_CURRENT|unix.MCL_ONFAULT) == nil && file() == nil {
		return nil
	}
	return mlockall(unix.MCL_CURRENT)
}

func lockOwnFile() error {
	f, err := os.Open("/proc/self/maps")
	if err != nil {
		return err
	}
	defer f.Close()
	exe, err := os.Readlink("/proc/self/exe")
	if err != nil {
		return err
	}
	ranges, err := fileRanges(f, exe)
	if err != nil {
		return err
	}
	for _, r := range ranges {
		if _, _, e := unix.Syscall(unix.SYS_MLOCK, r[0], r[1]-r[0], 0); e != 0 {
			return e
		}
	}
	return nil
}

// fileRanges is the [start, end) of each readable mapping of path in a
// /proc/<pid>/maps. Only of path: the agent maps the kernel's module indexes
// while this runs (modprobe.go), and does not need them to answer.
func fileRanges(maps io.Reader, path string) ([][2]uintptr, error) {
	var out [][2]uintptr
	s := bufio.NewScanner(maps)
	for s.Scan() {
		// start-end perms offset dev inode path
		f := strings.Fields(s.Text())
		if len(f) < 6 || f[1][0] != 'r' || strings.Join(f[5:], " ") != path {
			continue
		}
		from, to, _ := strings.Cut(f[0], "-")
		start, e1 := strconv.ParseUint(from, 16, 64)
		end, e2 := strconv.ParseUint(to, 16, 64)
		if e1 != nil || e2 != nil || end <= start {
			return nil, fmt.Errorf("maps line %q", s.Text())
		}
		out = append(out, [2]uintptr{uintptr(start), uintptr(end)})
	}
	if s.Err() == nil && len(out) == 0 {
		return nil, errors.New("no mapping of " + path)
	}
	return out, s.Err()
}

// toWorkCgroup moves pid into pt-work when the guard made it. Best-effort.
func toWorkCgroup(pid int) {
	if pid <= 0 {
		return
	}
	f, err := os.OpenFile(ptWorkDir+"/cgroup.procs", os.O_WRONLY, 0)
	if err != nil {
		return
	}
	_, _ = f.WriteString(strconv.Itoa(pid))
	_ = f.Close()
}

// startWork starts cmd, which runs the user's work, with start (cmd.Start, or
// a pty's start that calls it):
//
//   - in pt-work from its first instruction (clone3 with CLONE_INTO_CGROUP),
//     so everything it forks is charged there too. A move after the start
//     was too late for what a command forks at once: of 30
//     `sh -c 'cat /proc/self/cgroup'` on a 1-vCPU Dev guest, 29 cats ran in
//     pt-control (2026-12-11). A join's `cat` then wrote its page cache under
//     the control path's memory.min, the guest ran out of memory, and the
//     kernel killed the agent mid-exec;
//   - with oom_score_adj 0, not the agent's (oomStartBegin).
//
// A start refused with the cgroup (a kernel without clone3, a pt-work it may
// not enter) is made again the old way, from a copy of cmd taken before the
// first try (an exec.Cmd starts once, and a pty's start fills in the stdio
// left nil): moved right after, and the guard's sweep catches what that
// misses. A failed start ran nothing (os/exec waits for the execve), so the
// second one is safe. The command that started is returned: use it, not cmd.
func startWork(cmd *exec.Cmd, start func(*exec.Cmd) error) (*exec.Cmd, error) {
	release := oomStartBegin()
	defer release()
	// A command that failed its PATH lookup, or one with a context to cancel
	// it, is never copied: either would not be the same command again.
	if cmd.Err == nil && cmd.Cancel == nil {
		if fd, err := unix.Open(ptWorkDir, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC, 0); err == nil {
			again := &exec.Cmd{Path: cmd.Path, Args: cmd.Args, Env: cmd.Env, Dir: cmd.Dir,
				Stdin: cmd.Stdin, Stdout: cmd.Stdout, Stderr: cmd.Stderr, ExtraFiles: cmd.ExtraFiles,
				SysProcAttr: cmd.SysProcAttr, WaitDelay: cmd.WaitDelay}
			attr := syscall.SysProcAttr{}
			if cmd.SysProcAttr != nil {
				attr = *cmd.SysProcAttr
			}
			attr.UseCgroupFD, attr.CgroupFD = true, fd
			cmd.SysProcAttr = &attr
			err = start(cmd)
			_ = unix.Close(fd)
			if err == nil {
				return cmd, nil
			}
			cmd = again
			if workStartFallbacks.Add(1) == 1 {
				log.Printf("[invm-agent] a start in %s was refused (%v); starting it, and any refused later, the old way (moved after the start)", ptWorkDir, err)
			}
		}
	}
	if err := start(cmd); err != nil {
		return cmd, err
	}
	toWorkCgroup(cmd.Process.Pid)
	return cmd, nil
}

// workStartFallbacks counts the starts made again without the cgroup.
var workStartFallbacks atomic.Int64

// agentOOMScoreAdj is the agent's oom_score_adj. A guest out of memory kills
// the process the kernel ranks highest, and the agent, its ~80 MB mlocked,
// ranked first: 765 on a 512 MB Dev guest, ahead of pt-ka (714) and of every
// command. A 128 MiB file join there killed it in 1 of 6 tries, and the exec
// it was answering lost its reply (exec_transport, Dev 2026-12-11). At -999
// every process at 0 goes first, so a command that takes too much is killed
// itself (exit 137) and the agent answers. Not -1000: with nothing else left
// to kill, the kernel panics ("System is deadlocked on memory") where at -999
// it still takes the agent, which pt-init starts again.
//
// A child copies its parent's oom_score_adj when it is forked, so the agent is
// at 0 while one of its starts of user work is in flight and back at
// agentOOMScoreAdj once none is: each such child, and everything it forks,
// starts at 0. Setting the child's own value after the start would come too
// late for what it forks at once (see startWork). The agent's own helpers
// (sync, ip, ssh-keygen) keep its protection.
//
// So the agent is unprotected, as every agent before this one always was, for
// the length of each start: the fork and the child's execve, about a
// millisecond, longer when the execve waits (a binary on a stalled disk or
// FUSE mount), and for as long as starts overlap. A trampoline that raised
// its own value before exec'ing the command would close that window, at the
// cost of a second execve, ~2.4 ms of a Go binary's start, on every exec.
const agentOOMScoreAdj = -999

// oomScoreAdjPath is the agent's own oom_score_adj (a variable for tests).
var oomScoreAdjPath = "/proc/self/oom_score_adj"

var agentOOM struct {
	mu       sync.Mutex
	on       bool // the agent runs at agentOOMScoreAdj between starts
	starting int  // starts of user work in flight
}

func setOOMScoreAdj(v int) error {
	return os.WriteFile(oomScoreAdjPath, []byte(strconv.Itoa(v)), 0o644)
}

// protectAgentFromOOM puts the agent at agentOOMScoreAdj. Best-effort: an
// agent that may not lower it (not root) runs at what it inherited, as before.
func protectAgentFromOOM() {
	agentOOM.mu.Lock()
	defer agentOOM.mu.Unlock()
	if agentOOM.starting > 0 {
		// A start is in flight at 0; the last one's release sets it.
		agentOOM.on = true
		return
	}
	if err := setOOMScoreAdj(agentOOMScoreAdj); err != nil {
		log.Printf("[invm-agent] oom_score_adj %d: %v (the agent keeps the one it inherited)", agentOOMScoreAdj, err)
		return
	}
	agentOOM.on = true
}

// oomStartBegin puts the agent at 0 for a start of user work, until the
// returned release (idempotent) runs after that start returns.
func oomStartBegin() (release func()) {
	agentOOM.mu.Lock()
	agentOOM.starting++
	if agentOOM.on && agentOOM.starting == 1 {
		if err := setOOMScoreAdj(0); err != nil {
			log.Printf("[invm-agent] oom_score_adj 0 for a start: %v", err)
		}
	}
	agentOOM.mu.Unlock()
	var once sync.Once
	return func() {
		once.Do(func() {
			agentOOM.mu.Lock()
			agentOOM.starting--
			if agentOOM.on && agentOOM.starting == 0 {
				if err := setOOMScoreAdj(agentOOMScoreAdj); err != nil {
					log.Printf("[invm-agent] oom_score_adj %d after a start: %v", agentOOMScoreAdj, err)
				}
			}
			agentOOM.mu.Unlock()
		})
	}
}

// oomBeforeExecve puts the agent back at 0 before it execve's another image
// (an agent upgrade, possibly to one that neither protects itself nor resets
// what it starts): that image sets its own. The returned func restores the
// protection when the execve failed and this image runs on.
func oomBeforeExecve() (failed func()) {
	agentOOM.mu.Lock()
	on := agentOOM.on
	if on {
		_ = setOOMScoreAdj(0)
		agentOOM.on = false
	}
	agentOOM.mu.Unlock()
	return func() {
		if on {
			protectAgentFromOOM()
		}
	}
}
