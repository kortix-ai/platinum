package main

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// dbGuest is a database with its sidecars, and another mount's version of it
// staged: as the guest's own committed content first and head's after it, or,
// apart, as files that do not read as SQLite.
type dbGuest struct {
	*gapGuest
	db    string
	set   sqliteSet
	whole []string // what a crash may leave (state)
}

func newDBGuest(t *testing.T, apart bool) *dbGuest {
	g := &dbGuest{gapGuest: newGapGuest(t)}
	g.db = g.dir + "/x.db"
	for _, s := range []string{"", "-wal", "-journal", "-shm"} {
		f := sqliteFile{Path: g.db + s}
		if s != "-journal" {
			g.put(f.Path, "old"+s)
			f.Was = stampOf(t, f.Path)
		}
		g.set.Files = append(g.set.Files, f)
	}
	act := func(suffix, staged string) {
		a := sqliteAct{Path: g.db + suffix}
		if staged != "" {
			a.Tmp = fmt.Sprintf("%s/.pt-repl.sync%d.tmp", g.dir, len(g.set.Acts))
			g.put(a.Tmp, staged)
			a.Staged = stagedStamp(t, a.Tmp)
		}
		g.set.Acts = append(g.set.Acts, a)
	}
	if apart {
		act("", "")
		act("-shm", "")
		act("-wal", "")
		act("-wal", "head-wal")
		act("", "head")
		g.whole = []string{"old old-wal", " old-wal", " ", " head-wal", "head head-wal"}
	} else {
		act("", "both")
		act("-shm", "")
		act("-wal", "")
		act("", "head")
		g.whole = []string{"old old-wal", "both old-wal", "both ", "head "}
	}
	return g
}

func (g *dbGuest) call() []string {
	g.t.Helper()
	r := doSwapSQLite(req{Root: g.dir, Sets: []sqliteSet{g.set}})
	if !r.OK || len(r.Results) != len(g.set.Acts) {
		g.t.Fatalf("%+v", r)
	}
	return r.Results
}

// state is the database and its -wal at their paths.
func (g *dbGuest) state() string {
	db, _ := os.ReadFile(g.db)
	wal, _ := os.ReadFile(g.db + "-wal")
	return string(db) + " " + string(wal)
}

func (g *dbGuest) nothingLeft() {
	g.t.Helper()
	if m, _ := filepath.Glob(g.dir + "/.pt-*"); len(m) > 0 {
		g.t.Errorf("left over: %v", m)
	}
}

func inode(p string) uint64 {
	var st unix.Stat_t
	if unix.Lstat(p, &st) != nil {
		return 0
	}
	return st.Ino
}

// locked: SQLite could not take a lock on the database file.
func locked(f *os.File) bool {
	lk := unix.Flock_t{Type: unix.F_RDLCK, Start: 0x40000002, Len: 510}
	err := unix.FcntlFlock(f.Fd(), unix.F_OFD_SETLK, &lk)
	return errors.Is(err, unix.EAGAIN)
}

// Whenever a program opens the database, it has the one at the path when the
// call is over, whole, or one it cannot use. Looked: it had looked the path up
// that many points before, and opens what was there then.
func TestSwapSQLiteAndAProgramThatOpensIt(t *testing.T) {
	lockOutFor = 20 * time.Millisecond
	t.Cleanup(func() { lockOutFor = time.Second })
	for _, apart := range []bool{false, true} {
		for looked := 0; looked < 4; looked++ {
			for n, end := 1, false; !end; n++ {
				g := newDBGuest(t, apart)
				var was []uint64 // the database at each point so far
				opened := make(chan *os.File, 1)
				began, points := false, 0
				at(t, func(string, string) {
					points++
					if was = append(was, inode(g.db)); points != n || points <= looked {
						return
					}
					ino, p := was[n-1-looked], ""
					ents, _ := os.ReadDir(g.dir)
					for _, e := range ents {
						if q := filepath.Join(g.dir, e.Name()); ino != 0 && inode(q) == ino {
							p = q
						}
					}
					if p == "" {
						return
					}
					began = true
					go func() {
						f, err := os.OpenFile(p, os.O_RDWR, 0)
						if err != nil && !errors.Is(err, unix.ENOENT) {
							t.Errorf("open: %v", err)
						}
						opened <- f
					}()
					time.Sleep(2 * time.Millisecond) // it waits for the lease by now
				})
				said := g.call()
				end = points < n
				name := fmt.Sprintf("apart %v, looked %d before, point %d: %v", apart, looked, n, said)
				if s := g.state(); !slices.Contains(g.whole, s) || strings.HasPrefix(s, " ") {
					t.Errorf("%s: left as %q", name, s)
				} else if done := said[len(said)-1] == "OK"; done != strings.HasPrefix(s, "head") {
					t.Errorf("%s: left as %q", name, s)
				}
				if began {
					if f := <-opened; f != nil {
						if inode(g.db) != inodeAt(f) && !locked(f) {
							t.Errorf("%s: the program has another database than the one at the path", name)
						}
						f.Close()
					}
				}
				g.nothingLeft()
			}
		}
	}
}

