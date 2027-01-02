package volgw

import (
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// A mount of one folder gets another mount's file from a sync, and its program
// deletes it before the mount has saved: the file goes from the volume, unless
// it was written again since.
func TestMergeOfAFolderMountTakesItsRemovedCopies(t *testing.T) {
	r := newMergeRig(t, 0)
	g, err := New(Config{Store: r.st, Helper: r.helper, ScratchDir: t.TempDir(), Logf: t.Logf})
	r.must(err)
	t.Cleanup(g.WaitAudits)
	_, err = g.MkEmpty(r.ctx, 1)
	r.must(err)
	given := r.genesis(1<<30, func(fs *volimg.Volfs, img *volimg.Layered) {
		for _, p := range []string{"a", "b"} {
			_, err := fs.Mkdir(p, volimg.Attrs{Mode: 0o755})
			r.must(err)
			writeBench(r, fs, img, p+"/f0", benchBytes(5, 3000))
		}
	})
	res, err := g.SubImage(r.ctx, SubImageReq{VolumeID: r.vol, OrgID: r.org, Commit: given, SubPath: "a", MaxBytes: 1 << 30})
	r.must(err)
	base := volimg.CommitRef{CommitID: given.CommitID, ImageSha: res.ImageSha, IndexSha: res.IndexSha, SizeBytes: res.SizeBytes, SubPath: "a"}
	synced := r.side(given, func(fs *volimg.Volfs, img *volimg.Layered) {
		writeBench(r, fs, img, "a/theirs", benchBytes(1, 2000))
		writeBench(r, fs, img, "a/again", benchBytes(2, 2000))
	})
	head := r.side(synced, func(fs *volimg.Volfs, img *volimg.Layered) {
		writeBench(r, fs, img, "a/again", benchBytes(3, 2500))
	})
	job := driveJob("a1", "mA", r.side(base, func(fs *volimg.Volfs, img *volimg.Layered) {
		writeBench(r, fs, img, "own", benchBytes(4, 1000))
	}), base, false)
	vid := volimg.VidString(volimg.VidOf(synced.CommitID))
	job.SubPath, job.Removed = "a", []RemovedCopyJSON{{Path: "theirs", Vid: vid}, {Path: "again", Vid: vid}}
	out, err := g.Merge(r.ctx, MergeReq{VolumeID: r.vol, OrgID: r.org, Head: head, NewCommitID: r.commitID(), Jobs: []MergeJob{job}})
	r.must(err)
	tree := headTree(r, out)
	for p, want := range map[string]bool{"a/theirs": false, "a/again": true, "a/own": true, "a/f0": true, "b/f0": true} {
		if hasLine(tree, p) != want {
			t.Errorf("%s is there: %v, want %v, in\n%s", p, !want, want, tree)
		}
	}
}
