package metad

import (
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// readdir-plus says which entries have xattrs (the client answers listxattr
// of the others without a call): kX rows, legacy per-name rows, and a
// fork's view of its parent's rows.
func TestReaddirPlusHasXattrs(t *testing.T) {
	e := newEnv(t, nil)
	p := e.dial("par", "P", false, "")
	d := p.ok(mkdir(root, "d")).Inode.Ino
	ino := map[string]uint64{}
	for _, n := range []string{"plain", "kx", "legacy"} {
		ino[n] = p.ok(create(d, n)).Inode.Ino
	}
	has := func(c *tc) map[string]bool {
		r := c.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OReaddir, Ino: d, Limit: 100}, Plus: true})
		if r.Errno != 0 || len(r.HasXattrs) != len(r.Dirents) {
			t.Fatalf("readdir plus: %+v", r)
		}
		out := map[string]bool{}
		for i, de := range r.Dirents {
			out[de.Name] = r.HasXattrs[i]
		}
		return out
	}
	if h := has(p); h["plain"] || h["kx"] || h["legacy"] {
		t.Fatalf("no xattrs yet: %v", h)
	}
	p.ok(wire2.Req{Op: wire2.OSetxattr, Ino: ino["kx"], Name: "user.a", Data: []byte("1")})
	k := existingKeys(e.kv, e.prefix, "par")
	e.kv.Update(func(tx Tx) (any, error) {
		tx.Set(k.xattr(ino["legacy"], "user.old"), []byte("o"))
		return nil, nil
	})
	if h := has(p); h["plain"] || !h["kx"] || !h["legacy"] {
		t.Fatalf("after sets: %v", h)
	}
	p.fork("kid", "")
	kid := e.dial("kid", "K", false, "")
	if h := has(kid); h["plain"] || !h["kx"] {
		t.Fatalf("fork: %v", h)
	}
	kid.ok(wire2.Req{Op: wire2.ORemovexattr, Ino: ino["kx"], Name: "user.a"})
	if h := has(kid); h["kx"] {
		t.Fatalf("fork after remove: %v", h)
	}
	if h := has(p); !h["kx"] {
		t.Fatalf("parent after the fork's remove: %v", h)
	}
}
