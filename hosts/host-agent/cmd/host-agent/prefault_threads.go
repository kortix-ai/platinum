package main

import (
	"log"
	"os"
	"strconv"
	"strings"

	"golang.org/x/sys/unix"
)

// PREFAULT THREADS (host env PT_CH_PREFAULT_THREADS=2..8 in
// /etc/platinum/host.env; unset, empty, 0 or 1 = off, the default).
//
// An on-demand restore returns while CH's background prefault is still
// installing the snapshot's memory: the rest of the wake-up list (template_hot.go)
// and then a sweep of every data page, on one uffd-prefault thread. Where the
// image is in the page cache that thread is CPU bound: Prod us-node1 (EPYC 7452,
// 2026-12-23) took p50 807 ms from a browser restore to "prefault done" (65,536
// wake-up pages, 256 MiB) against 202 ms on the OVH host (Ryzen 9 9950X3D), while
// a dd of the same 2 GiB image read 10.8 GB/s there. A restoreClone returns in
// ~190 ms, so a client's first exec or first CDP WebSocket lands in that window:
// first CDP WebSocket open 263-387 ms on us-node1 against 35-125 ms on OVH.
//
// CH patch 0014 shares that work out over N threads when the file
// uffdPrefaultThreadsFile beside memory-ranges holds N: the list in parts taken
// front first (the guest's first touches still go in first), then the sweep in
// 2 MiB stripes taken in address order. Each page goes in once; the guest's
// memory is the same either way. One thread, as before, without the file.
//
// The agent writes the file into the restore's snap dir before CH starts, for a
// restore_clone ("snap") and a stop-snapshot resume ("stop-snap"), only when the
// host asks, only for a CH that carries 0014 (a CH without it ignores the
// file), and not for the restore that records its template's wake-up list or
// refines it: that list is the faults the guest took while the prefault ran,
// and a faster prefault would leave pages off it that every later restore,
// threads or not, would then fault on. Every restore first removes a file an
// earlier session left there (a reused jail, a stop-snap that was resumed with
// the setting on), so off is off. A jail is the CH user's, so nothing here
// follows a symlink below it (openJailDir). Never fails the restore.
//
// The threads run in the VM's own scope: they share its cpu.max with the vCPUs,
// as the one prefault thread does (restore_cpu_headroom.go raises it for the
// window when the control plane asks).

// uffdPrefaultThreadsFile is CH patch 0014's PREFAULT_THREADS_FILENAME. The same
// bytes are the marker chHasPrefaultThreads looks for in the binary.
const uffdPrefaultThreadsFile = "uffd-prefault-threads"

// prefaultThreadsMax is CH's PREFAULT_THREADS_MAX: it gives no more.
const prefaultThreadsMax = 8

var chHasPrefaultThreads = func() bool { return chBinaryHas(chBinary, uffdPrefaultThreadsFile) }

// prefaultThreadsWanted is how many prefault threads this host's restores ask
// CH for: PT_CH_PREFAULT_THREADS, at most prefaultThreadsMax; 0 (off) when it
// is unset, not a number, or below 2.
func prefaultThreadsWanted() int {
	n, err := strconv.Atoi(strings.TrimSpace(os.Getenv("PT_CH_PREFAULT_THREADS")))
	if err != nil || n < 2 {
		return 0
	}
	return min(n, prefaultThreadsMax)
}

// openJailDir opens jailDir/name with no symlink followed below the jail, as
// openJailSnap does for "snap".
func openJailDir(jailDir, name string) (int, error) {
	jail, err := unix.Open(jailDir, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return -1, &os.PathError{Op: "open", Path: jailDir, Err: err}
	}
	defer unix.Close(jail)
	fd, err := unix.Openat(jail, name, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return -1, &os.PathError{Op: "openat", Path: jailDir + "/" + name, Err: err}
	}
	return fd, nil
}

// prefaultThreadsPrepare leaves uffdPrefaultThreadsFile, holding the host's
// thread count, in jailDir/snapName exactly when the host asks, the host's CH
// reads it and this restore is not recording its template's list (recording),
// and logs what it did for a host that asks. With the setting off it only
// removes a file an earlier session left.
func prefaultThreadsPrepare(sandboxID, jailDir, snapName string, recording bool) {
	n := prefaultThreadsWanted()
	snap, err := openJailDir(jailDir, snapName)
	if err != nil {
		if n > 0 {
			log.Printf("[perf] %s prefault-threads off(snap dir: %v)", sandboxID, err)
		}
		return
	}
	defer unix.Close(snap)
	_ = unix.Unlinkat(snap, uffdPrefaultThreadsFile, 0) // an earlier session's
	if n == 0 {
		return
	}
	why := strconv.Itoa(n)
	switch {
	case !chHasPrefaultThreads():
		why = "off(ch cannot)"
	case recording:
		why = "off(recording the wake-up list)"
	default:
		if err := writeAtNew(snap, uffdPrefaultThreadsFile, []byte(why+"\n")); err != nil {
			why = "off(marker not writable)"
		}
	}
	log.Printf("[perf] %s prefault-threads %s", sandboxID, why)
}

// writeAtNew creates name in dir (it must not exist; no symlink is followed)
// with data, and removes it again if the write fails.
func writeAtNew(dir int, name string, data []byte) error {
	fd, err := unix.Openat(dir, name, unix.O_WRONLY|unix.O_CREAT|unix.O_EXCL|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0o644)
	if err != nil {
		return err
	}
	f := os.NewFile(uintptr(fd), name)
	_, err = f.Write(data)
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		_ = unix.Unlinkat(dir, name, 0)
	}
	return err
}
