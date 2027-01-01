package main

import (
	"context"
	"sort"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// A read-only view's catch-up that stops part way leaves some paths at the
// version it moved toward, while the view still says it shows the commit
// before. The next catch-up rewrites those paths to head's version too, or
// they stay wrong for good: a file head never had (x) survives every later
// diff, since none of them mentions it.
func TestVolViewChangesUndoAPartialCatchUp(t *testing.T) {
	ctx := context.Background()
	st := volimg.NewMemStore()
	index := func(files map[string]string) *volimg.Index {
		ops := []volimg.EntryOp{{Entry: &volimg.Entry{Path: "", Type: volimg.TypeDir, Mode: 0o40755}}}
		ino := uint64(10)
		for p, vid := range files {
			var v [16]byte
			copy(v[:], vid)
			ino++
			ops = append(ops, volimg.EntryOp{Entry: &volimg.Entry{Path: p, Type: volimg.TypeFile, Mode: 0o100644, Size: 1, Vid: v, Ino: ino}})
		}
		x, err := volimg.WriteIndex(ctx, st, "org", nil, ops)
		if err != nil {
			t.Fatal(err)
		}
		return x
	}
	a := index(map[string]string{"keep": "a", "y": "a"})
	b := index(map[string]string{"keep": "a", "y": "a", "x": "b"}) // the catch-up that stopped created x
	c := index(map[string]string{"keep": "a", "y": "c"})           // head: y changed, no x
	show := func(chs []volimg.Change) string {
		var out []string
		for _, ch := range chs {
			switch {
			case ch.Del:
				out = append(out, "rm "+ch.Path)
			default:
				out = append(out, "put "+ch.Path+"@"+strings.TrimRight(string(ch.M.Vid[:]), "\x00"))
			}
		}
		sort.Strings(out)
		return strings.Join(out, ", ")
	}
	for _, tc := range []struct {
		name   string
		head   *volimg.Index
		toward []*volimg.Index
		want   string
	}{
		{"a later head", c, []*volimg.Index{b}, "put y@c, rm x"},
		{"back to the shown commit", a, []*volimg.Index{b}, "rm x"},
		{"no unfinished catch-up", c, nil, "put y@c"},
	} {
		got, err := volViewChanges(ctx, a, tc.head, tc.toward)
		if err != nil {
			t.Fatal(err)
		}
		if show(got) != tc.want {
			t.Errorf("%s: %s, want %s", tc.name, show(got), tc.want)
		}
	}
}
