package metad

import (
	"fmt"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A request is sent again with its id after its answer was lost. While metad has
// a record of it, that is the answer. Once the records of its time are deleted,
// metad cannot know whether it was applied: it says so, and does nothing.
func TestSentAgainAfterItsRecordIsDeleted(t *testing.T) {
	defer func(r time.Duration, hot bool, n int) { OpRetain, hotOn, sgroupMaxOps = r, hot, n }(OpRetain, hotOn, sgroupMaxOps)
	OpRetain = 0
	const f = "file"
	ops := []struct {
		name string
		req  func(ino, ver uint64) wire2.Req
		then func(b *tc, ino uint64) // another client's work since: a second time would undo it
	}{
		{"append", func(ino, _ uint64) wire2.Req {
			return wire2.Req{Op: wire2.OAppend, Ino: ino, Data: []byte("one;")}
		}, nil},
		{"save over a known version", func(ino, ver uint64) wire2.Req {
			return wire2.Req{Op: wire2.OPublish, Ino: ino, Size: 4, BaseVer: ver, Data: []byte("one;")}
		}, func(b *tc, ino uint64) { b.ok(wire2.Req{Op: wire2.OAppend, Ino: ino, Data: []byte("two;")}) }},
		{"cut", func(ino, _ uint64) wire2.Req {
			return wire2.Req{Op: wire2.OSetattr, Ino: ino, Set: wire2.SetSize}
		}, func(b *tc, ino uint64) { b.ok(wire2.Req{Op: wire2.OAppend, Ino: ino, Data: []byte("two;")}) }},
		{"create", func(uint64, uint64) wire2.Req { return create(root, "new") },
			func(b *tc, _ uint64) { b.ok(wire2.Req{Op: wire2.OUnlink, Parent: root, Name: "new"}) }},
		{"unlink", func(uint64, uint64) wire2.Req { return wire2.Req{Op: wire2.OUnlink, Parent: root, Name: "old"} },
			func(b *tc, _ uint64) { b.ok(create(root, "old")) }},
		{"rename", func(uint64, uint64) wire2.Req {
			return wire2.Req{Op: wire2.ORename, Parent: root, Name: "old", Parent2: root, Name2: "moved"}
		}, func(b *tc, _ uint64) { b.ok(create(root, "old")) }},
	}
	for _, path := range []struct {
		name string
		hot  bool
		n    int
	}{{"in groups", true, 128}, {"in shared groups", false, 128}, {"one by one", false, 1}} {
		for i, op := range ops {
			t.Run(path.name+"/"+op.name, func(t *testing.T) {
				e := newEnv(t, nil)
				hotOn, sgroupMaxOps = path.hot, path.n
				vol := fmt.Sprintf("again%d", i)
				a, b := e.dial(vol, "A", false, ""), e.dial(vol, "B", false, "")
				ino := a.ok(create(root, f)).Inode.Ino
				a.ok(create(root, "old"))
				ver := a.ok(wire2.Req{Op: wire2.OAppend, Ino: ino, Data: []byte("zero;")}).Inode.Ver
				state := func() string {
					in := b.ok(wire2.Req{Op: wire2.OGetattr, Ino: ino}).Inode
					return fmt.Sprint(b.names(root, 100), in.Ver, string(in.Inline))
				}
				trim := func() {
					t.Helper()
					if n, err := TrimOps(e.kv, e.prefix, vol, volHead(t, e, vol)); err != nil || n == 0 {
						t.Fatalf("deleted %d records, %v", n, err)
					}
				}
				q := wire2.ReqL{Req: op.req(ino, ver)}
				q.ID = 4711
				known := stampHex(volHead(t, e, vol))
				if r := a.sendIDData(q); r.Errno != 0 {
					t.Fatalf("the first time: %+v", r.Resp)
				}
				if op.then != nil {
					op.then(b, ino)
				}
				was := state()

				q.Since = known
				if r := a.sendIDData(q); r.Errno != 0 || state() != was {
					t.Fatalf("with its record: errno %d %s, state %s, was %s", r.Errno, r.Detail, state(), was)
				}
				trim()
				if r := a.sendIDData(q); r.Errno != wire2.EFORGOT || state() != was {
					t.Fatalf("without its record: errno %d %s, state %s, was %s", r.Errno, r.Detail, state(), was)
				}
				// a younger one is applied: it had no record that is deleted
				young := q
				young.ID, young.Since = 4712, stampHex(volHead(t, e, vol))
				if r := a.sendIDData(young); r.Errno == wire2.EFORGOT {
					t.Fatalf("a request younger than every deleted record: %s", r.Detail)
				}
				if op.name == "append" {
					// a client that does not name what it knew: as before
					was, q.Since = state(), ""
					if r := a.sendIDData(q); r.Errno != 0 || state() == was {
						t.Fatalf("an older client's request: errno %d, state %s", r.Errno, state())
					}
				}
			})
		}
	}
}

// The same for the compare-and-swaps that an overloaded queue answers at once.
func TestSentAgainAfterItsRecordIsDeletedInAFullQueue(t *testing.T) {
	defer func(r time.Duration) { OpRetain = r }(OpRetain)
	OpRetain = 0
	e := newEnv(t, nil)
	a := e.dial("full", "A", false, "")
	in := a.ok(create(root, "f")).Inode
	known := stampHex(volHead(t, e, "full"))
	q := wire2.ReqL{Req: wire2.Req{ID: 4711, Op: wire2.OPublish, Ino: in.Ino, Size: 4, BaseVer: in.Ver, Data: []byte("one;")}}
	if r := a.sendIDData(q); r.Errno != 0 {
		t.Fatalf("%+v", r.Resp)
	}
	v, _, err := e.s.volume("full", false)
	if err != nil {
		t.Fatal(err)
	}
	again := func(since string) *wire2.Resp {
		r := q.Req
		r.Since = since
		o := &hotOp{cid: "A", ep: "e1", req: &r, opKey: v.k.op("A", "e1", r.ID), done: make(chan struct{})}
		v.hotStale(in.Ino, []*hotOp{o})
		return o.resp
	}
	if r := again(known); r.Errno != 0 {
		t.Fatalf("with its record: %+v", r)
	}
	if _, err := TrimOps(e.kv, e.prefix, "full", volHead(t, e, "full")); err != nil {
		t.Fatal(err)
	}
	if r := again(known); r.Errno != wire2.EFORGOT {
		t.Fatalf("without its record: %+v", r)
	}
	if r := again(""); r.Errno != wire2.ESTALE {
		t.Fatalf("an older client's: %+v", r)
	}
}
