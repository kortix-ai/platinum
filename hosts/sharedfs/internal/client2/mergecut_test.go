package client2

import (
	"bytes"
	"testing"
)

// Bytes written here and not saved yet, and another mount cuts the file: the
// save brings the bytes, and the file ends where they end, or where the cut
// left it. It used to end where their 1 MiB piece ends, with zeros behind
// them, as if a part of the cut had not been.
func TestSaveKeepsAnotherMountsCut(t *testing.T) {
	for _, tc := range []struct {
		name          string
		off, len, cut int64
		want          int64
	}{
		{"inside a piece", cs - 700, 200, 50, cs - 500},
		{"a whole piece and a part", cs, cs + 10, 50, 2*cs + 10},
		{"below the cut", 100, 200, cs + 5, cs + 5},
		{"in the last piece", 2*cs + 10, 20, cs + 5, 2*cs + 30},
		{"past the end", 5 * cs, 20, 50, 5*cs + 20},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a, b, mk := realPair(t, nil)
			ino := create(t, a, "f")
			base := rnd(2*int(cs) + 5000)
			writeAll(t, a, ino, 0, base)
			waitFor(t, func() bool { return bytes.Equal(readAll(t, b, "f"), base) })
			fb, _ := b.file(ino)
			ours := rnd(int(tc.len))
			if _, err := fb.write(ours, tc.off); err != nil {
				t.Fatal(err)
			}
			fa, _ := a.file(ino)
			if err := fa.truncate(tc.cut); err != nil {
				t.Fatal(err)
			}
			if errno := fa.publish(); errno != 0 {
				t.Fatal(errno)
			}
			if errno := fb.publish(); errno != 0 {
				t.Fatal(errno)
			}
			want := make([]byte, tc.want)
			copy(want, base[:tc.cut])
			copy(want[tc.off:], ours)
			for _, c := range []*Client{mk("c"), a, b} {
				waitFor(t, func() bool { return len(readAll(t, c, "f")) == len(want) })
				if !bytes.Equal(readAll(t, c, "f"), want) {
					t.Fatalf("%s reads other bytes than were saved", c.cfg.ID)
				}
			}
		})
	}
}
