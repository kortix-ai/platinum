package volgw

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// foldCase is a drive batch and how many of its jobs must fold.
type foldCase struct {
	head   volimg.CommitRef
	jobs   []MergeJob
	folded int
}

func driveJob(id, mount string, side, base volimg.CommitRef, baseSide bool) MergeJob {
	author, _ := json.Marshal(map[string]string{"kind": "sandbox", "mountId": mount})
	return MergeJob{JobID: id, Side: side, Base: base, BaseSide: &baseSide, Author: author, KeepBoth: true}
}

// headTree describes a merged commit's tree: every entry with its content,
// but not its inode (an apply's order picks those).
func headTree(r *mergeRig, out *MergeComplete) string {
	ref := volimg.CommitRef{CommitID: out.CommitID, ImageSha: out.ImageSha, IndexSha: out.IndexSha, SizeBytes: out.SizeBytes}
	idx, err := volimg.LoadIndex(r.ctx, r.st, r.org, r.vol, ref)
	r.must(err)
	m, err := volimg.LoadImage(r.ctx, r.st, r.org, r.vol, ref)
	r.must(err)
	img := volimg.NewLayered(r.ctx, r.st, r.org, m, 1<<30)
	var sb strings.Builder
	r.must(idx.Walk(r.ctx, "", func(e *volimg.Entry) bool {
		fmt.Fprintf(&sb, "%s t=%d m=%o", e.Path, e.Type, e.Mode)
		if e.Type != volimg.TypeDir {
			fmt.Fprintf(&sb, " size=%d vid=%s mtime=%d", e.Size, volimg.VidString(e.Vid), e.MtimeNs)
		}
		if e.Type == volimg.TypeFile {
			f := &volimg.ImageFile{Img: img, Entry: e}
			buf := make([]byte, e.Size)
			_, err := f.ReadAt(buf, 0)
			r.must(err)
			fmt.Fprintf(&sb, " sum=%x", volimg.Sum(buf))
		}
		sb.WriteByte('\n')
		return true
	}))
	return sb.String()
}

// mergeBoth merges the batch at once and one job at a time, and requires
// the same head from both, every job reported, and the expected fold.
func mergeBoth(t *testing.T, r *mergeRig, c foldCase) string {
	g, err := New(Config{Store: r.st, Helper: r.helper, ScratchDir: t.TempDir(), Logf: t.Logf, IndexCheckEvery: 1})
	r.must(err)
	batch, err := g.Merge(r.ctx, MergeReq{VolumeID: r.vol, OrgID: r.org, Head: c.head, NewCommitID: r.commitID(), Jobs: c.jobs})
	r.must(err)
	if got := batch.Stats["folded"]; got != c.folded {
		t.Fatalf("folded %v jobs, want %d (stats %v)", got, c.folded, batch.Stats)
	}
	if len(batch.Jobs) != len(c.jobs) {
		t.Fatalf("%d job results for %d jobs", len(batch.Jobs), len(c.jobs))
	}
	for i, j := range batch.Jobs {
		if j.JobID != c.jobs[i].JobID {
			t.Fatalf("result %d is %s, want %s", i, j.JobID, c.jobs[i].JobID)
		}
	}
	head := c.head
	var seq *MergeComplete
	for _, j := range c.jobs {
		seq, err = g.Merge(r.ctx, MergeReq{VolumeID: r.vol, OrgID: r.org, Head: head, NewCommitID: r.commitID(), Jobs: []MergeJob{j}})
		r.must(err)
		head = volimg.CommitRef{CommitID: seq.CommitID, ImageSha: seq.ImageSha, IndexSha: seq.IndexSha, SizeBytes: seq.SizeBytes}
	}
	got, want := headTree(r, batch), headTree(r, seq)
	if got != want {
		t.Fatalf("folded batch differs from merging one by one:\n%s\n--- one by one:\n%s", got, want)
	}
	return got
}

func hasLine(tree, prefix string) bool {
	for _, l := range strings.Split(tree, "\n") {
		if strings.HasPrefix(l, prefix+" ") {
			return true
		}
	}
	return false
}

