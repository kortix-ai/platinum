package volgw

import (
	"fmt"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// One mount adds a row to a SQLite database, which is in its -wal alone, and
// another makes a folder of the database's name. Whoever is merged first, the
// folder is there, and beside it a conflict copy that SQLite opens and that has
// the row. Something else that is named like a log of the -wal changes nothing in
// that, whoever has it, and it stays in its place.
func TestDriveDatabaseAndAFolderOfItsNameAreBothKept(t *testing.T) {
	if err := exec.Command("python3", "-c", "import sqlite3").Run(); err != nil {
		t.Skip("needs python3 with sqlite3")
	}
	dir := t.TempDir()
	if out, err := exec.Command("python3", "-c", makeSQLite, dir, "wal", "1").CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	type stray struct{ name, kind, in string }
	strays := []stray{{}}
	for _, name := range []string{"a/x.db-wal-journal", "a/x.db-wal-wal"} {
		for _, kind := range []string{"file", "folder", "link"} {
			for _, in := range []string{"base", "row", "folder"} {
				strays = append(strays, stray{name, kind, in})
			}
		}
	}
	for i := range 2 * len(strays) {
		folderFirst, stray := i%2 == 1, strays[i/2]
		t.Run(fmt.Sprintf("folder_first=%v/%v", folderFirst, stray), func(t *testing.T) {
			r := newMergeRig(t, 0)
			r.tick = time.Second
			write := func(fs *volimg.Volfs, img *volimg.Layered, version, s string) {
				data, err := os.ReadFile(filepath.Join(dir, version, "x.db"+s))
				r.must(err)
				_, err = volimg.WriteFile(fs, img, "a/x.db"+s, volimg.Attrs{Mode: 0o644, MtimeNs: 1_700_000_000e9}, &volimg.BytesFile{Data: data}, nil)
				r.must(err)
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
				write(fs, img, "base", "")
				write(fs, img, "base", "-wal")
				putStray(fs, img, "base")
			})
			row := r.side(base, func(fs *volimg.Volfs, img *volimg.Layered) {
				putStray(fs, img, "row")
				r.must(fs.Remove("a/x.db-wal", false))
				write(fs, img, "1", "-wal")
			})
			folder := r.side(base, func(fs *volimg.Volfs, img *volimg.Layered) {
				r.must(fs.Remove("a/x.db", false))
				r.must(fs.Remove("a/x.db-wal", false))
				_, err := fs.Mkdir("a/x.db", volimg.Attrs{Mode: 0o755})
				r.must(err)
				writeBench(r, fs, img, "a/x.db/f", benchBytes(1, 100))
				putStray(fs, img, "folder")
			})
			jobs := []MergeJob{driveJob("row", "m1", row, base, false), driveJob("folder", "m2", folder, base, false)}
			if folderFirst {
				jobs[0], jobs[1] = jobs[1], jobs[0]
			}
			g, err := New(Config{Store: r.st, Helper: r.helper, ScratchDir: t.TempDir(), Logf: t.Logf, IndexCheckEvery: 1})
			r.must(err)
			out, err := g.Merge(r.ctx, MergeReq{VolumeID: r.vol, OrgID: r.org, Head: base, NewCommitID: r.commitID(), Jobs: jobs})
			r.must(err)

			head := volimg.CommitRef{CommitID: out.CommitID, ImageSha: out.ImageSha, IndexSha: out.IndexSha, SizeBytes: out.SizeBytes}
			idx, err := volimg.LoadIndex(r.ctx, r.st, r.org, r.vol, head)
			r.must(err)
			m, err := volimg.LoadImage(r.ctx, r.st, r.org, r.vol, head)
			r.must(err)
			img, to := volimg.NewLayered(r.ctx, r.st, r.org, m, 1<<30), t.TempDir()
			r.must(idx.Walk(r.ctx, "a", func(e *volimg.Entry) bool {
				if e.Type == volimg.TypeFile && e.Path != "a/x.db/f" {
					data := make([]byte, e.Size)
					_, err := (&volimg.ImageFile{Img: img, Entry: e}).ReadAt(data, 0)
					r.must(err)
					r.must(os.WriteFile(filepath.Join(to, path.Base(e.Path)), data, 0o644))
				}
				return true
			}))
			got, err := exec.Command("python3", "-c", readSQLite, to).CombinedOutput()
			r.must(err)
			tree := headTree(r, out)
			if lineOf(tree, "a/x.db/f") == "" || strings.Count(string(got), "\n") != 1 || !strings.HasSuffix(string(got), "\tok\t1\n") {
				t.Errorf("want the folder, and one whole database with the row, have:\n%s%s", got, tree)
			}
			if stray.name != "" && lineOf(tree, stray.name) == "" {
				t.Errorf("%s is gone:\n%s", stray.name, tree)
			}
		})
	}
}

// One mount makes a file and, beside it, a folder that is named like the -wal
// or the -journal of a database. Another makes a folder of the file's name. The
// file has a conflict copy, and the first folder stays where it is, with what is
// in it, also when the second mount is merged once more.
func TestDriveFolderNamedLikeAPartOfADatabaseStaysInPlace(t *testing.T) {
	for _, suffix := range []string{"-wal", "-journal"} {
		t.Run(suffix, func(t *testing.T) {
			r := newMergeRig(t, 0)
			r.tick = time.Second
			mkdir := func(fs *volimg.Volfs, p string) {
				_, err := fs.Mkdir(p, volimg.Attrs{Mode: 0o755})
				r.must(err)
			}
			head := r.genesis(64<<20, func(fs *volimg.Volfs, _ *volimg.Layered) { mkdir(fs, "a") })
			base := head
			g, err := New(Config{Store: r.st, Helper: r.helper, ScratchDir: t.TempDir(), Logf: t.Logf, IndexCheckEvery: 1})
			r.must(err)
			var out *MergeComplete
			merge := func(mount string, build func(*volimg.Volfs, *volimg.Layered)) {
				job := driveJob(r.commitID(), mount, r.side(base, build), base, false)
				out, err = g.Merge(r.ctx, MergeReq{VolumeID: r.vol, OrgID: r.org, Head: head, NewCommitID: r.commitID(), Jobs: []MergeJob{job}})
				r.must(err)
				head = volimg.CommitRef{CommitID: out.CommitID, ImageSha: out.ImageSha, IndexSha: out.IndexSha, SizeBytes: out.SizeBytes}
			}
			merge("m1", func(fs *volimg.Volfs, img *volimg.Layered) {
				writeBench(r, fs, img, "a/x", benchBytes(1, 100))
				mkdir(fs, "a/x"+suffix)
				writeBench(r, fs, img, "a/x"+suffix+"/precious", benchBytes(2, 200))
			})
			for range 2 {
				merge("m2", func(fs *volimg.Volfs, img *volimg.Layered) {
					mkdir(fs, "a/x")
					writeBench(r, fs, img, "a/x/k", benchBytes(3, 300))
				})
				tree := headTree(r, out)
				if lineOf(tree, "a/x"+suffix+"/precious") == "" || lineOf(tree, "a/x/k") == "" || strings.Count(tree, "a/x (conflict ") != 1 {
					t.Errorf("want a/x%s/precious, a/x/k and one conflict copy of a/x, have:\n%s", suffix, tree)
				}
			}
		})
	}
}
