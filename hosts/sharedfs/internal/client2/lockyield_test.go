package client2

import (
	"bytes"
	"fmt"
	"math/rand/v2"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/hanwen/go-fuse/v2/fuse"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

type tapCall = func() (*wire2.Resp, syscall.Errno)
type tapCallL = func(wire2.ReqL) (*wire2.RespL, syscall.Errno)

// A lock is granted, and before the mount can say so it expires and goes to
// another mount. The program is not told that it has it: it asks again, or
// hears that another has the lock. What it was told before is lost, as ever.
func TestLockThatIsGoneBeforeItsAnswer(t *testing.T) {
	for _, tc := range []struct {
		name string
		wait bool
		had  bool // the owner has another lock there
	}{{"asked once", false, false}, {"waited for", true, false}, {"with an earlier lock", true, true}} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			r, _, _ := realPair(t, func(c *metad.Config) { c.LeaseTTL = 2 * time.Second })
			ino := create(t, r, "f")
			writeAll(t, r, ino, 0, []byte("x"))
			a, tap := tapped(t, r, "a")
			h := openH(t, a, ino)
			if tc.had {
				if errno := h.Setlk(bg, 1, posixW(50, 59), 0); errno != 0 {
					t.Fatal(errno)
				}
			}
			var away atomic.Bool
			theirs, held := make(chan struct{}), make(chan struct{})
			granted := sync.OnceFunc(func() { away.Store(true); close(held) })
			tap.onCallL(func(q wire2.ReqL, send tapCallL) (*wire2.RespL, syscall.Errno) {
				if away.Load() && q.Op == wire2.ORenew {
					return nil, syscall.ETIMEDOUT
				}
				r, errno := send(q)
				if q.Op == wire2.OLock && q.LockOwner == 1 && errno == 0 {
					granted()
				}
				return r, errno
			})
			tap.onCall(func(q *wire2.Req, send tapCall) (*wire2.Resp, syscall.Errno) {
				if q.Op == wire2.OGetattr && away.Load() {
					<-theirs
				}
				return send()
			})
			told := make(chan syscall.Errno, 1)
			go func() { told <- a.setlkH(bg, h, ino, 1, posixW(0, 9), 0, tc.wait) }()
			<-held
			if errno := r.setlk(bg, ino, 2, posixW(0, 9), 0, true); errno != 0 {
				t.Fatalf("the other mount's lock, after the first expired: %v", errno)
			}
			close(theirs)
			away.Store(false)
			select {
			case errno := <-told:
				want := syscall.EAGAIN
				if tc.had {
					want = syscall.EIO
				}
				if errno != want {
					t.Fatalf("while another mount has the lock: %v, want %v", errno, want)
				}
			case <-time.After(3 * time.Second):
				if !tc.wait || tc.had {
					t.Fatal("no answer")
				}
			}
			if errno := r.setlk(bg, ino, 2, posixU(0, 9), 0, false); errno != 0 {
				t.Fatal(errno)
			}
			if tc.wait && !tc.had {
				if errno := <-told; errno != 0 {
					t.Fatalf("when the other mount has let go: %v", errno)
				}
			}
			errno := h.Setlk(bg, 1, posixW(0, 9), 0)
			if errno == 0 {
				errno = hwrite(h, "y")
			}
			if want := map[bool]syscall.Errno{true: syscall.EIO}[tc.had]; errno != want {
				t.Errorf("the lock and a write after that: %v, want %v", errno, want)
			}
			closeH(h, 1)
			if errno := r.setlk(bg, ino, 2, posixW(0, 99), 0, false); errno != 0 {
				t.Errorf("the other mount's lock when the file is closed: %v", errno)
			}
		})
	}
}

