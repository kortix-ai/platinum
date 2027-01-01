package volgw

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// logFirst writes a database with 30 rows the way it arrives when its log is
// copied faster than its file: "log" has only the -wal (or a -journal that is
// in use), "empty" has an empty x.db too, "whole" has all of it. The log holds
// every page. Still SQLite reads the rows only in "whole": in the other two it
// makes a new database and deletes the log.
const logFirst = `
import os, shutil, sqlite3, sys
os.chdir(sys.argv[1]); log = sys.argv[2]
os.mkdir("whole"); os.mkdir("log"); os.mkdir("w")
c = sqlite3.connect("w/x.db", isolation_level=None)
c.execute("PRAGMA journal_mode=" + {"-wal": "wal", "-journal": "delete"}[log])
c.execute("PRAGMA wal_autocheckpoint=0"); c.execute("PRAGMA synchronous=OFF"); c.execute("CREATE TABLE t(v)")
c.executemany("INSERT INTO t VALUES(?)", [(v,) for v in range(30)])
if log == "-journal":
    c.execute("BEGIN"); c.execute("INSERT INTO t VALUES(randomblob(9000))")
for f in "x.db", "x.db" + log: shutil.copyfile("w/" + f, "whole/" + f)
shutil.copyfile("w/x.db" + log, "log/x.db" + log)
shutil.copytree("log", "empty"); open("empty/x.db", "w").close()

def rows(d):
    shutil.copytree(d, "look"); q = sqlite3.connect("look/x.db")
    try: n = q.execute("SELECT count(*) FROM t").fetchone()[0]
    except sqlite3.OperationalError: n = "none"
    left = os.path.exists("look/x.db" + log)
    q.close(); shutil.rmtree("look")
    return n, left
assert rows("whole")[0] == 30, rows("whole")
assert rows("log") == rows("empty") == ("none", False), (rows("log"), rows("empty"))
`

// A database file that comes one save after its log is a change, also when the
// log held every page before: without the file no program finds a row.
func TestMergeOfADatabaseFileAfterItsLog(t *testing.T) {
	if err := exec.Command("python3", "-c", "import sqlite3").Run(); err != nil {
		t.Skip("needs python3 with sqlite3")
	}
	for _, log := range []string{"-wal", "-journal"} {
		dir := t.TempDir()
		if out, err := exec.Command("python3", "-c", logFirst, dir, log).CombinedOutput(); err != nil {
			t.Fatalf("python3: %v\n%s", err, out)
		}
		file := func(state, name string) []byte {
			b, err := os.ReadFile(filepath.Join(dir, state, name))
			if err != nil {
				t.Fatal(err)
			}
			return b
		}
		for _, first := range []string{"log", "empty"} {
			for _, batch := range []bool{false, true} {
				t.Run(log+"/"+first+map[bool]string{true: "/in a batch", false: "/one by one"}[batch], func(t *testing.T) {
					r := newMergeRig(t, 0)
					head := foldHead(r)
					one := r.side(head, func(fs *volimg.Volfs, img *volimg.Layered) {
						if first == "empty" {
							writeBench(r, fs, img, "a/x.db", nil)
						}
						writeBench(r, fs, img, "a/x.db"+log, file("log", "x.db"+log))
					})
					two := r.side(one, func(fs *volimg.Volfs, img *volimg.Layered) {
						writeBench(r, fs, img, "a/x.db", file("whole", "x.db"))
					})
					g, err := New(Config{Store: r.st, Helper: r.helper, ScratchDir: t.TempDir(), Logf: t.Logf})
					r.must(err)
					t.Cleanup(g.WaitAudits)
					units := [][]MergeJob{{driveJob("a1", "mA", one, head, false)}, {driveJob("a2", "mA", two, one, true)}}
					if batch {
						units = [][]MergeJob{{units[0][0], units[1][0]}}
					}
					var tree string
					for _, jobs := range units {
						out, err := g.Merge(r.ctx, MergeReq{VolumeID: r.vol, OrgID: r.org, Head: head, NewCommitID: r.commitID(), Jobs: jobs})
						r.must(err)
						head, tree = volimg.CommitRef{CommitID: out.CommitID, ImageSha: out.ImageSha, IndexSha: out.IndexSha, SizeBytes: out.SizeBytes}, headTree(r, out)
					}
					for _, name := range []string{"x.db", "x.db" + log} {
						if !strings.Contains(tree, sumOf(file("whole", name))) {
							t.Errorf("%s is missing, the volume has\n%s", name, tree)
						}
					}
					if strings.Contains(tree, "conflict") {
						t.Errorf("a needless conflict copy, the volume has\n%s", tree)
					}
				})
			}
		}
	}
}
