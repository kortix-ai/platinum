package metad

import (
	"bytes"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// ahead does the first part of merge publish q, as DoAt does: its look at the file
// before the transaction (premerge). What is returned does the rest, so a test has
// others save in between.
func ahead(t *testing.T, e *tenv, q wire2.Req) func() *wire2.Resp {
	t.Helper()
	v, _, err := e.s.volume("mv", false)
	if err != nil {
		t.Fatal(err)
	}
	mm, release := v.premerge("ahead", "", &q)
	v.merges.Store(&q, mm)
	return func() *wire2.Resp {
		t.Helper()
		defer func() { v.merges.Delete(&q); release() }()
		r, _ := v.do("ahead", "", nil, &q)
		if r.Errno != 0 {
			t.Fatalf("errno %d %s", r.Errno, r.Detail)
		}
		return r
	}
}

// A file whose bytes are in the inode (up to 64 of them) is replaced between a merge publish's look at
// it and its commit: the ranges go over what is there then, not over what was.
func TestMergePublishAfterASmallFileWasReplaced(t *testing.T) {
	for _, c := range []struct {
		name      string
		was, then int
		off       int64
	}{
		{"by one that is as long", 60, 60, 10},
		{"by another one, before a write behind both", 60, 50, 5000},
		{"by an empty one", 60, 0, 5000},
		{"an empty one", 0, 60, 5000},
	} {
		t.Run(c.name, func(t *testing.T) {
			e := newEnv(t, nil)
			a := e.dial("mv", "a", false, "")
			ino := a.ok(create(root, "f")).Inode.Ino
			save := func(b []byte) {
				a.ok(wire2.Req{Op: wire2.OPublish, Ino: ino, Size: int64(len(b)), Mtime: 1, Data: b})
			}
			save(randChunk(c.was))
			p := randChunk(40)
			end := c.off + int64(len(p))
			commit := ahead(t, e, wire2.Req{ID: 1 << 30, Op: wire2.OPublish, Ino: ino, Mtime: 1, Merge: true, Size: end,
				Patch: []wire2.PatchEnt{{M: true, R: []int64{c.off, end}}}, Data: p})
			want := randChunk(c.then)
			save(want)
			commit()
			want = append(want, make([]byte, max(0, int(end)-len(want)))...)
			copy(want[c.off:], p)
			if _, got := fileBytes(t, e, a, ino); !bytes.Equal(got, want) {
				t.Errorf("the file has %d bytes, want %d others: the save in between is undone", len(got), len(want))
			}
		})
	}
}