func sumOf(data []byte) string { return fmt.Sprintf("sum=%x", volimg.Sum(data)) }

func lineOf(tree, p string) string {
	for _, l := range strings.Split(tree, "\n") {
		if strings.HasPrefix(l, p+" ") {
			return l
		}
	}
	return ""
}

// foldHead is a volume with a folder per mount.
func foldHead(r *mergeRig) volimg.CommitRef {
	return r.genesis(64<<20, func(fs *volimg.Volfs, img *volimg.Layered) {
		for _, d := range []string{"a", "b"} {
			_, err := fs.Mkdir(d, volimg.Attrs{Mode: 0o755})
			r.must(err)
			for i := 0; i < 4; i++ {
				writeBench(r, fs, img, fmt.Sprintf("%s/f%d", d, i), benchBytes(len(d)*100+i, 3000+i*1000))
			}
		}
	})
}

// Three commits of one mount fold into one apply, past another mount's job
// whose paths are apart, and give the head merging them one by one gives.
func TestMergeFoldsAMountsChain(t *testing.T) {
	r := newMergeRig(t, 0)
	head := foldHead(r)
	a1 := r.side(head, func(fs *volimg.Volfs, img *volimg.Layered) {
		writeBench(r, fs, img, "a/f0", benchBytes(1, 5000))
		writeBench(r, fs, img, "a/f1", benchBytes(2, 7000))
		writeBench(r, fs, img, "a/n1", benchBytes(3, 2000))
	})
	x := r.side(head, func(fs *volimg.Volfs, img *volimg.Layered) {
		writeBench(r, fs, img, "b/f0", benchBytes(4, 1000))
		writeBench(r, fs, img, "b/h", benchBytes(5, 9000))
	})
	a2 := r.side(a1, func(fs *volimg.Volfs, img *volimg.Layered) {
		writeBench(r, fs, img, "a/f0", benchBytes(6, 4000))
		r.must(fs.Remove("a/f1", false))
		_, err := fs.Mkdir("a/sub", volimg.Attrs{Mode: 0o755})
		r.must(err)
		writeBench(r, fs, img, "a/sub/n2", benchBytes(7, 6000))
	})
	a3 := r.side(a2, func(fs *volimg.Volfs, img *volimg.Layered) {
		writeBench(r, fs, img, "a/n1", benchBytes(8, 2500))
		writeBench(r, fs, img, "a/f0", benchBytes(9, 4100))
		r.must(fs.Remove("a/sub/n2", false))
	})
	tree := mergeBoth(t, r, foldCase{head: head, folded: 3, jobs: []MergeJob{
		driveJob("a1", "mA", a1, head, false), driveJob("x", "mX", x, head, false),
		driveJob("a2", "mA", a2, a1, true), driveJob("a3", "mA", a3, a2, true)}})
	if !strings.Contains(lineOf(tree, "a/f0"), sumOf(benchBytes(9, 4100))) || hasLine(tree, "a/f1") || hasLine(tree, "a/sub/n2") ||
		!strings.Contains(lineOf(tree, "b/h"), sumOf(benchBytes(5, 9000))) {
		t.Fatalf("unexpected head:\n%s", tree)
	}
}

// Another mount's job between a chain's commits that touches a path the
// later commits change stops the fold: the batch then merges in FIFO order.
func TestMergeFoldStopsAtAnOverlappingJob(t *testing.T) {
	r := newMergeRig(t, 0)
	head := foldHead(r)
	a1 := r.side(head, func(fs *volimg.Volfs, img *volimg.Layered) {
		writeBench(r, fs, img, "a/f0", benchBytes(1, 5000))
	})
	x := r.side(head, func(fs *volimg.Volfs, img *volimg.Layered) {
		writeBench(r, fs, img, "a/f2", benchBytes(2, 1000))
	})
	a2 := r.side(a1, func(fs *volimg.Volfs, img *volimg.Layered) {
		writeBench(r, fs, img, "a/f2", benchBytes(3, 4000))
	})
	tree := mergeBoth(t, r, foldCase{head: head, folded: 0, jobs: []MergeJob{
		driveJob("a1", "mA", a1, head, false), driveJob("x", "mX", x, head, false), driveJob("a2", "mA", a2, a1, true)}})
	if !strings.Contains(lineOf(tree, "a/f2"), sumOf(benchBytes(3, 4000))) {
		t.Fatalf("the later write lost:\n%s", tree)
	}
}

