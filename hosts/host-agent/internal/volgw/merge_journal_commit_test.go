package volgw

import (
	"bytes"
	"context"
	"errors"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// journalStates writes the states of a folder with databases, a folder each.
//
// "1" has x.db with row 1, and then a transaction adds row 2, one row 3 and one
// row 4. "2 written" is taken where the kernel kills the process as it is about
// to remove (or empty) the journal, the last step of the commit, and "2" after
// that step. "2 undone" is "2 written" when another program has opened it, and
// "9" is what another writer made of "1".
//
// "both 2" has x.db and y.db with row 2 from one transaction. Its commit is the
// removal of a third file that both journals name: "both written" is before
// that, "both committed" after it, with the journals still there.
//
// "mode set" is "1" after a transaction that only changed the journal mode, and
// "mode written" is before its last step.
//
// "large 1" has x.db with row 1 and 1100 pages of data (4.5 MB), and a transaction that
// does not fit in the cache changes all of it to "large 2". "large cut" is taken
// where the process is killed before the commit: many pages are written. In
// "large cut, gone" somebody has removed (or emptied) the journal by hand.
//
// The others have a journal that is no longer in use: "ended" one that a commit
// ended by zeroing its header, "wal" one of zeros beside rows 2 and 3 in the
// -wal, and "no database" one beside a file that is none.
const journalStates = `
import ctypes, os, platform, shutil, sqlite3, struct, sys
os.chdir(sys.argv[1]); mode = sys.argv[2]
arm = platform.machine() == "aarch64"
unlink = [35] if arm else [87, 263] # unlink, unlinkat
steps = {"delete": unlink, "truncate": [46] if arm else [77]}[mode] # ftruncate

def killed_at(calls):
    ins = [(0x20, 0, 0, 0)] # the number of the system call
    for n in calls:
        ins += [(0x15, 0, 1, n), (0x06, 0, 0, 0x80000000)] # this one: kill the process
    ins.append((0x06, 0, 0, 0x7fff0000)) # else: allow
    code = ctypes.create_string_buffer(b"".join(struct.pack("HBBI", *i) for i in ins))
    class Prog(ctypes.Structure):
        _fields_ = [("len", ctypes.c_ushort), ("filter", ctypes.c_void_p)]
    libc, one, zero = ctypes.CDLL(None, use_errno=True), ctypes.c_ulong(1), ctypes.c_ulong(0)
    prog = Prog(len(ins), ctypes.addressof(code))
    assert libc.prctl(38, one, zero, zero, zero) == 0 and libc.prctl(22, ctypes.c_ulong(2), ctypes.byref(prog)) == 0

def connect(d, mode=mode, db="x.db"):
    c = sqlite3.connect(d + "/" + db, isolation_level=None)
    c.execute("PRAGMA journal_mode=" + mode); c.execute("PRAGMA synchronous=FULL"); c.execute("CREATE TABLE IF NOT EXISTS t(v)")
    return c

def add(d, v, stop=False, mode=mode):
    c = connect(d, mode)
    if stop: killed_at(steps)
    c.execute("INSERT INTO t VALUES(?)", (v,)); c.close()

def rows(d, db="x.db"):
    shutil.copytree(d, "look"); c = sqlite3.connect("look/" + db)
    out = [r[0] for r in c.execute("SELECT v FROM t ORDER BY v")]
    c.close(); shutil.rmtree("look")
    return out

def killed(f):
    pid = os.fork()
    if pid == 0:
        f(); os._exit(0)
    assert os.WIFSIGNALED(os.waitpid(pid, 0)[1])

def end(journal):
    if mode == "delete": os.remove(journal)
    else: os.truncate(journal, 0)

os.mkdir("w"); connect("w").close(); add("w", 1)
shutil.copytree("w", "1"); shutil.copytree("w", "9"); add("9", 9)
for v in 2, 3, 4:
    killed(lambda: add("w", v, stop=True))
    shutil.copytree("w", "%d written" % v)
    assert rows("w") == list(range(1, v))
    end("w/x.db-journal")
    shutil.copytree("w", str(v))
    assert rows("w") == list(range(1, v + 1))
shutil.copytree("2 written", "2 undone"); c = connect("2 undone"); c.close()

shutil.copytree("1", "both 1"); shutil.copyfile("1/x.db", "both 1/y.db")
shutil.copytree("both 1", "b")
def both():
    c = connect("b"); c.execute("ATTACH 'b/y.db' AS y"); c.execute("PRAGMA y.synchronous=FULL"); c.execute("PRAGMA y.journal_mode=" + mode)
    c.execute("BEGIN"); c.execute("INSERT INTO main.t VALUES(2)"); c.execute("INSERT INTO y.t VALUES(2)")
    killed_at(unlink); c.execute("COMMIT")
killed(both)
third, = [f for f in os.listdir("b") if "-mj" in f]
shutil.copytree("b", "both written")
os.remove("b/" + third); shutil.copytree("b", "both committed")
assert (rows("b"), rows("b", "y.db")) == ([1, 2], [1, 2])
end("b/x.db-journal"); end("b/y.db-journal"); shutil.copytree("b", "both 2")

shutil.copytree("1", "m"); connect("m").close()
def wal():
    c = sqlite3.connect("m/x.db"); killed_at(unlink); c.execute("PRAGMA journal_mode=WAL")
killed(wal); shutil.copytree("m", "mode written"); os.remove("m/x.db-journal"); shutil.copytree("m", "mode set"); assert rows("m") == [1]

os.mkdir("s"); c = connect("s"); c.execute("INSERT INTO t VALUES(1)"); c.execute("CREATE TABLE b(b)")
c.executemany("INSERT INTO b VALUES(?)", [(bytes(3200),)] * 1100); c.close(); shutil.copytree("s", "large 1")
def large(stop):
    c = connect("s"); c.execute("PRAGMA cache_size=200"); killed_at(steps); c.execute("BEGIN IMMEDIATE")
    c.execute("UPDATE t SET v=2"); c.execute("UPDATE b SET b=randomblob(3200)")
    if stop: os.kill(os.getpid(), 9)
    c.execute("COMMIT")
killed(lambda: large(True)); shutil.copytree("s", "large cut"); assert rows("s") == [1]
end("s/x.db-journal"); shutil.copytree("s", "large cut, gone"); assert open("s/x.db", "rb").read() != open("large 1/x.db", "rb").read()
shutil.rmtree("s"); shutil.copytree("large 1", "s"); killed(lambda: large(False)); shutil.copytree("s", "large written"); assert rows("s") == [1]
end("s/x.db-journal"); shutil.copytree("s", "large 2"); assert rows("s") == [2]

os.mkdir("ended"); add("ended", 1, mode="persist")
assert open("ended/x.db-journal", "rb").read(28) == bytes(28)
shutil.copytree("ended", "ended, gone"); os.remove("ended, gone/x.db-journal")
shutil.copytree("ended", "ended, 9"); add("ended, 9", 9, mode="persist")

os.mkdir("v"); c = connect("v", "wal"); c.execute("PRAGMA wal_autocheckpoint=0"); c.execute("INSERT INTO t VALUES(1)"); c.execute("PRAGMA wal_checkpoint(TRUNCATE)")
for v in 2, 3: c.execute("INSERT INTO t VALUES(?)", (v,))
os.mkdir("wal")
for f in "x.db", "x.db-wal": shutil.copyfile("v/" + f, "wal/" + f)
open("wal/x.db-journal", "wb").write(bytes(4096)); c.close()
assert rows("wal") == [1, 2, 3]
shutil.copytree("wal", "wal, journal gone"); os.remove("wal, journal gone/x.db-journal")
shutil.copytree("wal, journal gone", "wal, both gone"); os.remove("wal, both gone/x.db-wal")
shutil.copytree("wal, journal gone", "wal, both empty"); open("wal, both empty/x.db-wal", "wb"); open("wal, both empty/x.db-journal", "wb")
shutil.copytree("wal, journal gone", "wal, 9"); add("wal, 9", 9, mode="wal")

os.mkdir("no database"); open("no database/x.db", "wb").write(b"a" * 512); open("no database/x.db-journal", "wb").write(b"b" * 120)
shutil.copytree("no database", "no database, gone"); os.remove("no database, gone/x.db-journal")
shutil.copytree("no database", "no database, 9"); open("no database, 9/x.db", "wb").write(b"c" * 512)
`

// rigTime is the time in the ids of a mergeRig's commits, in nanoseconds.
const rigTime = 1_790_883_869_260 * 1_000_000

// A save can fall between a transaction's last write and the removal of its
// journal, and the next save then has only that removal. It is the commit: the
// volume has the transaction after it, whether the saves are merged at once or
// one by one, and also when somebody else wrote the database meanwhile. The
// removal of a journal that was no longer in use is none.
func TestMergeOfAJournalsRemoval(t *testing.T) {
	if err := exec.Command("python3", "-c", "import sqlite3").Run(); err != nil {
		t.Skip("needs python3 with sqlite3")
	}
	limit := maxSQLiteCompare
	defer func() { maxSQLiteCompare = limit }()
	type way struct{ drive, batch bool }
	drive, git := []way{{true, false}, {true, true}}, []way{{false, false}, {false, true}}
	all := append(append([]way{}, drive...), git...)
	for _, mode := range []string{"delete", "truncate"} {
		dir := t.TempDir()
		if out, err := exec.Command("python3", "-c", journalStates, dir, mode).CombinedOutput(); err != nil {
			t.Fatalf("python3: %v\n%s", err, out)
		}
		file := func(state, name string) []byte {
			b, err := os.ReadFile(filepath.Join(dir, state, name))
			if err != nil && !errors.Is(err, syscall.ENOENT) {
				t.Fatal(err)
			}
			return b
		}
		for _, c := range []struct {
			name  string
			first string
			saves []string // of the one sandbox, after "first"
			other string   // the version of another one, made from "first"
			at    int      // before which of the saves it is made and merged
			want  string   // the version the volume has then
			copy  string   // and the one beside it
			ways  []way
			limit int64
		}{
			{name: "three in a row", first: "1", saves: []string{"2 written", "2", "3 written", "3", "4 written", "4"}, want: "4", ways: all},
			{name: "a save between that has only another file", first: "1", saves: []string{"2 written", "2 written", "2"}, want: "2", ways: all},
			{name: "undone by the next program", first: "1", saves: []string{"2 written", "2 undone"}, want: "1", ways: all},
			{name: "another writer first", first: "1", saves: []string{"2 written", "2"}, other: "9", want: "2", copy: "9", ways: drive},
			{name: "another writer first, last one wins", first: "1", saves: []string{"2 written", "2"}, other: "9", want: "2", ways: git},
			// An emptied journal has the time of the commit, a removed one has none.
			{name: "another writer in between", first: "1", saves: []string{"2 written", "2"}, other: "9", at: 1,
				want: map[string]string{"delete": "9", "truncate": "2"}[mode], copy: map[string]string{"delete": "2", "truncate": "9"}[mode], ways: drive},
			{name: "another writer, undone", first: "1", saves: []string{"2 written", "2 undone"}, other: "9", want: "9", ways: all},
			{name: "two databases in one transaction", first: "both 1", saves: []string{"both written", "both 2"}, want: "both 2", ways: all},
			{name: "two databases, a save after the commit", first: "both 1", saves: []string{"both written", "both committed", "both 2"}, want: "both 2", ways: all},
			{name: "two databases, only a save after the commit", first: "both 1", saves: []string{"both committed", "both 2"}, want: "both 2", ways: all},

			{name: "a transaction larger than the cache", first: "large 1", saves: []string{"large written", "large 2"}, want: "large 2", ways: all},
			{name: "a journal removed by hand", first: "large 1", saves: []string{"large cut", "large cut, gone"}, want: "large 1", ways: all},
			{name: "a journal removed by hand, half as large as what is read", first: "large 1", saves: []string{"large cut", "large cut, gone"}, want: "large cut", ways: all, limit: 8 << 20},
			{name: "another journal mode", first: "1", saves: []string{"mode written", "mode set"}, other: "9", want: "9", ways: all},
			{name: "a journal that was ended", first: "ended", saves: []string{"ended, gone"}, other: "ended, 9", want: "ended, 9", ways: all},
			{name: "a journal that was ended, too large to compare", first: "ended", saves: []string{"ended, gone"}, other: "ended, 9", want: "ended, 9", ways: all, limit: 1},
			{name: "too large to tell", first: "1", saves: []string{"2 written", "2"}, want: "2", ways: all, limit: 1},
			{name: "too large to tell, another writer in between", first: "1", saves: []string{"2 written", "2"}, other: "9", at: 1, want: "9", ways: git, limit: 1},
			// A save with the transaction in flight is read whole and left out, and the journal's removal is not read.
			{name: "too large to tell, after a save that was left out", first: "1", saves: []string{"2 written", "2"}, want: "2", ways: all, limit: 64 << 10},
			{name: "too large to tell, after a save that was left out, another writer in between", first: "1", saves: []string{"2 written", "2"}, other: "9", at: 1, want: "9", ways: git, limit: 64 << 10},
			{name: "rows in a -wal that goes with it", first: "wal", saves: []string{"wal, both gone"}, want: "wal", ways: all},
			{name: "rows in a -wal that is emptied with it", first: "wal", saves: []string{"wal, both empty"}, want: "wal", ways: all},
			{name: "rows in a -wal, another writer", first: "wal", saves: []string{"wal, journal gone"}, other: "wal, 9", want: "wal, 9", ways: all},
			{name: "no database, nobody else wrote it", first: "no database", saves: []string{"no database, gone"}, want: "no database, gone", ways: all},
			{name: "no database", first: "no database", saves: []string{"no database, gone"}, other: "no database, 9", want: "no database, 9", ways: all},
		} {
			if f, _, _ := strings.Cut(c.first, " "); mode != "delete" && (f == "ended" || f == "wal" || f == "no") {
				continue // the same files in each mode
			}
			t.Run(mode+"/"+c.name, func(t *testing.T) {
				if maxSQLiteCompare = limit; c.limit > 0 {
					maxSQLiteCompare = c.limit
				}
				r := newMergeRig(t, 0)
				names := func(state string) (out []string) {
					ds, _ := os.ReadDir(filepath.Join(dir, state))
					for _, d := range ds {
						out = append(out, d.Name())
					}
					return out
				}
				n := int64(0)
				save := func(base volimg.CommitRef, had, state string) volimg.CommitRef {
					n++
					return r.side(base, func(fs *volimg.Volfs, img *volimg.Layered) {
						writeBench(r, fs, img, "a/other", benchBytes(int(n), 1000))
						for _, name := range names(had) {
							if file(state, name) == nil {
								r.must(fs.Remove("a/"+name, false))
							}
						}
						for _, name := range names(state) {
							was, is := file(had, name), file(state, name)
							if was != nil && bytes.Equal(was, is) {
								continue
							}
							if was != nil {
								r.must(fs.Remove("a/"+name, false))
							}
							// Each save's files are newer than those of the one before.
							_, err := volimg.WriteFile(fs, img, "a/"+name, volimg.Attrs{Mode: 0o644, MtimeNs: rigTime + n*1000}, &volimg.BytesFile{Data: is}, nil)
							r.must(err)
						}
					})
				}
				first := save(foldHead(r), "none", c.first)
				base, had := first, c.first
				var jobs []MergeJob
				for i, state := range c.saves {
					if c.other != "" && i == c.at {
						jobs = append(jobs, driveJob("other", "mB", save(first, c.first, c.other), first, false))
					}
					side := save(base, had, state)
					jobs = append(jobs, driveJob(state, "mA", side, base, i > 0))
					base, had = side, state
				}
				// The same saves, merged each way.
				for _, w := range c.ways {
					t.Run(map[bool]string{true: "drive", false: "git"}[w.drive]+map[bool]string{true: "/in a batch", false: "/one by one"}[w.batch], func(t *testing.T) {
						r.t = t
						head, jobs := first, slices.Clone(jobs)
						for i := range jobs {
							jobs[i].KeepBoth = w.drive
						}
						g, err := New(Config{Store: r.st, Helper: r.helper, ScratchDir: t.TempDir(), Logf: t.Logf})
						r.must(err)
						t.Cleanup(g.WaitAudits)
						var tree string
						for len(jobs) > 0 {
							now := jobs[:1]
							if w.batch {
								now = jobs
							}
							out, err := g.Merge(r.ctx, MergeReq{VolumeID: r.vol, OrgID: r.org, Head: head, NewCommitID: r.commitID(), Jobs: now})
							r.must(err)
							head, tree = volimg.CommitRef{CommitID: out.CommitID, ImageSha: out.ImageSha, IndexSha: out.IndexSha, SizeBytes: out.SizeBytes}, headTree(r, out)
							jobs = jobs[len(now):]
						}
						// The files of the databases that are not empty, by their content.
						var got, want []string
						for _, l := range strings.Split(tree, "\n") {
							if p, rest, _ := strings.Cut(strings.TrimPrefix(l, "a/"), " t="); (p[:min(1, len(p))] == "x" || p[:min(1, len(p))] == "y") && !strings.Contains(rest, " size=0 ") {
								if strings.Contains(p, "conflict") {
									p = "copy" + p[strings.LastIndex(p, ")")+1:]
								}
								got = append(got, p+" "+rest[strings.Index(rest, "sum="):])
							}
						}
						for _, name := range names(c.want) {
							if b := file(c.want, name); len(b) > 0 {
								want = append(want, name+" "+sumOf(b))
							}
						}
						if c.copy != "" {
							want = append(want, "copy.db "+sumOf(file(c.copy, "x.db")))
						}
						slices.Sort(got)
						slices.Sort(want)
						if !slices.Equal(got, want) {
							t.Errorf("want %q (beside it %q), the volume has\n%s", c.want, c.copy, tree)
						}
					})
				}
			})
		}
	}
}

// Another sandbox got the database with its journal from a sync, and the
// journal's removal from the next one. That is no commit of its own: its save
// leaves the volume's later version alone, and puts no copy beside it. Where
// the last sync gave it something else, the removal is its own commit.
func TestMergeLeavesAJournalsRemovalThatASyncBrought(t *testing.T) {
	r := newMergeRig(t, 0)
	fixture := func(name string) []byte {
		b, err := os.ReadFile("../volimg/testdata/sqlite/" + name)
		r.must(err)
		return b
	}
	g, err := New(Config{Store: r.st, Helper: r.helper, ScratchDir: t.TempDir(), Logf: t.Logf})
	r.must(err)
	t.Cleanup(g.WaitAudits)
	committed, later := fixture("rb.db"), fixture("wal-more.db")
	copy(committed[24:28], "next") // the commit counts itself
	empty := foldHead(r)
	inFlight := r.side(empty, func(fs *volimg.Volfs, img *volimg.Layered) {
		writeBench(r, fs, img, "a/x.db", committed)
		writeBench(r, fs, img, "a/x.db-journal", fixture("rb.db-journal"))
	})
	base := r.side(inFlight, func(fs *volimg.Volfs, img *volimg.Layered) { writeBench(r, fs, img, "b/one", benchBytes(1, 1000)) })
	gone := r.side(inFlight, func(fs *volimg.Volfs, img *volimg.Layered) { r.must(fs.Remove("a/x.db-journal", false)) })
	head := r.side(gone, func(fs *volimg.Volfs, img *volimg.Layered) { writeBench(r, fs, img, "a/x.db", later) })
	other := benchBytes(3, 4096)
	noDatabase := r.side(gone, func(fs *volimg.Volfs, img *volimg.Layered) { writeBench(r, fs, img, "a/x.db", other) })
	side := r.side(base, func(fs *volimg.Volfs, img *volimg.Layered) {
		r.must(fs.Remove("a/x.db-journal", false))
		writeBench(r, fs, img, "b/two", benchBytes(2, 1000))
	})
	for _, c := range []struct {
		name        string
		given, head volimg.CommitRef
		want        [][]byte // the versions of the database the volume has then
	}{
		{"the sync brought the removal", gone, head, [][]byte{later}},
		{"it brought another version", head, head, [][]byte{later, committed}},
		{"it brought no database yet", empty, empty, [][]byte{committed}},
		{"what it brought cannot be compared", noDatabase, noDatabase, [][]byte{other}},
	} {
		t.Run(c.name, func(t *testing.T) {
			job := driveJob("b1", "mB", side, base, true)
			job.Given = &c.given
			out, err := g.Merge(r.ctx, MergeReq{VolumeID: r.vol, OrgID: r.org, Head: c.head, NewCommitID: r.commitID(), Jobs: []MergeJob{job}})
			r.must(err)
			tree := headTree(r, out)
			if n := strings.Count(tree, ".db "); n != len(c.want) || !hasLine(tree, "b/two") {
				t.Errorf("want %d versions, the volume has\n%s", len(c.want), tree)
			}
			for _, w := range c.want {
				if !strings.Contains(tree, sumOf(w)) {
					t.Errorf("a version is missing, the volume has\n%s", tree)
				}
			}
		})
	}
}

// failingStore cannot read one block while bad names it.
type failingStore struct {
	*slowStore
	mu   sync.Mutex
	bad  string
	err  error
	read map[string]bool
}

func (s *failingStore) Get(ctx context.Context, org, sha string) ([]byte, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.read[sha] = true; sha == s.bad {
		return nil, s.err
	}
	return s.slowStore.Get(ctx, org, sha)
}

// A block that cannot be read while a journal's removal is looked at says
// nothing about the transaction. The merge fails and can be tried again: it
// never ends well with the transaction left out.
func TestMergeOfAJournalsRemovalFailsWithTheStore(t *testing.T) {
	r := newMergeRig(t, 0)
	fixture := func(name string) []byte {
		b, err := os.ReadFile("../volimg/testdata/sqlite/" + name)
		r.must(err)
		return b
	}
	committed := fixture("rb.db")
	copy(committed[24:28], "next") // the commit counts itself
	head := foldHead(r)
	written := r.side(head, func(fs *volimg.Volfs, img *volimg.Layered) {
		writeBench(r, fs, img, "a/x.db", committed)
		writeBench(r, fs, img, "a/x.db-journal", fixture("rb.db-journal"))
	})
	gone := r.side(written, func(fs *volimg.Volfs, img *volimg.Layered) { r.must(fs.Remove("a/x.db-journal", false)) })
	merge := func(st *failingStore) (string, error) {
		st.slowStore, st.read = r.st, map[string]bool{}
		g, err := New(Config{Store: st, Helper: r.helper, ScratchDir: t.TempDir(), Logf: t.Logf})
		r.must(err)
		defer g.WaitAudits()
		out, err := g.Merge(r.ctx, MergeReq{VolumeID: r.vol, OrgID: r.org, Head: head, NewCommitID: r.commitID(), Jobs: []MergeJob{driveJob("a2", "mA", gone, written, true)}})
		if err != nil {
			return "", err
		}
		return lineOf(headTree(r, out), "a/x.db"), nil
	}
	well := &failingStore{}
	got, err := merge(well)
	r.must(err)
	if !strings.HasSuffix(got, sumOf(committed)) {
		t.Fatalf("with every block there the volume has %q", got)
	}
	again := 0
	for sha := range well.read {
		for _, c := range []struct {
			name string
			err  error
		}{
			{"an outage", &net.OpError{Op: "read", Net: "tcp", Err: errors.New("connection reset by peer")}},
			{"a block that is not there", errors.New("no such key")},
		} {
			got, err := merge(&failingStore{bad: sha, err: c.err})
			if err == nil && !strings.HasSuffix(got, sumOf(committed)) {
				t.Errorf("%s, block %s: the merge ended well, and the volume has %q", c.name, sha, got)
			}
			var ae *Error
			if errors.As(err, &ae) && ae.Status == 503 && ae.Extra["retryable"] == true {
				again++
			}
		}
	}
	if again == 0 {
		t.Error("no outage gave a failure that can be tried again")
	}
}
