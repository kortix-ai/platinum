package client2

import (
	"fmt"
	"testing"
	"time"

	"github.com/hanwen/go-fuse/v2/fuse"
)

var (
	wrAll = &fuse.FileLock{Start: 0, End: 1<<63 - 1, Typ: fWrlck}
	unAll = &fuse.FileLock{Start: 0, End: 1<<63 - 1, Typ: fUnlck}
)

// A mount that holds its directory's lease publishes into the lease's
// batch, which goes to metad a few ms later. An unlock must not overtake
// it: the next holder, on another mount, reads under the lock what was
// written under it (a counter updated under a lock loses no increment).
//
// A lock or lock test by another mount on a file under a lease recalls the
// lease (metad locks.go), so b's first lock ends a's lease and the later
// rounds run without one. served: a serves the file's locks under its
// lease until then (dlocks.go); not served: they go to metad.
func TestUnlockCommitsALeasedPublish(t *testing.T) {
	for _, served := range []bool{false, true} {
		t.Run(map[bool]string{false: "at-metad", true: "served"}[served], func(t *testing.T) { unlockCommitsLeased(t, served) })
	}
}

func unlockCommitsLeased(t *testing.T, served bool) {
	e := newHenv(t, 5*time.Second)
	a := e.client("a", "", false, 3*time.Second)
	a.cfg.NoLockDeleg = !served
	b := e.client("b", "", false, 3*time.Second)
	// b opens the file before a takes the lease: an open by another mount
	// recalls a lease over the file (close-to-open), and b's lock grants
	// below read through metad without one
	d := sharedMkdir(t, a, 1, "db")
	ino, errno := a.LibCreateFile(d, "ctr", []byte("0"))
	if errno != 0 {
		t.Fatal(errno)
	}
	fb, errno := b.OpenIno(ino, false)
	if errno != 0 {
		t.Fatal(errno)
	}
	defer fb.Close()
	a.requestLease(d, "test")
	waitLease(t, a, d)
	fa, errno := a.OpenIno(ino, true)
	if errno != 0 {
		t.Fatal(errno)
	}
	defer fa.Close()
	stale := 0
	for i := 1; i <= 20; i++ {
		if errno := a.setlk(bg, ino, 1, wrAll, 0, true); errno != 0 {
			t.Fatal(errno)
		}
		if a.leaseFor(d) == nil && i == 1 {
			t.Fatal("a lost its lease: the case is gone")
		}
		if errno := fa.WriteAt([]byte(fmt.Sprint(i)), 0); errno != 0 {
			t.Fatal(errno)
		}
		if errno := a.setlk(bg, ino, 1, unAll, 0, false); errno != 0 {
			t.Fatal(errno)
		}
		if errno := b.setlk(bg, ino, 2, wrAll, 0, true); errno != 0 {
			t.Fatal(errno)
		}
		if got := readAllT(t, fb); got != fmt.Sprint(i) {
			stale++
			t.Logf("round %d: b read %q under the lock", i, got)
		}
		if errno := b.setlk(bg, ino, 2, unAll, 0, false); errno != 0 {
			t.Fatal(errno)
		}
	}
	if stale > 0 {
		t.Fatalf("%d of 20 lock grants read the bytes from before the last holder's write", stale)
	}
	if served && a.stats.dlockOps.Load() == 0 {
		t.Fatal("no lock was served under the lease")
	}
}

// A close drops the closing process's locks (FLUSH, RELEASE) before the
// close's own publish runs: what was written under them is published
// first, or the next holder reads around it (lockf, write, close, with no
// explicit unlock, is the common pattern).
func TestCloseDropsLocksAfterPublishing(t *testing.T) {
	a, b, _ := realPair(t, nil)
	ino, errno := a.LibCreateFile(1, "ctr", []byte("0"))
	if errno != 0 {
		t.Fatal(errno)
	}
	for _, sp := range []string{"p", "f"} {
		var flags uint32
		if sp == "f" {
			flags = fuse.FUSE_LK_FLOCK
		}
		fa, errno := a.OpenIno(ino, true)
		if errno != 0 {
			t.Fatal(errno)
		}
		if errno := a.setlk(bg, ino, 1, wrAll, flags, true); errno != 0 {
			t.Fatal(errno)
		}
		want := "written under the " + sp + " lock"
		if errno := fa.WriteAt([]byte(want), 0); errno != 0 {
			t.Fatal(errno)
		}
		a.dropLocks(ino, 1, sp) // the close's FLUSH/RELEASE, before its publish
		if errno := b.setlk(bg, ino, 2, wrAll, flags, true); errno != 0 {
			t.Fatal(errno)
		}
		fb, errno := b.OpenIno(ino, false)
		if errno != 0 {
			t.Fatal(errno)
		}
		if got := readAllT(t, fb); got != want {
			t.Fatalf("%s lock dropped by a close: b read %q under it, want %q", sp, got, want)
		}
		fb.Close()
		b.dropLocks(ino, 2, sp)
		fa.Close()
	}
}

// SQLite in WAL mode locks its -shm file and writes the -wal file next to
// it. An unlock publishes the files of the lock's directory open on this
// mount, and a grant revalidates them: the next holder reads the -wal as
// the last holder left it.
func TestLockCoversItsDirectory(t *testing.T) {
	a, b, _ := realPair(t, nil)
	shm, errno := a.LibCreateFile(1, "db-shm", []byte("s"))
	if errno != 0 {
		t.Fatal(errno)
	}
	if _, errno := a.LibCreateFile(1, "db-wal", []byte("frames 1")); errno != 0 {
		t.Fatal(errno)
	}
	wa, errno := a.OpenName(1, "db-wal", true)
	if errno != 0 {
		t.Fatal(errno)
	}
	defer wa.Close()
	wb, errno := b.OpenName(1, "db-wal", false) // kept open, as a connection keeps it
	if errno != 0 {
		t.Fatal(errno)
	}
	defer wb.Close()
	if got := readAllT(t, wb); got != "frames 1" {
		t.Fatalf("b first read %q", got)
	}
	if _, errno := b.OpenName(1, "db-shm", false); errno != 0 { // b knows the lock file's directory
		t.Fatal(errno)
	}
	b.SetApplyDelayForTest(5 * time.Second) // a's publish reaches b late

	if errno := a.setlk(bg, shm, 1, wrAll, 0, true); errno != 0 {
		t.Fatal(errno)
	}
	if errno := wa.WriteAt([]byte("frames 2"), 0); errno != 0 {
		t.Fatal(errno)
	}
	if errno := a.setlk(bg, shm, 1, unAll, 0, false); errno != 0 {
		t.Fatal(errno)
	}
	if errno := b.setlk(bg, shm, 2, wrAll, 0, true); errno != 0 {
		t.Fatal(errno)
	}
	if got := readAllT(t, wb); got != "frames 2" {
		t.Fatalf("b read %q from the -wal under the -shm lock, want a's %q", got, "frames 2")
	}
	b.SetApplyDelayForTest(0)
}
