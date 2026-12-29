package client2

import (
	"bytes"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// This mount is on a version that another one had a part in, but does not know
// yet which pieces changed. A piece it kept from before may be the old one: a
// write into it must not bring the old bytes back.
func TestOldPieceIsNotSavedAgain(t *testing.T) {
	for _, tc := range []struct {
		name string
		// to brings fa, whose file is on an older version than in, onto a newer one
		to   func(t *testing.T, fa *fileData, in *wire2.Inode, want []byte)
		then string
	}{
		{"the list did not come, then an append", func(t *testing.T, fa *fileData, in *wire2.Inode, want []byte) {
			if err := fa.adopt(in); err != nil {
				t.Fatal(err)
			}
		}, "append"},
		{"one of two pieces saved, then a write and a truncate", func(t *testing.T, fa *fileData, in *wire2.Inode, want []byte) {
			for i := range 2 {
				p := rnd(50)
				copy(want[i*int(cs)+9:], p)
				if _, err := fa.writeLocked(p, int64(i)*cs+9); err != nil {
					t.Fatal(err)
				}
			}
			if errno := fa.mergeOnce([]int{0}, true); errno != 0 {
				t.Fatal(errno)
			}
			if !fa.isDirty() || fa.ver <= in.Ver {
				t.Fatalf("on version %d, dirty %v", fa.ver, fa.dirty)
			}
		}, "write, truncate"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a, b, mk := realPair(t, nil)
			ino := create(t, a, "f")
			want := rnd(3*int(cs) + 5000)
			writeAll(t, a, ino, 0, want)
			waitFor(t, func() bool { return bytes.Equal(readAll(t, b, "f"), want) })
			theirs := rnd(20)
			copy(want[3*cs+100:], theirs)
			fa, _ := a.file(ino)
			fa.mu.Lock() // a does not learn of it by itself
			writeAll(t, b, ino, 3*cs+100, theirs)
			in, errno := b.getattr(ino, true)
			if errno != 0 {
				t.Fatal(errno)
			}
			tc.to(t, fa, in, want)
			fa.mu.Unlock()
			ours := rnd(appendChunkMax + 10)
			switch tc.then {
			case "append":
				want = append(want, ours...)
				if _, err := fa.appendWrite(ours); err != nil {
					t.Fatal(err)
				}
			case "write, truncate":
				copy(want[3*cs:], ours[:30])
				want = want[:len(want)-1]
				if _, err := fa.write(ours[:30], 3*cs); err != nil {
					t.Fatal(err)
				}
				if err := fa.truncate(int64(len(want))); err != nil {
					t.Fatal(err)
				}
			}
			if errno := fa.publish(); errno != 0 {
				t.Fatal(errno)
			}
			if got := readAll(t, mk("c"), "f"); !bytes.Equal(got, want) {
				t.Fatalf("%d bytes, want %d; the other mount's bytes are in the file: %v", len(got), len(want), bytes.Contains(got, theirs))
			}
		})
	}
}
