package client2

import (
	"bytes"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

// An open on this mount after another mount grew a file sees the new size
// in its fstat, also when this mount's stream applied the change before the
// open while the kernel invalidation it queued has not been delivered yet
// (a busy notifier, or one a burst of events keeps behind): the kernel's
// attributes from a lookup before the change must not answer that fstat.
// Kernel attribute caching on, as the mount command sets it.
func TestFUSEOpenAfterAppliedGrowthSeesTheNewSize(t *testing.T) {
	m, cs := fuseClients(t, 2, func(c *Config) { c.AttrTimeout, c.EntryTimeout = time.Second, time.Second })
	a, b := m[0], m[1]
	pa, pb := filepath.Join(a, "f"), filepath.Join(b, "f")
	want := bytes.Repeat([]byte("x"), 100)
	if err := os.WriteFile(pa, want, 0o644); err != nil {
		t.Fatal(err)
	}
	for round := 0; round < 10; round++ {
		var st syscall.Stat_t
		deadline := time.Now().Add(5 * time.Second)
		for {
			if err := syscall.Stat(pb, &st); err == nil && st.Size == int64(len(want)) {
				break // b's kernel caches these attributes now
			}
			if time.Now().After(deadline) {
				t.Fatalf("round %d: b never saw size %d (has %d)", round, len(want), st.Size)
			}
			time.Sleep(5 * time.Millisecond)
		}
		ino := st.Ino
		cs[1].notif.holdQueue(true)
		want = append(want, bytes.Repeat([]byte{'a' + byte(round)}, 1000)...)
		if err := os.WriteFile(pa, want, 0o644); err != nil {
			t.Fatal(err)
		}
		for deadline := time.Now().Add(5 * time.Second); ; {
			if in := cs[1].cachedInode(ino); in != nil && in.Size == int64(len(want)) {
				break // b's stream applied the publish; its kernel was not told yet
			}
			if time.Now().After(deadline) {
				t.Fatalf("round %d: b's stream did not apply the publish", round)
			}
			time.Sleep(time.Millisecond)
		}
		fd, err := syscall.Open(pb, syscall.O_RDONLY, 0)
		if err != nil {
			t.Fatal(err)
		}
		var fst syscall.Stat_t
		syscall.Fstat(fd, &fst)
		buf := make([]byte, 2*len(want))
		n, _ := syscall.Read(fd, buf)
		syscall.Close(fd)
		cs[1].notif.holdQueue(false)
		if fst.Size != int64(len(want)) || !bytes.Equal(buf[:n], want) {
			t.Fatalf("round %d: open after the change: fstat size %d, read %d bytes; written %d", round, fst.Size, n, len(want))
		}
	}
}
