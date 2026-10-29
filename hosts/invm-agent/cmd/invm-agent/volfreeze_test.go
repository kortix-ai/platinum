package main

// vol_freeze around a FIFREEZE slowed by write-back. Nothing here freezes a
// real filesystem: the mount point, syncfs and FIFREEZE go through the seams
// in vol.go.

import (
	"os"
	"slices"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

// fakeVolFreeze points vol_freeze at a temp dir whose FIFREEZE blocks until
// release is closed, as one does while the kernel writes back a sustained
// writer's dirty pages. entered is closed when the first FIFREEZE starts.
// kfrozen is the kernel's view: FIFREEZE of a frozen filesystem is EBUSY,
// and calls counts only the FIFREEZEs that froze.
func fakeVolFreeze(t *testing.T, serial string) (release, entered chan struct{}, calls *atomic.Int32, kfrozen *atomic.Bool) {
	t.Helper()
	mp := t.TempDir()
	release, entered = make(chan struct{}), make(chan struct{})
	calls, kfrozen = new(atomic.Int32), new(atomic.Bool)
	var once sync.Once
	oldMP, oldSync, oldFreeze := volFreezeMountPoint, volSyncfs, volFIFreeze
	volFreezeMountPoint = func(string) (string, resp, bool) { return mp, resp{}, true }
	volSyncfs = func(*os.File) error { return nil }
	volFIFreeze = func(*os.File) syscall.Errno {
		if kfrozen.Load() {
			return syscall.EBUSY
		}
		once.Do(func() { close(entered) })
		<-release
		calls.Add(1)
		kfrozen.Store(true)
		return 0
	}
	volLegacyStateDirOverride = t.TempDir()
	t.Cleanup(func() {
		volFreezeMountPoint, volSyncfs, volFIFreeze = oldMP, oldSync, oldFreeze
		volLegacyStateDirOverride = ""
		volFreezeMu.Lock()
		if st := volFrozen[serial]; st != nil {
			st.f.Close()
			delete(volFrozen, serial)
		}
		volFreezeMu.Unlock()
	})
	return release, entered, calls, kfrozen
}

// The host stops waiting for a freeze still in FIFREEZE and sends a
// refreeze. It waits behind that freeze and answers OK once the volume is
// frozen, without a second FIFREEZE; a plain freeze is still refused.
func TestVolRefreezeWaitsForSlowFreeze(t *testing.T) {
	const serial = "pvslowfreeze-1"
	release, entered, calls, _ := fakeVolFreeze(t, serial)
	first, second := make(chan resp, 1), make(chan resp, 1)
	go func() {
		first <- doVolFreeze(req{Op: "vol_freeze", Serial: serial, FreezeTimeoutMs: 60_000, FreezeID: "a1"})
	}()
	<-entered
	go func() {
		second <- doVolFreeze(req{Op: "vol_freeze", Serial: serial, FreezeTimeoutMs: 60_000, Refreeze: true, FreezeID: "a1"})
	}()
	select {
	case r := <-second:
		t.Fatalf("refreeze answered %+v while the freeze was still writing back", r)
	case <-time.After(100 * time.Millisecond):
	}
	close(release)
	if r := <-first; !r.OK {
		t.Fatalf("first freeze: %+v", r)
	}
	if r := <-second; !r.OK {
		t.Fatalf("refreeze behind a slow freeze: %+v, want OK", r)
	}
	if !slices.Contains(guestCaps(), "vol1.refreeze") {
		t.Fatal("agent_info does not advertise vol1.refreeze")
	}
	if n := calls.Load(); n != 1 {
		t.Fatalf("FIFREEZE froze %d times, want once", n)
	}
	if r := doVolFreeze(req{Op: "vol_freeze", Serial: serial}); r.OK || r.Stderr != "already frozen" {
		t.Fatalf("plain freeze of a frozen volume: %+v, want refused already frozen", r)
	}
}

// A refreeze takes the freeze over: the earlier freeze's watchdog, armed
// for its own (shorter) hold, no longer thaws it.
func TestVolRefreezeRearmsWatchdog(t *testing.T) {
	const serial = "pvrearm-1"
	release, _, _, _ := fakeVolFreeze(t, serial)
	close(release)
	if r := doVolFreeze(req{Op: "vol_freeze", Serial: serial, FreezeTimeoutMs: 150, FreezeID: "b1"}); !r.OK {
		t.Fatalf("freeze: %+v", r)
	}
	if r := doVolFreeze(req{Op: "vol_freeze", Serial: serial, FreezeTimeoutMs: 60_000, Refreeze: true, FreezeID: "b1"}); !r.OK {
		t.Fatalf("refreeze: %+v", r)
	}
	time.Sleep(400 * time.Millisecond)
	volFreezeMu.Lock()
	held := volFrozen[serial] != nil
	volFreezeMu.Unlock()
	if !held {
		t.Fatal("the first freeze's watchdog thawed a freeze the refreeze took over")
	}
}

// A filesystem thawed outside this agent (fsfreeze -u in the guest) while
// the agent still records it frozen is frozen again by a refreeze, not
// reported frozen on the strength of the record.
func TestVolRefreezeAfterOutOfBandThaw(t *testing.T) {
	const serial = "pvoob-1"
	release, _, calls, kfrozen := fakeVolFreeze(t, serial)
	close(release)
	if r := doVolFreeze(req{Op: "vol_freeze", Serial: serial, FreezeTimeoutMs: 60_000, FreezeID: "c1"}); !r.OK {
		t.Fatalf("freeze: %+v", r)
	}
	kfrozen.Store(false)
	if r := doVolFreeze(req{Op: "vol_freeze", Serial: serial, FreezeTimeoutMs: 60_000, Refreeze: true, FreezeID: "c1"}); !r.OK {
		t.Fatalf("refreeze: %+v", r)
	}
	if !kfrozen.Load() || calls.Load() != 2 {
		t.Fatalf("frozen=%v freezes=%d, want the refreeze to freeze the thawed filesystem again", kfrozen.Load(), calls.Load())
	}
}

// A refreeze keeps only the freeze it names. A freeze held under another id,
// or none (a pause's, or one from another host process), may have a thaw
// still queued to end it: it is refused "already frozen", so the host thaws
// and freezes again, and nothing reaches the filesystem's FIFREEZE.
func TestVolRefreezeKeepsOnlyItsOwnFreeze(t *testing.T) {
	const serial = "pvown-1"
	release, _, calls, _ := fakeVolFreeze(t, serial)
	close(release)
	if r := doVolFreeze(req{Op: "vol_freeze", Serial: serial, FreezeTimeoutMs: 60_000}); !r.OK {
		t.Fatalf("untagged freeze: %+v", r)
	}
	for _, id := range []string{"", "other"} {
		if r := doVolFreeze(req{Op: "vol_freeze", Serial: serial, FreezeTimeoutMs: 60_000, Refreeze: true, FreezeID: id}); r.OK || r.Stderr != "already frozen" {
			t.Fatalf("refreeze %q of an untagged freeze: %+v, want refused already frozen", id, r)
		}
	}
	volFreezeMu.Lock()
	volFrozen[serial].id = "d1"
	volFreezeMu.Unlock()
	if r := doVolFreeze(req{Op: "vol_freeze", Serial: serial, FreezeTimeoutMs: 60_000, Refreeze: true, FreezeID: "d2"}); r.OK || r.Stderr != "already frozen" {
		t.Fatalf("refreeze under another id: %+v, want refused already frozen", r)
	}
	if n := calls.Load(); n != 1 {
		t.Fatalf("FIFREEZE froze %d times, want once", n)
	}
}
