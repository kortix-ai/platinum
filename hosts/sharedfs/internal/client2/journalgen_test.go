package client2

import (
	"bytes"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A mapped journal reset in place: replay sees only the newest fill, and a
// slim amend line keeps the data of the line it amends.
func TestMappedJournalResetAndSlimAmend(t *testing.T) {
	for _, mapped := range []bool{false, true} {
		dir := t.TempDir()
		j, err := openJournal(dir, jheader{Vol: "v", Cid: "c", Ep: "e", Dir: 7, Gen: 1}, mapped)
		if err != nil {
			t.Fatal(err)
		}
		data := bytes.Repeat([]byte("x"), 3000)
		cr := wire2.Req{Op: wire2.OCreate, Parent: 7, Name: "old", NewIno: 100}
		// first fill: lots of lines, then a commit and a reset
		for s := uint64(1); s <= 400; s++ {
			cr.Name = "old"
			if err := j.write(jline{S: s, Op: &cr, D: data}); err != nil {
				t.Fatal(err)
			}
		}
		j.write(jline{C: 400})
		j.reset()
		// second fill: a create with data, then a slim attr amend of it
		cr2 := wire2.Req{Op: wire2.OCreate, Parent: 7, Name: "new", NewIno: 200, Mode: 0o644}
		j.write(jline{S: 401, Op: &cr2, D: []byte("hello")})
		am := cr2
		am.Mode, am.DataLen = 0o600, 5
		j.write(jline{S: 401, Op: &am})
		st, err := readJournal(j.path)
		if err != nil {
			t.Fatal(err)
		}
		if st.hdr == nil {
			t.Fatalf("mapped=%v: no header", mapped)
		}
		if len(st.ops) != 1 {
			t.Fatalf("mapped=%v: %d ops replayed, want 1 (old fill must be ignored)", mapped, len(st.ops))
		}
		op := st.ops[401]
		if op.Name != "new" || op.Mode != 0o600 || string(op.Data) != "hello" || op.DataLen != 0 {
			t.Fatalf("mapped=%v: replayed %+v data=%q", mapped, op, op.Data)
		}
		j.close(true)
	}
}
