package volgw

import (
	"bytes"
	"errors"
	"fmt"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"syscall"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// foldSQLite runs a program on a database x.db of rows t(v), and keeps the
// database's files each time it calls save. c is an open connection.
const foldSQLite = `
import os, shutil, sqlite3, sys
os.chdir(sys.argv[1])
FILES = ("x.db", "x.db-wal", "x.db-journal", "x.db-shm")
saves = 0
def save():
    global saves
    os.mkdir(str(saves))
    for f in FILES:
        if os.path.isdir(f):
            os.mkdir("%d/%s" % (saves, f))
        elif os.path.exists(f):
            shutil.copyfile(f, "%d/%s" % (saves, f))
    saves += 1
def connect(p, mode="wal"):
    c = sqlite3.connect(p, isolation_level=None)
    c.execute("PRAGMA journal_mode=" + mode)
    c.execute("PRAGMA wal_autocheckpoint=0")
    c.execute("CREATE TABLE IF NOT EXISTS t(v)")
    return c
def add(*rows):
    for v in rows:
        c.execute("INSERT INTO t VALUES(?)", (v,))
def checkpoint(how="PASSIVE"):
    assert c.execute("PRAGMA wal_checkpoint(%s)" % how).fetchone()[0] == 0
def killed():
    # What a program that was killed leaves: the files, and no connection.
    global c
    for f in FILES:
        if os.path.exists(f):
            shutil.copyfile(f, f + ".left")
    c.close()
    for f in FILES:
        if os.path.exists(f):
            os.remove(f)
        if os.path.exists(f + ".left"):
            os.rename(f + ".left", f)
def theirs(*rows, mode="wal"):
    # Another sandbox's version, made from the first save.
    shutil.copytree("0", "their")
    o = connect("their/x.db", mode)
    for v in rows:
        o.execute("INSERT INTO t VALUES(?)", (v,))
    shutil.copytree("their", "theirs")
def other(*rows, log=False):
    # Another database takes x.db's place.
    o = connect("other.db")
    for v in rows[:-1] if log else rows:
        o.execute("INSERT INTO t VALUES(?)", (v,))
    o.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    if log:
        o.execute("INSERT INTO t VALUES(?)", (rows[-1],))
        shutil.copyfile("other.db-wal", "x.db-wal")
    shutil.copyfile("other.db", "new.db")
    os.rename("new.db", "x.db")
`

// foldSQLiteRows prints the rows of the databases in the folders it is given.
const foldSQLiteRows = `
import os, sqlite3, sys
for d in sys.argv[1:]:
    p = d + "/x.db"
    print(*(r[0] for r in sqlite3.connect(p).execute("SELECT v FROM t ORDER BY v")) if os.path.exists(p) else ["none"])
`

func python(t *testing.T, args ...string) string {
	t.Helper()
	out, err := exec.Command("python3", append([]string{"-c"}, args...)...).CombinedOutput()
	if err != nil {
		t.Fatalf("python3: %v\n%s", err, out)
	}
	return string(out)
}

// sqliteVolume is a volume with a program's database, and the saves its
// sandbox made meanwhile, waiting to be merged.
type sqliteVolume struct {
	*mergeRig
	head  volimg.CommitRef
	jobs  []MergeJob
	files map[string][]byte // by headTree's sum
}

// newSQLiteVolume runs the program. Its first save is on the volume. So is the
// version of another sandbox (theirs), when it says "head"; with "batch" that
// one is merged together with the saves, before them.
func newSQLiteVolume(t *testing.T, program, theirs string) *sqliteVolume {
	if err := exec.Command("python3", "-c", "import sqlite3").Run(); err != nil {
		t.Skip("needs python3 with sqlite3")
	}
	v, dir := &sqliteVolume{mergeRig: newMergeRig(t, 0), files: map[string][]byte{}}, t.TempDir()
	python(t, foldSQLite+program, dir)
	side := func(base volimg.CommitRef, had, save string) volimg.CommitRef {
		return v.side(base, func(fs *volimg.Volfs, img *volimg.Layered) {
			for _, f := range []string{"x.db", "x.db-wal", "x.db-journal", "x.db-shm"} {
				was, _ := os.ReadFile(filepath.Join(dir, had, f))
				is, err := os.ReadFile(filepath.Join(dir, save, f))
				if errors.Is(err, syscall.EISDIR) {
					v.must(fs.Remove("a/"+f, false))
					_, err := fs.Mkdir("a/"+f, volimg.Attrs{Mode: 0o755})
					v.must(err)
				} else if err == nil && (was == nil || !bytes.Equal(was, is)) {
					writeBench(v.mergeRig, fs, img, "a/"+f, is)
					v.files[sumOf(is)] = is
				} else if err != nil && was != nil {
					v.must(fs.Remove("a/"+f, false))
				}
			}
		})
	}
	v.head = side(foldHead(v.mergeRig), "none", "0")
	if theirs != "" {
		other := side(v.head, "0", "theirs")
		v.jobs = []MergeJob{driveJob("b1", "mB", other, v.head, false)}
		if theirs == "head" {
			defer func() { v.head, v.jobs = other, v.jobs[1:] }()
		}
	}
	for prev, i := v.head, 1; ; i++ {
		had, save := fmt.Sprint(i-1), fmt.Sprint(i)
		if _, err := os.Stat(filepath.Join(dir, save)); err != nil {
			return v
		}
		next := side(prev, had, save)
		v.jobs = append(v.jobs, driveJob("a"+save, "mA", next, prev, i > 1))
		prev = next
	}
}

var sqliteLine = regexp.MustCompile(`(?m)^a/x( \(conflict.*\))?(\.db\S*) t=.*(sum=\S+)$`)

// rows are those of x.db in a headTree, and of each conflict copy.
func (v *sqliteVolume) rows(tree string) string {
	dirs := map[string]string{"": v.t.TempDir()}
	for _, m := range sqliteLine.FindAllStringSubmatch(tree, -1) {
		if dirs[m[1]] == "" {
			dirs[m[1]] = v.t.TempDir()
		}
		v.must(os.WriteFile(filepath.Join(dirs[m[1]], "x"+m[2]), v.files[m[3]], 0o644))
	}
	args := []string{foldSQLiteRows}
	for _, name := range slices.Sorted(maps.Keys(dirs)) {
		args = append(args, dirs[name])
	}
	return strings.ReplaceAll(strings.TrimSpace(python(v.t, args...)), "\n", ", copy ")
}

// A program goes on with its SQLite database while its saves wait, and they are
// merged at once. The volume then has what it has when each save is merged on
// its own (mergeBoth), with each row that was committed, in the database or in a
// conflict copy beside it. Saves that only write the database still fold.
func TestMergeFoldKeepsSQLiteDatabases(t *testing.T) {
	const program = "c = connect('x.db')\n"
	const logged = program + "add(1); checkpoint(); add(2, 3); save()\n" // 2 and 3 are in the log only
	for _, tc := range []struct {
		name, run, theirs string
		folded            int
		want              string
	}{
		{"the log grows, 13 saves", program + "add(1); save()\nfor i in range(13): add(i+2); save()", "", 13, "1 2 3 4 5 6 7 8 9 10 11 12 13 14"},
		{"the log grows and is checkpointed", program + "add(1); save()\nfor i in range(6):\n  add(i+2)\n  if i % 2: checkpoint('PASSIVE' if i < 3 else 'TRUNCATE')\n  save()", "", 6, "1 2 3 4 5 6 7"},
		{"transactions with a journal, 6 saves", "c = connect('x.db', 'delete')\nadd(1); save()\nfor i in range(6): add(i+2); save()", "", 6, "1 2 3 4 5 6 7"},
		{"a new database", "save()\n" + program + "add(1); save(); add(2); save()", "", 2, "1 2"},
		{"it is read in between", program + "add(1); save(); add(2); save()\nopen('x.db-shm', 'ab').write(b'x'); save(); add(3); save()", "", 3, "1 2 3"},

		{"the log is written, then the file goes", logged + "add(4); save(); os.remove('x.db'); save()", "", 0, "1 2 3 4"},
		{"the log is written, then it goes", logged + "add(4); save(); killed(); os.remove('x.db-wal'); open('x.db-shm', 'ab').write(b'x'); save()", "", 0, "1 2 3 4"},
		{"the file goes, and its connection writes on", logged + "os.remove('x.db'); save(); add(4); save()", "", 0, "none, copy 1 2 3"},
		{"the file goes, and the log is written, in one save", logged + "os.remove('x.db'); add(4); save(); add(5); save()", "", 0, "none"},
		{"the log goes, then another database comes", logged + "killed(); os.remove('x.db-wal'); save(); other(1, 2); save()", "", 0, "1 2, copy 1 2 3"},
		{"the log is emptied, then another database comes", logged + "killed(); os.truncate('x.db-wal', 0); save(); other(1, 2); save()", "", 0, "1 2, copy 1 2 3"},
		{"the log goes, then another database comes with its own", logged + "killed(); os.remove('x.db-wal'); save(); other(1, 2, log=True); save()", "", 0, "1 2, copy 1 2 3"},
		{"a log without its database is written", logged + "killed(); os.remove('x.db'); os.rename('0', 'was'); saves = 0; save()\nfor i in range(2): open('x.db-wal', 'ab').write(b'x'); save()", "", 0, "none"},
		{"all of it goes, and it is made again", logged + "add(4); save(); killed()\nfor f in FILES[:2]: os.remove(f)\nsave(); " + program + "add(5); save()", "", 0, "5"},

		{"another sandbox wrote it before", logged + "theirs(9); add(4); save(); add(5); save()", "head", 0, "1 2 3 4 5, copy 1 2 3 9"},
		{"another sandbox opened it", program + "add(1); c.close(); save(); theirs(9); " + program + "add(2); save(); add(3); save()", "head", 0, "1 2 3, copy 1 9"},
		{"another sandbox closed it", program + "add(1); save(); theirs(9, mode='delete'); add(2); c.execute('PRAGMA journal_mode=delete'); save(); add(3); save()", "head", 0, "1 2 3, copy 1 9"},
		{"another sandbox closed it, and it is checkpointed", program + "add(1); o = connect('x.db'); o.execute('BEGIN'); o.execute('SELECT * FROM t').fetchall(); add(2); save()\n" +
			"theirs(9, mode='delete'); checkpoint(); save(); o.execute('COMMIT'); checkpoint(); save()", "head", 0, "1 2 9"},
		{"another sandbox gave it a log", "c = connect('x.db', 'delete')\nadd(1); save(); theirs(9); add(2); save(); add(3); save()", "head", 0, "1 2 3, copy 1 9"},
		{"another sandbox's save is merged first", logged + "theirs(9); add(4); save(); add(5); save()", "batch", 0, "1 2 3 4 5, copy 1 2 3 9"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			v := newSQLiteVolume(t, tc.run, tc.theirs)
			tree := mergeBoth(t, v.mergeRig, foldCase{head: v.head, folded: tc.folded, jobs: v.jobs})
			if got := v.rows(tree); got != tc.want {
				t.Errorf("the volume has the rows %q, want %q, in\n%s", got, tc.want, tree)
			}
		})
	}
}