// Bytes written under a lock are dropped, as another mount had the lock and
// changed the file. Whoever lets go of the lock is told, or makes a read lock
// of it: through the same descriptor or another one of the program.
func TestDroppedBytesAreToldToTheLocksOwner(t *testing.T) {
	for _, tc := range []struct {
		name      string
		typ       uint32
		other     bool // through another descriptor
		forgotten bool // the mount has forgotten the lock meanwhile
	}{
		{"unlock", fUnlck, false, false},
		{"unlock, another descriptor", fUnlck, true, false},
		{"unlock, the lock is forgotten", fUnlck, false, true},
		{"unlock, another descriptor, the lock is forgotten", fUnlck, true, true},
		{"a read lock", fRdlck, false, false},
		{"a read lock, another descriptor", fRdlck, true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r, _, _ := realPair(t, nil)
			a, b := mkLeases(t, r, "a", false), mkLeases(t, r, "b", false)
			ino := create(t, r, "f")
			writeAll(t, r, ino, 0, make([]byte, 200<<10))
			h, hb := openH(t, a, ino), openH(t, b, ino)
			by := h
			if tc.other {
				by = openH(t, a, ino)
			}
			k := lockKey{ino, 1, "p"}
			if errno := h.Setlk(bg, 1, posixW(0, 9), 0); errno != 0 {
				t.Fatalf("lock: %v", errno)
			}
			if errno := hwrite(h, "AAAA"); errno != 0 {
				t.Fatalf("write: %v", errno)
			}
			gone := unlockAll(k)
			gone.ID = a.k.nextID.Add(1)
			if _, errno := a.callLNow(gone, time.Now().Add(5*time.Second)); errno != 0 {
				t.Fatalf("the end of the lock at metad: %v", errno)
			}
			if errno := hb.Setlk(bg, 2, posixW(0, 9), 0); errno != 0 {
				t.Fatalf("the other mount's lock: %v", errno)
			}
			if errno := hwrite(hb, "BBBB"); errno != 0 || hb.Setlk(bg, 2, posixU(0, 9), 0) != 0 {
				t.Fatalf("the other mount's write: %v", errno)
			}
			if tc.forgotten {
				a.renewOnce(nil, 5*time.Second)
				if held, lost := a.lockState(k); held || lost {
					t.Fatalf("after the renewal the lock is held: %v, lost: %v", held, lost)
				}
			}
			if errno := by.Setlk(bg, 1, &fuse.FileLock{Typ: tc.typ, End: 9}, 0); errno != syscall.EIO {
				t.Errorf("%v, want EIO", errno)
			}
			if errno := h.Flush(bg); errno != syscall.EIO {
				t.Errorf("close: %v, want EIO", errno)
			}
			closeH(h, 1)
			if got := readAll(t, r, "f"); string(got[:4]) != "BBBB" {
				t.Errorf("the file has %q, want the other mount's", got[:4])
			}
			// what was told goes with the close
			h = openH(t, a, ino)
			for _, l := range []*fuse.FileLock{posixW(0, 9), posixU(0, 9)} {
				if errno := h.Setlk(bg, 1, l, 0); errno != 0 {
					t.Errorf("opened again, type %d: %v", l.Typ, errno)
				}
			}
			closeH(h, 1)
			a.locks.mu.Lock()
			if n := len(a.locks.dropped); n != 0 {
				t.Errorf("%d owners are remembered", n)
			}
			a.locks.mu.Unlock()
		})
	}
}

// Under a directory lease an unlock saves nothing: nobody else gets at the file
// before that is done. A mount that is cut off may lose the lease, and with it
// what was written: then an unlock does not say it is done.
func TestUnlockUnderALeaseThatMayBeGone(t *testing.T) {
	for _, back := range []bool{true, false} { // before another mount gets the lock, or after
		t.Run(fmt.Sprintf("back in time %v", back), func(t *testing.T) {
			e := newLockHost(t, func(c *metad.Config) { c.LeaseTTL = 4 * time.Second })
			a, px := e.host("hostA", true)
			b, _ := e.host("hostB", false)
			d := sharedMkdir(t, a, 1, "d")
			a.requestLease(d, "test")
			waitLease(t, a, d)
			ino, errno := a.LibCreateFile(d, "leased", bytes.Repeat([]byte("."), 200<<10))
			if errno != 0 || a.flushFor(ino) != 0 {
				t.Fatal(errno)
			}
			h := openH(t, a, ino)
			if errno := h.Setlkw(bg, 1, posixW(0, 9), 0); errno != 0 {
				t.Fatal(errno)
			}
			if !h.served.Load() {
				t.Fatal("the lock was not served under the directory's lease")
			}
			if errno := hwrite(h, "AAAA"); errno != 0 {
				t.Fatal(errno)
			}
			l := a.leaseFor(d)
			crash(px, false)
			for l.usableNow() {
				time.Sleep(10 * time.Millisecond)
			}
			unl := make(chan syscall.Errno, 1)
			go func() { unl <- h.Setlk(bg, 1, posixU(0, 9), 0) }()
			hb, want := (*handle)(nil), "AAAA"
			if !back {
				hb, want = openH(t, b, ino), "BBBB"
				if errno := hb.Setlkw(bg, 2, posixW(0, 9), 0); errno != 0 {
					t.Fatal(errno)
				}
				if errno := hwrite(hb, "BBBB"); errno != 0 || hb.Setlk(bg, 2, posixU(0, 9), 0) != 0 {
					t.Fatal(errno)
				}
			}
			select {
			case errno := <-unl:
				if errno == 0 {
					t.Error("the unlock is done, and nobody has what was written")
				}
				unl <- errno
			default:
			}
			px.Heal()
			if errno := <-unl; back != (errno == 0) {
				t.Errorf("the unlock says %v", errno)
			}
			hb = openH(t, b, ino)
			if errno := hb.Setlkw(bg, 3, posixW(0, 9), 0); errno != 0 {
				t.Fatal(errno)
			}
			got := make([]byte, 4)
			if _, err := hb.fd.read(got, 0); err != nil || string(got) != want {
				t.Errorf("the next holder reads %q, %v, want %q", got, err, want)
			}
		})
	}
}

