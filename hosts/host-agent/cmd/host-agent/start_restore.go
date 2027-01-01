package main

import "sync"

// What a sandbox.start restored, reported to the control plane in the start's
// completion result (restore / ramRestored; apps/api startRestore.ts).
//
// A start that cold-boots the kept disk (no usable memory image: the stop
// could only save the disk, or the image cannot be used on this host) answered
// exactly like a memory resume. Prod 2026-10-10..16, five EU hosts: 233 of
// 90,874 stop-snapshot resumes were such cold boots, 220 of them after a stop
// that found the guest wedged, and each lost every guest process with no
// signal to the caller.
const (
	startRestoreMemory   = "memory"    // the stop snapshot was resumed: RAM, processes, clock
	startRestoreDiskOnly = "disk_only" // the kept disk was cold-booted: files only
	startRestoreRunning  = "running"   // it was already running: nothing restored, nothing lost
)

// resumeRestores holds the restore of a resume that just succeeded, keyed by
// sandbox, from loadAndResumeLocked to the start that called it. Both run under
// the sandbox's snapshot lifecycle lock, so one sandbox never has two.
var resumeRestores sync.Map

// noteResumeRestore records the restore a successful resume performed, from the
// resume timing mode loadAndResumeLocked decided ("memory_snapshot",
// "disk_only"). Any other mode records nothing.
func noteResumeRestore(sandboxID, timingMode string) {
	switch timingMode {
	case "memory_snapshot":
		resumeRestores.Store(sandboxID, startRestoreMemory)
	case "disk_only":
		resumeRestores.Store(sandboxID, startRestoreDiskOnly)
	}
}

// takeResumeRestore returns and forgets the restore noted for the sandbox, or ""
// when its resume noted none.
func takeResumeRestore(sandboxID string) string {
	if v, ok := resumeRestores.LoadAndDelete(sandboxID); ok {
		if s, ok := v.(string); ok {
			return s
		}
	}
	return ""
}
