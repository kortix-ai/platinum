package main

// Memory clone of a STOPPED sandbox (op sandbox.clone with payload memory: true).
//
// A stop saves the sandbox's memory image in <jail>/stop-snap (pause.go). This
// starts a NEW sandbox from that image on the same host, through the same path
// a stateful template's warm spawn takes (restoreCloneFrom): its processes,
// memory and disk continue from the moment of the stop, on a new IP, MAC and
// TAP, with the clone hygiene every shared image gets (CRNG reseed, machine id).
//
// The source is never resumed or touched. Two things keep it independent:
//   - The image is PINNED before the clone starts: its three CH files are hard
//     linked into <dataRoot>/memfork/<source>-<child>/ and the rootfs is
//     reflinked there, under the source's snapshot lifecycle lock. A start of the
//     source after that consumes its own stop-snap and a later stop removes it;
//     the clone's on-demand memory keeps reading the pinned inodes.
//   - The clone never gets the source's own IP/MAC on its bridge port
//     (bindBaked=false): the source owns that pair and may start again.
// The pinned copy is removed once the clone's memory has fully loaded.

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/egresspolicy"
)

var (
	errMemoryCloneSourceRunning = errors.New("memory_clone: the source sandbox is running on this host; stop it first")
	errMemoryCloneNoImage       = errors.New("memory_clone: the source's last stop saved only its disk, so there is no memory image to clone")
	errMemoryCloneNotLocal      = errors.New("memory_clone: the source's memory image is not on this host any more")
	errMemoryCloneVolume        = errors.New("memory_clone: the source's memory image holds the disk of a volume, which a clone cannot have; fork the disk instead")
)

// memoryClonePinMaxWait bounds how long a pinned image may wait for its clone's
// memory to finish loading before it is removed anyway.
const memoryClonePinMaxWait = 30 * time.Minute

// pinRootfs reflinks the source's rootfs into the pinned image (a test seam: CI
// runners have no reflink-capable filesystem).
var pinRootfs = cloneForkRootfs

func memoryCloneDir(sourceID, childID string) string {
	return filepath.Join(dataRoot, "memfork", sourceID+"-"+childID)
}

