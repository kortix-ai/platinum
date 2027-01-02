package volgw

import (
	"fmt"
	"maps"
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

// makeSQLite writes argv[1]/base/x.db and, for each of argv[3] writers, the
// database as that writer left it: the base with one more row, its number.
// argv[2] says how the writers write. The files are copied while the
// connection is open, as a commit finds them.
const makeSQLite = `
import os, shutil, sqlite3, sys
out, mode, n = sys.argv[1], sys.argv[2], int(sys.argv[3])
def snap(src, dst):
    os.makedirs(dst)
    for s in ("", "-wal", "-journal"):
        if os.path.exists(src + s):
            shutil.copyfile(src + s, os.path.join(dst, "x.db" + s))
def db(name, start):
    d = os.path.join(out, "live-" + name)
    shutil.copytree(start, d) if start else os.makedirs(d)
    c = sqlite3.connect(os.path.join(d, "x.db"), isolation_level=None)
    c.execute("pragma wal_autocheckpoint=0")
    return c, os.path.join(d, "x.db")
c, p = db("base", None)
c.execute("pragma journal_mode=" + ("wal" if mode.startswith("wal") else "delete"))
c.execute("create table t(v integer, pad blob)")
for _ in range(40):
    c.execute("insert into t values(0, randomblob(900))")
if mode != "wal":
    c.execute("pragma wal_checkpoint(truncate)")
snap(p, os.path.join(out, "base"))
for i in range(1, n + 1):
    w, p = db(str(i), os.path.join(out, "base"))
    w.execute("insert into t values(?, randomblob(900))", (i,))
    if mode == "wal checkpointed" and i % 2:
        w.execute("pragma wal_checkpoint(truncate)")
    if mode == "hot journal" and i % 2:
        w.execute("pragma cache_size=2")
        w.execute("begin")
        w.execute("update t set v=-1, pad=randomblob(900)")
    snap(p, os.path.join(out, str(i)))
    if mode == "hot journal" and i % 2:
        assert os.path.exists(os.path.join(out, str(i), "x.db-journal"))
        w.execute("rollback")
    w.close()
`

// readSQLite prints the writers whose rows each database of argv[1] has.
const readSQLite = `
import glob, os, sqlite3, sys
for p in sorted(glob.glob(glob.escape(sys.argv[1]) + "/*.db")):
    c = sqlite3.connect(p)
    ok = c.execute("pragma integrity_check").fetchone()[0]
    print(os.path.basename(p), ok, *[r[0] for r in c.execute("select distinct v from t where v != 0 order by v")], sep="\t")
`

// Mounts write to one SQLite database, each from the same version of it, and
// their commits are merged as one batch and one by one. Every mount's rows are
// then in one database of the volume, at its name or in a conflict copy that
// has its own -wal or -journal beside it. A commit that only adds to the -wal
// leaves the database file as it was, so all writers' versions of that file
// are one, and all but one of the older writers' copies were lost.
func TestDriveWritersOfOneSQLiteDatabaseKeepEveryVersion(t *testing.T) {
	if err := exec.Command("python3", "-c", "import sqlite3").Run(); err != nil {
		t.Skip("needs python3 with sqlite3")
	}
	sidecars := []string{"", "-wal", "-journal"}
	const p = "a/x.db"
	for _, mode := range []string{"wal", "wal checkpointed", "journal", "hot journal"} {
		for _, writers := range []int{2, 5} {
			for _, newestFirst := range []bool{false, true} {
				t.Run(fmt.Sprintf("%s/writers=%d/newest_first=%v", mode, writers, newestFirst), func(t *testing.T) {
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
					python(makeSQLite, dir, mode, fmt.Sprint(writers))
					start := time.Unix(1_700_000_000, 0)
					// put gives the mount's database the files of version v.
					put := func(fs *volimg.Volfs, img *volimg.Layered, v string, at time.Duration) {
						for _, s := range sidecars {
							is, _ := os.ReadFile(filepath.Join(dir, "base", "x.db"+s))
							data, err := os.ReadFile(filepath.Join(dir, v, "x.db"+s))
							if v != "base" && string(is) == string(data) {
								continue // not written
							}
							if _, serr := fs.Stat(p + s); serr == nil {
								r.must(fs.Remove(p+s, false))
							}
							if err == nil {
								_, err = volimg.WriteFile(fs, img, p+s, volimg.Attrs{Mode: 0o644, MtimeNs: start.Add(at).UnixNano()}, &volimg.BytesFile{Data: data}, nil)
								r.must(err)
							}
						}
					}
					base := r.genesis(64<<20, func(fs *volimg.Volfs, img *volimg.Layered) {
						_, err := fs.Mkdir("a", volimg.Attrs{Mode: 0o755})
						r.must(err)
						put(fs, img, "base", 0)
					})
					vid := volimg.VidOf(base.CommitID)
					start = time.UnixMilli(int64(vid[0])<<40 | int64(vid[1])<<32 | int64(vid[2])<<24 | int64(vid[3])<<16 | int64(vid[4])<<8 | int64(vid[5]))
					var jobs, again []MergeJob
					for i := 1; i <= writers; i++ {
						at := time.Duration(i)
						if newestFirst {
							at = time.Duration(writers - i + 1)
						}
						side := r.side(base, func(fs *volimg.Volfs, img *volimg.Layered) { put(fs, img, fmt.Sprint(i), at*time.Millisecond) })
						jobs = append(jobs, driveJob(fmt.Sprint("j", i), fmt.Sprint("m", i), side, base, false))
						j := driveJob(fmt.Sprint("r", i), fmt.Sprint("m", i), r.resubmit(side), base, false)
						j.OwnCommits = []string{side.CommitID}
						again = append(again, j)
					}

					g, err := New(Config{Store: r.st, Helper: r.helper, ScratchDir: t.TempDir(), Logf: t.Logf, IndexCheckEvery: 1})
					r.must(err)
					merge := func(head volimg.CommitRef, jobs ...MergeJob) volimg.CommitRef {
						t.Helper()
						out, err := g.Merge(r.ctx, MergeReq{VolumeID: r.vol, OrgID: r.org, Head: head, NewCommitID: r.commitID(), Jobs: jobs})
						r.must(err)
						return volimg.CommitRef{CommitID: out.CommitID, ImageSha: out.ImageSha, IndexSha: out.IndexSha, SizeBytes: out.SizeBytes}
					}
					// check opens every database of head: the first n writers'
					// rows are in one each, and no -wal or -journal is alone.
					check := func(what string, head volimg.CommitRef, n int) {
						t.Helper()
						idx, err := volimg.LoadIndex(r.ctx, r.st, r.org, r.vol, head)
						r.must(err)
						m, err := volimg.LoadImage(r.ctx, r.st, r.org, r.vol, head)
						r.must(err)
						img, to, files := volimg.NewLayered(r.ctx, r.st, r.org, m, 1<<30), t.TempDir(), map[string]bool{}
						r.must(idx.Walk(r.ctx, "a", func(e *volimg.Entry) bool {
							if e.Type == volimg.TypeFile {
								data := make([]byte, e.Size)
								_, err := (&volimg.ImageFile{Img: img, Entry: e}).ReadAt(data, 0)
								r.must(err)
								r.must(os.WriteFile(filepath.Join(to, path.Base(e.Path)), data, 0o644))
								files[path.Base(e.Path)] = true
							}
							return true
						}))
						for f := range files {
							if db, side := volimg.SQLiteSidecar(f); side && !files[db] {
								t.Errorf("%s: %s has no database", what, f)
							}
						}
						var got, want []string
						tree := python(readSQLite, to)
						for _, l := range strings.Split(strings.TrimSpace(tree), "\n") {
							_, has, _ := strings.Cut(l, "\t")
							got = append(got, has)
						}
						for i := 1; i <= n; i++ {
							want = append(want, fmt.Sprint("ok\t", i))
						}
						if slices.Sort(got); !slices.Equal(got, want) {
							t.Errorf("%s: want each of %d writers' rows in one whole database, have:\n%s%q", what, n, tree, slices.Sorted(maps.Keys(files)))
						}
					}

					batch := merge(base, jobs...)
					check("one batch", batch, writers)
					check("the same batch once more", merge(base, jobs...), writers)
					check("the batch's commits sent again", merge(batch, again...), writers)
					head := base
					for i, j := range jobs {
						head = merge(head, j)
						check(fmt.Sprintf("one by one, %d", i+1), head, i+1)
						head = merge(head, again[i])
						check(fmt.Sprintf("one by one, %d sent again", i+1), head, i+1)
					}
				})
			}
		}
	}
}
