package metad

import (
	"bytes"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A publish that names the lock its bytes were written under applies while
// the lock's lease runs, whatever others published meanwhile. After it, only
// if no other client has a lock on the file and none has changed it. One that
// names no lock (an older client, bytes written without one) applies as ever, and
// one of them that comes late does not hide what others changed before it. Nor does
// the cleanup of the history: who wrote a version that is gone from it, nobody knows.
func TestPublishUnderALockThatIsGone(t *testing.T) {
	const ttl = time.Second
	for _, kind := range []string{"inline", "chunks", "merge", "inline, no history", "chunks, no history", "merge, no history"} {
		t.Run(kind, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, func(c *Config) { c.LeaseTTL = ttl })
			kind, noHist := strings.CutSuffix(kind, ", no history")
			if _, _, err := e.s.volumeOpt("lv", true, noHist); err != nil {
				t.Fatal(err)
			}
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
				gone    bool   // the client knows that its lock is gone
				late    string // then an earlier request of A arrives, which names no lock
				kept    bool   // a snapshot keeps the version A wrote over
				cleaned string // the history goes: up to before the last change, or all of it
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
				{name: "expired, changed, a late save", expired: true, changed: true, late: "save", named: true},
				{name: "expired, changed, a late append", expired: true, changed: true, late: "append", named: true},
				{name: "expired, changed, a late cut", expired: true, changed: true, late: "cut", named: true},
				{name: "expired, changed twice, two late saves", expired: true, changed: true, late: "save change save", named: true},
				{name: "expired, changed, many late saves", expired: true, changed: true, late: strings.Repeat("save ", 40), named: true},
				{name: "expired, nobody changed it, many late saves", expired: true, theirs: true, late: strings.Repeat("save ", 40), named: true, ok: true},
				{name: "expired, nobody changed it, a late save", expired: true, late: "save", named: true, ok: true},
				{name: "expired, nobody changed it, a late append", expired: true, late: "append", named: true, ok: true},
				{name: "expired, nobody changed it, late saves, the version before is another's", expired: true, theirs: true, late: "save append save", named: true, ok: true},
				{name: "expired, changed, a late save, cleaned", expired: true, changed: true, late: "save", cleaned: "all", named: true},
				{name: "expired, changed, a late append, cleaned", expired: true, changed: true, late: "append", cleaned: "all", named: true},
				{name: "expired, changed, a late append, cleaned but for a snapshot", expired: true, changed: true, kept: true, late: "append", cleaned: "all", named: true},
				{name: "expired, changed, two late saves, cleaned up to the last", expired: true, changed: true, late: "save save", cleaned: "before the last", named: true},
				{name: "expired, nobody changed it, two late saves, cleaned", expired: true, late: "save save", cleaned: "all", named: true},
				{name: "expired, nobody changed it, cleaned", expired: true, theirs: true, cleaned: "all", named: true, ok: true},
				{name: "expired, nobody changed it, a late append, cleaned", expired: true, theirs: true, late: "append", cleaned: "all", named: true, ok: true},
			} {
				if noHist && c.cleaned != "" {
					continue
				}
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
				if c.kept {
					k, err := volKeys(e.kv, e.prefix, "lv", false)
					if err != nil {
						t.Fatal(err)
					}
					at := volHead(t, e, "lv")
					if _, _, _, err := e.kv.Update(func(tx Tx) (any, error) { tx.Set(k.snap(name), at); return nil, nil }); err != nil {
						t.Fatal(err)
					}
				}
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
				var before []byte
				for _, what := range strings.Fields(c.late) {
					before = volHead(t, e, "lv")
					switch what {
					case "save":
						now = a.ok(pub("a")).Inode.Ver
					case "append":
						now = a.ok(wire2.Req{Op: wire2.OAppend, Ino: f, Size: 4, Data: []byte("tail")}).Inode.Ver
					case "cut":
						now = a.ok(wire2.Req{Op: wire2.OSetattr, Ino: f, Set: wire2.SetSize, Size: size - 10}).Inode.Ver
					case "change":
						now = b.ok(pub("B")).Inode.Ver
					}
				}
				if c.cleaned != "" {
					if c.cleaned == "all" {
						before = volHead(t, e, "lv")
					}
					if st, err := GC(e.kv, e.prefix, "lv", before, false); err != nil || st.Deleted+st.Collapsed == 0 {
						t.Fatalf("%s: cleaned %+v, %v", c.name, st, err)
					}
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

// A client writes a file under a lock that is gone by then. Before that arrive another
// client's change, and two requests it sent earlier itself, which name no lock. The
// history is cleaned twice, and a snapshot keeps what is there at the time, in every
// order. Its save is refused whenever the other one has changed the file. If not, it
// is refused only where the history does not say so any more.
func TestPublishUnderALockThatIsGoneInEveryOrder(t *testing.T) {
	var orders [][]string
	var order func(done, left []string)
	order = func(done, left []string) {
		if len(left) == 0 {
			orders = append(orders, done)
		}
		for i, s := range left {
			if !slices.Contains(left[:i], s) {
				order(append(slices.Clone(done), s), slices.Delete(slices.Clone(left), i, i+1))
			}
		}
	}
	order(nil, []string{"change", "save", "append", "clean", "clean", "keep"})
	order(nil, []string{"save", "append", "clean", "clean", "keep"})
	order(nil, []string{"save", "append", "keep"})
	for _, kind := range []string{"inline", "chunks", "merge"} {
		t.Run(kind, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t, nil)
			a, b := e.dial("lv", "A", false, ""), e.dial("lv", "B", false, "")
			k, err := volKeys(e.kv, e.prefix, "lv", false)
			if err != nil {
				t.Fatal(err)
			}
			for n, order := range orders {
				f := a.ok(create(root, fmt.Sprint(n))).Inode.Ino
				size := int64(100)
				if kind != "inline" {
					size = wire2.InlineMax + 100
				}
				pub := func(ch string, late bool) wire2.Req {
					q := wire2.Req{Op: wire2.OPublish, Ino: f, Size: size, Mtime: 1}
					switch data := bytes.Repeat([]byte(ch), int(size)); {
					case kind == "inline":
						q.Data = data
					case kind == "merge" && late:
						q.Merge, q.Patch, q.Data = true, []wire2.PatchEnt{{I: 0, M: true, R: []int64{0, size}}}, data
					default:
						q.Chunks = []string{e.stored(data)}
					}
					return q
				}
				ver := a.ok(pub(".", false)).Inode.Ver
				changed, cleaned := false, false
				for _, s := range order {
					switch s {
					case "change":
						b.ok(pub("B", false))
						changed = true
					case "save":
						a.ok(pub("a", false))
					case "append":
						a.ok(wire2.Req{Op: wire2.OAppend, Ino: f, Size: 4, Data: []byte("tail")})
					case "clean":
						if _, err := GC(e.kv, e.prefix, "lv", volHead(t, e, "lv"), false); err != nil {
							t.Fatal(err)
						}
						cleaned = true
					case "keep":
						at := volHead(t, e, "lv")
						if _, _, _, err := e.kv.Update(func(tx Tx) (any, error) { tx.Set(k.snap(fmt.Sprint(n)), at); return nil, nil }); err != nil {
							t.Fatal(err)
						}
					}
				}
				q := pub("A", true)
				q.HeldVer = ver
				if r := a.do(q); changed && r.Errno != wire2.ENOLCK || !changed && !cleaned && r.Errno != 0 || r.Errno != 0 && r.Errno != wire2.ENOLCK {
					t.Errorf("%v: errno %d %s", order, r.Errno, r.Detail)
				}
			}
		})
	}
}

// Appends of two clients are one version in the history. To neither of them is
// it its own.
func TestPublishAfterAGroupOfAppendsOfTwoClients(t *testing.T) {
	for _, by := range []string{"A B", "B A", "A A", "A B, no history", "A A, no history", "A B, in a fork", "A A, in a fork"} {
		t.Run(by, func(t *testing.T) {
			by, where, _ := strings.Cut(by, ", ")
			e := newEnv(t, nil)
			if _, _, err := e.s.volumeOpt("lv", true, where == "no history"); err != nil {
				t.Fatal(err)
			}
			a, vol := e.dial("lv", "A", false, ""), "lv"
			f := a.ok(create(root, "f")).Inode.Ino
			pub := wire2.Req{Op: wire2.OPublish, Ino: f, Size: 3, Data: []byte("...")}
			ver := a.ok(pub).Inode.Ver
			if where == "in a fork" {
				vol = "lf"
				a.fork(vol, "")
				a = e.dial(vol, "A", false, "")
			}
			v, _, err := e.s.volume(vol, false)
			if err != nil {
				t.Fatal(err)
			}
			var ops []*hotOp
			for i, cid := range strings.Fields(by) {
				r := wire2.Req{Op: wire2.OAppend, ID: uint64(1000 + i), Ino: f, Size: 4, Data: []byte(cid + "..\n")}
				ops = append(ops, &hotOp{cid: cid, ep: "e1", req: &r, opKey: v.k.op(cid, "e1", r.ID), done: make(chan struct{})})
			}
			v.runHot('a', ops)
			for _, o := range ops {
				if o.resp == nil || o.resp.Errno != 0 || o.resp.Inode.Ver != ver+2 {
					t.Fatalf("append: %+v", o.resp)
				}
			}
			want := 0
			if by != "A A" {
				want = wire2.ENOLCK
			}
			late := wire2.Req{Op: wire2.OAppend, Ino: f, Size: 4, Data: []byte("A..\n")}
			for _, arrived := range []bool{false, true} {
				if arrived {
					a.ok(late)
				}
				pub.HeldVer = ver
				if r := a.do(pub); r.Errno != want {
					t.Errorf("a save over version %d, an append of its own after the group %v: errno %d %s, want %d", ver, arrived, r.Errno, r.Detail, want)
				}
			}
		})
	}
}
