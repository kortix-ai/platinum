package volgw

import (
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// One commit writes two files, or two databases that each have a -wal, of the
// same size at the same time. Their names are so long that they are one when
// cut to the length of a conflict copy's. Only the bytes say that they are two
// versions: each has a copy after the merge, whether they are head's or the
// job's, and no second one when the commit is sent again.
func TestDriveVersionsOfOneSizeAndTimeEachHaveACopy(t *testing.T) {
	name := "a/" + strings.Repeat("n", 235)
	for _, parts := range [][]string{{".txt"}, {".db", ".db-wal"}} {
		for _, olderFirst := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s/older_first=%v", parts[0], olderFirst), func(t *testing.T) {
				r := newMergeRig(t, 0)
				r.tick = time.Second
				start := time.Unix(1_700_000_000, 0)
				content := func(who, file, part int) []byte { return benchBytes(100*who+10*file+part+1, 3000) }
				write := func(who int) func(fs *volimg.Volfs, img *volimg.Layered) {
					return func(fs *volimg.Volfs, img *volimg.Layered) {
						for f := 1; f <= 2; f++ {
							for i, part := range parts {
								p := fmt.Sprint(name, f, part)
								if who > 0 {
									r.must(fs.Remove(p, false))
								}
								_, err := volimg.WriteFile(fs, img, p, volimg.Attrs{Mode: 0o644, MtimeNs: start.Add(time.Duration(who) * time.Millisecond).UnixNano()}, &volimg.BytesFile{Data: content(who, f, i)}, nil)
								r.must(err)
							}
						}
					}
				}
				base := r.genesis(64<<20, func(fs *volimg.Volfs, img *volimg.Layered) {
					_, err := fs.Mkdir("a", volimg.Attrs{Mode: 0o755})
					r.must(err)
					write(0)(fs, img)
				})
				vid := volimg.VidOf(base.CommitID)
				start = time.UnixMilli(int64(vid[0])<<40 | int64(vid[1])<<32 | int64(vid[2])<<24 | int64(vid[3])<<16 | int64(vid[4])<<8 | int64(vid[5]))
				older, newer := r.side(base, write(1)), r.side(base, write(2))
				jobs := []MergeJob{driveJob("newer", "m2", newer, base, false), driveJob("older", "m1", older, base, false)}
				if olderFirst {
					slices.Reverse(jobs)
				}
				again := driveJob("older sent again", "m1", r.resubmit(older), base, false)
				again.OwnCommits = []string{older.CommitID}

				g, err := New(Config{Store: r.st, Helper: r.helper, ScratchDir: t.TempDir(), Logf: t.Logf, IndexCheckEvery: 1})
				r.must(err)
				head := base
				for n, job := range append(jobs, again) {
					out, err := g.Merge(r.ctx, MergeReq{VolumeID: r.vol, OrgID: r.org, Head: head, NewCommitID: r.commitID(), Jobs: []MergeJob{job}})
					r.must(err)
					head = volimg.CommitRef{CommitID: out.CommitID, ImageSha: out.ImageSha, IndexSha: out.IndexSha, SizeBytes: out.SizeBytes}
					if n == 0 {
						continue
					}
					var got, want []string
					tree := headTree(r, out)
					for _, l := range strings.Split(tree, "\n") {
						if i := strings.LastIndex(l, "sum="); i >= 0 {
							got = append(got, l[i:])
						}
					}
					for who := 1; who <= 2; who++ {
						for f := 1; f <= 2; f++ {
							for i := range parts {
								want = append(want, sumOf(content(who, f, i)))
							}
						}
					}
					slices.Sort(got)
					if slices.Sort(want); !slices.Equal(got, want) {
						t.Fatalf("after the job %q: want each version once:\n%s", job.JobID, tree)
					}
				}
			})
		}
	}
}
