package main

import (
	"log"
	"os"
	"path/filepath"
	"sync"
)

// ── a stop the caller asked to take without memory ─────────────────────────
//
// POST /v1/sandboxes/:id/stop {"memory":"discard"} (sandbox.stop discardMemory):
// stop disk-only, so the next start cold-boots the kept disk. It is for a box
// whose own memory is the problem: a workload that filled RAM and swap, or a
// wedged process. A memory image would bring that state back on every start
// (prod 2026-11-28: 40 runaway processes came back on each start of one box for
// two days, because each stop saved them and each start resumed them).

// stopDiscardHints holds the control plane's word for the stop in flight;
// consumed by the stop that reads it, like stopHungHints.
var stopDiscardHints sync.Map // sandbox id -> true

func noteStopDiscardMemory(sandboxID string, discard bool) {
	if discard {
		stopDiscardHints.Store(sandboxID, true)
	} else {
		stopDiscardHints.Delete(sandboxID)
	}
}

// stopDiscardsMemory reports, once per stop, whether its caller asked for no
// memory image.
func stopDiscardsMemory(sandboxID string) bool {
	_, asked := stopDiscardHints.LoadAndDelete(sandboxID)
	return asked
}

// ── a stop that keeps a warm fork's memory ─────────────────────────────────
//
// sandbox.stop keepForkMemory: the control plane asks that a warm fork (a
// restore_clone, the jail with snap/) stop like any other VM, with a memory
// image, instead of disk-only. Without it every paused browser lost Chromium
// and its open tabs, and its resume was a cold boot (~4 s on Dev 2026-12-03).
//
// Disk-only was the answer to 2026-06-10, when 3 of 3 fork re-snapshots came
// back broken: that CH build had no background prefault, the host waited 2 s
// for it, gave up silently and photographed mostly-unfaulted RAM (29f017a10,
// e19142573, 8119674f0). Today's CH prefaults in the background and logs
// "prefault done" only on success, clones run with -v, and the snapshot-safety
// gate in pauseAndSave refuses to snapshot an ondemand session until that line
// is there, falling back to disk-only otherwise. A restore_clone session is the
// same ondemand restore as a stop-snap resume, so it goes through that gate.
var stopKeepForkHints sync.Map // sandbox id -> true

// forkKeepMemoryWireVersion is advertised in every heartbeat (forkKeepMemoryV):
// this agent honours keepForkMemory.
const forkKeepMemoryWireVersion = 1

func noteStopKeepForkMemory(sandboxID string, keep bool) {
	if keep {
		stopKeepForkHints.Store(sandboxID, true)
	} else {
		stopKeepForkHints.Delete(sandboxID)
	}
}

// stopKeepsForkMemory reports, once per stop, whether its caller asked a warm
// fork to keep its memory.
func stopKeepsForkMemory(sandboxID string) bool {
	_, asked := stopKeepForkHints.LoadAndDelete(sandboxID)
	return asked
}

// ── what a warm fork's stop does with its memory ───────────────────────────
//
// A warm fork is a jail with snap/: restoreClone (and restoreVM) build it as
// the --restore source. Its stop is disk-only unless the control plane asked
// to keep its memory AND the snapshot-safety gate in pauseAndSave will vouch
// for the memory image, which it does only for a session it knows is an
// ondemand restore (v.resumedOndemand or a restore marker, the gate's own
// test). A clone made before restoreClone wrote its uffd-session marker
// (2026-10-19), or one whose marker write failed (restoreCloneFrom only logs
// it), has neither: the gate would not fire and its memory image would be
// taken without a confirmed prefault, which is the 2026-06-10 corruption.
//
// A cold boot (startVMAt) retires snap/ to snap.cold-booted, so snap/ without
// a marker never means "a fork that has cold-booted since"; it means an old or
// unmarked clone, and stays disk-only. A cold-booted fork's RAM was resident
// from its first instruction, and a later stop-snap resume of it writes the
// resumed-ondemand marker the gate reads, so with the hint it keeps memory
// like any VM; without the hint it stays disk-only, as every fork was.

const (
	forkRestoreDirName = "snap"
	forkColdBootedName = "snap.cold-booted"
)

type forkStop int

const (
	forkStopNotFork    forkStop = iota // an ordinary VM: the fork rules do not apply
	forkStopKeepMemory                 // a fork whose memory image the gate will vouch for
	forkStopDiskOnly                   // a fork that keeps only its disk
)

// forkStopDecision decides a warm fork's stop. keepHint is the control
// plane's keepForkMemory for this stop; resumedOndemand is the in-memory half
// of the gate's test. The reason is for the disk-only stop's log.
func forkStopDecision(jailDir string, keepHint, resumedOndemand bool) (forkStop, string) {
	if _, err := os.Stat(filepath.Join(jailDir, forkRestoreDirName)); err == nil {
		switch {
		case !keepHint:
			return forkStopDiskOnly, "warm-fork origin; memory snap skipped, resume = cold boot of kept rootfs"
		case resumedOndemand || hasUFFDRestoreMarker(jailDir):
			return forkStopKeepMemory, ""
		default:
			return forkStopDiskOnly, "warm-fork origin with no ondemand-restore marker (a clone from before the marker, or its write failed), " +
				"so the prefault gate cannot vouch for a memory image; memory snap skipped, resume = cold boot of kept rootfs"
		}
	}
	if _, err := os.Stat(filepath.Join(jailDir, forkColdBootedName)); err == nil {
		if !keepHint {
			return forkStopDiskOnly, "warm-fork origin (cold-booted since); memory snap skipped, resume = cold boot of kept rootfs"
		}
		return forkStopKeepMemory, ""
	}
	return forkStopNotFork, ""
}

// retireForkRestoreDir is the cold boot's half (startVMAt): the guest that
// boots now never ran from snap/, so snap/ must stop saying it did. Renamed,
// not removed: the jail stays recognisable as a warm fork for the stop that
// was not asked to keep memory. Nothing reads snap/ after its restore (every
// --restore rebuilds it); its symlinks point into the shared template, which
// a rename leaves alone.
func retireForkRestoreDir(jailDir string) {
	src := filepath.Join(jailDir, forkRestoreDirName)
	if _, err := os.Lstat(src); err != nil {
		return
	}
	dst := filepath.Join(jailDir, forkColdBootedName)
	_ = os.RemoveAll(dst)
	if err := os.Rename(src, dst); err != nil {
		// Left in place, snap/ keeps this fork's stops disk-only: the safe side.
		log.Printf("[host-agent] cold boot %s: could not retire the warm-fork restore dir (its stops stay disk-only): %v", filepath.Base(jailDir), err)
	}
}
