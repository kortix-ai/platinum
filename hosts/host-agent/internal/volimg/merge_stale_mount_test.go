package volimg

import (
	"context"
	"fmt"
	"reflect"
	"testing"
)

// The 2026-10-25 incident shape, at the gateway's merge: a mount opened at B
// and never pulled; the files API added N files (head H); the mount commits a
// small change. Whatever the mode, and even when the control plane says the
// mount was given H (drive mode's Given), the job's change is Diff(B, M) and
// every file H gained stays: nothing B lacked is ever deleted.
func TestStaleMountCommitKeepsEverythingItNeverSaw(t *testing.T) {
	const n = 1500
	base := spec{".config": "d:B", ".config/a.json": "f:B", "notes.md": "f:B", "src": "d:B", "src/x.ts": "f:B"}
	head := spec{"uploads": "d:U"}
	for p, v := range base {
		head[p] = v
	}
	for i := 0; i < n; i++ {
		if i%2 == 0 {
			head[fmt.Sprintf("src/up%d.ts", i)] = "f:U"
		} else {
			head[fmt.Sprintf("uploads/f%d", i)] = "f:U"
		}
	}
	side := spec{}
	for p, v := range base {
		side[p] = v
	}
	side["notes.md"], side["src/new.ts"] = "f:S", "f:S"

	for _, mode := range []struct {
		name  string
		opts  PlanOpts
		given bool
	}{
		{name: "git", opts: PlanOpts{}},
		{name: "drive", opts: PlanOpts{KeepBoth: true, SideVid: vidOf("S")}},
		{name: "drive, given the new head", opts: PlanOpts{KeepBoth: true, SideVid: vidOf("S")}, given: true},
	} {
		t.Run(mode.name, func(t *testing.T) {
			ctx := context.Background()
			st := NewMemStore()
			h := NewHeadView(buildIndex(t, st, copySpec(head)))
			b := buildIndex(t, st, copySpec(base))
			m := buildIndex(t, st, copySpec(side))
			changes, err := Diff(ctx, b, m)
			if err != nil {
				t.Fatal(err)
			}
			o := mode.opts
			if mode.given {
				o.Given = buildIndex(t, st, copySpec(head))
			}
			plan, err := PlanJobOpts(ctx, h, b, m, changes, "", o)
			if err != nil {
				t.Fatal(err)
			}
			for _, a := range plan.Actions {
				if a.Kind == ActRemove {
					t.Fatalf("the stale mount's job removes %s", a.Path)
				}
			}
			want := copySpec(head)
			want["notes.md"], want["src/new.ts"] = "f:S", "f:S"
			delete(want, "")
			if got := flatten(t, h); !reflect.DeepEqual(got, want) {
				t.Fatalf("head lost files the mount never saw: got %d entries, want %d", len(got), len(want))
			}
		})
	}
}

func copySpec(s spec) spec {
	out := spec{}
	for k, v := range s {
		out[k] = v
	}
	return out
}
