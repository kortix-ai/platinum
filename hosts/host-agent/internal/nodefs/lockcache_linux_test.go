package nodefs

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"math/rand/v2"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"syscall"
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
	if ownNamespace(t) {
		return
	}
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

// lockPart takes (or, F_UNLCK, releases) the lock on part k of a file, which
// is no byte of it.
func lockPart(t *testing.T, fd int, k int64, typ int16) {
	t.Helper()
	if err := unix.FcntlFlock(uintptr(fd), unix.F_OFD_SETLKW, &unix.Flock_t{Type: typ, Start: 1<<40 + k, Len: 1}); err != nil {
		t.Error(err)
	}
}

// addTo adds 1 to number k of a file, under the lock of part k.
func addTo(t *testing.T, fd int, k int64) {
	t.Helper()
	var b [8]byte
	lockPart(t, fd, k, unix.F_WRLCK)
	if _, err := unix.Pread(fd, b[:], 8*k); err != nil {
		t.Error(err)
	}
	binary.LittleEndian.PutUint64(b[:], binary.LittleEndian.Uint64(b[:])+1)
	if _, err := unix.Pwrite(fd, b[:], 8*k); err != nil {
		t.Error(err)
	}
	lockPart(t, fd, k, unix.F_UNLCK)
}

func numbersIn(t *testing.T, p string, n int) []uint64 {
	t.Helper()
	b, err := os.ReadFile(p)
	if err != nil || len(b) != 8*n {
		t.Fatalf("%d bytes, %v", len(b), err)
	}
	v := make([]uint64, n)
	for i := range v {
		v[i] = binary.LittleEndian.Uint64(b[8*i:])
	}
	return v
}

