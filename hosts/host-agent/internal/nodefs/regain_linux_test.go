package nodefs

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// A program has a lock, and its host lets go of it: the guest is away for long,
// or its files move to another mount. The program is not told. What it writes then
// must not go over what somebody else wrote under the lock meanwhile; if nobody
// did, it goes on, and has the lock again.
func TestALockLetGoUnderAProgram(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	needFuse(t)
	type kind struct {
		name   string
		locked string // the file the lock is on
		take   func(fd int, typ int16) error
	}
	flock := func(fd int, typ int16) error {
		return unix.Flock(fd, map[int16]int{unix.F_RDLCK: unix.LOCK_SH, unix.F_WRLCK: unix.LOCK_EX}[typ]|unix.LOCK_NB)
	}
	rng := func(fd int, typ int16) error {
		return unix.FcntlFlock(uintptr(fd), unix.F_OFD_SETLK, &unix.Flock_t{Type: typ, Start: 120, Len: 8})
	}
	for _, how := range []string{"away", "moved"} {
		for _, k := range []kind{{"flock", "db", flock}, {"range", "db", rng}, {"the -shm file", "db-shm", rng}} {
			for _, typ := range []int16{unix.F_WRLCK, unix.F_RDLCK} {
				for _, other := range []string{"nobody", "changes it", "has the lock", "had the lock"} {
					name := how + "/" + k.name + "/" + map[int16]string{unix.F_RDLCK: "shared", unix.F_WRLCK: "exclusive"}[typ] + "/" + other
					t.Run(name, func(t *testing.T) {
						t.Parallel()
						files := t.TempDir()
						for _, n := range []string{"db", "db-wal", "db-shm", "other"} {
							if err := os.WriteFile(filepath.Join(files, n), bytes.Repeat([]byte("."), 4096), 0o644); err != nil {
								t.Fatal(err)
							}
						}
						a, b := bindMount(t, files), bindMount(t, files)
						hub := newTestHub(Config{Linger: 200 * time.Millisecond})
						g := mountGuest(t, hub, Options{Root: a})
						fds := map[string]int{}
						for _, n := range []string{"db", "db-wal", "db-shm", "other"} {
							fds[n] = mustOpen(t, g.path(n), unix.O_RDWR)
							defer unix.Close(fds[n])
						}
						if err := k.take(fds[k.locked], typ); err != nil {
							t.Fatal(err)
						}
						if _, err := unix.Pwrite(fds[k.locked], []byte("first"), 0); err != nil {
							t.Fatal(err)
						}

						// The other writer, with the lock of before as soon as it is free.
						theirs := mustOpen(t, filepath.Join(files, k.locked), unix.O_RDWR)
						defer unix.Close(theirs)
						changed := "db"
						if k.locked == "db-shm" {
							changed = "db-wal"
						}
						turn := func() {
							if other == "nobody" {
								return
							}
							waitFor(t, "the lock", 5*time.Second, func() bool { return k.take(theirs, unix.F_WRLCK) == nil })
							if other == "changes it" {
								w := mustOpen(t, filepath.Join(files, changed), unix.O_RDWR)
								if _, err := unix.Pwrite(w, []byte("THEIRS"), 0); err != nil {
									t.Error(err)
								}
								unix.Close(w)
							}
							if other != "has the lock" {
								unix.Flock(theirs, unix.LOCK_UN)
								unix.FcntlFlock(uintptr(theirs), unix.F_OFD_SETLK, &unix.Flock_t{Type: unix.F_UNLCK})
							}
						}
						if how == "away" {
							g.link.down.Store(true)
							g.link.kill(false)
							waitFor(t, "dormancy", 5*time.Second, g.sess.Dormant)
							turn()
							g.link.down.Store(false)
						} else {
							testLetGoHook.Store(g.sess, turn)
							defer testLetGoHook.Delete(g.sess)
							if st, err := hub.Reroot(a, b, 5*time.Second); err != nil || st.Kept != 0 || st.Lingering != 0 || st.Moved != 4 {
								t.Errorf("reroot: %+v, %v", st, err)
							}
						}

						lost := other == "changes it" || other == "has the lock"
						for _, n := range []string{"other", "db-shm", "db-wal", "db"} {
							var want error
							if lost && n != "other" {
								want = unix.EIO
							}
							if _, err := unix.Pwrite(fds[n], []byte("second"), 0); err != want {
								t.Errorf("the program's next write to %s: %v, want %v", n, err, want)
							}
						}
						got, err := os.ReadFile(filepath.Join(files, changed))
						if err != nil {
							t.Fatal(err)
						}
						want := "second"
						if other == "changes it" {
							want = "THEIRS"
						} else if lost && changed == k.locked {
							want = "first."
						} else if lost {
							want = "......"
						}
						if string(got[:6]) != want {
							t.Errorf("the file begins with %q, want %q", got[:6], want)
						}
						err = k.take(theirs, unix.F_WRLCK)
						if !lost && err != unix.EAGAIN {
							t.Errorf("the program goes on, and somebody else can take its lock: %v", err)
						}
						if lost && err != nil {
							t.Errorf("the lock the program lost: %v", err)
						}
						if !lost {
							return
						}
						// The file opened again is good for everything.
						if err := unix.FcntlFlock(uintptr(theirs), unix.F_OFD_SETLK, &unix.Flock_t{Type: unix.F_UNLCK}); err != nil {
							t.Fatal(err)
						}
						unix.Flock(theirs, unix.LOCK_UN)
						again := mustOpen(t, g.path(k.locked), unix.O_RDWR)
						defer unix.Close(again)
						if err := k.take(again, typ); err != nil {
							t.Errorf("the lock on the file opened again: %v", err)
						}
						if _, err := unix.Pwrite(again, []byte("third!"), 0); err != nil {
							t.Errorf("a write to the file opened again: %v", err)
						}
					})
				}
			}
		}
	}
}

