//go:build linux

package client2

import (
	"encoding/binary"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// Two mounts change different bytes of one mapped page at the same time,
// each under its own byte-range lock (SQLite: a reader sets its read mark
// under READ(i) while the writer rewrites the WAL index header under
// WRITE, both in the -shm's first page). Neither change may be lost.
func TestFUSEMmapDisjointBytesUnderDisjointLocks(t *testing.T) {
	ms := fuseMounts(t, 2)
	if err := os.WriteFile(filepath.Join(ms[0], "shm"), make([]byte, 4096), 0o644); err != nil {
		t.Fatal(err)
	}
	time.Sleep(200 * time.Millisecond)
	cmd := exec.Command(os.Args[0], "-test.run=^TestFUSEMmapDisjointHelper$", "-test.count=1")
	cmd.Env = append(os.Environ(), "SFS_MMAP_HELPER="+strings.Join(ms, ","))
	out, err := cmd.CombinedOutput()
	if err != nil || !strings.Contains(string(out), "mmap-disjoint-ok") {
		t.Fatalf("helper: %v\n%s", err, out)
	}
}

func TestFUSEMmapDisjointHelper(t *testing.T) {
	env := os.Getenv("SFS_MMAP_HELPER")
	if env == "" {
		t.Skip("helper process")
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
	lock := func(i int, typ int16) {
		lk := unix.Flock_t{Type: typ, Start: int64(1000 + i), Len: 1}
		cmd := unix.F_SETLKW
		if typ == unix.F_UNLCK {
			cmd = unix.F_SETLK
		}
		if err := unix.FcntlFlock(fds[i].Fd(), cmd, &lk); err != nil {
			t.Fatal(err)
		}
	}
	const rounds = 30
	for r := 0; r < rounds; r++ {
		lock(0, unix.F_WRLCK)
		lock(1, unix.F_WRLCK)
		for i := range ms {
			off := 8 * i
			n := binary.LittleEndian.Uint32(maps[i][off:])
			if n != uint32(r) {
				t.Fatalf("round %d mount %d: its own counter reads %d, want %d", r, i, n, r)
			}
			binary.LittleEndian.PutUint32(maps[i][off:], n+1)
		}
		lock(0, unix.F_UNLCK)
		lock(1, unix.F_UNLCK)
	}
	for i := range ms {
		unix.Munmap(maps[i])
		fds[i].Close()
	}
	fmt.Println("mmap-disjoint-ok")
}
