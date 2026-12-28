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
