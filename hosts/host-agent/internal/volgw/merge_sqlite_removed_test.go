package volgw

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// A mount removes files that a sync had put there, before a save of its own had
// them. Meanwhile another mount has made something whose name only reads as a
// part of the same database. The files are gone from the volume all the same,
// and what is new stays.
func TestDriveRemovedCopyBesideNamesLikePartsOfADatabase(t *testing.T) {
	for _, tc := range []struct {
		name          string
		placed, newer []string
	}{
		{"a folder named like the -wal", []string{"a/x"}, []string{"a/x-wal/k"}},
		{"a folder named like the -journal", []string{"a/x"}, []string{"a/x-journal/k"}},
		{"a database named like the -wal of a file", []string{"a/x-wal", "a/x-wal-wal"}, []string{"a/x"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := newMergeRig(t, 0)
			mkdir := func(fs *volimg.Volfs, p string) {
				_, err := fs.Mkdir(p, volimg.Attrs{Mode: 0o755})
				r.must(err)
			}
			base := r.genesis(64<<20, func(fs *volimg.Volfs, _ *volimg.Layered) { mkdir(fs, "a") })
			g, err := New(Config{Store: r.st, Helper: r.helper, ScratchDir: t.TempDir(), Logf: t.Logf, IndexCheckEvery: 1})
			r.must(err)
			head := base
			merge := func(mount string, base volimg.CommitRef, removed []RemovedCopyJSON, files ...string) string {
				job := driveJob(r.commitID(), mount, r.side(base, func(fs *volimg.Volfs, img *volimg.Layered) {
					for i, f := range files {
						if d := volimg.ParentOf(f); d != "a" {
							mkdir(fs, d)
						}
						data := benchBytes(i+1, 100)
						if strings.HasSuffix(f, "-wal-wal") {
							data = append([]byte("\x37\x7f\x06\x82"), data...)
						} else if strings.HasSuffix(f, "-wal") {
							data = append([]byte("SQLite format 3\x00"), data...)
						}
						writeBench(r, fs, img, f, data)
					}
				}), base, false)
				job.Removed = removed
				out, err := g.Merge(r.ctx, MergeReq{VolumeID: r.vol, OrgID: r.org, Head: head, NewCommitID: r.commitID(), Jobs: []MergeJob{job}})
				r.must(err)
				head = volimg.CommitRef{CommitID: out.CommitID, ImageSha: out.ImageSha, IndexSha: out.IndexSha, SizeBytes: out.SizeBytes}
				return headTree(r, out)
			}
			tree := merge("m1", base, nil, tc.placed...)
			var removed []RemovedCopyJSON
			for _, p := range tc.placed {
				_, vid, _ := strings.Cut(lineOf(tree, p), " vid=")
				vid, _, _ = strings.Cut(vid, " ")
				removed = append(removed, RemovedCopyJSON{Path: p, Vid: vid})
			}
			merge("m1", head, nil, tc.newer...)
			tree = merge("m2", base, removed, "a/own")
			for _, p := range tc.placed {
				if lineOf(tree, p) != "" {
					t.Errorf("%s is still there", p)
				}
			}
			for _, p := range append(tc.newer, "a/own") {
				if lineOf(tree, p) == "" {
					t.Errorf("%s is gone", p)
				}
			}
			if t.Failed() {
				t.Log(tree)
			}
		})
	}
}

// makeRow writes argv[1]/x.db, a SQLite database with its rows in the -wal, and
// argv[1]/new-wal, that -wal with one more row in it.
const makeRow = `
import shutil, sqlite3, sys
c = sqlite3.connect(sys.argv[1] + "/live.db", isolation_level=None)
c.execute("pragma journal_mode=wal")
c.execute("pragma wal_autocheckpoint=0")
c.execute("create table t(v integer)")
shutil.copyfile(sys.argv[1] + "/live.db", sys.argv[1] + "/x.db")
shutil.copyfile(sys.argv[1] + "/live.db-wal", sys.argv[1] + "/x.db-wal")
c.execute("insert into t values(7)")
shutil.copyfile(sys.argv[1] + "/live.db-wal", sys.argv[1] + "/new-wal")
`

