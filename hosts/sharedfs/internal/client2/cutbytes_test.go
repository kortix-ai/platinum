package client2

import (
	"bytes"
	"io"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// What a truncate cut off must not come back when the file grows again. A write
// into a part of a chunk that was never in this host's cache leaves the rest of
// it to be filled from the saved version later. That one still has the bytes.
func TestCutBytesDoNotComeBack(t *testing.T) {
	a, b, mk := realPair(t, nil)
	r := mk("reader")
	for _, tc := range []struct {
		name string
		to   int64
		up   int64 // then a truncate to this larger size
		save bool  // in between
		off  int64 // then a write there
	}{
		{name: "to 0", off: 8192},
		{name: "to a part of a chunk", to: 100, off: 2*cs + 8192},
		{name: "to a whole chunk", to: cs, off: cs + 8192},
		{name: "to 0, saved", save: true, off: 8192},
		{name: "to 0, then larger", up: 3 * cs, off: cs + 8192},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ino, _ := a.allocIno()
			if _, errno := a.call(wire2.Req{Op: wire2.OCreate, Parent: 1, Name: tc.name, Mode: 0o644, NewIno: ino}); errno != 0 {
				t.Fatal(errno)
			}
			open := func(c *Client) *fileData {
				t.Helper()
				in, errno := c.getattr(ino, true)
				if errno != 0 {
					t.Fatal(errno)
				}
				fd, _ := c.file(ino)
				fd.observe(in)
				return fd
			}
			do := func(_ int, err error) {
				t.Helper()
				if err != nil {
					t.Fatal(err)
				}
			}
			save := func(fd *fileData) {
				t.Helper()
				if errno := fd.publish(); errno != 0 {
					t.Fatal(errno)
				}
			}
			old, more := bytes.Repeat([]byte{7}, int(3*cs)), bytes.Repeat([]byte{9}, 5000)
			fa := open(a)
			do(fa.write(old, 0))
			save(fa)

			fb := open(b)
			do(0, fb.truncate(tc.to))
			if tc.save {
				save(fb)
			}
			if tc.up > 0 {
				do(0, fb.truncate(tc.up))
			}
			do(fb.write(more, tc.off))
			want := make([]byte, max(tc.off+int64(len(more)), tc.up))
			copy(want, old[:tc.to])
			copy(want[tc.off:], more)

			reads := func(who string, fd *fileData) {
				t.Helper()
				got := make([]byte, len(want))
				for n := 0; n < len(got); {
					k, err := fd.read(got[n:min(len(got), n+int(cs))], int64(n))
					if err == nil && k == 0 {
						err = io.ErrUnexpectedEOF
					}
					do(0, err)
					n += k
				}
				for i := range want {
					if got[i] != want[i] {
						t.Fatalf("%s: byte %d is %d, want %d", who, i, got[i], want[i])
					}
				}
			}
			reads("before the save", fb)
			save(fb)
			reads("after the save", fb)
			reads("another mount", open(r))
		})
	}
}