// A copy in a chain's commits (another commit's version, which a drive
// sync gave the mount) is never applied, folded or not; a copy the chain
// took in and then deleted is removed from head as merging one by one does.
func TestMergeFoldNeverAppliesCopies(t *testing.T) {
	r := newMergeRig(t, 0)
	h0 := foldHead(r)
	// Another mount's merge put b/z in head after the chain's first commit
	// was taken; the chain's mount synced it (a copy carrying that commit's
	// vid), then deleted it.
	z := r.side(h0, func(fs *volimg.Volfs, img *volimg.Layered) {
		writeBench(r, fs, img, "b/z", benchBytes(10, 3000))
	})
	g, err := New(Config{Store: r.st, Helper: r.helper, ScratchDir: t.TempDir(), Logf: t.Logf, IndexCheckEvery: 1})
	r.must(err)
	zm, err := g.Merge(r.ctx, MergeReq{VolumeID: r.vol, OrgID: r.org, Head: h0, NewCommitID: r.commitID(),
		Jobs: []MergeJob{driveJob("z", "mZ", z, h0, false)}})
	r.must(err)
	head := volimg.CommitRef{CommitID: zm.CommitID, ImageSha: zm.ImageSha, IndexSha: zm.IndexSha, SizeBytes: zm.SizeBytes}
	zv := volimg.VidOf(z.CommitID)
	foreign := volimg.VidOf("vc_01M3WFYCJCNZN6Z7P83HT1FZZZ")

	r.stamp = map[string][16]byte{"a/f1": foreign}
	a1 := r.side(h0, func(fs *volimg.Volfs, img *volimg.Layered) {
		writeBench(r, fs, img, "a/f0", benchBytes(1, 5000))
		writeBench(r, fs, img, "a/f1", benchBytes(11, 1234)) // a copy: head keeps its own
	})
	r.stamp = map[string][16]byte{"b/z": zv, "a/c": foreign}
	a2 := r.side(a1, func(fs *volimg.Volfs, img *volimg.Layered) {
		writeBench(r, fs, img, "b/z", benchBytes(10, 3000)) // the sync's copy of head's b/z
		writeBench(r, fs, img, "a/c", benchBytes(12, 2222)) // a copy head never had
		writeBench(r, fs, img, "a/f2", benchBytes(13, 4000))
	})
	r.stamp = nil
	a3 := r.side(a2, func(fs *volimg.Volfs, img *volimg.Layered) {
		r.must(fs.Remove("b/z", false))
		writeBench(r, fs, img, "a/f3", benchBytes(14, 4500))
	})
	tree := mergeBoth(t, r, foldCase{head: head, folded: 3, jobs: []MergeJob{
		driveJob("a1", "mA", a1, h0, false), driveJob("a2", "mA", a2, a1, true), driveJob("a3", "mA", a3, a2, true)}})
	if !strings.Contains(lineOf(tree, "a/f1"), sumOf(benchBytes(len("a")*100+1, 4000))) || hasLine(tree, "a/c") || hasLine(tree, "b/z") ||
		!strings.Contains(lineOf(tree, "a/f3"), sumOf(benchBytes(14, 4500))) {
		t.Fatalf("unexpected head:\n%s", tree)
	}
}

