package main

// One volume whose disk stopped answering must not hold the freeze, thaw or
// watchdog of another. Nothing here freezes a real filesystem: the mount
// point, syncfs, FIFREEZE and FITHAW go through the seams in vol.go.

import (
	"math/rand"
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

// agent_upgrade refuses while a freeze is under way, not only once it is
// recorded: an exec mid-freeze left a filesystem frozen with no record or
// watchdog, or waited for good on a syncfs stuck in uninterruptible sleep.
func TestVolAnyFrozenCountsAFreezeUnderWay(t *testing.T) {
	const s = "pvinflight-1"
	dir := t.TempDir()
	release, entered := make(chan struct{}), make(chan struct{})
	var releaseOnce sync.Once
	unstick := func() { releaseOnce.Do(func() { close(release) }) }
	oldMP, oldSync, oldFreeze, oldThaw := volFreezeMountPoint, volSyncfs, volFIFreeze, volFIThaw
	volFreezeMountPoint = func(string) (string, resp, bool) { return dir, resp{}, true }
	volSyncfs = func(*os.File) error {
		close(entered)
		<-release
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
		if st := volFrozen[s]; st != nil {
			st.f.Close()
			delete(volFrozen, s)
		}
		volFreezeMu.Unlock()
	})
	done := make(chan resp, 1)
	go func() { done <- doVolFreeze(req{Op: "vol_freeze", Serial: s, FreezeTimeoutMs: 60_000}) }()
	<-entered
	got := make(chan bool, 1)
	go func() { got <- volAnyFrozen() }()
	select {
	case v := <-got:
		if !v {
			t.Fatal("volAnyFrozen = false while a freeze was in its syncfs: an upgrade would exec under it")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("volAnyFrozen blocked behind a freeze in its syncfs")
	}
	unstick()
	if r := <-done; !r.OK {
		t.Fatalf("freeze: %+v", r)
	}
	if !volAnyFrozen() {
		t.Fatal("volAnyFrozen = false with the freeze recorded")
	}
	if r := doVolThaw(req{Op: "vol_thaw", Serial: s}); !r.OK || volAnyFrozen() {
		t.Fatalf("thaw: %+v, anyFrozen=%v", r, volAnyFrozen())
	}
}

// Freeze, refreeze, thaw and watchdog thaws racing on the same and on
// different volumes, against a fake filesystem that tracks what is really
// frozen. Once quiet, nothing is frozen without a record (no watchdog would
// thaw it), no record outlives its hold, no FITHAW hits a closed file, and
// the per-volume lock table is empty again.
func TestVolFreezeThawRacesKeepRecords(t *testing.T) {
	serials := []string{"pvra-1", "pvrb-1", "pvrc-1"}
	dirs := map[string]string{}
	for _, s := range serials {
		dirs[s] = t.TempDir()
	}
	var mu sync.Mutex
	frozen := map[string]bool{} // by path
	oldMP, oldSync, oldFreeze, oldThaw := volFreezeMountPoint, volSyncfs, volFIFreeze, volFIThaw
	volFreezeMountPoint = func(s string) (string, resp, bool) { return dirs[s], resp{}, true }
	volSyncfs = func(*os.File) error { time.Sleep(time.Duration(rand.Intn(300)) * time.Microsecond); return nil }
	volFIFreeze = func(f *os.File) syscall.Errno {
		mu.Lock()
		defer mu.Unlock()
		if frozen[f.Name()] {
			return syscall.EBUSY
		}
		frozen[f.Name()] = true
		return 0
	}
	volFIThaw = func(f *os.File) syscall.Errno {
		if _, err := f.Stat(); err != nil {
			t.Errorf("FITHAW on a closed file: %v", err)
		}
		mu.Lock()
		defer mu.Unlock()
		if !frozen[f.Name()] {
			return syscall.EINVAL
		}
		frozen[f.Name()] = false
		return 0
	}
	volLegacyStateDirOverride = t.TempDir()
	t.Cleanup(func() {
		volFreezeMountPoint, volSyncfs, volFIFreeze, volFIThaw = oldMP, oldSync, oldFreeze, oldThaw
		volLegacyStateDirOverride = ""
	})
	var wg sync.WaitGroup
	for w := 0; w < 12; w++ {
		wg.Add(1)
		go func(w int) {
			defer wg.Done()
			r := rand.New(rand.NewSource(int64(w)))
			for i := 0; i < 400; i++ {
				s := serials[r.Intn(len(serials))]
				switch r.Intn(4) {
				case 0, 1:
					id := ""
					if r.Intn(2) == 0 {
						id = "fz-" + s
					}
					doVolFreeze(req{Op: "vol_freeze", Serial: s, FreezeID: id, Refreeze: id != "" && r.Intn(2) == 0, FreezeTimeoutMs: 1 + r.Intn(5)})
				case 2:
					doVolThaw(req{Op: "vol_thaw", Serial: s})
				case 3:
					volThawSerial(s, dirs[s])
				}
			}
		}(w)
	}
	wg.Wait()
	deadline := time.Now().Add(2 * time.Second) // watchdogs (holds of at most 5 ms) fire
	for {
		volFreezeMu.Lock()
		quiet := len(volFrozen) == 0 && len(volSerialMu) == 0 && volFreezing == 0
		volFreezeMu.Unlock()
		if quiet || time.Now().After(deadline) {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	mu.Lock()
	defer mu.Unlock()
	volFreezeMu.Lock()
	defer volFreezeMu.Unlock()
	for _, s := range serials {
		if frozen[dirs[s]] && volFrozen[s] == nil {
			t.Errorf("%s frozen with no record: no watchdog will thaw it", s)
		}
		if volFrozen[s] != nil {
			t.Errorf("%s still has a record after its watchdog's hold", s)
		}
	}
	if len(volSerialMu) != 0 || volFreezing != 0 {
		t.Errorf("per-volume locks left: %d, freezes counted under way: %d", len(volSerialMu), volFreezing)
	}
}