func inodeAt(f *os.File) uint64 {
	var st unix.Stat_t
	_ = unix.Fstat(int(f.Fd()), &st)
	return st.Ino
}

// What a program does to the database at any point stands: its file is the one
// at the path, and nothing of another version is put beside it.
func TestSwapSQLiteKeepsWhatAProgramDid(t *testing.T) {
	for _, apart := range []bool{false, true} {
		for what, f := range map[string]func(g *dbGuest) bool{ // false: it could not
			"replaced": func(g *dbGuest) bool {
				g.put(g.dir+"/mine", "mine")
				return os.Rename(g.dir+"/mine", g.db) == nil
			},
			"made": func(g *dbGuest) bool {
				f, err := os.OpenFile(g.db, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
				if err == nil {
					_, _ = f.WriteString("mine")
					f.Close()
				}
				return err == nil
			},
			"removed": func(g *dbGuest) bool { return os.Remove(g.db) == nil },
		} {
			for n, end := 1, false; !end; n++ {
				g := newDBGuest(t, apart)
				points, did := 0, false
				at(t, func(string, string) {
					if points++; points == n {
						did = f(g)
					}
				})
				said := g.call()
				end = points < n
				db, wal, _ := strings.Cut(g.state(), " ")
				name := fmt.Sprintf("apart %v, %s at point %d: %v, left as %q %q", apart, what, n, said, db, wal)
				switch {
				case !did:
					if !slices.Contains(g.whole, db+" "+wal) || db == "" {
						t.Error(name)
					}
				case what == "removed" && db != "" && !(apart && db == "head"):
					t.Error(name) // apart: head's was not in place yet, or it was the one removed
				case what != "removed" && (db != "mine" || wal == "head-wal" && said[4] != "OK"):
					t.Error(name) // said OK: it did that to head's version
				}
				g.nothingLeft()
			}
		}
	}
}

// An agent that is killed at any point leaves a whole database, or, where one
// cannot be told from its files, none; and nothing but what the host removes.
func TestSwapSQLiteThatEndsHalfWay(t *testing.T) {
	const child = "PT_SWAP_SQLITE_CHILD"
	if c := os.Getenv(child); c != "" {
		apart, n, _ := strings.Cut(c, " ")
		points := 0
		between = func(string, string) {
			if points++; strconv.Itoa(points) == n {
				_ = unix.Kill(os.Getpid(), unix.SIGKILL)
				select {}
			}
		}
		g := newDBGuest(t, apart == "true")
		fmt.Printf("dir %s\n", g.dir)
		g.call()
		return
	}
	for _, apart := range []bool{false, true} {
		seen := map[string]bool{}
		for n, end := 1, false; !end; n++ {
			tmp := t.TempDir()
			c := exec.Command(os.Args[0], "-test.run=^TestSwapSQLiteThatEndsHalfWay$")
			c.Env = append(os.Environ(), fmt.Sprintf("%s=%v %d", child, apart, n), "TMPDIR="+tmp)
			out, err := c.CombinedOutput()
			if end = err == nil; end {
				break
			} else if !strings.Contains(err.Error(), "killed") {
				t.Fatalf("%v %s", err, out)
			}
			_, dir, _ := strings.Cut(string(out), "dir ")
			dir, _, _ = strings.Cut(dir, "\n")
			g := &dbGuest{gapGuest: &gapGuest{t: t, dir: dir}, db: dir + "/x.db"}
			whole := newDBGuest(t, apart).whole
			if s := g.state(); !slices.Contains(whole, s) {
				t.Errorf("apart %v, killed at point %d: left as %q", apart, n, s)
			} else {
				seen[s] = true
			}
			if kept := g.sweep(); len(kept) > 0 {
				t.Errorf("apart %v, killed at point %d: %v is to be settled", apart, n, kept)
			}
			g.nothingLeft()
		}
		if want := map[bool]int{false: 4, true: 5}[apart]; len(seen) != want {
			t.Errorf("apart %v: killed in %v, want each of the %d states", apart, seen, want)
		}
	}
}

// Nothing is changed while a program has any file of the set open, or when
// one is not as the host saw it, or when the kernel gives no lease.
func TestSwapSQLiteLeavesADatabase(t *testing.T) {
	open := func(suffix string, mode int) func(g *dbGuest) {
		return func(g *dbGuest) {
			f, err := os.OpenFile(g.db+suffix, mode, 0)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { f.Close() })
		}
	}
	for name, tc := range map[string]struct {
		f    func(g *dbGuest)
		said string
	}{
		"open":                {open("", os.O_RDWR), "HELD"},
		"open to read":        {open("", os.O_RDONLY), "HELD"},
		"its -wal open":       {open("-wal", os.O_RDONLY), "HELD"},
		"written to":          {func(g *dbGuest) { g.put(g.db, "more") }, "KEPT"},
		"its -wal written to": {func(g *dbGuest) { g.put(g.db+"-wal", "more") }, "KEPT"},
		"a new sidecar":       {func(g *dbGuest) { g.put(g.db+"-journal", "hot") }, "KEPT"},
		"a sidecar removed":   {func(g *dbGuest) { _ = os.Remove(g.db + "-shm") }, "KEPT"},
		"a staged copy gone":  {func(g *dbGuest) { _ = os.Remove(g.set.Acts[0].Tmp) }, "KEPT"},
		"a symlink":           {func(g *dbGuest) { _ = os.Rename(g.db, g.dir+"/y"); _ = os.Symlink("y", g.db) }, "KEPT"},
		"no lease":            {func(*dbGuest) { setLease = func(uintptr, int, int) (int, error) { return 0, unix.EINVAL } }, "ERR no lease: invalid argument"},
		"no lease on a -wal":  {func(g *dbGuest) { setLease = refuse(inode(g.db + "-wal")) }, "ERR no lease: invalid argument"},
	} {
		t.Run(name, func(t *testing.T) {
			defer func() { setLease = unix.FcntlInt }()
			g := newDBGuest(t, false)
			tc.f(g)
			was := g.state()
			for _, s := range g.call() {
				if s != tc.said {
					t.Errorf("answer %q, want %q", s, tc.said)
				}
			}
			if now := g.state(); now != was {
				t.Errorf("changed from %q to %q", was, now)
			}
			g.nothingLeft()
		})
	}
}