// Two writers share a file, each adding to a number of its own part under that
// part's lock. While the guest holds the lock on one part, another host's
// writer changes the other, under its lock. The guest's own unlock must not
// make the change look like one its pages have: its next addition, to the
// other part, would then start from the old number.
func TestLockGrantSeesAWriteUnderAnotherLock(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	needFuse(t)
	root := t.TempDir()
	g := mountGuest(t, newTestHub(), Options{Root: root})
	p := filepath.Join(root, "n")
	if err := os.WriteFile(p, make([]byte, 16), 0o644); err != nil {
		t.Fatal(err)
	}
	other, err := openFd(p, unix.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer unix.Close(other)
	fd, err := openFd(g.path("n"), unix.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer unix.Close(fd)
	const rounds = 20
	for range rounds {
		var b [16]byte
		lockPart(t, fd, 0, unix.F_WRLCK)
		if _, err := unix.Pread(fd, b[:], 0); err != nil { // the whole page is read
			t.Fatal(err)
		}
		addTo(t, other, 1)
		if _, err := unix.Pwrite(fd, []byte{b[0] + 1}, 0); err != nil {
			t.Fatal(err)
		}
		time.Sleep(10 * time.Millisecond) // past the clock tick of the change
		lockPart(t, fd, 0, unix.F_UNLCK)
		addTo(t, fd, 1)
	}
	if v := numbersIn(t, p, 2); v[0] != rounds || v[1] != 2*rounds {
		t.Errorf("the numbers are %d after %d additions to the first and %d to the second", v, rounds, 2*rounds)
	}
}

// The same with nobody waiting for anybody: a volume mounted on two hosts,
// with two programs in a sandbox of each, all adding to four numbers.
func TestSharedfsLockedCountsStayExact(t *testing.T) {
	start := sharedfsRig(t)
	ra, rb := start("a").mnt, start("b").mnt
	a, b := mountGuest(t, newTestHub(), Options{Root: ra}), mountGuest(t, newTestHub(), Options{Root: rb})
	const numbers = 4
	if err := os.WriteFile(filepath.Join(ra, "n"), make([]byte, 8*numbers), 0o644); err != nil {
		t.Fatal(err)
	}
	var added [numbers]atomic.Uint64
	var wg sync.WaitGroup
	end := time.Now().Add(10 * time.Second)
	for i, p := range []string{a.path("n"), a.path("n"), b.path("n"), b.path("n")} {
		fd, err := openFd(p, unix.O_RDWR, 0)
		if err != nil {
			t.Fatal(err)
		}
		defer unix.Close(fd)
		wg.Go(func() {
			for k := int64(i); time.Now().Before(end) && !t.Failed(); k++ {
				addTo(t, fd, k%numbers)
				added[k%numbers].Add(1)
			}
		})
	}
	wg.Wait()
	var all uint64
	for k, v := range numbersIn(t, filepath.Join(ra, "n"), numbers) {
		if want := added[k].Load(); v != want {
			t.Errorf("number %d is %d after %d additions", k, v, want)
		}
		all += added[k].Load()
	}
	t.Logf("%d additions", all)
}

// lateVolume is a file on a volume as this host's client answers for it: another
// host's changes reach its times first and its bytes later, but a lock is only
// granted with every change made before it was asked for.
type lateVolume struct{ made, times, bytes, own int64 }

func (v *lateVolume) stat() (syscall.Stat_t, syscall.Errno) {
	return syscall.Stat_t{Nlink: 1, Mtim: syscall.Timespec{Sec: v.times, Nsec: v.own}}, 0
}
func (v *lateVolume) statNow() (syscall.Stat_t, syscall.Errno) { return v.stat() }
func (v *lateVolume) isVolume() bool                           { return true }

// Whatever the order in which changes, their times, their bytes, leases and
// locks come: the pages a grant leaves have every change made before the lock
// was asked for.
func TestLockGrantKeepsNoPagesOfALateChange(t *testing.T) {
	type ask struct {
		lockAsk
		made int64
	}
	rnd := rand.New(rand.NewPCG(1, 2))
	kept := map[bool]int{} // by lease
	for range 2000 {
		var l lockCache
		var v lateVolume
		var asks []ask
		var lease, leases uint64
		pages := int64(-1) // the changes the guest's pages have; -1: no pages
		for range 200 {
			switch rnd.IntN(9) {
			case 0: // another host changes the file, which ends the lease
				v.made++
				lease = 0
			case 1:
				v.times = v.made
			case 2:
				v.bytes = v.times
			case 3:
				if lease == 0 {
					leases++
					lease = leases
				}
			case 4:
				v.own++
			case 5:
				if pages < 0 {
					pages = v.bytes
				}
			case 6:
				asks = append(asks, ask{l.asking(lease), v.made})
			default:
				if len(asks) == 0 {
					continue
				}
				i := rnd.IntN(len(asks))
				a := asks[i]
				asks = append(asks[:i], asks[i+1:]...)
				v.times, v.bytes = max(v.times, a.made), max(v.bytes, a.made)
				had := pages >= 0
				l.granted(a.lockAsk, lease, &v, func() bool { pages = -1; return true })
				if pages >= 0 && pages < a.made {
					t.Fatalf("a grant kept pages with %d changes of the %d made before it was asked for", pages, a.made)
				}
				if had && pages >= 0 {
					kept[lease != 0]++
				}
			}
		}
	}
	if kept[true] == 0 || kept[false] == 0 {
		t.Errorf("pages were never kept: %v", kept)
	}
	t.Logf("pages kept %v (by lease)", kept)
}

// With a lease on the directory a guest's pages are kept without a look at the
// file. Another host's change ends that lease first, and the grant after it must
// notice, however late this host hears of the end: here only at its next
// renewal, and with the guest cut off.
func TestLockGrantHearsLateOfTheLeasesEnd(t *testing.T) {
	start := sharedfsRig(t)
	ra, rb := start("a").mnt, start("b").mnt
	testKeeperRenewOnly.Store(true)
	defer testKeeperRenewOnly.Store(false)
	g := mountGuest(t, newTestHub(), Options{Root: ra})
	for round := range 5 {
		dir := leasedDir(t, g, fmt.Sprintf("r%d", round))
		rel, _ := filepath.Rel(g.mnt, dir)
		if err := writeFile(filepath.Join(dir, "n"), make([]byte, 16), 0o644); err != nil {
			t.Fatal(err)
		}
		fd := mustOpen(t, filepath.Join(dir, "n"), unix.O_RDWR)
		addTo(t, fd, 0)
		lease := g.sess.soleLease(rel)
		if lease == 0 {
			t.Fatalf("round %d: the guest holds no lease on %s", round, rel)
		}
		lockPart(t, fd, 0, unix.F_WRLCK)
		var b [16]byte
		if _, err := unix.Pread(fd, b[:], 0); err != nil { // the whole page is read
			t.Fatal(err)
		}

		done := make(chan struct{})
		go func() {
			defer close(done)
			other, err := openFd(filepath.Join(rb, rel, "n"), unix.O_RDWR, 0)
			if err != nil {
				t.Error(err)
				return
			}
			defer unix.Close(other)
			addTo(t, other, 1)
		}()
		g.link.down.Store(true)
		g.link.kill(false)
		time.Sleep(200 * time.Millisecond)
		g.link.down.Store(false)
		if _, err := unix.Pwrite(fd, []byte{b[0] + 1}, 0); err != nil {
			t.Fatal(err)
		}
		t0 := time.Now()
		<-done
		took := time.Since(t0)
		lockPart(t, fd, 0, unix.F_UNLCK)
		addTo(t, fd, 1)
		unix.Close(fd)
		if v := numbersIn(t, filepath.Join(ra, rel, "n"), 2); v[0] != 2 || v[1] != 2 {
			t.Errorf("round %d: the numbers are %d, want [2 2] (the other host waited %v longer, lease %d then %d)",
				round, v, took, lease, g.sess.soleLease(rel))
		}
	}
}