// A mount removes a SQLite database that a sync had put there, and another adds
// a row to it, which is in its -wal alone. The database has the row after both
// are merged. Something else that is named like a log of the -wal changes
// nothing in that, whoever has it, and it stays in its place.
func TestDriveRemovedCopyOfADatabaseWithANewRow(t *testing.T) {
	dir := t.TempDir()
	if err := exec.Command("python3", "-c", "import sqlite3").Run(); err != nil {
		t.Skip("needs python3 with sqlite3")
	}
	if out, err := exec.Command("python3", "-c", makeRow, dir).CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	type stray struct{ name, kind, in string }
	strays := []stray{{}}
	for _, name := range []string{"a/x.db-wal-journal", "a/x.db-wal-wal"} {
		for _, kind := range []string{"file", "folder", "link"} {
			for _, in := range []string{"base", "row", "removal"} {
				strays = append(strays, stray{name, kind, in})
			}
		}
	}
	for _, stray := range strays {
		t.Run(fmt.Sprint(stray), func(t *testing.T) {
			r := newMergeRig(t, 0)
			write := func(fs *volimg.Volfs, img *volimg.Layered, p, from string) {
				data, err := os.ReadFile(filepath.Join(dir, from))
				r.must(err)
				writeBench(r, fs, img, p, data)
			}
			putStray := func(fs *volimg.Volfs, img *volimg.Layered, in string) {
				if in != stray.in {
					return
				}
				var err error
				switch stray.kind {
				case "folder":
					_, err = fs.Mkdir(stray.name, volimg.Attrs{Mode: 0o755})
				case "link":
					_, err = fs.Symlink(stray.name, "there", volimg.Attrs{Mode: 0o777})
				case "file":
					writeBench(r, fs, img, stray.name, benchBytes(2, 100))
				}
				r.must(err)
			}
			base := r.genesis(64<<20, func(fs *volimg.Volfs, img *volimg.Layered) {
				_, err := fs.Mkdir("a", volimg.Attrs{Mode: 0o755})
				r.must(err)
				putStray(fs, img, "base")
			})
			g, err := New(Config{Store: r.st, Helper: r.helper, ScratchDir: t.TempDir(), Logf: t.Logf, IndexCheckEvery: 1})
			r.must(err)
			head := base
			merge := func(mount string, base volimg.CommitRef, removed []RemovedCopyJSON, build func(*volimg.Volfs, *volimg.Layered)) string {
				job := driveJob(r.commitID(), mount, r.side(base, build), base, false)
				job.Removed = removed
				out, err := g.Merge(r.ctx, MergeReq{VolumeID: r.vol, OrgID: r.org, Head: head, NewCommitID: r.commitID(), Jobs: []MergeJob{job}})
				r.must(err)
				head = volimg.CommitRef{CommitID: out.CommitID, ImageSha: out.ImageSha, IndexSha: out.IndexSha, SizeBytes: out.SizeBytes}
				return headTree(r, out)
			}
			tree := merge("m1", base, nil, func(fs *volimg.Volfs, img *volimg.Layered) {
				write(fs, img, "a/x.db", "x.db")
				write(fs, img, "a/x.db-wal", "x.db-wal")
			})
			var removed []RemovedCopyJSON
			for _, p := range []string{"a/x.db", "a/x.db-wal"} {
				_, vid, _ := strings.Cut(lineOf(tree, p), " vid=")
				vid, _, _ = strings.Cut(vid, " ")
				removed = append(removed, RemovedCopyJSON{Path: p, Vid: vid})
			}
			merge("m1", head, nil, func(fs *volimg.Volfs, img *volimg.Layered) {
				r.must(fs.Remove("a/x.db-wal", false))
				write(fs, img, "a/x.db-wal", "new-wal")
				putStray(fs, img, "row")
			})
			tree = merge("m2", base, removed, func(fs *volimg.Volfs, img *volimg.Layered) {
				writeBench(r, fs, img, "a/own", benchBytes(1, 100))
				putStray(fs, img, "removal")
			})
			for p, from := range map[string]string{"a/x.db": "x.db", "a/x.db-wal": "new-wal"} {
				data, err := os.ReadFile(filepath.Join(dir, from))
				r.must(err)
				if !strings.HasSuffix(lineOf(tree, p), sumOf(data)) {
					t.Errorf("%s is not the version with the row", p)
				}
			}
			if lineOf(tree, "a/own") == "" || stray.name != "" && lineOf(tree, stray.name) == "" {
				t.Errorf("a/own or %q is gone", stray.name)
			}
			if t.Failed() {
				t.Log(tree)
			}
		})
	}
}

