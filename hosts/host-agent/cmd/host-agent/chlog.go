package main

import (
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

// chExitEvidence is flags.ch_exit_evidence from the last successful heartbeat.
// An older CP omits it, leaving the legacy completion unchanged.
var chExitEvidence atomic.Bool

// ch.log is the hypervisor's stdout+stderr: every launch site opens
// <jail>/ch.log O_APPEND and hands the fd straight to the process. That is
// where a VMM panic message lands before the abort, and the only place it
// lands; the jail is removed by the stop/delete that follows a death, so
// releaseDeadVM copies the tail into the journal and the alert first.
//
// The fd stays a plain file on purpose. A pipe would tie the hypervisor's
// stderr to this agent's lifetime: after an agent restart the re-adopted VMM
// would write into a closed pipe, and a failed write to stderr is itself a
// panic in the VMM.
const (
	chLogName      = "ch.log"
	chLogTailBytes = 4 << 10
	// chLogMaxBytes bounds one VM's log. The VMM logs on events only, so a
	// healthy one never gets near this; the cap exists so a guest provoking
	// warnings in a loop cannot fill the data disk.
	chLogMaxBytes = 8 << 20
	// chLogKeepHead is what a capped log is cut back to. The head is kept
	// rather than the tail: startup lines and the restore "prefault done"
	// marker that waitForUFFDPrefault looks for live there, and anything the
	// VMM writes after the cut (the lines that matter at a crash) appends
	// after it.
	chLogKeepHead     = 64 << 10
	chLogCapInterval  = 30 * time.Second
	chLogTruncateNote = "\n[host-agent] ch.log exceeded %d bytes; cut back to its first %d\n"
)

// capCHLog cuts the log at path back to keepHead bytes once it exceeds max.
// The VMM writes with O_APPEND, so its next write lands at the new end: the
// cut needs no coordination with the running process. Uses openRegularInJail
// so a symlink planted inside a CH-owned jail can never redirect truncation.
func capCHLog(path string, max, keepHead int64) bool {
	f, err := openRegularInJail(filepath.Dir(path), filepath.Base(path), uint64(os.O_RDWR|os.O_APPEND), 0)
	if err != nil {
		return false
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil || fi.Size() <= max {
		return false
	}
	if err := f.Truncate(keepHead); err != nil {
		return false
	}
	_, _ = fmt.Fprintf(f, chLogTruncateNote, max, keepHead)
	return true
}

// chLogCapLoop applies capCHLog to every tracked VM, re-adopted ones
// included (their VMM still holds the same ch.log fd).
func chLogCapLoop(ctx context.Context) {
	t := time.NewTicker(chLogCapInterval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		vmsMu.Lock()
		dirs := make([]string, 0, len(vms))
		for _, v := range vms {
			if v != nil && v.jailDir != "" {
				dirs = append(dirs, v.jailDir)
			}
		}
		vmsMu.Unlock()
		for _, d := range dirs {
			capCHLog(filepath.Join(d, chLogName), chLogMaxBytes, chLogKeepHead)
		}
	}
}

// chLogTail returns the last n bytes of the jail's ch.log as one quoted line
// (journal-safe), or "" when there is nothing to show.
func chLogTail(jailDir string, n int64) string {
	if jailDir == "" {
		return ""
	}
	f, err := openRegularInJail(jailDir, chLogName, uint64(os.O_RDONLY), 0)
	if err != nil {
		return ""
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return ""
	}
	off := fi.Size() - n
	if off < 0 {
		off = 0
	}
	b, err := io.ReadAll(io.NewSectionReader(f, off, n))
	if err != nil && len(b) == 0 {
		return ""
	}
	s := strings.TrimSpace(string(b))
	if s == "" {
		return ""
	}
	return strconv.Quote(s)
}

// chExitDesc describes how a child VMM ended: "signal: aborted (core
// dumped)", "exit status 1", ...
func chExitDesc(cmd *exec.Cmd) string {
	if cmd == nil || cmd.ProcessState == nil {
		return "exit status unknown"
	}
	return cmd.ProcessState.String()
}

// chExitClean reports a clean exit status 0: the guest powered itself off
// (sysrq o, ACPI shutdown) or CH was asked to shut down, and CH returned success.
// A signal, non-zero status or re-adopted PID (no wait status) is not clean.
func chExitClean(cmd *exec.Cmd) bool {
	return cmd != nil && cmd.ProcessState != nil && cmd.ProcessState.Success()
}

// chLogSize is the jail's ch.log size now, or 0: the offset a launch's own
// output starts at (ch.log is appended to across launches).
func chLogSize(jailDir string) int64 {
	fi, err := os.Stat(filepath.Join(jailDir, chLogName))
	if err != nil {
		return 0
	}
	return fi.Size()
}

// chLaunchDeniedRe is CH refusing a host file it was handed (a disk, a
// snapshot): the host's ownership or mode, which a relaunch on the same inputs
// meets again.
var chLaunchDeniedRe = regexp.MustCompile(`PermissionDenied[^\n]*?path:? (?:Some\()?"([^"]+)"|PermissionDenied`)

// chLaunchDenied scans what ch.log gained after off for a CH that died on a
// host-side permission error, and describes it, or "". The boot retry stops on
// one: the relaunch cannot clear it.
func chLaunchDenied(jailDir string, off int64) string {
	f, err := os.Open(filepath.Join(jailDir, chLogName))
	if err != nil {
		return ""
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil || fi.Size() <= off {
		return ""
	}
	n := fi.Size() - off
	if n > 64<<10 {
		off, n = fi.Size()-64<<10, 64<<10
	}
	b, _ := io.ReadAll(io.NewSectionReader(f, off, n))
	m := chLaunchDeniedRe.FindSubmatch(b)
	if m == nil {
		return ""
	}
	if len(m[1]) > 0 {
		return fmt.Sprintf("cloud-hypervisor was denied %s (permission denied on the host)", m[1])
	}
	return "cloud-hypervisor was denied a host file (permission denied)"
}
