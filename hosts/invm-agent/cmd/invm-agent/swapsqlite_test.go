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
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// dbGuest is a database with its sidecars, and what another mount did to it:
// its version staged, or none.
type dbGuest struct {
	*gapGuest
	db    string
	set   sqliteSet
	whole []string // what a crash may leave (state), what the step ends with last
	files map[uint64]string
}

// dbShape is what is here and at head: which sidecars, or no database. Apart:
// the files do not read as SQLite, so head's go in as they are, with no
// database at the path meanwhile.
type dbShape struct {
	name       string
	here, head string
	gone       bool
	apart      bool
}

var dbShapes = []dbShape{
	{"replace", "-wal", "", false, false},
	{"remove", "-wal", "", true, false},
	{"apart", "-wal", "-wal", false, true},
	{"apart, -wal at head", "", "-wal", false, true},
	{"apart, -wal here", "-wal", "", false, true},
	{"apart, -wal here, -journal at head", "-wal", "-journal", false, true},
	{"apart, remove", "-wal", "", true, true},
}

func newDBGuest(t *testing.T, sh dbShape) *dbGuest {
	g := &dbGuest{gapGuest: newGapGuest(t), files: map[uint64]string{0: ""}}
	g.db = g.dir + "/x.db"
	is := map[string]string{} // by suffix
	whole := func() {
		if s := is[""] + " " + is["-wal"] + is["-journal"]; len(g.whole) == 0 || s != g.last() {
			g.whole = append(g.whole, s)
		}
	}
	for _, s := range []string{"", "-wal", "-journal", "-shm"} {
		f := sqliteFile{Path: g.db + s}
		if s == "" || s == sh.here || s == "-shm" {
			is[s] = "old" + s
			g.put(f.Path, is[s])
			f.Was = stampOf(t, f.Path)
		}
		g.set.Files = append(g.set.Files, f)
	}
	whole()
	act := func(suffix, staged string) {
		a := sqliteAct{Path: g.db + suffix}
		if staged != "" {
			a.Tmp = fmt.Sprintf("%s/.pt-repl.sync%d.tmp", g.dir, len(g.set.Acts))
			g.put(a.Tmp, staged)
			a.Staged = stagedStamp(t, a.Tmp)
		}
		g.set.Acts = append(g.set.Acts, a)
		is[suffix] = staged
		whole()
	}
	if sh.apart {
		act("", "")
	} else {
		act("", "both") // the guest's own committed content first
		act("-shm", "")
	}
	if sh.here != "" && sh.here != sh.head {
		act(sh.here, "")
	}
	if sh.head != "" {
		act(sh.head, "head"+sh.head)
	}
	if !sh.gone {
		act("", "head")
	} else if !sh.apart {
		act("", "")
	}
	ents, _ := os.ReadDir(g.dir)
	for _, e := range ents {
		b, _ := os.ReadFile(filepath.Join(g.dir, e.Name()))
		g.files[inode(filepath.Join(g.dir, e.Name()))] = string(b)
	}
	return g
}

// still checks that a crash right now would leave a whole database. To read
// the files would break the leases on them.
func (g *dbGuest) still(when string) {
	g.t.Helper()
	is := g.files[inode(g.db)] + " " + g.files[inode(g.db+"-wal")] + g.files[inode(g.db+"-journal")]
	if !slices.Contains(g.whole, is) {
		g.t.Errorf("%s: %q meanwhile", when, is)
	}
}

func (g *dbGuest) last() string { return g.whole[len(g.whole)-1] }

// done: every act was.
func (g *dbGuest) done(said []string) bool {
	return !slices.ContainsFunc(said, func(s string) bool { return s != "OK" && s != "DEL" })
}

func (g *dbGuest) call() []string {
	g.t.Helper()
	r := doSwapSQLite(req{Root: g.dir, Label: swapLabel, Sets: []sqliteSet{g.set}})
	if !r.OK || len(r.Results) != len(g.set.Acts) {
		g.t.Fatalf("%+v", r)
	}
	return r.Results
}

