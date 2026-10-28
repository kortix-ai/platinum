package volgw

import (
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// resubmitCase is a head with a folder, and a mount's side commit over it
// that writes a few hundred small files in new folders under it (and, with
// del, deletes a file head had).
func resubmitCase(r *mergeRig, del ...bool) (head, side volimg.CommitRef, files map[string][]byte) {
	head = r.genesis(128<<20, func(fs *volimg.Volfs, img *volimg.Layered) {
		_, err := fs.Mkdir("ws", volimg.Attrs{Mode: 0o755})
		r.must(err)
		writeBench(r, fs, img, "ws/README", benchBytes(1, 500))
		writeBench(r, fs, img, "ws/old.tmp", benchBytes(2, 500))
	})
	files = map[string][]byte{}
	side = r.side(head, func(fs *volimg.Volfs, img *volimg.Layered) {
		if len(del) > 0 && del[0] {
			r.must(fs.Remove("ws/old.tmp", false))
		}
		for d := 0; d < 4; d++ {
			dir := fmt.Sprintf("ws/repo-%03d", d)
			_, err := fs.Mkdir(dir, volimg.Attrs{Mode: 0o755})
			r.must(err)
			for i := 0; i < 60; i++ {
				p := fmt.Sprintf("%s/module-chunk-%06d.js", dir, i)
				files[p] = benchBytes(d*1000+i, 1500+(i%9)*700)
				writeBench(r, fs, img, p, files[p])
			}
		}
	})
	return head, side, files
}

// resubmit copies a side commit's image.json and index.bin under a new
// commit id, as vold's resubmit does after the side's merge job failed: its
// entries keep the vid of the commit that wrote them.
func (r *mergeRig) resubmit(side volimg.CommitRef) volimg.CommitRef {
	id := r.commitID()
	for _, name := range []string{"image.json", "index.bin"} {
		b, err := r.st.GetFile(r.ctx, volimg.CommitDir(r.org, r.vol, side.CommitID)+"/"+name)
		r.must(err)
		r.must(r.st.PutFile(r.ctx, volimg.CommitDir(r.org, r.vol, id)+"/"+name, b))
	}
	side.CommitID = id
	return side
}

// missingFiles lists the files of want that a merged head lacks or holds
// with other bytes.
func missingFiles(r *mergeRig, out *MergeComplete, want map[string][]byte) []string {
	tree := headTree(r, out)
	var miss []string
	for p, data := range want {
		if l := lineOf(tree, p); l == "" || !strings.Contains(l, sumOf(data)) {
			miss = append(miss, p)
		}
	}
	return miss
}

// A mount resubmits a side commit whose merge job failed as a copy of its
// image under a new id. Merged knowing only that id, every file of it read
// as another commit's copy and was dropped (in drive mode its directories
// too), and the job still reported done: head got the folders and none of
// the files. The merge must apply every file or fail the job, never
// report done with part of it.
func TestMergeOfAResubmittedSideNeverAppliesPart(t *testing.T) {
	for _, drive := range []bool{false, true} {
		// del: the side also deletes a file. A drive side with a deletion was
		// not judged at all, and merged done with only the deletion.
		for _, del := range []bool{false, true} {
			t.Run(fmt.Sprintf("drive=%v/del=%v", drive, del), func(t *testing.T) {
				r := newMergeRig(t, 0)
				head, side, files := resubmitCase(r, del)
				resub := r.resubmit(side)
				g, err := New(Config{Store: r.st, Helper: r.helper, ScratchDir: t.TempDir(), Logf: t.Logf})
				r.must(err)
				out, err := g.Merge(r.ctx, MergeReq{VolumeID: r.vol, OrgID: r.org, Head: head, NewCommitID: r.commitID(),
					Jobs: []MergeJob{{JobID: "vj_resub", Side: resub, Base: head, KeepBoth: drive}}})
				if err != nil {
					var ae *Error
					if !errors.As(err, &ae) || ae.Code != "merge_job_failed" {
						t.Fatalf("merge failed, but not as the job's failure: %v", err)
					}
					return // failed, not merged in part: the side commit stays whole
				}
				if miss := missingFiles(r, out, files); len(miss) > 0 {
					t.Fatalf("the merge reported done but head lacks %d of the side's %d files (e.g. %s); stats %v",
						len(miss), len(files), miss[0], out.Stats)
				}
			})
		}
	}
}

// A resubmission the control plane names an origin for (ResubmitOf) fails
// unless that origin is among its own commits, whatever else it carries: a
// later commit of the mount among them would let it pass the count check
// with the origin's files all dropped as copies.
func TestMergeOfAResubmissionWithoutItsOriginFails(t *testing.T) {
	for _, drive := range []bool{false, true} {
		t.Run(fmt.Sprintf("drive=%v", drive), func(t *testing.T) {
			r := newMergeRig(t, 0)
			head, side, _ := resubmitCase(r, true)
			resub := r.resubmit(side)
			g, err := New(Config{Store: r.st, Helper: r.helper, ScratchDir: t.TempDir(), Logf: t.Logf})
			r.must(err)
			_, err = g.Merge(r.ctx, MergeReq{VolumeID: r.vol, OrgID: r.org, Head: head, NewCommitID: r.commitID(),
				Jobs: []MergeJob{{JobID: "vj_resub", Side: resub, Base: head, KeepBoth: drive,
					ResubmitOf: side.CommitID, OwnCommits: []string{r.commitID()}}}})
			var ae *Error
			if err == nil || !errors.As(err, &ae) || ae.Code != "merge_job_failed" || ae.Extra["reason"] != "no_own_versions" {
				t.Fatalf("a resubmission without its origin merged (or failed otherwise): %v", err)
			}
		})
	}
}

// Named its original (ownCommits, from the control plane), the resubmitted
// side merges whole: every file lands, with the version the original wrote.
func TestMergeOfAResubmittedSideAppliesEveryFile(t *testing.T) {
	for _, drive := range []bool{false, true} {
		t.Run(fmt.Sprintf("drive=%v", drive), func(t *testing.T) {
			r := newMergeRig(t, 0)
			head, side, files := resubmitCase(r)
			resub := r.resubmit(side)
			g, err := New(Config{Store: r.st, Helper: r.helper, ScratchDir: t.TempDir(), Logf: t.Logf})
			r.must(err)
			out, err := g.Merge(r.ctx, MergeReq{VolumeID: r.vol, OrgID: r.org, Head: head, NewCommitID: r.commitID(),
				Jobs: []MergeJob{{JobID: "vj_resub", Side: resub, Base: head, KeepBoth: drive, OwnCommits: []string{side.CommitID}, ResubmitOf: side.CommitID}}})
			r.must(err)
			if miss := missingFiles(r, out, files); len(miss) > 0 {
				t.Fatalf("head lacks %d of the side's %d files (e.g. %s)", len(miss), len(files), miss[0])
			}
			tree := headTree(r, out)
			v := volimg.VidString(volimg.VidOf(side.CommitID))
			for p := range files {
				if !strings.Contains(lineOf(tree, p), "vid="+v) {
					t.Fatalf("%s is not the original's version: %s", p, lineOf(tree, p))
				}
			}
			if n := out.Jobs[0].ForeignSkipped; n != 0 {
				t.Fatalf("%d of the side's writes skipped as copies", n)
			}
		})
	}
}

// A side commit whose apply copies up more blocks than the gateway's scratch
// budget merges anyway: past the budget the copied-up blocks are stored
// early. Its inputs never change, so failing it failed every retry, and the
// mount's resubmission of the same image failed the same way.
func TestMergeOfASideOverTheScratchBudget(t *testing.T) {
	r := newMergeRig(t, 0)
	head := r.genesis(128<<20, func(fs *volimg.Volfs, img *volimg.Layered) {
		_, err := fs.Mkdir("ws", volimg.Attrs{Mode: 0o755})
		r.must(err)
	})
	files := map[string][]byte{}
	side := r.side(head, func(fs *volimg.Volfs, img *volimg.Layered) {
		for d := 0; d < 6; d++ {
			dir := fmt.Sprintf("ws/pkg-%02d", d)
			_, err := fs.Mkdir(dir, volimg.Attrs{Mode: 0o755})
			r.must(err)
			for i := 0; i < 150; i++ {
				p := fmt.Sprintf("%s/f%04d", dir, i)
				files[p] = benchBytes(d*10000+i, 20000+(i%13)*3000)
				writeBench(r, fs, img, p, files[p])
			}
		}
	})
	g, err := New(Config{Store: r.st, Helper: r.helper, ScratchDir: t.TempDir(), Logf: t.Logf, ScratchLimit: 4 * volimg.BlockSize})
	r.must(err)
	out, err := g.Merge(r.ctx, MergeReq{VolumeID: r.vol, OrgID: r.org, Head: head, NewCommitID: r.commitID(),
		Jobs: []MergeJob{{JobID: "vj_big", Side: side, Base: head}}})
	if err != nil {
		t.Fatalf("a side over the scratch budget did not merge: %v", err)
	}
	if miss := missingFiles(r, out, files); len(miss) > 0 {
		t.Fatalf("head lacks %d of the side's %d files (e.g. %s)", len(miss), len(files), miss[0])
	}
	t.Logf("stats %v", out.Stats)
}
