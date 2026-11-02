package volgw

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// buildScattered is a busy drive's batch on an aged filesystem: free space
// is a 4 KiB hole in every 1 MiB, so each small file a mount writes lands in
// a side block of its own, the way new files fill a long-lived drive.
func buildScattered(r *mergeRig, writers, files int) churnBatch {
	head := r.genesis(int64(writers*files+128)<<20, func(fs *volimg.Volfs, img *volimg.Layered) {
		for _, d := range []string{"filler", "基金报告"} {
			_, err := fs.Mkdir(d, volimg.Attrs{Mode: 0o755})
			r.must(err)
		}
		writeBench(r, fs, img, "基金报告/.keep", nil)
		n := writers * files
		for i := 0; i < n; i++ {
			writeBench(r, fs, img, fmt.Sprintf("filler/b%05d", i), benchBytes(i, 1020<<10))
			writeBench(r, fs, img, fmt.Sprintf("filler/s%05d", i), benchBytes(i, 4<<10))
		}
		for i := 0; i < n; i++ {
			r.must(fs.Remove(fmt.Sprintf("filler/s%05d", i), false))
		}
	})
	var jobs []MergeJob
	for w := 0; w < writers; w++ {
		side := r.side(head, func(fs *volimg.Volfs, img *volimg.Layered) {
			d := fmt.Sprintf("m%d", w)
			_, err := fs.Mkdir(d, volimg.Attrs{Mode: 0o755})
			r.must(err)
			for i := 0; i < files; i++ {
				writeBench(r, fs, img, fmt.Sprintf("%s/f%04d.md", d, i), benchBytes(w*100000+i, 1000+(i%3)*1000))
			}
			writeBench(r, fs, img, "基金报告/.keep", nil)
		})
		g := head
		jobs = append(jobs, MergeJob{JobID: fmt.Sprintf("vj_%d", w), Side: side, Base: head, Given: &g, KeepBoth: true})
	}
	return churnBatch{head: head, jobs: jobs}
}

// Prod 2026-10-30: a Kortix drive (51 mounts) merged in 1 to 8 s, until a
// batch carried a few thousand small files. Each sat in a side block of its
// own; the apply read ahead the first 128 and the rest one store round trip
// per file, so the batch ran 11, then 34 minutes and failed at 10 and 20.
// The apply's side reads now go ahead in its order: the merge costs a few
// round trips' worth of waiting per job, not one per file.
func TestMergeOfScatteredSmallFilesReadsAhead(t *testing.T) {
	if raceEnabled {
		t.Skip("a timing test, on a 1 GiB image: not under the race detector")
	}
	r := newMergeRig(t, 0)
	const writers, files = 1, 640
	b := buildScattered(r, writers, files)
	g, err := New(Config{Store: r.st, Helper: r.helper, ScratchDir: t.TempDir(), Logf: t.Logf})
	r.must(err)
	r.st.forget()
	r.st.lat.Store(int64(20 * time.Millisecond))
	start := time.Now()
	out := runMerge(r, g, b)
	took := time.Since(start)
	r.st.lat.Store(int64(0))
	t.Logf("merge took %s, %d cold reads", took, r.st.cold.Load())
	if len(out.Jobs) != writers {
		t.Fatalf("%d jobs merged, want %d", len(out.Jobs), writers)
	}
	// One store round trip per file is writers*files*lat = 12.8 s.
	if serial := time.Duration(writers*files) * 20 * time.Millisecond; took > serial/4 {
		t.Fatalf("merge took %s, one round trip per file is %s", took, serial)
	}
	ref := volimg.CommitRef{CommitID: out.CommitID, ImageSha: out.ImageSha, IndexSha: out.IndexSha, SizeBytes: out.SizeBytes}
	idx, err := volimg.LoadIndex(context.Background(), r.st, r.org, r.vol, ref)
	r.must(err)
	for w := 0; w < writers; w++ {
		if _, ok, err := idx.Lookup(context.Background(), fmt.Sprintf("m%d/f%04d.md", w, files-1)); err != nil || !ok {
			t.Fatalf("m%d's last file is not in the merged head (%v)", w, err)
		}
	}
}
