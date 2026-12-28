package volgw

import (
	"fmt"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// writeOver writes data into the file at p, as a program that has it open
// does: the file stays the same one.
func (r *mergeRig) writeOver(fs *volimg.Volfs, img *volimg.Layered, p string, data []byte, mtime time.Time) {
	r.t.Helper()
	e, err := fs.Stat(p)
	r.must(err)
	if int(e.Size) != len(data) {
		r.t.Fatalf("%s has %d bytes, not %d", p, e.Size, len(data))
	}
	for _, x := range e.Extents {
		_, err := img.WriteAt(data[x.FileOff:min(x.FileOff+x.Len, uint64(len(data)))], int64(x.ImageOff))
		r.must(err)
	}
	_, err = fs.SetAttr(p, volimg.Attrs{Mode: e.Mode, MtimeNs: mtime.UnixNano()}, false, nil)
	r.must(err)
}

// Two mounts go on writing to one file, each to its own version. Beside it is
// one copy, the newest version of the one that did not write last. Then a sync
// brings the first mount the other's version, and its program writes on: the
// version it had before is in the copy alone, and stays there.
func TestMergeFileThatTwoMountsWriteOnHasOneCopyOnTheImage(t *testing.T) {
	for _, folder := range []bool{false, true} { // the second mount made a folder of that name instead
		t.Run(fmt.Sprintf("folder=%v", folder), func(t *testing.T) {
			r := newMergeRig(t, 0)
			r.tick = time.Second
			base := foldHead(r) // a/f0 is a file
			g, err := New(Config{Store: r.st, Helper: r.helper, ScratchDir: t.TempDir(), Logf: t.Logf, IndexCheckEvery: 1})
			r.must(err)
			const p = "a/f0"
			at := time.Unix(1_700_000_000, 0)
			content := func(i int) []byte { return benchBytes(1000+i, 3000) }
			head := base
			was, own := map[string]volimg.CommitRef{"A": base, "B": base}, map[string]bool{}
			commit := func(mount string, change func(fs *volimg.Volfs, img *volimg.Layered)) MergeJob {
				side := r.side(was[mount], change)
				j := driveJob(side.CommitID, "m"+mount, side, was[mount], own[mount])
				was[mount], own[mount] = side, true
				return j
			}
			write := func(mount string, i int) MergeJob {
				return commit(mount, func(fs *volimg.Volfs, img *volimg.Layered) {
					r.writeOver(fs, img, p, content(i), at.Add(time.Duration(i)))
				})
			}
			merge := func(jobs ...MergeJob) string {
				t.Helper()
				out, err := g.Merge(r.ctx, MergeReq{VolumeID: r.vol, OrgID: r.org, Head: head, NewCommitID: r.commitID(), Jobs: jobs})
				r.must(err)
				head = volimg.CommitRef{CommitID: out.CommitID, ImageSha: out.ImageSha, IndexSha: out.IndexSha, SizeBytes: out.SizeBytes}
				return headTree(r, out)
			}
			// has fails unless just these versions are in a.
			has := func(tree string, versions ...int) {
				t.Helper()
				var got, want []string
				for _, v := range versions {
					want = append(want, sumOf(content(v)))
				}
				for _, l := range strings.Split(tree, "\n") {
					if strings.HasPrefix(l, p+" (conflict ") || strings.HasPrefix(l, p+" t=1") {
						got = append(got, l[strings.LastIndex(l, "sum="):])
					}
				}
				if slices.Sort(got); !slices.Equal(got, slices.Sorted(slices.Values(want))) {
					t.Fatalf("want just versions %v:\n%s", versions, tree)
				}
			}
			if folder {
				merge(commit("B", func(fs *volimg.Volfs, img *volimg.Layered) {
					r.must(fs.Remove(p, false))
					_, err := fs.Mkdir(p, volimg.Attrs{Mode: 0o755})
					r.must(err)
					writeBench(r, fs, img, p+"/f", benchBytes(9, 900))
				}))
				first := merge(write("A", 1))
				n := strings.Count(first, "(conflict ") // f0 as it was, and version 1
				for i := 2; i <= 5; i++ {
					if tree := merge(write("A", i)); strings.Count(tree, "(conflict ") != n || !strings.Contains(tree, sumOf(content(i))) || !strings.Contains(tree, p+"/f ") {
						t.Fatalf("commit %d: want %d copies, one of them version %d:\n%s", i, n, i, tree)
					}
				}
				return
			}
			merge(write("A", 1))
			for i := 2; i <= 7; i += 2 {
				has(merge(write("B", i)), i-1, i)
				has(merge(write("A", i+1)), i, i+1)
			}
			has(merge(write("B", 8), write("A", 9), write("B", 10), write("A", 11)), 10, 11)

			// Head has version 11, A's. A sync puts it in B's mount, in place
			// of 10, and B's program writes 12.
			has(merge(commit("B", func(fs *volimg.Volfs, img *volimg.Layered) {
				r.must(fs.Remove(p, false))
				_, err := volimg.WriteFile(fs, img, p, volimg.Attrs{Mode: 0o644, MtimeNs: at.Add(12).UnixNano()}, &volimg.BytesFile{Data: content(12)}, nil)
				r.must(err)
			})), 10, 11, 12)

			// Another mount goes on from A's commit. Version 11 was A's: its
			// copy is not that mount's to replace.
			was["C"] = was["A"]
			has(merge(write("C", 13)), 10, 11, 12, 13)
		})
	}
}

// Two mounts keep one SQLite database open and go on adding rows, each to its
// own version. The volume has two databases, whatever the number of commits,
// and each has all the rows of its mount.
func TestMergeDatabaseThatTwoMountsWriteOnHasOneCopy(t *testing.T) {
	if err := exec.Command("python3", "-c", "import sqlite3").Run(); err != nil {
		t.Skip("needs python3 with sqlite3")
	}
	const rounds = 6
	// out/<mount><round> has the files after that mount's round. A -wal is
	// filled up with zeros, which SQLite does not read as part of it, so that
	// it keeps its size.
	const writers = `
import os, shutil, sqlite3, sys
out, mode, rounds = sys.argv[1], sys.argv[2], int(sys.argv[3])
def snap(src, dst):
    os.makedirs(dst)
    for s in ("", "-wal"):
        if os.path.exists(src + s):
            b = open(src + s, "rb").read()
            open(os.path.join(dst, "x.db" + s), "wb").write(b.ljust(1 << 20, b"\0") if s else b)
os.makedirs(os.path.join(out, "live"))
p = os.path.join(out, "live", "x.db")
c = sqlite3.connect(p, isolation_level=None)
c.execute("pragma journal_mode=" + mode)
c.execute("create table t(w text, i integer)")
c.execute("insert into t values('', 0)")
snap(p, os.path.join(out, "base"))
for m in "AB":
    d = os.path.join(out, "live" + m)
    shutil.copytree(os.path.join(out, "base"), d)
    w = sqlite3.connect(os.path.join(d, "x.db"), isolation_level=None)
    for i in range(1, rounds + 1):
        w.execute("insert into t values(?, ?)", (m, i))
        snap(os.path.join(d, "x.db"), os.path.join(out, m + str(i)))
`
	const read = `
import glob, sqlite3, sys
for p in sorted(glob.glob(glob.escape(sys.argv[1]) + "/*.db")):
    c = sqlite3.connect(p)
    print(c.execute("pragma integrity_check").fetchone()[0], *["%s%d" % r for r in c.execute("select w, count(*) from t where i > 0 group by w")])
`
	for _, mode := range []string{"wal", "delete"} {
		t.Run(mode, func(t *testing.T) {
			r := newMergeRig(t, 0)
			r.tick = time.Second
			python := func(script string, args ...string) string {
				out, err := exec.Command("python3", append([]string{"-c", script}, args...)...).CombinedOutput()
				if err != nil {
					t.Fatalf("%v: %s", err, out)
				}
				return string(out)
			}
			dir := t.TempDir()
			python(writers, dir, mode, fmt.Sprint(rounds))
			at := time.Unix(1_700_000_000, 0)
			files := func(v string, each func(p string, data []byte)) {
				for _, s := range []string{"", "-wal"} {
					if data, err := os.ReadFile(filepath.Join(dir, v, "x.db"+s)); err == nil {
						each("a/x.db"+s, data)
					}
				}
			}
			head := r.genesis(64<<20, func(fs *volimg.Volfs, img *volimg.Layered) {
				_, err := fs.Mkdir("a", volimg.Attrs{Mode: 0o755})
				r.must(err)
				files("base", func(p string, data []byte) {
					_, err := volimg.WriteFile(fs, img, p, volimg.Attrs{Mode: 0o644, MtimeNs: at.UnixNano()}, &volimg.BytesFile{Data: data}, nil)
					r.must(err)
				})
			})
			g, err := New(Config{Store: r.st, Helper: r.helper, ScratchDir: t.TempDir(), Logf: t.Logf, IndexCheckEvery: 1})
			r.must(err)
			was, own := map[string]volimg.CommitRef{"A": head, "B": head}, map[string]bool{}
			for i := 1; i <= rounds; i++ {
				for _, mount := range []string{"A", "B"} {
					side := r.side(was[mount], func(fs *volimg.Volfs, img *volimg.Layered) {
						files(mount+fmt.Sprint(i), func(p string, data []byte) {
							r.writeOver(fs, img, p, data, at.Add(time.Duration(i)*time.Second))
						})
					})
					job := driveJob(side.CommitID, "m"+mount, side, was[mount], own[mount])
					was[mount], own[mount] = side, true
					out, err := g.Merge(r.ctx, MergeReq{VolumeID: r.vol, OrgID: r.org, Head: head, NewCommitID: r.commitID(), Jobs: []MergeJob{job}})
					r.must(err)
					head = volimg.CommitRef{CommitID: out.CommitID, ImageSha: out.ImageSha, IndexSha: out.IndexSha, SizeBytes: out.SizeBytes}

					idx, err := volimg.LoadIndex(r.ctx, r.st, r.org, r.vol, head)
					r.must(err)
					m, err := volimg.LoadImage(r.ctx, r.st, r.org, r.vol, head)
					r.must(err)
					img, to := volimg.NewLayered(r.ctx, r.st, r.org, m, 1<<30), t.TempDir()
					r.must(idx.Walk(r.ctx, "a", func(e *volimg.Entry) bool {
						if e.Type == volimg.TypeFile {
							data := []byte(strings.Repeat("\x00", int(e.Size)))
							_, err := (&volimg.ImageFile{Img: img, Entry: e}).ReadAt(data, 0)
							r.must(err)
							r.must(os.WriteFile(filepath.Join(to, path.Base(e.Path)), data, 0o644))
						}
						return true
					}))
					got := strings.Fields(strings.ReplaceAll(python(read, to), "ok ", "ok_"))
					want := []string{fmt.Sprint("ok_A", i), fmt.Sprint("ok_B", i)}
					if mount == "A" {
						if want[1] = fmt.Sprint("ok_B", i-1); i == 1 {
							want = want[:1]
						}
					}
					if slices.Sort(got); !slices.Equal(got, want) {
						t.Fatalf("after %s's commit %d the databases have %q, want %q:\n%s", mount, i, got, want, headTree(r, out))
					}
				}
			}
		})
	}
}
