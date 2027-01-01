package nodefs

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// A guest keeps a file open and coordinates through locks, as SQLite does
// with its database. Another writer changes the file on the host with no
// notification to this guest (a shared volume's change made on another
// host reaches this host's client, not this guest). Once the guest is
// granted a lock it must read the new bytes, not the pages it cached, or
// its read-modify-write under the lock drops the other writer's change.
func TestLockGrantDropsPagesAnotherWriterChanged(t *testing.T) {
	needFuse(t)
	root := t.TempDir()
	g := mountGuest(t, newTestHub(), Options{Root: root})
	host := filepath.Join(root, "db")
	a, b := bytes.Repeat([]byte("A"), 8192), bytes.Repeat([]byte("B"), 8192)
	if err := os.WriteFile(host, a, 0o644); err != nil {
		t.Fatal(err)
	}
	fd, err := openFd(g.path("db"), unix.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer unix.Close(fd)
	lock := func(typ int16) {
		t.Helper()
		if err := unix.FcntlFlock(uintptr(fd), unix.F_SETLKW, &unix.Flock_t{Type: typ}); err != nil {
			t.Fatal(err)
		}
	}
	read := func() []byte {
		t.Helper()
		buf := make([]byte, 8192)
		n, err := unix.Pread(fd, buf, 0)
		if err != nil {
			t.Fatal(err)
		}
		return buf[:n]
	}

	lock(unix.F_WRLCK)
	if got := read(); !bytes.Equal(got, a) { // the guest caches these pages
		t.Fatalf("first read %q...", got[:8])
	}
	lock(unix.F_UNLCK)

	time.Sleep(20 * time.Millisecond)            // a later clock tick than the unlock
	hf, err := os.OpenFile(host, os.O_WRONLY, 0) // in place: same size
	if err != nil {
		t.Fatal(err)
	}
	if _, err := hf.WriteAt(b, 0); err != nil {
		t.Fatal(err)
	}
	hf.Close()

	lock(unix.F_RDLCK)
	if got := read(); !bytes.Equal(got, b) {
		t.Fatalf("read %q... under the lock, want the other writer's B", got[:8])
	}
	lock(unix.F_UNLCK)

	// Nothing changed since this guest unlocked: its pages are kept.
	lock(unix.F_RDLCK)
	if got := read(); !bytes.Equal(got, b) {
		t.Fatalf("read %q... under the second lock", got[:8])
	}
	lock(unix.F_UNLCK)
}