// A file deleted by the chain's first commit and made again by its third
// comes out as the third commit's version, with no conflict copy.
func TestMergeFoldDeleteThenRecreate(t *testing.T) {
	r := newMergeRig(t, 0)
	head := foldHead(r)
	a1 := r.side(head, func(fs *volimg.Volfs, img *volimg.Layered) {
		r.must(fs.Remove("a/f3", false))
	})
	a2 := r.side(a1, func(fs *volimg.Volfs, img *volimg.Layered) {
		writeBench(r, fs, img, "a/f0", benchBytes(1, 5000))
	})
	a3 := r.side(a2, func(fs *volimg.Volfs, img *volimg.Layered) {
		writeBench(r, fs, img, "a/f3", benchBytes(2, 8000))
	})
	tree := mergeBoth(t, r, foldCase{head: head, folded: 3, jobs: []MergeJob{
		driveJob("a1", "mA", a1, head, false), driveJob("a2", "mA", a2, a1, true), driveJob("a3", "mA", a3, a2, true)}})
	if !strings.Contains(lineOf(tree, "a/f3"), sumOf(benchBytes(2, 8000))) || strings.Contains(tree, "conflict") {
		t.Fatalf("unexpected head:\n%s", tree)
	}
}

// A file deleted by one commit of a chain and made a directory by a later
// one stops the fold there: folded, head's file would be kept as a conflict
// copy, where merging one by one removes it first.
func TestMergeFoldStopsAtATypeChange(t *testing.T) {
	r := newMergeRig(t, 0)
	head := foldHead(r)
	a1 := r.side(head, func(fs *volimg.Volfs, img *volimg.Layered) {
		r.must(fs.Remove("a/f2", false))
	})
	a2 := r.side(a1, func(fs *volimg.Volfs, img *volimg.Layered) {
		writeBench(r, fs, img, "a/f0", benchBytes(1, 5000))
	})
	a3 := r.side(a2, func(fs *volimg.Volfs, img *volimg.Layered) {
		_, err := fs.Mkdir("a/f2", volimg.Attrs{Mode: 0o755})
		r.must(err)
		writeBench(r, fs, img, "a/f2/x", benchBytes(2, 800))
	})
	tree := mergeBoth(t, r, foldCase{head: head, folded: 2, jobs: []MergeJob{
		driveJob("a1", "mA", a1, head, false), driveJob("a2", "mA", a2, a1, true), driveJob("a3", "mA", a3, a2, true)}})
	if strings.Contains(tree, "conflict") || !hasLine(tree, "a/f2/x") {
		t.Fatalf("unexpected head:\n%s", tree)
	}
}

// The CP can name one of the mount's own side commits as the head it last
// synced to (Given), here the chain's first. The links and directories that
// commit made carry the mount's vid there: they are its own writes, and a
// rule meant for a sync's copies of head must not drop them. It did, after
// a writer paused between commits: its first commit's new link never
// reached head, and the next sync removed it from the writer.
func TestMergeFoldKeepsLinksWhenGivenIsOwnCommit(t *testing.T) {
	r := newMergeRig(t, 0)
	head := foldHead(r)
	a1 := r.side(head, func(fs *volimg.Volfs, img *volimg.Layered) {
		_, err := fs.Symlink("a/ln10", "d1/r319-f56.json", volimg.Attrs{Mode: 0o120777})
		r.must(err)
		_, err = fs.Mkdir("a/d1", volimg.Attrs{Mode: 0o755})
		r.must(err)
		writeBench(r, fs, img, "a/d1/r319-f56.json", benchBytes(1, 700))
	})
	x := r.side(head, func(fs *volimg.Volfs, img *volimg.Layered) {
		writeBench(r, fs, img, "b/f0", benchBytes(2, 1000))
	})
	a2 := r.side(a1, func(fs *volimg.Volfs, img *volimg.Layered) {
		writeBench(r, fs, img, "a/f0", benchBytes(3, 4000))
	})
	a3 := r.side(a2, func(fs *volimg.Volfs, img *volimg.Layered) {
		writeBench(r, fs, img, "a/f1", benchBytes(4, 900))
	})
	given := func(j MergeJob) MergeJob { g := a1; j.Given = &g; return j }
	jobs := []MergeJob{given(driveJob("a1", "mA", a1, head, false)), driveJob("x", "mX", x, head, false),
		driveJob("a2", "mA", a2, a1, true), given(driveJob("a3", "mA", a3, a2, true))}
	tree := mergeBoth(t, r, foldCase{head: head, folded: 3, jobs: jobs})
	for _, p := range []string{"a/ln10", "a/d1", "a/d1/r319-f56.json"} {
		if !hasLine(tree, p) {
			t.Fatalf("%s lost:\n%s", p, tree)
		}
	}
}

