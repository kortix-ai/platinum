package main

// One volume whose disk stopped answering must not hold the freeze, thaw or
// watchdog of another. Nothing here freezes a real filesystem: the mount
// point, syncfs, FIFREEZE and FITHAW go through the seams in vol.go.

import (
	"os"
	"path/filepath"
	"sync"
	"syscall"
	"testing"
	"time"
)

func TestVolStuckFreezeHoldsOnlyItsOwnVolume(t *testing.T) {
	const stuck, other = "pvstuckdisk-1", "pvhealthy-1"
	dirs := map[string]string{stuck: t.TempDir(), other: t.TempDir()}
	release, entered := make(chan struct{}), make(chan struct{})
	var releaseOnce sync.Once
	unstick := func() { releaseOnce.Do(func() { close(release) }) }
	oldMP, oldSync, oldFreeze, oldThaw := volFreezeMountPoint, volSyncfs, volFIFreeze, volFIThaw
	volFreezeMountPoint = func(serial string) (string, resp, bool) { return dirs[serial], resp{}, true }
	// The stuck volume's write-back never returns, as when the server behind
	// its block device is gone: syncfs sits in uninterruptible sleep.
	volSyncfs = func(f *os.File) error {
		if filepath.Clean(f.Name()) == filepath.Clean(dirs[stuck]) {
			close(entered)
			<-release
		}
		return nil
	}
	volFIFreeze = func(*os.File) syscall.Errno { return 0 }
	volFIThaw = func(*os.File) syscall.Errno { return 0 }
	volLegacyStateDirOverride = t.TempDir()
	t.Cleanup(func() {
		unstick()
		volFreezeMountPoint, volSyncfs, volFIFreeze, volFIThaw = oldMP, oldSync, oldFreeze, oldThaw
		volLegacyStateDirOverride = ""
		volFreezeMu.Lock()
		for _, s := range []string{stuck, other} {
			if st := volFrozen[s]; st != nil {
				st.f.Close()
				delete(volFrozen, s)
			}
		}
		volFreezeMu.Unlock()
	})

	stuckDone := make(chan resp, 1)
	go func() { stuckDone <- doVolFreeze(req{Op: "vol_freeze", Serial: stuck, FreezeTimeoutMs: 60_000}) }()
	<-entered

	within := func(what string, f func() resp) {
		t.Helper()
		done := make(chan resp, 1)
		go func() { done <- f() }()
		select {
		case r := <-done:
			if !r.OK {
				t.Fatalf("%s: %+v", what, r)
			}
		case <-time.After(2 * time.Second):
			t.Fatalf("%s waited on another volume's stuck freeze", what)
		}
	}
	within("freeze of a healthy volume", func() resp {
		return doVolFreeze(req{Op: "vol_freeze", Serial: other, FreezeTimeoutMs: 60_000})
	})
	within("thaw of a healthy volume", func() resp { return doVolThaw(req{Op: "vol_thaw", Serial: other}) })

	// The watchdog is the guest's own way out when the host never thaws: it
	// must not queue behind the stuck volume either.
	within("short freeze of a healthy volume", func() resp {
		return doVolFreeze(req{Op: "vol_freeze", Serial: other, FreezeTimeoutMs: 100})
	})
	deadline := time.Now().Add(2 * time.Second)
	for volFrozenState(other) != nil {
		if time.Now().After(deadline) {
			t.Fatal("the healthy volume's watchdog did not thaw it while another volume's freeze was stuck")
		}
		time.Sleep(20 * time.Millisecond)
	}
	volLockSerial(other)() // the watchdog has finished its thaw

	unstick()
	if r := <-stuckDone; !r.OK {
		t.Fatalf("stuck freeze, once its disk answered: %+v", r)
	}
	if r := doVolThaw(req{Op: "vol_thaw", Serial: stuck}); !r.OK {
		t.Fatalf("thaw: %+v", r)
	}
}
