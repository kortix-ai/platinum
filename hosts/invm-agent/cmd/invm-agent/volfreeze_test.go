package main

// vol_freeze around a FIFREEZE slowed by write-back. Nothing here freezes a
// real filesystem: the mount point, syncfs and FIFREEZE go through the seams
// in vol.go.

import (
	"os"
	"slices"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

// fakeVolFreeze points vol_freeze at a temp dir whose FIFREEZE blocks until
// release is closed, as one does while the kernel writes back a sustained
// writer's dirty pages. entered is closed when the first FIFREEZE starts.
func fakeVolFreeze(t *testing.T, serial string) (release, entered chan struct{}, calls *atomic.Int32) {
	t.Helper()
	mp := t.TempDir()
	release, entered = make(chan struct{}), make(chan struct{})
	calls = new(atomic.Int32)
	oldMP, oldSync, oldFreeze := volFreezeMountPoint, volSyncfs, volFIFreeze
	volFreezeMountPoint = func(string) (string, resp, bool) { return mp, resp{}, true }
	volSyncfs = func(*os.File) error { return nil }
	volFIFreeze = func(*os.File) syscall.Errno {
		if calls.Add(1) == 1 {
			close(entered)
		}
		<-release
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
	return release, entered, calls
}

// The host stops waiting for a freeze still in FIFREEZE and sends a
// refreeze. It waits behind that freeze and answers OK once the volume is
// frozen, without a second FIFREEZE; a plain freeze is still refused.
func TestVolRefreezeWaitsForSlowFreeze(t *testing.T) {
	const serial = "pvslowfreeze-1"
	release, entered, calls := fakeVolFreeze(t, serial)
	first, second := make(chan resp, 1), make(chan resp, 1)
	go func() { first <- doVolFreeze(req{Op: "vol_freeze", Serial: serial, FreezeTimeoutMs: 60_000}) }()
	<-entered
	go func() {
		second <- doVolFreeze(req{Op: "vol_freeze", Serial: serial, FreezeTimeoutMs: 60_000, Refreeze: true})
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
		t.Fatalf("FIFREEZE ran %d times, want once", n)
	}
	if r := doVolFreeze(req{Op: "vol_freeze", Serial: serial}); r.OK || r.Stderr != "already frozen" {
		t.Fatalf("plain freeze of a frozen volume: %+v, want refused already frozen", r)
	}
}

// A refreeze takes the freeze over: the earlier freeze's watchdog, armed
// for its own (shorter) hold, no longer thaws it.
func TestVolRefreezeRearmsWatchdog(t *testing.T) {
	const serial = "pvrearm-1"
	release, _, _ := fakeVolFreeze(t, serial)
	close(release)
	if r := doVolFreeze(req{Op: "vol_freeze", Serial: serial, FreezeTimeoutMs: 150}); !r.OK {
		t.Fatalf("freeze: %+v", r)
	}
	if r := doVolFreeze(req{Op: "vol_freeze", Serial: serial, FreezeTimeoutMs: 60_000, Refreeze: true}); !r.OK {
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