// refuse gives a lease on every file but one.
func refuse(ino uint64) func(uintptr, int, int) (int, error) {
	return func(fd uintptr, cmd, arg int) (int, error) {
		var st unix.Stat_t
		if _ = unix.Fstat(int(fd), &st); st.Ino == ino {
			return 0, unix.EINVAL
		}
		return unix.FcntlInt(fd, cmd, arg)
	}
}

// A call that is held up lets go of the database, however far it has come, and
// one that found no time left does nothing.
func TestSwapSQLiteEndsInTime(t *testing.T) {
	g := newDBGuest(t, false)
	points := 0
	at(t, func(step, _ string) {
		if points++; points == 3 { // the second act
			time.Sleep(swapFor)
		}
	})
	if said := g.call(); !slices.Equal(said, []string{"OK", "AGAIN", "AGAIN", "AGAIN"}) || g.state() != "both old-wal" {
		t.Errorf("%v, left as %q", said, g.state())
	}
	g.nothingLeft()

	one, two := newDBGuest(t, false), newDBGuest(t, false)
	points = 0
	at(t, func(string, string) {
		if points++; points == 1 {
			time.Sleep(swapFor)
		}
	})
	root := filepath.Dir(filepath.Dir(one.dir))
	r := doSwapSQLite(req{Root: root, Sets: []sqliteSet{one.set, two.set}})
	if want := slices.Repeat([]string{"AGAIN"}, 8); !r.OK || !slices.Equal(r.Results, want) {
		t.Errorf("%+v", r)
	}
	for _, g := range []*dbGuest{one, two} {
		if g.state() != "old old-wal" {
			t.Errorf("left as %q", g.state())
		}
		g.nothingLeft()
	}
}