// Two saves of a mount are merged at once, and the first has a removal that is
// not the mount's own: the file stays in the volume, as merging them one by one
// leaves it. Saves that both say something of one path are not folded.
func TestMergeFoldLeavesForeignRemovals(t *testing.T) {
	r := newMergeRig(t, 0)
	head := foldHead(r)
	a1 := r.side(head, func(fs *volimg.Volfs, img *volimg.Layered) {
		r.must(fs.Remove("a/f0", false))
		r.must(fs.Remove("a/f1", false))
		r.must(fs.Remove("b", true))
		writeBench(r, fs, img, "a/n1", benchBytes(1, 2000))
	})
	a2 := r.side(a1, func(fs *volimg.Volfs, img *volimg.Layered) {
		r.must(fs.Remove("a/f2", false))
		writeBench(r, fs, img, "a/n2", benchBytes(2, 3000))
	})
	again := r.side(a1, func(fs *volimg.Volfs, img *volimg.Layered) {
		writeBench(r, fs, img, "a/f0", benchBytes(3, 1500))
	})
	gone := r.side(a1, func(fs *volimg.Volfs, img *volimg.Layered) {
		r.must(fs.Remove("a/n1", false))
		writeBench(r, fs, img, "a/n2", benchBytes(2, 3000))
	})
	first := driveJob("a1", "mA", a1, head, false)
	first.ForeignRemoved = []string{"a/f0", "b/"}
	theirs := driveJob("gone", "mA", gone, a1, true)
	theirs.ForeignRemoved = []string{"a/n1/"}
	// A sync brought a/f0 back before this save, and the program deleted it.
	copied := driveJob("copied", "mA", a2, a1, true)
	copied.Removed = []RemovedCopyJSON{{Path: "a/f0", Vid: volimg.VidString(volimg.VidOf(head.CommitID))}}
	for _, c := range []struct {
		name   string
		second MergeJob
		folded int
		gone   []string
	}{
		{"another path", driveJob("a2", "mA", a2, a1, true), 2, []string{"a/f1", "a/f2"}},
		{"the same path", driveJob("again", "mA", again, a1, true), 0, []string{"a/f1"}},
		{"a file of the first save", theirs, 0, []string{"a/f1"}},
		{"a copy of it, deleted", copied, 0, []string{"a/f0", "a/f1", "a/f2"}},
	} {
		tree := mergeBoth(t, r, foldCase{head: head, folded: c.folded, jobs: []MergeJob{first, c.second}})
		for _, p := range []string{"a/f0", "a/f1", "a/f2", "a/f3", "a/n1", "b", "b/f0", "b/f3"} {
			if hasLine(tree, p) == slices.Contains(c.gone, p) {
				t.Errorf("%s: %s is wrong in\n%s", c.name, p, tree)
			}
		}
	}
}

// A sync removed the -journal of a database, and the volume is restored to the
// version with it. The mount's save has a new database file: the -journal is not
// taken from the volume with the version that this replaces.
func TestMergeForeignRemovalOfAJournal(t *testing.T) {
	r := newMergeRig(t, 0)
	journal := benchBytes(5, 900)
	head := r.genesis(64<<20, func(fs *volimg.Volfs, img *volimg.Layered) {
		_, err := fs.Mkdir("a", volimg.Attrs{Mode: 0o755})
		r.must(err)
		writeBench(r, fs, img, "a/x.db", benchBytes(4, 4096))
		writeBench(r, fs, img, "a/x.db-journal", journal)
	})
	a1 := r.side(head, func(fs *volimg.Volfs, img *volimg.Layered) {
		r.must(fs.Remove("a/x.db-journal", false))
		r.must(fs.Remove("a/x.db", false))
		writeBench(r, fs, img, "a/x.db", benchBytes(6, 8192))
	})
	a2 := r.side(a1, func(fs *volimg.Volfs, img *volimg.Layered) {
		writeBench(r, fs, img, "a/own", benchBytes(1, 2000))
	})
	first := driveJob("a1", "mA", a1, head, false)
	first.ForeignRemoved = []string{"a/x.db-journal/"}
	tree := mergeBoth(t, r, foldCase{head: head, folded: 2, jobs: []MergeJob{first, driveJob("a2", "mA", a2, a1, true)}})
	for _, data := range [][]byte{journal, benchBytes(4, 4096), benchBytes(6, 8192), benchBytes(1, 2000)} {
		if !strings.Contains(tree, sumOf(data)) {
			t.Errorf("a file of %d bytes is gone from\n%s", len(data), tree)
		}
	}
}