// A folder takes the place of the database file, and each path is merged by
// itself from then on. The save before, which wrote only the log, is merged
// first: another sandbox's version moves aside whole, with its log.
func TestMergeFoldEndsWhereAFolderTakesADatabasesPlace(t *testing.T) {
	const program = "c = connect('x.db')\nadd(1); checkpoint(); add(2, 3); save()\n"
	const folder = "os.remove('x.db'); os.mkdir('x.db'); save()"
	for _, tc := range []struct{ name, run, theirs, want string }{
		{"another sandbox wrote it", program + "theirs(9); add(4); save(); killed(); " + folder, "head", "copy 1 2 3 9"},
		{"nobody else did, and the save before made no transaction", program + "killed(); open('x.db-wal', 'ab').write(b'x'); save(); " + folder, "", "none"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			v := newSQLiteVolume(t, tc.run, tc.theirs)
			tree := mergeBoth(t, v.mergeRig, foldCase{head: v.head, jobs: v.jobs})
			if got := v.rows(tree); !slices.Contains(strings.Split(got, ", "), tc.want) {
				t.Errorf("the volume has the rows %q, want %q, in\n%s", got, tc.want, tree)
			}
		})
	}
}

// In git mode the last save wins and nothing is kept beside it. A program that
// goes on writing the log of a database file that is gone has nothing that
// anyone can read, so its saves do not take the rows that another sandbox has
// added. Where nobody has, the volume follows the program.
func TestMergeGitModeLogAloneTakesNoDatabase(t *testing.T) {
	const program = "c = connect('x.db')\nadd(1); checkpoint(); add(2, 3); save()\n"
	for _, tc := range []struct{ name, run, theirs, want string }{
		{"another sandbox wrote it", program + "theirs(9); os.remove('x.db'); add(4); save(); add(5); save()", "head", "1 2 3 9"},
		{"another sandbox wrote it, merged at once", program + "theirs(9); os.remove('x.db'); add(4); save(); add(5); save()", "batch", "1 2 3 9"},
		{"then the program makes a new one", program + "theirs(9); os.remove('x.db'); add(4); save(); killed(); os.remove('x.db-wal')\n" +
			"c = connect('x.db'); add(7); save()", "head", "7"},
		{"nobody else wrote it", program + "os.remove('x.db'); add(4); save(); add(5); save()", "", "none"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			v := newSQLiteVolume(t, tc.run, tc.theirs)
			for i := range v.jobs {
				v.jobs[i].KeepBoth = false
			}
			tree := mergeBoth(t, v.mergeRig, foldCase{head: v.head, jobs: v.jobs})
			if got := v.rows(tree); got != tc.want {
				t.Errorf("the volume has the rows %q, want %q, in\n%s", got, tc.want, tree)
			}
		})
	}
}

