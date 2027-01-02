package volimg

import (
	"context"
	"fmt"
	"testing"
)

// Two mounts wrote the same bytes to a database, each on its own, and a third
// one's version is newer than both. Each of the two has a conflict copy: what
// is done to one of them later is not done to the other's version.
func TestMergeEveryWriterOfADatabaseHasACopyOfItsOwn(t *testing.T) {
	ctx := context.Background()
	base, first, second, newest, later := at(1, "base"), at(3, "first"), at(4, "second"), at(5, "newest"), at(6, "later")
	for _, both := range []bool{false, true} { // the database file is written too, not the -wal alone
		for name, order := range map[string][]string{
			"the newest is merged first": {newest, first, second},
			"the newest is merged next":  {first, newest, second},
			"the newest is merged last":  {first, second, newest},
		} {
			for _, change := range []string{"writes to", "removes"} {
				t.Run(fmt.Sprintf("%s/both=%v/a commit %s one copy", name, both, change), func(t *testing.T) {
					version := func(vid string, mtime int) spec {
						f := fmt.Sprintf("f:%s@%d:%d", vid, mtime, mtime)
						if both {
							return spec{"x.db": f, "x.db-wal": f}
						}
						return spec{"x.db": "f:" + base + "@1:1", "x.db-wal": f}
					}
					st := NewMemStore()
					head := NewHeadView(buildIndex(t, st, version(base, 2)))
					merge := func(vid string, B, M spec) {
						t.Helper()
						b, m := buildIndex(t, st, B), buildIndex(t, st, M)
						changes, err := Diff(ctx, b, m)
						if err != nil {
							t.Fatal(err)
						}
						if _, err := PlanJobOpts(ctx, head, b, m, changes, "", PlanOpts{KeepBoth: true, SideVid: vidOf(vid), BaseVid: vidOf(base),
							SameBytes: func(_ context.Context, a, b FileRef) (bool, error) { return a.E.MtimeNs == b.E.MtimeNs, nil }}); err != nil {
							t.Fatal(err)
						}
					}
					// The databases whose -wal has the bytes that both wrote.
					same := func() (dbs []string) {
						for p := range flatten(t, head) {
							if db, wal := SQLiteSidecar(p); wal {
								if e, _, _ := head.Lookup(ctx, p); e.Size == 70 {
									dbs = append(dbs, db)
								}
							}
						}
						return dbs
					}
					for _, vid := range order {
						mtime := 70
						if vid == newest {
							mtime = 1 << 62
						}
						merge(vid, version(base, 2), version(vid, mtime))
					}
					copies := same()
					B, M := spec{}, spec{}
					for _, p := range []string{copies[0], copies[0] + "-wal"} {
						e, _, _ := head.Lookup(ctx, p)
						B[p] = fmt.Sprintf("f:%s@%d:%d", e.Vid[:], e.MtimeNs, e.Size)
						if change == "writes to" {
							M[p] = "f:" + later + "@80:80"
						}
					}
					merge(later, B, M)
					if left := same(); len(copies) != 2 || len(left) != 1 || left[0] != copies[1] {
						t.Errorf("of the copies %q is left %q", copies, left)
					}
				})
			}
		}
	}
}
