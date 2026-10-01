package main

import (
	"errors"
	"log"
	"os"
	"path/filepath"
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
// when the pid does, which for a wedged process means at reboot.
//
// Callers treat errProcWedged as "not a live process": the process is inside
// its own exit and runs no vCPU, so it can serve no guest and hold no address a
// guest could still use.
var errProcWedged = errors.New("process did not answer a /proc read: it is wedged in uninterruptible sleep")

// A var only so tests need not wait it out.
var procReadTimeout = 2 * time.Second

// Injected so tests can stand in a read that never returns.
var (
	procReadFile = os.ReadFile
	procExists   = func(pid string) bool { _, err := os.Stat(filepath.Join("/proc", pid)); return err == nil }
)

var wedgedPIDs sync.Map // pid string -> time.Time the read first missed its deadline

func procCmdline(pid string) ([]byte, error) {
	if _, wedged := wedgedPIDs.Load(pid); wedged {
		if procExists(pid) {
			return nil, errProcWedged
		}
		wedgedPIDs.Delete(pid)
		return nil, os.ErrNotExist
	}
	// Captured here, on the caller's goroutine: an abandoned reader must not load
	// a package variable after a test (or anyone) reassigns it.
	read := procReadFile
	path := filepath.Join("/proc", pid, "cmdline")
	type result struct {
		b   []byte
		err error
	}
	// Buffered, so the reader can still publish and exit if the kernel ever
	// lets go of it.
	done := make(chan result, 1)
	go func() {
		b, err := read(path)
		done <- result{b, err}
	}()
	timer := time.NewTimer(procReadTimeout)
	defer timer.Stop()
	select {
	case r := <-done:
		return r.b, r.err
	case <-timer.C:
		if _, seen := wedgedPIDs.LoadOrStore(pid, time.Now()); !seen {
			log.Printf("[host-agent] WEDGED PROCESS pid=%s comm=%q: /proc/%s/cmdline did not answer in %s — "+
				"a task holds its mmap_lock in uninterruptible sleep. Treating it as not live and skipping it from now on; "+
				"it leaves only at reboot (host-diagnostics prints its kernel stack under uninterruptible_tasks).",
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
// full path, such as scanCHProcsWith. Anything that is not a /proc/<pid>/cmdline
// path is read directly.
func procReadFileBounded(path string) ([]byte, error) {
	dir, file := filepath.Split(path)
	parent, pid := filepath.Split(strings.TrimSuffix(dir, "/"))
	if file != "cmdline" || filepath.Clean(parent) != "/proc" {
		return os.ReadFile(path)
	}
	return procCmdline(pid)
}
