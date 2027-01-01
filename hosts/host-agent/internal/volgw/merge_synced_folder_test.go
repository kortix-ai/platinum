package volgw

import (
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// A drive mount's sync writes another mount's new file into a folder the
// mount already had, and the mount commits: the file is head's copy, and the
// folder's times moved. The commit keeps the folder as its own (the host
// agent's volOwnSinceBase), so the merge drops the copy and changes nothing,
// never refusing the commit. Taken as head's (each folder the sync touched
// adopted with head's vid), the side carried no version of its own and was
// refused: under drive traffic most commits ended in commit_failed.
func TestMergeOfSyncedFilesIntoAnExistingFolder(t *testing.T) {
	for _, drive := range []bool{true, false} {
		for _, adopted := range []bool{false, true} {
			if adopted && !drive {
				continue // only a drive sync adopts
			}
			t.Run(fmt.Sprintf("drive=%v/folder-as-head=%v", drive, adopted), func(t *testing.T) {
				r := newMergeRig(t, 0)
				h0 := foldHead(r)
				// Another mount writes a/z; its merge is head h1.
				z := r.side(h0, func(fs *volimg.Volfs, img *volimg.Layered) {
					writeBench(r, fs, img, "a/z", benchBytes(10, 3000))
				})
				g, err := New(Config{Store: r.st, Helper: r.helper, ScratchDir: t.TempDir(), Logf: t.Logf, IndexCheckEvery: 1})
				r.must(err)
				t.Cleanup(g.WaitAudits)
				job := func(id, mount string, side, base volimg.CommitRef) MergeJob {
					j := driveJob(id, mount, side, base, false)
					j.KeepBoth = drive
					return j
				}
				zm, err := g.Merge(r.ctx, MergeReq{VolumeID: r.vol, OrgID: r.org, Head: h0, NewCommitID: r.commitID(),
					Jobs: []MergeJob{job("z", "mZ", z, h0)}})
				r.must(err)
				h1 := volimg.CommitRef{CommitID: zm.CommitID, ImageSha: zm.ImageSha, IndexSha: zm.IndexSha, SizeBytes: zm.SizeBytes}
				hidx, err := volimg.LoadIndex(r.ctx, r.st, r.org, r.vol, h1)
				r.must(err)
				ha, ok, err := hidx.Lookup(r.ctx, "a")
				r.must(err)
				if !ok {
					t.Fatal("head has no a")
				}

				// This mount, at h0, gets a/z from its sync and commits.
				r.stamp = map[string][16]byte{"a/z": volimg.VidOf(z.CommitID)}
				if adopted {
					r.stamp["a"] = ha.Vid
				}
				side := r.side(h0, func(fs *volimg.Volfs, img *volimg.Layered) {
					writeBench(r, fs, img, "a/z", benchBytes(10, 3000))
					// The guest's kernel moves the folder's times with it.
					a, err := fs.Stat("a")
					r.must(err)
					at := volimg.AttrsOf(a)
					at.MtimeNs, at.CtimeNs = a.MtimeNs+1_000_000_000, a.CtimeNs+1_000_000_000
					_, err = fs.SetAttr("a", at, false, nil)
					r.must(err)
				})
				r.stamp = nil
				before := headTree(r, zm)
				out, err := g.Merge(r.ctx, MergeReq{VolumeID: r.vol, OrgID: r.org, Head: h1, NewCommitID: r.commitID(),
					Jobs: []MergeJob{job("a1", "mA", side, h0)}})
				if adopted {
					var ae *Error
					if err == nil || !errors.As(err, &ae) || ae.Extra["reason"] != "no_own_versions" {
						t.Fatalf("a side of head's copies alone was not refused: %v", err)
					}
					return
				}
				if err != nil {
					t.Fatalf("the merge refused a commit of synced-in files: %v", err)
				}
				if n := out.Jobs[0].ForeignSkipped; n != 1 {
					t.Errorf("%d copies skipped, want 1 (a/z)", n)
				}
				after := headTree(r, out)
				if after != before {
					t.Fatalf("the merge changed head:\n%s\n--- was:\n%s", after, before)
				}
				if !strings.Contains(lineOf(after, "a/z"), sumOf(benchBytes(10, 3000))) {
					t.Fatalf("a/z: %s", lineOf(after, "a/z"))
				}
			})
		}
	}
}
