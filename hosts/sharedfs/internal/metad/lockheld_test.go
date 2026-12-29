package metad

import (
	"bytes"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A publish that names the lock its bytes were written under applies while
// the lock's lease runs, whatever others published meanwhile. After it, only
// if no other client has a lock on the file and none has changed it. One that
// names no lock (an older client, bytes written without one) applies as ever.
func TestPublishUnderALockThatIsGone(t *testing.T) {
	const ttl = time.Second
	for _, kind := range []string{"inline", "chunks", "merge"} {
		t.Run(kind, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, func(c *Config) { c.LeaseTTL = ttl })
			a, b := e.dial("lv", "A", false, ""), e.dial("lv", "B", false, "")
			for _, c := range []struct {
				name    string
				expired bool // A's lock lease has run out
				back    bool // and A has a lock on another file again: a new lease
				locks   string
				changed bool
				cut     bool // truncated by the other client
				theirs  bool // the version A wrote over is the other client's
				behind  bool // A counts a version less (it had a directory lease)
				named   bool
				gone    bool // the client knows that its lock is gone
				ok      bool
			}{
				{name: "held", named: true, ok: true},
				{name: "held, another range changed", changed: true, named: true, ok: true},
				{name: "released, another client changed it", gone: true, changed: true, named: true},
				{name: "released, nobody changed it", gone: true, named: true, ok: true},
				{name: "expired, nobody changed it", expired: true, named: true, ok: true},
				{name: "expired, nobody changed it, the version before is another's", expired: true, theirs: true, named: true, ok: true},
				{name: "expired, nobody changed it, counted wrong", expired: true, behind: true, named: true, ok: true},
				{name: "expired, cut by another", expired: true, cut: true, named: true},
				{name: "expired, changed", expired: true, changed: true, named: true},
				{name: "expired, changed, a new lease", expired: true, back: true, changed: true, named: true},
				{name: "expired, locked by another", expired: true, locks: "w", named: true},
				{name: "expired, locked for reading by another", expired: true, locks: "r", named: true},
				{name: "expired, changed, no lock named", expired: true, changed: true, ok: true},
			} {
				name := kind + c.name
				f := a.ok(create(root, name)).Inode.Ino
				size := int64(wire2.InlineMax) + 100
				if kind == "inline" {
					size = 100
				}
				data := func(ch string) []byte { return bytes.Repeat([]byte(ch), int(size)) }
				pub := func(ch string) wire2.Req {
					q := wire2.Req{Op: wire2.OPublish, Ino: f, Size: size, Mtime: 1}
					switch kind {
					case "inline":
						q.Data = data(ch)
					case "chunks":
						q.Chunks = []string{e.stored(data(ch))}
					case "merge":
						q.Merge, q.Patch, q.Data = true, []wire2.PatchEnt{{I: 0, M: true, R: []int64{0, size}}}, data(ch)
					}
					return q
				}
				first := pub(".")
				first.Merge, first.Patch, first.Data, first.Chunks = false, nil, nil, []string{e.stored(data("."))}
				if kind == "inline" {
					first = pub(".")
				}
				writer := a
				if c.theirs {
					writer = b
				}
				ver := writer.ok(first).Inode.Ver
				g := a.doL(lockReq(f, wire2.LockPosix, "w", 0, 10, 1, false))
				if g.Errno != 0 {
					t.Fatalf("%s: lock: %+v", c.name, g.Resp)
				}
				if c.expired {
					time.Sleep(ttl + 100*time.Millisecond)
				}
				if c.back {
					o := a.ok(create(root, name+"other")).Inode.Ino
					if r := a.doL(lockReq(o, wire2.LockPosix, "w", 0, 10, 1, false)); r.Errno != 0 || r.LockGen == g.LockGen {
						t.Fatalf("%s: a new lease: %+v", c.name, r)
					}
				}
				if c.locks != "" {
					if r := b.doL(lockReq(f, wire2.LockPosix, c.locks, 0, 10, 1, false)); r.Errno != 0 {
						t.Fatalf("%s: the other client's lock: %+v", c.name, r.Resp)
					}
				}
				now := ver
				if c.changed {
					now = b.ok(pub("B")).Inode.Ver
				}
				if c.cut {
					now = b.ok(wire2.Req{Op: wire2.OSetattr, Ino: f, Set: wire2.SetSize, Size: size / 2}).Inode.Ver
				}
				q := pub("A")
				if c.named {
					q.HeldVer, q.HeldGen = ver, g.LockGen
				}
				if c.behind {
					q.HeldVer--
				}
				if c.gone {
					q.HeldGen = 0
				}
				r := a.do(q)
				if c.ok && (r.Errno != 0 || r.Inode.Ver != now+1) {
					t.Errorf("%s: errno %d %s, want it applied", c.name, r.Errno, r.Detail)
				}
				if !c.ok && (r.Errno != wire2.ENOLCK || r.Inode == nil || r.Inode.Ver != now) {
					t.Errorf("%s: errno %d %s %+v, want ENOLCK with version %d", c.name, r.Errno, r.Detail, r.Inode, now)
				}
				if v := a.ok(wire2.Req{Op: wire2.OGetattr, Ino: f}).Inode.Ver; !c.ok && v != now {
					t.Errorf("%s: refused, and the file went from version %d to %d", c.name, now, v)
				}
			}
		})
	}
}
