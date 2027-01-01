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
	"path/filepath"
	"strconv"
	"strings"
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

// watchdogThawRetry is how often a watchdog whose FITHAW failed tries again:
// nothing else may ever thaw the guest.
var watchdogThawRetry = 5 * time.Second

// rootFreezeIoctl issues FIFREEZE or FITHAW on freezeTarget. A var so tests
// never freeze the machine they run on. FITHAW's EINVAL (not frozen) is
// success: the state the caller wanted.
var rootFreezeIoctl = func(op uintptr) error {
	f, err := os.Open(freezeTarget)
	if err != nil {
		return fmt.Errorf("open %s: %w", freezeTarget, err)
	}
	defer f.Close()
	_, _, errno := syscall.Syscall(syscall.SYS_IOCTL, f.Fd(), op, uintptr(unsafe.Pointer(new(int))))
	if errno == 0 || (op == fiThaw && errno == syscall.EINVAL) {
		return nil
	}
	name := "FIFREEZE"
	if op == fiThaw {
		name = "FITHAW"
	}
	return fmt.Errorf("%s %s: %v", name, freezeTarget, errno)
}

var (
	freezeMu sync.Mutex
	// rootFreezeHeld: this agent holds a freeze of freezeTarget, or adopted one from
	// the image it replaced (adoptRootFreeze). The freeze is the superblock's,
	// not a descriptor's, so it is thawed by path.
	rootFreezeHeld bool
	// Bumped on every freeze and every thaw. A watchdog whose generation no
	// longer matches belongs to a freeze that has already been thawed, and does
	// nothing — otherwise a late watchdog would thaw a LATER freeze.
	freezeGen uint64
)

// rootFreezeMarker records a held freeze's deadline outside this process, so
// an agent that replaced it (an execve, a respawn by pt-init) still knows the
// root is frozen and when to thaw it: a watchdog goroutine dies with its
// image. In the freeze-token directory, a tmpfs when there is one.
func rootFreezeMarker() string {
	return filepath.Join(volLegacyStateDir(), "fsfreeze-root")
}

func doFsFreeze(r req) resp {
	hold := time.Duration(r.FreezeTimeoutMs) * time.Millisecond
	if hold <= 0 || hold > freezeMaxHold {
		hold = freezeMaxHold
	}

	freezeMu.Lock()
	defer freezeMu.Unlock()
	if rootFreezeHeld {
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

	// The marker goes first: the root may be the disk it is written to, and
	// once frozen nothing can be.
	deadline := time.Now().Add(hold)
	if err := os.MkdirAll(filepath.Dir(rootFreezeMarker()), 0o700); err != nil {
		return resp{OK: false, Error: "freeze marker: " + err.Error()}
	}
	if err := writeFileSync(rootFreezeMarker(), []byte(strconv.FormatInt(deadline.UnixNano(), 10))); err != nil {
		return resp{OK: false, Error: "freeze marker: " + err.Error()}
	}
	if err := rootFreezeIoctl(fiFreeze); err != nil {
		_ = os.Remove(rootFreezeMarker())
		return resp{OK: false, Error: err.Error()}
	}
	rootFreezeHeld = true
	freezeGen++
	// The deadline is the whole safety property. It runs detached from this
	// connection on purpose: the host that asked for the freeze may never come
	// back, and that is the case the guest has to survive on its own.
	armRootFreezeWatchdog(freezeGen, hold)
	return resp{OK: true}
}

// armRootFreezeWatchdog thaws freeze gen after hold unless something thawed
// it first, and keeps trying until a FITHAW succeeds.
func armRootFreezeWatchdog(gen uint64, hold time.Duration) {
	go func() {
		time.Sleep(hold)
		for {
			freezeMu.Lock()
			if !rootFreezeHeld || freezeGen != gen {
				freezeMu.Unlock()
				return // thawed already, by the host or by a later freeze's watchdog
			}
			err := thawLocked()
			freezeMu.Unlock()
			if err == nil {
				log.Printf("[invm-agent] fs_freeze: watchdog thawed %s after %s — the caller never thawed it",
					freezeTarget, hold)
				return
			}
			// Nothing else can rescue the guest from here, so say so loudly.
			log.Printf("[invm-agent] fs_freeze: WATCHDOG THAW FAILED after %s: %v — the root "+
				"filesystem may still be frozen and writes will block; retrying in %s", hold, err, watchdogThawRetry)
			time.Sleep(watchdogThawRetry)
		}
	}()
}

// adoptRootFreeze takes over a root freeze the agent this one replaced left
// behind (rootFreezeMarker): it is frozen again in this agent's state, and
// its watchdog is re-armed for what is left of the hold. Called once at start.
func adoptRootFreeze() {
	b, err := os.ReadFile(rootFreezeMarker())
	if err != nil {
		return
	}
	left := time.Duration(0)
	if ns, perr := strconv.ParseInt(strings.TrimSpace(string(b)), 10, 64); perr == nil {
		left = time.Until(time.Unix(0, ns))
	}
	left = max(0, min(left, freezeMaxHold))
	freezeMu.Lock()
	rootFreezeHeld = true
	freezeGen++
	gen := freezeGen
	freezeMu.Unlock()
	log.Printf("[invm-agent] fs_freeze: adopted a root freeze from the previous agent; thawing it in %s unless the host does first", left)
	armRootFreezeWatchdog(gen, left)
}

// rootFrozen reports whether this agent holds a root freeze.
func rootFrozen() bool {
	freezeMu.Lock()
	defer freezeMu.Unlock()
	return rootFreezeHeld
}

func doFsThaw() resp {
	freezeMu.Lock()
	defer freezeMu.Unlock()
	if !rootFreezeHeld && volLegacyRootDisarm() {
		// Frozen through --vol-exec before this agent took over.
		if err := thawPath(freezeTarget); err != nil {
			return resp{OK: false, Error: err.Error()}
		}
		return resp{OK: true}
	}
	// FITHAW whether or not this agent knows of a freeze: one taken by an
	// agent that left no marker (or by anyone else) is thawed all the same,
	// and EINVAL, nothing frozen, is the state the caller wanted. The
	// watchdog may have got there first, and that must not read as failure.
	if err := thawLocked(); err != nil {
		return resp{OK: false, Error: err.Error()}
	}
	return resp{OK: true}
}

// thawLocked issues FITHAW. Only a thaw that worked clears the state: a
// failed one stays frozen, so the host's retry and the watchdog still thaw
// it, and no new freeze is taken over it. Caller holds freezeMu.
func thawLocked() error {
	if err := rootFreezeIoctl(fiThaw); err != nil {
		return err
	}
	if rootFreezeHeld {
		rootFreezeHeld = false
		freezeGen++
	}
	_ = os.Remove(rootFreezeMarker())
	return nil
}
