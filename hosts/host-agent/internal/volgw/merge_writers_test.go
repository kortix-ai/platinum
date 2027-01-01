package volgw

import (
	"fmt"
	"regexp"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// N mounts of a drive each replace one file with their own bytes, all from
// the same head, and the gateway merges their commits: as one batch, and
// one merge per commit over the head the last one made. Every writer's
// bytes must be in the merged head exactly once, by content hash, under
// the file's name or one uniquely named conflict copy, and the merge must
// report each copy once. Before, a path kept at most 3 copies: from the
// fifth writer on a version was dropped with no copy.
func TestDriveConcurrentWritersOfOneFileKeepEveryVersion(t *testing.T) {
	copyName := regexp.MustCompile(`^shared/contested \(conflict [^()]*\)\.txt$`)
	for _, n := range []int{2, 5, 8, 24} {
		t.Run(fmt.Sprintf("writers=%d", n), func(t *testing.T) {
			r := newMergeRig(t, 0)
			head := r.genesis(64<<20, func(fs *volimg.Volfs, img *volimg.Layered) {
				_, err := fs.Mkdir("shared", volimg.Attrs{Mode: 0o755})
				r.must(err)
				writeBench(r, fs, img, "shared/contested.txt", []byte("base\n"))
			})
			var jobs []MergeJob
			want := map[string]int{} // content sum -> writer
			for i := 0; i < n; i++ {
				data := []byte(fmt.Sprintf("writer %d of %d\n%s", i, n, benchBytes(i+1, 64)))
				want[sumOf(data)] = i
				side := r.side(head, func(fs *volimg.Volfs, img *volimg.Layered) {
					writeBench(r, fs, img, "shared/contested.txt", data)
				})
				jobs = append(jobs, driveJob(fmt.Sprintf("j%02d", i), fmt.Sprintf("m%02d", i), side, head, false))
			}
			g, err := New(Config{Store: r.st, Helper: r.helper, ScratchDir: t.TempDir(), Logf: t.Logf})
			r.must(err)
			t.Cleanup(g.WaitAudits)
			batch, err := g.Merge(r.ctx, MergeReq{VolumeID: r.vol, OrgID: r.org, Head: head, NewCommitID: r.commitID(), Jobs: jobs})
			r.must(err)
			cur := head
			var seq []*MergeComplete
			for _, j := range jobs {
				out, err := g.Merge(r.ctx, MergeReq{VolumeID: r.vol, OrgID: r.org, Head: cur, NewCommitID: r.commitID(), Jobs: []MergeJob{j}})
				r.must(err)
				seq = append(seq, out)
				cur = volimg.CommitRef{CommitID: out.CommitID, ImageSha: out.ImageSha, IndexSha: out.IndexSha, SizeBytes: out.SizeBytes}
			}
			for _, run := range []struct {
				name string
				outs []*MergeComplete
			}{{"one batch", []*MergeComplete{batch}}, {"one merge per commit", seq}} {
				tree := headTree(r, run.outs[len(run.outs)-1])
				found := map[string][]string{}
				for _, l := range strings.Split(tree, "\n") {
					i := strings.Index(l, " t=")
					if i < 0 || !strings.HasPrefix(l, "shared/") || !strings.Contains(l, " sum=") {
						continue
					}
					p, rest := l[:i], l[i:]
					if p != "shared/contested.txt" && !copyName.MatchString(p) {
						t.Errorf("%s: unexpected file %q", run.name, p)
					}
					s := rest[strings.Index(rest, "sum="):]
					found[s] = append(found[s], p)
				}
				for s, w := range want {
					if len(found[s]) != 1 {
						t.Errorf("%s: writer %d's bytes are at %v, want exactly one path", run.name, w, found[s])
					}
				}
				copies := map[string]int{}
				for _, out := range run.outs {
					for _, j := range out.Jobs {
						if j.SkippedCount > 0 {
							t.Errorf("%s: job %s skipped %v", run.name, j.JobID, j.Skipped)
						}
						for _, o := range j.Overwritten {
							if o.Reason == volimg.ReasonConflictCopy {
								copies[o.Path]++
							}
						}
					}
				}
				if len(copies) != n-1 {
					t.Errorf("%s: %d conflict copies reported, want %d: %v\n%s", run.name, len(copies), n-1, copies, tree)
				}
				for p, c := range copies {
					if c != 1 {
						t.Errorf("%s: copy %s reported %d times", run.name, p, c)
					}
				}
			}
		})
	}
}