// The lease goes to another mount, and what was written under a lock it served
// cannot be saved before: the next holder does not see it. The program that let
// go of that lock hears of it; one that still has its lock does at the unlock.
func TestUnsavedBytesOfALeaseThatGoes(t *testing.T) {
	for _, unlocked := range []bool{true, false} {
		t.Run(fmt.Sprintf("unlocked %v", unlocked), func(t *testing.T) {
			r, _, _ := realPair(t, nil)
			a, b := mkLeases(t, r, "a", true, func(c *Client) { c.cfg.Exp = "pubfault" }), mkLeases(t, r, "b", false)
			d := sharedMkdir(t, a, 1, "d")
			a.requestLease(d, "test")
			waitLease(t, a, d)
			ino, errno := a.LibCreateFile(d, "f", bytes.Repeat([]byte("."), 200<<10))
			if errno != 0 || a.flushFor(ino) != 0 {
				t.Fatal(errno)
			}
			h, other := openH(t, a, ino), openH(t, a, ino)
			if errno := h.Setlkw(bg, 1, posixW(0, 9), 0); errno != 0 || !h.served.Load() {
				t.Fatalf("lock: %v, served %v", errno, h.served.Load())
			}
			fault := filepath.Join(a.cfg.Cache, "pubfault") // while it is there, no save of a's works
			if err := os.WriteFile(fault, nil, 0o600); err != nil {
				t.Fatal(err)
			}
			a.noMerge.Store(true) // a merge would not look
			if errno := hwrite(h, "AAAA"); errno != 0 {
				t.Fatal(errno)
			}
			if unlocked {
				if errno := h.Setlk(bg, 1, posixU(0, 9), 0); errno != 0 {
					t.Fatalf("an unlock under the lease: %v", errno)
				}
			}
			if errno := b.setlk(bg, ino, 2, posixW(20, 29), 0, true); errno != 0 {
				t.Fatalf("the other mount's lock: %v", errno)
			}
			waitFor(t, func() bool { return a.leaseFor(d) == nil })
			a.noMerge.Store(false)
			os.Remove(fault)
			want := map[bool]syscall.Errno{true: syscall.EIO}[unlocked]
			if !unlocked {
				if errno := h.Setlk(bg, 1, posixU(0, 9), 0); errno != 0 {
					t.Errorf("the unlock, which can save again: %v", errno)
				}
			}
			if errno := h.Fsync(bg, 0); errno != want {
				t.Errorf("fsync: %v, want %v", errno, want)
			}
			if errno := h.Flush(bg); errno != want {
				t.Errorf("close: %v, want %v", errno, want)
			}
			if errno := other.Flush(bg); errno != 0 {
				t.Errorf("close of a file nothing was written through: %v", errno)
			}
			closeH(h, 1)
			fb, errno := b.OpenIno(ino, false)
			if errno != 0 {
				t.Fatal(errno)
			}
			defer fb.Close()
			if got := readAllT(t, fb); (got[:4] == "AAAA") == unlocked { // without a lock not beside another's
				t.Errorf("the file starts %q", got[:4])
			}
		})
	}
}