// state is what is at the paths of the database and of its sidecars.
func (g *dbGuest) state() string {
	s := ""
	for _, p := range []string{g.db, g.db + "-wal", g.db + "-journal"} {
		b, _ := os.ReadFile(p)
		if s += string(b); p == g.db {
			s += " "
		}
	}
	return s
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

// opener has a program open the database that was at the path so many points
// ago, by the name it has by now, and gives what it got when it has it.
func (g *dbGuest) opener(ino uint64) chan *os.File {
	ents, _ := os.ReadDir(g.dir)
	for _, e := range ents {
		p := filepath.Join(g.dir, e.Name())
		if ino == 0 || inode(p) != ino {
			continue
		}
		opened := make(chan *os.File, 1)
		go func() {
			f, err := os.OpenFile(p, os.O_RDWR, 0)
			if err != nil && !errors.Is(err, unix.ENOENT) {
				g.t.Errorf("open: %v", err)
			}
			opened <- f
		}()
		time.Sleep(2 * time.Millisecond) // it waits for the lease by now
		return opened
	}
	return nil
}

// Whenever a program opens the database, it has the one at the path when the
// call is over, whole, or one it cannot use. Looked: it had looked the path up
// that many points before, and opens what was there then. An agent killed at
// any moment, also while it takes its steps back, leaves a whole one.
func TestSwapSQLiteAndAProgramThatOpensIt(t *testing.T) {
	lockOutFor = 20 * time.Millisecond
	t.Cleanup(func() { lockOutFor = time.Second })
	for _, shape := range dbShapes {
		for looked := 0; looked < 6; looked++ {
			for n, end := 1, false; !end; n++ {
				g := newDBGuest(t, shape)
				var was []uint64 // the database at each point so far
				var opened chan *os.File
				points := 0
				at(t, func(step, _ string) {
					points++
					g.still(fmt.Sprintf("%s, looked %d before, point %d: %d, %s", shape.name, looked, n, points, step))
					if was = append(was, inode(g.db)); points == n && points > looked {
						opened = g.opener(was[n-1-looked])
					}
				})
				said := g.call()
				end = points < n
				name := fmt.Sprintf("%s, looked %d before, point %d: %v", shape.name, looked, n, said)
				if s := g.state(); !slices.Contains(g.whole, s) || g.done(said) != (s == g.last()) || s[0] == ' ' && !g.done(said) {
					t.Errorf("%s: left as %q", name, s)
				}
				if opened != nil {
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
// at the path, and nothing of another version is put beside it, or left there
// when the step had taken the database away. Only one that it puts over head's
// database, when the step is all done, has head's sidecar beside it. So it is
// when another program has waited for the database since an earlier point.
func TestSwapSQLiteKeepsWhatAProgramDid(t *testing.T) {
	lockOutFor = 20 * time.Millisecond
	t.Cleanup(func() { lockOutFor = time.Second })
	did := map[string]func(g *dbGuest) bool{ // false: it could not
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
	}
	for _, shape := range dbShapes {
		for what, f := range did {
			for waits := 0; waits < 10; waits++ { // from that point on, 0: none does
				for n, end := max(waits, 1), false; !end; n++ {
					g := newDBGuest(t, shape)
					points, ok, over := 0, false, ""
					var opened chan *os.File
					at(t, func(string, string) {
						if points++; points == waits {
							opened = g.opener(g.set.Files[0].Was.Ino)
						}
						if points == n {
							over = g.files[inode(g.db)]
							ok = f(g)
						}
					})
					said := g.call()
					end = points < n
					if opened != nil {
						(<-opened).Close()
					}
					db, wal, _ := strings.Cut(g.state(), " ")
					switch {
					case !ok:
						ok = slices.Contains(g.whole, db+" "+wal) && (db != "" || g.done(said))
					case what == "removed":
						ok = db == "" || shape.apart && db == "head" // head's was not in place yet
					default: // over a database: the -wal of that one is its program's to remove
						ok = db == "mine" && (wal == "" || over == "head" && wal == "head"+shape.head || over != "" && over != "head" && wal == "old"+shape.here)
					}
					if !ok {
						t.Errorf("%s, %s at point %d, another waits from %d: %v, left as %q %q", shape.name, what, n, waits, said, db, wal)
					}
					g.nothingLeft()
				}
			}
		}
	}
}

// A file that a program puts at the path right before a rename takes it from
// there goes back, or gets a name of its own when there is another by then. If
// it cannot have one, it is still there, and the answer says where.
func TestSwapSQLiteGivesBackWhatIsNotIts(t *testing.T) {
	t.Cleanup(func() { renameat2 = unix.Renameat2 })
	for _, shape := range []dbShape{dbShapes[0], dbShapes[2]} { // its database goes for another, or goes
		for _, tc := range []struct {
			then   string // what the program does right after the rename
			full   bool   // no name can be added to the folder
			want   string // at the path, and in a conflict copy
			answer string
		}{
			{"", false, "mine/", "KEPT"},
			{"removes", false, "mine/", "KEPT"},
			{"newer", false, "newer/mine", "KEPT COPY "},
			{"newer", true, "newer/", "ERR a program's file is at "},
		} {
			g := newDBGuest(t, shape)
			copied := g.dir + "/x (" + swapLabel + ").db"
			renameat2 = func(d int, from string, e int, to string, flags uint) error {
				if tc.full && to == filepath.Base(copied) {
					return unix.ENOSPC
				}
				return unix.Renameat2(d, from, e, to, flags)
			}
			over := func(what string) {
				g.put(g.dir+"/new", what)
				if err := os.Rename(g.dir+"/new", g.db); err != nil {
					t.Error(err)
				}
			}
			points := 0
			at(t, func(step, _ string) {
				if points++; step == "rename" && points == 2 {
					over("mine")
				} else if step == "renamed" && points == 3 && tc.then == "newer" {
					over("newer")
				} else if step == "renamed" && points == 3 && tc.then == "removes" {
					_ = os.Remove(g.db)
				}
			})
			said := g.call()
			there, _ := os.ReadFile(g.db)
			second, _ := os.ReadFile(copied)
			if got := string(there) + "/" + string(second); got != tc.want || !strings.HasPrefix(said[0], tc.answer) {
				t.Errorf("%s, %+v: %q, left %q", shape.name, tc, said, got)
			}
			if renameat2 = unix.Renameat2; tc.full {
				kept := g.sweep()
				if len(kept) != 1 || !strings.Contains(said[0], kept[0]) {
					t.Errorf("%s, %+v: %q, and %q is to be settled", shape.name, tc, said, kept)
				}
				g.settle(kept)
				if second, _ = os.ReadFile(copied); string(second) != "mine" {
					t.Errorf("%s, %+v: the program's file is gone", shape.name, tc)
				}
			}
			g.nothingLeft()
		}
	}
}

// A database that has gone does not come back beside a sidecar of head's that
// cannot be taken away: a program that wanted it then finds none.
func TestSwapSQLiteStopsWhereItCannotGoBack(t *testing.T) {
	t.Cleanup(func() { renameat2 = unix.Renameat2 })
	for _, shape := range dbShapes {
		if !shape.apart || shape.head == "" {
			continue
		}
		g := newDBGuest(t, shape)
		var opened chan *os.File
		at(t, func(step, _ string) {
			if g.still(shape.name + ", " + step); g.files[inode(g.db+shape.head)] == "head"+shape.head && opened == nil {
				opened = g.opener(g.set.Files[0].Was.Ino)
				renameat2 = func(d int, from string, e int, to string, flags uint) error {
					if from == "x.db"+shape.head {
						return unix.ENOSPC
					}
					return unix.Renameat2(d, from, e, to, flags)
				}
			}
		})
		if said := g.call(); !strings.HasPrefix(said[0], "ERR ") || g.state() != " head"+shape.head {
			t.Errorf("%s: %q, left as %q", shape.name, said, g.state())
		}
		renameat2 = unix.Renameat2
		if f := <-opened; f != nil {
			if !locked(f) {
				t.Errorf("%s: the program can use a database that is not there any more", shape.name)
			}
			f.Close()
		}
		g.nothingLeft()
	}
}

// An agent that is killed at any point leaves a whole database, or, where one
// cannot be told from its files, none. What it leaves beside it the host
// removes, but never a file that a program put at the path meanwhile (put:
// before the first rename there).
func TestSwapSQLiteThatEndsHalfWay(t *testing.T) {
	const child = "PT_SWAP_SQLITE_CHILD"
	if c := strings.Split(os.Getenv(child), "/"); len(c) == 3 {
		shape, _ := strconv.Atoi(c[0])
		g := newDBGuest(t, dbShapes[shape])
		points := 0
		between = func(string, string) {
			if points++; points == 2 && c[2] == "put" {
				g.put(g.dir+"/new", "mine")
				_ = os.Rename(g.dir+"/new", g.db)
			}
			if strconv.Itoa(points) == c[1] {
				_ = unix.Kill(os.Getpid(), unix.SIGKILL)
				select {}
			}
		}
		fmt.Printf("dir %s\n", g.dir)
		g.call()
		return
	}
	for i, shape := range dbShapes {
		for _, put := range []string{"", "put"} {
			seen := map[string]bool{}
			for n, end := 1, false; !end; n++ {
				tmp := t.TempDir()
				c := exec.Command(os.Args[0], "-test.run=^TestSwapSQLiteThatEndsHalfWay$")
				c.Env = append(os.Environ(), fmt.Sprintf("%s=%d/%d/%s", child, i, n, put), "TMPDIR="+tmp)
				out, err := c.CombinedOutput()
				if end = err == nil; end {
					break
				} else if !strings.Contains(err.Error(), "killed") {
					t.Fatalf("%v %s", err, out)
				}
				_, dir, _ := strings.Cut(string(out), "dir ")
				dir, _, _ = strings.Cut(dir, "\n")
				g := &dbGuest{gapGuest: &gapGuest{t: t, dir: dir}, db: dir + "/x.db"}
				s := g.state()
				kept := g.sweep()
				g.settle(kept)
				g.nothingLeft()
				copied, _ := filepath.Glob(dir + "/x (*")
				if len(copied) != len(kept) || len(kept) > 1 {
					t.Errorf("%s %s, killed at point %d: settled %q as %q", shape.name, put, n, kept, copied)
				}
				if put != "" && n > 1 {
					mine := strings.HasPrefix(s, "mine ")
					if strings.HasPrefix(s, "mine head") {
						t.Errorf("%s, killed at point %d: left as %q", shape.name, n, s)
					}
					for _, p := range copied {
						b, _ := os.ReadFile(p)
						mine = mine || string(b) == "mine"
					}
					if !mine {
						t.Errorf("%s, killed at point %d: the program's database is gone, left as %q", shape.name, n, s)
					}
					continue
				}
				if !slices.Contains(newDBGuest(t, shape).whole, s) {
					t.Errorf("%s, killed at point %d: left as %q", shape.name, n, s)
				}
				seen[s] = true
			}
			if want := newDBGuest(t, shape).whole; put == "" && len(seen) != len(want) {
				t.Errorf("%s: killed in %v, want each of %q", shape.name, seen, want)
			}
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
			g := newDBGuest(t, dbShapes[0])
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
	g := newDBGuest(t, dbShapes[0])
	acts := 0
	at(t, func(step, _ string) {
		if step != "act" {
			return
		} else if acts++; acts == 2 {
			time.Sleep(swapFor)
		}
	})
	if said := g.call(); !slices.Equal(said, []string{"OK", "AGAIN", "AGAIN", "AGAIN"}) || g.state() != "both old-wal" {
		t.Errorf("%v, left as %q", said, g.state())
	}
	g.nothingLeft()

	one, two := newDBGuest(t, dbShapes[0]), newDBGuest(t, dbShapes[0])
	points := 0
	at(t, func(string, string) {
		if points++; points == 1 {
			time.Sleep(swapFor)
		}
	})
	root := filepath.Dir(filepath.Dir(one.dir))
	r := doSwapSQLite(req{Root: root, Label: swapLabel, Sets: []sqliteSet{one.set, two.set}})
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

// A program that waits for the database has it once the names in the folder are
// on the disk, also those of a step that was undone; or in time, if the disk
// is slow. When the disk does not take them, the database that was there is.
func TestSwapSQLiteWritesTheFolderFirst(t *testing.T) {
	t.Cleanup(func() { syncFolder = (*os.File).Sync })
	type tcase struct {
		shape dbShape
		step  string // a program opens the database that was there, at step; or the one that is, before the "second" act
		disk  string // slow, or fails
		want  int    // times the folder is written
	}
	tcs := []tcase{
		{dbShapes[0], "", "slow", 1},
		{dbShapes[0], "off", "", 1},   // HELD, after a rename
		{dbShapes[0], "first", "", 0}, // HELD, before any
		{dbShapes[0], "second", "fails", 1},
	}
	for _, sh := range dbShapes {
		tcs = append(tcs, tcase{sh, "", "", 1}, tcase{sh, "", "fails", 1})
	}
	for _, tc := range tcs {
		g := newDBGuest(t, tc.shape)
		var n atomic.Int32
		var opened chan *os.File
		end, ended := make(chan struct{}), make(chan struct{})
		syncFolder = func(d *os.File) error {
			n.Add(1)
			if tc.disk == "slow" {
				<-end
				close(ended)
				return nil
			} else if inodeAt(d) != inode(g.dir) {
				t.Errorf("%+v: wrote something else than the folder", tc)
			}
			if opened == nil {
				opened = g.opener(inode(g.db))
			}
			select {
			case f := <-opened:
				t.Errorf("%+v: a program had the database before", tc)
				opened <- f
			default:
			}
			if tc.disk == "fails" {
				return unix.EIO
			}
			return d.Sync()
		}
		acts := 0
		at(t, func(step, _ string) {
			g.still(fmt.Sprintf("%+v: %s", tc, step))
			if step == "act" {
				acts++
			}
			if tc.step == "second" && acts == 2 && opened == nil {
				opened = g.opener(inode(g.db))
			} else if opened == nil && (step == tc.step || tc.step == "first") {
				opened = g.opener(g.set.Files[0].Was.Ino)
			}
		})
		t0 := time.Now()
		said := g.call()
		if d := time.Since(t0); int(n.Load()) != tc.want || g.done(said) != (tc.step == "" && tc.disk != "fails") || d > swapFor+500*time.Millisecond {
			t.Errorf("%+v: %v after %v, the folder was written %d times", tc, said, d, n.Load())
		}
		if tc.disk == "fails" && (g.done(said[:1]) || g.state() != g.whole[0] || tc.step == "" && !strings.HasPrefix(said[0], "ERR ")) {
			t.Errorf("%+v: %v, left as %q", tc, said, g.state())
		}
		if close(end); tc.disk == "slow" {
			<-ended
		}
		if opened != nil {
			if f := <-opened; f != nil {
				if inode(g.db) != inodeAt(f) && !locked(f) {
					t.Errorf("%+v: the program has another database than the one at the path", tc)
				}
				f.Close()
			}
		}
		g.nothingLeft()
	}
}

// Nothing is touched when the folder could not be written afterwards.
func TestSwapSQLiteThatCannotWriteTheFolder(t *testing.T) {
	was := openFolder
	t.Cleanup(func() { openFolder = was })
	openFolder = func(leafDir) (*os.File, error) { return nil, unix.EMFILE }
	g := newDBGuest(t, dbShapes[0])
	at(t, func(step, _ string) {
		if step == "rename" {
			t.Error("a file was renamed")
		}
	})
	if said := g.call(); !strings.HasPrefix(said[0], "ERR ") || g.state() != g.whole[0] {
		t.Errorf("%v, left as %q", said, g.state())
	}
	g.nothingLeft()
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
	f := late(newDBGuest(t, dbShapes[0]))
	time.Sleep(5 * lockOutFor)
	if !locked(f) {
		t.Error("the program could use a database that is not there any more")
	}
	f.Close()
	none("closed")

	g := newDBGuest(t, dbShapes[0])
	if err := os.Link(g.db, g.dir+"/other"); err != nil {
		t.Fatal(err)
	}
	g.set.Files[0].Was = stampOf(t, g.db)
	if f = late(g); locked(f) {
		t.Error("a database with another name was locked")
	}
	f.Close()

	f = late(newDBGuest(t, dbShapes[0]))
	defer f.Close()
	var st unix.Stat_t
	_ = unix.Fstat(int(f.Fd()), &st)
	if lockOutEnd(st.Dev + 1); kept() == 0 || !locked(f) {
		t.Error("not kept any more when another volume is unmounted")
	}
	if lockOutEnd(st.Dev); kept() > 0 || locked(f) {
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
		g := newDBGuest(t, dbShapes[0])
		f(g)
		if r := doSwapSQLite(req{Root: g.dir, Label: swapLabel, Sets: []sqliteSet{g.set}}); r.OK || g.state() != "old old-wal" {
			t.Errorf("%s: %+v, left as %q", name, r, g.state())
		}
	}
	one := newDBGuest(t, dbShapes[0])
	for _, r := range []req{{}, {Root: "/", Label: swapLabel}, {Root: "/", Label: swapLabel, Sets: make([]sqliteSet, sqliteSetsMax+1)}, {Root: one.dir, Sets: []sqliteSet{one.set}}} {
		if doSwapSQLite(r).OK {
			t.Errorf("%d databases under %q were accepted", len(r.Sets), r.Root)
		}
	}
	proc := sqliteSet{Files: []sqliteFile{{Path: "/proc/version"}}, Acts: []sqliteAct{{Path: "/proc/version"}}}
	outside := sqliteSet{Files: []sqliteFile{{Path: "/etc/hostname"}}, Acts: []sqliteAct{{Path: "/etc/hostname"}}}
	r := doSwapSQLite(req{Root: "/proc", Label: swapLabel, Sets: []sqliteSet{proc, outside}})
	if !r.OK || r.Results[0] != "ERR unsupported filesystem" || !strings.HasPrefix(r.Results[1], "ERR ") {
		t.Errorf("%+v", r)
	}
	gone := newDBGuest(t, dbShapes[0])
	_ = os.RemoveAll(gone.dir)
	if said := gone.call(); said[0] != "KEPT" {
		t.Errorf("no folder: %v", said)
	}
}
