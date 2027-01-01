package metad

import (
	"fmt"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A rename's IfDest is checked in its own transaction: the target must
// exist ("*") or be that inode at that version, else ESTALE, nothing done.
func TestRenameIfDest(t *testing.T) {
	e := newEnv(t, nil)
	c := e.dial("v", "A", false, "")
	f := c.ok(create(root, "f")).Inode
	c.ok(create(root, "t1"))
	rn := func(src, ifd string) int {
		return c.do(wire2.Req{Op: wire2.ORename, Parent: root, Name: src, Parent2: root, Name2: "f", IfDest: ifd}).Errno
	}
	miss := func(src string) int {
		return c.do(wire2.Req{Op: wire2.ORename, Parent: root, Name: src, Parent2: root, Name2: "nope", IfDest: "*"}).Errno
	}
	if got := miss("t1"); got != wire2.ESTALE {
		t.Fatalf("IfDest * on a missing target: errno %d", got)
	}
	if c.look(root, "nope") != nil || c.look(root, "t1") == nil {
		t.Fatal("a refused rename moved the file")
	}
	stale := fmt.Sprintf("%d.%d", f.Ino, f.Ver+1)
	if got := rn("t1", stale); got != wire2.ESTALE {
		t.Fatalf("IfDest of another version: errno %d", got)
	}
	if got := rn("t1", fmt.Sprintf("%d.%d", f.Ino, f.Ver)); got != 0 {
		t.Fatalf("IfDest of the current version: errno %d", got)
	}
	// the target is now t1's inode: f's fingerprint is stale
	c.ok(create(root, "t2"))
	if got := rn("t2", fmt.Sprintf("%d.%d", f.Ino, f.Ver)); got != wire2.ESTALE {
		t.Fatalf("IfDest of the replaced inode: errno %d", got)
	}
	if got := rn("t2", "*"); got != 0 {
		t.Fatalf("IfDest * on an existing target: errno %d", got)
	}
}
