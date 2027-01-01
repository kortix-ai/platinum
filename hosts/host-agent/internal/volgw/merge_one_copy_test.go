package volgw

import (
	"bytes"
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

// Two mounts keep one SQLite database open and go on adding rows, each to its
// own version. The volume has two databases, whatever the number of commits,
// and each has all the rows of its mount. Then a third mount goes on from the
// first one's commit: what was in that one is not the third one's to remove.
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
out, rounds = sys.argv[1], int(sys.argv[2])
def snap(src, dst):
    os.makedirs(dst)
    for s in ("", "-wal"):
        if os.path.exists(src + s):
            b = open(src + s, "rb").read()
            open(os.path.join(dst, "x.db" + s), "wb").write(b.ljust(1 << 20, b"\0") if s else b)
os.makedirs(os.path.join(out, "live"))
p = os.path.join(out, "live", "x.db")
c = sqlite3.connect(p, isolation_level=None)
c.execute("pragma journal_mode=wal")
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
d = os.path.join(out, "liveC")
shutil.copytree(os.path.join(out, "A" + str(rounds)), d)
w = sqlite3.connect(os.path.join(d, "x.db"), isolation_level=None)
w.execute("insert into t values('C', 1)")
snap(os.path.join(d, "x.db"), os.path.join(out, "C1"))
`
	const read = `
import glob, sqlite3, sys
for p in sorted(glob.glob(glob.escape(sys.argv[1]) + "/*.db")):
    c = sqlite3.connect(p)
    print(c.execute("pragma integrity_check").fetchone()[0], *["%s%d" % r for r in c.execute("select w, count(*) from t where i > 0 group by w")])
`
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
	python(writers, dir, fmt.Sprint(rounds))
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
	// commit merges round i of the mount, and has fails unless the volume has
	// just the databases with these rows.
	var tree string
	commit := func(mount string, i int, mtime time.Duration) {
		side := r.side(was[mount], func(fs *volimg.Volfs, img *volimg.Layered) {
			files(mount+fmt.Sprint(i), func(p string, data []byte) { r.writeOver(fs, img, p, data, at.Add(mtime)) })
		})
		job := driveJob(side.CommitID, "m"+mount, side, was[mount], own[mount])
		was[mount], own[mount] = side, true
		out, err := g.Merge(r.ctx, MergeReq{VolumeID: r.vol, OrgID: r.org, Head: head, NewCommitID: r.commitID(), Jobs: []MergeJob{job}})
		r.must(err)
		head, tree = volimg.CommitRef{CommitID: out.CommitID, ImageSha: out.ImageSha, IndexSha: out.IndexSha, SizeBytes: out.SizeBytes}, headTree(r, out)
	}
	has := func(want ...string) {
		t.Helper()
		idx, err := volimg.LoadIndex(r.ctx, r.st, r.org, r.vol, head)
		r.must(err)
		m, err := volimg.LoadImage(r.ctx, r.st, r.org, r.vol, head)
		r.must(err)
		img, to := volimg.NewLayered(r.ctx, r.st, r.org, m, 1<<30), t.TempDir()
		r.must(idx.Walk(r.ctx, "a", func(e *volimg.Entry) bool {
			if e.Type == volimg.TypeFile {
				data := make([]byte, e.Size)
				_, err := (&volimg.ImageFile{Img: img, Entry: e}).ReadAt(data, 0)
				r.must(err)
				r.must(os.WriteFile(filepath.Join(to, path.Base(e.Path)), data, 0o644))
			}
			return true
		}))
		got := strings.Split(strings.TrimSpace(python(read, to)), "\n")
		if slices.Sort(got); !slices.Equal(got, want) {
			t.Fatalf("the databases have %q, want %q:\n%s", got, want, tree)
		}
	}
	for i := 1; i <= rounds; i++ {
		commit("A", i, time.Duration(i)*time.Second)
		if i == 1 {
			has("ok A1")
		} else {
			has(fmt.Sprint("ok A", i), fmt.Sprint("ok B", i-1))
		}
		commit("B", i, time.Duration(i)*time.Second)
		has(fmt.Sprint("ok A", i), fmt.Sprint("ok B", i))
	}
	was["C"] = was["A"]
	commit("C", 1, (rounds+1)*time.Second)
	has("ok A6", "ok A6 C1", "ok B6")
}

// The same two mounts, and then the first one's program breaks its database file
// where it is. That file is still the one the copy was made of, and the copy has
// the only rows of that mount that can be read: it stays.
func TestMergeDatabaseBrokenInPlaceKeepsItsCopy(t *testing.T) {
	if err := exec.Command("python3", "-c", "import sqlite3").Run(); err != nil {
		t.Skip("needs python3 with sqlite3")
	}
	const writers = `
import os, shutil, sqlite3, sys
out = sys.argv[1]
def snap(src, dst):
    os.makedirs(dst)
    for s in ("", "-wal"):
        b = open(src + s, "rb").read()
        open(os.path.join(dst, "x.db" + s), "wb").write(b.ljust(1 << 20, b"\0") if s else b)
p = os.path.join(out, "x.db")
c = sqlite3.connect(p, isolation_level=None)
c.execute("pragma journal_mode=wal")
c.execute("create table t(w text, i integer)")
c.execute("create table pad(b blob)")
c.execute("insert into pad values(zeroblob(40000))")
c.execute("pragma wal_checkpoint(truncate)")
snap(p, os.path.join(out, "base"))
for m in "AB":
    d = os.path.join(out, "live" + m)
    shutil.copytree(os.path.join(out, "base"), d)
    w = sqlite3.connect(os.path.join(d, "x.db"), isolation_level=None)
    for i in (1, 2):
        w.execute("insert into t values(?, ?)", (m, i))
        snap(os.path.join(d, "x.db"), os.path.join(out, m + str(i)))
`
	const read = `
import glob, sqlite3, sys
for p in sorted(glob.glob(glob.escape(sys.argv[1]) + "/*.db")):
    try:
        c = sqlite3.connect(p)
        ok = c.execute("pragma integrity_check").fetchall() == [("ok",)]
        print(*["%s%d" % r for r in c.execute("select w, count(*) from t group by w")] if ok else ["broken"])
    except sqlite3.Error: print("broken")
`
	out := func(script string, args ...string) string {
		b, err := exec.Command("python3", append([]string{"-c", script}, args...)...).CombinedOutput()
		if err != nil {
			t.Fatalf("%v: %s", err, b)
		}
		return strings.TrimSpace(string(b))
	}
	dir := t.TempDir()
	out(writers, dir)
	at := time.Unix(1_700_000_000, 0)
	for _, c := range []struct {
		name   string
		damage func(db []byte) []byte // nil: none
		want   []string
	}{
		{"whole", nil, []string{"A2", "B1"}},
		{"emptied", func(db []byte) []byte { return nil }, []string{"A1", "B1", "broken"}},
		{"cut", func(db []byte) []byte { return db[:8192] }, []string{"A1", "B1", "broken"}},
		{"written over", func(db []byte) []byte { return make([]byte, len(db)) }, []string{"A1", "B1", "broken"}},
	} {
		t.Run(c.name, func(t *testing.T) {
			r := newMergeRig(t, 0)
			r.tick = time.Second
			file := func(v, s string) []byte {
				b, err := os.ReadFile(filepath.Join(dir, v, "x.db"+s))
				r.must(err)
				return b
			}
			head := r.genesis(64<<20, func(fs *volimg.Volfs, img *volimg.Layered) {
				_, err := fs.Mkdir("a", volimg.Attrs{Mode: 0o755})
				r.must(err)
				for _, s := range []string{"", "-wal"} {
					_, err := volimg.WriteFile(fs, img, "a/x.db"+s, volimg.Attrs{Mode: 0o644, MtimeNs: at.UnixNano()}, &volimg.BytesFile{Data: file("base", s)}, nil)
					r.must(err)
				}
			})
			g, err := New(Config{Store: r.st, Helper: r.helper, ScratchDir: t.TempDir(), Logf: t.Logf, IndexCheckEvery: 1})
			r.must(err)
			save := func(base volimg.CommitRef, v string, sec int, damage func([]byte) []byte) volimg.CommitRef {
				return r.side(base, func(fs *volimg.Volfs, img *volimg.Layered) {
					mtime := at.Add(time.Duration(sec) * time.Second)
					r.writeOver(fs, img, "a/x.db-wal", file(v, "-wal"), mtime)
					if damage == nil {
						return
					}
					db := damage(file(v, ""))
					e, err := fs.Stat("a/x.db")
					r.must(err)
					if len(db) == int(e.Size) {
						r.writeOver(fs, img, "a/x.db", db, mtime)
						return
					}
					r.cutInPlace(img, "a/x.db", len(db), mtime)
				})
			}
			a1, b1 := save(head, "A1", 1, nil), save(head, "B1", 2, nil)
			a2, base := save(a1, "A2", 3, c.damage), head
			for _, job := range []MergeJob{driveJob("a1", "mA", a1, base, false), driveJob("b1", "mB", b1, base, false), driveJob("a2", "mA", a2, a1, true)} {
				res, err := g.Merge(r.ctx, MergeReq{VolumeID: r.vol, OrgID: r.org, Head: head, NewCommitID: r.commitID(), Jobs: []MergeJob{job}})
				r.must(err)
				head = volimg.CommitRef{CommitID: res.CommitID, ImageSha: res.ImageSha, IndexSha: res.IndexSha, SizeBytes: res.SizeBytes}
			}
			idx, err := volimg.LoadIndex(r.ctx, r.st, r.org, r.vol, head)
			r.must(err)
			m, err := volimg.LoadImage(r.ctx, r.st, r.org, r.vol, head)
			r.must(err)
			img, to := volimg.NewLayered(r.ctx, r.st, r.org, m, 1<<30), t.TempDir()
			r.must(idx.Walk(r.ctx, "a", func(e *volimg.Entry) bool {
				if e.Type == volimg.TypeFile {
					data := make([]byte, e.Size)
					_, err := (&volimg.ImageFile{Img: img, Entry: e}).ReadAt(data, 0)
					r.must(err)
					r.must(os.WriteFile(filepath.Join(to, path.Base(e.Path)), data, 0o644))
				}
				return true
			}))
			got := strings.Split(out(read, to), "\n")
			if slices.Sort(got); !slices.Equal(got, c.want) {
				t.Fatalf("the databases have %q, want %q", got, c.want)
			}
		})
	}
}

// cutInPlace cuts the file at p to size, as truncate does: it stays the same one.
func (r *mergeRig) cutInPlace(img *volimg.Layered, p string, size int, mtime time.Time) {
	r.t.Helper()
	was := make([]byte, img.Size())
	_, err := img.ReadAt(was, 0)
	r.must(err)
	f := filepath.Join(r.t.TempDir(), "img")
	r.must(os.WriteFile(f, was, 0o644))
	cmds := fmt.Sprintf("punch /%s %d\nset_inode_field /%s size %d\nset_inode_field /%s mtime @%d\n", p, size/4096, p, size, p, mtime.Unix())
	r.must(os.WriteFile(f+".cmd", []byte(cmds), 0o644))
	if out, err := exec.Command("debugfs", "-w", "-f", f+".cmd", f).CombinedOutput(); err != nil {
		r.t.Fatalf("debugfs: %v: %s", err, out)
	}
	now, err := os.ReadFile(f)
	r.must(err)
	for off := 0; off < len(was); off += 4096 {
		if !bytes.Equal(was[off:off+4096], now[off:off+4096]) {
			_, err := img.WriteAt(now[off:off+4096], int64(off))
			r.must(err)
		}
	}
}
