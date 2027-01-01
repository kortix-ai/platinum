package main

import (
	"errors"
	"log"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

// procCmdline reads /proc/<pid>/cmdline under a deadline.
//
// The kernel serves that file under the target's mmap_lock, and a process can
// hold its own mmap_lock for good. On 2026-09-24 51.158.248.122 had one: a
// cloud-hypervisor restored with memory_restore_mode=ondemand was killed while
// its guest was waiting on userfaultfd pages, and the process deadlocked in its
// own exit. The kernel's hung-task report named every thread: all of them in
// exit_mm waiting for mmap_lock to read, uffd-handler in userfaultfd_release
// waiting for it to write. Every reader of that process's cmdline then blocked
// with them: the stop/delete teardown scan, IP reservation, and through them
// the heartbeat. The host was "lost" from 15:41 to 20:01 with 104 sandboxes on
// it, and an agent restart froze again two minutes later. Only a reboot clears
// such a process.
//
// The read runs on its own goroutine. On timeout that goroutine, and the OS
// thread under it, is abandoned in the kernel; the pid is remembered so later
// scans skip it at once instead of parking one more thread each. The entry goes
// when the pid does, which for a wedged process means at reboot, or when the read
// comes back after all: the process was only slow.
//
// errProcWedged says nothing about a VM. Whose hypervisor such a process is, its
// cgroup still tells (chOf).
var errProcWedged = errors.New("process did not answer a /proc read: it is wedged in uninterruptible sleep")

// A var only so tests need not wait it out.
var procReadTimeout = 2 * time.Second

// Injected so tests can stand in a read that never returns.
var (
	procReadFile = os.ReadFile
	procExists   = func(pid string) bool { _, err := os.Stat(filepath.Join(chProcRoot, pid)); return err == nil }
)

var wedgedPIDs sync.Map // pid string -> time.Time the read first missed its deadline

// errProcExiting: /proc/<pid>/stat says the process is a zombie, dead, or its
// main thread has started exiting (PF_EXITING). Its cmdline is not read at all.
// Other threads of it can still be running.
var errProcExiting = errors.New("process is exiting (per /proc/<pid>/stat); its cmdline is not read")

// pfExiting is PF_EXITING from include/linux/sched.h: set by exit_signals()
// before exit_mm(), and visible in field 9 (flags) of /proc/<pid>/stat.
const pfExiting = 0x4

// procStatusOf reads /proc/<pid>/stat and returns the state letter and the
// flags word of the thread-group leader. The kernel builds that file from the
// task struct without taking mmap_lock, so it answers even for a process
// wedged in its own exit. ok is false when the file is unreadable or
// malformed.
//
// A var only so tests can describe a process that is not really there.
var procStatusOf = func(pid string) (state byte, flags uint64, ok bool) {
	b, err := os.ReadFile(filepath.Join(chProcRoot, pid, "stat"))
	if err != nil {
		return 0, 0, false
	}
	return parseProcStat(string(b))
}

// parseProcStat parses state (field 3) and flags (field 9) out of a
// /proc/<pid>/stat line. comm (field 2) can hold spaces and parentheses, so
// fields are counted from the LAST ')'.
func parseProcStat(line string) (state byte, flags uint64, ok bool) {
	i := strings.LastIndexByte(line, ')')
	if i < 0 {
		return 0, 0, false
	}
	f := strings.Fields(line[i+1:])
	// f[0]=state f[1]=ppid f[2]=pgrp f[3]=session f[4]=tty_nr f[5]=tpgid f[6]=flags
	if len(f) < 7 || len(f[0]) != 1 {
		return 0, 0, false
	}
	fl, err := strconv.ParseUint(f[6], 10, 64)
	if err != nil {
		return 0, 0, false
	}
	return f[0][0], fl, true
}

// procExiting reports whether /proc/<pid>/stat shows a process that is
// already on its way out: zombie (Z), dead (X/x), or PF_EXITING set on its main
// thread. Unreadable stat reports false, so the caller falls through to the
// bounded read.
func procExiting(pid string) bool {
	state, flags, ok := procStatusOf(pid)
	return ok && statExiting(state, flags)
}

func statExiting(state byte, flags uint64) bool {
	return state == 'Z' || state == 'X' || state == 'x' || flags&pfExiting != 0
}

// procExitCode is exit_code (field 52) of a /proc/<pid>/stat line, 0 when it cannot
// be read: what the process will leave with once it has been ended.
func procExitCode(line string) int {
	f := strings.Fields(line[strings.LastIndexByte(line, ')')+1:])
	if len(f) < 50 {
		return 0
	}
	code, _ := strconv.Atoi(f[49])
	return code
}

// One read per pid at a time. Without this, every scan that reaches a wedged
// pid before the first read's deadline parks its own thread on it, and a host
// with several scanners (orphan sweep, IP reservation, teardown, heartbeat)
// collects a handful of host-agent threads in __access_remote_vm per wedged
// process, which is what the 2026-10-19 diagnostics showed.
type cmdlineRead struct {
	done chan struct{}
	b    []byte
	err  error
}

var (
	cmdlineInflightMu sync.Mutex
	cmdlineInflight   = map[string]*cmdlineRead{}
)

func procCmdline(pid string) ([]byte, error) {
	if _, wedged := wedgedPIDs.Load(pid); wedged {
		if procExists(pid) {
			return nil, errProcWedged
		}
		wedgedPIDs.Delete(pid)
		return nil, os.ErrNotExist
	}
	// The incident process had every thread in exit_mm: its main thread had
	// PF_EXITING set long before anything blocked on its mmap_lock. Asking stat
	// first means such a process is never read at all, not read and abandoned.
	if procExiting(pid) {
		return nil, errProcExiting
	}
	cmdlineInflightMu.Lock()
	r, joined := cmdlineInflight[pid]
	if !joined {
		r = &cmdlineRead{done: make(chan struct{})}
		cmdlineInflight[pid] = r
		// Captured here, on the caller's goroutine: an abandoned reader must not
		// load a package variable after a test (or anyone) reassigns it.
		read := procReadFile
		path := filepath.Join("/proc", pid, "cmdline")
		go func() {
			b, err := read(path)
			cmdlineInflightMu.Lock()
			r.b, r.err = b, err
			delete(cmdlineInflight, pid)
			wedgedPIDs.Delete(pid)
			cmdlineInflightMu.Unlock()
			close(r.done)
		}()
	}
	cmdlineInflightMu.Unlock()
	timer := time.NewTimer(procReadTimeout)
	defer timer.Stop()
	select {
	case <-r.done:
		return r.b, r.err
	case <-timer.C:
		cmdlineInflightMu.Lock()
		defer cmdlineInflightMu.Unlock()
		if cmdlineInflight[pid] != r {
			return r.b, r.err // it came back at this very moment
		}
		if _, seen := wedgedPIDs.LoadOrStore(pid, time.Now()); !seen {
			log.Printf("[host-agent] WEDGED PROCESS pid=%s comm=%q: /proc/%s/cmdline did not answer in %s — "+
				"a task holds its mmap_lock in uninterruptible sleep. Not asking again until that read comes back; "+
				"one that never does leaves only at reboot (host-diagnostics prints its kernel stack under uninterruptible_tasks).",
				pid, procComm(pid), pid, procReadTimeout)
		}
		return nil, errProcWedged
	}
}

// procComm reads /proc/<pid>/comm, which the kernel serves from the task struct
// without mmap_lock, so it answers even for a wedged process.
func procComm(pid string) string {
	b, err := os.ReadFile(filepath.Join("/proc", pid, "comm"))
	if err != nil {
		return "?"
	}
	return strings.TrimSpace(string(b))
}

// procReadFileBounded is procCmdline for code that takes a readFile func and a
// full path. Anything that is not a /proc/<pid>/cmdline
// path is read directly.
func procReadFileBounded(path string) ([]byte, error) {
	dir, file := filepath.Split(path)
	parent, pid := filepath.Split(strings.TrimSuffix(dir, "/"))
	if file != "cmdline" || filepath.Clean(parent) != "/proc" {
		return procReadFile(path)
	}
	return procCmdline(pid)
}

// procCommAt reads the comm of pid under procRoot. ok is false when it cannot
// be read, which a caller must treat as "unknown", never as "not a match".
func procCommAt(procRoot, pid string) (comm string, ok bool) {
	b, err := os.ReadFile(filepath.Join(procRoot, pid, "comm"))
	if err != nil {
		return "", false
	}
	return strings.TrimRight(string(b), "\n"), true
}

// taskCommLen is TASK_COMM_LEN-1: the kernel keeps the first 15 bytes of the
// executable's basename as a task's comm.
const taskCommLen = 15

func truncComm(name string) string {
	if len(name) > taskCommLen {
		return name[:taskCommLen]
	}
	return name
}

// commMayBeCH reports whether a process with this comm can pass isCHArgv0.
// execve sets comm to the basename of the file it ran, and launchCH runs
// chBinary directly (systemd-run execs it in turn), so a hypervisor's comm is
// the truncated basename of chBinary or of "cloud-hypervisor" ("cloud-hyperviso"
// on every host). The CH scans use it to skip every other process WITHOUT
// reading its cmdline: comm is served from the task struct, cmdline from the
// target's memory under its mmap_lock.
func commMayBeCH(comm string) bool {
	return comm == truncComm("cloud-hypervisor") || comm == truncComm(filepath.Base(chBinary))
}

// procMayBeCH is commMayBeCH for a pid under procRoot. An unreadable comm
// answers true, so the caller still decides from the (bounded) cmdline read.
func procMayBeCH(procRoot, pid string) bool {
	comm, ok := procCommAt(procRoot, pid)
	return !ok || commMayBeCH(comm)
}
