package main

// Build-store garbage collection + build-disk headroom guard.
//
// The template build path (buildTemplateFrom{Image,Spec,Context} → podman +
// template-from-docker.sh) accumulates two kinds of debris that NOTHING reclaimed
// before, and which — on the OS root disk — filled it to 95% and made every
// kortix-default base build ENOSPC mid-extraction (2026-07-07 outage):
//
//   1. podman IMAGES. Every from-spec/from-context build tags an `aec-build/<name>`
//      image; every from-image build pulls a base (kortix pulls a ~6 GB base every
//      rebuild). podman never GCs these on its own — 1145 images / 85 GB had piled
//      up. `podman image prune` had never run on the host.
//   2. BUILD SCRATCH. template-from-docker.sh stages the rootfs tar + extracted tree
//      under a mktemp dir; a build KILLED by SIGKILL (cancellation, OOM) skips the
//      script's own `rm -rf "$WORK"` EXIT trap and leaks a multi-GB scratch dir.
//
// This file adds a leader-independent, host-local reaper (podman is host-local, so
// no CP coordination is needed — unlike CAS chunks which are S3-shared) plus a
// headroom guard that logs LOUD before the disk fills. Wired into the hourly GC
// loop in main.go and invoked opportunistically after each build.
//
// Safety: prune only removes UNUSED images (`podman image prune` never touches an
// image backing a running container, and our builds don't leave containers around)
// and scratch dirs OLDER than a grace window (so an in-flight build is never
// touched). A wrongly pruned image just re-pulls/re-builds on the next request —
// never data loss. Existing template rootfs.ext4 files and running VMs are never
// touched here (that's sweepUnusedTemplateRootfs / the reconciler's job).

import (
	"context"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

// buildScratchDir is where template-from-docker.sh stages its WORK dir (see the
// PT_BUILD_TMP default in the script). Keeping it on the data disk both avoids the
// small root disk AND lets this reaper find leaked scratch in one known place.
func buildScratchDir() string { return filepath.Join(dataRoot, "build-tmp") }

// buildScratchGrace is how long a scratch dir must be idle before we consider it
// leaked. Real builds finish in minutes; 6 h is comfortably past any live build
// (the host-agent's own build timeout is far shorter) so we never race one.
const buildScratchGrace = 6 * time.Hour

// gcBuildStore reclaims build debris: leaked scratch dirs + unused podman images.
// Best-effort and non-fatal — logs what it frees, never aborts the host-agent.
func gcBuildStore() {
	reapBuildScratch()
	prunePodmanImages()
}

// reapBuildScratch removes build-tmp/* entries older than the grace window. These
// are only ever created by template-from-docker.sh's mktemp; a live build's dir has
// a fresh mtime and is skipped. On SIGKILL the script's EXIT trap doesn't run and
// the dir leaks — this is the backstop.
func reapBuildScratch() {
	root := buildScratchDir()
	entries, err := os.ReadDir(root)
	if err != nil {
		return // dir may not exist yet — nothing to reap
	}
	freed := 0
	for _, e := range entries {
		p := filepath.Join(root, e.Name())
		fi, err := os.Stat(p)
		if err != nil {
			continue
		}
		if time.Since(fi.ModTime()) < buildScratchGrace {
			continue // possibly a live build — leave it
		}
		if err := os.RemoveAll(p); err != nil {
			log.Printf("[build-gc] scratch reap %s: %v", p, err)
			continue
		}
		freed++
	}
	if freed > 0 {
		log.Printf("[build-gc] reaped %d leaked build-scratch dir(s) under %s", freed, root)
	}
}

// prunePodmanImages runs `podman image prune -af` to drop every image not backing a
// container. Our build images (`aec-build/*`) and pulled bases are only needed for
// the duration of a single build (template-from-docker.sh materializes the ext4 and
// no longer needs the image), so keeping any past the build is pure waste. Runs as
// root (the host-agent already sudo-shells podman for builds); if we're not root we
// prefix sudo. Bounded by a timeout so a wedged podman can't hang the GC loop.
func prunePodmanImages() {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()

	args := []string{"podman", "image", "prune", "-af"}
	if os.Geteuid() != 0 {
		args = append([]string{"sudo"}, args...)
	}
	cmd := exec.CommandContext(ctx, args[0], args[1:]...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		log.Printf("[build-gc] podman image prune failed (retries next cycle): %v — %s", err, strings.TrimSpace(string(out)))
		return
	}
	// prune prints one image ID per reclaimed image; count non-empty lines.
	n := 0
	for _, ln := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		if strings.TrimSpace(ln) != "" {
			n++
		}
	}
	if n > 0 {
		log.Printf("[build-gc] pruned %d unused podman image(s)", n)
	}
}

// buildDiskLowWaterPct is the free-space floor for the build/data disk. Below this
// we log a LOUD warning every GC cycle so the operator (and log-based alerting) sees
// it BEFORE a build ENOSPCs — the whole point of the 2026-07-07 fix. 10% of a 6.8 TB
// data disk is ~680 GB, far more than the largest single build needs; the warning is
// an early smoke alarm, not a hard stop (the pre-build capacity guard in
// template-from-docker.sh is the hard stop that fails a specific build cleanly).
const buildDiskLowWaterPct = 10

// checkBuildDiskHeadroom logs a warning if the filesystem holding the build scratch
// (== the data disk, since PT_BUILD_TMP lives under dataRoot) drops below the
// low-water mark. Called from the hourly GC loop.
func checkBuildDiskHeadroom() {
	var st syscall.Statfs_t
	// Stat the data root (the build scratch parent lives under it). Statfs on the
	// parent is fine even if build-tmp/ doesn't exist yet.
	if err := syscall.Statfs(dataRoot, &st); err != nil {
		return
	}
	total := int64(st.Blocks) * int64(st.Bsize)
	avail := int64(st.Bavail) * int64(st.Bsize)
	if total <= 0 {
		return
	}
	freePct := avail * 100 / total
	if freePct < buildDiskLowWaterPct {
		log.Printf("[build-gc] WARNING: build disk %s low on space — %d%% free (%d GiB of %d GiB). Builds may fail the capacity guard. Reap deprecated/failed templates + prune podman images or grow the disk.",
			dataRoot, freePct, avail>>30, total>>30)
	}
}
