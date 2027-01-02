package nodefs

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/hanwen/go-fuse/v2/fuse"
	"golang.org/x/sys/unix"
)

// One guest at a time uses an SQLite -shm file: its connections share it
// (a read lock each, as SQLite takes on the DMS byte), another guest's lock
// on it waits for the first guest's last handle to close.
func TestShmFileIsOneGuestsAtATime(t *testing.T) {
	root, a, b := pair(t, Options{})
	if err := os.WriteFile(filepath.Join(root, "db-shm"), make([]byte, 32768), 0o644); err != nil {
		t.Fatal(err)
	}
	rdlock := func(fd int) error {
		return unix.FcntlFlock(uintptr(fd), unix.F_SETLK, &unix.Flock_t{Type: unix.F_RDLCK, Start: 128, Len: 1})
	}
	open := func(g *guest) int {
		t.Helper()
		fd, err := openFd(g.path("db-shm"), unix.O_RDWR, 0)
		if err != nil {
			t.Fatal(err)
		}
		return fd
	}
	a1, a2 := open(a), open(a)
	if err := rdlock(a1); err != nil {
		t.Fatalf("a's first connection: %v", err)
	}
	if err := rdlock(a2); err != nil {
		t.Fatalf("a's second connection (same guest): %v", err)
	}
	b1 := open(b)
	defer unix.Close(b1)
	if err := rdlock(b1); err != unix.EAGAIN && err != unix.EACCES {
		t.Fatalf("b's lock while a uses the file: %v, want EAGAIN (two guests on two copies of the WAL index)", err)
	}
	unix.Close(a1)
	if err := rdlock(b1); err != unix.EAGAIN && err != unix.EACCES {
		t.Fatalf("b's lock while a still has a connection: %v, want EAGAIN", err)
	}
	unix.Close(a2)
	// the guest kernel sends the RELEASE of a closed file after close returns
	var err error
	for end := time.Now().Add(5 * time.Second); time.Now().Before(end); time.Sleep(10 * time.Millisecond) {
		if err = rdlock(b1); err == nil {
			break
		}
	}
	if err != nil {
		t.Fatalf("b's lock after a's last connection closed: %v", err)
	}
	// other files are not gated
	if err := os.WriteFile(filepath.Join(root, "db"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	da, db := open2(t, a, "db"), open2(t, b, "db")
	defer unix.Close(da)
	defer unix.Close(db)
	if err := rdlock(da); err != nil {
		t.Fatal(err)
	}
	if err := rdlock(db); err != nil {
		t.Fatalf("read locks of two guests on a plain file: %v", err)
	}
}

func open2(t *testing.T, g *guest, name string) int {
	t.Helper()
	fd, err := openFd(g.path(name), unix.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	return fd
}

// SQLite in WAL mode from two guests on one share: every acknowledged
// commit is in the database and it passes its integrity check. (Without
// the gate each guest ran WAL on its own copy of the index: commits were
// lost and the indexes corrupt, as SQLite on any network file system.)
// Needs python3 with sqlite3.
func TestSQLiteWALFromTwoGuests(t *testing.T) {
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip("needs python3")
	}
	if exec.Command("python3", "-c", "import sqlite3").Run() != nil {
		t.Skip("needs python3 sqlite3")
	}
	root, a, b := pair(t, Options{})
	db := filepath.Join(root, "t.db")
	setup := `import sqlite3,sys
c=sqlite3.connect(sys.argv[1]); c.execute("PRAGMA journal_mode=WAL")
c.execute("CREATE TABLE t(k TEXT PRIMARY KEY)"); c.commit(); c.close()`
	if out, err := exec.Command("python3", "-c", setup, db).CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	// one connection per transaction: guests take turns between them
	writer := `import sqlite3,sys,time
db,tag,n=sys.argv[1],sys.argv[2],int(sys.argv[3])
for i in range(n):
    while True:
        try:
            c=sqlite3.connect(db,timeout=30,isolation_level=None)
            c.execute("BEGIN IMMEDIATE"); c.execute("INSERT INTO t VALUES(?)",("%s-%d"%(tag,i),)); c.execute("COMMIT"); c.close()
            print("%s-%d"%(tag,i), flush=True); break
        except sqlite3.OperationalError as e:
            c.close()
            if "locked" in str(e) or "busy" in str(e) or "protocol" in str(e): time.sleep(0.01); continue
            raise`
	var mu sync.Mutex
	acked := map[string]bool{}
	var wg sync.WaitGroup
	for i, g := range []*guest{a, a, b, b} {
		wg.Add(1)
		go func(i int, g *guest) {
			defer wg.Done()
			out, err := exec.Command("python3", "-c", writer, g.path("t.db"), fmt.Sprint("w", i), "10").Output()
			if err != nil {
				t.Errorf("writer %d: %v", i, err)
			}
			mu.Lock()
			for _, k := range strings.Fields(string(out)) {
				acked[k] = true
			}
			mu.Unlock()
		}(i, g)
	}
	wg.Wait()
	check := `import sqlite3,sys
c=sqlite3.connect(sys.argv[1])
print(c.execute("PRAGMA integrity_check").fetchone()[0])
for (k,) in c.execute("SELECT k FROM t"): print(k)`
	out, err := exec.Command("python3", "-c", check, db).CombinedOutput()
	if err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	lines := strings.Fields(string(out))
	if len(lines) == 0 || lines[0] != "ok" {
		t.Fatalf("integrity check: %.300s", out)
	}
	have := map[string]bool{}
	for _, k := range lines[1:] {
		have[k] = true
	}
	lost := 0
	for k := range acked {
		if !have[k] {
			lost++
		}
	}
	if lost > 0 || len(acked) != 40 {
		t.Fatalf("%d of %d acknowledged commits lost (%d acknowledged of 40)", lost, len(acked), len(acked))
	}
}

// A guest that was away for long is back, and asks for a lock on the -shm file
// again while the host still closes the descriptors of before. The end of those
// must not end the turn it has now.
func TestShmGateStaysWithAGuestThatIsBack(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	needFuse(t)
	root := t.TempDir()
	p := filepath.Join(root, "db-shm")
	if err := os.WriteFile(p, make([]byte, 32768), 0o644); err != nil {
		t.Fatal(err)
	}
	g := mountGuest(t, newTestHub(Config{Linger: 200 * time.Millisecond}), Options{Root: root})
	fd, host := mustOpen(t, g.path("db-shm"), unix.O_RDWR), mustOpen(t, p, unix.O_RDWR)
	defer unix.Close(fd)
	defer unix.Close(host)
	lock := func() error {
		return unix.FcntlFlock(uintptr(fd), unix.F_SETLK, &unix.Flock_t{Type: unix.F_RDLCK, Start: 128, Len: 1})
	}
	turnIsTaken := func() bool {
		lk := unix.Flock_t{Type: unix.F_WRLCK, Start: gateByte, Len: 1}
		if err := unix.FcntlFlock(uintptr(host), unix.F_OFD_GETLK, &lk); err != nil {
			t.Fatal(err)
		}
		return lk.Type != unix.F_UNLCK
	}
	if err := lock(); err != nil || !turnIsTaken() {
		t.Fatalf("the first lock: %v", err)
	}

	closing, goOn := make(chan struct{}), make(chan struct{})
	hold := func() { closing <- struct{}{}; <-goOn }
	testSuspendHook.Store(&hold)
	defer testSuspendHook.Store(nil)
	g.link.down.Store(true)
	g.link.kill(false)
	<-closing
	g.link.down.Store(false)
	waitFor(t, "the guest", 5*time.Second, g.sess.Attached)
	if err := lock(); err != nil {
		t.Fatal(err)
	}
	close(goOn)
	for end := time.Now().Add(500 * time.Millisecond); time.Now().Before(end); time.Sleep(time.Millisecond) {
		if !turnIsTaken() {
			t.Fatal("another guest could use the file beside this one")
		}
	}
	unix.Close(fd)
	waitFor(t, "the end of the turn", 5*time.Second, func() bool { return !turnIsTaken() })
}

// A lock was on its way to a descriptor that is closed by now: it takes no turn,
// as nothing would end that.
func TestShmGateIsNotTakenOnAClosedDescriptor(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	needFuse(t)
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "db-shm"), make([]byte, 32768), 0o644); err != nil {
		t.Fatal(err)
	}
	g := mountGuest(t, newTestHub(Config{Linger: 200 * time.Millisecond}), Options{Root: root})
	fd := mustOpen(t, g.path("db-shm"), unix.O_RDWR)
	defer unix.Close(fd)
	g.sess.filesMu.Lock()
	var f *file
	for f = range g.sess.files {
	}
	g.sess.filesMu.Unlock()
	h := f.cur.Load()
	g.link.down.Store(true)
	g.link.kill(false)
	waitFor(t, "the end of the descriptor", 5*time.Second, func() bool { return f.cur.Load() != h })
	if errno := f.gateTry(h); errno != syscall.EBADF || f.n.gate.held {
		t.Fatalf("%v, and the turn is taken: %v", errno, f.n.gate.held)
	}
	g.link.down.Store(false)
}

