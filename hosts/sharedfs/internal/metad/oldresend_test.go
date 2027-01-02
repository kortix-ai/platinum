package metad

import (
	"errors"
	"fmt"
	"slices"
	"sync/atomic"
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

// A metad that deletes records without a note of it was here before this one: the
// next one notes up to where that may have been, though nothing is left to delete.
func TestSentAgainAfterAnOlderMetadDeletedItsRecord(t *testing.T) {
	defer func(r time.Duration) { OpRetain = r }(OpRetain)
	OpRetain = 0
	e := newEnv(t, nil)
	a := e.dial("older", "A", false, "")
	ino := a.ok(create(root, "f")).Inode.Ino
	q := wire2.ReqL{Req: wire2.Req{ID: 4711, Op: wire2.OAppend, Ino: ino, Data: []byte("one;")}}
	known := stampHex(volHead(t, e, "older"))
	if r := a.sendIDData(q); r.Errno != 0 {
		t.Fatalf("%+v", r.Resp)
	}
	trim := func(want int64) {
		t.Helper()
		later := cat(volHead(t, e, "older"))
		later[0]++ // a good while after the last change of the volume
		if n, err := TrimOps(e.kv, e.prefix, "older", later); err != nil || n != want {
			t.Fatalf("deleted %d records, want %d, %v", n, want, err)
		}
	}
	v, _, err := e.s.volume("older", false)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, _, err := e.kv.Update(func(tx Tx) (any, error) {
		tx.ClearRange(prefixRange(cat(v.k.p, pack("op"))))
		return nil, nil
	}); err != nil {
		t.Fatal(err)
	}
	trim(0)
	q.Since = known
	if r := a.sendIDData(q); r.Errno != wire2.EFORGOT {
		t.Fatalf("without its record: errno %d %s", r.Errno, r.Detail)
	}
	// nothing has changed since this one was sent first: it cannot have been applied
	q.ID, q.Since = 4712, stampHex(volHead(t, e, "older"))
	trim(0)
	if r := a.sendIDData(q); r.Errno != 0 {
		t.Fatalf("a request that knew the newest version: errno %d %s", r.Errno, r.Detail)
	}
}

// failingKV: the next commit is applied, but the store does not say so, and then
// every transaction that writes fails at once, for a reason that is no doubt.
type failingKV struct {
	KV
	next, fails atomic.Int32
}

func (f *failingKV) Update(fn func(Tx) (any, error)) (any, []byte, int, error) {
	if f.fails.Load() > 0 {
		f.fails.Add(-1)
		return nil, nil, 1, errors.New("no space left")
	}
	r, st, n, err := f.KV.Update(fn)
	if err == nil && st != nil && f.next.Swap(0) > 0 {
		f.fails.Store(1000)
		return nil, nil, n, errStoreTimeout
	}
	return r, st, n, err
}

// An attempt may have committed, and no later one gets to look. The client is not
// told that it failed: it would do the same again, as another request.
func TestAnOpenCommitIsNotCalledAFailure(t *testing.T) {
	kv, prefix := testKV(t)
	f := &failingKV{KV: kv}
	e := newEnvOn(t, f, prefix, nil)
	a := e.dial("open", "A", false, "")
	in := a.ok(create(root, "f")).Inode
	v, _, err := e.s.volume("open", false)
	if err != nil {
		t.Fatal(err)
	}
	for i, way := range []struct {
		name string
		do   func(q *wire2.Req) *wire2.Resp
	}{
		{"by itself", func(q *wire2.Req) *wire2.Resp { r, _ := v.do("A", "e1", nil, q); return r }},
		{"with the file's others", func(q *wire2.Req) *wire2.Resp { r, _, _ := v.hotDo("A", "e1", q); return r }},
	} {
		t.Run(way.name, func(t *testing.T) {
			q := &wire2.Req{ID: uint64(4711 + i), Op: wire2.OAppend, Ino: in.Ino, Data: []byte(fmt.Sprintf("%d;", i))}
			f.next.Store(1)
			if r := way.do(q); r.Errno != wire2.EUNKNOWN {
				t.Errorf("errno %d %s, want %d: the outcome is open", r.Errno, r.Detail, wire2.EUNKNOWN)
			}
			f.fails.Store(0)
			if r := way.do(q); r.Errno != 0 || r.Detail != "replayed" && way.name != "by itself" {
				t.Errorf("sent again: errno %d %s", r.Errno, r.Detail)
			}
			got := string(a.ok(wire2.Req{Op: wire2.OGetattr, Ino: in.Ino}).Inode.Inline)
			if want := "0;1;"[:2*(i+1)]; got != want {
				t.Errorf("the file is %q, want %q", got, want)
			}
		})
	}
}

// A client gives a request up that had no answer, and asks what became of it. It was
// not done. A copy of it still comes later, with its deadline ahead (the clock here was
// set back meanwhile), and to another metad. It is not done then either. One that was
// done is answered as it was.
func TestARequestThatWasAskedForIsNotDoneLater(t *testing.T) {
	defer func(r time.Duration, hot bool, n int) { OpRetain, hotOn, sgroupMaxOps = r, hot, n }(OpRetain, hotOn, sgroupMaxOps)
	OpRetain = 0
	for _, path := range []struct {
		name string
		hot  bool
		n    int
	}{{"in groups", true, 128}, {"in shared groups", false, 128}, {"one by one", false, 1}} {
		for i, op := range []struct {
			name string
			req  wire2.Req
		}{
			{"append", wire2.Req{Op: wire2.OAppend, Data: []byte("one;")}},
			{"save", wire2.Req{Op: wire2.OPublish, Size: 4, Data: []byte("one;")}},
			{"save over a known version", wire2.Req{Op: wire2.OPublish, Size: 4, BaseVer: 2, Data: []byte("one;")}},
			{"truncate", wire2.Req{Op: wire2.OSetattr, Set: wire2.SetSize}},
		} {
			t.Run(path.name+"/"+op.name, func(t *testing.T) {
				hotOn, sgroupMaxOps = path.hot, path.n
				kv, prefix := testKV(t)
				e, e2 := newEnvOn(t, kv, prefix, nil), newEnvOn(t, kv, prefix, nil)
				vol := fmt.Sprintf("void%d", i)
				a, b := e.dial(vol, "A", false, ""), e2.dial(vol, "A", false, "")
				ino := a.ok(create(root, "f")).Inode.Ino
				if v := a.ok(wire2.Req{Op: wire2.OAppend, Ino: ino, Data: []byte("zero;")}).Inode.Ver; v != 2 {
					t.Fatalf("version %d", v)
				}
				state := func() string {
					in := a.ok(wire2.Req{Op: wire2.OGetattr, Ino: ino}).Inode
					return fmt.Sprint(in.Ver, string(in.Inline))
				}
				was, known := state(), stampHex(volHead(t, e, vol))
				q := wire2.ReqL{Req: op.req}
				q.ID, q.Ino, q.Dl = 4711, ino, time.Now().Add(time.Hour).UnixNano()
				ask := wire2.ReqL{Req: wire2.Req{ID: q.ID, Op: wire2.OPublish, Ino: ino, Void: true, Size: 1, BaseRoot: "-", Patch: []wire2.PatchEnt{{}}}}
				for range 2 {
					if r := a.sendIDData(ask); r.Errno != wire2.ESTALE || !r.Void || state() != was {
						t.Fatalf("asked: %+v, state %s, was %s", r.Resp, state(), was)
					}
					if r := b.sendIDData(q); r.Errno != wire2.ESTALE || state() != was {
						t.Fatalf("it comes later: %+v, state %s, was %s", r.Resp, state(), was)
					}
				}
				// Nothing has changed since. A client that knew the newest version is
				// not known by what it says to have sent the request before that
				// record, so it stays while that is so.
				trim := func() {
					t.Helper()
					later := cat(volHead(t, e, vol))
					later[0]++
					if _, err := TrimOps(e.kv, prefix, vol, later); err != nil {
						t.Fatal(err)
					}
				}
				q.Since = known
				for range 2 {
					trim()
					if r := b.sendIDData(q); r.Errno != wire2.ESTALE || state() != was {
						t.Fatalf("it comes after the others' records are deleted: %+v, state %s, was %s", r.Resp, state(), was)
					}
				}
				b.ok(wire2.Req{Op: wire2.OSetattr, Ino: ino, Set: wire2.SetMode, Mode: 0o600}) // the volume goes on
				trim()
				if n := opRecords(t, e, vol); n != 0 {
					t.Fatalf("%d records are left", n)
				}
				was = state()
				if r := b.sendIDData(q); r.Errno != wire2.EFORGOT || state() != was {
					t.Fatalf("it comes after its record is deleted: %+v, state %s, was %s", r.Resp, state(), was)
				}

				q.ID, ask.ID, q.Since = 4712, 4712, ""
				if q.BaseVer != 0 {
					q.BaseVer = a.ok(wire2.Req{Op: wire2.OGetattr, Ino: ino}).Inode.Ver
				}
				if r := b.sendIDData(q); r.Errno != 0 {
					t.Fatalf("%+v", r.Resp)
				}
				was = state()
				if r := a.sendIDData(ask); r.Errno != 0 || r.Void || r.Inode == nil || state() != was {
					t.Fatalf("asked after it was done: %+v, state %s, was %s", r.Resp, state(), was)
				}
			})
		}
	}
}

// A request without an answer is asked for, and two copies of it come, the first one
// and one that was sent again, and old records are deleted, and the volume goes on, in
// every order. It is done once at most, and not at all once the answer was that it is
// not. The first copy does not say what its client knew. Once records of its time are
// deleted, its deadline is over (OpRetain).
func TestAskedForAndSentAgainInEveryOrder(t *testing.T) {
	defer func(r time.Duration, hot bool, n int) { OpRetain, hotOn, sgroupMaxOps = r, hot, n }(OpRetain, hotOn, sgroupMaxOps)
	OpRetain = 0
	steps := []string{"ask", "first copy", "sent again", "delete", "delete", "go on"}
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
	order(nil, steps)
	for _, path := range []struct {
		name string
		hot  bool
		n    int
	}{{"in groups", true, 128}, {"in shared groups", false, 128}, {"one by one", false, 1}} {
		for _, op := range []struct {
			name string
			req  wire2.Req
		}{
			{"append", wire2.Req{Op: wire2.OAppend, Data: []byte("one;")}},
			{"save", wire2.Req{Op: wire2.OPublish, Size: 4, Data: []byte("one;")}},
			{"truncate", wire2.Req{Op: wire2.OSetattr, Set: wire2.SetSize, Size: 1}},
		} {
			t.Run(path.name+"/"+op.name, func(t *testing.T) {
				hotOn, sgroupMaxOps = path.hot, path.n
				e := newEnv(t, nil)
				a := e.dial("orders", "A", false, "")
				for n, order := range orders {
					f := a.ok(create(root, fmt.Sprint(n))).Inode.Ino
					was := a.ok(wire2.Req{Op: wire2.OAppend, Ino: f, Data: []byte("zero;")}).Inode.Ver
					q := wire2.ReqL{Req: op.req}
					q.ID, q.Ino = uint64(100000+n), f
					again, known := q, stampHex(volHead(t, e, "orders"))
					again.Since, again.Dl = known, time.Now().Add(time.Hour).UnixNano()
					ask := wire2.ReqL{Req: wire2.Req{ID: q.ID, Since: known, Op: wire2.OPublish, Ino: f, Void: true, Size: 1, BaseRoot: "-", Patch: []wire2.PatchEnt{{}}}}
					q.Dl = again.Dl
					done, notDone := false, false
					for _, s := range order {
						var r *wire2.RespL
						switch s {
						case "ask":
							r = a.sendIDData(ask)
							notDone = notDone || r.Void
						case "first copy":
							r = a.sendIDData(q)
						case "sent again":
							r = a.sendIDData(again)
						case "delete":
							later := cat(volHead(t, e, "orders"))
							later[0]++
							if _, err := TrimOps(e.kv, e.prefix, "orders", later); err != nil {
								t.Fatal(err)
							}
							q.Dl = 1
						case "go on":
							a.ok(wire2.Req{Op: wire2.OSetattr, Ino: f, Set: wire2.SetMode, Mode: 0o600})
						}
						done = done || r != nil && r.Errno == 0
						times := int(a.ok(wire2.Req{Op: wire2.OGetattr, Ino: f}).Inode.Ver - was)
						if want := map[bool]int{true: 1}[done]; times != want || done && notDone {
							t.Fatalf("%v: after %q: done %d times, its answers say done %v, not done %v", order, s, times, done, notDone)
						}
					}
				}
			})
		}
	}
}

func opRecords(t *testing.T, e *tenv, vol string) int {
	t.Helper()
	k, err := volKeys(e.kv, e.prefix, vol, false)
	if err != nil {
		t.Fatal(err)
	}
	r, err := e.kv.Read(func(tx Tx) (any, error) {
		b, end := prefixRange(cat(k.p, pack("op")))
		return len(mustRange(tx.GetRange(b, end, 0))), nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return r.(int)
}

// The two come to two metads at the same time. Either it was done, and the answer says
// so, or it was not and never is.
func TestARequestComesWhileItIsAskedFor(t *testing.T) {
	kv, prefix := testKV(t)
	e, e2 := newEnvOn(t, kv, prefix, nil), newEnvOn(t, kv, prefix, nil)
	a, b := e.dial("meet", "A", false, ""), e2.dial("meet", "A", false, "")
	ino := a.ok(create(root, "f")).Inode.Ino
	want, done := "", 0
	const rounds = 200
	for i := range uint64(rounds) {
		q := wire2.ReqL{Req: wire2.Req{ID: 5000 + i, Op: wire2.OAppend, Ino: ino, Data: fmt.Appendf(nil, "%d;", i)}}
		ask := wire2.ReqL{Req: wire2.Req{ID: q.ID, Op: wire2.OPublish, Ino: ino, Void: true, Size: 1, BaseRoot: "-", Patch: []wire2.PatchEnt{{}}}}
		sent := make(chan struct{})
		go func() {
			defer close(sent)
			time.Sleep(time.Duration(i%8) * 40 * time.Microsecond)
			b.sendIDData(q)
		}()
		time.Sleep(time.Duration(i/8%8) * 40 * time.Microsecond)
		r := a.sendIDData(ask)
		<-sent
		switch {
		case r.Errno == 0:
			want += string(q.Data)
			done++
		case r.Errno != wire2.ESTALE || !r.Void:
			t.Fatalf("round %d: %+v", i, r.Resp)
		}
		if got := string(a.ok(wire2.Req{Op: wire2.OGetattr, Ino: ino}).Inode.Inline); got != want {
			t.Fatalf("round %d, asked: %+v: the file is %q, want %q", i, r.Resp, got, want)
		}
	}
	t.Logf("%d of %d were done", done, rounds)
}
