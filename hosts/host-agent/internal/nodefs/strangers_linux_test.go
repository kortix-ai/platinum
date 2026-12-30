package nodefs

import (
	"encoding/binary"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// A guest holds the lease on a directory, so its pages of the files in there
// stay from one lock, or open, to the next. A lease goes by the directory. So
// another guest, of this host or of another, may change such a file and not
// touch the directory: it opened the file before it was moved there, or it
// found the file elsewhere while it was not there, or under a second name. The
// guest must read that change all the same. (Without the notifications that
// come some time later: they promise nothing.)
func TestAFileUnderALeaseChangedFromElsewhere(t *testing.T) {
	for _, where := range []string{"this host", "another host"} {
		t.Run(where, func(t *testing.T) {
			start := sharedfsRig(t)
			root, hub := start("a").mnt, newTestHub()
			b := mountGuest(t, hub, Options{Root: root})
			if where != "this host" {
				root, hub = start("b").mnt, newTestHub()
			}
			a := mountGuest(t, hub, Options{Root: root})
			notifyOff.Store(true)
			t.Cleanup(func() { notifyOff.Store(false) })
			if err := os.Mkdir(b.path("pub"), 0o755); err != nil {
				t.Fatal(err)
			}
			for i, way := range []string{"open there since before it came in", "while it was out", "by a second name",
				"while it was out, by links", "open there, under its first name, which is gone",
				"open there since before it came in, cut", "by a second name, cut"} {
				if i == 4 && where != "this host" {
					continue // the metadata service has no directory of such a file, and ends no lease for it
				}
				for k, by := range []string{"lock", "open"} {
					t.Run(way+", seen by the next "+by, func(t *testing.T) {
						for try := 0; ; try++ {
							kept := changedFromElsewhere(t, a, b, way, by, fmt.Sprintf("n%d%d%d", i, k, try))
							if kept || where != "this host" {
								return // the metadata service ends the lease for another host
							}
							if try == 20 {
								t.Fatal("the lease never lasted")
							}
						}
					})
				}
			}
		})
	}
}

// changedFromElsewhere lets a change a file in b's directory, and b look at it.
// kept: b had the lease all the time.
func changedFromElsewhere(t *testing.T, a, b *guest, way, by, name string) (kept bool) {
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	dir := leasedDir(t, b, "r"+name)
	rel, err := filepath.Rel(b.mnt, dir)
	must(err)
	in, out := filepath.Join(dir, name), filepath.Join("pub", name)

	// b looks at both numbers, a changes the second.
	look := func(fd int) uint64 {
		t.Helper()
		if by == "lock" {
			lockPart(t, fd, 0, unix.F_RDLCK)
			defer lockPart(t, fd, 0, unix.F_UNLCK)
		} else {
			fd = mustOpen(t, in, unix.O_RDWR)
			defer unix.Close(fd)
		}
		var v [16]byte
		if _, err := unix.Pread(fd, v[:], 0); err != nil {
			t.Fatal(err)
		}
		return binary.LittleEndian.Uint64(v[8:])
	}
	theirs := func() (fd int) {
		t.Helper()
		waitFor(t, "the file's name", 5*time.Second, func() bool {
			fd, err = openFd(a.path(out), unix.O_RDWR, 0)
			return err == nil
		})
		return fd
	}
	change := func(fd int) {
		t.Helper()
		addTo(t, fd, 1)
		must(unix.Close(fd))
	}
	open := func() (fd int) {
		t.Helper()
		if fd = mustOpen(t, in, unix.O_RDWR); by != "lock" {
			unix.Close(fd)
			return -1
		}
		t.Cleanup(func() { unix.Close(fd) })
		return fd
	}

	cut := func(f func(size int64) error) { // the first number stays
		t.Helper()
		must(f(8))
		must(f(16))
	}

	var fd int
	want, one := uint64(1), []byte{8: 1, 15: 0}
	lease := b.sess.soleLease(rel)
	switch way {
	case "open there since before it came in":
		must(writeFile(b.path(out), make([]byte, 16), 0o644))
		theirs := theirs()
		must(os.Rename(b.path(out), in))
		fd = open()
		look(fd)
		look(fd) // from here on its pages are kept
		change(theirs)
	case "while it was out":
		must(writeFile(in, make([]byte, 16), 0o644))
		fd = open()
		look(fd)
		look(fd)
		must(os.Rename(in, b.path(out)))
		change(theirs())
		must(os.Rename(b.path(out), in))
	case "by a second name":
		must(writeFile(in, make([]byte, 16), 0o644))
		fd = open()
		look(fd)
		look(fd)
		must(os.Link(in, b.path(out)))
		change(theirs())
		must(os.Remove(a.path(out)))
	case "while it was out, by links":
		must(writeFile(in, make([]byte, 16), 0o644))
		fd = open()
		look(fd)
		look(fd)
		must(os.Link(in, b.path(out)))
		must(os.Remove(in))
		change(theirs())
		must(os.Link(b.path(out), in))
		must(os.Remove(b.path(out)))
	case "open there, under its first name, which is gone":
		must(writeFile(b.path(out), make([]byte, 16), 0o644))
		theirs := theirs()
		must(os.Link(b.path(out), in))
		must(os.Remove(b.path(out)))
		fd = open()
		look(fd)
		look(fd)
		change(theirs)
	case "open there since before it came in, cut":
		want = 0
		must(writeFile(b.path(out), one, 0o644))
		theirs := theirs()
		must(os.Rename(b.path(out), in))
		fd = open()
		look(fd)
		look(fd)
		cut(func(size int64) error { return unix.Ftruncate(theirs, size) })
		must(unix.Close(theirs))
	case "by a second name, cut":
		want = 0
		must(writeFile(in, one, 0o644))
		fd = open()
		look(fd)
		look(fd)
		must(os.Link(in, b.path(out)))
		unix.Close(theirs())
		cut(func(size int64) error { return os.Truncate(a.path(out), size) })
		must(os.Remove(a.path(out)))
	}
	kept = lease != 0 && b.sess.soleLease(rel) == lease
	if v := look(fd); v != want {
		t.Errorf("the number is %d, want %d (the same lease all along: %v)", v, want, kept)
	}
	return kept
}

// Another host saves a file and closes it, and then this guest opens it. The
// file's times on this host may still be the ones from before for a moment:
// only the open itself asks for the newest version. The open must not keep the
// guest's pages by those times.
func TestAnOpenSeesWhatAnotherHostClosed(t *testing.T) {
	start := sharedfsRig(t)
	a := mountGuest(t, newTestHub(), Options{Root: start("a").mnt})
	b := mountGuest(t, newTestHub(), Options{Root: start("b").mnt})
	notifyOff.Store(true)
	defer notifyOff.Store(false)
	if err := writeFile(a.path("f"), []byte("version 0000"), 0o644); err != nil {
		t.Fatal(err)
	}
	read := func() string { v, _ := os.ReadFile(b.path("f")); return string(v) }
	waitFor(t, "the file's name", 5*time.Second, func() bool { return read() != "" })
	old, rounds := 0, 400
	for i := range rounds {
		read()
		read() // from here on its pages are kept
		v := fmt.Sprintf("version %04d", i+1)
		fd := mustOpen(t, a.path("f"), unix.O_WRONLY)
		if _, err := unix.Pwrite(fd, []byte(v), 0); err != nil {
			t.Fatal(err)
		}
		if err := unix.Close(fd); err != nil {
			t.Fatal(err)
		}
		if got := read(); got != v {
			old++
			if old < 4 {
				t.Errorf("round %d: %q", i, got)
			}
		}
	}
	if old > 0 {
		t.Errorf("%d of %d opens read what was there before", old, rounds)
	}
}