// What an unlock promises is for the next holder. Whether it outlives the mount
// only fsync says, as on a local disk: one that dies right after the unlock has
// lost what the lease let it keep to itself.
func TestMountDiesAfterAnUnlock(t *testing.T) {
	for _, tc := range []struct{ served, sync bool }{{false, false}, {false, true}, {true, false}, {true, true}} {
		t.Run(fmt.Sprintf("served %v, fsync %v", tc.served, tc.sync), func(t *testing.T) {
			e := newLockHost(t, func(c *metad.Config) { c.LeaseTTL = 3 * time.Second })
			a, px := e.host("hostA", true)
			b, _ := e.host("hostB", false)
			d := sharedMkdir(t, a, 1, "d")
			a.requestLease(d, "test")
			waitLease(t, a, d)
			a.cfg.NoLockDeleg = !tc.served
			ino, errno := a.LibCreateFile(d, "f", bytes.Repeat([]byte("."), 200<<10))
			if errno != 0 || a.flushFor(ino) != 0 {
				t.Fatal(errno)
			}
			h := openH(t, a, ino)
			if errno := h.Setlkw(bg, 1, posixW(0, 9), 0); errno != 0 || h.served.Load() != tc.served {
				t.Fatalf("lock: %v, served %v", errno, h.served.Load())
			}
			if errno := hwrite(h, "AAAA"); errno != 0 {
				t.Fatal(errno)
			}
			if tc.sync {
				if errno := h.Fsync(bg, 0); errno != 0 {
					t.Fatal(errno)
				}
			}
			if errno := h.Setlk(bg, 1, posixU(0, 9), 0); errno != 0 {
				t.Fatal(errno)
			}
			crash(px, false)
			hb := openH(t, b, ino)
			if errno := hb.Setlkw(bg, 2, posixW(0, 9), 0); errno != 0 {
				t.Fatal(errno)
			}
			got := make([]byte, 4)
			if _, err := hb.fd.read(got, 0); err != nil {
				t.Fatal(err)
			}
			t.Logf("the next holder reads %q", got)
			if (tc.sync || !tc.served) && string(got) != "AAAA" {
				t.Errorf("the next holder reads %q", got)
			}
		})
	}
}

// An owner unlocks many parts of what it holds while the service is away. What
// waits to be sent does not grow without end, and when the service is back it
// has locked what the program thinks it has.
func TestUnlocksOfManyPartsAreBounded(t *testing.T) {
	const most, all = 40, 2000
	defer func(n int) { maxOwed = n }(maxOwed)
	maxOwed = most
	for _, tc := range []struct {
		name string
		step func(i int) int // the i-th byte that is unlocked
		n    int             // as many are asked for
		reqs int             // so many requests may wait
	}{
		{"one after the other", func(i int) int { return i }, 500, 2},
		{"from the end", func(i int) int { return all - 1 - i }, 500, 2},
		{"every second", func(i int) int { return 2 * i }, 500, most},
		{"anywhere", func(i int) int { return rand.New(rand.NewPCG(1, 1)).Perm(all)[i] }, 500, most},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r, _, _ := realPair(t, nil)
			a, tap := tapped(t, r, "a")
			ino := create(t, r, "f")
			h := openH(t, a, ino)
			lk := func(typ uint32, x, n int) *fuse.FileLock {
				return &fuse.FileLock{Typ: typ, Start: uint64(x), End: uint64(x + n - 1)}
			}
			if errno := h.Setlk(bg, 1, lk(fWrlck, 0, all), 0); errno != 0 {
				t.Fatal(errno)
			}
			var mute atomic.Bool
			tap.onCallL(func(q wire2.ReqL, send tapCallL) (*wire2.RespL, syscall.Errno) {
				if mute.Load() && (q.Op == wire2.OUnlock || q.Op == wire2.OLockEnd) {
					if q.ID%3 == 0 {
						send(q) // seen, and not answered
					}
					return nil, syscall.ETIMEDOUT
				}
				return send(q)
			})
			mute.Store(true)
			k := lockKey{ino, 1, "p"}
			owed := func() int {
				a.locks.mu.Lock()
				defer a.locks.mu.Unlock()
				if o := a.locks.owed[k]; o != nil {
					return len(o.qs)
				}
				return 0
			}
			has, refused, top := bytes.Repeat([]byte("w"), all), 0, 0
			for i := range tc.n {
				x := tc.step(i)
				switch errno := h.Setlk(bg, 1, lk(fUnlck, x, 1), 0); errno {
				case 0:
					has[x] = '-'
				case syscall.ENOLCK:
					refused++
				default:
					t.Fatalf("unlock %d: %v", i, errno)
				}
				top = max(top, owed())
			}
			t.Logf("%d requests waited at most, %d unlocks were refused", top, refused)
			if top > tc.reqs {
				t.Errorf("%d requests wait, want %d at most", top, tc.reqs)
			}
			if (refused > 0) != (tc.reqs == most) {
				t.Errorf("%d unlocks were refused", refused)
			}
			mute.Store(false)
			waitFor(t, func() bool { return owed() == 0 })
			for x := range has { // what the mount has noted, and the service
				if noted := len(a.hasLocked(k, int64(x), 1)) > 0; noted != (has[x] == 'w') {
					t.Fatalf("byte %d is noted as locked: %v, the program was told %c", x, noted, has[x])
				}
				if x > 100 && x < all-100 && x%7 != 0 {
					continue
				}
				if l := deathHolder(t, r, ino, wire2.LockPosix, int64(x), 1); (l != nil) != (has[x] == 'w') {
					t.Fatalf("byte %d is locked at the service: %+v, the program was told %c", x, l, has[x])
				}
			}
			closeH(h, 1)
			if errno := r.setlk(bg, ino, 2, wrAll, 0, false); errno != 0 {
				t.Errorf("another mount's lock when the file is closed: %v", errno)
			}
		})
	}
}

