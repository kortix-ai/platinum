package nodefs

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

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