// pinStopImage hard-links the source's stop-snap memory image and reflinks its
// rootfs into a directory only this clone uses. Returns the image and the meta
// of the stop that produced it.
func pinStopImage(sourceID, childID string) (cloneImage, stopSnapMeta, error) {
	var meta stopSnapMeta
	// The snapshot lifecycle fence: a stop still capturing (its staging clone), an
	// upload or a start of the source holds it, so the image is whole and nobody
	// consumes or removes it while it is pinned. It is the same lock
	// awaitSnapStaging waits on, so taking it subsumes that barrier.
	unlock := lockSnapLifecycleLogged(sourceID, "memory_clone")
	defer unlock()
	vmsMu.Lock()
	_, running := vms[sourceID]
	vmsMu.Unlock()
	if running || vmRunsUntracked(sourceID) {
		return cloneImage{}, meta, errMemoryCloneSourceRunning
	}
	srcJail := filepath.Join(dataRoot, "vms", sourceID)
	stopDir := filepath.Join(srcJail, "stop-snap")
	mb, err := os.ReadFile(filepath.Join(stopDir, "stop-meta.json"))
	if err != nil {
		return cloneImage{}, meta, errMemoryCloneNotLocal
	}
	if err := json.Unmarshal(mb, &meta); err != nil {
		return cloneImage{}, meta, fmt.Errorf("memory_clone: read stop-meta: %w", err)
	}
	if meta.DiskOnly {
		return cloneImage{}, meta, errMemoryCloneNoImage
	}
	rootfs := meta.Rootfs
	if rootfs == "" {
		rootfs = filepath.Join(srcJail, "rootfs.ext4")
	}
	for _, f := range []string{"config.json", "state.json", "memory-ranges"} {
		if _, err := os.Stat(filepath.Join(stopDir, f)); err != nil {
			return cloneImage{}, meta, errMemoryCloneNotLocal
		}
	}
	if _, err := os.Stat(rootfs); err != nil {
		return cloneImage{}, meta, errMemoryCloneNotLocal
	}
	// Detached volumes too, whose disks the source's guest had not let go (vol_disks.go).
	if disks, err := volDisksIn(stopDir); err != nil || len(disks.named)+len(disks.there) > 0 {
		log.Printf("[host-agent] memory_clone %s from %s refused: volumes' disks in the image: %v %v (%v)", childID, sourceID, disks.named, disks.there, err)
		return cloneImage{}, meta, errMemoryCloneVolume
	}

	dir := memoryCloneDir(sourceID, childID)
	_ = os.RemoveAll(dir)
	if err := os.MkdirAll(dir, 0755); err != nil {
		return cloneImage{}, meta, err
	}
	for _, f := range []string{"config.json", "state.json", "memory-ranges"} {
		if err := os.Link(filepath.Join(stopDir, f), filepath.Join(dir, f)); err != nil {
			_ = os.RemoveAll(dir)
			return cloneImage{}, meta, fmt.Errorf("memory_clone: pin %s: %w", f, err)
		}
	}
	pinnedRootfs := filepath.Join(dir, "rootfs.ext4")
	if _, err := pinRootfs(rootfs, pinnedRootfs); err != nil {
		_ = os.RemoveAll(dir)
		return cloneImage{}, meta, fmt.Errorf("memory_clone: pin rootfs: %w", err)
	}
	return cloneImage{
		snapDir: dir, rootfs: pinnedRootfs,
		bakedMac: meta.Mac, bakedIP: meta.IP,
		bindBaked: false, thawFS: meta.FsFrozen,
		// A burst VM's image (cpu_burst.go) has its threads: its clone is capped
		// at them and weighted as the source's charge, as the resume would be.
		cpuMax: meta.CpuMax,
	}, meta, nil
}

// memoryCloneFromStopped starts childID from the memory image of the stopped
// sandbox sourceID. Returns the clone's new IP.
func memoryCloneFromStopped(childID, sourceID string, cpu, ramMb int, envVars map[string]string, egress *egresspolicy.Wire) (string, error) {
	t0 := time.Now()
	img, meta, err := pinStopImage(sourceID, childID)
	if err != nil {
		return "", err
	}
	// The memory image fixes the guest's shape: a clone runs with the source's cpu
	// and RAM at the stop whatever the request asked.
	if meta.Cpu > 0 {
		cpu = meta.Cpu
	}
	if meta.RamMb > 0 {
		ramMb = meta.RamMb
	}
	ip, err := restoreCloneFrom(childID, img, cpu, ramMb, envVars, egress)
	if err != nil {
		_ = os.RemoveAll(img.snapDir)
		return "", err
	}
	go releasePinnedImage(childID, img.snapDir)
	log.Printf("[perf] %s memory_clone from %s TOTAL=%dms pin=%s", childID, sourceID, time.Since(t0).Milliseconds(), img.snapDir)
	return ip, nil
}

// releasePinnedImage removes a clone's pinned image once its memory is fully
// resident: the on-demand restore clears the uffd-session marker when prefault
// completes, and a clone that is gone needs nothing either.
func releasePinnedImage(childID, dir string) {
	jail := filepath.Join(dataRoot, "vms", childID)
	deadline := time.Now().Add(memoryClonePinMaxWait)
	for time.Now().Before(deadline) {
		_, markerErr := os.Stat(uffdSessionMarkerPath(jail))
		vmsMu.Lock()
		_, alive := vms[childID]
		vmsMu.Unlock()
		if os.IsNotExist(markerErr) || !alive {
			break
		}
		time.Sleep(5 * time.Second)
	}
	if err := os.RemoveAll(dir); err != nil {
		log.Printf("[host-agent] memory_clone %s: remove pinned image %s: %v", childID, dir, err)
	}
}
