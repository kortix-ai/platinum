package client2

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// The late event of a rename between two directories, and this mount has the lease
// of the second only, where another file has the name since. The old name is still
// known to the kernel, and goes. The new one stands for the newer file.
func TestFUSELateRenameKeepsTheNewerFile(t *testing.T) {
	for name, flags := range map[string]uint32{"over another file": 0, "exchanged": 2} {
		t.Run(name, func(t *testing.T) {
			mnts, cs := fuseClients(t, 2, nil)
			a, b, m := cs[0], cs[1], mnts[1]
			ino := func(dir uint64, name string) uint64 {
				t.Helper()
				in, errno := b.lookup(dir, name)
				if errno != 0 {
					t.Fatalf("%s: %v", name, errno)
				}
				return in.Ino
			}
			d1, d2 := sharedMkdir(t, a, 1, "A"), sharedMkdir(t, a, 1, "B")
			for dir, name := range map[uint64]string{d1: "x", d2: "y"} {
				n, _ := a.allocIno()
				r, errno := a.call(wire2.Req{Op: wire2.OCreate, Parent: dir, Name: name, Mode: 0o644, NewIno: n})
				if errno != 0 || !b.settle(r.Stamp) {
					t.Fatal(errno)
				}
			}
			for _, f := range []string{"A/x", "B/y"} { // the kernel knows both
				if _, err := os.Stat(filepath.Join(m, f)); err != nil {
					t.Fatal(err)
				}
			}
			x := ino(d1, "x")
			b.testHold.Store(true)
			defer b.testHold.Store(false)
			r, errno := a.call(wire2.Req{Op: wire2.ORename, Parent: d1, Name: "x", Parent2: d2, Name2: "y", Flags: flags})
			if errno != 0 {
				t.Fatal(errno)
			}
			b.requestLease(d2, "test")
			waitLease(t, b, d2)
			if err := os.Remove(filepath.Join(m, "B/y")); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(m, "B/y"), []byte("new"), 0o644); err != nil {
				t.Fatal(err)
			}
			if !b.knode(d1).names("x", x) {
				t.Fatal("the old name is gone before the event")
			}
			b.testHold.Store(false)
			if !b.settle(r.Stamp) {
				t.Fatal("the event does not come")
			}
			if b.knode(d1).names("x", x) {
				t.Error("A/x still stands for the file that moved")
			}
			if y := ino(d2, "y"); y == x || !b.knode(d2).names("y", y) {
				t.Errorf("B/y stands for the file that moved there before, not for the newer one (%d, %d)", x, y)
			}
			if got, err := os.ReadFile(filepath.Join(m, "B/y")); err != nil || string(got) != "new" {
				t.Errorf("B/y is %q, %v", got, err)
			}
		})
	}
}
