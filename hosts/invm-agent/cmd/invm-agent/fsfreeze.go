package main

// Filesystem freeze for the backup's consistency point.
//
// THE 2026-08-20 DAMAGED BACKUP. prep_snapshot runs `sync`, which makes the
// root filesystem consistent AT THAT INSTANT. The host then reflink-clones
// rootfs.ext4 — but only after the reply has travelled back over vsock and the
// backup handler has done its own work, and the guest keeps running the whole
// time. So the clone captures the filesystem at T+Δ, not at the synced point T.
//
// cp --reflink=always is atomic (FICLONE runs under the inode lock), and that
// was read as making the capture consistent. It does not: atomicity is a
// property of the BLOCKS, and it guarantees only that the image is not torn.
// Whether ext4's metadata is self-consistent at the instant it is taken is a
// different question, and mid-update it is not — an inode can be allocated in
// the inode bitmap before the directory entry that references it is written.
// That is exactly what came back on restore:
//
//	Unattached inode 393742 ~ Connect to /lost+found? yes
//	Inode 393742 ref count is 2, should be 1
//	Block bitmap differences:  -1697349 +(1697350--1697351)
//	Inode bitmap differences:  +393742
//
// and it is why journal replay could not repair it — the journal was consistent,
// the snapshot instant was not. The backup that produced it recorded
// "noFlush": false: the flush ran and succeeded. Flushing was never the missing
// half.
//
// FIFREEZE is the primitive for this. After the ioctl returns, the kernel has
// flushed the filesystem and blocks every new write until FITHAW — so the image
// taken during that window is clean by construction rather than by timing.
//
// A FROZEN FILESYSTEM THAT NEVER THAWS WEDGES THE GUEST, and closing the fd does
// not thaw it (the freeze is refcounted on the superblock, not the descriptor).
// So the freeze carries its own deadline: the caller names how long it may hold,
// and this agent thaws itself when that expires whatever happened to the host.
// The host's `defer` thaw is the fast path; the watchdog is what survives the
// host dying mid-backup. Same shape qemu-guest-agent uses for the same reason.

import (
	"fmt"
	"log"
	"os"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

// _IOWR('X', 119, int) and _IOWR('X', 120, int). Not exported by syscall.
const (
	fiFreeze = 0xC0045877
	fiThaw   = 0xC0045878
)

// The root filesystem is the one the backup clones; volumes are separate images
// and are not part of it.
const freezeTarget = "/"

// Hard ceiling on how long a caller may hold the freeze. A backup's clone is
// ~400 ms; anything approaching a minute is a bug in the caller, and the cost of
// believing it is a guest that cannot write for that long.
const freezeMaxHold = 60 * time.Second

var (
	freezeMu sync.Mutex
	// fd of the open freezeTarget while frozen; nil when thawed. Held only so
	// the thaw has something to ioctl — the freeze itself outlives any fd.
	freezeFile *os.File
	// Bumped on every freeze and every thaw. A watchdog whose generation no
	// longer matches belongs to a freeze that has already been thawed, and does
	// nothing — otherwise a late watchdog would thaw a LATER freeze.
	freezeGen uint64
)

func doFsFreeze(r req) resp {
	hold := time.Duration(r.FreezeTimeoutMs) * time.Millisecond
	if hold <= 0 || hold > freezeMaxHold {
		hold = freezeMaxHold
	}

	freezeMu.Lock()
	defer freezeMu.Unlock()
	if freezeFile != nil {
		// Already frozen. Nested FIFREEZE returns EBUSY on some kernels and
		// increments a counter on others; either way a second freeze would need
		// a second thaw and the pairing stops being obvious. Refuse instead —
		// the caller can thaw and retry, and the watchdog still covers the
		// freeze that is actually held.
		return resp{OK: false, Error: "filesystem already frozen"}
	}
	if _, err := os.Stat(volLegacyTokenPath(volRootFreezeKey)); err == nil {
		// Frozen through --vol-exec (legacy.go) before this agent took over;
		// that freeze keeps its own watchdog.
		return resp{OK: false, Error: "filesystem already frozen"}
	}

	f, err := os.Open(freezeTarget)
	if err != nil {
		return resp{OK: false, Error: fmt.Sprintf("open %s: %v", freezeTarget, err)}
	}
	if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, f.Fd(), uintptr(fiFreeze), uintptr(unsafe.Pointer(new(int)))); errno != 0 {
		f.Close()
		return resp{OK: false, Error: fmt.Sprintf("FIFREEZE %s: %v", freezeTarget, errno)}
	}
	freezeFile = f
	freezeGen++
	gen := freezeGen

	// The deadline is the whole safety property. It runs detached from this
	// connection on purpose: the host that asked for the freeze may never come
	// back, and that is the case the guest has to survive on its own.
	go func() {
		time.Sleep(hold)
		freezeMu.Lock()
		defer freezeMu.Unlock()
		if freezeFile == nil || freezeGen != gen {
			return // thawed already, by the host or by a later freeze's watchdog
		}
		if err := thawLocked(); err != nil {
			// Nothing else can rescue the guest from here, so say so loudly.
			log.Printf("[invm-agent] fs_freeze: WATCHDOG THAW FAILED after %s: %v — the root "+
				"filesystem may still be frozen and writes will block", hold, err)
			return
		}
		log.Printf("[invm-agent] fs_freeze: watchdog thawed %s after %s — the caller never thawed it",
			freezeTarget, hold)
	}()

	return resp{OK: true}
}

func doFsThaw() resp {
	freezeMu.Lock()
	defer freezeMu.Unlock()
	if freezeFile == nil && volLegacyRootDisarm() {
		// Frozen through --vol-exec before this agent took over.
		if err := thawPath(freezeTarget); err != nil {
			return resp{OK: false, Error: err.Error()}
		}
		return resp{OK: true}
	}
	if freezeFile == nil {
		// Idempotent: a thaw with nothing to thaw is the state the caller wanted.
		// The watchdog may have got there first, and that must not read as failure.
		return resp{OK: true}
	}
	if err := thawLocked(); err != nil {
		return resp{OK: false, Error: err.Error()}
	}
	return resp{OK: true}
}

// thawLocked issues FITHAW and releases the fd. Caller holds freezeMu.
func thawLocked() error {
	f := freezeFile
	_, _, errno := syscall.Syscall(syscall.SYS_IOCTL, f.Fd(), uintptr(fiThaw), uintptr(unsafe.Pointer(new(int))))
	// Clear the state even if the ioctl failed: retrying the same fd forever
	// gains nothing, and EINVAL simply means it was not frozen after all.
	freezeFile = nil
	freezeGen++
	f.Close()
	if errno != 0 && errno != syscall.EINVAL {
		return fmt.Errorf("FITHAW %s: %v", freezeTarget, errno)
	}
	return nil
}