// shmOnTwoMounts is a guest with an open -shm file, on the first of two mounts
// of its volume.
func shmOnTwoMounts(t *testing.T, cfg Config) (hub *Hub, g *guest, a, b, p string, fd int) {
	t.Helper()
	files := t.TempDir()
	p = filepath.Join(files, "db-shm")
	if err := os.WriteFile(p, make([]byte, 32768), 0o644); err != nil {
		t.Fatal(err)
	}
	a, b = bindMount(t, files), bindMount(t, files)
	hub = newTestHub(cfg)
	g = mountGuest(t, hub, Options{Root: a})
	fd = mustOpen(t, g.path("db-shm"), unix.O_RDWR)
	t.Cleanup(func() { unix.Close(fd) })
	return hub, g, a, b, p, fd
}

// A Reroot waits for the lock request that runs on the file it moves. That one
// is about to ask for the turn, and must not wait for the Reroot in return.
func TestShmGateDoesNotWaitForTheRerootThatWaitsForIt(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	needFuse(t)
	hub, g, a, b, _, _ := shmOnTwoMounts(t, Config{})
	files, _ := g.sess.openHandles()
	f := files[0]
	h, done, errno := f.use() // as setlk does for a lock that does not block
	if errno != 0 {
		t.Fatal(errno)
	}
	moved := make(chan error, 1)
	begin := time.Now()
	go func() {
		st, err := hub.Reroot(a, b, time.Second)
		if err == nil && (st.Moved != 1 || st.Lingering != 0) {
			err = fmt.Errorf("%+v", st)
		}
		moved <- err
	}()
	waitFor(t, "the Reroot", 5*time.Second, func() bool { return g.sess.moving.Load() != nil })
	errno = f.gate(context.Background(), h, &fuse.FileLock{Typ: syscall.F_WRLCK, Start: 120, End: 127}, false)
	done()
	if err := <-moved; err != nil {
		t.Error(err)
	}
	if took := time.Since(begin); took > 3*time.Second {
		t.Errorf("the Reroot took %v", took)
	}
	if errno != 0 && errno != syscall.EBADF {
		t.Errorf("the turn: %v", errno)
	}
	f.n.gate.mu.Lock()
	defer f.n.gate.mu.Unlock()
	if f.n.gate.held {
		t.Error("the turn was not given back with the file on the old mount")
	}
}