// A file that was the database stays locked while a program has it open, but
// not one that has another name, and none when the volume is to be unmounted.
func TestSwapSQLiteLocksOutWhoComesLate(t *testing.T) {
	lockOutFor = 20 * time.Millisecond
	t.Cleanup(func() { lockOutFor = time.Second })
	late := func(g *dbGuest) *os.File { // opens the file by a name it had
		opened := make(chan *os.File, 1)
		at(t, func(step, _ string) {
			if step != "acted" {
				return
			}
			between = func(string, string) {}
			ents, _ := filepath.Glob(g.dir + "/.pt-repl.*.tmp")
			for _, p := range ents {
				if inode(p) == g.set.Files[0].Was.Ino {
					go func() { f, _ := os.OpenFile(p, os.O_RDWR, 0); opened <- f }()
				}
			}
			time.Sleep(5 * time.Millisecond)
		})
		if said := g.call(); said[3] != "OK" {
			t.Fatalf("%v", said)
		}
		return <-opened
	}
	kept := func() int {
		lockedOut.Lock()
		defer lockedOut.Unlock()
		return len(lockedOut.files)
	}
	none := func(when string) {
		t.Helper()
		for end := time.Now().Add(5 * time.Second); kept() > 0; time.Sleep(5 * time.Millisecond) {
			if time.Now().After(end) {
				t.Fatalf("%s: %d files are still kept", when, kept())
			}
		}
	}
	f := late(newDBGuest(t, false))
	time.Sleep(5 * lockOutFor)
	if !locked(f) {
		t.Error("the program could use a database that is not there any more")
	}
	f.Close()
	none("closed")

	g := newDBGuest(t, false)
	if err := os.Link(g.db, g.dir+"/other"); err != nil {
		t.Fatal(err)
	}
	g.set.Files[0].Was = stampOf(t, g.db)
	if f = late(g); locked(f) {
		t.Error("a database with another name was locked")
	}
	f.Close()

	f = late(newDBGuest(t, false))
	defer f.Close()
	if kept() == 0 {
		t.Error("nothing is kept")
	}
	lockOutEnd()
	if kept() > 0 || locked(f) {
		t.Error("still kept when the volume is unmounted")
	}
	time.Sleep(2 * lockOutFor) // its timer finds it gone
}

// Only files of the set, in its folder, and only staged copies go in place;
// nothing on a filesystem this is not for.
func TestSwapSQLiteOnlyWhatWasAsked(t *testing.T) {
	for name, f := range map[string]func(g *dbGuest){
		"no files":           func(g *dbGuest) { g.set.Files = nil },
		"no acts":            func(g *dbGuest) { g.set.Acts = nil },
		"another file":       func(g *dbGuest) { g.set.Acts[1].Path = g.dir + "/y" },
		"another folder":     func(g *dbGuest) { g.set.Files[1].Path = g.dir + "/sub/x.db-wal" },
		"a path with dots":   func(g *dbGuest) { g.set.Files[1].Path = g.dir + "/../x.db-wal" },
		"not a staged copy":  func(g *dbGuest) { g.set.Acts[0].Tmp = g.dir + "/y" },
		"staged elsewhere":   func(g *dbGuest) { g.set.Acts[0].Tmp = g.dir + "/sub/.pt-repl.sync1.tmp" },
		"staged, no version": func(g *dbGuest) { g.set.Acts[0].Staged = nil },
		"a staged copy's name": func(g *dbGuest) {
			g.set.Files[1].Path = g.dir + "/.pt-repl.sync9.tmp"
		},
	} {
		g := newDBGuest(t, false)
		f(g)
		if r := doSwapSQLite(req{Root: g.dir, Sets: []sqliteSet{g.set}}); r.OK || g.state() != "old old-wal" {
			t.Errorf("%s: %+v, left as %q", name, r, g.state())
		}
	}
	for _, r := range []req{{}, {Root: "/"}, {Root: "/", Sets: make([]sqliteSet, sqliteSetsMax+1)}} {
		if doSwapSQLite(r).OK {
			t.Errorf("%d databases under %q were accepted", len(r.Sets), r.Root)
		}
	}
	proc := sqliteSet{Files: []sqliteFile{{Path: "/proc/version"}}, Acts: []sqliteAct{{Path: "/proc/version"}}}
	outside := sqliteSet{Files: []sqliteFile{{Path: "/etc/hostname"}}, Acts: []sqliteAct{{Path: "/etc/hostname"}}}
	r := doSwapSQLite(req{Root: "/proc", Sets: []sqliteSet{proc, outside}})
	if !r.OK || r.Results[0] != "ERR unsupported filesystem" || !strings.HasPrefix(r.Results[1], "ERR ") {
		t.Errorf("%+v", r)
	}
	gone := newDBGuest(t, false)
	_ = os.RemoveAll(gone.dir)
	if said := gone.call(); said[0] != "KEPT" {
		t.Errorf("no folder: %v", said)
	}
}