// makePlain writes argv[1]/x.db, a closed SQLite database without a log, and
// argv[1]/new-wal, the -wal that a program makes beside it with one more row.
const makePlain = `
import os, shutil, sqlite3, sys
os.chdir(sys.argv[1])
def connect():
    c = sqlite3.connect("live.db", isolation_level=None)
    c.execute("pragma journal_mode=wal")
    c.execute("pragma wal_autocheckpoint=0")
    return c
c = connect(); c.execute("create table t(v integer)"); c.execute("insert into t values(1)"); c.close()
assert not os.path.exists("live.db-wal")
shutil.copyfile("live.db", "x.db")
c = connect(); c.execute("insert into t values(7)")
assert open("live.db", "rb").read() == open("x.db", "rb").read()
shutil.copyfile("live.db-wal", "new-wal")
`

// A sync gives a mount a database, the mount's program deletes it, and its next
// save names the version that the sync recorded (volimg.SQLiteCanonVid). That is
// the database file's own id when it had no log. A row that another mount has
// added since is in a new -wal, and the database file is still the same one:
// both stay. Without a new row the database goes.
func TestDriveRemovedCopyOfAPlainDatabase(t *testing.T) {
	dir := t.TempDir()
	if err := exec.Command("python3", "-c", "import sqlite3").Run(); err != nil {
		t.Skip("needs python3 with sqlite3")
	}
	if out, err := exec.Command("python3", "-c", makePlain, dir).CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	for _, newRow := range []bool{true, false} {
		t.Run(fmt.Sprintf("newRow=%v", newRow), func(t *testing.T) {
			r := newMergeRig(t, 0)
			read := func(name string) []byte {
				data, err := os.ReadFile(filepath.Join(dir, name))
				r.must(err)
				return data
			}
			empty := foldHead(r)
			g, err := New(Config{Store: r.st, Helper: r.helper, ScratchDir: t.TempDir(), Logf: t.Logf, IndexCheckEvery: 1})
			r.must(err)
			t.Cleanup(g.WaitAudits)
			placed := r.side(empty, func(fs *volimg.Volfs, img *volimg.Layered) { writeBench(r, fs, img, "a/x.db", read("x.db")) })
			idx, err := volimg.LoadIndex(r.ctx, r.st, r.org, r.vol, placed)
			r.must(err)
			e, ok, err := idx.Lookup(r.ctx, "a/x.db")
			if r.must(err); !ok {
				t.Fatal("no a/x.db")
			}
			head := placed
			if newRow {
				head = r.side(placed, func(fs *volimg.Volfs, img *volimg.Layered) { writeBench(r, fs, img, "a/x.db-wal", read("new-wal")) })
			}
			job := driveJob("rm", "mB", r.side(empty, func(fs *volimg.Volfs, img *volimg.Layered) { writeBench(r, fs, img, "b/own", benchBytes(5, 500)) }), empty, false)
			job.Removed = []RemovedCopyJSON{{Path: "a/x.db", Vid: volimg.VidString(volimg.SQLiteCanonVid([3]*volimg.Entry{e}))}}
			out, err := g.Merge(r.ctx, MergeReq{VolumeID: r.vol, OrgID: r.org, Head: head, NewCommitID: r.commitID(), Jobs: []MergeJob{job}})
			r.must(err)
			tree := headTree(r, out)
			if !hasLine(tree, "b/own") {
				t.Errorf("b/own is gone:\n%s", tree)
			}
			if !newRow {
				if hasLine(tree, "a/x.db") {
					t.Errorf("a/x.db is still there:\n%s", tree)
				}
				return
			}
			for p, want := range map[string]string{"a/x.db": "x.db", "a/x.db-wal": "new-wal"} {
				if !strings.HasSuffix(lineOf(tree, p), sumOf(read(want))) {
					t.Errorf("%s is not the version with the row:\n%s", p, tree)
				}
			}
		})
	}
}