// A save under a lock has no answer, and before it can be asked for again the
// lock is another mount's, which writes the same place. A save that was never
// done is not done then: the bytes are dropped, and the program is told. One
// that was done stays under the other's.
func TestSaveWithoutAnAnswerWhoseLockIsGone(t *testing.T) {
	for _, tc := range []struct {
		size  int
		whole bool
		done  bool
	}{{3000, false, false}, {3000, false, true}, {200 << 10, false, false}, {200 << 10, false, true}, {200 << 10, true, false}, {200 << 10, true, true}} {
		t.Run(fmt.Sprintf("%d bytes, whole pieces %v, done %v", tc.size, tc.whole, tc.done), func(t *testing.T) {
			r, _, mk := realPair(t, nil)
			a, tap := tapped(t, r, "a")
			b := mkLeases(t, r, "b", false)
			a.noMerge.Store(tc.whole)
			ino := create(t, r, "f")
			want := rnd(tc.size)
			writeAll(t, r, ino, 0, want)
			h, hb := openH(t, a, ino), openH(t, b, ino)
			if errno := h.Setlk(bg, 1, posixW(0, 9), 0); errno != 0 {
				t.Fatal(errno)
			}
			if errno := hwrite(h, "AAAAAAAA"); errno != 0 {
				t.Fatal(errno)
			}
			saves := 0
			tap.onCall(func(q *wire2.Req, send tapCall) (*wire2.Resp, syscall.Errno) {
				if q.Op != wire2.OPublish {
					return send()
				}
				if saves++; saves == 1 && tc.done {
					if _, errno := send(); errno != 0 {
						t.Errorf("the save: %v", errno)
					}
				}
				return nil, syscall.ETIMEDOUT
			})
			if errno := h.Fsync(bg, 0); errno != syscall.ETIMEDOUT {
				t.Fatalf("a save without an answer: %v", errno)
			}
			k := lockKey{ino, 1, "p"}
			gone := unlockAll(k)
			gone.ID = a.k.nextID.Add(1)
			if _, errno := a.callLNow(gone, time.Now().Add(5*time.Second)); errno != 0 {
				t.Fatal(errno)
			}
			if errno := hb.Setlk(bg, 2, posixW(0, 9), 0); errno != 0 {
				t.Fatal(errno)
			}
			if tc.done {
				copy(want, "AAAAAAAA")
			}
			if errno := hwrite(hb, "BBBB"); errno != 0 || hb.Setlk(bg, 2, posixU(0, 9), 0) != 0 {
				t.Fatal(errno)
			}
			copy(want, "BBBB")
			tap.onCall(func(q *wire2.Req, send tapCall) (*wire2.Resp, syscall.Errno) { return send() })
			errno := h.Fsync(bg, 0)
			if !tc.done && errno != syscall.EIO {
				t.Errorf("the save is asked for again: %v, want EIO", errno)
			}
			if errno := h.Setlk(bg, 1, posixU(0, 9), 0); !tc.done && errno != syscall.EIO {
				t.Errorf("unlock: %v, want EIO", errno)
			}
			if errno := h.Flush(bg); !tc.done && errno != syscall.EIO {
				t.Errorf("close: %v, want EIO", errno)
			}
			closeH(h, 1)
			if got := readAll(t, mk("then"), "f"); !bytes.Equal(got, want) {
				t.Errorf("the file: %s\nstarts %q, want %q", diff(got, want), got[:12], want[:12])
			}
		})
	}
}