// What a sync brought is no write of the program, and neither is a file it
// brought and the program removed before a save had it (MergeJob.Removed).
func TestMergeFoldStopsAtADatabaseThatASyncTouched(t *testing.T) {
	const db, wal, journal = "a/x.db", "a/x.db-wal", "a/x.db-journal"
	theirs := volimg.VidOf("vc_01M3WFYCJCNZN6Z7P83HT1FZZZ")
	type save struct {
		writes, copies, gone []string
		removed              string
		foreign              bool // the save says that what is gone is not its own removal
	}
	own := save{writes: []string{db, wal}}
	for name, saves := range map[string][]save{
		"a copy":               {{copies: []string{db, wal}}, own},
		"a copy of a journal":  {own, {copies: []string{journal}}},
		"a journal it took":    {{writes: []string{db, journal}}, {copies: []string{db}, gone: []string{journal}}},
		"a log it took":        {{writes: []string{db}}, {gone: []string{wal}, foreign: true}},
		"a log it took first":  {{gone: []string{wal}, foreign: true}, {writes: []string{db}}},
		"a removed file":       {own, {writes: []string{db}, removed: journal}},
		"a removed file first": {{writes: []string{db}, removed: journal}, own},
	} {
		t.Run(name, func(t *testing.T) {
			r := newMergeRig(t, 0)
			make := func(base volimg.CommitRef, s save) volimg.CommitRef {
				r.stamp = map[string][16]byte{}
				for _, p := range s.copies {
					r.stamp[p] = theirs
				}
				return r.side(base, func(fs *volimg.Volfs, img *volimg.Layered) {
					for i, p := range slices.Concat(s.writes, s.copies) {
						writeBench(r, fs, img, p, benchBytes(10*r.n+i, 900))
					}
					for _, p := range s.gone {
						r.must(fs.Remove(p, false))
					}
				})
			}
			head := make(foldHead(r), own)
			var jobs []MergeJob
			for prev, i := head, 0; i < len(saves); i++ {
				side := make(prev, saves[i])
				jobs = append(jobs, driveJob(fmt.Sprint("a", i), "mA", side, prev, i > 0))
				if saves[i].foreign {
					jobs[i].ForeignRemoved = saves[i].gone
				}
				if p := saves[i].removed; p != "" {
					jobs[i].Removed = []RemovedCopyJSON{{Path: p, Vid: volimg.VidString(theirs)}}
				}
				prev = side
			}
			mergeBoth(t, r, foldCase{head: head, jobs: jobs})
		})
	}
}
