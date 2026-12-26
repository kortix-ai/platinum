package main

// Reaped jaildirs are deleted off the heartbeat goroutine.
//
// resp.ReapDisk used to os.RemoveAll(vms/<sid>) inline in the beat. Freeing the
// extents of a multi-GB jail (rootfs, memory dump) on a loaded host takes tens of
// seconds per beat, longer than the regional-cache grant TTL and the CP's
// heartbeat staleness window: the grant lapsed (L2 reads and fills fell back to
// S3) and the CP marked the host heartbeat_stale while the agent was only busy
// deleting.
//
// The beat now renames vms/<sid> to a sibling vms-trash/<sid>.<unixnano>. Same
// filesystem, so the rename is O(1). vms-trash is OUTSIDE vms/ because the boot
// readers iterate every directory in vms/ without an sbx_ filter. One background
// worker deletes tombstones sequentially; the trash directory itself is the queue,
// so a crash mid-delete is finished by the boot sweep.
// Serialized template eviction uses this same queue with tpl_ random tombstones.

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const jailTrashDirName = "vms-trash"

var (
	jailTrashKick       = make(chan struct{}, 1)
	jailTrashMountInfo  = "/proc/self/mountinfo" // test-injectable
	templateTombstoneRe = regexp.MustCompile(`^tpl_[A-Z2-7]{26}$`)
	jailTombstoneRe     = regexp.MustCompile(`^sbx_[A-Z0-9]+\.[0-9]+$`)
)

// trashJailDir moves dataRoot/vms/<sid> into dataRoot/vms-trash and wakes the
// deleter. moved=false with a nil error means the dir is gone without a
// tombstone (already missing, or deleted inline on EXDEV); the caller releases
// the IP hold, as RemoveAll did. Any error means the
// dir is still in vms/: the caller keeps the hold and the CP re-offers it.
func trashJailDir(sid string) (moved bool, err error) {
	if !sbxDirRe.MatchString(sid) {
		return false, fmt.Errorf("refusing to reap non-sandbox name %q", sid)
	}
	src := filepath.Join(dataRoot, "vms", sid)
	if _, err := os.Lstat(src); err != nil {
		if os.IsNotExist(err) {
			return false, nil
		}
		return false, err
	}
	// sweepOrphanCH kills any tracked VM whose jaildir vanished, so a live or
	// recovering sandbox is never moved, whatever the CP's keep-set said.
	vmsMu.Lock()
	_, tracked := vms[sid]
	vmsMu.Unlock()
	if tracked || isPendingRecovery(sid) {
		return false, fmt.Errorf("%s is live on this host; not reaping", sid)
	}
	// Both probes fail closed: an unreadable /proc or mountinfo cannot prove
	// the jail is dead, and the control plane re-offers the id next beat.
	if pid, ok := chPidForSock(filepath.Join(src, "api.sock")); !ok || pid > 0 {
		return false, fmt.Errorf("%s: a hypervisor may still be bound to it; not reaping", sid)
	}
	if mounted, ok := mountedUnder(src); !ok || mounted {
		return false, fmt.Errorf("%s may have a mount under it; not reaping", sid)
	}
	trash := filepath.Join(dataRoot, jailTrashDirName)
	if err := os.MkdirAll(trash, chPerVMPrivateDirPerm()); err != nil {
		return false, err
	}
	dst := filepath.Join(trash, sid+"."+strconv.FormatInt(time.Now().UnixNano(), 10))
	if err := os.Rename(src, dst); err != nil {
		if errors.Is(err, syscall.EXDEV) {
			log.Printf("[jail-trash] WARNING vms-trash is on a different filesystem than vms; deleting %s inline on the heartbeat", sid)
			return false, os.RemoveAll(src)
		}
		return false, err
	}
	kickJailTrash()
	return true, nil
}

