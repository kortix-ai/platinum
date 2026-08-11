package main

import (
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
)

// Whether this host's data root has been PROVEN to clone a file with FICLONE.
// Starts false and is only ever set by the probe below.
var reflinkCapable atomic.Bool

// probeReflinkCapable answers, at boot, a question sandbox.backup can otherwise
// only answer one failed customer backup at a time.
//
// #596 removed the pause from the backup path, which made reflink LOAD-BEARING
// rather than merely fast: with the VM running throughout, a byte copy would
// read a rootfs that is being written underneath it and produce a torn image,
// so the copy must be an atomic FICLONE or it must not happen. The code is
// right to refuse the fallback. What is missing is that nothing ever asks
// whether this host CAN clone, so a host that cannot fails every backup it is
// ever given, hourly, for ever, one command at a time — each one a plausible
// one-off rather than the single structural fact it actually is.
//
// Measured on a dev host whose data root is ext4 (2026-08-11): the pre-#593
// agent backed a live sandbox up fine, and the current agent returns
//
//	cp: failed to clone ...: Operation not supported
//
// for every backup on that same host. Nothing in the fleet view, the host row
// or the alerting says the host has no backups; you find out at restore time,
// which is the worst possible moment to discover it.
//
// TWO CHOICES HERE MATTER.
//
// It probes with the SAME `cp --reflink=always` the backup path runs, not the
// raw ioctl and not a mount-option sniff. A probe that takes a different route
// to the kernel can disagree with the thing it claims to predict; this one
// cannot, because it IS the thing. The guard in reflinkprobe_test.go fails the
// build if the two flags ever drift apart.
//
// And it clones ACROSS the two directories the backup actually uses (vms/ →
// backups/) rather than within one. Reflink cannot cross a filesystem boundary,
// so a host that split those onto separate mounts is exactly as broken as an
// ext4 host — and a probe run inside a single directory would cheerfully miss
// it.
func probeReflinkCapable(dataRoot string) bool {
	srcDir := filepath.Join(dataRoot, "vms")
	dstDir := filepath.Join(dataRoot, "backups")
	for _, d := range []string{srcDir, dstDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			reflinkCapable.Store(false)
			reportNoReflink(dataRoot, fmt.Errorf("cannot create %s: %w", d, err))
			return false
		}
	}

	src := filepath.Join(srcDir, ".reflink-probe.src")
	dst := filepath.Join(dstDir, ".reflink-probe.dst")
	// Both are removed on every exit, including the failure paths — a probe that
	// litters the data root is a probe someone eventually disables.
	defer func() { os.Remove(src); os.Remove(dst) }()
	os.Remove(dst)

	// One filesystem block is enough: FICLONE either remaps extents or refuses
	// outright, and it refuses on the first byte just as readily as the millionth.
	if err := os.WriteFile(src, make([]byte, 4096), 0o600); err != nil {
		reflinkCapable.Store(false)
		reportNoReflink(dataRoot, fmt.Errorf("cannot write probe file: %w", err))
		return false
	}

	out, err := exec.Command("cp", "--reflink=always", src, dst).CombinedOutput()
	if err != nil {
		reflinkCapable.Store(false)
		reportNoReflink(dataRoot, fmt.Errorf("%v: %s", err, strings.TrimSpace(string(out))))
		return false
	}

	reflinkCapable.Store(true)
	log.Printf("[host-agent] reflink: enabled dataRoot=%s (FICLONE proven %s → %s; sandbox.backup can clone a live rootfs)",
		dataRoot, srcDir, dstDir)
	return true
}

// reportNoReflink says the whole consequence once, at boot, in both channels.
//
// Deliberately NOT fatal. Everything else this host does — spawning, exec,
// templates — works perfectly well on a filesystem without reflink, and
// cloneRootfs on the spawn path still falls back to a byte copy by design.
// Refusing to start would turn "this host cannot take backups" into "this host
// is gone", which is a strictly larger outage than the one being reported.
func reportNoReflink(dataRoot string, cause error) {
	log.Printf("[host-agent] reflink: UNAVAILABLE dataRoot=%s — %v", dataRoot, cause)
	log.Printf("[host-agent] reflink: NOT advertising reflinkCapable — sandbox.backup WILL FAIL on this host " +
		"for every sandbox, every hour, and there is no fallback by design: with the VM left running (#596) a " +
		"byte copy would read a moving rootfs and store a torn image. Put the data root on a reflink-capable " +
		"filesystem (XFS with reflink=1; check `xfs_info <dataRoot> | grep reflink`), and keep vms/ and backups/ " +
		"on the SAME filesystem — FICLONE cannot cross one.")
	captureErr(fmt.Errorf("host cannot reflink its data root: %v", cause),
		"backup.reflink.unavailable", map[string]string{
			"dataRoot": dataRoot,
			"detail": "probed at boot with the same `cp --reflink=always` sandbox.backup runs. Every backup " +
				"on this host fails; the host is otherwise healthy and keeps serving sandboxes, so nothing " +
				"else will report this. Discovered on a host whose backups had been failing unnoticed.",
		})
}