// The old mount cannot say what a file was like when its lock went: that does not
// change, so the program hears of it at once.
func TestALockOfAMountThatIsGoneIsLostAtOnce(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	needFuse(t)
	hub, g, a, b, _, fd := shmOnTwoMounts(t, Config{})
	if err := unix.Flock(fd, unix.LOCK_EX); err != nil {
		t.Fatal(err)
	}
	testLetGoHook.Store(g.sess, func() {
		g.sess.lockMu.Lock()
		defer g.sess.lockMu.Unlock()
		for set := range g.sess.away {
			set.bad = syscall.ENOTCONN // as from look
		}
	})
	defer testLetGoHook.Delete(g.sess)
	begin := time.Now()
	if st, err := hub.Reroot(a, b, 5*time.Second); err != nil || st.Moved != 1 {
		t.Errorf("reroot: %+v, %v", st, err)
	}
	if took := time.Since(begin); took > regainLimit/2 {
		t.Errorf("the Reroot took %v", took)
	}
	if _, err := unix.Pwrite(fd, []byte("x"), 0); err != unix.EIO {
		t.Errorf("the program's next write: %v, want %v", err, unix.EIO)
	}
}

// The same on a shared volume with its real client, whose times and sizes come
// from more than one place: what the program wrote itself is no change, and what
// another host wrote is one.
func TestSharedfsALockLetGoUnderAProgram(t *testing.T) {
	start := sharedfsRig(t)
	a, b := start("a"), start("b")
	hub := newTestHub(Config{Linger: 200 * time.Millisecond})
	for i, how := range []string{"away", "moved", "away again", "moved again"} {
		for _, other := range []string{"nobody", "reads", "changes it"} {
			t.Run(how+"/"+other, func(t *testing.T) {
				from, to := a, b
				if i == 3 {
					from, to = b, a
				}
				if i == 2 {
					from = b
				}
				dir := fmt.Sprintf("d%d%s", i, other[:1])
				g := mountGuest(t, hub, Options{Root: from.mnt})
				if err := os.Mkdir(g.path(dir), 0o755); err != nil {
					t.Fatal(err)
				}
				db := mustOpen(t, g.path(dir+"/db"), unix.O_RDWR|unix.O_CREAT)
				defer unix.Close(db)
				wal := mustOpen(t, g.path(dir+"/db-wal"), unix.O_RDWR|unix.O_CREAT|unix.O_APPEND)
				defer unix.Close(wal)
				lock := func(fd int, typ int16) error {
					return unix.FcntlFlock(uintptr(fd), unix.F_OFD_SETLK, &unix.Flock_t{Type: typ})
				}
				if err := lock(db, unix.F_WRLCK); err != nil {
					t.Fatal(err)
				}
				for _, fd := range []int{db, wal} {
					if err := writeAllFd(fd, bytes.Repeat([]byte("first "), 4000)); err != nil {
						t.Fatal(err)
					}
				}
				turn := func() {
					if other == "nobody" {
						return
					}
					theirs := mustOpen(t, filepath.Join(b.mnt, dir, "db"), unix.O_RDWR)
					defer unix.Close(theirs)
					waitFor(t, "the lock", 20*time.Second, func() bool { return lock(theirs, unix.F_WRLCK) == nil })
					p := make([]byte, 6)
					if _, err := unix.Pread(theirs, p, 0); err != nil || string(p) != "first " {
						t.Errorf("the next holder reads %q, %v", p, err)
					}
					if other == "changes it" {
						if err := writeFile(filepath.Join(b.mnt, dir, "db-wal"), []byte("theirs"), 0o644); err != nil {
							t.Error(err)
						}
					}
				}
				if i%2 == 0 {
					g.link.down.Store(true)
					g.link.kill(false)
					waitFor(t, "dormancy", 5*time.Second, g.sess.Dormant)
					turn()
					time.Sleep(500 * time.Millisecond)
					g.link.down.Store(false)
				} else {
					testLetGoHook.Store(g.sess, turn)
					defer testLetGoHook.Delete(g.sess)
					if st, err := hub.Reroot(from.mnt, to.mnt, 5*time.Second); err != nil || st.Kept != 0 || st.Lingering != 0 {
						t.Errorf("reroot: %+v, %v", st, err)
					}
				}
				var want error
				if other == "changes it" {
					want = unix.EIO
				}
				for n, fd := range map[string]int{"db": db, "db-wal": wal} {
					// A write may be answered before it is done: fsync says how it went.
					err := writeAllFd(fd, []byte("second"))
					if e := unix.Fsync(fd); err == nil {
						err = e
					}
					if err != want {
						t.Errorf("the program's next write to %s and its fsync: %v, want %v", n, err, want)
					}
				}
				if want != nil {
					if got, err := readFile(filepath.Join(a.mnt, dir, "db-wal")); err != nil || string(got) != "theirs" {
						t.Errorf("the other host's file is %d bytes, %v", len(got), err)
					}
				}
			})
		}
	}
}
