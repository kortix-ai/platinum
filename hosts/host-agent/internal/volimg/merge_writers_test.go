package volimg

import (
	"context"
	"fmt"
	"regexp"
	"strings"
	"testing"
)

// Drive mode: N mounts each write their own version of one file from the
// same base, and every version survives the merge, under the file's name
// or as exactly one conflict copy, reported once per copy. Merged as one
// batch and as N separate merges (each over the head the last one made, so
// the copies already made are head's): a busy file kept 3 copies and then
// dropped the rest, with no copy and no conflict_copy report.
func TestDriveConcurrentWritersKeepEveryVersion(t *testing.T) {
	copyName := regexp.MustCompile(`^contested \(conflict [^()]*\)\.txt$`)
	for _, n := range []int{2, 5, 8, 24} {
		for _, oneBatch := range []bool{true, false} {
			t.Run(fmt.Sprintf("writers=%d/one_batch=%v", n, oneBatch), func(t *testing.T) {
				ctx := context.Background()
				st := NewMemStore()
				mtime := map[string]string{"0": "1"}
				head := spec{"contested.txt": "f:0@1"}
				h := NewHeadView(buildIndex(t, st, head))
				var copies []Report
				for i := 0; i < n; i++ {
					w := fmt.Sprintf("W%02d", i)
					// Write times out of merge order: the newest is not last.
					at := fmt.Sprint(100 + (i*7)%n)
					mtime[w] = at
					b := buildIndex(t, st, spec{"contested.txt": "f:0@1"})
					m := buildIndex(t, st, spec{"contested.txt": "f:" + w + "@" + at})
					changes, err := Diff(ctx, b, m)
					if err != nil {
						t.Fatal(err)
					}
					plan, err := PlanJobOpts(ctx, h, b, m, changes, "", PlanOpts{SideVid: vidOf(w), KeepBoth: true})
					if err != nil {
						t.Fatal(err)
					}
					for _, r := range plan.Skipped {
						t.Errorf("writer %s: skipped %s %s", w, r.Path, r.Reason)
					}
					for _, r := range plan.Overwritten {
						if r.Reason == ReasonConflictCopy {
							copies = append(copies, r)
						} else {
							t.Errorf("writer %s: %s %s, want only conflict copies", w, r.Path, r.Reason)
						}
					}
					if !oneBatch {
						// The next merge runs over the head this one made.
						next := spec{}
						for p, v := range flatten(t, h) {
							if p != "" {
								next[p] = v + "@" + mtime[strings.TrimPrefix(v, "f:")]
							}
						}
						h = NewHeadView(buildIndex(t, st, next))
					}
				}
				where := map[string][]string{} // version -> paths holding it
				for p, v := range flatten(t, h) {
					if p == "" {
						continue
					}
					if p != "contested.txt" && !copyName.MatchString(p) {
						t.Errorf("unexpected entry %q", p)
					}
					where[strings.TrimPrefix(v, "f:")] = append(where[strings.TrimPrefix(v, "f:")], p)
				}
				for i := 0; i < n; i++ {
					w := fmt.Sprintf("W%02d", i)
					if len(where[w]) != 1 {
						t.Errorf("writer %s's version is at %v, want exactly one path", w, where[w])
					}
				}
				if len(copies) != n-1 {
					t.Errorf("%d conflict_copy reports, want %d (one per copy)", len(copies), n-1)
				}
				seen := map[string]bool{}
				for _, r := range copies {
					if seen[r.Path] {
						t.Errorf("copy %s reported twice", r.Path)
					}
					seen[r.Path] = true
				}
			})
		}
	}
}
