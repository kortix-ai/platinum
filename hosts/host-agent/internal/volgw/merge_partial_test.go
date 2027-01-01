package volgw

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// A batch that would run past its deadline lands the jobs it applied and
// hands the rest back, instead of failing at the deadline with nothing kept
// and redoing all of it on the next try (prod 2026-10-30: one drive's batch
// failed at 10, 20 and 40 minutes while its FIFO stood still).
func TestMergePastItsShareLandsWhatItApplied(t *testing.T) {
	r := newMergeRig(t, 0)
	b := buildChurn(r, 4, 40)
	g, err := New(Config{Store: r.st, Helper: r.helper, ScratchDir: t.TempDir(), Logf: t.Logf})
	r.must(err)
	defer func(v float64) { mergeApplyShare = v }(mergeApplyShare)
	mergeApplyShare = 0 // past its share as soon as the first apply is done

	ctx, cancel := context.WithTimeout(r.ctx, time.Hour)
	defer cancel()
	// Without allowPartial (an older control plane) the batch runs whole.
	whole, err := g.Merge(ctx, MergeReq{VolumeID: r.vol, OrgID: r.org, Head: b.head, NewCommitID: r.commitID(), Jobs: b.jobs})
	r.must(err)
	if len(whole.Jobs) != 4 || whole.Stats["deferred_jobs"] != nil {
		t.Fatalf("without allowPartial: %d jobs, stats %v", len(whole.Jobs), whole.Stats)
	}

	head := b.head
	jobs := b.jobs
	tries := 0
	for len(jobs) > 0 {
		tries++
		out, err := g.Merge(ctx, MergeReq{VolumeID: r.vol, OrgID: r.org, Head: head, NewCommitID: r.commitID(), Jobs: jobs, AllowPartial: true})
		r.must(err)
		if len(out.Jobs) != 1 || out.Jobs[0].JobID != jobs[0].JobID {
			t.Fatalf("try %d: landed %d jobs, want the first one alone", tries, len(out.Jobs))
		}
		if want := len(jobs) - 1; want > 0 && out.Stats["deferred_jobs"] != want {
			t.Fatalf("try %d: deferred %v, want %d", tries, out.Stats["deferred_jobs"], want)
		}
		ref := volimg.CommitRef{CommitID: out.CommitID, ImageSha: out.ImageSha, IndexSha: out.IndexSha, SizeBytes: out.SizeBytes}
		idx, err := volimg.LoadIndex(r.ctx, r.st, r.org, r.vol, ref)
		r.must(err)
		// What landed is durable: its files are in the new head, and the
		// jobs handed back have not been applied.
		for w := 0; w < 4; w++ {
			_, ok, err := idx.Lookup(r.ctx, fmt.Sprintf("w%d/new0000", w))
			r.must(err)
			if landed := w < tries; ok != landed {
				t.Fatalf("try %d: w%d/new0000 in head = %v, want %v", tries, w, ok, landed)
			}
		}
		head, jobs = ref, jobs[1:]
	}
	// One by one, the batch ends where the whole batch did.
	final := &MergeComplete{CommitID: head.CommitID, ImageSha: head.ImageSha, IndexSha: head.IndexSha, SizeBytes: head.SizeBytes}
	if a, b := treeOf(r, whole), treeOf(r, final); a != b {
		t.Fatalf("the batch landed in parts differs from it landed whole:\n%s\n---\n%s", a, b)
	}
}

// treeOf lists a merged commit's paths with their types and sizes.
func treeOf(r *mergeRig, out *MergeComplete) string {
	ref := volimg.CommitRef{CommitID: out.CommitID, ImageSha: out.ImageSha, IndexSha: out.IndexSha, SizeBytes: out.SizeBytes}
	idx, err := volimg.LoadIndex(r.ctx, r.st, r.org, r.vol, ref)
	r.must(err)
	s := ""
	r.must(idx.Walk(r.ctx, "", func(e *volimg.Entry) bool {
		s += fmt.Sprintf("%s %d %d\n", e.Path, e.Type, e.Size)
		return true
	}))
	return s
}