// The files of a SQLite database stay together through a fold. A save that
// removes a part of one made no transaction, and merged on its own it changes
// nothing; folded with a save that wrote the database, it took the database out
// of head and left its log there alone. Such a chain stops there. Saves that
// each write the database fold as before, and so does its removal as a whole.
func TestMergeFoldKeepsADatabaseWithItsLog(t *testing.T) {
	const db, wal, journal = "a/x.db", "a/x.db-wal", "a/x.db-journal"
	type save map[string]int // the version of each file written (0: removed)
	for _, tc := range []struct {
		name   string
		base   []string
		saves  []save
		folded int
		want   save // what head has at the end (0: not there)
	}{
		{"the log is written, then the database removed", []string{db},
			[]save{{wal: 1}, {db: 0}}, 0, save{db: 100, wal: 1}},
		{"both are written, then the database removed", []string{db, wal},
			[]save{{db: 1, wal: 1}, {db: 0}}, 0, save{db: 1, wal: 1}},
		{"the database is written, then removed from a log no save changed", []string{db, wal},
			[]save{{db: 1}, {db: 0}}, 0, save{db: 1, wal: 100}},
		{"both are written, then the log removed", []string{db},
			[]save{{db: 1, wal: 1}, {wal: 0}}, 0, save{db: 1, wal: 1}},
		{"a hot journal is written, then the database removed", []string{db},
			[]save{{db: 1, journal: 1}, {db: 0}}, 0, save{db: 1, journal: 1}},
		{"the saves behind such a removal still fold", []string{db},
			[]save{{wal: 1}, {db: 0}, {"a/y": 3}, {"a/y": 4}}, 3, save{db: 100, wal: 1, "a/y": 4}},
		{"the log grows, and is checkpointed", []string{db},
			[]save{{wal: 1}, {wal: 2}, {db: 3, wal: 0}}, 3, save{db: 3, wal: 0}},
		{"both are written, then both removed", []string{db},
			[]save{{db: 1, wal: 1}, {db: 0, wal: 0}}, 2, save{db: 0, wal: 0}},
		{"a file that is no database is written, then removed", []string{db},
			[]save{{db: 1}, {db: 0}}, 2, save{db: 0}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := newMergeRig(t, 0)
			head := r.genesis(64<<20, func(fs *volimg.Volfs, img *volimg.Layered) {
				_, err := fs.Mkdir("a", volimg.Attrs{Mode: 0o755})
				r.must(err)
				for _, p := range tc.base {
					writeBench(r, fs, img, p, benchBytes(100, 700))
				}
			})
			var jobs []MergeJob
			prev := head
			for i, s := range tc.saves {
				side := r.side(prev, func(fs *volimg.Volfs, img *volimg.Layered) {
					for p, v := range s {
						if v > 0 {
							writeBench(r, fs, img, p, benchBytes(v, 700))
						} else {
							r.must(fs.Remove(p, false))
						}
					}
				})
				jobs = append(jobs, driveJob(fmt.Sprintf("a%d", i), "mA", side, prev, i > 0))
				prev = side
			}
			tree := mergeBoth(t, r, foldCase{head: head, folded: tc.folded, jobs: jobs})
			for p, v := range tc.want {
				if v == 0 && hasLine(tree, p) || v > 0 && !strings.Contains(lineOf(tree, p), sumOf(benchBytes(v, 700))) {
					t.Fatalf("%s: want version %d (0: none), head:\n%s", p, v, tree)
				}
			}
			if strings.Contains(tree, "conflict") {
				t.Fatalf("a conflict copy with one writer:\n%s", tree)
			}
		})
	}
}
