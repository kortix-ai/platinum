//go:build linux

package client2

import (
	"encoding/binary"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// Two mounts map one file shared and take turns changing it under a lock,
// as SQLite in WAL mode does with its -shm (a counter here, its WAL index
// header there). A write through the map dirties a page in the kernel and is
// never msync'd: the unlock must still bring it to the next holder, or that
// holder reads the old value and writes over the change. The maps and locks
// are another process's, as an application's are (a process's POSIX locks
// go with any close of the file, the mount's own included).
func TestFUSEMmapWriteReachesNextLockHolder(t *testing.T) {
	ms := fuseMounts(t, 2)
	if err := os.WriteFile(filepath.Join(ms[0], "shm"), make([]byte, 4096), 0o644); err != nil {
		t.Fatal(err)
	}
	time.Sleep(200 * time.Millisecond)
	cmd := exec.Command(os.Args[0], "-test.run=^TestFUSEMmapLockHelper$", "-test.count=1")
	cmd.Env = append(os.Environ(), "SFS_MMAP_HELPER="+strings.Join(ms, ","))
	out, err := cmd.CombinedOutput()
	if err != nil || !strings.Contains(string(out), "mmap-rounds-ok") {
		t.Fatalf("helper: %v\n%s", err, out)
	}
}

// TestFUSEMmapLockHelper is the application side of the test above.
func TestFUSEMmapLockHelper(t *testing.T) {
	env := os.Getenv("SFS_MMAP_HELPER")
	if env == "" {
		t.Skip("helper process of TestFUSEMmapWriteReachesNextLockHolder")
	}
	ms := strings.Split(env, ",")
	var maps [2][]byte
	var fds [2]*os.File
	for i, m := range ms {
		f, err := os.OpenFile(filepath.Join(m, "shm"), os.O_RDWR, 0)
		if err != nil {
			t.Fatal(err)
		}
		b, err := unix.Mmap(int(f.Fd()), 0, 4096, unix.PROT_READ|unix.PROT_WRITE, unix.MAP_SHARED)
		if err != nil {
			t.Fatal(err)
		}
		fds[i], maps[i] = f, b
	}
	rounds := 50
	if n, err := strconv.Atoi(os.Getenv("SFS_MMAP_ROUNDS")); err == nil {
		rounds = n
	}
	inflight := os.Getenv("SFS_MMAP_INFLIGHT") != ""
	for r := 0; r < rounds; r++ {
		for i := range ms {
			lk := unix.Flock_t{Type: unix.F_WRLCK}
			if err := unix.FcntlFlock(fds[i].Fd(), unix.F_SETLKW, &lk); err != nil {
				t.Fatal(err)
			}
			n := binary.LittleEndian.Uint32(maps[i])
			if want := uint32(2*r + i); n != want {
				t.Fatalf("round %d mount %d: read %d under the lock, want %d: the other mount's mapped write was lost", r, i, n, want)
			}
			binary.LittleEndian.PutUint32(maps[i], n+1)
			if inflight {
				// the kernel's writeback takes the page now (as its flusher
				// may at any time): its WRITE is still on the way at the unlock
				if err := unix.SyncFileRange(int(fds[i].Fd()), 0, 4096, unix.SYNC_FILE_RANGE_WRITE); err != nil {
					t.Fatal(err)
				}
			}
			lk.Type = unix.F_UNLCK
			if err := unix.FcntlFlock(fds[i].Fd(), unix.F_SETLK, &lk); err != nil {
				t.Fatal(err)
			}
		}
	}
	for i := range ms {
		unix.Munmap(maps[i])
		fds[i].Close()
	}
	fmt.Println("mmap-rounds-ok")
}