// trashStopSnapDir moves a sandbox's previous stop-snap dir into vms-trash, for
// a stop about to write a fresh one. Deleting it inline sat on every stop: the
// old memory image's extents (reflink-shared with an upload clone while one is
// in flight) took 61-465 ms to free on prod (bpftrace on unlinkat, node-4,
// 2026-10-29), and one stop's whole 486 ms prepare phase was that unlink. Nothing
// reads the old image by path after this point; an fd held on it (an on-demand
// restore) keeps working, as it did across the unlink. Deleted inline when the
// rename cannot be made.
func trashStopSnapDir(sid, snapDir string) error {
	if _, err := os.Lstat(snapDir); err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	trash := filepath.Join(dataRoot, jailTrashDirName)
	if err := os.MkdirAll(trash, chPerVMPrivateDirPerm()); err == nil {
		dst := filepath.Join(trash, sid+"."+strconv.FormatInt(time.Now().UnixNano(), 10))
		if err := os.Rename(snapDir, dst); err == nil {
			kickJailTrash()
			return nil
		}
	}
	return os.RemoveAll(snapDir)
}

// mountedUnder reports whether any mount target is dir or lies beneath it, so a
// bind mount is never carried into the trash and recursively deleted there.
// ok is false when mountinfo cannot be read.
func mountedUnder(dir string) (mounted, ok bool) {
	targets, err := mountTargetsUnder(jailTrashMountInfo, dir)
	if err != nil {
		return false, false
	}
	return len(targets) > 0, true
}

// unescapeMountInfo decodes the \NNN octal escapes mountinfo uses for space,
// tab, newline and backslash.
func unescapeMountInfo(s string) string {
	if !strings.Contains(s, `\`) {
		return s
	}
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		if s[i] == '\\' && i+3 < len(s) {
			if n, err := strconv.ParseUint(s[i+1:i+4], 8, 8); err == nil {
				b.WriteByte(byte(n))
				i += 3
				continue
			}
		}
		b.WriteByte(s[i])
	}
	return b.String()
}

func kickJailTrash() {
	select {
	case jailTrashKick <- struct{}{}:
	default:
	}
}

// jailTrashLoop is the single deleter. It sweeps at boot (crash leftovers), on
// every kick, and every 10 min (retries of tombstones that failed to delete).
func jailTrashLoop(ctx context.Context) {
	kickJailTrash()
	t := time.NewTicker(10 * time.Minute)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-jailTrashKick:
		case <-t.C:
		}
		sweepJailTrash()
	}
}

// sweepJailTrash deletes every tombstone in vms-trash, one at a time. Entries
// that are not tombstones this agent wrote are left alone.
func sweepJailTrash() (deleted int) {
	trash := filepath.Join(dataRoot, jailTrashDirName)
	entries, err := os.ReadDir(trash)
	if err != nil {
		if !os.IsNotExist(err) {
			log.Printf("[jail-trash] read %s: %v", trash, err)
		}
		return 0
	}
	// Under PT_TEARDOWN_YIELD a sandbox tombstone may wait (below), so the ones
	// that never wait go first and the rest oldest first: a template's eviction
	// is never held behind a burst's deletes, and each wait is the oldest's.
	if teardownYieldOn() {
		sort.SliceStable(entries, func(a, b int) bool {
			ta, oka := tombstoneTrashedAt(entries[a].Name())
			tb, okb := tombstoneTrashedAt(entries[b].Name())
			if oka != okb {
				return !oka
			}
			return oka && ta.Before(tb)
		})
	}
	for _, e := range entries {
		name := e.Name()
		if !jailTombstoneRe.MatchString(name) && !templateTombstoneRe.MatchString(name) {
			log.Printf("[jail-trash] leaving unexpected entry %s", name)
			continue
		}
		// PT_TEARDOWN_YIELD=1: freeing a sandbox jail's extents waits while VMs
		// are coming up on this host, bounded from when it was trashed
		// (teardown_yield.go). A template's tombstone (eviction under disk
		// pressure) never waits.
		if at, ok := tombstoneTrashedAt(name); ok {
			awaitTeardownTurn(at)
		}
		start := time.Now()
		if err := os.RemoveAll(filepath.Join(trash, name)); err != nil {
			log.Printf("[jail-trash] %s not deleted (will retry): %v", name, err)
			continue
		}
		deleted++
		if d := time.Since(start); d > 2*time.Second {
			log.Printf("[jail-trash] deleted %s in %s", name, d.Round(time.Millisecond))
		}
	}
	if deleted > 0 {
		log.Printf("[jail-trash] deleted %d reaped jaildir(s)", deleted)
	}
	return deleted
}
