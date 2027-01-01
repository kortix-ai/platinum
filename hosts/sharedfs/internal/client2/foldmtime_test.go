package client2

import (
	"fmt"
	"syscall"
	"testing"
	"time"

	"github.com/hanwen/go-fuse/v2/fuse"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// tar extracts a file as create + write + futimens(mtime) + close. The time
// it sets must be the file's mtime after the close, on this mount and on
// another one (the close's publish carried the last write's clock and
// overwrote it), and it rides the close's publish instead of a setattr of
// its own. A write after the utimes moves the mtime again (POSIX), and a
// chmod of the open file still reaches other mounts at once.
func TestUtimesOfFileBeingWrittenSticks(t *testing.T) {
	const X = int64(499162500) * int64(time.Second) // npm's fixed tarball time
	for _, leased := range []bool{false, true} {
		t.Run(fmt.Sprintf("leased=%v", leased), func(t *testing.T) {
			var a, b *Client
			dir := uint64(wire2.RootIno)
			if leased {
				a, b, _ = realPair(t, nil)
				dir = leasedDir(t, a, "L")
			} else {
				a, b = sharedPair(t)
			}
			mk := func(name string) (*node, *handle) {
				in, _, errno := a.createEntry(wire2.OCreate, dir, name, 0o644, 0, 0, true, "", 0)
				if errno != 0 {
					t.Fatalf("create %s: %v", name, errno)
				}
				return openNode(t, a, in.Ino, syscall.O_WRONLY)
			}
			setMtime := func(n *node, h *handle, ns int64) *fuse.AttrOut {
				var sa fuse.SetAttrIn
				sa.Valid = fuse.FATTR_MTIME | fuse.FATTR_FH
				sa.Mtime, sa.Mtimensec = uint64(ns/1e9), uint32(ns%1e9)
				var out fuse.AttrOut
				if errno := n.Setattr(bg, h, &sa, &out); errno != 0 {
					t.Fatalf("setattr mtime: %v", errno)
				}
				return &out
			}
			mtimeAt := func(c *Client, ino uint64) int64 {
				if leased {
					if e := a.LibFsync(dir); e != 0 {
						t.Fatalf("fsync: %v", e)
					}
				}
				r, errno := c.call(wire2.Req{Op: wire2.OGetattr, Ino: ino, CTO: true})
				if errno != 0 {
					t.Fatalf("getattr: %v", errno)
				}
				return r.Inode.Mtime
			}
			closeH := func(h *handle) {
				if errno := h.Flush(bg); errno != 0 {
					t.Fatalf("flush: %v", errno)
				}
				h.Release(bg)
			}

			// write, utimes, close: the utimes' time is the mtime
			n, h := mk("tarred")
			if _, errno := h.Write(bg, []byte("module.exports = 1\n"), 0); errno != 0 {
				t.Fatal(errno)
			}
			folded := a.stats.mtimeFolded.Load()
			out := setMtime(n, h, X)
			if got := int64(out.Mtime)*1e9 + int64(out.Mtimensec); got != X {
				t.Fatalf("fstat after futimens: mtime %d, want %d", got, X)
			}
			if a.stats.mtimeFolded.Load() != folded+1 {
				t.Fatalf("the utimes of a file being written went to metad on its own")
			}
			closeH(h)
			if got := mtimeAt(b, n.ino); got != X {
				t.Fatalf("other mount after close: mtime %d, want %d", got, X)
			}
			var ao fuse.AttrOut
			if errno := n.Getattr(bg, nil, &ao); errno != 0 || int64(ao.Mtime)*1e9+int64(ao.Mtimensec) != X {
				t.Fatalf("this mount after close: mtime %d.%d (%v), want %d", ao.Mtime, ao.Mtimensec, errno, X)
			}

			// write, utimes, write, close: the last write's clock wins
			n2, h2 := mk("rewritten")
			h2.Write(bg, []byte("a"), 0)
			setMtime(n2, h2, X)
			h2.Write(bg, []byte("b"), 1)
			closeH(h2)
			if got := mtimeAt(b, n2.ino); got == X || got < time.Now().Add(-time.Minute).UnixNano() {
				t.Fatalf("a write after the utimes kept the utimes' time: %d", got)
			}

			// a chmod of a file being written is not held for the close
			n3, h3 := mk("chmodded")
			h3.Write(bg, []byte("x"), 0)
			var sa fuse.SetAttrIn
			sa.Valid, sa.Mode = fuse.FATTR_MODE, 0o600
			var o3 fuse.AttrOut
			if errno := n3.Setattr(bg, h3, &sa, &o3); errno != 0 {
				t.Fatal(errno)
			}
			if leased {
				a.LibFsync(dir)
			}
			r, errno := b.call(wire2.Req{Op: wire2.OGetattr, Ino: n3.ino})
			if errno != 0 || r.Inode.Mode&0o777 != 0o600 {
				t.Fatalf("other mount before close: mode %o (%v), want 600", r.Inode.Mode&0o777, errno)
			}
			closeH(h3)

			// no unpublished data (the file was closed): a setattr as before
			n4, h4 := mk("clean")
			folded = a.stats.mtimeFolded.Load()
			setMtime(n4, h4, X)
			if a.stats.mtimeFolded.Load() != folded {
				t.Fatalf("utimes of a file with nothing to publish was held")
			}
			closeH(h4)
			if got := mtimeAt(b, n4.ino); got != X {
				t.Fatalf("utimes of a clean file: mtime %d, want %d", got, X)
			}
		})
	}
}
