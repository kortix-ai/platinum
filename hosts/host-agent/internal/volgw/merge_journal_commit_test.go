package volgw

import (
	"bytes"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// journalCommits writes the states of a database with a rollback journal, a
// folder each: "1" has row 1, and then a transaction adds row 2, one row 3 and
// one row 4. "2 written" is taken where the kernel kills the process as it is
// about to remove (or empty) the journal, the last step of the commit, and "2"
// after that step. "2 undone" is "2 written" when another program has opened
// it, and "9" is what another writer made of "1".
const journalCommits = `
import ctypes, os, platform, shutil, sqlite3, struct, sys
os.chdir(sys.argv[1]); mode = sys.argv[2]
arm = platform.machine() == "aarch64"
steps = {"delete": [35] if arm else [87, 263], "truncate": [46] if arm else [77]}[mode] # unlink, unlinkat; ftruncate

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

def connect(d):
    c = sqlite3.connect(d + "/x.db", isolation_level=None)
    c.execute("PRAGMA journal_mode=" + mode); c.execute("PRAGMA synchronous=FULL")
    return c

def add(d, v, stop=False):
    c = connect(d)
    if stop: killed_at(steps)
    c.execute("INSERT INTO t VALUES(?)", (v,)); c.close()

def rows(d):
    shutil.copytree(d, "look"); c = sqlite3.connect("look/x.db")
    out = [r[0] for r in c.execute("SELECT v FROM t ORDER BY v")]
    c.close(); shutil.rmtree("look")
    return out

os.mkdir("w"); c = connect("w"); c.execute("CREATE TABLE t(v)"); c.close(); add("w", 1)
shutil.copytree("w", "1"); shutil.copytree("w", "9"); add("9", 9)
for v in 2, 3, 4:
    pid = os.fork()
    if pid == 0:
        add("w", v, stop=True); os._exit(0)
    assert os.WIFSIGNALED(os.waitpid(pid, 0)[1])
    shutil.copytree("w", "%d written" % v)
    assert rows("w") == list(range(1, v))
    if mode == "delete": os.remove("w/x.db-journal")
    else: os.truncate("w/x.db-journal", 0)
    shutil.copytree("w", str(v))
    assert rows("w") == list(range(1, v + 1))
shutil.copytree("2 written", "2 undone"); c = connect("2 undone"); c.execute("SELECT * FROM t").fetchall(); c.close()
`

// A save can fall between a transaction's last write and the removal of its
// journal, and the next save then has only that removal. It is the commit: the
// volume has the transaction after it, whether the saves are merged at once or
// one by one, and also when somebody else wrote the database meanwhile.
func TestMergeTakesACommitThatOnlyRemovedTheJournal(t *testing.T) {
	if err := exec.Command("python3", "-c", "import sqlite3").Run(); err != nil {
		t.Skip("needs python3 with sqlite3")
	}
	both := []bool{true, false}
	for _, mode := range []string{"delete", "truncate"} {
		dir := t.TempDir()
		if out, err := exec.Command("python3", "-c", journalCommits, dir, mode).CombinedOutput(); err != nil {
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
			saves []string // of the one sandbox, after "1"
			other int      // before which of them the other one's save is merged; -1: none
			want  []string // the versions the volume has then
			batch []bool
		}{
			{"three in a row", []string{"2 written", "2", "3 written", "3", "4 written", "4"}, -1, []string{"4"}, both},
			{"a save between that has only another file", []string{"2 written", "2 written", "2"}, -1, []string{"2"}, both},
			{"undone by the next program", []string{"2 written", "2 undone"}, -1, []string{"1"}, both},
			{"another writer first", []string{"2 written", "2"}, 0, []string{"2", "9"}, both},
			{"another writer in between", []string{"2 written", "2"}, 1, []string{"2", "9"}, both},
			// Folded, it has no journal at either end, and "1" stays as a copy too.
			{"another writer, undone", []string{"2 written", "2 undone"}, 0, []string{"9"}, []bool{false}},
		} {
			for _, batch := range c.batch {
				t.Run(mode+"/"+c.name+map[bool]string{true: "/in a batch", false: "/one by one"}[batch], func(t *testing.T) {
					r, n := newMergeRig(t, 0), int64(0)
					save := func(base volimg.CommitRef, had, state string) volimg.CommitRef {
						return r.side(base, func(fs *volimg.Volfs, img *volimg.Layered) {
							n++
							writeBench(r, fs, img, "a/other", benchBytes(int(n), 1000))
							for _, name := range []string{"x.db", "x.db-journal"} {
								was, is := file(had, name), file(state, name)
								if is == nil && was != nil {
									r.must(fs.Remove("a/"+name, false))
								} else if is != nil && (was == nil || !bytes.Equal(was, is)) {
									writeBench(r, fs, img, "a/"+name, is)
								}
							}
						})
					}
					first := save(foldHead(r), "none", "1")
					head, base, had := first, first, "1"
					var jobs []MergeJob
					for i, state := range c.saves {
						if i == c.other {
							jobs = append(jobs, driveJob("other", "mB", r.side(first, func(fs *volimg.Volfs, img *volimg.Layered) {
								writeBench(r, fs, img, "a/x.db", file("9", "x.db"))
							}), first, false))
						}
						side := save(base, had, state)
						jobs = append(jobs, driveJob(state, "mA", side, base, i > 0))
						base, had = side, state
					}
					g, err := New(Config{Store: r.st, Helper: r.helper, ScratchDir: t.TempDir(), Logf: t.Logf})
					r.must(err)
					t.Cleanup(g.WaitAudits)
					var tree string
					for len(jobs) > 0 {
						now := jobs[:1]
						if batch {
							now = jobs
						}
						out, err := g.Merge(r.ctx, MergeReq{VolumeID: r.vol, OrgID: r.org, Head: head, NewCommitID: r.commitID(), Jobs: now})
						r.must(err)
						head, tree = volimg.CommitRef{CommitID: out.CommitID, ImageSha: out.ImageSha, IndexSha: out.IndexSha, SizeBytes: out.SizeBytes}, headTree(r, out)
						jobs = jobs[len(now):]
					}
					dbs := 0
					for _, l := range strings.Split(tree, "\n") {
						if strings.HasPrefix(l, "a/x") && strings.Contains(l, ".db t=") {
							dbs++
						}
					}
					ok := dbs == len(c.want) && lineOf(tree, "a/x.db") != ""
					for _, w := range c.want {
						ok = ok && strings.Contains(tree, sumOf(file(w, "x.db")))
					}
					if l := lineOf(tree, "a/x.db-journal"); !ok || l != "" && !strings.Contains(l, " size=0 ") {
						t.Errorf("want the versions %q, the volume has\n%s", c.want, tree)
					}
				})
			}
		}
	}
}

// Another sandbox got the database with its journal from a sync, and the
// journal's removal from the next one. That is no commit of its own: its save
// leaves the volume's later version alone, and puts no copy beside it.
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
	later := fixture("wal-more.db")
	inFlight := r.side(foldHead(r), func(fs *volimg.Volfs, img *volimg.Layered) {
		writeBench(r, fs, img, "a/x.db", fixture("rb.db"))
		writeBench(r, fs, img, "a/x.db-journal", fixture("rb.db-journal"))
	})
	base := r.side(inFlight, func(fs *volimg.Volfs, img *volimg.Layered) { writeBench(r, fs, img, "b/one", benchBytes(1, 1000)) })
	given := r.side(inFlight, func(fs *volimg.Volfs, img *volimg.Layered) { r.must(fs.Remove("a/x.db-journal", false)) })
	head := r.side(given, func(fs *volimg.Volfs, img *volimg.Layered) { writeBench(r, fs, img, "a/x.db", later) })
	job := driveJob("b1", "mB", r.side(base, func(fs *volimg.Volfs, img *volimg.Layered) {
		r.must(fs.Remove("a/x.db-journal", false))
		writeBench(r, fs, img, "b/two", benchBytes(2, 1000))
	}), base, true)
	job.Given = &given
	out, err := g.Merge(r.ctx, MergeReq{VolumeID: r.vol, OrgID: r.org, Head: head, NewCommitID: r.commitID(), Jobs: []MergeJob{job}})
	r.must(err)
	tree := headTree(r, out)
	if !strings.Contains(lineOf(tree, "a/x.db"), sumOf(later)) || strings.Contains(tree, "conflict") || !hasLine(tree, "b/two") {
		t.Errorf("the volume has\n%s", tree)
	}
}