// A program waits for a lock on the -shm file, which is another guest's for now,
// and the host closes the file under it: because the guest was away for long, or
// to move it to another mount. The program goes on waiting, and gets the lock.
func TestShmLockGoesOnWaitingOnTheNextDescriptor(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	needFuse(t)
	for _, how := range []string{"away", "moved"} {
		t.Run(how, func(t *testing.T) {
			hub, g, a, b, p, fd := shmOnTwoMounts(t, Config{Linger: 50 * time.Millisecond})
			host := mustOpen(t, p, unix.O_RDWR)
			defer unix.Close(host)
			turn := func(typ int16) error {
				return unix.FcntlFlock(uintptr(host), unix.F_OFD_SETLK, &unix.Flock_t{Type: typ, Start: gateByte, Len: 1})
			}
			if err := turn(unix.F_WRLCK); err != nil {
				t.Fatal(err)
			}
			c := make(chan error, 1)
			go func() {
				c <- unix.FcntlFlock(uintptr(fd), unix.F_OFD_SETLKW, &unix.Flock_t{Type: unix.F_WRLCK, Start: 120, Len: 8})
			}()
			time.Sleep(100 * time.Millisecond) // it waits on the host
			if how == "away" {
				g.link.down.Store(true)
				g.link.kill(false)
				waitFor(t, "dormancy", 5*time.Second, g.sess.Dormant)
				time.Sleep(100 * time.Millisecond)
				g.link.down.Store(false)
			} else if st, err := hub.Reroot(a, b, 5*time.Second); err != nil || st.Moved != 1 {
				t.Fatalf("reroot: %+v, %v", st, err)
			}
			select {
			case err := <-c:
				t.Fatalf("the program has its answer while it is another guest's turn: %v", err)
			case <-time.After(300 * time.Millisecond):
			}
			if err := turn(unix.F_UNLCK); err != nil {
				t.Fatal(err)
			}
			granted(t, c)
			if err := turn(unix.F_WRLCK); err != unix.EAGAIN {
				t.Errorf("another guest's turn while the program has the lock: %v, want EAGAIN", err)
			}
		})
	}
}
