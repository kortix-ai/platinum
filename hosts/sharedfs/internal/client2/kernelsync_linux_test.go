//go:build linux

package client2

import (
	"encoding/binary"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

// The kernel sync ahead of an unlock (kernelsync.go) is slow or fails
// while a write through a shared map is still on its way to the mount (the
// kernel's writeback took the page, its WRITE not here yet). The unlock
// must still not let the next holder in before that write is here: every
// round's change reaches the other mount, and a third mount that took no
// part reads the last one.
func TestFUSEMmapWriteReachesNextLockHolderSlowSync(t *testing.T) {
	for _, tc := range []struct {
		name string
		hook func(n int64) error
	}{
		// no answer within the wait (shortened to nothing here, so the
		// write still on its way is not caught by chance): the sync lands later
		{"timeout", func(int64) error { time.Sleep(50 * time.Millisecond); return nil }},
		// the first try of a sync fails (the path is not the file now)
		{"error", func(n int64) error {
			if n%2 == 1 {
				return syscall.ENOENT
			}
			return nil
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var calls atomic.Int64
			hook := func(uint64) error { return tc.hook(calls.Add(1)) }
			wait := kernelSyncWait.Load()
			kernelSyncHook.Store(&hook)
			kernelSyncWait.Store(int64(time.Microsecond))
			t.Cleanup(func() { kernelSyncHook.Store(nil); kernelSyncWait.Store(wait) })
			ms := fuseMounts(t, 3)
			if err := os.WriteFile(filepath.Join(ms[0], "shm"), make([]byte, 4096), 0o644); err != nil {
				t.Fatal(err)
			}
			time.Sleep(200 * time.Millisecond)
			const rounds = 100
			cmd := exec.Command(os.Args[0], "-test.run=^TestFUSEMmapLockHelper$", "-test.count=1")
			cmd.Env = append(os.Environ(), "SFS_MMAP_HELPER="+strings.Join(ms[:2], ","),
				"SFS_MMAP_INFLIGHT=1", "SFS_MMAP_ROUNDS="+strconv.Itoa(rounds))
			out, err := cmd.CombinedOutput()
			if err != nil || !strings.Contains(string(out), "mmap-rounds-ok") {
				t.Fatalf("helper: %v\n%s", err, out)
			}
			if calls.Load() == 0 {
				t.Fatal("no kernel sync ran")
			}
			var got uint32
			for k := 0; k < 50; k++ { // the last close's publish may still be on its way
				b, err := os.ReadFile(filepath.Join(ms[2], "shm"))
				if err == nil && len(b) >= 4 {
					if got = binary.LittleEndian.Uint32(b); got == 2*rounds {
						return
					}
				}
				time.Sleep(100 * time.Millisecond)
			}
			t.Fatalf("a third mount reads %d, want %d", got, 2*rounds)
		})
	}
}

// The kernel opens a mounted file by its handle (the sync a release does
// without a path walk): nil for an inode it has, ESTALE for one it has not,
// never errNoHandle (which would mean the path walk after all).
func TestFUSESyncByHandle(t *testing.T) {
	ms := fuseMounts(t, 1)
	p := filepath.Join(ms[0], "f")
	f, err := os.Create(p)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if _, err := f.WriteString("x"); err != nil {
		t.Fatal(err)
	}
	var st syscall.Stat_t
	if err := syscall.Fstat(int(f.Fd()), &st); err != nil {
		t.Fatal(err)
	}
	if err := syncHandle(ms[0], st.Ino); err != nil {
		t.Fatalf("by handle: %v", err)
	}
	if err := syncHandle(ms[0], st.Ino+1<<40); err != syscall.ESTALE {
		t.Fatalf("unknown inode by handle: %v, want ESTALE", err)
	}
}

// An unlock that waits for the kernel's pages comes back once they are
// published and the lock is gone, with what became of them. It came back at
// once, with no error: a program that saw it go through could lose what it
// had written under the lock, or find it still held.
func TestFUSEUnlockWaitsForItsPages(t *testing.T) {
	hook := func(uint64) error { time.Sleep(300 * time.Millisecond); return nil }
	wait := kernelSyncWait.Load()
	kernelSyncHook.Store(&hook)
	kernelSyncWait.Store(int64(time.Microsecond))
	t.Cleanup(func() { kernelSyncHook.Store(nil); kernelSyncWait.Store(wait) })
	ms := fuseMountsX(t, 2, "pubfault,-wbehind")
	if err := os.WriteFile(filepath.Join(ms[1], "f"), []byte("old."), 0o644); err != nil {
		t.Fatal(err)
	}
	time.Sleep(200 * time.Millisecond)
	open := func(m string) int {
		fd, err := syscall.Open(filepath.Join(m, "f"), syscall.O_RDWR, 0)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { syscall.Close(fd) })
		return fd
	}
	const ofdSetlk = 37
	lock := func(fd int, typ int16) error {
		return syscall.FcntlFlock(uintptr(fd), ofdSetlk, &syscall.Flock_t{Type: typ, Len: 1})
	}
	a, b := open(ms[0]), open(ms[1])
	for _, fault := range []bool{false, true} {
		if err := lock(a, syscall.F_WRLCK); err != nil {
			t.Fatal(err)
		}
		if _, err := syscall.Pwrite(a, []byte("new."), 0); err != nil {
			t.Fatal(err)
		}
		if fault { // no publish works from here on
			dirs, _ := filepath.Glob(filepath.Join(filepath.Dir(t.TempDir()), "*"))
			for _, d := range dirs {
				os.WriteFile(filepath.Join(d, "pubfault"), nil, 0o600)
			}
			if err := lock(a, syscall.F_UNLCK); err == nil {
				t.Error("the unlock says nothing of the publish that failed")
			}
			return
		}
		if err := lock(a, syscall.F_UNLCK); err != nil {
			t.Errorf("unlock: %v", err)
		}
		if err := lock(b, syscall.F_WRLCK); err != nil {
			t.Errorf("the other mount's lock right after the unlock: %v", err)
		}
		if err := lock(b, syscall.F_UNLCK); err != nil {
			t.Fatal(err)
		}
	}
}
