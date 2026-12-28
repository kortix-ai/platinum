package volgw

import (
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
						writeBench(r, fs, img, f, benchBytes(i+1, 100))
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
